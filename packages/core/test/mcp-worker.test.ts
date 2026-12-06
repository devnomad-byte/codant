/**
 * DDD23 C：worker MCP 桥接——工具面条件注入（回归红线：无 MCP=零注入）、
 * 调用路由经权限矩阵（confirm 弹审批/auto 放行）、结果回模型（注入模型）。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { WorkerAnt } from "../src/ant/worker.js";
import type { ApprovalRequest } from "../src/ant/worker.js";
import { McpManager } from "../src/mcp/manager.js";
import { MCP_PROTOCOL_VERSION, protocolRecord } from "../src/mcp/protocol.js";
import type { JsonRpcMessage } from "../src/mcp/contracts.js";
import { readMcpAudit } from "../src/ant/mcp-audit.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import * as GitInfo from "../src/ant/git-info.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  ModelRequest,
  NeutralMessage,
  NeutralResult,
  WireAdapter,
} from "../src/model/types.js";

// Vitest loads TS sources, while the real fixed Worker needs the current compiled JS URL.
// Only relocate the original class; its thread, schema, epoch and close guards stay intact.
vi.mock("../src/mcp/schema-owner.js", async () => import("../dist/mcp/schema-owner.js"));
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in MCP worker fixture");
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
const managers = new Set<McpManager>();
const workers = new Set<WorkerAnt>();
const controllers = new Set<AbortController>();
const operations = new Set<Promise<unknown>>();
const bodies = new Set<{
  sourceClosed: boolean;
  body?: ReadableStream<Uint8Array>;
  response?: Response;
}>();
let blockedCleanup: AggregateError | undefined;
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (managers.size || workers.size || controllers.size || operations.size || bodies.size)
    throw new Error("Original MCP fixture owners retained");
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-mw-data-")));
  vi.stubGlobal("fetch", io.denied);
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const controller of controllers) controller.abort("fixture cleanup");
  for (const worker of workers) {
    try {
      worker.stopSandbox();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const manager of managers) {
    try {
      manager.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled(operations);
  for (const worker of workers) {
    try {
      await worker.drainSandbox();
      worker.assertSandboxSettled();
      worker.readResources.assertSettled(worker);
      worker.imageFiles.assertSettled(worker);
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const manager of managers) {
    try {
      await manager.drain(); // Includes original connection/HTTP bodies and real schema thread exit.
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const owner of bodies)
    if (
      !owner.sourceClosed ||
      owner.response === undefined ||
      (owner.response.body !== null && (owner.body?.locked || !owner.response.bodyUsed))
    )
      failures.push(new Error("Original RAM HTTP response has not closed and released its reader"));
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original MCP fixture owners retained");
    throw blockedCleanup;
  }
  managers.clear();
  workers.clear();
  controllers.clear();
  operations.clear();
  bodies.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

function stepModel(
  steps: { text?: string; toolCall?: { name: string; arguments: string } }[],
): ModelClient & { calls: NeutralMessage[][]; declarations: ModelRequest["tools"][] } {
  const calls: NeutralMessage[][] = [];
  const declarations: ModelRequest["tools"][] = [];
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    stream: io.denied,
    async complete(_bound, request): Promise<NeutralResult> {
      calls.push(request.messages);
      declarations.push(request.tools);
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
    declarations,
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
  } as unknown as ModelClient & {
    calls: NeutralMessage[][];
    declarations: ModelRequest["tools"][];
  };
}

function fakeManager(): { manager: McpManager; requests: JsonRpcMessage[] } {
  const requests: JsonRpcMessage[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input) !== "https://mcp.fixture.invalid/db" || init?.method !== "POST")
      return io.denied();
    init.signal?.throwIfAborted();
    if (typeof init.body !== "string") return io.denied();
    const raw: unknown = JSON.parse(init.body);
    if (!protocolRecord(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string")
      return io.denied();
    const request: JsonRpcMessage = { ...raw, jsonrpc: "2.0" };
    requests.push(request);
    if (request.method === "notifications/initialized" && request.id === undefined) {
      const owner = { sourceClosed: true, response: new Response(null, { status: 202 }) };
      bodies.add(owner);
      return owner.response;
    }
    if (typeof request.id !== "number" || !Number.isSafeInteger(request.id)) return io.denied();
    let result: unknown;
    if (request.method === "initialize") {
      result = {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "db-fixture", version: "1" },
      };
    } else if (request.method === "tools/list") {
      result = {
        tools: [
          {
            name: "query",
            description: "查询数据库",
            inputSchema: { type: "object", properties: { sql: { type: "string" } } },
          },
        ],
      };
    } else if (request.method === "tools/call") {
      if (
        !protocolRecord(request.params) ||
        request.params.name !== "query" ||
        !protocolRecord(request.params.arguments)
      )
        return io.denied();
      result = { content: [{ type: "text", text: "db-result:query" }], isError: false };
    } else return io.denied();
    const owner: { sourceClosed: boolean; body?: ReadableStream<Uint8Array>; response?: Response } =
      { sourceClosed: false };
    bodies.add(owner);
    owner.body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, result })),
        );
        controller.close();
        owner.sourceClosed = true;
      },
    });
    owner.response = new Response(owner.body, { headers: { "content-type": "application/json" } });
    return owner.response;
  };
  const manager = new McpManager(fetchImpl);
  managers.add(manager);
  return { manager, requests };
}

describe("W-M7 worker 桥接", () => {
  it("工具面注入：有 MCP → mcp__db__query 出现且可调用（auto 放行）；无 MCP → 零注入（回归红线）", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mw-"));
    mkdirSync(join(ws, ".git"));
    const bus = new PheromoneBus(systemClock());

    // 有 MCP：turn1 模型调 mcp 工具 → turn2 收结果终稿
    const { manager, requests } = fakeManager();
    const connecting = manager.connectOne("db", {
      url: "https://mcp.fixture.invalid/db",
      protocol_mode: "legacy",
    });
    operations.add(connecting);
    void connecting.catch(() => undefined);
    expect(await connecting).toBe(true);
    const published = manager.tools();
    expect(published).toHaveLength(1);
    const toolName = published[0]?.name;
    if (toolName === undefined) throw new Error("Original published MCP tool missing");
    expect(manager.resolveTool(toolName)).toMatchObject({ server: "db", rawTool: "query" });
    const withModel = stepModel([
      { toolCall: { name: toolName, arguments: JSON.stringify({ sql: "SELECT 1" }) } },
      { text: "查完了" },
    ]);
    const controller = new AbortController();
    controllers.add(controller);
    const withMcp = new WorkerAnt({
      bus,
      modelClient: withModel,
      workspaceRoot: ws,
      getMode: () => "auto",
      mcp: manager,
      hooks: new HookEngine(undefined),
      signal: controller.signal,
    });
    workers.add(withMcp);
    const t1 = bus.submit({ title: "t1", acceptance: "a" });
    const lease = bus.claim(t1.id, withMcp.id);
    const running = withMcp.runTask(t1.id, true);
    operations.add(running);
    void running.catch(() => undefined);
    const answer = await running;
    expect(answer).toMatchObject({ kind: "answer", reply: "查完了" });
    expect(
      withModel.declarations[0]?.some((tool) => "name" in tool && tool.name === toolName),
    ).toBe(true);
    // 工具结果回模型（turn2 消息含 db-result）
    expect(
      (withModel.calls[1] ?? []).some(
        (m) => m.role === "tool" && m.content.includes("db-result:query"),
      ),
    ).toBe(true);
    const tool = answer.history.find(
      (message) => message.role === "tool" && message.toolCallId === "c1",
    );
    if (tool === undefined) throw new Error("Original MCP result missing");
    const audit = readMcpAudit(tool);
    if (audit === undefined) throw new Error("Original MCP audit missing");
    expect(audit).toMatchObject({
      callId: "c1",
      taskId: t1.id,
      agentId: withMcp.id,
      generation: lease.generation,
      outcome: "succeeded",
      isError: false,
      responseKind: "tool-result",
    });
    expect(audit.selection).toEqual(manager.resolveTool(toolName));
    expect(audit.response).toEqual({
      content: [{ type: "text", text: "db-result:query" }],
      isError: false,
    });
    expect(audit.responseSaved).toBeUndefined();
    const calls = requests.filter((request) => request.method === "tools/call");
    expect(calls).toHaveLength(1);
    expect(audit.requestId).toBe(calls[0]?.id);
    expect(bus.executionControl(t1.id)?.receipt).toMatchObject({
      actionId: audit.actionId,
      outcome: "succeeded",
      agentId: withMcp.id,
      generation: lease.generation,
    });
    expect(bus.taskGet(t1.id).task.status).toBe("claimed");

    // 无 MCP：模型调 mcp 工具 → 拒绝说明（回模型）
    const withoutModel = stepModel([
      { toolCall: { name: toolName, arguments: "{}" } },
      { text: "不可用" },
    ]);
    const noController = new AbortController();
    controllers.add(noController);
    const noMcp = new WorkerAnt({
      bus,
      modelClient: withoutModel,
      workspaceRoot: ws,
      getMode: () => "auto",
      hooks: new HookEngine(undefined),
      signal: noController.signal,
    });
    workers.add(noMcp);
    const t2 = bus.submit({ title: "t2", acceptance: "a" });
    bus.claim(t2.id, noMcp.id);
    const noRun = noMcp.runTask(t2.id, true);
    operations.add(noRun);
    void noRun.catch(() => undefined);
    const noAnswer = await noRun;
    expect(noAnswer).toMatchObject({ kind: "answer", reply: "不可用" });
    expect(
      withoutModel.declarations[0]?.some((tool) => "name" in tool && tool.name.startsWith("mcp__")),
    ).toBe(false);
    expect(
      (withoutModel.calls[1] ?? []).some((m) => m.role === "tool" && m.content.includes("错误")),
    ).toBe(true);
    const refused = noAnswer.history.find(
      (message) => message.role === "tool" && message.toolCallId === "c1",
    );
    expect(refused).toMatchObject({
      content: "错误：MCP 工具未包含在本轮实际模型声明中；未发送。",
    });
    if (refused === undefined) throw new Error("Original refusal missing");
    expect(readMcpAudit(refused)).toBeUndefined();
    expect(requests.filter((request) => request.method === "tools/call")).toHaveLength(1);
    expect(bus.executionControl(t2.id)?.receipt).toBeUndefined();
    expect(bus.taskGet(t2.id).task.status).toBe("claimed");
  });

  it("confirm 模式：MCP 工具弹审批（approved 后执行；denied 拒绝说明）", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mw2-"));
    mkdirSync(join(ws, ".git"));
    const bus = new PheromoneBus(systemClock());
    const { manager, requests } = fakeManager();
    const connecting = manager.connectOne("db", {
      url: "https://mcp.fixture.invalid/db",
      protocol_mode: "legacy",
    });
    operations.add(connecting);
    void connecting.catch(() => undefined);
    expect(await connecting).toBe(true);
    const published = manager.tools();
    expect(published).toHaveLength(1);
    const toolName = published[0]?.name;
    if (toolName === undefined) throw new Error("Original published MCP tool missing");
    expect(manager.resolveTool(toolName)).toMatchObject({ server: "db", rawTool: "query" });
    const approvals: ApprovalRequest[] = [];
    let decision: "approved" | "denied" = "approved";
    const ownerId = randomUUID();
    const approvalSnapshots: ReturnType<PheromoneBus["executionControl"]>[] = [];
    const model = stepModel([{ toolCall: { name: toolName, arguments: "{}" } }, { text: "done" }]);
    const controller = new AbortController();
    controllers.add(controller);
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: ws,
      getMode: () => "confirm",
      approvalHandler: async (request) => {
        approvals.push(request);
        const execution = request.execution;
        if (execution === undefined) throw new Error("Original MCP approval execution missing");
        const identity = {
          actionId: execution.actionId,
          agentId: execution.agentId,
          generation: execution.generation,
          fingerprint: execution.fingerprint,
          approvalId: request.approvalId,
          ownerId,
        };
        bus.requestApproval(execution.taskId, identity);
        bus.decideApproval(execution.taskId, { ...identity, decision });
        approvalSnapshots.push(bus.executionControl(execution.taskId));
        return decision;
      },
      mcp: manager,
      hooks: new HookEngine(undefined),
      signal: controller.signal,
    });
    workers.add(worker);
    const task = bus.submit({ title: "t", acceptance: "a" });
    const lease = bus.claim(task.id, worker.id);
    const running = worker.runTask(task.id, true);
    operations.add(running);
    void running.catch(() => undefined);
    const answer = await running;
    expect(answer).toMatchObject({ kind: "answer", reply: "done" });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.tool).toBe(toolName);
    expect(
      (model.calls[1] ?? []).some((m) => m.role === "tool" && m.content.includes("db-result")),
    ).toBe(true);
    const tool = answer.history.find(
      (message) => message.role === "tool" && message.toolCallId === "c1",
    );
    if (tool === undefined) throw new Error("Original approved MCP result missing");
    const audit = readMcpAudit(tool);
    if (audit === undefined) throw new Error("Original approved MCP audit missing");
    expect(audit).toMatchObject({
      callId: "c1",
      taskId: task.id,
      agentId: worker.id,
      generation: lease.generation,
      outcome: "succeeded",
      isError: false,
    });
    expect(audit.selection).toEqual(manager.resolveTool(toolName));
    expect(audit.responseSaved).toBeUndefined();
    expect(approvalSnapshots[0]?.approval).toMatchObject({
      state: "decided",
      decision: "approved",
      actionId: audit.actionId,
      agentId: worker.id,
      generation: lease.generation,
      fingerprint: audit.fingerprint,
      approvalId: approvals[0]?.approvalId,
      ownerId,
    });
    expect(bus.executionControl(task.id)?.approval).toBeUndefined();
    expect(bus.executionControl(task.id)?.receipt).toMatchObject({
      actionId: audit.actionId,
      outcome: "succeeded",
    });
    const approvedCalls = requests.filter((request) => request.method === "tools/call");
    expect(approvedCalls).toHaveLength(1);
    expect(audit.requestId).toBe(approvedCalls[0]?.id);

    // denied 路径
    decision = "denied";
    const model2 = stepModel([{ toolCall: { name: toolName, arguments: "{}" } }, { text: "被拒" }]);
    const deniedController = new AbortController();
    controllers.add(deniedController);
    const worker2 = new WorkerAnt({
      bus,
      modelClient: model2,
      workspaceRoot: ws,
      getMode: () => "confirm",
      approvalHandler: async (request) => {
        approvals.push(request);
        const execution = request.execution;
        if (execution === undefined) throw new Error("Original denied MCP execution missing");
        const identity = {
          actionId: execution.actionId,
          agentId: execution.agentId,
          generation: execution.generation,
          fingerprint: execution.fingerprint,
          approvalId: request.approvalId,
          ownerId,
        };
        bus.requestApproval(execution.taskId, identity);
        bus.decideApproval(execution.taskId, { ...identity, decision });
        approvalSnapshots.push(bus.executionControl(execution.taskId));
        return decision;
      },
      mcp: manager,
      hooks: new HookEngine(undefined),
      signal: deniedController.signal,
    });
    workers.add(worker2);
    const task2 = bus.submit({ title: "t2", acceptance: "a" });
    bus.claim(task2.id, worker2.id);
    const deniedRun = worker2.runTask(task2.id, true);
    operations.add(deniedRun);
    void deniedRun.catch(() => undefined);
    const deniedAnswer = await deniedRun;
    expect(deniedAnswer).toMatchObject({ kind: "answer", reply: "被拒" });
    expect(
      (model2.calls[1] ?? []).some((m) => m.role === "tool" && m.content.includes("被用户拒绝")),
    ).toBe(true);
    expect(approvals).toHaveLength(2);
    expect(approvalSnapshots[1]?.approval).toMatchObject({
      state: "decided",
      decision: "denied",
      approvalId: approvals[1]?.approvalId,
      ownerId,
    });
    expect(bus.executionControl(task2.id)?.approval).toEqual(approvalSnapshots[1]?.approval);
    expect(bus.executionControl(task2.id)?.receipt).toBeUndefined();
    const refused = deniedAnswer.history.find(
      (message) => message.role === "tool" && message.toolCallId === "c1",
    );
    if (refused === undefined) throw new Error("Original denied MCP result missing");
    expect(readMcpAudit(refused)).toBeUndefined();
    expect(requests.filter((request) => request.method === "tools/call")).toHaveLength(1);
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    expect(bus.taskGet(task2.id).task.status).toBe("claimed");
  });
});
