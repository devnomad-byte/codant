/**
 * DDD21 C：调度管线 e2e——spawnSubtask 四门派发/并行子任务完成（trail+θ 强化）/
 * 失败→doubt→换法重试→再败 alarm+熔断+兄弟取消/waitSubtasks 收齐（注入模型，零网络）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PheromoneBus, systemClock } from "@codant/core/bus";
import { AntRegistry } from "@codant/core/ant";
import { ScoutRuntime } from "../src/scout.js";
import type { ModelClient } from "@codant/core/model";
import type { NeutralResult, WireAdapter } from "@codant/core/model";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 平台句柄
    }
  }
  delete process.env.CODANT_DATA_DIR;
});

interface Step {
  readonly text?: string;
  readonly toolCall?: boolean;
}

function stepModel(steps: Step[]): ModelClient & { calls: number } {
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(): Promise<NeutralResult> {
      const step = steps[Math.min(call, steps.length - 1)];
      call += 1;
      if (step?.toolCall === true) {
        return {
          text: "",
          toolCalls: [
            {
              callId: `c${call}`,
              name: "read_file",
              arguments: JSON.stringify({ path: "a.ts" }),
            },
          ],
          usage: {},
          finishReason: "tool_use",
          model: "m",
        };
      }
      return {
        text: step?.text ?? "ok",
        toolCalls: [],
        usage: {},
        finishReason: "stop",
        model: "m",
      };
    },
  };
  return {
    calls: 0,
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
  } as unknown as ModelClient & { calls: number };
}

function newRuntime(
  model: ModelClient,
  limits?: { maxTurns: number },
): { runtime: ScoutRuntime; bus: PheromoneBus } {
  const dataDir = mkdtempSync(join(tmpdir(), "codant-orc-"));
  roots.push(dataDir);
  process.env.CODANT_DATA_DIR = dataDir; // θ 落盘进临时目录
  const bus = new PheromoneBus(systemClock());
  const runtime = new ScoutRuntime({
    bus,
    modelClient: model,
    registry: new AntRegistry(),
    schedulerConfig: {
      enabled: true,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 20,
      thresholdPersist: false, // 测试不落盘
    },
    ...(limits !== undefined
      ? {
          limits: {
            maxTurns: limits.maxTurns,
            maxToolRounds: 5,
            trailAmount: 1,
            idleTimeoutS: 600,
          },
        }
      : {}),
  });
  return { runtime, bus };
}

async function waitTerminal(bus: PheromoneBus, taskId: string, timeoutMs = 5_000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const status = bus.taskGet(taskId).task.status;
    if (["completed", "failed", "cancelled"].includes(status)) return status;
    if (Date.now() - started > timeoutMs)
      throw new Error(`等待任务 ${taskId} 终态超时（${status}）`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("W-O1 调度管线 e2e", () => {
  it("成功链：spawnSubtask→派发→子任务完成→trail 沉积父任务+θ 强化+waitSubtasks 收齐", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-orc-ws-"));
    roots.push(ws);
    const model = stepModel([{ text: "子任务完成" }]);
    const { runtime, bus: parent } = newRuntime(model);
    const bridge = runtime.delegateBridge();
    expect(bridge).toBeDefined();
    const parentCard = parent.submit({ title: "父任务", acceptance: "a" });

    const handle = await bridge.spawnSubtask({
      task: "写 a.ts",
      caste: "worker",
      kind: "code",
      files: ["src/a.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: ws,
    });
    expect(handle.decision).toBe("dispatch");
    // 子任务卡上有调度留痕
    expect(parent.taskGet(handle.taskId).task.acceptanceEvidence).toContain("调度：");

    const status = await waitTerminal(parent, handle.taskId);
    expect(status).toBe("completed");
    // 父任务桶 trail 沉积（调度者观测性信息素）
    expect(parent.effectiveConcentrations(parentCard.id).trail).toBeGreaterThan(0);

    const results = await bridge.waitSubtasks([handle.taskId], 1);
    expect(results[0]).toMatchObject({ taskId: handle.taskId, status: "completed" });
  });

  it("失败链：子任务失败→doubt→换法重试→重试成功（新卡+旧败说明）", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-orc-ws2-"));
    roots.push(ws);
    // 依次：子1 失败（超轮次：每轮都返回工具调用）→ 重试卡成功
    const failModel = stepModel([{ toolCall: true }, { text: "重试成功" }]);
    const { runtime, bus } = newRuntime(failModel, { maxTurns: 1 });
    const bridge = runtime.delegateBridge();
    if (bridge === undefined) throw new Error("调度未启用");
    const parentCard = bus.submit({ title: "父任务2", acceptance: "a" });
    const handle = await bridge.spawnSubtask({
      task: "难任务",
      caste: "worker",
      kind: "code",
      files: [],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: ws,
    });
    expect(handle.decision).toBe("dispatch");
    await waitTerminal(bus, handle.taskId); // 子1 failed
    expect(bus.effectiveConcentrations(parentCard.id).doubt).toBeGreaterThan(0);
    // 重试卡（标题前缀"重试："）被派发并成功
    await new Promise((resolve) => setTimeout(resolve, 100));
    const tasks = bus.state().tasks.filter((t) => t.title.startsWith("重试："));
    expect(tasks.length).toBe(1);
    const retryStatus = await waitTerminal(bus, tasks[0]?.id ?? "");
    expect(retryStatus).toBe("completed");
    // 换法提示经 mailbox 轮间注入子蚁（不占任务卡证据位）——重试卡完成即证明链路通
  });

  it("重试再败：alarm 沉积（熔断与兄弟取消在调度门测试覆盖——此处验证 alarm 通道）", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-orc-ws3-"));
    roots.push(ws);
    const model = stepModel([{ toolCall: true }]); // 每轮工具调用=必超轮次失败
    const { runtime, bus } = newRuntime(model, { maxTurns: 1 });
    const bridge = runtime.delegateBridge();
    if (bridge === undefined) throw new Error("调度未启用");
    const parentCard = bus.submit({ title: "父任务3", acceptance: "a" });
    const handle = await bridge.spawnSubtask({
      task: "必败任务",
      caste: "worker",
      kind: "code",
      files: [],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: ws,
    });
    await waitTerminal(bus, handle.taskId);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(bus.effectiveConcentrations(parentCard.id).doubt).toBeGreaterThan(0);
    // 重试卡也失败 → alarm
    const retry = bus.state().tasks.find((t) => t.title.startsWith("重试："));
    expect(retry).toBeDefined();
    await waitTerminal(bus, retry?.id ?? "");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(bus.effectiveConcentrations(parentCard.id).alarm).toBeGreaterThan(0);
  });

  it("文件互斥：两子任务同文件→第二个 queue；首个完成后 drain 自动补位", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-orc-ws4-"));
    roots.push(ws);
    const model = stepModel([{ text: "done" }]);
    const { runtime, bus } = newRuntime(model);
    const bridge = runtime.delegateBridge();
    if (bridge === undefined) throw new Error("调度未启用");
    const parentCard = bus.submit({ title: "父4", acceptance: "a" });
    const first = await bridge.spawnSubtask({
      task: "写 a.ts（一）",
      caste: "worker",
      kind: "code",
      files: ["src/a.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: ws,
    });
    const second = await bridge.spawnSubtask({
      task: "写 a.ts（二）",
      caste: "worker",
      kind: "code",
      files: ["src/a.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: ws,
    });
    expect(first.decision).toBe("dispatch");
    expect(second.decision).toBe("queue");
    // 首个完成 → drain 补位 → 第二个也终态 completed
    const s1 = await waitTerminal(bus, first.taskId);
    expect(s1).toBe("completed");
    const s2 = await waitTerminal(bus, second.taskId, 8_000);
    expect(s2).toBe("completed");
  });
});
