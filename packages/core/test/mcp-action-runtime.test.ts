import { McpSchemaOwner } from "../dist/mcp/schema-owner.js";
import { HookEngine } from "../src/hooks.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { prepareMcpRound, adoptMcpRound, registerMcpCalls } from "../src/ant/mcp-round.js";
import { attachMcpAudit } from "../src/ant/mcp-audit.js";
import { envelopesOf } from "../src/ant/history-manager.js";
import { recordOf } from "../src/ant/history-record.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import type { TaskToolCapture } from "../src/ant/tool-step.js";
import type { ToolResult } from "../src/ant/tools.js";
import type { ModelClient } from "../src/model/client.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { modelCapacitySchema, resolveCapacityConfig } from "../src/model/capacity-config.js";
import type { ModelRequest, NeutralMessage, ToolCallBlock, ToolSpec } from "../src/model/types.js";
import { MCP_PROTOCOL_VERSION, protocolRecord } from "../src/mcp/protocol.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { ReadFileState } from "../src/ant/scout.js";
import type { PermissionMode } from "../src/ant/permission.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { McpManager } from "../src/mcp/manager.js";
import type { JsonRpcMessage } from "../src/mcp/contracts.js";
import { ExecPolicyManager } from "../src/sandbox/policy-manager.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

// Same source relocation as mcp-worker: the original fixed worker, schema, epoch and exit remain real.
vi.mock("../src/mcp/schema-owner.js", async () => import("../dist/mcp/schema-owner.js"));
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected external or model access in MCP action fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));
const stores: TaskStore[] = [];
const managers = new Set<McpManager>(),
  writers = new Set<SessionHistoryWriter>();
const hooks = new Set<HookEngine>(),
  controllers = new Set<AbortController>();
const operations = new Set<Promise<unknown>>(),
  readers = new Map<ToolReadOwner, object>();
const fileOwners = new FileExecutionFixtures();
const capacities = new Set<ModelCapacityOwner>();
const releases = new Set<() => void>();
const bodies = new Set<{
  sourceClosed: boolean;
  body?: ReadableStream<Uint8Array>;
  response?: Response;
}>();
let data = "",
  blockedCleanup: AggregateError | undefined;

function gate() {
  let resolve!: () => void;
  const waiting = new Promise<void>((done) => {
    resolve = done;
  });
  const release = () => {
    releases.delete(release);
    resolve();
  };
  releases.add(release);
  return { waiting, release };
}

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (
    stores.length ||
    managers.size ||
    writers.size ||
    hooks.size ||
    controllers.size ||
    operations.size ||
    readers.size ||
    bodies.size ||
    fileOwners.size ||
    capacities.size ||
    releases.size
  )
    throw new Error("Original MCP action fixture retained");
  data = mkdtempSync(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-mcp-action-data-"),
  );
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const release of [...releases]) release();
  for (const controller of controllers) controller.abort(new Error("MCP fixture cleanup"));
  for (const manager of managers) {
    try {
      manager.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const engine of hooks) {
    try {
      engine.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled(operations);
  for (const owner of [...managers, ...hooks]) {
    try {
      await owner.drain();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const capacity of capacities) {
    try {
      capacity.close();
      await capacity.drain();
      expect(capacity.hasActiveWork).toBe(false);
      expect(capacity.snapshot()).toMatchObject({
        status: "closed",
        requests: [],
        bodies: { count: 0, bytes: 0 },
      });
    } catch (cause) {
      failures.push(cause);
    }
  }
  fileOwners.close();
  for (const [reader, scope] of readers) {
    try {
      expect(await reader.drain()).toEqual([]);
      reader.assertSettled(scope);
      expect(reader.hasActiveWork).toBe(false);
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const writer of writers) {
    try {
      await writer.drain();
      expect(writer.hasUnconfirmedWork).toBe(false);
      expect(await writer.hasPending()).toBe(false);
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
      failures.push(new Error("Original RAM HTTP body has not closed and released"));
  if (failures.length === 0)
    for (const store of stores) {
      try {
        store.close();
        expect(store.isOpen).toBe(false);
      } catch (cause) {
        failures.push(cause);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original MCP action owners retained");
    throw blockedCleanup;
  }
  stores.length = 0;
  managers.clear();
  writers.clear();
  hooks.clear();
  controllers.clear();
  operations.clear();
  readers.clear();
  bodies.clear();
  capacities.clear();
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Durable unknown facts remain; no fixture deletion or forced close.

async function fixture(options: { capacity?: boolean; hook?: boolean } = {}) {
  const root = mkdtempSync(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-mcp-action-"),
  );
  const db = join(root, "task.sqlite"),
    store = new TaskStore(db);
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "MCP fixture" });
  const claim = bus.claim(task.id, "worker");
  const controller = new AbortController();
  controllers.add(controller);
  let liveMode: PermissionMode = "confirm";
  const original = fileOwners.create(
    bus,
    task.id,
    "worker",
    claim.generation,
    () => liveMode,
    controller.signal,
  );
  const state = {
    result: { content: [{ type: "text", text: "written" }] } as unknown,
    toolResponseWait: undefined as Promise<void> | undefined,
    tools: [
      {
        name: "write",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        },
      },
    ],
  };
  const calls = vi.fn();
  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input) !== "https://mcp.fixture.invalid/server" || init?.method !== "POST")
      return external.denied();
    init.signal?.throwIfAborted();
    if (typeof init.body !== "string") return external.denied();
    const raw: unknown = JSON.parse(init.body);
    if (!protocolRecord(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string")
      return external.denied();
    const request: JsonRpcMessage = { ...raw, jsonrpc: "2.0" };
    if (request.method === "notifications/initialized" && request.id === undefined) {
      const response = new Response(null, { status: 202 });
      bodies.add({ sourceClosed: true, response });
      return response;
    }
    if (typeof request.id !== "number" || !Number.isSafeInteger(request.id))
      return external.denied();
    let result: unknown;
    if (request.method === "initialize")
      result = {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      };
    else if (request.method === "tools/list") result = { tools: state.tools };
    else if (request.method === "tools/call") {
      if (
        !protocolRecord(request.params) ||
        request.params.name !== "write" ||
        !protocolRecord(request.params.arguments) ||
        request.params.arguments.value !== "fixture"
      )
        return external.denied();
      calls(request);
      if (state.toolResponseWait !== undefined) await state.toolResponseWait;
      result = state.result;
    } else return external.denied();
    const owner: { sourceClosed: boolean; body?: ReadableStream<Uint8Array>; response?: Response } =
      { sourceClosed: false };
    bodies.add(owner);
    owner.body = new ReadableStream<Uint8Array>({
      start(sink) {
        sink.enqueue(
          new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, result })),
        );
        sink.close();
        owner.sourceClosed = true;
      },
    });
    owner.response = new Response(owner.body, { headers: { "content-type": "application/json" } });
    return owner.response;
  };
  let capacity: ModelCapacityOwner | undefined;
  if (options.capacity) {
    capacity = new ModelCapacityOwner();
    capacities.add(capacity);
    const config = modelCapacitySchema.parse({
      groups: {
        fixture: {
          scope: "account",
          max_concurrency: 1,
          source_kind: "user",
          source: "RAM test fixture",
          observed_at: "2026-11-04",
        },
      },
    });
    capacity.apply(
      1,
      resolveCapacityConfig(config, {}, {}, { server: { capacity_groups: ["fixture"] } }),
    );
  }
  const actualCapacity = capacity;
  const capacityClient: Pick<ModelClient, "capacityForMcp"> | undefined =
    actualCapacity === undefined
      ? undefined
      : {
          async capacityForMcp(name, config, context = {}): Promise<ModelCapacityReference> {
            if (name !== "server" || config.capacity_groups?.join(",") !== "fixture")
              return external.denied();
            return Object.freeze({
              owner: actualCapacity,
              binding: actualCapacity.bind({ kind: "mcp", name }),
              configRevision: 1,
              context: Object.freeze({ ...context, purpose: "mcp" as const }),
            });
          },
        };
  const mcp = new McpManager(fetchImpl, undefined, capacityClient);
  managers.add(mcp);
  const connecting = mcp.connectOne("server", {
    url: "https://mcp.fixture.invalid/server",
    protocol_mode: "legacy",
    ...(actualCapacity === undefined ? {} : { capacity_groups: ["fixture"] }),
  });
  operations.add(connecting);
  await expect(connecting).resolves.toBe(true);
  const approve: ApprovalHandler = async (request) => {
    const e = request.execution;
    if (e) {
      const identity = {
        approvalId: request.approvalId,
        ownerId: "owner",
        actionId: e.actionId,
        agentId: e.agentId,
        generation: e.generation,
        fingerprint: e.fingerprint,
      };
      if (e.grantId) bus.recordSessionGrant(e.taskId, { ...identity, grantId: e.grantId });
      else {
        bus.requestApproval(e.taskId, identity);
        bus.decideApproval(e.taskId, { ...identity, decision: "approved_for_session" });
      }
    }
    return "approved_for_session";
  };
  const approvalHandler = vi.fn(approve),
    readFileState = new ReadFileState();
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const engine = new HookEngine(
    options.hook ? { pre_tool_use: "fixture-hook-never-executed" } : {},
    { log: () => undefined },
  );
  hooks.add(engine);
  const writer = new SessionHistoryWriter(join(data, "tasks"), task.id);
  writers.add(writer);
  const history: NeutralMessage[] = [];
  let persisted = 0;
  const authority = new WorkerWriteAuthority(
    bus,
    "worker",
    controller.signal,
    undefined,
    undefined,
    original.getExecution,
  );
  const tools = new WorkerToolExecution({
    modelClient,
    readResources,
    readScope,
    bus,
    id: "worker",
    ...original,
    workspaceRoot: root,
    signal: controller.signal,
    approvalHandler,
    authority,
    readFileState,
    writeContext: { workspaceRoot: root, backupDir: join(root, "backup"), readFileState },
    sandbox: () => {
      throw new Error("No sandbox in MCP-only fixture");
    },
    bashPolicy: async () => new ExecPolicyManager(),
    sessionApproved: new Set(),
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp,
    proxyEnv: undefined,
  });
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("missing task");
    return row.value.execution;
  };
  const run = (mode: PermissionMode = "confirm", currentMode: PermissionMode = mode) => {
    liveMode = currentMode;
    const running = (async () => {
      const prepared = await prepareMcpRound(mcp, "worker");
      const spec = prepared.tools.find((tool): tool is ToolSpec => {
        if (!("name" in tool)) return false;
        const selected = prepared.selections.get(tool.name);
        return selected?.server === "server" && selected.rawTool === "write";
      });
      if (spec === undefined)
        throw new Error("Actual MCP catalog did not declare the fixture tool");
      const request: Pick<ModelRequest, "tools"> = { tools: [spec] }; // RAM declaration, not a provider request.
      const declaration = adoptMcpRound(prepared, request.tools);
      const call: ToolCallBlock = {
        name: spec.name,
        arguments: '{"value":"fixture"}',
        callId: randomUUID(),
      };
      registerMcpCalls([call], declaration);
      history.push({ role: "assistant", content: "", toolCalls: [call] });
      let acquired: Extract<NeutralMessage, { role: "tool" }> | undefined;
      const mcpSelection = declaration.selections.get(call.name),
        mcpProjection = declaration.projections.get(call.name);
      const capture: TaskToolCapture = {
        invocation: { callId: call.callId, turnId: randomUUID() },
        mcpCallId: call.callId,
        ...(mcpSelection === undefined ? {} : { mcpSelection }),
        ...(mcpProjection === undefined ? {} : { mcpProjection }),
        capture(result: ToolResult) {
          if (acquired !== undefined) return;
          acquired = {
            role: "tool",
            toolCallId: call.callId,
            name: call.name,
            content: result.output,
          };
          if (result.mcpAudit !== undefined) attachMcpAudit(acquired, result.mcpAudit);
          history.push(acquired);
        },
        captureHook: external.denied,
        persist: async () => {
          if (acquired === undefined) throw new Error("No acquired MCP result to persist");
          const end = history.length;
          const payload = envelopesOf(history.slice(persisted, end))
            .map((item) => JSON.stringify(recordOf(item.message, item.source, item)) + "\n")
            .join("");
          if (payload.length > 0) {
            const appending = writer.append(payload);
            operations.add(appending);
            await appending;
          }
          await writer.drain();
          if (writer.hasUnconfirmedWork)
            throw new Error("Original acquired MCP audit write is unconfirmed");
          persisted = end;
        },
      };
      const result = await tools.executeWithHooksResult(call.name, call.arguments, {
        taskId: task.id,
        generation: claim.generation,
        mode,
        sessionId: task.id,
        engine,
        taskCapture: capture,
      });
      if (acquired === undefined || persisted !== history.length)
        throw new Error("Actual acquired result was not persisted");
      const rows: unknown[] = readFileSync(join(writer.dir, task.id + ".jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown);
      const tool = rows.find(
        (row) => protocolRecord(row) && row.role === "tool" && row.toolCallId === call.callId,
      );
      const assistant = rows.find(
        (row) =>
          protocolRecord(row) &&
          row.role === "assistant" &&
          Array.isArray(row.toolCalls) &&
          row.toolCalls.some((item) => protocolRecord(item) && item.callId === call.callId),
      );
      expect(tool).toMatchObject({
        role: "tool",
        name: call.name,
        toolCallId: call.callId,
        content: result.output,
      });
      expect(assistant).toBeDefined();
      if (result.mcpAudit !== undefined)
        expect(tool).toMatchObject({
          mcpAudit: {
            taskId: task.id,
            callId: call.callId,
            actionId: result.mcpAudit.actionId,
            selection: result.mcpAudit.selection,
          },
        });
      return result.output;
    })();
    operations.add(running);
    void running.catch(() => undefined);
    return running;
  };
  return {
    root,
    db,
    store,
    bus,
    task,
    mcp,
    calls,
    controller,
    state,
    approve,
    approvalHandler,
    execution,
    tools,
    run,
    authority,
    engine,
    original,
    capacity: actualCapacity,
    setMode: (mode: PermissionMode) => {
      liveMode = mode;
    },
    writer,
    readResources,
    readScope,
  };
}

it("holds durable global resources before send, persists receipts and reuses only the same connection grant", async () => {
  const rejected: { kind: "prepare" | "validate"; elapsedMs: number; cause: unknown }[] = [];
  const original = McpSchemaOwner.prototype.run;
  const observed = vi.spyOn(McpSchemaOwner.prototype, "run").mockImplementation(function (
    this: McpSchemaOwner,
    ...args
  ) {
    const started = performance.now();
    const pending = original.apply(this, args);
    void pending.catch((cause: unknown) => {
      rejected.push({ kind: args[0].kind, elapsedMs: performance.now() - started, cause });
    });
    return pending; // Preserve the exact original Promise, parameters, epoch and deadline.
  });
  try {
    const f = await fixture();
    f.calls.mockImplementation(() =>
      expect(f.execution()?.activeAction).toMatchObject({
        kind: "mcp",
        resources: [{ kind: "global" }],
      }),
    );
    expect(await f.run()).toBe("written");
    expect(f.execution()?.receipt?.outcome).toBe("succeeded");
    await f.run();
    expect(f.approvalHandler.mock.calls[1]?.[0].execution?.grantId).toBeDefined();
    await f.mcp.reconnect("server");
    await f.run();
    expect(f.approvalHandler.mock.calls[2]?.[0].execution?.grantId).toBeUndefined();
    f.mcp.close();
  } catch (failure) {
    if (rejected.length > 0) {
      const error = new AggregateError(
        [failure, ...rejected.map((entry) => entry.cause)],
        "Original first MCP initialization and schema cause retained",
        { cause: rejected[0]?.cause },
      );
      Object.defineProperty(error, "schemaObservations", {
        enumerable: true,
        value: rejected.map(({ kind, elapsedMs }) => ({ kind, elapsedMs })),
      });
      throw error;
    }
    throw failure;
  } finally {
    observed.mockRestore();
  }
});
it("does not accept an approved string without the durable decision", async () => {
  const f = await fixture();
  f.approvalHandler.mockResolvedValue("approved");
  await expect(f.run()).rejects.toThrow("approval");
  expect(f.calls).not.toHaveBeenCalled();
  f.mcp.close();
});

it("refuses a refreshed connection after approval instead of using the new route", async () => {
  const f = await fixture();
  f.approvalHandler.mockImplementation(async (request) => {
    const answer = await f.approve(request);
    await f.mcp.reconnect("server");
    return answer;
  });
  expect(await f.run()).toContain("连接");
  expect(f.calls).not.toHaveBeenCalled();
  f.mcp.close();
});

it("checks synchronous cancellation after durable begin and preserves a typed final guard failure", async () => {
  const f = await fixture();
  vi.spyOn(f.bus, "beginAction").mockImplementation((...args) => {
    PheromoneBus.prototype.beginAction.call(f.bus, ...args);
    f.bus.cancel(f.task.id);
  });
  await f.run();
  expect(f.calls).not.toHaveBeenCalled();
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  f.mcp.close();
  const g = await fixture(),
    cause = new BusStorageError(new Error("storage failure"));
  vi.spyOn(g.bus, "assertAction")
    .mockImplementationOnce((...args) => PheromoneBus.prototype.assertAction.call(g.bus, ...args))
    .mockImplementation(() => {
      throw cause;
    });
  await expect(g.run()).rejects.toBe(cause);
  expect(g.execution()?.activeAction?.kind).toBe("mcp");
  expect(g.calls).not.toHaveBeenCalled();
  g.mcp.close();
});

it("does not dispatch or cache a late session approval after confirm changes to plan", async () => {
  const held = gate();
  const f = await fixture();
  f.approvalHandler.mockImplementationOnce(async (request) => {
    const decision = await f.approve(request);
    await held.waiting;
    return decision;
  });
  const begin = vi.spyOn(f.bus, "beginAction");
  const running = f.run("confirm");
  try {
    await vi.waitFor(() => expect(f.approvalHandler).toHaveBeenCalledOnce());
    f.setMode("plan");
    held.release();
    expect(await running).toMatch(/权限|模式|计划|plan/);
    expect(begin).not.toHaveBeenCalled();
    expect(f.calls).not.toHaveBeenCalled();
    expect(f.execution()?.activeAction).toBeUndefined();

    // A new same-key request must not inherit the prior late decision.
    f.approvalHandler.mockImplementationOnce(async () => "denied");
    expect(await f.run("confirm")).toMatch(/拒绝|Denied/);
    expect(f.approvalHandler).toHaveBeenCalledTimes(2);
    expect(f.approvalHandler.mock.calls[1]?.[0].execution?.grantId).toBeUndefined();
    expect(f.calls).not.toHaveBeenCalled();
  } finally {
    held.release();
  }
});

it("refuses an auto action tightened to confirm while its global scope is prepared", async () => {
  const held = gate();
  const f = await fixture();
  const prepare = f.authority.prepareScope.bind(f.authority);
  const entered = vi.fn();
  vi.spyOn(f.authority, "prepareScope").mockImplementation(async (...args) => {
    await prepare(...args);
    entered();
    await held.waiting;
  });
  const begin = vi.spyOn(f.bus, "beginAction");
  const running = f.run("auto");
  try {
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
    f.setMode("confirm");
    held.release();
    expect(await running).toMatch(/权限|审批|模式/);
    expect(begin).not.toHaveBeenCalled();
    expect(f.calls).not.toHaveBeenCalled();
    expect(f.execution()?.activeAction).toBeUndefined();
  } finally {
    held.release();
  }
});

it.each(["confirm", "plan"] as const)(
  "the original HTTP capacity wait cannot dispatch after auto tightens to %s",
  async (mode) => {
    const held = gate();
    const f = await fixture({ capacity: true });
    const capacity = f.capacity;
    if (capacity === undefined) throw new Error("Missing original MCP fixture capacity");
    const acquire = capacity.acquire.bind(capacity);
    const admitted = vi.fn();
    vi.spyOn(capacity, "acquire").mockImplementation(async (request) => {
      const attempt = await acquire(request);
      admitted();
      await held.waiting;
      return attempt;
    });
    const running = f.run("auto");
    try {
      await vi.waitFor(() => expect(admitted).toHaveBeenCalledOnce());
      expect(capacity.hasActiveWork).toBe(true);
      expect(f.execution()?.activeAction).toMatchObject({
        kind: "mcp",
        resources: [{ kind: "global" }],
      });
      expect(f.calls).not.toHaveBeenCalled();
      f.setMode(mode);
      held.release();
      expect(await running).toMatch(/权限|审批|模式|计划|plan/);
      expect(f.calls).not.toHaveBeenCalled();
      expect(f.execution()?.activeAction).toBeUndefined();
      expect(f.execution()?.receipt?.outcome).toBe("failed");
      await vi.waitFor(() => expect(capacity.hasActiveWork).toBe(false));
      expect(capacity.snapshot()).toMatchObject({ requests: [], bodies: { count: 0, bytes: 0 } });
    } finally {
      held.release();
    }
  },
);

it("keeps the original MCP response and receipt after the request has been sent and mode becomes plan", async () => {
  const held = gate();
  const f = await fixture({ capacity: true });
  f.state.toolResponseWait = held.waiting;
  const running = f.run("auto");
  try {
    await vi.waitFor(() => expect(f.calls).toHaveBeenCalledOnce());
    expect(f.execution()?.activeAction?.kind).toBe("mcp");
    f.setMode("plan");
    held.release();
    expect(await running).toBe("written");
    expect(f.calls).toHaveBeenCalledOnce();
    expect(f.execution()?.receipt?.outcome).toBe("succeeded");
    await vi.waitFor(() => expect(f.capacity?.hasActiveWork).toBe(false));
    expect(f.capacity?.snapshot()).toMatchObject({
      requests: [],
      bodies: { count: 0, bytes: 0 },
    });
  } finally {
    held.release();
  }
});

it("does not invoke the MCP pre-tool hook when the current mode is already plan", async () => {
  const f = await fixture({ hook: true });
  expect(f.engine.enabled).toBe(true);
  const preHook = vi.spyOn(f.engine, "preToolUse").mockImplementation(async () => {
    throw new Error("An MCP-denied fixture must not invoke its hook");
  });
  expect(await f.run("auto", "plan")).toMatch(/权限|模式|计划|plan/);
  expect(preHook).not.toHaveBeenCalled();
  expect(f.approvalHandler).not.toHaveBeenCalled();
  expect(f.calls).not.toHaveBeenCalled();
});

it("retains unknown global isolation across native store reopen", async () => {
  const f = await fixture();
  f.state.result = {};
  expect(await f.run()).toContain("核查");
  expect(f.execution()?.activeAction?.kind).toBe("mcp");
  f.mcp.close();
  try {
    await f.mcp.drain();
    await f.writer.drain();
    expect(f.writer.hasUnconfirmedWork).toBe(false);
    expect(await f.writer.hasPending()).toBe(false);
    expect(await f.readResources.drain()).toEqual([]);
    f.readResources.assertSettled(f.readScope);
    expect(f.readResources.hasActiveWork).toBe(false);
    f.original.getExecution().close();
    f.store.close();
    expect(f.store.isOpen).toBe(false);
  } catch (cause) {
    blockedCleanup = new AggregateError([cause], "Original MCP reopen owners retained");
    throw blockedCleanup;
  }
  stores.splice(stores.indexOf(f.store), 1);
  const reopened = new TaskStore(f.db);
  stores.push(reopened);
  const bus = new PheromoneBus(new FakeClock(100), { store: reopened });
  const task = bus.submit({ title: "another writer" });
  bus.claim(task.id, "worker");
  expect(() =>
    bus.beginAction(
      task.id,
      {
        actionId: "next",
        agentId: "worker",
        generation: 1,
        fingerprint: "a".repeat(64),
        kind: "file",
        resources: [{ kind: "path", key: "unrelated", scope: "file" }],
      },
      { kind: "policy" },
    ),
  ).toThrow("occupied");
});

it("does not use a changed catalog on the same connection after approval", async () => {
  const f = await fixture();
  f.approvalHandler.mockImplementation(async (request) => {
    const answer = await f.approve(request);
    const connectionId = f.mcp.toolCatalog("server")?.connectionId,
      revision = f.mcp.toolCatalog("server")?.revision;
    f.state.tools = [];
    expect(await f.mcp.refresh("server")).toBe(true);
    expect(f.mcp.toolCatalog("server")?.connectionId).toBe(connectionId);
    expect(f.mcp.toolCatalog("server")?.revision).not.toBe(revision);
    return answer;
  });
  expect(await f.run()).toContain("工具");
  expect(f.calls).not.toHaveBeenCalled();
  f.mcp.close();
});

// The three original MCP outcome rows now consume the actual declaration, audit and retirement.
it.each(["succeeded", "failed", "unknown"] as const)(
  "projects actual MCP %s without changing the committed action outcome",
  async (outcome) => {
    const f = await fixture();
    const text =
      outcome === "succeeded"
        ? "错误 is ordinary successful output"
        : "ordinary unsuccessful output";
    f.state.result = {
      content: [{ type: "text", text }],
      isError: outcome === "failed",
    };
    if (outcome === "unknown") {
      const tool = f.state.tools[0];
      if (tool === undefined) throw new Error("Original fixture tool is missing");
      Object.assign(tool, { outputSchema: { type: "object", required: ["value"] } });
    }
    const observed = vi.spyOn(f.tools, "executeWithHooksResult");
    const output = await f.run();
    expect(observed).toHaveBeenCalledTimes(1);
    const invocation = observed.mock.results[0];
    if (invocation?.type !== "return") throw new Error("Original MCP result was not returned");
    const result = await invocation.value;
    expect(result.output).toBe(output);
    expect(result.isError).toBe(outcome !== "succeeded");
    expect(f.bus.executionControl(f.task.id)?.receipt?.outcome).toBe(outcome);
    expect(f.calls).toHaveBeenCalledTimes(1);
    if (outcome === "unknown") {
      expect(result.mcpAudit?.outputValidation).toBe("invalid");
      expect(output).toContain("请勿自动重试");
    } else {
      expect(output).toBe(outcome === "failed" ? "错误：" + text : text);
    }
  },
);
