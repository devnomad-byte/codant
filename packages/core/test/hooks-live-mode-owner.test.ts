/** Real Session/Worker/lifecycle paths; the sandbox process and external IO are never started. */
import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { AntRegistry } from "../src/ant/registry.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { LifecycleHookOwner } from "../src/ant/lifecycle-hook-owner.js";
import type { ExecutionLease } from "../src/ant/execution-lease.js";
import type { SessionManagerDeps } from "../src/ant/session-types.js";
import * as GitInfo from "../src/ant/git-info.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelClient, ModelTargetIdentity } from "../src/model/client.js";
import type { NeutralResult, WireAdapter } from "../src/model/types.js";
import * as SandboxExecution from "../src/sandbox/execute.js";
import { SandboxRuntime } from "../src/sandbox/sandbox-runtime.js";
import type {
  SandboxRuntimeExecution,
  SandboxRuntimeIdentity,
} from "../src/sandbox/sandbox-runtime.js";

const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External process/network forbidden in hook owner fixture");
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

type SandboxInput = Parameters<typeof SandboxExecution.executeSandboxed>[0];
type SandboxResult = Awaited<ReturnType<typeof SandboxExecution.executeSandboxed>>;
interface TestOwner {
  readonly manager: SessionManager;
  readonly registry: AntRegistry;
  readonly hooks: HookEngine;
}

const owners = new Set<TestOwner>();
const pending = new Set<Promise<unknown>>();
const releases = new Set<() => void>();
const prepared: SandboxRuntimeIdentity[] = [];
const dispatched: SandboxInput[] = [];
let onSandbox: ((input: SandboxInput) => Promise<void> | undefined) | undefined;
let afterSandboxDispatch: ((input: SandboxInput) => Promise<void> | undefined) | undefined;
let cleanupFailure: AggregateError | undefined;

function own<T>(operation: Promise<T>): Promise<T> {
  pending.add(operation);
  void operation.catch(() => undefined);
  return operation;
}

function gate() {
  const entered = Promise.withResolvers<SandboxInput>();
  const waiting = Promise.withResolvers<undefined>();
  const release = () => waiting.resolve(undefined);
  releases.add(release);
  return { entered, wait: waiting.promise, release };
}

function fixtureRoot(): string {
  const supplied = process.env["CODANT_ACCEPTANCE_FIXTURE"];
  if (supplied === undefined || !isAbsolute(supplied))
    throw new Error("Set CODANT_ACCEPTANCE_FIXTURE to an existing absolute D-drive fixture root");
  const root = resolve(supplied);
  if (process.platform === "win32" && parse(root).root.toLowerCase() !== "d:\\")
    throw new Error("Hook acceptance fixture must remain on D drive");
  if (!statSync(root).isDirectory())
    throw new Error("Hook acceptance fixture root is not a directory");
  return root;
}

function result(outcome: "succeeded" | "failed", cause?: unknown): SandboxResult {
  return {
    output: outcome === "succeeded" ? "fixture complete" : "fixture guard rejected",
    stdout: "",
    stderr: cause instanceof Error ? cause.message : "",
    isError: outcome !== "succeeded",
    timedOut: false,
    denied: false,
    assemblyFailure: outcome !== "succeeded",
    exitCode: outcome === "succeeded" ? 0 : null,
    outcome,
  };
}

beforeEach(() => {
  if (cleanupFailure !== undefined) throw cleanupFailure;
  if (owners.size || pending.size || releases.size)
    throw new Error("Previous fixture owner retained");
  prepared.length = 0;
  dispatched.length = 0;
  onSandbox = undefined;
  afterSandboxDispatch = undefined;
  external.denied.mockClear();
  vi.stubGlobal("fetch", external.denied);
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
  vi.spyOn(SandboxRuntime.prototype, "prepare").mockImplementation(async (_workspace, identity) => {
    prepared.push(Object.freeze({ ...identity }));
    // The mocked executor never starts a native runner. The original manager still owns this port.
    return { confirmed: true, stop() {}, async drain() {} } as unknown as SandboxRuntimeExecution;
  });
  vi.spyOn(SandboxExecution, "executeSandboxed").mockImplementation(async (input) => {
    try {
      await onSandbox?.(input);
      input.beforeSpawn?.();
      dispatched.push(input); // Only a fixture observation, never a process dispatch.
      await afterSandboxDispatch?.(input);
      return result("succeeded");
    } catch (cause) {
      return result("failed", cause);
    }
  });
});

afterEach(async () => {
  const failures: unknown[] = [];
  for (const release of releases) release();
  await Promise.allSettled([...pending]);
  for (const { manager, registry, hooks } of owners) {
    try {
      manager.stop();
      await manager.drain();
      hooks.close();
      await hooks.drain();
      if (manager.hasActiveWork || manager.activeTurns || registry.list().length)
        throw new Error("Original Session/hook owners did not settle");
    } catch (error) {
      failures.push(error);
    }
  }
  if (external.denied.mock.calls.length !== 0)
    failures.push(new Error("An external process or network path was attempted"));
  if (failures.length > 0) {
    cleanupFailure = new AggregateError(failures, "Hook fixture owners retained");
    throw cleanupFailure;
  }
  owners.clear();
  pending.clear();
  releases.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // Retain only this test's small D-drive fixture; no delete or cleanup script is invoked.
});

function setup(hooks: HookEngine, approvalHandler?: SessionManagerDeps["approvalHandler"]) {
  const fixture = mkdtempSync(join(fixtureRoot(), "codant-hook-owner-"));
  const data = join(fixture, "data");
  const workspace = join(fixture, "workspace");
  const temp = join(fixture, "temp");
  mkdirSync(data);
  mkdirSync(workspace);
  mkdirSync(temp);
  mkdirSync(join(workspace, ".git"));
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubEnv("TEMP", temp);
  vi.stubEnv("TMP", temp);
  vi.stubEnv("TMPDIR", temp);

  const complete = vi.fn(async (): Promise<NeutralResult> => ({
    text: "## 任务意图\n测试压缩\n## 生效约束\n无外部动作\n## 已完成\n无\n## 未知与风险\n无\n## 下一步计划\n继续",
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "fixture",
  }));
  const stream = vi.fn<WireAdapter["stream"]>(async function* () {
    yield { kind: "text-delta", text: "fixture answer" };
    yield { kind: "finish", reason: "stop" };
  });
  const adapter: WireAdapter = { wire: "openai-chat-completions", complete, stream };
  const target: ModelTargetIdentity = {
    version: 1,
    configSource: join(data, "config.toml"),
    alias: "m",
    provider: "fixture",
    wire: "openai-chat-completions",
    baseUrl: "http://fixture.invalid",
    model: "fixture",
    capabilities: [],
    contextWindow: 128_000,
    contextBudget: { source: "configured", serviceVerified: false },
    fingerprint: "a".repeat(64),
  };
  const model = {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    readTarget: async () => target,
    bind: async () => ({
      alias: "m",
      provider: "fixture",
      wire: "openai-chat-completions",
      baseUrl: "http://fixture.invalid",
      model: "fixture",
      apiKey: "fixture",
      contextWindow: 128_000,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    }),
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }) as const,
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
  const bus = new PheromoneBus(systemClock());
  const registry = new AntRegistry();
  const manager = new SessionManager({
    bus,
    registry,
    modelClient: model,
    hooks,
    ...(approvalHandler === undefined ? {} : { approvalHandler }),
  });
  owners.add({ manager, registry, hooks });
  return { manager, bus, registry, workspace, complete, stream };
}

function originalIdentity(input: SandboxInput, bus: PheromoneBus) {
  const identity = input.identity;
  expect(identity).toBeDefined();
  if (identity === undefined) throw new Error("Original hook sandbox identity missing");
  expect(prepared).toHaveLength(1);
  expect(prepared[0]).toMatchObject(identity);
  const snapshot = bus.executionSnapshot(identity.taskId);
  expect(snapshot.lease).toMatchObject({
    agentId: identity.agentId,
    generation: identity.generation,
  });
  expect(snapshot.execution?.activeAction).toMatchObject({
    kind: "hook",
    agentId: identity.agentId,
    generation: identity.generation,
  });
  return identity;
}

it("WIKI005 session_end uses the original exiting SessionEntry and lifecycle job identity", async () => {
  const hooks = new HookEngine({ session_end: "echo fixture" }, { log: () => undefined });
  const { manager, bus, workspace } = setup(hooks);
  const session = await own(manager.start(workspace, "full"));
  const original = manager.get(session.id);
  expect(original).toBeDefined();
  let jobTask: string | undefined;
  onSandbox = (input) => {
    expect(input.hookInput?.event).toBe("session_end");
    expect(manager.get(session.id)).toBe(original);
    expect(() => manager.getPermissionMode(session.id)).toThrow();
    const identity = originalIdentity(input, bus);
    jobTask = identity.taskId;
    expect(bus.taskGet(identity.taskId).task.title).toContain("Lifecycle hook: session_end");
  };
  await own(manager.exit(session.id));
  expect(manager.get(session.id)).toBeUndefined();
  expect(dispatched).toHaveLength(1);
  expect(jobTask).toBeDefined();
  if (jobTask === undefined) throw new Error("Original lifecycle task was not captured");
  expect(bus.executionSnapshot(jobTask).execution?.receipt?.outcome).toBe("succeeded");
});

it.each(["plan", "confirm"] as const)(
  "WIKI005 independent session_start job rejects a live downgrade to %s before dispatch",
  async (nextMode) => {
    const hooks = new HookEngine({ session_start: "echo fixture" }, { log: () => undefined });
    const { manager, bus, workspace } = setup(hooks);
    const hold = gate();
    let jobTask: string | undefined;
    onSandbox = async (input) => {
      expect(input.hookInput?.event).toBe("session_start");
      const identity = originalIdentity(input, bus);
      jobTask = identity.taskId;
      expect(bus.taskGet(identity.taskId).task.title).toContain("Lifecycle hook: session_start");
      hold.entered.resolve(input);
      await hold.wait;
    };
    const starting = own(manager.start(workspace, "full"));
    try {
      const input = await Promise.race([
        hold.entered.promise,
        starting.then(() => {
          throw new Error("Session start returned before the original sandbox guard");
        }),
      ]);
      const sessionId = input.hookInput?.sessionId;
      if (sessionId === undefined) throw new Error("Original session identity missing");
      const original = manager.get(sessionId);
      expect(original).toBeDefined();
      manager.setPermissionMode(sessionId, nextMode);
      expect(manager.get(sessionId)).toBe(original);
      hold.release();
      await starting;
      expect(dispatched).toHaveLength(0);
      expect(jobTask).toBeDefined();
      if (jobTask === undefined) throw new Error("Original lifecycle task was not captured");
      expect(bus.executionSnapshot(jobTask).execution?.receipt?.outcome).toBe("failed");
    } finally {
      hold.release();
      await starting.catch(() => undefined);
    }
  },
);

it("WIKI005 independent lifecycle job preserves the result after an accepted dispatch", async () => {
  const hooks = new HookEngine({ session_start: "echo fixture" }, { log: () => undefined });
  const { manager, bus, workspace } = setup(hooks);
  const hold = gate();
  let jobTask: string | undefined;
  afterSandboxDispatch = async (input) => {
    const identity = originalIdentity(input, bus);
    jobTask = identity.taskId;
    hold.entered.resolve(input);
    await hold.wait;
  };
  const starting = own(manager.start(workspace, "full"));
  try {
    const input = await Promise.race([
      hold.entered.promise,
      starting.then(() => {
        throw new Error("Session start returned before the original dispatched result");
      }),
    ]);
    const sessionId = input.hookInput?.sessionId;
    if (sessionId === undefined) throw new Error("Original session identity missing");
    manager.setPermissionMode(sessionId, "plan");
    hold.release();
    await starting;
    expect(dispatched).toHaveLength(1);
    expect(jobTask).toBeDefined();
    if (jobTask === undefined) throw new Error("Original lifecycle task was not captured");
    expect(bus.executionSnapshot(jobTask).execution?.receipt?.outcome).toBe("succeeded");
  } finally {
    hold.release();
    await starting.catch(() => undefined);
  }
});

it("WIKI005 approval_request preserves the original confirmed turn ceiling after a session raise", async () => {
  const hooks = new HookEngine({ approval_request: "echo fixture" }, { log: () => undefined });
  const recursiveApproval = vi.fn(async () => "approved" as const);
  const { manager, bus, workspace, stream } = setup(hooks, recursiveApproval);
  const session = await own(manager.start(workspace, "confirm"));
  const entered = Promise.withResolvers<undefined>();
  const waiting = Promise.withResolvers<undefined>();
  const release = () => waiting.resolve(undefined);
  releases.add(release);
  stream.mockImplementationOnce(async function* () {
    entered.resolve(undefined);
    await waiting.promise;
    yield { kind: "text-delta", text: "fixture answer" };
    yield { kind: "finish", reason: "stop" };
  });
  const sending = own(manager.send(session.id, "测试原轮次权限上限"));
  let notification: LifecycleHookOwner | undefined;
  try {
    await Promise.race([
      entered.promise,
      sending.then(() => {
        throw new Error("Original turn returned before the controlled model stream");
      }),
    ]);
    const entry = manager.get(session.id) as
      { scout: { id: string }; execution?: ExecutionLease } | undefined;
    const execution = entry?.execution;
    if (entry === undefined || execution === undefined)
      throw new Error("Original SessionEntry execution was not retained");
    execution.assertCurrent();
    manager.setPermissionMode(session.id, "full");
    expect(manager.getPermissionMode(session.id)).toBe("full");
    const source = manager.approvalHookSource({
      taskId: execution.taskId,
      agentId: entry.scout.id,
      generation: execution.generation,
      actionId: "fixture-original-approval",
      fingerprint: "a".repeat(64),
    });
    if (source === undefined) throw new Error("Original approval source was not found");
    expect(source.mode).toBe("confirm");
    expect(source.currentMode?.()).toBe("confirm");

    const submitted = vi.spyOn(bus, "submit");
    notification = new LifecycleHookOwner({ bus, hooks });
    await own(notification.run("approval_request", source, { tool_name: "bash" }));
    expect(submitted).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Lifecycle hook: approval_request",
        permissionCeiling: "confirm",
      }),
    );
    expect(recursiveApproval).not.toHaveBeenCalled();
    expect(prepared).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
  } finally {
    try {
      notification?.stop();
      if (notification !== undefined) await notification.drain();
    } finally {
      release();
      await sending.catch(() => undefined);
    }
  }
});

it("WIKI005 manual compact uses its borrowed lease for the real sandbox manager", async () => {
  const hooks = new HookEngine({ pre_compact: "echo fixture" }, { log: () => undefined });
  const { manager, bus, workspace, complete } = setup(hooks);
  const runMessage = vi.spyOn(WorkerAnt.prototype, "runMessage");
  const runTask = vi.spyOn(WorkerAnt.prototype, "runTask");
  const readFiles = vi.spyOn(WorkerAnt.prototype, "readCompactionFiles");
  const session = await own(manager.start(workspace, "full"));
  session.history.push({ role: "user", content: "安全压缩测试" });
  let compactTask: string | undefined;
  onSandbox = (input) => {
    expect(input.hookInput?.event).toBe("pre_compact");
    const identity = originalIdentity(input, bus);
    compactTask = identity.taskId;
    expect(bus.taskGet(identity.taskId).task.title).toContain("上下文压缩");
    // These are the Worker methods that install its active execution; none ran for this compact.
    expect(runMessage).not.toHaveBeenCalled();
    expect(runTask).not.toHaveBeenCalled();
    expect(readFiles).not.toHaveBeenCalled();
  };
  await expect(
    own(manager.compact(session.id, undefined, { manual: true })),
  ).resolves.toMatchObject({
    compacted: true,
  });
  expect(complete).toHaveBeenCalled();
  expect(dispatched).toHaveLength(1);
  expect(compactTask).toBeDefined();
  if (compactTask === undefined) throw new Error("Original compact task was not captured");
  expect(bus.executionSnapshot(compactTask).execution?.receipt?.outcome).toBe("succeeded");
});
