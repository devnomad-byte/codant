/**
 * DDD20 B/C/D/E 组：多蚁运行时——蚁后 interruptAll/reaper、兵蚁审查挂 hunt、
 * mailbox 轮间注入、hunt 工具面对齐（真 ScoutRuntime+注入模型，零网络）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "@codant/core/bus";
import { AntRegistry, QueenAnt, Mailbox } from "@codant/core/ant";
import type { ModelClient } from "@codant/core/model";
import type { NeutralResult, WireAdapter } from "@codant/core/model";
import { ScoutRuntime } from "../src/scout.js";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 平台句柄
    }
  }
});

interface CompleteCall {
  system: string;
  user: string;
  tools: { name?: string; type?: string }[];
  messages: { role: string; content: string }[];
}

function huntModel(
  completeScript: string[],
  onCall?: (index: number) => void,
): ModelClient & { calls: CompleteCall[] } {
  const calls: CompleteCall[] = [];
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(_bound, request): Promise<NeutralResult> {
      onCall?.(call);
      const tools = (request.tools ?? []).map((t) =>
        "name" in t ? { name: t.name, type: (t as { type?: string }).type } : { type: t.type },
      );
      calls.push({
        system: request.messages.find((m) => m.role === "system")?.content ?? "",
        user: request.messages.find((m) => m.role === "user")?.content ?? "",
        tools,
        messages: request.messages.map((m) => ({
          role: m.role,
          content: typeof m.content === "string" ? m.content : "",
        })),
      });
      const text = completeScript[Math.min(call, completeScript.length - 1)] ?? "";
      call += 1;
      if (text.startsWith("__TOOL__")) {
        return {
          text: "",
          toolCalls: [
            { callId: `c${call}`, name: "write_file", arguments: text.slice("__TOOL__".length) },
          ],
          usage: {},
          finishReason: "tool_use",
          model: "m",
        };
      }
      return { text, toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
  };
  return {
    calls,
    async bind() {
      return {
        alias: "m",
        provider: "mock",
        wire: "openai-chat-completions",
        baseUrl: "http://mock",
        model: "mock-model",
        apiKey: "k",
        retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
        contextWindow: 128_000,
      };
    },
    adapterFor() {
      return adapter;
    },
    async resolveWebSearch() {
      return { mode: "none", reason: "mock" } as const;
    },
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient & { calls: CompleteCall[] };
}

function waitTaskDone(bus: PheromoneBus, taskId: string): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const { task } = bus.taskGet(taskId);
      if (task.status !== "claimed" && task.status !== "running") {
        clearInterval(timer);
        resolve();
      }
    }, 20);
  });
}

describe("W-Q1 蚁后运行时（B 组）", () => {
  it("interruptAll：中断全部 running 蚁并返回计数；taskId 暴露", async () => {
    const bus = new PheromoneBus(systemClock());
    const registry = new AntRegistry();
    const nestTask = bus.submit({ title: "nest", acceptance: "a" });
    bus.claim(nestTask.id, "queen"); // 蚁后持租约（spawn 发 intent 信息素的前提）
    const queen = new QueenAnt({
      registry,
      bus,
      mailbox: new Mailbox(),
      modelClient: huntModel([]),
      taskId: nestTask.id,
      generation: 1,
    });
    expect(typeof queen.taskId).toBe("string");
    const a = queen.spawn("worker");
    const b = queen.spawn("worker");
    registry.setStatus(a.id, "running");
    registry.setStatus(b.id, "running");
    const count = await queen.interruptAll("gentle");
    expect(count).toBe(2);
    expect(registry.get(a.id)?.status).toBe("interrupted");
    queen.stopReaper();
  });

  it("reaper：idle+无未读回收；running/有未读保留", async () => {
    vi.useFakeTimers();
    const bus = new PheromoneBus(systemClock());
    const registry = new AntRegistry();
    const mailbox = new Mailbox();
    const nestTask = bus.submit({ title: "nest", acceptance: "a" });
    bus.claim(nestTask.id, "queen");
    const queen = new QueenAnt({
      registry,
      bus,
      mailbox,
      modelClient: huntModel([]),
      taskId: nestTask.id,
      generation: 1,
    });
    const idle = queen.spawn("worker");
    const busy = queen.spawn("worker");
    const unread = queen.spawn("soldier"); // worker 并发够但换蚁种更清晰（均 evictable）
    registry.setStatus(idle.id, "completed");
    registry.setStatus(busy.id, "running");
    registry.setStatus(unread.id, "completed");
    mailbox.send("/queen", unread.agentPath, "待读", "queue");
    queen.startReaperCycle(60_000);
    await vi.advanceTimersByTimeAsync(300_000 + 61_000); // 越过 worker 最长 idleTimeout（300s）+收割周期
    expect(registry.get(idle.id)).toBeUndefined();
    expect(registry.get(busy.id)).toBeDefined();
    expect(registry.get(unread.id)).toBeDefined();
    queen.stopReaper();
  });
});

describe("W-Q2 hunt 全链（C/D/E 组）", () => {
  it("写文件 hunt：兵蚁审查附任务证据；工具面含记忆 V2；mailbox 消息注入轮间", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mr-ws-"));
    roots.push(ws);
    const registry = new AntRegistry();
    const mailbox = new Mailbox();
    const bus = new PheromoneBus(systemClock());
    // 轮间注入确定化：onCall 钩子在 turn1 模型调用进行中同步投递——
    // 严格晚于 turn1 轮首 drain、早于 turn2 轮首 drain（此前轮询 5ms 有竞态：hunt 偶尔先跑到 turn2）。
    const model = huntModel(
      [
        `__TOOL__${JSON.stringify({ path: "src/a.ts", content: "export const v = 2;\n" })}`,
        "任务完成：已写入 src/a.ts",
        JSON.stringify({
          verdict: "warn",
          findings: [{ severity: "major", file: "src/a.ts", line: 1, description: "缺测试" }],
        }),
      ],
      (index) => {
        if (index !== 0) return;
        const huntAnt = registry.list().find((a) => a.caste === "scout" || a.caste === "worker");
        if (huntAnt !== undefined) {
          mailbox.send("/queen", huntAnt.agentPath, "注意保持 pnpm 风格", "queue");
        }
      },
    );
    const runtime = new ScoutRuntime({ bus, modelClient: model, registry, mailbox });
    const task = bus.submit({ title: "写 a.ts", acceptance: "文件存在" });
    runtime.runHunt(task.id, ws);
    await waitTaskDone(bus, task.id);
    // 兵蚁审查确实完成（异步 then 链——再等一小拍）
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(readFileSync(join(ws, "src/a.ts"), "utf8")).toContain("export const v = 2;");
    const reviewCall = model.calls.find((c) => c.system.includes("安全审查蚁"));
    expect(reviewCall).toBeDefined();
    expect(reviewCall?.user).toContain("src/a.ts");
    const { task: done } = bus.taskGet(task.id);
    expect(done.acceptanceEvidence).toContain("兵蚁审查");
    expect(done.acceptanceEvidence).toContain("缺测试");
    // 兵蚁观测性信息素落地（depositExternal——独立审查者不持租约；
    // 夹具为 warn+major → success 通道；alarm 通道在 deposit-external.test 覆盖）
    expect(bus.effectiveConcentrations(task.id).success).toBeGreaterThan(0);
    // E：工具面含记忆 V2
    const toolNames = (model.calls[0]?.tools ?? []).map((t) => t.name).filter(Boolean);
    expect(toolNames).toContain("memory_list");
    expect(toolNames).toContain("memory_search");
    expect(toolNames).toContain("write_file");
    // D：mailbox 消息注入（第 2 轮模型请求应含 [蚁后消息]）
    const turn2 = model.calls[1];
    expect(
      turn2?.messages.some((m) => m.content.includes("[蚁后消息]") && m.content.includes("pnpm")),
    ).toBe(true);
  });

  it("纯读 hunt：无改动→跳过审查（零审查 LLM 调用）", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mr-ws2-"));
    roots.push(ws);
    writeFileSync(join(ws, "readme.md"), "hello");
    const bus = new PheromoneBus(systemClock());
    const model = huntModel(["纯读完成，无需改动"]);
    const runtime = new ScoutRuntime({ bus, modelClient: model, registry: new AntRegistry() });
    const task = bus.submit({ title: "看一眼", acceptance: "汇报" });
    runtime.runHunt(task.id, ws);
    await waitTaskDone(bus, task.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(model.calls.some((c) => c.system.includes("安全审查蚁"))).toBe(false);
  });
});

describe("W-Q3 mailbox 语义（D 组，worker 直测）", () => {
  it("64KB 超限拒绝；drain 批量取空", () => {
    const mailbox = new Mailbox();
    mailbox.send("/a", "/b", "m1", "queue");
    mailbox.send("/a", "/b", "m2", "trigger");
    const drained = mailbox.drain("/b");
    expect(drained).toHaveLength(2);
    expect(mailbox.hasUnread("/b")).toBe(false);
    expect(() => mailbox.send("/a", "/b", "x".repeat(65_537), "queue")).toThrow(/64KB/);
  });
});
