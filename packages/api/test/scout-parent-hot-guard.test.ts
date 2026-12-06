import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionLease } from "@codant/core/ant";
import type * as Ant from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";

import { HuntAcceptedTaskPlan } from "../src/hunt-accepted-task-plan.js";
import { ScoutArtifact } from "../src/scout-artifact.js";
import { captureScoutParentSource } from "../src/scout-source-parent.js";
import { ScoutTaskOwner } from "../src/scout-task-owner.js";

const ram = vi.hoisted(() => ({
  root: vi.fn(),
  borrow: vi.fn(),
  git: false,
  failure: undefined as Error | undefined,
}));
// Only physical producers are RAM ports. Artifact/TaskOwner/ParentSource/plan/lease stay real.
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  HuntArtifact: class {
    readonly artifactId = "RAM-artifact";
    readonly dir = resolve("RAM", "retained");
    readonly provenance = { descriptorAcquired: false };
    constructor(
      _directory: string,
      readonly identity: Ant.HuntArtifact["identity"],
    ) {}
    async reserve(guard: () => void) {
      guard();
    }
    async append(_kind: string, guard: () => void) {
      guard();
    }
    async close() {}
    assertSettled() {}
  },
  HuntGit: class {
    async probe() {
      return { mode: "fs", reason: "non-git" };
    }
    async finish() {}
    assertSettled() {}
  },
  HuntPreparationAction: vi.fn(),
  HuntSnapshot: class {
    private root: Ant.HuntExecutionRoot | undefined;
    constructor(private readonly deps: ConstructorParameters<typeof Ant.HuntSnapshot>[0]) {}
    async capture() {}
    describeWorkingBaseline() {
      return { sourceRoot: this.deps.sourceRoot };
    }
    assertWorkingBaseline() {}
    async prepareExecution() {
      if (!("artifact" in this.deps)) throw new Error("fixture requires owned Hunt source");
      const artifact = this.deps.artifact;
      this.root = {
        identity: artifact.identity,
        artifactId: artifact.artifactId,
        semanticRoot: artifact.identity.semanticRoot,
        sourceExecutionRoot: this.deps.sourceRoot,
        executionRoot: resolve("RAM", "execution"),
        worktreeRoot: resolve("RAM", "execution"),
        baselineSHA256: "0".repeat(64),
        mode: ram.git ? "git" : "fs",
        // Only the physical Git issuer is substituted; no repository or executable is opened.
        git: ram.git ? {} : null,
        exclusions: [],
        necessaryReadRoots: [],
        necessaryWriteRoots: [],
        assertCurrent: () => {
          ram.root();
          if (ram.failure !== undefined) throw ram.failure;
        },
        checkBaseline: async () => {},
      } as Ant.HuntExecutionRoot;
      return this.root;
    }
    assertExecution(root: Ant.HuntExecutionRoot) {
      if (root !== this.root) throw new Error("not this RAM Snapshot's issued root");
      root.assertCurrent();
    }
    async borrowGitObjects(
      root: Ant.HuntExecutionRoot,
      child: Ant.ExecutionLease,
      assertCurrent: () => void,
    ): Promise<Ant.HuntGitObjectRead> {
      this.assertExecution(root);
      assertCurrent();
      return ram.borrow(root, child, assertCurrent) as Ant.HuntGitObjectRead;
    }
    async finish() {}
    assertSettled() {}
  },
}));
afterEach(() => {
  vi.restoreAllMocks();
  ram.borrow.mockReset();
  ram.git = false;
  ram.failure = undefined;
});

async function fixture(git = false) {
  ram.root.mockClear();
  ram.git = git;
  ram.failure = undefined;
  const bus = new PheromoneBus(new FakeClock()),
    task = bus.submit({ title: "RAM parent" });
  const lease = bus.claim(task.id, "fixture-parent");
  const gate = Promise.withResolvers<undefined>(),
    failures: unknown[] = [];
  const tasks = new ScoutTaskOwner(
    (error) => failures.push(error),
    () => {},
  );
  const done = tasks.start(task.id, () => gate.promise);
  const record = tasks.capture(task.id);
  if (record === undefined) throw new Error("missing original TaskRecord");
  const execution = new ExecutionLease({
    bus,
    taskId: task.id,
    agentId: "fixture-parent",
    generation: lease.generation,
    signal: record.controller.signal,
  });
  tasks.bindLease(task.id, { agentId: "fixture-parent", generation: lease.generation });
  tasks.holdExecution(task.id, execution);
  const artifact = new ScoutArtifact({
    bus,
    taskId: task.id,
    agentId: "fixture-parent",
    generation: lease.generation,
    execution,
    semanticRoot: resolve("RAM", "workspace"),
    sourceExecutionRoot: resolve("RAM", "workspace"),
    dataDir: resolve("RAM", "data"),
    progress() {},
    candidateValidation() {
      throw new Error("no candidate authorized");
    },
  });
  tasks.holdArtifact(task.id, execution, artifact);
  const plan = HuntAcceptedTaskPlan.accept({
    title: "RAM parent",
    real: true,
    deliverable: "answer",
  });
  tasks.bindHuntPlan(task.id, plan);
  tasks.bindResources(task.id, () => artifact.assertSettled());
  await artifact.prepare();
  const root = artifact.describeExecution();
  ram.root.mockClear();
  const sessions = {
    captureTask() {
      throw new Error("Hunt must not fall back to Session");
    },
  } as unknown as Ant.SessionManager;
  return {
    task,
    bus,
    tasks,
    record,
    execution,
    artifact,
    root,
    plan,
    capture: () => captureScoutParentSource(task.id, { bus, tasks, sessions }),
    async close() {
      ram.failure = undefined;
      await artifact.finish();
      artifact.assertSettled();
      gate.resolve(undefined);
      await done;
      await tasks.drain();
      expect(tasks.hasActiveWork).toBe(false);
      expect(failures).toEqual([]);
      execution.close();
    },
  };
}

describe("original Hunt parent hot guard", () => {
  it("preserves complete initial capture and performs one fresh root and lease check per hot call", async () => {
    const f = await fixture();
    try {
      const source = f.capture();
      expect(ram.root).toHaveBeenCalledTimes(5);
      expect(source.huntExecutionRoot).toBe(f.root);
      expect(f.artifact.ownsExecution(f.root)).toBe(true);
      expect(f.artifact.ownsExecution({ ...f.root })).toBe(false);
      const lease = vi.spyOn(f.execution, "assertFor"),
        plan = vi.spyOn(HuntAcceptedTaskPlan, "assert");
      ram.root.mockClear();
      for (let index = 1; index <= 3; index++) {
        source.assertCurrent();
        expect(ram.root).toHaveBeenCalledTimes(index);
        expect(lease).toHaveBeenCalledTimes(index);
        expect(plan).toHaveBeenCalledTimes(index);
      }
      await f.artifact.finish();
      source.assertCurrent();
      expect(ram.root).toHaveBeenCalledTimes(4);
      expect(lease).toHaveBeenCalledTimes(4);
      expect(lease).toHaveBeenLastCalledWith(
        f.bus,
        f.task.id,
        "fixture-parent",
        f.root.identity.generation,
      );
    } finally {
      await f.close();
    }
  });

  it("rejects record, returned, lease, artifact, identity, plan and root binding drift", async () => {
    const f = await fixture();
    try {
      const source = f.capture();
      const mutations: [object, string, unknown][] = [
        [f.record, "returned", true],
        [f.record, "execution", {}],
        [f.record, "artifact", {}],
        [f.record, "identity", { ...f.record.identity }],
        [f.record, "huntPlan", { ...f.plan }],
        [f.root, "identity", { ...f.root.identity }],
      ];
      for (const [target, key, value] of mutations) {
        const original = Object.getOwnPropertyDescriptor(target, key);
        if (original === undefined) throw new Error("fixture mutation lacks an original binding");
        Object.defineProperty(target, key, { ...original, value });
        try {
          expect(() => source.assertCurrent()).toThrow("原围猎父owner、执行租约或隔离现场已变化");
        } finally {
          Object.defineProperty(target, key, original);
        }
        source.assertCurrent();
      }
      // A new TaskRecord with the same id cannot replace the captured record's capability.
      await f.close();
      const replacement = Promise.withResolvers<undefined>();
      const done = f.tasks.start(f.task.id, () => replacement.promise);
      try {
        expect(() => source.assertCurrent()).toThrow("原围猎父owner、执行租约或隔离现场已变化");
      } finally {
        replacement.resolve(undefined);
        await done;
      }
    } finally {
      await f.close();
    }
  });

  it("still observes physical root rejection and actual bus cancellation on the next call", async () => {
    const f = await fixture();
    try {
      const source = f.capture(),
        denied = new Error("RAM original physical root revoked");
      ram.failure = denied;
      ram.root.mockClear();
      expect(() => source.assertCurrent()).toThrow(denied);
      expect(ram.root).toHaveBeenCalledOnce();
      ram.failure = undefined;
      source.assertCurrent();
      expect(ram.root).toHaveBeenCalledTimes(2);
      f.bus.requestCancel(f.task.id, "fixture cancellation");
      const lease = vi.spyOn(f.execution, "assertFor");
      expect(() => source.assertCurrent()).toThrow();
      expect(lease).toHaveBeenCalledOnce();
      expect(ram.root).toHaveBeenCalledTimes(2);
      expect(f.execution.signal.aborted).toBe(true);
    } finally {
      await f.close();
    }
  });
});

it("borrowed parent provenance hot guard retains live authority without replaying creation history", async () => {
  const f = await fixture(true),
    childGate = Promise.withResolvers<undefined>();
  let childDone: Promise<void> | undefined, childExecution: ExecutionLease | undefined;
  try {
    const [childTask] = f.bus.decompose(f.task.id, "fixture-parent", f.execution.generation, [
      {
        title: "RAM borrowed-object child",
        originalDelegation: {
          version: 1,
          intentId: randomUUID(),
          parentTaskId: f.task.id,
          parentAgentId: "fixture-parent",
          parentGeneration: f.execution.generation,
          task: "RAM borrowed-object child",
          caste: "scout",
          kind: "other",
          turns: 1,
          workspaceRoot: f.root.semanticRoot,
          files: [],
          writeDomain: {
            root: {
              path: f.root.semanticRoot,
              physical: f.root.semanticRoot,
              key: f.root.semanticRoot,
            },
            kind: "read-only",
            targets: [],
          },
          permissionCeiling: "confirm",
        },
      },
    ]);
    if (childTask === undefined) throw new Error("missing original child task");
    const claim = f.bus.claim(childTask.id, "fixture-child");
    childDone = f.tasks.start(childTask.id, () => childGate.promise);
    const record = f.tasks.capture(childTask.id);
    if (record === undefined) throw new Error("missing original child TaskRecord");
    const child = new ExecutionLease({
      bus: f.bus,
      taskId: childTask.id,
      agentId: "fixture-child",
      generation: claim.generation,
      signal: record.controller.signal,
    });
    childExecution = child;
    f.tasks.bindLease(childTask.id, { agentId: "fixture-child", generation: claim.generation });
    f.tasks.holdExecution(childTask.id, child);
    f.tasks.bindResources(childTask.id, () => {}); // RAM borrower owns no physical resources.
    const source = f.capture(),
      borrow = source.borrowGitObjects,
      original = f.bus.delegationHistory(childTask.id);
    if (borrow === undefined || original.identity === undefined)
      throw new Error("fixture lacks the original Git borrow/claim history");
    expect(original.sourceComplete).toBe(true);
    const history = vi.spyOn(f.bus, "delegationHistory"),
      token = Object.freeze({ kind: "hunt-parent-git-objects" as const });
    ram.borrow.mockReturnValue(token);
    // Only these rejected initial projections are substituted; successful issuance reads the real bus.
    for (const rejected of [
      { ...original, sourceComplete: false },
      { ...original, task: { ...original.task, id: "foreign-task" } },
      { ...original, task: { ...original.task, parentTaskId: "foreign-parent" } },
      { ...original, task: { ...original.task, rootTaskId: "foreign-root" } },
      { ...original, identity: { ...original.identity, agentId: "foreign-agent" } },
      { ...original, identity: { ...original.identity, generation: claim.generation + 1 } },
    ]) {
      history.mockReturnValueOnce(rejected);
      await expect(Promise.resolve().then(() => borrow(child))).rejects.toThrow(
        "父Git对象借读缺同原子任务/父根delegation及执行租约",
      );
    }
    expect(ram.borrow).not.toHaveBeenCalled();
    history.mockClear();
    expect(await borrow(child)).toBe(token);
    expect(history).toHaveBeenCalledExactlyOnceWith(childTask.id);
    expect(ram.borrow).toHaveBeenCalledOnce();
    const guard = ram.borrow.mock.calls[0]?.[2] as (() => void) | undefined;
    if (guard === undefined) throw new Error("physical borrower did not receive its live guard");
    const parentLease = vi.spyOn(f.execution, "assertFor"),
      childLease = vi.spyOn(child, "assertFor");
    ram.root.mockClear();
    for (let call = 1; call <= 3; call++) {
      guard();
      expect(ram.root).toHaveBeenCalledTimes(call);
      expect(parentLease).toHaveBeenCalledTimes(call);
      expect(childLease).toHaveBeenCalledTimes(call);
      expect(childLease).toHaveBeenLastCalledWith(
        f.bus,
        childTask.id,
        "fixture-child",
        claim.generation,
      );
      expect(history).toHaveBeenCalledOnce();
    }
    for (const [key, value] of [
      ["returned", true],
      ["identity", { ...record.identity }],
      ["execution", {}],
    ] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (descriptor === undefined) throw new Error("missing original child binding");
      Object.defineProperty(record, key, { ...descriptor, value });
      try {
        expect(guard).toThrow("父Git对象借读缺同原子任务/父根delegation及执行租约");
      } finally {
        Object.defineProperty(record, key, descriptor);
      }
      guard();
    }
    const captureOriginal = f.tasks.capture.bind(f.tasks),
      capture = vi.spyOn(f.tasks, "capture");
    capture.mockImplementation((id) => (id === childTask.id ? { ...record } : captureOriginal(id)));
    try {
      expect(guard).toThrow("父Git对象借读缺同原子任务/父根delegation及执行租约");
    } finally {
      capture.mockRestore();
    }
    const revoked = new Error("RAM parent physical root revoked");
    ram.failure = revoked;
    expect(guard).toThrow(revoked);
    ram.failure = undefined;
    guard();
    f.bus.requestCancel(childTask.id, "RAM child cancelled after borrow issuance");
    expect(guard).toThrow();
    expect(child.signal.aborted).toBe(true);
    expect(history).toHaveBeenCalledOnce();
    expect(ram.borrow).toHaveBeenCalledOnce();
  } finally {
    ram.failure = undefined;
    childGate.resolve(undefined);
    if (childDone !== undefined) await childDone;
    childExecution?.close();
    await f.close();
  }
});
