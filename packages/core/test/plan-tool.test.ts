import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  WireAdapter,
} from "../src/model/index.js";
import { WorkerAnt, workerToolSpecs } from "../src/ant/worker.js";
import { parsePlanArgs, renderPlan } from "../src/ant/plan.js";
import type { SessionEvent } from "../src/ant/events.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { planFactSchema } from "../src/context/plan-fact-schema.js";
import { readPlanFact } from "../src/ant/plan-audit.js";
import { envelopesOf } from "../src/ant/history-manager.js";
import { recordOf } from "../src/ant/history-record.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import * as GitInfo from "../src/ant/git-info.js";

const roots: string[] = [];
const workers = new Set<WorkerAnt>();
const writers = new Set<SessionHistoryWriter>();
const runs = new Set<Promise<unknown>>();
const controllers = new Set<AbortController>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in plan fixture");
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
  if (workers.size || writers.size || runs.size) throw new Error("Original plan owners retained");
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
  if (failures.length === 0)
    for (const writer of writers) {
      try {
        await writer.drain();
        if (writer.hasUnconfirmedWork) throw new Error("Original plan writer remains active");
      } catch (error) {
        failures.push(error);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original plan owners retained");
    throw blockedCleanup;
  }
  workers.clear();
  writers.clear();
  runs.clear();
  controllers.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // The selected runTask fixture never enters this legacy cleanup list.
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

function planModel(toolCallsPerTurn: { name: string; arguments: string }[][]): {
  client: ModelClient;
} {
  let turn = 0;
  const nextResult = (): NeutralResult => {
    const calls = turn < toolCallsPerTurn.length ? (toolCallsPerTurn[turn] ?? []) : [];
    turn += 1;
    if (calls.length > 0) {
      return {
        text: "",
        toolCalls: calls.map((c, i) => ({
          callId: `c${turn}-${i}`,
          name: c.name,
          arguments: c.arguments,
        })),
        usage: {},
        finishReason: "tool_use",
        model: "m",
      };
    }
    return { text: "完成", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
  };
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(): Promise<NeutralResult> {
      return nextResult();
    },
    async *stream(): AsyncGenerator<NeutralStreamEvent> {
      const result = nextResult();
      for (const call of result.toolCalls) {
        yield { kind: "tool-call", call };
      }
      if (result.text.length > 0) yield { kind: "text-delta", text: result.text };
      yield { kind: "finish", reason: result.finishReason };
    },
  } as unknown as WireAdapter;
  return {
    client: {
      readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
      async bind() {
        return {
          alias: "m",
          provider: "mock",
          wire: "openai-chat-completions" as const,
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
    } as unknown as ModelClient,
  };
}

describe("DDD30 A：update_plan", () => {
  it("解析：合法/非法 status/空 plan/非对象项", () => {
    const ok = parsePlanArgs(
      JSON.stringify({
        plan: [
          { step: "读取", status: "in_progress" },
          { step: "补测试", status: "pending" },
        ],
      }),
    );
    expect(ok.ok).toBe(true);
    expect(ok.state?.items.length).toBe(2);
    expect(parsePlanArgs(JSON.stringify({ plan: [{ step: "x", status: "doing" }] })).ok).toBe(
      false,
    );
    expect(parsePlanArgs(JSON.stringify({ plan: [] })).ok).toBe(false);
    expect(parsePlanArgs(JSON.stringify({ plan: ["字符串"] })).ok).toBe(false);
    expect(parsePlanArgs("不是JSON").ok).toBe(false);
  });

  it("宽容：多个 in_progress 收下并在说明标注；explanation 透传", () => {
    const result = parsePlanArgs(
      JSON.stringify({
        explanation: "开干",
        plan: [
          { step: "a", status: "in_progress" },
          { step: "b", status: "in_progress" },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.state?.explanation).toContain("开干");
    expect(result.state?.explanation).toContain("收敛");
  });

  it("渲染符号：☐/◐/☑ + 说明行", () => {
    const text = renderPlan({
      items: [
        { step: "一", status: "completed" },
        { step: "二", status: "in_progress" },
        { step: "三", status: "pending" },
      ],
    });
    expect(text).toContain("☑ 一");
    expect(text).toContain("◐ 二");
    expect(text).toContain("☐ 三");
  });

  it("spec 在 workerToolSpecs（runMessage/runTask 双路径同源）", () => {
    expect(workerToolSpecs().map((t) => t.name)).toContain("update_plan");
  });

  it("runMessage：工具执行→plan/updated 事件到 sink→工具结果入史", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-plan30-"));
    mkdirSync(join(ws, ".git"));
    const data = mkdtempSync(join(tmpdir(), "codant-plan-message-data-"));
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const controller = new AbortController();
    controllers.add(controller);
    const bus = new PheromoneBus(systemClock());
    const events: SessionEvent[] = [];
    const history: NeutralMessage[] = [];
    const { client } = planModel([
      [
        {
          name: "update_plan",
          arguments: JSON.stringify({
            explanation: "开工",
            plan: [{ step: "s1", status: "in_progress" }],
          }),
        },
      ],
    ]);
    const worker = new WorkerAnt({
      bus,
      modelClient: client,
      workspaceRoot: ws,
      getMode: () => "auto",
      signal: controller.signal,
      hooks: new HookEngine(undefined),
    });
    workers.add(worker);
    const sessionTask = bus.submit({ title: "会话", acceptance: "a" });
    const lease = bus.claim(sessionTask.id, worker.id);
    const writer = new SessionHistoryWriter(join(data, "sessions"), "s1");
    writers.add(writer);
    let persisted = 0;
    const persistHistory = async (): Promise<void> => {
      const end = history.length;
      const payload = envelopesOf(history.slice(persisted, end))
        .map((item) => JSON.stringify(recordOf(item.message, item.source, item)) + "\n")
        .join("");
      if (payload.length > 0) await writer.append(payload);
      persisted = end;
    };
    const running = worker.runMessage({
      sessionId: "s1",
      taskId: sessionTask.id,
      generation: lease.generation,
      text: "建计划",
      projectDoc: { content: "", files: [], truncated: false },
      history,
      persistMailbox: persistHistory,
      sink: { emit: (event) => events.push(event) },
      signal: controller.signal,
    });
    runs.add(running);
    void running.catch(() => undefined);
    await expect(running).resolves.toMatchObject({ reply: "完成" });
    // The Session host persists the final assistant after the original Worker returns.
    const savedTail = persistHistory();
    runs.add(savedTail);
    await savedTail;
    const planEvent = events.find((e) => e.type === "plan/updated");
    expect(planEvent).toBeDefined();
    expect(planEvent?.plan?.[0]?.step).toBe("s1");
    expect(planEvent?.planExplanation).toBe("开工");
    const toolMsg = history.find((m) => m.role === "tool");
    expect(typeof toolMsg?.content === "string" ? toolMsg.content : "").toContain("◐ s1");
    if (toolMsg === undefined || toolMsg.role !== "tool")
      throw new Error("Original plan result missing");
    expect(toolMsg.name).toBe("update_plan");
    expect(
      history.some(
        (m) =>
          m.role === "assistant" &&
          m.toolCalls?.some(
            (call) => call.callId === toolMsg.toolCallId && call.name === "update_plan",
          ),
      ),
    ).toBe(true);
    const fact = planFactSchema.parse(readPlanFact(toolMsg));
    expect(fact).toMatchObject({
      taskId: sessionTask.id,
      rootTaskId: sessionTask.rootTaskId,
      agentId: worker.id,
      generation: lease.generation,
      revision: 1,
      sourceRecord: { toolCallId: toolMsg.toolCallId },
      plan: [{ step: "s1", status: "in_progress" }],
      explanation: "开工",
    });
    expect(planEvent?.planFact).toEqual(fact);
    await writer.drain();
    expect(writer.hasUnconfirmedWork).toBe(false);
    expect(persisted).toBe(history.length);
    const records = readFileSync(join(writer.dir, "s1.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const results = records.filter(
      (row) => row.role === "tool" && row.toolCallId === toolMsg.toolCallId,
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      recordId: fact.sourceRecord.recordId,
      name: "update_plan",
      content: toolMsg.content,
      planFact: fact,
    });
    expect(
      records
        .slice(0, records.indexOf(results[0] ?? {}))
        .some(
          (row) =>
            row.role === "assistant" &&
            Array.isArray(row.toolCalls) &&
            row.toolCalls.some(
              (call: { callId?: string; name?: string }) =>
                call.callId === toolMsg.toolCallId && call.name === "update_plan",
            ),
        ),
    ).toBe(true);
    expect(bus.taskGet(sessionTask.id).task.status).toBe("claimed");
    expect(bus.taskGet(sessionTask.id).lease).toMatchObject({
      agentId: lease.agentId,
      generation: lease.generation,
    });
  });

  it("plan 模式拒绝：工具结果含提示且无事件", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-plan30b-"));
    mkdirSync(join(ws, ".git"));
    vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-plan-denied-data-")));
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const controller = new AbortController();
    controllers.add(controller);
    const bus = new PheromoneBus(systemClock());
    const events: SessionEvent[] = [];
    const history: NeutralMessage[] = [];
    const { client } = planModel([
      [
        {
          name: "update_plan",
          arguments: JSON.stringify({ plan: [{ step: "x", status: "pending" }] }),
        },
      ],
    ]);
    const worker = new WorkerAnt({
      bus,
      modelClient: client,
      workspaceRoot: ws,
      getMode: () => "plan",
      signal: controller.signal,
      hooks: new HookEngine(undefined),
    });
    workers.add(worker);
    const sessionTask = bus.submit({ title: "会话2", acceptance: "a" });
    const lease = bus.claim(sessionTask.id, worker.id);
    const running = worker.runMessage({
      sessionId: "s2",
      taskId: sessionTask.id,
      generation: lease.generation,
      text: "建计划",
      projectDoc: { content: "", files: [], truncated: false },
      history,
      sink: { emit: (event) => events.push(event) },
      signal: controller.signal,
    });
    runs.add(running);
    void running.catch(() => undefined);
    await expect(running).resolves.toMatchObject({ reply: "完成" });
    expect(events.some((e) => e.type === "plan/updated")).toBe(false);
    const toolMsg = history.find((m) => m.role === "tool");
    expect(typeof toolMsg?.content === "string" ? toolMsg.content : "").toContain("计划模式");
    if (toolMsg === undefined || toolMsg.role !== "tool")
      throw new Error("Original plan refusal missing");
    expect(toolMsg.name).toBe("update_plan");
    expect(readPlanFact(toolMsg)).toBeUndefined();
    expect(
      history.some(
        (m) =>
          m.role === "assistant" &&
          m.toolCalls?.some(
            (call) => call.callId === toolMsg.toolCallId && call.name === "update_plan",
          ),
      ),
    ).toBe(true);
    expect(bus.taskGet(sessionTask.id).task.status).toBe("claimed");
  });

  it("runTask 路径：执行 update_plan 并返回答案，Task 终结由宿主确认", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-plan30c-"));
    mkdirSync(join(ws, ".git"));
    const data = mkdtempSync(join(tmpdir(), "codant-plan-data-"));
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const controller = new AbortController();
    controllers.add(controller);
    const bus = new PheromoneBus(systemClock());
    const { client } = planModel([
      [
        {
          name: "update_plan",
          arguments: JSON.stringify({ plan: [{ step: "围猎步骤", status: "completed" }] }),
        },
      ],
    ]);
    const worker = new WorkerAnt({
      bus,
      modelClient: client,
      workspaceRoot: ws,
      getMode: () => "auto",
      signal: controller.signal,
      hooks: new HookEngine(undefined),
    });
    workers.add(worker);
    const task = bus.submit({ title: "t", acceptance: "a" });
    const originalLease = bus.claim(task.id, worker.id);
    const history: NeutralMessage[] = [];
    const writer = new SessionHistoryWriter(join(data, "tasks"), task.id);
    writers.add(writer);
    let persisted = 0;
    const running = worker.runTask(task.id, true, {
      history,
      persistHistory: async () => {
        const end = history.length;
        const payload = envelopesOf(history.slice(persisted, end))
          .map((item) => JSON.stringify(recordOf(item.message, item.source, item)) + "\n")
          .join("");
        if (payload.length > 0) await writer.append(payload);
        persisted = end;
      },
    });
    runs.add(running);
    const result = await running;
    expect(result).toMatchObject({ kind: "answer", reply: "完成" });
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    expect(bus.taskGet(task.id).lease).toMatchObject({
      agentId: originalLease.agentId,
      generation: originalLease.generation,
    });
    expect(result.history.length).toBeGreaterThan(0);
    const tools = result.history.filter(
      (message) => message.role === "tool" && message.name === "update_plan",
    );
    expect(tools).toHaveLength(1);
    const tool = tools[0];
    if (tool === undefined || tool.role !== "tool")
      throw new Error("Original plan tool result missing");
    expect(tool.content).toBe("☑ 围猎步骤");
    const fact = planFactSchema.parse(readPlanFact(tool));
    expect(fact).toMatchObject({
      taskId: task.id,
      rootTaskId: task.rootTaskId,
      agentId: worker.id,
      generation: 1,
      revision: 1,
      plan: [{ step: "围猎步骤", status: "completed" }],
    });
    await writer.drain();
    expect(writer.hasUnconfirmedWork).toBe(false);
    expect(persisted).toBe(history.length);
    const raw = readFileSync(join(writer.dir, task.id + ".jsonl"), "utf8");
    const records = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const resultRows = records.filter(
      (row) => row.role === "tool" && row.toolCallId === tool.toolCallId,
    );
    expect(resultRows).toHaveLength(1);
    expect(resultRows[0]).toMatchObject({
      recordId: fact.sourceRecord.recordId,
      name: "update_plan",
      content: "☑ 围猎步骤",
      planFact: fact,
    });
    const toolIndex = records.indexOf(resultRows[0] ?? {});
    expect(
      records
        .slice(0, toolIndex)
        .some(
          (row) =>
            row.role === "assistant" &&
            Array.isArray(row.toolCalls) &&
            row.toolCalls.some(
              (call: { callId?: string; name?: string }) =>
                call.callId === tool.toolCallId && call.name === "update_plan",
            ),
        ),
    ).toBe(true);
  });
});
