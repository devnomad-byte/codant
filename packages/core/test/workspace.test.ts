import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  contentHash,
  generateDiffReport,
  listDiffReports,
  logChange,
  readChanges,
} from "../src/memory/workspace.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) =>
        rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(
          () => undefined,
        ),
      ),
  );
});

async function fresh(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codant-ws-"));
  roots.push(root);
  return root;
}

describe("DDD14 I1 diff 审计 (U15)", () => {
  it("logChange → readChanges roundtrip", async () => {
    const root = await fresh();
    await logChange(root, {
      ts: Date.now(),
      op: "ADD",
      id: "mem-abc",
      title: "新知识",
      after_hash: contentHash("内容"),
    });
    await logChange(root, {
      ts: Date.now(),
      op: "DELETE",
      id: "mem-xyz",
      title: "旧知识",
      before_hash: contentHash("旧内容"),
    });
    const changes = await readChanges(root);
    expect(changes).toHaveLength(2);
    expect(changes[0]?.op).toBe("ADD");
    expect(changes[1]?.op).toBe("DELETE");
  });

  it("generateDiffReport produces markdown with summary (U15)", async () => {
    const root = await fresh();
    await logChange(root, { ts: Date.now(), op: "ADD", id: "a", title: "加了一条" });
    await logChange(root, { ts: Date.now(), op: "UPDATE", id: "b", title: "改了一条" });
    await logChange(root, { ts: Date.now(), op: "DELETE", id: "c", title: "删了一条" });

    const report = await generateDiffReport(root);
    expect(report.changes).toHaveLength(3);
    expect(report.summary).toContain("3 条变更");
    expect(report.summary).toContain("+1");
    expect(report.summary).toContain("-1");

    // 报告文件存在且是 markdown
    const raw = await readFile(join(root, `${report.id}.md`), "utf8");
    expect(raw).toContain("记忆变更报告");
    expect(raw).toContain("回滚命令");
  });

  it("listDiffReports finds generated reports", async () => {
    const root = await fresh();
    await logChange(root, { ts: Date.now(), op: "ADD", id: "x", title: "t" });
    await generateDiffReport(root);
    const reports = await listDiffReports(root);
    expect(reports.length).toBeGreaterThanOrEqual(1);
    expect(reports[0]?.id).toMatch(/^diff-/);
  });

  it("contentHash is deterministic and different for different content", () => {
    expect(contentHash("hello")).toBe(contentHash("hello"));
    expect(contentHash("hello")).not.toBe(contentHash("world"));
    expect(contentHash("hello")).toHaveLength(16);
  });
});
