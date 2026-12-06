import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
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
import type { ApprovalHandler } from "../src/ant/worker.js";
import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";
import type { SandboxManager, SandboxExecuteOptions } from "../src/sandbox/manager.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";
import { HookEngine, type HookPayload } from "../src/hooks.js";
import { encodeExactToolPath } from "../src/ant/tool-path-encoding.js";
import type { PermissionMode } from "../src/ant/permission.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const stores: TaskStore[] = [];
vi.mock("../src/ant/patch-apply.js", () => ({
  applyPatch: vi.fn(async () => {
    throw new Error("Fixture patch must not execute");
  }),
}));
const runs = new Set<Promise<unknown>>();
const readers = new Map<ToolReadOwner, object>();
const releases = new Set<() => void>();
const fileOwners = new FileExecutionFixtures();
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
  if (stores.length || runs.size || readers.size || releases.size || fileOwners.size)
    throw new Error("Original read-owner fixture retained");
  const parent =
    process.env.CODANT_ACCEPTANCE_FIXTURE ?? (process.platform === "win32" ? "D:\\" : tmpdir());
  const temp = realpathSync(mkdtempSync(join(parent, "codant-hook-fixture-")));
  vi.stubEnv("TEMP", temp);
  vi.stubEnv("TMP", temp);
  vi.stubEnv("TMPDIR", temp);
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(temp, "data-")));
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const release of [...releases]) release();
  await Promise.allSettled(runs);
  try {
    fileOwners.close();
  } catch (error) {
    failures.push(error);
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

  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Dedicated fixture files and original action facts are retained.

function gate() {
  let enter!: () => void, resolve!: () => void;
  const entered = new Promise<void>((done) => {
    enter = done;
  });
  const waiting = new Promise<void>((done) => {
    resolve = done;
  });
  const release = () => {
    releases.delete(release);
    resolve();
  };
  releases.add(release);
  return { entered, waiting, enter, release };
}

async function waitForGate(
  held: ReturnType<typeof gate>,
  pending: Promise<unknown>,
): Promise<void> {
  await Promise.race([
    held.entered,
    pending.then(() => {
      throw new Error("Original hook returned before the selected fixture boundary");
    }),
  ]);
}

function fixture() {
  const temp = process.env.TEMP;
  if (temp === undefined) throw new Error("Dedicated hook fixture TEMP is missing");
  const root = realpathSync(mkdtempSync(join(temp, "workspace-")));
  const store = new TaskStore(join(root, "task.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe hook fixture" });
  const claimed = bus.claim(task.id, "worker");
  const controller = new AbortController(),
    engine = new AbortController(),
    policy = new ExecPolicyManager();
  let liveMode: PermissionMode = "confirm";
  const original = fileOwners.create(
    bus,
    task.id,
    "worker",
    claimed.generation,
    () => liveMode,
    controller.signal,
  );
  const policyLoader = vi.fn(async () => policy);
  const approve: ApprovalHandler = async (request) => {
    const execution = request.execution;
    if (!execution) throw new Error("Missing durable identity");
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
    return "approved_for_session";
  };
  const approvalHandler = vi.fn(approve);
  const execute = vi.fn(
    async (
      _command: string | readonly string[],
      options: SandboxExecuteOptions,
    ): Promise<SandboxedExecResult> => {
      options.beforeSpawn?.();
      const row = store.getProjection("task", task.id);
      expect(row?.kind === "task" && row.value.execution?.activeAction?.kind).toBe("hook");
      return {
        stdout: "checked",
        stderr: "",
        output: "checked",
        outcome: "succeeded",
        exitCode: 0,
        timedOut: false,
        isError: false,
        denied: false,
        assemblyFailure: false,
      };
    },
  ); // Complete execution replacement; no actual sandbox, process, or deletion.
  const sandbox = { workspaceRoot: root, execute } as unknown as SandboxManager;
  const makeSandbox = vi.fn(() => sandbox),
    readFileState = new ReadFileState();
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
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
    readFileState,
    approvalHandler,
    bashPolicy: policyLoader,
    sandbox: makeSandbox,
    sessionApproved: new Set(),
    signal: controller.signal,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority,
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "backup") },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  const executeWithHooksTool = tools.executeWithHooks.bind(tools);
  vi.spyOn(tools, "executeWithHooks").mockImplementation((...args) => {
    const running = executeWithHooksTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  const executeHookTool = tools.executeHook.bind(tools);
  vi.spyOn(tools, "executeHook").mockImplementation((...args) => {
    const running = executeHookTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  const payload: HookPayload = {
    hook_event_name: "pre_tool_use",
    session_id: "fixture",
    cwd: root,
    at: 100,
    tool_name: "read_file",
  };
  const run = (
    command: string | readonly string[] = ["fixture", "one argument"],
    mode: "confirm" | "auto" | "full" | "plan" = "confirm",
    input = payload,
  ) => {
    liveMode = mode;
    return tools.executeHook({ command }, input, task.id, claimed.generation, mode, {
      timeoutMs: 1000,
      signal: engine.signal,
    });
  };
  return {
    tools,
    root,
    store,
    bus,
    task,
    controller,
    engine,
    policy,
    policyLoader,
    authority,
    owner: original.getExecution(),
    setMode: (mode: PermissionMode) => {
      liveMode = mode;
    },
    approve,
    approvalHandler,
    execute,
    makeSandbox,
    payload,
    run,
  };
}

it("keeps safe hook command policy and durable approval bound to the original action", async () => {
  const f = fixture(),
    begin = vi.spyOn(f.bus, "beginAction");
  await expect(f.run("echo fixture", "auto")).resolves.toMatchObject({ outcome: "succeeded" });
  expect(f.approvalHandler).not.toHaveBeenCalled();
  expect(begin.mock.calls[0]?.[2]).toEqual({ kind: "policy" });
  await expect(f.run("echo fixture", "confirm")).resolves.toMatchObject({ outcome: "succeeded" });
  expect(f.approvalHandler).toHaveBeenCalledOnce();
  expect(begin.mock.calls[1]?.[2]).toEqual({
    kind: "approval",
    approvalId: f.approvalHandler.mock.calls[0]?.[0].approvalId,
  });
  expect(f.owner.activity.effects).toContain("hook");
  expect(f.owner.activity.unknownEffects).toBe(0);
});

it("does not approve or dispatch a hook when mode tightens during policy loading", async () => {
  const f = fixture(),
    held = gate(),
    begin = vi.spyOn(f.bus, "beginAction");
  f.policyLoader.mockImplementationOnce(async () => {
    held.enter();
    await held.waiting;
    return f.policy;
  });
  const pending = f.run("echo fixture", "full");
  try {
    await waitForGate(held, pending);
    f.setMode("plan");
  } finally {
    held.release();
  }
  await expect(pending).resolves.toMatchObject({ outcome: "failed" });
  expect(f.approvalHandler).not.toHaveBeenCalled();
  expect(begin).not.toHaveBeenCalled();
  expect(f.makeSandbox).not.toHaveBeenCalled();
  expect(f.owner.activity.unknownEffects).toBe(0);
});

it("does not begin or cache a late hook approval after confirm tightens to plan", async () => {
  const f = fixture(),
    held = gate(),
    begin = vi.spyOn(f.bus, "beginAction");
  f.approvalHandler.mockImplementationOnce(async (request) => {
    const decision = await f.approve(request); // Real durable approval, delayed at its caller.
    held.enter();
    await held.waiting;
    return decision;
  });
  const pending = f.run();
  try {
    await waitForGate(held, pending);
    f.setMode("plan");
  } finally {
    held.release();
  }
  await expect(pending).resolves.toMatchObject({ outcome: "failed" });
  expect(begin).not.toHaveBeenCalled();
  expect(f.makeSandbox).not.toHaveBeenCalled();
  expect(f.bus.executionControl(f.task.id)?.receipt).toBeUndefined();
  f.approvalHandler.mockResolvedValueOnce("denied");
  await expect(f.run()).resolves.toMatchObject({ outcome: "failed" });
  expect(f.approvalHandler.mock.calls[1]?.[0].execution?.grantId).toBeUndefined();
  expect(begin).not.toHaveBeenCalled();
});

it("does not begin a late hook approval after its original execution owner closes", async () => {
  const f = fixture(),
    held = gate(),
    begin = vi.spyOn(f.bus, "beginAction");
  f.approvalHandler.mockImplementationOnce(async (request) => {
    const decision = await f.approve(request);
    held.enter();
    await held.waiting;
    return decision;
  });
  const pending = f.run();
  try {
    await waitForGate(held, pending);
    f.owner.close();
  } finally {
    held.release();
  }
  await expect(pending).resolves.toMatchObject({ outcome: "failed" });
  expect(begin).not.toHaveBeenCalled();
  expect(f.makeSandbox).not.toHaveBeenCalled();
});

it("settles a hook as failed when auto tightens to confirm during scope preparation", async () => {
  const f = fixture(),
    held = gate(),
    originalPrepare = f.authority.prepareScope.bind(f.authority);
  vi.spyOn(f.authority, "prepareScope").mockImplementation(async (...args) => {
    await originalPrepare(...args);
    held.enter();
    await held.waiting;
  });
  const pending = f.run("echo fixture", "auto");
  try {
    await waitForGate(held, pending);
    expect(f.bus.executionControl(f.task.id)?.activeAction?.kind).toBe("hook");
    f.setMode("confirm");
  } finally {
    held.release();
  }
  await expect(pending).resolves.toMatchObject({ outcome: "failed" });
  expect(f.approvalHandler).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.bus.executionControl(f.task.id)?.receipt?.outcome).toBe("failed");
  expect(f.bus.executionControl(f.task.id)?.activeAction).toBeUndefined();
  expect(f.owner.activity.unknownEffects).toBe(0);
});

it("does not dispatch and settles the begun hook when mode tightens before sandbox spawn", async () => {
  const f = fixture(),
    held = gate(),
    dispatch = vi.fn(),
    original = f.execute.getMockImplementation();
  if (original === undefined) throw new Error("Original sandbox fixture is missing");
  f.execute.mockImplementation(async (command, options) => {
    held.enter();
    await held.waiting;
    const result = await original(command, options); // Calls the real beforeSpawn capability.
    dispatch();
    return result;
  });
  const pending = f.run("echo fixture", "full");
  try {
    await waitForGate(held, pending);
    expect(f.bus.executionControl(f.task.id)?.activeAction?.kind).toBe("hook");
    f.setMode("plan");
  } finally {
    held.release();
  }
  await expect(pending).resolves.toMatchObject({ outcome: "failed" });
  expect(dispatch).not.toHaveBeenCalled();
  expect(f.bus.executionControl(f.task.id)?.receipt?.outcome).toBe("failed");
  expect(f.bus.executionControl(f.task.id)?.activeAction).toBeUndefined();
  expect(f.owner.activity.unknownEffects).toBe(0);
});

it("retains the original hook result if mode tightens after sandbox dispatch", async () => {
  const f = fixture(),
    held = gate(),
    original = f.execute.getMockImplementation();
  if (original === undefined) throw new Error("Original sandbox fixture is missing");
  f.execute.mockImplementation(async (command, options) => {
    const result = await original(command, options); // Dispatch capability and receipt already acquired.
    held.enter();
    await held.waiting;
    return result;
  });
  const pending = f.run("echo fixture", "full");
  try {
    await waitForGate(held, pending);
    expect(f.owner.activity.effects).toContain("hook");
    f.setMode("plan");
  } finally {
    held.release();
  }
  await expect(pending).resolves.toMatchObject({ outcome: "succeeded", stdout: "checked" });
  expect(f.bus.executionControl(f.task.id)?.receipt?.outcome).toBe("succeeded");
  expect(f.owner.activity.unknownEffects).toBe(0);
});

it("persists actual hook approval and uses the same immutable input in dispatch and grants", async () => {
  const f = fixture();
  await expect(f.run()).resolves.toMatchObject({
    code: 0,
    stdout: "checked",
    outcome: "succeeded",
  });
  expect(f.approvalHandler.mock.calls[0]?.[0]).toMatchObject({ tool: "hook:pre_tool_use" });
  const options = f.execute.mock.calls[0]?.[1];
  expect(options?.hookInput).toEqual({
    stdin: JSON.stringify(f.payload),
    event: "pre_tool_use",
    sessionId: "fixture",
  });
  await f.run();
  expect(f.approvalHandler.mock.calls[1]?.[0].execution?.grantId).toBeDefined();
  await f.run(undefined, "confirm", { ...f.payload, tool_input: "changed" });
  expect(f.approvalHandler.mock.calls[2]?.[0].execution?.grantId).toBeUndefined();
});

it("retains policy preparation BusStorageError as unknown without dispatch or retry", async () => {
  const f = fixture(),
    cause = new BusStorageError(new Error("fixture policy storage"));
  const check = vi.spyOn(f.policy, "checkArgv").mockImplementation(() => {
    throw cause;
  });
  const begin = vi.spyOn(f.bus, "beginAction"),
    settle = vi.spyOn(f.bus, "settleAction");
  const engine = new HookEngine({ pre_tool_use: ["fixture"] }, { log: () => undefined });
  const execute = () => f.run();
  const operation = engine.emit("pre_tool_use", f.payload, execute);
  try {
    await expect(operation).rejects.toBe(cause);
    expect(engine.snapshot()).toMatchObject({ active: 0, unknown: 1 });
    await expect(engine.emit("pre_tool_use", f.payload, execute)).rejects.toMatchObject({ cause });
    expect(check).toHaveBeenCalledOnce();
    expect(begin).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(f.approvalHandler).not.toHaveBeenCalled();
    expect(f.makeSandbox).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.bus.executionControl(f.task.id)?.activeAction).toBeUndefined();
    expect(f.bus.executionControl(f.task.id)?.receipt).toBeUndefined();
  } finally {
    engine.close();
    await Promise.allSettled([operation]);
    await expect(engine.drain()).rejects.toMatchObject({ cause });
    expect(engine.hasActiveWork).toBe(true); // Original unknown operation is deliberately retained.
  }
});

it.each([true, false])("publishes only a validated native hook failure (%s)", async (valid) => {
  const f = fixture();
  const command = "echo fixture";
  const engine = new HookEngine({ pre_tool_use: [{ command }] });
  const code = "native_prepare_installation_failed";
  f.execute.mockImplementationOnce(async (_command, options) => {
    options.beforeSpawn?.();
    return {
      stdout: "fixture-private-stdout",
      stderr: "fixture-private-stderr",
      output: "fixture-private-output",
      outcome: "failed",
      exitCode: null,
      timedOut: false,
      isError: true,
      denied: false,
      assemblyFailure: true,
      windowsFailure: {
        type: "failure",
        stage: "broker",
        code,
        ...(valid ? {} : { raw: "fixture-private-detail" }),
      },
    };
  });
  try {
    await engine.emit("pre_tool_use", f.payload, () => f.run(command, "auto"));
    expect(f.bus.executionControl(f.task.id)?.receipt?.outcome).toBe("failed");
    expect(engine.snapshot().diagnostics.at(-1)).toMatchObject({
      phase: "failed",
      event: "pre_tool_use",
      message: "hook未执行或已确认失败" + (valid ? ` [broker/${code}]` : ""),
    });
  } finally {
    engine.close();
    await engine.drain();
  }
});

it("does not treat a bare approval string as a persisted permit", async () => {
  const f = fixture();
  const grant = vi.spyOn(f.bus, "recordSessionGrant");
  f.approvalHandler.mockResolvedValue("approved");
  await expect(f.run()).resolves.toEqual({
    code: null,
    stdout: "",
    stderr: "hook动作受理被拒绝，命令未派发",
    timedOut: false,
    outcome: "failed",
  });
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.makeSandbox).not.toHaveBeenCalled();
  expect(f.bus.executionControl(f.task.id)?.activeAction).toBeUndefined();
  expect(f.bus.executionControl(f.task.id)?.receipt).toBeUndefined();
  expect(grant).not.toHaveBeenCalled();
});

it("applies the execution matrix and exact argv policy without joining argument boundaries", async () => {
  const f = fixture();
  f.policy.mergeOverlay(
    parseRulesDsl('prefix_rule(["fixture", "one argument"], decision="forbidden")'),
  );
  expect((await f.run()).outcome).toBe("failed");
  expect((await f.run("echo fixture", "plan")).outcome).toBe("failed");
  expect(f.execute).not.toHaveBeenCalled();
  f.policy.mergeOverlay(parseRulesDsl('prefix_rule(["other"], decision="prompt")'));
  await f.run(["other"], "full");
  expect(f.approvalHandler).toHaveBeenCalledOnce();
});

it("engine cancellation during approval prevents process construction", async () => {
  const f = fixture();
  f.approvalHandler.mockImplementation(async (request) => {
    const result = await f.approve(request);
    f.engine.abort();
    return result;
  });
  await expect(f.run()).rejects.toThrow();
  expect(f.makeSandbox).not.toHaveBeenCalled();
});

it("rechecks cancellation after policy resolution before requesting approval", async () => {
  const f = fixture();
  vi.spyOn(f.policy, "checkArgv").mockImplementation(() => {
    f.engine.abort();
    return { decision: "prompt", reason: "fixture", requiresApproval: true };
  });
  await expect(f.run()).rejects.toThrow();
  expect(f.approvalHandler).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it("snapshots hook input before approval and checks cancellation again after construction", async () => {
  const f = fixture(),
    command = ["fixture", "original"],
    original = { ...f.payload };
  f.approvalHandler.mockImplementation(async (request) => {
    command[1] = "changed";
    Object.assign(f.payload, { tool_input: "changed" });
    return f.approve(request);
  });
  await f.run(command);
  expect(f.execute.mock.calls[0]?.[0]).toEqual(["fixture", "original"]);
  expect(f.execute.mock.calls[0]?.[1].hookInput?.stdin).toBe(JSON.stringify(original));
  f.makeSandbox.mockImplementationOnce(() => {
    f.engine.abort();
    return { workspaceRoot: f.root, execute: f.execute } as unknown as SandboxManager;
  });
  const previous = f.execute.mock.calls.length;
  await expect(f.run()).resolves.toHaveProperty("outcome", "failed");
  expect(f.execute.mock.calls.length).toBe(previous);
});

it("unknown results keep durable global isolation and reject another task's write", async () => {
  const f = fixture();
  f.execute.mockImplementation(async () => ({
    stdout: "",
    stderr: "",
    output: "unknown",
    outcome: "unknown",
    exitCode: null,
    timedOut: true,
    isError: true,
    denied: false,
    assemblyFailure: false,
  }));
  await expect(f.run()).resolves.toHaveProperty("outcome", "unknown");
  const other = f.bus.submit({ title: "unrelated fixture" });
  f.bus.claim(other.id, "other");
  expect(() =>
    f.bus.beginAction(
      other.id,
      {
        actionId: "blocked",
        agentId: "other",
        generation: 1,
        fingerprint: "f".repeat(64),
        kind: "file",
        resources: [{ kind: "path", key: "unrelated", scope: "file" }],
      },
      { kind: "policy" },
    ),
  ).toThrow();
});

it("preserves final storage guard errors without writing a compensating receipt", async () => {
  const f = fixture(),
    cause = new BusStorageError(new Error("fixture storage"));
  const settle = vi.spyOn(f.bus, "settleAction");
  vi.spyOn(f.bus, "assertAction").mockImplementation(() => {
    throw cause;
  });
  await expect(f.run()).rejects.toBe(cause);
  expect(settle).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it.each([
  ["missing", "{}", "confirm"],
  ["mcp__missing__tool", "{}", "confirm"],
  ["web_search", '{"query":"fixture"}', "confirm"],
  ["read_file", "{", "confirm"],
  ["write_file", '{"path":"fixture.txt"}', "confirm"],
  ["write_file", '{"path":"fixture.txt","content":"x"}', "plan"],
  ["write_file", '{"path":"../outside.txt","content":"x"}', "confirm"],
  ["write_file", '{"path":".","content":"x"}', "confirm"],
  ["edit_file", '{"path":".","old_string":"a","new_string":"b"}', "confirm"],
  [
    "apply_patch",
    JSON.stringify({ patch: "*** Begin Patch\n*** Add File: .\n+x\n*** End Patch" }),
    "confirm",
  ],
  ["apply_patch", '{"patch":"invalid patch"}', "confirm"],
  [
    "apply_patch",
    JSON.stringify({
      patch:
        "*** Begin Patch\n*** Update File: a.txt\n*** Move to: ../outside.txt\n@@\n-a\n+b\n*** End Patch",
    }),
    "confirm",
  ],
] as const)(
  "rejects invalid or unavailable %s before hook side effects",
  async (name, args, mode) => {
    const f = fixture(),
      engine = new HookEngine({ pre_tool_use: "fixture" });
    const output = await f.tools.executeWithHooks(name, args, {
      taskId: f.task.id,
      generation: 1,
      mode,
      sessionId: "fixture",
      engine,
    });
    expect(output).toContain("错误");
    expect(f.approvalHandler).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  },
);

it.each([
  {
    updates: ["*** Update File: sample.txt", "@@", "-before", "+after", "@@"],
    diagnostic: "补丁无效（第 6 行）：@@ 变更块须包含至少一行变更或上下文",
  },
  {
    updates: ["*** Update File: sample.txt", "@@", "\u001b[31mfixture-secret\u202e"],
    diagnostic: "补丁无效（第 4 行）：无法识别的补丁行，请以空格、+ 或 - 开头",
  },
  {
    updates: ["*** Update File: fixture-private-name.txt"],
    diagnostic: "补丁无效（第 2 行）：Update File 缺少变更块（@@ 或 +/- 行）",
  },
])(
  "reports the original patch syntax location before hooks or actions ($diagnostic)",
  async ({ updates, diagnostic }) => {
    const f = fixture();
    const original = join(f.root, "sample.txt");
    const content = Buffer.from("before\r\n");
    writeFileSync(original, content, { flag: "wx" });
    const startAction = vi.spyOn(f.bus, "beginAction");
    const output = await f.tools.executeWithHooks(
      "apply_patch",
      JSON.stringify({ patch: ["*** Begin Patch", ...updates, "*** End Patch"].join("\n") }),
      {
        taskId: f.task.id,
        generation: 1,
        mode: "confirm",
        sessionId: "fixture",
        engine: new HookEngine({ pre_tool_use: "fixture" }),
      },
    );
    expect(output).toBe(`错误：${diagnostic}`);
    expect(f.approvalHandler).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(startAction).not.toHaveBeenCalled();
    expect(readFileSync(original)).toEqual(content);
    expect(
      readdirSync(f.root)
        .filter((name) => name !== "sample.txt")
        .every((name) => /^task\.sqlite(?:-wal|-shm)?$/u.test(name)),
    ).toBe(true);
  },
);

it.each([
  [{ payload: { type: "object" } }, '{"payload":null}'],
  [{ payload: { type: "object" } }, '{"payload":[]}'],
  [{ payload: { type: "integer" } }, '{"payload":1.5}'],
  [{ payload: { type: "null" } }, '{"payload":0}'],
  [{ constructor: {} }, "{}"],
])("rejects known schema violations before hooks", async (properties, args) => {
  const f = fixture(),
    engine = new HookEngine({ pre_tool_use: "fixture-before" });
  f.approvalHandler.mockResolvedValue("denied");
  f.tools.turnSearch = {
    bound: {} as never,
    plan: {
      mode: "client-kimi",
      tier: "basic",
      includeContent: false,
      limit: 1,
      tool: {
        name: "web_search",
        description: "fixture",
        parameters: { required: Object.keys(properties), properties },
      },
    },
  };
  expect(
    await f.tools.executeWithHooks("web_search", args, {
      taskId: f.task.id,
      generation: 1,
      mode: "confirm",
      sessionId: "fixture",
      engine,
    }),
  ).toContain("错误");
  expect(f.approvalHandler).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it("Encoded path: hooks receive the decoded path after preflight", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "cafe\u0301.txt"), "fixture content");
  const engine = new HookEngine({ pre_tool_use: "fixture-before" });
  const context = {
    taskId: f.task.id,
    generation: 1,
    mode: "confirm" as const,
    sessionId: "fixture",
    engine,
  };
  const output = await f.tools.executeWithHooks(
    "read_file",
    JSON.stringify({
      path: encodeExactToolPath("cafe\u0301.txt"),
      path_encoding: "json-base64",
    }),
    context,
  );
  expect(output).toContain("fixture content");
  const stdin = f.execute.mock.calls[0]?.[1].hookInput?.stdin;
  if (stdin === undefined) throw new Error("Missing hook input");
  const hook = JSON.parse(stdin) as { tool_input: string };
  expect(JSON.parse(hook.tool_input)).toEqual({ path: "cafe\u0301.txt" });
  const executions = f.execute.mock.calls.length;
  const approvals = f.approvalHandler.mock.calls.length;
  for (const path of ["%%%", encodeExactToolPath("../outside.txt")]) {
    expect(
      await f.tools.executeWithHooks(
        "read_file",
        JSON.stringify({ path, path_encoding: "json-base64" }),
        context,
      ),
    ).toContain("错误");
  }
  expect(f.execute.mock.calls).toHaveLength(executions);
  expect(f.approvalHandler.mock.calls).toHaveLength(approvals);
});

it("serializes pre/tool/post with independent durable approvals", async () => {
  const f = fixture(),
    kinds: string[] = [];
  const engine = new HookEngine({ pre_tool_use: "fixture-before", post_tool_use: "fixture-after" });
  f.execute.mockImplementation(async (_command, options) => {
    options.beforeSpawn?.();
    const row = f.store.getProjection("task", f.task.id);
    if (row?.kind !== "task") throw new Error("missing task");
    kinds.push(row.value.execution?.activeAction?.kind ?? "missing");
    return {
      stdout: "checked",
      stderr: "",
      output: "checked",
      outcome: "succeeded",
      exitCode: 0,
      timedOut: false,
      isError: false,
      denied: false,
      assemblyFailure: false,
    };
  });
  const output = await f.tools.executeWithHooks("bash", '{"command":"echo fixture"}', {
    taskId: f.task.id,
    generation: 1,
    mode: "confirm",
    sessionId: "fixture",
    engine,
  });
  expect(kinds).toEqual(["hook", "bash", "hook"]);
  expect(f.approvalHandler.mock.calls.map(([request]) => request.tool)).toEqual([
    "hook:pre_tool_use",
    "bash",
    "hook:post_tool_use",
  ]);
  expect(output).toContain("[hooks] checked");
});

it("does not run post hooks after an actual tool returns unknown", async () => {
  const f = fixture(),
    engine = new HookEngine({ post_tool_use: "fixture-after" });
  f.execute.mockImplementation(async () => ({
    stdout: "",
    stderr: "",
    output: "unknown",
    outcome: "unknown",
    exitCode: null,
    timedOut: true,
    isError: true,
    denied: false,
    assemblyFailure: false,
  }));
  await expect(
    f.tools.executeWithHooks("bash", '{"command":"echo fixture"}', {
      taskId: f.task.id,
      generation: 1,
      mode: "confirm",
      sessionId: "fixture",
      engine,
    }),
  ).rejects.toThrow();
  expect(f.approvalHandler.mock.calls.map(([request]) => request.tool)).toEqual(["bash"]);
  expect(f.execute).toHaveBeenCalledOnce();
});

it("rejects forbidden commands before hooks and recognizes the current search tool", async () => {
  const f = fixture(),
    engine = new HookEngine({ pre_tool_use: "fixture-before" });
  f.policy.mergeOverlay(parseRulesDsl('prefix_rule(["fixture-denied"], decision="forbidden")'));
  const context = {
    taskId: f.task.id,
    generation: 1,
    mode: "confirm" as const,
    sessionId: "fixture",
    engine,
  };
  expect(await f.tools.executeWithHooks("bash", '{"command":"fixture-denied"}', context)).toContain(
    "安全策略拒绝",
  );
  expect(f.execute).not.toHaveBeenCalled();
  f.tools.turnSearch = {
    bound: {} as never,
    plan: {
      mode: "client-kimi",
      tier: "basic",
      includeContent: false,
      limit: 1,
      tool: {
        name: "web_search",
        description: "fixture",
        parameters: { required: ["query"], properties: { query: { type: "string" } } },
      },
    },
  };
  f.approvalHandler.mockResolvedValue("denied");
  expect(await f.tools.executeWithHooks("web_search", '{"query":"fixture"}', context)).toContain(
    "hook 阻断",
  );
  expect(f.approvalHandler).toHaveBeenCalledOnce();
  expect(f.execute).not.toHaveBeenCalled();
});
