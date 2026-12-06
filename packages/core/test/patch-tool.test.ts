/** DDD25 C：apply_patch 工具接线——spec 在面/权限矩阵/审批回调/hunt 可用/与 edit_file 并存。 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { WorkerAnt, workerToolSpecs } from "../src/ant/worker.js";
import type { ApprovalRequest } from "../src/ant/worker.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  ModelRequest,
  NeutralMessage,
  NeutralResult,
  WireAdapter,
} from "../src/model/types.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { HookEngine } from "../src/hooks.js";
import { envelopesOf } from "../src/ant/history-manager.js";
import { recordOf } from "../src/ant/history-record.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import * as GitInfo from "../src/ant/git-info.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

const workers = new Set<WorkerAnt>();
const writers = new Set<SessionHistoryWriter>();
const runs = new Set<Promise<unknown>>();
const controllers = new Set<AbortController>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in patch fixture");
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
  if (workers.size || writers.size || runs.size || controllers.size)
    throw new Error("Original patch owners retained");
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
        if (writer.hasUnconfirmedWork) throw new Error("Original patch writer remains active");
      } catch (error) {
        failures.push(error);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original patch owners retained");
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
  // Owned fixture directories, original history, backups and staging remain available for review.
});

function stepModel(
  toolCall: { name: string; arguments: string } | null,
): ModelClient & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    stream: io.denied,
    async complete(_bound, request): Promise<NeutralResult> {
      calls.push({ ...request, messages: [...request.messages] });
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
  } as unknown as ModelClient & { calls: ModelRequest[] };
}

describe("W-P5 工具面与权限", () => {
  it("spec 在 workerToolSpecs（含格式示例）；与 edit_file 并存", () => {
    const names = workerToolSpecs().map((t) => t.name);
    expect(names).toContain("apply_patch");
    expect(names).toContain("edit_file");
    const spec = workerToolSpecs().find((t) => t.name === "apply_patch");
    expect(spec?.description).toContain("Begin Patch");
    expect(spec?.description).toContain("多文件");
  });

  it("hunt 路径：模型调用 apply_patch 成功应用（auto 放行）+ 工具面含 spec", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-patch-ws-"));
    mkdirSync(join(ws, ".git"));
    const data = mkdtempSync(join(tmpdir(), "codant-patch-data-"));
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const controller = new AbortController();
    controllers.add(controller);
    writeFileSync(join(ws, "a.ts"), "one\ntwo\n", "utf8");
    const model = stepModel({
      name: "apply_patch",
      arguments: JSON.stringify({
        patch: "*** Begin Patch\n*** Update File: a.ts\n@@\n-two\n+TWO\n*** End Patch",
      }),
    });
    const bus = new PheromoneBus(systemClock());
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "auto",
      signal: controller.signal,
      hooks: new HookEngine(undefined),
    });
    workers.add(worker);
    // 预读（read-before-edit）
    recordFixtureRead(worker.readFileState, join(ws, "a.ts"));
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
    const run = { task, originalLease, history, writer, running, persisted: () => persisted };
    expect(await run.running).toMatchObject({ kind: "answer", reply: "done" });
    expect(bus.taskGet(run.task.id).task.status).toBe("claimed");
    expect(bus.taskGet(run.task.id).lease).toMatchObject({
      agentId: run.originalLease.agentId,
      generation: run.originalLease.generation,
    });
    const control = bus.executionControl(run.task.id);
    expect(control?.approval).toBeUndefined();
    expect(control?.receipt).toMatchObject({
      outcome: "succeeded",
      agentId: worker.id,
      generation: run.originalLease.generation,
    });
    // 工具面含 apply_patch
    const tools = model.calls[0]?.tools;
    expect((tools ?? []).some((t) => "name" in t && t.name === "apply_patch")).toBe(true);
    // 第二轮模型收到成功摘要
    expect(model.calls).toHaveLength(2);
    const tool = model.calls[1]?.messages.find(
      (message) => message.role === "tool" && message.name === "apply_patch",
    );
    if (tool?.role !== "tool" || typeof tool.content !== "string")
      throw new Error("Original patch result missing");
    expect(tool.content).toContain("补丁已完整应用。");
    expect(tool.content).toContain("已更新 a.ts");
    const facts = tool.content.split("完整逐操作事实：")[1];
    if (facts === undefined) throw new Error("Original patch operation facts missing");
    expect(JSON.parse(facts)).toMatchObject([
      {
        hunkIndex: 0,
        kind: "update",
        file: "a.ts",
        target: "a.ts",
        status: "completed",
        targetPublished: true,
        sourceRemoved: false,
      },
    ]);
    expect(readFileSync(join(ws, "a.ts"), "utf8")).toBe("one\nTWO\n");
    const auditContent = tool.content;
    {
      await run.writer.drain();
      expect(run.writer.hasUnconfirmedWork).toBe(false);
      expect(run.persisted()).toBe(run.history.length);
      const raw = readFileSync(join(run.writer.dir, run.task.id + ".jsonl"), "utf8");
      const records = raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const tools = records.filter((row) => row.role === "tool" && row.name === "apply_patch");
      expect(tools).toHaveLength(1);
      const tool = tools[0];
      if (tool === undefined) throw new Error("Original patch tool record missing");
      expect(tool.content).toBe(auditContent);
      expect(tool.toolCallId).toBe("c1");
      expect(
        records
          .slice(0, records.indexOf(tool))
          .some(
            (row) =>
              row.role === "assistant" &&
              Array.isArray(row.toolCalls) &&
              row.toolCalls.some(
                (call: { callId?: string; name?: string }) =>
                  call.callId === tool.toolCallId && call.name === "apply_patch",
              ),
          ),
      ).toBe(true);
    }
  });

  it("confirm 模式：审批回调（显示目标与冻结计划）；denied 后模型收到拒绝", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-patch-ws-"));
    mkdirSync(join(ws, ".git"));
    const data = mkdtempSync(join(tmpdir(), "codant-patch-data-"));
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const controller = new AbortController();
    controllers.add(controller);
    writeFileSync(join(ws, "a.ts"), "x\n", "utf8");
    const approvals: ApprovalRequest[] = [];
    const model = stepModel({
      name: "apply_patch",
      arguments: JSON.stringify({
        patch: "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** End Patch",
      }),
    });
    const bus = new PheromoneBus(systemClock());
    const ownerId = randomUUID();
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "confirm",
      signal: controller.signal,
      hooks: new HookEngine(undefined),
      approvalHandler: async (request) => {
        approvals.push(request);
        const execution = request.execution;
        if (execution === undefined) throw new Error("Original patch approval identity missing");
        const identity = {
          actionId: execution.actionId,
          agentId: execution.agentId,
          generation: execution.generation,
          fingerprint: execution.fingerprint,
          approvalId: request.approvalId,
          ownerId,
        };
        bus.requestApproval(execution.taskId, identity);
        bus.decideApproval(execution.taskId, { ...identity, decision: "denied" });
        return "denied";
      },
    });
    workers.add(worker);
    recordFixtureRead(worker.readFileState, join(ws, "a.ts"));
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
    const run = { task, originalLease, history, writer, running, persisted: () => persisted };
    expect(await run.running).toMatchObject({ kind: "answer", reply: "done" });
    expect(bus.taskGet(run.task.id).task.status).toBe("claimed");
    expect(bus.taskGet(run.task.id).lease).toMatchObject({
      agentId: run.originalLease.agentId,
      generation: run.originalLease.generation,
    });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.tool).toBe("apply_patch");
    const request = approvals[0],
      execution = request?.execution;
    if (request === undefined || execution === undefined)
      throw new Error("Original patch approval missing");
    expect(request.path.split("\n")).toEqual([join(ws, "a.ts")]);
    expect(request.preview).toContain("补丁只读规划已完成");
    expect(request.preview).toContain(
      "有序计划：" +
        JSON.stringify(
          JSON.stringify([
            { index: 1, kind: "update", path: "a.ts", sourceBytes: 2, plannedBytes: 2 },
          ]),
        ),
    );
    expect(execution).toMatchObject({
      taskId: run.task.id,
      agentId: worker.id,
      generation: run.originalLease.generation,
    });
    const control = bus.executionControl(run.task.id);
    expect(control?.approval).toMatchObject({
      state: "decided",
      decision: "denied",
      source: "interactive",
      ownerId,
      approvalId: request.approvalId,
      actionId: execution.actionId,
      agentId: execution.agentId,
      generation: execution.generation,
      fingerprint: execution.fingerprint,
    });
    expect(control?.receipt).toBeUndefined();
    expect(control?.activeAction).toBeUndefined();
    expect(model.calls).toHaveLength(2);
    const tool = model.calls[1]?.messages.find(
      (message) => message.role === "tool" && message.name === "apply_patch",
    );
    if (tool?.role !== "tool" || typeof tool.content !== "string")
      throw new Error("Original denied patch result missing");
    expect(tool.content).toBe("操作被用户拒绝（Denied）。请调整方法，不要绕过此拒绝。");
    // 零写入
    expect(readFileSync(join(ws, "a.ts"), "utf8")).toBe("x\n");
    const auditContent = tool.content;
    {
      await run.writer.drain();
      expect(run.writer.hasUnconfirmedWork).toBe(false);
      expect(run.persisted()).toBe(run.history.length);
      const raw = readFileSync(join(run.writer.dir, run.task.id + ".jsonl"), "utf8");
      const records = raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const tools = records.filter((row) => row.role === "tool" && row.name === "apply_patch");
      expect(tools).toHaveLength(1);
      const tool = tools[0];
      if (tool === undefined) throw new Error("Original patch tool record missing");
      expect(tool.content).toBe(auditContent);
      expect(tool.toolCallId).toBe("c1");
      expect(
        records
          .slice(0, records.indexOf(tool))
          .some(
            (row) =>
              row.role === "assistant" &&
              Array.isArray(row.toolCalls) &&
              row.toolCalls.some(
                (call: { callId?: string; name?: string }) =>
                  call.callId === tool.toolCallId && call.name === "apply_patch",
              ),
          ),
      ).toBe(true);
    }
  });
});
