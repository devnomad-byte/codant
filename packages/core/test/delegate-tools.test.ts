/** DDD21 B：委派工具——spec 面/执行器语义（拒绝/派发/排队/等待收齐）/worker 条件注入（真实 runTask 路径）。 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { WorkerAnt } from "../src/ant/worker.js";
import {
  delegateToolSpecs,
  executeDelegateTool,
  DEFAULT_WAIT_TIMEOUT_S,
} from "../src/ant/delegate.js";
import type { DelegateBridge, SubtaskHandle } from "../src/ant/delegate.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralMessage, NeutralResult, WireAdapter } from "../src/model/types.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { HookEngine } from "../src/hooks.js";
import { ExecutionLease } from "../src/ant/execution-lease.js";
import * as GitInfo from "../src/ant/git-info.js";

const workers = new Set<WorkerAnt>();
const runs = new Set<Promise<unknown>>();
const controllers = new Set<AbortController>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in delegate fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (workers.size || runs.size || controllers.size)
    throw new Error("Original delegate owners retained");
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const controller of controllers) controller.abort("fixture cleanup");
  for (const worker of workers) {
    try {
      worker.stopSandbox();
    } catch (error) {
      failures.push(error);
    }
  }
  await Promise.allSettled(runs);
  for (const worker of workers) {
    try {
      await worker.drainSandbox();
      worker.assertSandboxSettled();
      worker.readResources.assertSettled(worker);
      worker.imageFiles.assertSettled(worker);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original delegate owners retained");
    throw blockedCleanup;
  }
  workers.clear();
  runs.clear();
  controllers.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Original owned fixture directories remain; no recursive cleanup or timer clearing.
});

interface CompleteStep {
  readonly text?: string;
  readonly toolCall?: { name: string; arguments: string };
}

function stepModel(steps: CompleteStep[]): ModelClient & { calls: NeutralMessage[][] } {
  const calls: NeutralMessage[][] = [];
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    stream: io.denied,
    async complete(_bound, request): Promise<NeutralResult> {
      calls.push(request.messages);
      const step = steps[Math.min(call, steps.length - 1)];
      call += 1;
      if (step?.toolCall !== undefined) {
        return {
          text: "",
          toolCalls: [
            { callId: `c${call}`, name: step.toolCall.name, arguments: step.toolCall.arguments },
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
    calls,
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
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
  } as unknown as ModelClient & { calls: NeutralMessage[][] };
}

function fakeBridge(): DelegateBridge & {
  spawned: Parameters<DelegateBridge["spawnSubtask"]>[0][];
  waited: string[][];
} {
  const spawned: Parameters<DelegateBridge["spawnSubtask"]>[0][] = [];
  const waited: string[][] = [];
  return {
    spawned,
    waited,
    async spawnSubtask(input): Promise<SubtaskHandle> {
      spawned.push(input);
      return { taskId: `sub-${spawned.length}`, decision: "dispatch", reason: "四门通过" };
    },
    async waitSubtasks(ids) {
      waited.push(ids);
      return ids.map((id) => ({
        taskId: id,
        status: "completed",
        summary: `结果 ${id}`,
        resourcesSettled: false,
        cancelRequested: false,
      }));
    },
    async retrySubtask() {
      throw new Error("retrySubtask forbidden in this delegate fixture");
    },
    async abandonSubtask() {
      throw new Error("abandonSubtask forbidden in this delegate fixture");
    },
  };
}

describe("W-D1 执行器语义", () => {
  const ctx = { parentTaskId: "p1", parentSignal: undefined, workspaceRoot: "D:/w" };

  it.each([
    [undefined, 10],
    [6, 6],
    [20, 10],
    [0, undefined],
  ])(
    "omitted turns use the host cap %s without changing legacy bridges",
    async (limit, expected) => {
      const bridge = fakeBridge();
      if (limit !== undefined) bridge.subtaskTurnLimit = () => limit;
      const output = await executeDelegateTool("spawn_ant", '{"task":"read"}', bridge, ctx);
      if (expected === undefined) {
        expect(output).toContain("轮次上限无效");
        expect(bridge.spawned).toHaveLength(0);
      } else {
        expect(bridge.spawned[0]?.turns).toBe(expected);
        expect(output).toContain("已派发");
      }
    },
  );

  it("spawn_ant：参数校验+默认（caste=worker/kind=code/turns=10）+透传 bridge", async () => {
    const bridge = fakeBridge();
    const out = await executeDelegateTool(
      "spawn_ant",
      JSON.stringify({ task: "写 a.ts", files: ["src/a.ts"] }),
      bridge,
      ctx,
    );
    expect(out).toContain("已派发");
    expect(out).toContain("sub-1");
    const input = bridge.spawned[0] as Record<string, unknown>;
    expect(input).toMatchObject({ task: "写 a.ts", caste: "worker", kind: "code", turns: 10 });
    expect(input.files).toEqual(["src/a.ts"]);
    expect(input.parentTaskId).toBe("p1");
    expect(input.workspaceRoot).toBe("D:/w");
  });

  it("spawn_ant 拒绝：bridge 返回 reject → 模型可读的拒绝说明", async () => {
    const bridge = fakeBridge();
    bridge.spawnSubtask = async () => ({
      taskId: "sub-x",
      decision: "reject",
      reason: "子任务轮次 99 超上限 20",
    });
    const out = await executeDelegateTool("spawn_ant", '{"task":"t","turns":99}', bridge, ctx);
    expect(out).toContain("拒绝");
    expect(out).toContain("超上限");
  });

  it("wait_ants：空 taskIds 拒绝；收齐结果行", async () => {
    const bridge = fakeBridge();
    const wait = vi.spyOn(bridge, "waitSubtasks");
    const bad = await executeDelegateTool("wait_ants", "{}", bridge, ctx);
    expect(bad).toContain("taskIds");
    expect(wait).not.toHaveBeenCalled();
    const out = await executeDelegateTool(
      "wait_ants",
      '{"taskIds":["sub-1","sub-2"]}',
      bridge,
      ctx,
    );
    expect(wait).toHaveBeenCalledExactlyOnceWith(["sub-1", "sub-2"], DEFAULT_WAIT_TIMEOUT_S, ctx);
    expect(bridge.waited).toEqual([["sub-1", "sub-2"]]);
    expect(out).toContain("逻辑终态 2/2；物理资源已回收 0/2");
    expect(out).toContain(
      "- sub-1 completed resourcesSettled=false cancelRequested=false：结果 sub-1",
    );
    expect(out).toContain(
      "- sub-2 completed resourcesSettled=false cancelRequested=false：结果 sub-2",
    );
    expect(out).toContain("task/get(taskId)");
  });

  it("wait_ants：完成且已回收的原答复优先于验收摘要，批量截断保留字符边界", async () => {
    const bridge = fakeBridge();
    const taskIds = Array.from({ length: 12 }, (_, index) => `child-${index}`);
    const audit = "不可代替原答复的长验收元数据";
    const longPrefix = "a".repeat(194) + "🐜" + "b".repeat(100);
    vi.spyOn(bridge, "waitSubtasks").mockResolvedValue(
      taskIds.map((taskId, index) => ({
        taskId,
        status: "completed",
        resourcesSettled: true,
        cancelRequested: false,
        summary: audit,
        ...(index === 0
          ? { answerPreview: { text: "原短回复 🐜", truncated: false } }
          : index === 1
            ? { answerPreview: { text: longPrefix.slice(0, 296), truncated: true } }
            : {}),
      })),
    );
    const text = await executeDelegateTool("wait_ants", JSON.stringify({ taskIds }), bridge, ctx);
    const lines = text.split("\n");
    expect(lines[1]).toContain("原答复预览：原短回复 🐜");
    expect(lines[1]).not.toContain(audit);
    expect(lines[2]).toContain("原答复预览：" + "a".repeat(194) + "（已截断）");
    expect(lines[3]).toContain(`原答复未确认。验收摘要：${audit}`);
    expect(text).toContain("codant task evidence <taskId>");
  });

  it("非法 JSON 参数拒绝", async () => {
    const out = await executeDelegateTool("spawn_ant", "{broken", fakeBridge(), ctx);
    expect(out).toContain("JSON");
  });
});

describe("W-D2 worker 条件注入（真实 runTask 路径）", () => {
  it("注入 delegate：模型调 spawn_ant → bridge 收到派发；未注入：模型收到拒绝说明", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-dt-"));
    mkdirSync(join(ws, ".git"));
    const data = mkdtempSync(join(tmpdir(), "codant-delegate-data-"));
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const withController = new AbortController();
    controllers.add(withController);
    const bus = new PheromoneBus(systemClock());

    // 注入路径：第 1 轮模型调 spawn_ant，第 2 轮收工具结果后终稿
    const bridge = fakeBridge();
    const withModel = stepModel([
      { toolCall: { name: "spawn_ant", arguments: JSON.stringify({ task: "子任务A" }) } },
      { text: "拆解完成" },
    ]);
    const withDelegate = new WorkerAnt({
      bus,
      modelClient: withModel,
      workspaceRoot: ws,
      getMode: () => "auto",
      signal: withController.signal,
      hooks: new HookEngine(undefined),
      delegate: bridge,
      delegateTaskId: "parent-1",
    });
    workers.add(withDelegate);
    const t1 = bus.submit({ title: "t1", acceptance: "a" });
    const originalLease1 = bus.claim(t1.id, withDelegate.id);
    const withRun = withDelegate.runTask(t1.id, true);
    runs.add(withRun);
    const withResult = await withRun;
    expect(withResult).toMatchObject({ kind: "answer", reply: "拆解完成" });
    expect(bus.taskGet(t1.id).task.status).toBe("claimed");
    expect(bus.taskGet(t1.id).lease).toMatchObject({
      agentId: withDelegate.id,
      generation: originalLease1.generation,
    });
    expect(bridge.spawned).toHaveLength(1);
    const spawned = bridge.spawned[0];
    if (spawned === undefined) throw new Error("Original delegate spawn receipt missing");
    expect(spawned).toMatchObject({
      task: "子任务A",
      parentTaskId: t1.id,
      workspaceRoot: ws,
      sourceExecutionRoot: ws,
      sourceKind: "session",
    });
    expect(spawned.parentTaskId).not.toBe("parent-1");
    expect(spawned.execution).toBeInstanceOf(ExecutionLease);
    expect(spawned.execution?.taskId).toBe(t1.id);
    expect(spawned.execution?.generation).toBe(originalLease1.generation);
    expect(bridge.waited).toHaveLength(0);
    expect(withModel.calls).toHaveLength(2);
    const dispatched = withModel.calls[1]?.find(
      (message) => message.role === "tool" && message.name === "spawn_ant",
    );
    if (dispatched?.role !== "tool") throw new Error("Original delegate tool result missing");
    expect(dispatched.toolCallId).toBe("c1");
    expect(dispatched.content).toBe(
      "子任务已派发：taskId=sub-1（四门通过）。用 wait_ants 收集结果。",
    );
    expect(withResult.history).toContainEqual(dispatched);
    expect(
      withResult.history.some(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some(
            (call) => call.callId === dispatched.toolCallId && call.name === "spawn_ant",
          ),
      ),
    ).toBe(true);

    // 未注入路径：原工具面前置检查拒绝，结果回到同一模型轮。
    const withoutModel = stepModel([
      { toolCall: { name: "spawn_ant", arguments: JSON.stringify({ task: "子任务A" }) } },
      { text: "无法拆解" },
    ]);
    const withoutController = new AbortController();
    controllers.add(withoutController);
    const noDelegate = new WorkerAnt({
      bus,
      modelClient: withoutModel,
      workspaceRoot: ws,
      getMode: () => "auto",
      signal: withoutController.signal,
      hooks: new HookEngine(undefined),
    });
    workers.add(noDelegate);
    const t2 = bus.submit({ title: "t2", acceptance: "a" });
    const originalLease2 = bus.claim(t2.id, noDelegate.id);
    const withoutRun = noDelegate.runTask(t2.id, true);
    runs.add(withoutRun);
    const withoutResult = await withoutRun;
    expect(withoutResult).toMatchObject({ kind: "answer", reply: "无法拆解" });
    expect(bus.taskGet(t2.id).task.status).toBe("claimed");
    expect(bus.taskGet(t2.id).lease).toMatchObject({
      agentId: noDelegate.id,
      generation: originalLease2.generation,
    });
    const round2 = withoutModel.calls[1] ?? [];
    expect(withoutModel.calls).toHaveLength(2);
    const refused = round2.find(
      (message) => message.role === "tool" && message.name === "spawn_ant",
    );
    if (refused?.role !== "tool") throw new Error("Original unavailable delegate result missing");
    expect(refused.toolCallId).toBe("c1");
    expect(refused.content).toBe("错误：本蚁未启用委派（子任务不可再拆解）。");
    expect(withoutResult.history).toContainEqual(refused);
    expect(
      withoutResult.history.some(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some(
            (call) => call.callId === refused.toolCallId && call.name === "spawn_ant",
          ),
      ),
    ).toBe(true);
    expect(bridge.spawned).toHaveLength(1);

    // spec 面恒定
    expect(delegateToolSpecs().map((t) => t.name)).toEqual([
      "spawn_ant",
      "wait_ants",
      "retry_ant",
      "abandon_ant",
    ]);
  });
});
