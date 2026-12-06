import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { resolve } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AntRegistry,
  ExecutionLease,
  WriteScopeRegistry,
  WorkerAnt,
  executeDelegateTool,
} from "@codant/core/ant";
import type {
  DelegateBridge,
  HuntExecutionRoot,
  SessionManager,
  SubtaskHandle,
} from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient, ResolvedConfig } from "@codant/core/model";
import type * as Model from "@codant/core/model";
import { HookEngine } from "@codant/core/hooks";
import { WorkerToolExecution } from "../../core/src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../../core/src/ant/worker-write-authority.js";
import type { WorkerToolDeps } from "../../core/src/ant/worker-tool-deps.js";

import { HuntAcceptedTaskPlan } from "../src/hunt-accepted-task-plan.js";
import { ScoutArtifact } from "../src/scout-artifact.js";
import { ScoutExecution } from "../src/scout-execution.js";
import { captureScoutParentSource } from "../src/scout-source-parent.js";
import { ScoutSubtasks } from "../src/scout-subtasks.js";
import { createScoutDelegateBridge } from "../src/scout-delegate-bridge.js";
import { subtaskPlanEvidence } from "../src/scout-subtask-plan.js";
import type { SubtaskMeta } from "../src/scout-subtask-types.js";
import { ScoutTaskOwner } from "../src/scout-task-owner.js";
import { ScoutWorkerFactory } from "../src/scout-worker.js";
import { ScoutRuntime } from "../src/scout.js";

// Only physical filesystem/artifact, trusted config and model IO are RAM boundaries.
// Selection, brand issuance, ParentSource, TaskOwner, Runtime, Factory and Worker stay real.
const ram = vi.hoisted(() => ({
  roots: new Set<string>(),
  denied: [] as string[],
  artifacts: [] as { taskId: string; closed: boolean }[],
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>();
  const path = await import("node:path");
  const absent = (): never => {
    throw Object.assign(new Error("RAM path absent"), { code: "ENOENT" });
  };
  const deniedRealpath = (): never => {
    ram.denied.push("fs.realpath");
    throw new Error("Asynchronous canonical IO is not authorized");
  };
  Object.assign(deniedRealpath, { native: deniedRealpath });
  const realpath = Object.assign(
    (value: string): string => {
      const name = path.resolve(value);
      return ram.roots.has(name) ? name : absent();
    },
    {
      native: (value: string): string => {
        const name = path.resolve(value);
        return ram.roots.has(name) ? name : absent();
      },
    },
  );
  const stat = (value: string): unknown => {
    const name = realpath(value);
    return {
      dev: 1n,
      ino: BigInt([...ram.roots].indexOf(name) + 1),
      nlink: 1n,
      mode: 0o40700n,
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    };
  };
  return {
    ...Object.fromEntries(
      Object.entries(fs).map(([key, value]) => [
        key,
        typeof value !== "function"
          ? value
          : (): never => {
              ram.denied.push(`fs.${key}`);
              throw new Error(`Unexpected filesystem IO: ${key}`);
            },
      ]),
    ),
    realpath: deniedRealpath,
    realpathSync: realpath,
    statSync: stat,
    lstatSync: stat,
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FsPromises>();
  return Object.fromEntries(
    Object.entries(fs).map(([key, value]) => [
      key,
      typeof value !== "function"
        ? value
        : (): never => {
            ram.denied.push(`fsp.${key}`);
            throw new Error(`Unexpected asynchronous filesystem IO: ${key}`);
          },
    ]),
  );
});
vi.mock("node:child_process", async (original) => {
  const module = await original<typeof ChildProcess>();
  return {
    ...module,
    ...Object.fromEntries(
      ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map((key) => [
        key,
        (): never => {
          ram.denied.push(`child.${key}`);
          throw new Error("No process is authorized by this RAM regression");
        },
      ]),
    ),
  };
});
vi.mock("@codant/core/model", async (original) => ({
  ...(await original<typeof Model>()),
  loadProjectConfig: async () => ({}),
}));
vi.mock("../src/scout-artifact.js", async () => {
  const { resolve: absolute } = await import("node:path");
  const { randomUUID: uuid } = await import("node:crypto");
  type Options = ConstructorParameters<typeof ScoutArtifact>[0];
  // This issuer owns finite RAM preparation/close facts, not a fake native success.
  class RamArtifact {
    readonly retained;
    readonly root: HuntExecutionRoot;
    readonly record;
    ready = false;
    closing: Promise<void> | undefined;
    constructor(private readonly options: Options) {
      options.execution.assertFor(options.bus, options.taskId, options.agentId, options.generation);
      const source = options.bus.delegationHistory(options.taskId),
        task = source.task;
      const identity: HuntExecutionRoot["identity"] = Object.freeze({
        taskId: task.id,
        rootTaskId: task.rootTaskId,
        parentTaskId: task.parentTaskId ?? null,
        agentId: options.agentId,
        generation: options.generation,
        attempt: {
          logicalTaskId: task.retryAttempt?.logicalTaskId ?? task.id,
          ordinal: task.retryAttempt?.ordinal ?? 0,
          previousTaskId: task.retryAttempt?.previousTaskId ?? null,
          decisionId: task.retryAttempt?.decisionId ?? null,
        },
        intentId: task.originalDelegation?.intentId ?? null,
        semanticRoot: options.semanticRoot,
        sourceExecutionRoot: options.sourceExecutionRoot,
        ledger: { source: source.source, throughSeq: source.throughSeq, sourceComplete: true },
      });
      this.retained = { identity };
      this.record = { taskId: task.id, closed: false };
      ram.artifacts.push(this.record);
      const executionRoot = absolute(options.semanticRoot, ".ram-execution", task.id);
      this.root = Object.freeze({
        identity,
        artifactId: uuid(),
        semanticRoot: options.semanticRoot,
        sourceExecutionRoot: options.sourceExecutionRoot,
        executionRoot,
        worktreeRoot: executionRoot,
        backupRoot: absolute(options.semanticRoot, ".ram-backups", task.id),
        baselineSHA256: "0".repeat(64),
        mode: "fs",
        git: null,
        necessaryReadRoots: [executionRoot],
        necessaryWriteRoots: [executionRoot],
        exclusions: [],
        assertCurrent: () => this.assertExecution(this.root),
        checkBaseline: async () => this.assertExecution(this.root),
      });
    }
    async prepare(): Promise<void> {
      this.options.execution.assertCurrent();
      this.options.assertSourceCurrent?.();
      // Only this RAM issuer's actual private root is materialized for Worker guards.
      ram.roots.add(this.root.executionRoot);
      ram.roots.add(this.root.backupRoot);
      this.ready = true;
    }
    describeExecution(): HuntExecutionRoot {
      this.assertExecution(this.root);
      return this.root;
    }
    ownsExecution(root: HuntExecutionRoot): boolean {
      return root === this.root && this.ready && root.identity === this.retained.identity;
    }
    assertExecution(root: HuntExecutionRoot): void {
      if (root !== this.root || !this.ready || this.record.closed)
        throw new Error("RAM artifact root is not the original open owner");
      this.options.execution.assertCurrent();
    }
    finish(): Promise<void> {
      return (this.closing ??= Promise.resolve().then(() => {
        this.record.closed = true;
        this.options.progress();
      }));
    }
    assertSettled(): void {
      if (!this.record.closed) throw new Error("RAM artifact still open");
    }
  }
  return { ScoutArtifact: RamArtifact };
});

const workspace = resolve("/codant-ram/workspace"),
  otherWorkspace = resolve("/codant-ram/other");
const active: { cleanup(): Promise<void> }[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  ram.roots = new Set([workspace, otherWorkspace]);
  ram.denied = [];
  ram.artifacts = [];
  vi.stubGlobal("fetch", (): never => {
    ram.denied.push("fetch");
    throw new Error("No model/network request is authorized");
  });
});
afterEach(async () => {
  try {
    const errors: unknown[] = [];
    for (const item of active.splice(0).reverse()) {
      try {
        await item.cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    expect(ram.denied).toEqual([]);
    expect(ram.artifacts.every((item) => item.closed)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    if (errors.length > 0) throw new AggregateError(errors, "RAM original cleanup failed");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

function configuration(): ResolvedConfig {
  return {
    configSource: "RAM trusted user config",
    huntChecks: [
      ...Array.from({ length: 40 }, (_, index) => ({
        id: `check-${String(index).padStart(2, "0")}-${"x".repeat(30)}`,
        checker: "command",
        project_roots: [workspace],
        input_paths: ["a.ts"],
        timeout_ms: 1000,
        argv: ["RAM_COMMAND_MUST_NOT_LEAK"],
        output_paths: [],
      })),
      ...["check-a", "check-b", "check-extra"].map((id) => ({
        id,
        checker: "command",
        project_roots: [workspace],
        input_paths: ["a.ts"],
        timeout_ms: 1000,
        argv: ["RAM_COMMAND_MUST_NOT_LEAK"],
        output_paths: [],
      })),
      {
        id: "foreign-check",
        checker: "command",
        project_roots: [otherWorkspace],
        input_paths: ["a.ts"],
        timeout_ms: 1000,
        argv: ["RAM_FOREIGN_COMMAND_MUST_NOT_LEAK"],
        output_paths: [],
      },
    ],
  } as unknown as ResolvedConfig;
}
type Spawn = Parameters<DelegateBridge["spawnSubtask"]>[0];
function requiredHandle(handle: SubtaskHandle): SubtaskHandle & { taskId: string } {
  if (handle.decision === "reject" || !handle.taskId)
    throw new Error(`Expected accepted original child: ${handle.reason}`);
  return handle as SubtaskHandle & { taskId: string };
}
function requiredMeta(
  subtasks: ScoutSubtasks,
  taskId: string,
): SubtaskMeta & { huntPlan: HuntAcceptedTaskPlan } {
  const meta = subtasks.meta.get(taskId);
  if (meta?.huntPlan === undefined) throw new Error("Original child meta/plan missing");
  HuntAcceptedTaskPlan.assert(meta.huntPlan);
  return meta as SubtaskMeta & { huntPlan: HuntAcceptedTaskPlan };
}
function input(parentTaskId: string, extra: Partial<Spawn> = {}): Spawn {
  return {
    task: "bounded child",
    caste: "worker",
    kind: "code",
    files: ["a.ts"],
    turns: 2,
    parentTaskId,
    parentSignal: undefined,
    workspaceRoot: workspace,
    ...extra,
  };
}
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

// The Session capture is the explicit external turn-owner port here; the actual
// ParentSource implementation validates its original lease/controller/done/root.
// Retry qualification is a finite RAM physical-return fact, not full history replay.
function schedulingFixture(kind: "session" | "exec" | "hunt", answer = false) {
  const bus = new PheromoneBus(new FakeClock()),
    registry = new AntRegistry(),
    root = bus.submit({ title: "live parent", permissionCeiling: "confirm" }),
    agent = registry.register("worker"),
    lease = bus.claim(root.id, agent.id),
    controller = new AbortController(),
    parentGate = Promise.withResolvers<undefined>(),
    failures: unknown[] = [],
    tasks = new ScoutTaskOwner(
      (error) => failures.push(error),
      () => undefined,
    ),
    writeScope = new WriteScopeRegistry(),
    execution = new ExecutionLease({
      bus,
      taskId: root.id,
      agentId: agent.id,
      generation: lease.generation,
      signal: controller.signal,
      onFatal: (error) => failures.push(error),
    });
  const turn = {
    controller,
    done: parentGate.promise,
    identity: { agentId: agent.id, generation: lease.generation },
    execution,
    workspaceRoot: workspace,
    sourceExecutionRoot: workspace,
    sourceKind: kind === "exec" ? ("exec" as const) : ("session" as const),
    assertSourceCurrent: () => execution.assertCurrent(),
  };
  const sessions = {
    captureTask: (id: string) => (id === root.id && kind !== "hunt" ? turn : undefined),
  } as unknown as SessionManager;
  const plan = HuntAcceptedTaskPlan.accept(
    {
      title: "parent",
      real: true,
      cwd: workspace,
      checkIds: ["check-a", "check-b"],
      ...(answer ? { deliverable: "answer" as const } : {}),
    },
    "confirm",
  );
  let parentArtifact: ScoutArtifact | undefined;
  if (kind === "hunt") {
    void tasks.start(root.id, async () => parentGate.promise);
    tasks.bindLease(root.id, { agentId: agent.id, generation: lease.generation });
    tasks.holdExecution(root.id, execution);
    parentArtifact = new ScoutArtifact({
      bus,
      taskId: root.id,
      agentId: agent.id,
      generation: lease.generation,
      execution,
      semanticRoot: workspace,
      sourceExecutionRoot: workspace,
      dataDir: undefined,
      progress: () => tasks.settleResources(),
      candidateValidation: () => {
        throw new Error("No candidate is authorized");
      },
    });
    tasks.holdArtifact(root.id, execution, parentArtifact);
    tasks.bindHuntPlan(root.id, plan);
    tasks.bindResources(root.id, () => parentArtifact?.assertSettled());
  }
  const originalDone = new Map<string, Promise<void>>(),
    settled = new Set<string>(),
    dispatches: { taskId: string; meta: SubtaskMeta }[] = [];
  const readCheckConfig = vi.fn(async () => configuration());
  const sourceForParent = vi.fn((id: string) =>
    captureScoutParentSource(id, { bus, tasks, sessions }),
  );
  const subtasks = new ScoutSubtasks({
    bus,
    tasks,
    registry,
    writeScope,
    config: {
      enabled: true,
      thresholdPersist: false,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 6,
    },
    readCheckConfig,
    permissionForParent: () => "confirm",
    parentOwner: (id) => tasks.capture(id) ?? sessions.captureTask(id),
    sourceForParent,
    qualify: (id, source) => {
      if (!settled.has(id) || originalDone.get(id) === undefined || source.retirement === undefined)
        throw new Error("RAM original child return/retirement not confirmed");
      return { replaySafe: true, reason: "explicit RAM no-IO child returned and retired" };
    },
    cancel: async (id, reason) => {
      const state = bus.executionSnapshot(id);
      if (state.status === "pending") bus.cancel(id, reason);
    },
    onError: (error) => failures.push(error),
    dispatch: async (taskId, meta) => {
      // Scheduling-only consumer: no Worker/model/native execution is claimed.
      dispatches.push({ taskId, meta });
    },
  });
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    // Scheduling-only pending cards own no physical child. Cancel those originals
    // before sealing the queue, including when a body assertion stopped early.
    for (const card of bus.state(root.id).tasks) {
      if (card.parentTaskId !== undefined && card.status === "pending") {
        if (tasks.capture(card.id) !== undefined) throw new Error("Original RAM child still owned");
        bus.cancel(card.id, "RAM scheduling fixture cancellation");
      }
    }
    await subtasks.drain();
    subtasks.stop();
    await subtasks.drain();
    await parentArtifact?.finish();
    parentGate.resolve(undefined);
    await tasks.drain();
    execution.close();
    registry.unregister(agent.id, "RAM fixture closed");
    expect(tasks.hasActiveWork).toBe(false);
    expect(subtasks.hasActiveWork).toBe(false);
    expect(failures).toEqual([]);
  };
  active.push({ cleanup });
  return {
    bus,
    registry,
    root,
    agent,
    tasks,
    subtasks,
    plan,
    parentArtifact,
    execution,
    failures,
    dispatches,
    readCheckConfig,
    sourceForParent,
    async prepare(): Promise<void> {
      await parentArtifact?.prepare();
    },
    async failReturned(taskId: string): Promise<void> {
      const handle = registry.register("worker", agent.id),
        childLease = bus.claim(taskId, handle.id),
        returned = Promise.withResolvers<undefined>();
      const done = tasks.start(taskId, async () => returned.promise);
      originalDone.set(taskId, done);
      tasks.bindLease(taskId, { agentId: handle.id, generation: childLease.generation });
      const childExecution = new ExecutionLease({
        bus,
        taskId,
        agentId: handle.id,
        generation: childLease.generation,
        signal: new AbortController().signal,
        onFatal: (error) => failures.push(error),
      });
      tasks.holdExecution(taskId, childExecution);
      let physicalReturned = false;
      tasks.bindResources(taskId, () => {
        if (!physicalReturned) throw new Error("Original RAM child not returned");
      });
      bus.fail(taskId, handle.id, childLease.generation, "RAM known no-IO failure");
      physicalReturned = true;
      returned.resolve(undefined);
      await done;
      const retirement = bus.retireDelegation(taskId, handle.id, childLease.generation);
      expect(retirement).toBeDefined();
      settled.add(taskId);
      registry.unregister(handle.id, "RAM original return");
      subtasks.reservedFiles.delete(taskId);
      writeScope.release(taskId);
    },
  };
}

it("proves only the actual answer parent's zero-check scout and original non-cancelling wait", async () => {
  const f = schedulingFixture("hunt", true);
  await f.prepare();
  const source = f.sourceForParent(f.root.id),
    root = source.huntExecutionRoot;
  if (root === undefined) throw new Error("Original parent root missing");
  const context = {
    parentTaskId: f.root.id,
    parentSignal: undefined,
    workspaceRoot: workspace,
    sourceExecutionRoot: root.executionRoot,
    sourceKind: "hunt" as const,
    execution: f.execution,
    huntExecutionRoot: root,
  };
  const bridge = createScoutDelegateBridge(
    f.subtasks,
    f.bus,
    () => undefined,
    (error) => {
      throw error;
    },
  );
  const scout = requiredHandle(
    await bridge.spawnSubtask(input(f.root.id, { ...context, caste: "scout", files: [] })),
  );
  expect(bridge.consumeSafeAnswerCoordination?.({ ...scout }, context)).toBe(false);
  expect(bridge.consumeSafeAnswerCoordination?.(scout, context)).toBe(true);
  expect(bridge.consumeSafeAnswerCoordination?.(scout, context)).toBe(false);

  const first = await bridge.waitSubtasks([scout.taskId], 0, context);
  expect(first[0]?.status).toBe("pending");
  expect(bridge.consumeSafeAnswerCoordination?.([...first], context)).toBe(false);
  expect(bridge.consumeSafeAnswerCoordination?.(first, context)).toBe(true);
  const lease = f.bus.claim(scout.taskId, "fixture-scout");
  f.bus.complete(scout.taskId, "fixture-scout", lease.generation, "RAM completion only");
  const completed = await bridge.waitSubtasks([scout.taskId], 1, context);
  expect(completed[0]).toMatchObject({ status: "completed", resourcesSettled: true });
  expect(bridge.consumeSafeAnswerCoordination?.(completed, context)).toBe(true);

  const checked = requiredHandle(
    await bridge.spawnSubtask(
      input(f.root.id, { ...context, caste: "scout", files: [], checkIds: ["check-a"] }),
    ),
  );
  expect(bridge.consumeSafeAnswerCoordination?.(checked, context)).toBe(false);
  const writer = requiredHandle(
    await bridge.spawnSubtask(input(f.root.id, { ...context, checkIds: ["check-a"] })),
  );
  expect(bridge.consumeSafeAnswerCoordination?.(writer, context)).toBe(false);
});

it("does not classify a changed or timeout-cancelled original child", async () => {
  const f = schedulingFixture("hunt", true);
  await f.prepare();
  const source = f.sourceForParent(f.root.id),
    root = source.huntExecutionRoot;
  if (root === undefined) throw new Error("Original parent root missing");
  const context = {
    parentTaskId: f.root.id,
    parentSignal: undefined,
    workspaceRoot: workspace,
    sourceExecutionRoot: root.executionRoot,
    sourceKind: "hunt" as const,
    execution: f.execution,
    huntExecutionRoot: root,
  };
  const bridge = createScoutDelegateBridge(
    f.subtasks,
    f.bus,
    () => undefined,
    (error) => {
      throw error;
    },
  );
  const child = requiredHandle(
    await bridge.spawnSubtask(input(f.root.id, { ...context, caste: "scout", files: [] })),
  );
  const observed = await bridge.waitSubtasks([child.taskId], 0, context);
  f.bus.cancel(child.taskId, "original child cancelled after snapshot");
  expect(bridge.consumeSafeAnswerCoordination?.(observed, context)).toBe(false);

  const late = requiredHandle(
    await bridge.spawnSubtask(input(f.root.id, { ...context, caste: "scout", files: [] })),
  );
  const waiting = bridge.waitSubtasks([late.taskId], 0.01, context);
  await vi.advanceTimersByTimeAsync(20);
  const timedOut = await waiting;
  expect(timedOut[0]?.status).toBe("cancelled");
  expect(bridge.consumeSafeAnswerCoordination?.(timedOut, context)).toBe(false);
});

it("joins the actual worker activity, host delegate and original completion gate", async () => {
  const f = schedulingFixture("hunt", true);
  await f.prepare();
  const source = f.sourceForParent(f.root.id),
    root = source.huntExecutionRoot;
  if (root === undefined) throw new Error("Original parent root missing");
  const bridge = createScoutDelegateBridge(
    f.subtasks,
    f.bus,
    () => undefined,
    (error) => {
      throw error;
    },
  );
  const authority = new WorkerWriteAuthority(
    f.bus,
    f.agent.id,
    undefined,
    undefined,
    undefined,
    () => f.execution,
  );
  const tool = new WorkerToolExecution({
    bus: f.bus,
    id: f.agent.id,
    workspaceRoot: root.executionRoot,
    semanticWorkspaceRoot: workspace,
    huntExecutionRoot: root,
    sourceKind: "hunt",
    getExecution: () => f.execution,
    assertCurrent: source.assertCurrent,
    readResources: { assertSettled: () => undefined },
    readScope: {},
    sessionApproved: new Set(),
    authority,
    delegate: bridge,
    delegateTaskId: f.root.id,
  } as unknown as WorkerToolDeps);
  const context = {
    taskId: f.root.id,
    generation: f.execution.generation,
    mode: "confirm" as const,
    sessionId: "RAM",
    engine: new HookEngine(undefined),
  };
  const spawned = await tool.executeWithHooksResult(
    "spawn_ant",
    '{"task":"inspect","caste":"scout","turns":2}',
    context,
  );
  const child = f.bus.state(f.root.id).tasks.find((task) => task.parentTaskId === f.root.id);
  if (child === undefined) throw new Error(`Actual child was not admitted: ${spawned.output}`);
  expect(spawned.output).toContain(child.id);
  await tool.executeWithHooksResult(
    "wait_ants",
    JSON.stringify({ taskIds: [child.id], timeoutS: 0 }),
    context,
  );
  expect(f.execution.activity).toMatchObject({ toolCalls: 2, localCalls: 2, unclassifiedCalls: 0 });
  // Only child execution/completion is substituted; the parent gate remains the real host gate.
  const lease = f.bus.claim(child.id, "RAM-child");
  f.bus.complete(child.id, "RAM-child", lease.generation, "RAM completion only");
  const waitForChild = () =>
    tool.executeWithHooksResult(
      "wait_ants",
      JSON.stringify({ taskIds: [child.id], timeoutS: 0 }),
      context,
    );
  f.subtasks.rememberCompletedAnswer(child.id, lease.generation - 1, "previous generation reply");
  const stale = await waitForChild();
  expect(stale.output).toContain("原答复未确认。验收摘要：RAM completion only");
  expect(stale.output).not.toContain("previous generation reply");
  f.subtasks.rememberCompletedAnswer(child.id, lease.generation, "current child reply 🐜");
  const current = await waitForChild();
  expect(current.output).toContain("原答复预览：current child reply 🐜");
  expect((await waitForChild()).output).toBe(current.output);
  expect(f.bus.taskGet(child.id).task.acceptanceEvidence).toBe("RAM completion only");
  expect(await f.subtasks.completionGate(f.root.id, () => f.execution.assertCurrent())).toBe(true);
});

it("does not certify an unknown queue failure or a different parent context", async () => {
  const f = schedulingFixture("hunt", true);
  await f.prepare();
  const source = f.sourceForParent(f.root.id),
    root = source.huntExecutionRoot;
  if (root === undefined) throw new Error("Original parent root missing");
  const context = {
    parentTaskId: f.root.id,
    parentSignal: undefined,
    workspaceRoot: workspace,
    sourceExecutionRoot: root.executionRoot,
    sourceKind: "hunt" as const,
    execution: f.execution,
    huntExecutionRoot: root,
  };
  const bridge = createScoutDelegateBridge(
    f.subtasks,
    f.bus,
    () => undefined,
    (error) => {
      throw error;
    },
  );
  const ordinary = requiredHandle(
    await bridge.spawnSubtask(input(f.root.id, { ...context, caste: "scout", files: [] })),
  );
  expect(
    bridge.consumeSafeAnswerCoordination?.(ordinary, { ...context, parentTaskId: randomUUID() }),
  ).toBe(false);

  const originalAppend = f.bus.appendEvidence.bind(f.bus),
    failure = new Error("RAM queue declaration unconfirmed");
  let injected = false;
  vi.spyOn(f.bus, "appendEvidence").mockImplementation((id, evidence) => {
    if (!injected && evidence.includes("subtask-write-declaration")) {
      injected = true;
      throw failure;
    }
    return originalAppend(id, evidence);
  });
  const queued = requiredHandle(
    await bridge.spawnSubtask(input(f.root.id, { ...context, caste: "scout", files: [] })),
  );
  expect(injected).toBe(true);
  expect(queued.decision).toBe("queue");
  expect(queued.reason).toContain("未确认");
  expect(bridge.consumeSafeAnswerCoordination?.(queued, context)).toBe(false);
  expect(f.failures).toEqual([failure]);
  f.failures.splice(0, 1);
});

it("uses the actual scheduler cap for omitted turns while preserving explicit rejection", async () => {
  const f = schedulingFixture("hunt", true);
  await f.prepare();
  const source = f.sourceForParent(f.root.id),
    root = source.huntExecutionRoot;
  if (root === undefined) throw new Error("Original parent root missing");
  const context = {
    parentTaskId: f.root.id,
    parentSignal: undefined,
    workspaceRoot: workspace,
    sourceExecutionRoot: root.executionRoot,
    sourceKind: "hunt" as const,
    execution: f.execution,
    huntExecutionRoot: root,
  };
  const bridge = createScoutDelegateBridge(
    f.subtasks,
    f.bus,
    () => undefined,
    (error) => {
      throw error;
    },
  );
  const accepted = await executeDelegateTool(
    "spawn_ant",
    '{"task":"inspect","caste":"scout"}',
    bridge,
    context,
  );
  const child = f.bus.state(f.root.id).tasks.find((task) => task.parentTaskId === f.root.id);
  if (child === undefined) throw new Error(`Original child not admitted: ${accepted}`);
  expect(f.subtasks.meta.get(child.id)?.turns).toBe(6);
  expect(f.bus.delegationHistory(child.id).task.originalDelegation?.turns).toBe(6);
  const before = f.bus.state(f.root.id).tasks.length;
  const rejected = await executeDelegateTool(
    "spawn_ant",
    '{"task":"too long","caste":"scout","turns":7}',
    bridge,
    context,
  );
  expect(rejected).toContain("turns必须是1～6");
  expect(f.bus.state(f.root.id).tasks).toHaveLength(before);
});

it("parent source dispatch binding retains one original hot source and all live authority gates", async () => {
  const f = schedulingFixture("hunt");
  await f.prepare();
  const accept = vi.spyOn(HuntAcceptedTaskPlan, "accept");
  const handle = requiredHandle(await f.subtasks.spawnSubtask(input(f.root.id)));
  expect(handle.decision).toBe("dispatch");
  const delivered = f.dispatches.find((entry) => entry.taskId === handle.taskId);
  if (delivered === undefined || f.parentArtifact === undefined)
    throw new Error("Actual public spawn did not reach the dispatch callback");
  const meta = requiredMeta(f.subtasks, handle.taskId),
    source = meta.parentSource,
    plan = meta.huntPlan,
    capturedCount = f.sourceForParent.mock.calls.length,
    originalAccepts = accept.mock.calls.length;
  expect(delivered.meta).toBe(meta);
  expect(source).toBe(f.sourceForParent.mock.results[0]?.value);
  expect(source.huntExecutionRoot).toBe(f.parentArtifact.describeExecution());
  expect(subtaskPlanEvidence(plan).parentTaskId).toBe(f.root.id);
  const lease = vi.spyOn(f.execution, "assertFor"),
    physical = vi.spyOn(f.parentArtifact, "assertExecution");
  // Original ParentSource uses exactly this lease and RAM physical root; neither is replaced.
  for (let index = 1; index <= 3; index++) {
    f.subtasks.assertSubmission(meta);
    expect(lease).toHaveBeenCalledTimes(index);
    expect(physical).toHaveBeenCalledTimes(index);
  }
  const record = f.tasks.capture(f.root.id),
    originalDone = record && Object.getOwnPropertyDescriptor(record, "done");
  if (record === undefined || originalDone === undefined) throw new Error("Missing parent owner");
  lease.mockClear();
  physical.mockClear();
  Object.defineProperty(record, "done", { ...originalDone, value: Promise.resolve() });
  try {
    expect(() => f.subtasks.assertSubmission(meta)).toThrow("原执行已关闭或变化");
    expect(lease).not.toHaveBeenCalled();
    expect(physical).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(record, "done", originalDone);
  }
  const denied = new Error("RAM original source root unavailable");
  physical.mockImplementationOnce(() => {
    throw denied;
  });
  expect(() => f.subtasks.assertSubmission(meta)).toThrow(denied);
  expect(lease).toHaveBeenCalledOnce();
  expect(physical).toHaveBeenCalledOnce();
  f.subtasks.assertSubmission(meta);
  expect(lease).toHaveBeenCalledTimes(2);
  expect(physical).toHaveBeenCalledTimes(2);
  f.bus.requestCancel(f.root.id, "RAM original parent cancelled");
  expect(() => f.subtasks.assertSubmission(meta)).toThrow("原执行权已失效");
  expect(lease).toHaveBeenCalledTimes(2);
  expect(physical).toHaveBeenCalledTimes(2);
  expect(f.sourceForParent).toHaveBeenCalledTimes(capturedCount);
  expect(accept).toHaveBeenCalledTimes(originalAccepts);
  expect(meta.parentSource).toBe(source);
  expect(meta.huntPlan).toBe(plan);
  expect(f.dispatches).toEqual([{ taskId: handle.taskId, meta }]);
});

it("rejects Session/exec missing or unauthorized check selection before decompose, but admits a genuine read-only scout", async () => {
  for (const kind of ["session", "exec"] as const) {
    const f = schedulingFixture(kind),
      decompose = vi.spyOn(f.bus, "decompose");
    const missing = await f.subtasks.spawnSubtask(input(f.root.id));
    expect(missing.decision).toBe("reject");
    expect(Buffer.byteLength(missing.reason, "utf8")).toBeLessThanOrEqual(1024);
    expect(missing.reason).toContain("id:checker");
    expect(missing.reason).toContain("省略");
    expect(missing.reason).not.toContain("RAM_COMMAND");
    expect(missing.reason).not.toContain("foreign-check");
    for (const checkIds of [[], ["check-a", "check-a"], ["foreign-check"], ["unknown"]]) {
      expect((await f.subtasks.spawnSubtask(input(f.root.id, { checkIds }))).decision).toBe(
        "reject",
      );
    }
    expect(decompose).not.toHaveBeenCalled();
    expect(f.bus.state().tasks).toHaveLength(1);
    f.readCheckConfig.mockClear();
    const scout = requiredHandle(
      await f.subtasks.spawnSubtask(
        input(f.root.id, { caste: "scout", kind: "search", files: [] }),
      ),
    );
    expect(scout.decision).toBe("dispatch");
    expect(f.readCheckConfig).not.toHaveBeenCalled();
    const meta = requiredMeta(f.subtasks, scout.taskId);
    expect(meta?.huntPlan).toBeInstanceOf(HuntAcceptedTaskPlan);
    expect(meta?.huntPlan).toMatchObject({ deliverable: "answer", checkIds: [] });
    expect(meta?.writeDomain.kind).toBe("read-only");
    expect(decompose).toHaveBeenCalledOnce();
  }
});

it("retains a live Hunt parent's full selection and explicit subset through queue and the original retry transaction", async () => {
  const f = schedulingFixture("hunt");
  await f.prepare();
  const decompose = vi.spyOn(f.bus, "decompose"),
    inherited = requiredHandle(await f.subtasks.spawnSubtask(input(f.root.id))),
    subset = requiredHandle(
      await f.subtasks.spawnSubtask(input(f.root.id, { checkIds: ["check-b"] })),
    );
  expect(inherited.decision).toBe("dispatch");
  expect(subset.decision).toBe("queue");
  const inheritedMeta = requiredMeta(f.subtasks, inherited.taskId),
    queuedMeta = requiredMeta(f.subtasks, subset.taskId),
    inheritedPlan = inheritedMeta.huntPlan,
    queuedPlan = queuedMeta.huntPlan;
  expect(inheritedPlan.checkIds).toEqual(["check-a", "check-b"]);
  expect(subtaskPlanEvidence(inheritedPlan).selection).toBe("inherited");
  expect(queuedPlan.checkIds).toEqual(["check-b"]);
  expect(queuedPlan.permissionCeiling).toBe("confirm");
  expect(Object.getOwnPropertyDescriptor(queuedMeta, "huntPlan")?.writable).toBe(false);
  expect(
    (await f.subtasks.spawnSubtask(input(f.root.id, { checkIds: ["check-extra"] }))).decision,
  ).toBe("reject");
  expect(decompose).toHaveBeenCalledTimes(2);
  expect(f.tasks.captureHuntPlan(f.root.id)).toBe(f.plan);
  expect(f.plan.checkIds).toEqual(["check-a", "check-b"]);
  await f.failReturned(inherited.taskId);
  f.subtasks.drainPending();
  await f.subtasks.drain();
  expect(f.dispatches.find((entry) => entry.taskId === subset.taskId)?.meta).toBe(queuedMeta);
  expect(f.subtasks.meta.get(subset.taskId)?.huntPlan).toBe(queuedPlan);
  await f.failReturned(subset.taskId);
  const retryTransaction = vi.spyOn(f.bus, "retryChild"),
    decisionId = randomUUID(),
    retried = await f.subtasks.retrySubtask(
      {
        taskId: subset.taskId,
        decisionId,
        reason: "known RAM failure",
        methodChange: "bounded second approach",
      },
      { parentTaskId: f.root.id, parentSignal: undefined, workspaceRoot: workspace },
    );
  expect(retried.kind).toBe("accepted");
  expect(retryTransaction).toHaveBeenCalledOnce();
  const retryMeta = f.subtasks.meta.get(retried.taskId);
  expect(retryMeta?.huntPlan).toBe(queuedPlan);
  expect(retryMeta?.permissionCeiling).toBe("confirm");
  expect(f.bus.delegationHistory(retried.taskId).task.retryAttempt?.previousTaskId).toBe(
    subset.taskId,
  );
  expect(f.bus.taskGet(f.root.id).task.dependencies).toContain(retried.taskId);
  expect(f.bus.taskGet(f.root.id).task.dependencies).not.toContain(subset.taskId);
  const [legacy] = f.bus.decompose(f.root.id, f.agent.id, f.execution.generation, [
    { title: "legacy child without host plan" },
  ]);
  expect(legacy).toBeDefined();
  const legacyId = (legacy as NonNullable<typeof legacy>).id,
    legacyLease = f.bus.claim(legacyId, "legacy-RAM-agent");
  f.bus.fail(legacyId, "legacy-RAM-agent", legacyLease.generation, "legacy known failure");
  const before = retryTransaction.mock.calls.length,
    refused = await f.subtasks.retrySubtask(
      {
        taskId: legacyId,
        decisionId: randomUUID(),
        reason: "old failure",
        methodChange: "must not mint authorization",
      },
      { parentTaskId: f.root.id, parentSignal: undefined, workspaceRoot: workspace },
    );
  expect(refused).toMatchObject({ kind: "rejected", created: false });
  expect(refused.reason).toContain("缺宿主保留");
  expect(retryTransaction).toHaveBeenCalledTimes(before);
  expect(f.plan.checkIds).toEqual(["check-a", "check-b"]);
});

it("passes the selected brand through real Runtime/Factory/Worker registration into the original TaskOwner before model execution", async () => {
  const context = new AsyncLocalStorage<string>(),
    gates = new Map<string, ReturnType<typeof Promise.withResolvers<ResolvedConfig>>>(),
    owners = new Map<string, ScoutTaskOwner>(),
    interests = new Map<object, string | undefined>(),
    created: { taskId: string; worker: WorkerAnt; plan: HuntAcceptedTaskPlan | undefined }[] = [];
  const run = ScoutExecution.prototype.run;
  vi.spyOn(ScoutExecution.prototype, "run").mockImplementation(function (
    this: ScoutExecution,
    ...args
  ) {
    return context.run(args[0], () => Reflect.apply(run, this, args) as ReturnType<typeof run>);
  });
  const start = ScoutTaskOwner.prototype.start;
  vi.spyOn(ScoutTaskOwner.prototype, "start").mockImplementation(function (
    this: ScoutTaskOwner,
    ...args
  ) {
    owners.set(args[0], this);
    return Reflect.apply(start, this, args) as ReturnType<typeof start>;
  });
  const create = ScoutWorkerFactory.prototype.create;
  vi.spyOn(ScoutWorkerFactory.prototype, "create").mockImplementation(function (
    this: ScoutWorkerFactory,
    ...args
  ) {
    const worker = Reflect.apply(create, this, args) as WorkerAnt;
    created.push({ taskId: args[0], worker, plan: args[7] });
    return worker;
  });
  const model = {
    beginForeground: () => {
      const ticket = {};
      interests.set(ticket, undefined);
      return {
        attach: (taskId: string) => interests.set(ticket, taskId),
        release: () => interests.delete(ticket),
      };
    },
    readHuntCheckConfig: vi.fn(() => {
      const taskId = context.getStore();
      if (taskId === undefined) return Promise.resolve(configuration());
      const gate = Promise.withResolvers<ResolvedConfig>();
      gates.set(taskId, gate);
      return gate.promise;
    }),
    bind: async () => ({
      alias: "RAM",
      provider: "RAM",
      wire: "openai-chat-completions",
      model: "RAM-never-sent",
      contextWindow: 32768,
      maxOutputTokens: 128,
    }),
    resolveWebSearch: async () => ({ mode: "none" }),
  } as unknown as ModelClient;
  const bus = new PheromoneBus(new FakeClock()),
    registry = new AntRegistry(),
    root = bus.submit({ title: "real Runtime parent", permissionCeiling: "confirm" }),
    plan = HuntAcceptedTaskPlan.accept(
      { title: root.title, real: true, cwd: workspace, checkIds: ["check-a", "check-b"] },
      "confirm",
    ),
    runtime = new ScoutRuntime({
      bus,
      registry,
      modelClient: model,
      schedulerConfig: {
        enabled: true,
        thresholdPersist: false,
        maxParallelAnts: 3,
        maxTurnsPerSubtask: 6,
      },
    });
  let cleaned = false;
  active.push({
    async cleanup(): Promise<void> {
      if (cleaned) return;
      cleaned = true;
      const originalDone = [...owners].flatMap(([id, owner]) => {
        const original = owner.capture(id);
        return original === undefined ? [] : [original.done];
      });
      // Keep the real subtask service open while cancellation observes each child.
      // The acquired cancellation receipt is separate from physical return/drain.
      const cancellation = runtime.cancelHunt(root.id, "RAM fixture cancellation");
      // Release every original RAM config read before awaiting the original drain.
      const causes: unknown[] = [...owners].map(
        ([id, owner]) => owner.capture(id)?.controller.signal.reason,
      );
      causes.push(
        ...[...gates].map(([id, gate]) => {
          const cause = new Error(`RAM config read cancelled: ${id}`);
          gate.reject(cause);
          return cause;
        }),
      );
      const returned = await Promise.allSettled([cancellation, ...originalDone]);
      await flush();
      expect(interests.size).toBe(0);
      // LifecycleHookOwner requires stop before its original drain; every Task's
      // actual physical done is already confirmed without a premature global drain.
      runtime.stop();
      const drained = [...returned, ...(await Promise.allSettled([runtime.drain()]))];
      for (const result of drained) {
        if (result.status === "rejected") {
          const contains = (value: unknown): boolean =>
            causes.includes(value) ||
            (value instanceof AggregateError && value.errors.every(contains)) ||
            (value instanceof Error && value.cause !== undefined && contains(value.cause));
          if (!contains(result.reason)) throw result.reason;
        }
      }
      expect(runtime.hasActiveWork()).toBe(false);
      expect([...owners.values()].every((owner) => !owner.hasActiveWork)).toBe(true);
    },
  });
  runtime.runWorkerHunt(root.id, workspace, true, plan);
  await flush();
  expect([...interests.values()]).toContain(root.id);
  expect(gates.has(root.id)).toBe(true);
  expect(owners.get(root.id)?.captureHuntPlan(root.id)).toBe(plan);
  const child = requiredHandle(
    await runtime.spawnSubtask(input(root.id, { checkIds: ["check-b"] })),
  );
  expect(child.decision).toBe("dispatch");
  await flush();
  const original = created.find((entry) => entry.taskId === child.taskId);
  expect(original?.worker).toBeInstanceOf(WorkerAnt);
  expect(original?.plan).toBeInstanceOf(HuntAcceptedTaskPlan);
  expect(original?.plan).toMatchObject({
    deliverable: "workspace",
    checkIds: ["check-b"],
    permissionCeiling: "confirm",
  });
  expect(owners.get(child.taskId)?.captureHuntPlan(child.taskId)).toBe(original?.plan);
  expect(subtaskPlanEvidence(original?.plan as HuntAcceptedTaskPlan).parentTaskId).toBe(root.id);
  expect(gates.has(child.taskId)).toBe(true);
  expect([...interests.values()]).toContain(child.taskId);
  expect(owners.get(root.id)?.captureHuntPlan(root.id)).toBe(plan);
  expect(plan.checkIds).toEqual(["check-a", "check-b"]);
  // Deliberately forged caller object: a TS cast cannot mint the runtime brand.
  expect(() =>
    HuntAcceptedTaskPlan.assert({ ...original?.plan } as unknown as HuntAcceptedTaskPlan),
  ).toThrow();
  expect(() => owners.get(child.taskId)?.bindHuntPlan(child.taskId, plan)).toThrow("不能替换");
  expect(ram.denied).toEqual([]);
});
