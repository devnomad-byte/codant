import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { ExecutionLease } from "../src/ant/execution-lease.js";
import type { PermissionMode } from "../src/ant/permission.js";
import { ReadFileState } from "../src/ant/scout.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";
import type { SandboxManager, SandboxExecuteOptions } from "../src/sandbox/manager.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";

const stores: TaskStore[] = [];
const runs = new Set<Promise<unknown>>();
const readers = new Map<ToolReadOwner, object>();
const leases: ExecutionLease[] = [];
const releases = new Set<() => void>();
let blockedCleanup: AggregateError | undefined;
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected external or model access in read-owner fixture");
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
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (stores.length || runs.size || readers.size || leases.length || releases.size)
    throw new Error("Original read-owner fixture retained");
  const parent = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(parent, "codant-read-owner-data-")));
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const release of [...releases]) release();
  await Promise.allSettled(runs);
  for (const lease of leases) {
    try {
      lease.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const [reader, scope] of readers) {
    try {
      const errors = await reader.drain();
      if (errors.length) throw new AggregateError(errors, "Original read close failed");
      reader.assertSettled(scope);
      expect(reader.hasActiveWork).toBe(false);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0)
    for (const store of stores) {
      try {
        store.close();
        expect(store.isOpen).toBe(false);
      } catch (error) {
        failures.push(error);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original read-owner fixture retained");
    throw blockedCleanup;
  }
  stores.length = 0;
  runs.clear();
  readers.clear();
  leases.length = 0;

  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Dedicated fixture files and original action facts are retained.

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

function fixture() {
  const parent = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const root = realpathSync(mkdtempSync(join(parent, "codant-bash-action-")));
  const store = new TaskStore(join(root, "task.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const begin = vi.spyOn(bus, "beginAction"),
    grant = vi.spyOn(bus, "recordSessionGrant");
  const task = bus.submit({ title: "safe command fixture" });
  const claimed = bus.claim(task.id, "worker");
  const controller = new AbortController(),
    policy = new ExecPolicyManager();
  const createLease = (taskId: string, generation: number): ExecutionLease => {
    const lease = new ExecutionLease({
      bus,
      taskId,
      agentId: "worker",
      generation,
      signal: controller.signal,
    });
    leases.push(lease);
    return lease;
  };
  let currentLease = createLease(task.id, claimed.generation);
  let liveMode: PermissionMode = "confirm";
  const approve: ApprovalHandler = async (request) => {
    const execution = request.execution;
    if (execution) {
      const { taskId, actionId, agentId, generation, fingerprint, grantId } = execution;
      const identity = {
        approvalId: request.approvalId,
        ownerId: "owner",
        actionId,
        agentId,
        generation,
        fingerprint,
      };
      if (grantId) bus.recordSessionGrant(taskId, { ...identity, grantId });
      else {
        bus.requestApproval(taskId, identity);
        bus.decideApproval(taskId, { ...identity, decision: "approved_for_session" });
      }
    }
    return "approved_for_session";
  };
  const approvalHandler = vi.fn(approve);
  const execute = vi.fn(
    async (_command: string, options: SandboxExecuteOptions): Promise<SandboxedExecResult> => {
      options.beforeSpawn?.();
      return {
        output: "fixture result",
        stdout: "fixture result",
        stderr: "",
        isError: false,
        outcome: "succeeded",
        timedOut: false,
        denied: false,
        assemblyFailure: false,
        exitCode: 0,
      };
    },
  ); // Complete execution replacement: no subprocess, hook, or actual sandbox.
  const sandbox = { workspaceRoot: root, execute } as unknown as SandboxManager;
  const makeSandbox = vi.fn(() => sandbox),
    readFileState = new ReadFileState();
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const tools = new WorkerToolExecution({
    modelClient,
    readResources,
    readScope,
    bus,
    id: "worker",
    workspaceRoot: root,
    getExecution: () => currentLease,
    getExecutionPermissionMode: (execution) => {
      if (execution !== currentLease) throw new Error("Original execution changed");
      execution.assertFor(bus, execution.taskId, "worker", execution.generation);
      return liveMode;
    },
    readFileState,
    approvalHandler,
    bashPolicy: async () => policy,
    sandbox: makeSandbox,
    sessionApproved: new Set(),
    signal: controller.signal,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      controller.signal,
      undefined,
      undefined,
      () => currentLease,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "backup") },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined); // Retain the same original Promise through cleanup.
    return running;
  });
  const run = (mode: "auto" | "confirm" | "full" = "confirm", command = "echo fixture") => {
    liveMode = mode;
    return tools.execute("bash", JSON.stringify({ command }), task.id, claimed.generation, mode);
  };
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("missing task");
    return row.value.execution;
  };
  return {
    root,
    store,
    bus,
    task,
    controller,
    policy,
    approvalHandler,
    execute,
    makeSandbox,
    sandbox,
    tools,
    run,
    execution,
    begin,
    grant,
    setMode: (mode: PermissionMode) => {
      liveMode = mode;
    },
    adoptExecution: (taskId: string, generation: number) => {
      currentLease = createLease(taskId, generation);
    },
  };
}

function pauseBeforeSandboxDispatch(f: ReturnType<typeof fixture>) {
  const held = gate(),
    dispatch = vi.fn(),
    original = f.execute.getMockImplementation();
  if (original === undefined) throw new Error("Original sandbox fixture is missing");
  f.execute.mockImplementation(async (command, options) => {
    await held.waiting;
    // The original replacement invokes the production beforeSpawn callback before returning.
    const result = await original(command, options);
    dispatch();
    return result;
  });
  return { ...held, dispatch };
}

it("does not begin or dispatch an approved bash action after confirm tightens to plan", async () => {
  const f = fixture(),
    held = gate();
  f.approvalHandler.mockImplementation(async (request) => {
    const execution = request.execution;
    if (execution === undefined) throw new Error("Original approval execution is missing");
    const identity = {
      approvalId: request.approvalId,
      ownerId: "owner",
      actionId: execution.actionId,
      agentId: execution.agentId,
      generation: execution.generation,
      fingerprint: execution.fingerprint,
    };
    f.bus.requestApproval(execution.taskId, identity);
    await held.waiting;
    f.bus.decideApproval(execution.taskId, { ...identity, decision: "approved" });
    return "approved";
  });
  const pending = f.run("confirm");
  await vi.waitFor(() => expect(f.approvalHandler).toHaveBeenCalledOnce());
  expect(f.begin).not.toHaveBeenCalled();
  expect(f.makeSandbox).not.toHaveBeenCalled();
  f.setMode("plan");
  held.release();
  expect(await pending).toMatch(/权限|plan|计划/);
  expect(f.begin).not.toHaveBeenCalled();
  expect(f.makeSandbox).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.execution()?.activeAction).toBeUndefined();
});

it("does not dispatch an automatically allowed bash action after full tightens to confirm", async () => {
  const f = fixture(),
    held = pauseBeforeSandboxDispatch(f);
  const pending = f.run("full");
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
  expect(f.begin).toHaveBeenCalledOnce();
  expect(f.approvalHandler).not.toHaveBeenCalled();
  expect(f.execution()?.activeAction?.kind).toBe("bash");
  f.setMode("confirm");
  held.release();
  expect(await pending).toMatch(/权限|审批/);
  expect(held.dispatch).not.toHaveBeenCalled();
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.execution()?.activeAction).toBeUndefined();
});

it("settles a begun bash action as failed when plan blocks its original beforeSpawn", async () => {
  const f = fixture(),
    held = pauseBeforeSandboxDispatch(f);
  const pending = f.run("confirm");
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
  expect(f.approvalHandler).toHaveBeenCalledOnce();
  expect(f.begin).toHaveBeenCalledOnce();
  expect(f.execution()?.activeAction?.kind).toBe("bash");
  f.setMode("plan");
  held.release();
  expect(await pending).toMatch(/权限|plan|计划/);
  expect(held.dispatch).not.toHaveBeenCalled();
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.execution()?.activeAction).toBeUndefined();
});

it("persists authorization and workspace ownership before obtaining or using the real execution seam", async () => {
  const f = fixture();
  f.makeSandbox.mockImplementation(() => {
    expect(f.execution()?.activeAction?.kind).toBe("bash");
    return f.sandbox;
  });
  expect(await f.run()).toBe("fixture result");
  expect(f.execution()?.receipt?.outcome).toBe("succeeded");
  expect(f.execution()?.activeAction).toBeUndefined();
  const first = f.execution()?.receipt;
  await f.run();
  expect(f.grant).toHaveBeenCalledOnce();
  expect(f.grant.mock.calls[0]?.[1].grantId).toBe(f.approvalHandler.mock.calls[0]?.[0].approvalId);
  expect(f.execution()?.receipt?.actionId).not.toBe(first?.actionId);
  expect(f.execution()?.receipt?.fingerprint).toBe(first?.fingerprint);
  await f.run("confirm", "echo changed");
  expect(f.approvalHandler.mock.calls[2]?.[0].execution?.grantId).toBeUndefined();
  expect(f.execution()?.receipt?.fingerprint).not.toBe(first?.fingerprint);
});

it("requires a persisted approval even when the handler merely returns approved", async () => {
  const f = fixture();
  f.approvalHandler.mockResolvedValue("approved");
  await expect(f.run()).rejects.toThrow("approval");
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.makeSandbox).not.toHaveBeenCalled();
});

it("uses a durable approval for an explicit prompt even in full mode", async () => {
  const f = fixture();
  f.policy.mergeOverlay(parseRulesDsl('prefix_rule(["echo"], decision="prompt")'));
  await f.run("full");
  expect(f.begin.mock.calls[0]?.[2].kind).toBe("approval");
  expect(f.execution()?.receipt?.outcome).toBe("succeeded");
});

it("retains unknown results and rejects a second task touching the same workspace", async () => {
  const f = fixture();
  f.execute.mockResolvedValue({
    stdout: "",
    stderr: "",
    output: "unknown",
    outcome: "unknown",
    isError: true,
    timedOut: true,
    denied: false,
    assemblyFailure: false,
    exitCode: null,
  });
  expect(await f.run()).toContain("待核查");
  expect(f.execution()?.activeAction?.kind).toBe("bash");
  expect(f.execution()?.blocked?.reason).toBe("unknown");
  const other = f.bus.submit({ title: "other writer" });
  const claimed = f.bus.claim(other.id, "worker");
  f.adoptExecution(other.id, claimed.generation);
  f.setMode("auto");
  await expect(
    f.tools.execute("bash", '{"command":"echo next"}', other.id, claimed.generation, "auto"),
  ).rejects.toThrow();
  expect(f.execute).toHaveBeenCalledOnce();
});

it("refuses a cached sandbox whose physical root no longer matches the action", async () => {
  const f = fixture();
  Object.defineProperty(f.sandbox, "workspaceRoot", { value: join(f.root, "other") });
  expect(await f.run()).toContain("工作区");
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("keeps isolation when an opaque executor rejects without a reliable receipt", async () => {
  const f = fixture();
  f.execute.mockRejectedValue(new Error("lost external receipt"));
  expect(await f.run()).toContain("待核查");
  expect(f.execution()?.receipt?.outcome).toBe("unknown");
  expect(f.execution()?.activeAction?.kind).toBe("bash");
});

it("checks persistent cancellation at the final seam and preserves a typed guard failure", async () => {
  const f = fixture();
  f.execute.mockImplementation(async (_command, options) => {
    f.bus.cancel(f.task.id);
    options.beforeSpawn?.();
    throw new Error("guard should reject");
  });
  await f.run();
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  const second = fixture(),
    cause = new BusStorageError(new Error("fixture storage"));
  vi.spyOn(second.bus, "assertAction").mockImplementation(() => {
    throw cause;
  });
  await expect(second.run()).rejects.toBe(cause);
  expect(second.execution()?.activeAction?.kind).toBe("bash");
});

it("does not construct a sandbox if the durable begin synchronously cancels the task", async () => {
  const f = fixture();
  f.begin.mockImplementation((...args) => {
    PheromoneBus.prototype.beginAction.call(f.bus, ...args);
    f.bus.cancel(f.task.id);
  });
  await f.run();
  expect(f.makeSandbox).not.toHaveBeenCalled();
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("records cancellation during sandbox construction as not having dispatched the command", async () => {
  const f = fixture();
  f.makeSandbox.mockImplementation(() => {
    f.controller.abort();
    return f.sandbox;
  });
  await f.run();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.execution()?.activeAction).toBeUndefined();
});
