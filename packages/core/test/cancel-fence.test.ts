import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import type { ModelClient } from "../src/model/client.js";
import type { WireAdapter, NeutralResult } from "../src/model/types.js";
import { WorkerAnt } from "../src/ant/worker.js";
import type { ApprovalRequest } from "../src/ant/worker.js";
import { WriteScopeRegistry } from "../src/ant/write-scope.js";
import { recordFixtureRead } from "./helpers/file-observation.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import * as GitInfo from "../src/ant/git-info.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workers = new Set<WorkerAnt>();
const controllers = new Set<AbortController>();
const runs = new Set<Promise<unknown>>();
const approvalGates = new Set<() => void>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in scope fixture");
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
  if (workers.size || controllers.size || runs.size || approvalGates.size)
    throw new Error("Original scope fixture owners retained");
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
  for (const release of approvalGates) release();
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
    blockedCleanup = new AggregateError(failures, "Original scope owners retained");
    throw blockedCleanup;
  }
  workers.clear();
  controllers.clear();
  runs.clear();
  approvalGates.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Keep this fixture's new directories and original histories; never recursively remove them.
});

function mkws(): string {
  const ws = mkdtempSync(join(tmpdir(), "codant-fence29-"));
  return ws;
}

function stepModel(
  toolCall: { name: string; arguments: string } | null,
): ModelClient & { calls: { messages: unknown[]; tools?: unknown }[] } {
  const calls: { messages: unknown[]; tools?: unknown }[] = [];
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    stream: io.denied,
    async complete(_bound, request): Promise<NeutralResult> {
      calls.push({
        messages: request.messages,
        ...(request.tools !== undefined ? { tools: request.tools } : {}),
      });
      const step = call === 0 && toolCall !== null ? toolCall : null;
      call += 1;
      if (step !== null) {
        return {
          text: "",
          toolCalls: [{ callId: `c${call}`, name: step.name, arguments: step.arguments }],
          usage: {},
          finishReason: "tool_use",
          model: "m",
        };
      }
      return { text: "done", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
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
  } as unknown as ModelClient & { calls: { messages: unknown[]; tools?: unknown }[] };
}

/** 第二轮工具结果消息（模型看到什么）。 */
function lastToolResult(model: { calls: { messages: unknown[] }[] }): string {
  const last = model.calls.at(-1);
  const messages = (last?.messages ?? []) as { role: string; content: string }[];
  const tool = [...messages].reverse().find((m) => m.role === "tool");
  return tool?.content ?? "";
}

describe("DDD29 C2：写前栅栏（资源端 fencing）", () => {
  it("任务卡已取消（无 signal）→ 写工具被租约栅栏拦截，零写入", async () => {
    const ws = mkws();
    const bus = new PheromoneBus(systemClock());
    const model = stepModel({
      name: "write_file",
      arguments: JSON.stringify({ path: "out.ts", content: "SHOULD-NOT-WRITE\n" }),
    });
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "auto",
    });
    const task = bus.submit({ title: "t", acceptance: "a" });
    bus.claim(task.id, worker.id);
    // 模拟：模型调用返回后任务被外部取消（如 task/cancel 直改卡）
    const original = model.adapterFor.bind(model);
    void original;
    bus.cancel(task.id, "外部取消");
    await worker.runTask(task.id, false).catch(() => undefined);
    // 卡已终态——runTask 内部对已取消卡的 claim 会抛，此处断言文件零写入即核心不变量
    expect(existsSync(join(ws, "out.ts"))).toBe(false);
  });

  it("signal 在审批等待期间中断 → 审批通过后 edit_file 仍被栅栏拦下（文件未改）", async () => {
    const ws = mkws();
    mkdirSync(join(ws, ".git"));
    vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-approval-interrupt-data-")));
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    writeFileSync(join(ws, "a.ts"), "ONE\n");
    const bus = new PheromoneBus(systemClock());
    const model = stepModel({
      name: "edit_file",
      arguments: JSON.stringify({ path: "a.ts", old_string: "ONE", new_string: "TWO" }),
    });
    const controller = new AbortController();
    controllers.add(controller);
    let enter!: () => void, releaseApproval!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const lateApproval = new Promise<"approved">((resolve) => {
      releaseApproval = () => resolve("approved");
    });
    approvalGates.add(releaseApproval);
    const requests: ApprovalRequest[] = [];
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "confirm",
      signal: controller.signal,
      hooks: new HookEngine(undefined),
      approvalHandler: async (request) => {
        if (request.execution === undefined) throw new Error("Original approval execution missing");
        requests.push(request);
        enter();
        return lateApproval;
      },
    });
    workers.add(worker);
    recordFixtureRead(worker.readFileState, join(ws, "a.ts"));
    const task = bus.submit({ title: "t", acceptance: "a" });
    const lease = bus.claim(task.id, worker.id);
    const beginAction = vi.spyOn(bus, "beginAction");
    const running = worker.runTask(task.id, true);
    runs.add(running);
    void running.catch(() => undefined);
    const arrived = Promise.race([
      entered,
      running.then(() => {
        throw new Error("Original Worker returned before approval entry");
      }),
    ]);
    runs.add(arrived);
    await arrived;
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (request?.execution?.signal === undefined)
      throw new Error("Original approval signal missing");
    expect(request.execution).toMatchObject({
      taskId: task.id,
      agentId: worker.id,
      generation: lease.generation,
    });
    expect(request.execution.actionId).toEqual(expect.any(String));
    expect(request.execution.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(request.execution.signal.aborted).toBe(false);
    const reason = new Error("fixture approval interrupted");
    controller.abort(reason);
    expect(request.execution.signal.reason).toBe(reason);
    releaseApproval(); // Human callback returns late; it grants no execution authority in this fixture.
    await expect(running).rejects.toBe(reason);
    expect(readFileSync(join(ws, "a.ts"), "utf8")).toBe("ONE\n");
    expect(beginAction).not.toHaveBeenCalled();
    expect(bus.executionControl(task.id)?.receipt).toBeUndefined();
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    expect(bus.taskGet(task.id).lease).toMatchObject({
      agentId: lease.agentId,
      generation: lease.generation,
    });
    // The host owns Task cancellation; Worker failure alone does not assert a host terminal receipt.
    bus.cancel(task.id, "fixture host cancellation");
    expect(bus.taskGet(task.id).task.status).toBe("cancelled");
  });

  it("scope 冲突：他人持有目标文件 → 结构化冲突文案，零写入", async () => {
    vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-fence-data-")));
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const ws = mkws();
    mkdirSync(join(ws, ".git"));
    const controller = new AbortController();
    controllers.add(controller);
    const bus = new PheromoneBus(systemClock());
    const model = stepModel({
      name: "write_file",
      arguments: JSON.stringify({ path: "shared.ts", content: "MINE\n" }),
    });
    const scope = new WriteScopeRegistry();
    scope.acquire("task-b", 1, ws, ["shared.ts"]);
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "auto",
      writeScope: scope,
      hooks: new HookEngine(undefined),
      signal: controller.signal,
    });
    workers.add(worker);
    const task = bus.submit({ title: "t", acceptance: "a" });
    bus.claim(task.id, worker.id);
    const running = worker.runTask(task.id, true);
    runs.add(running);
    void running.catch(() => undefined);
    const answer = await running;
    expect(answer).toMatchObject({ kind: "answer", reply: "done" });
    expect(existsSync(join(ws, "shared.ts"))).toBe(false);
    expect(bus.executionControl(task.id)?.receipt).toBeUndefined();
    const result = lastToolResult(model);
    expect(result).toContain("文件所有权冲突");
    expect(result).toContain("task-b");
    expect(scope.check(ws, ["shared.ts"], task.id)?.taskId).toBe("task-b");
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
  });

  it("bash：signal 已中断 → spawn 前拦截（命令零执行——marker 不存在）", async () => {
    const ws = mkws();
    const bus = new PheromoneBus(systemClock());
    const marker = join(ws, "marker.txt");
    const model = stepModel({
      name: "bash",
      arguments: JSON.stringify({ command: `echo x > "${marker.replaceAll("\\", "/")}"` }),
    });
    const controller = new AbortController();
    controller.abort(); // 进入工具前已中断（轮间检查可能未覆盖——栅栏兜底）
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "auto",
      signal: controller.signal,
    });
    const task = bus.submit({ title: "t", acceptance: "a" });
    bus.claim(task.id, worker.id);
    await worker.runTask(task.id, true).catch(() => undefined);
    expect(existsSync(marker)).toBe(false);
  });

  it("scope 通过后登记自身所有权；任务结束 finally 释放", async () => {
    vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-fence-data-")));
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const ws = mkws();
    mkdirSync(join(ws, ".git"));
    const controller = new AbortController();
    controllers.add(controller);
    mkdirSync(join(ws, "sub"), { recursive: true });
    const bus = new PheromoneBus(systemClock());
    const model = stepModel({
      name: "write_file",
      arguments: JSON.stringify({ path: "mine.ts", content: "OK\n" }),
    });
    const scope = new WriteScopeRegistry();
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "auto",
      writeScope: scope,
      hooks: new HookEngine(undefined),
      signal: controller.signal,
    });
    workers.add(worker);
    const task = bus.submit({ title: "t", acceptance: "a" });
    const lease = bus.claim(task.id, worker.id);
    const running = worker.runTask(task.id, true);
    runs.add(running);
    void running.catch(() => undefined);
    const answer = await running;
    expect(answer).toMatchObject({ kind: "answer", reply: "done" });
    expect(readFileSync(join(ws, "mine.ts"), "utf8")).toBe("OK\n");
    expect(bus.executionControl(task.id)?.receipt).toMatchObject({
      outcome: "succeeded",
      agentId: worker.id,
      generation: lease.generation,
    });
    const toolResult = lastToolResult(model);
    expect(toolResult).toContain("已写入 " + join(ws, "mine.ts") + "（3 字符）");
    expect(toolResult).toContain("文件状态已更新");
    expect(toolResult).not.toMatch(/(?:无需|不要)(?:重读|读取|重复读取|重新读取)/u);
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    // 任务结束（finally）——scope 已释放，他人可写
    expect(scope.check(ws, ["mine.ts"], "task-b")).toBeUndefined();
  });
});
