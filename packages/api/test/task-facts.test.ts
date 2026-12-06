/**
 * DDD29 F：任务事实持久化——append-only facts.jsonl + daemon 重启恢复
 * （未终态根重建 failed 待核查摘要卡——迁徙语义）。
 */
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PheromoneBus, systemClock } from "@codant/core/bus";

import { appendTaskFact, recoverInterruptedRoots } from "../src/task-facts.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function mkdata(): string {
  const dir = mkdtempSync(join(tmpdir(), "codant-facts29-"));
  dirs.push(dir);
  return dir;
}

function factsFile(dataDir: string, taskId: string): string {
  return join(dataDir, "tasks", taskId.replaceAll("-", "").slice(0, 8), "facts.jsonl");
}

describe("W-TF1 任务事实持久化（DDD29 F）", () => {
  it("appendTaskFact：追加 JSONL 行（submit→claim→terminal）", () => {
    const dataDir = mkdata();
    const root = "11111111-2222-3333-4444-555555555555";
    appendTaskFact(dataDir, { type: "submit", taskId: root, rootTaskId: root, title: "围猎任务" });
    appendTaskFact(dataDir, { type: "claim", taskId: root, rootTaskId: root });
    const lines = readFileSync(factsFile(dataDir, root), "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(2);
    const firstLine = lines[0];
    expect(firstLine).toBeDefined();
    const first = JSON.parse(firstLine ?? "{}") as { type: string; title?: string };
    expect(first.type).toBe("submit");
    expect(first.title).toBe("围猎任务");
  });

  it("恢复：未终态根→重建 failed 待核查摘要卡+补 terminal 事实", () => {
    const dataDir = mkdata();
    const root = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    appendTaskFact(dataDir, {
      type: "submit",
      taskId: root,
      rootTaskId: root,
      title: "被打断的围猎",
    });
    appendTaskFact(dataDir, { type: "claim", taskId: root, rootTaskId: root });
    const bus = new PheromoneBus(systemClock());
    const recovered = recoverInterruptedRoots(dataDir, bus);
    expect(recovered.length).toBe(1);
    expect(recovered[0]?.title).toBe("被打断的围猎");
    // 摘要卡：failed + 标题含原任务短 id 与"待核查"
    const view = bus.sniff(); // 摘要卡已终态——不进就绪列表
    expect(view.length).toBe(0);
    // terminal 事实已补——再次恢复不重复
    const again = recoverInterruptedRoots(dataDir, new PheromoneBus(systemClock()));
    expect(again.length).toBe(0);
  });

  it("恢复：已终态根不重建", () => {
    const dataDir = mkdata();
    const root = "ffffffff-0000-0000-0000-000000000001";
    appendTaskFact(dataDir, {
      type: "submit",
      taskId: root,
      rootTaskId: root,
      title: "完成的围猎",
    });
    appendTaskFact(dataDir, {
      type: "terminal",
      taskId: root,
      rootTaskId: root,
      status: "completed",
    });
    expect(recoverInterruptedRoots(dataDir, new PheromoneBus(systemClock()))).toHaveLength(0);
  });

  it("空目录/损坏行容错（append-only 容忍）", () => {
    const dataDir = mkdata();
    expect(recoverInterruptedRoots(dataDir, new PheromoneBus(systemClock()))).toHaveLength(0);
    const root = "abcdabcd-0000-0000-0000-000000000002";
    appendTaskFact(dataDir, { type: "submit", taskId: root, rootTaskId: root, title: "x" });
    const path = factsFile(dataDir, root);
    appendFileSync(path, "{not-json}\n", "utf8");
    expect(existsSync(path)).toBe(true);
    expect(recoverInterruptedRoots(dataDir, new PheromoneBus(systemClock()))).toHaveLength(1);
  });
});
