import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntRegistry } from "@codant/core/ant";
import type * as Ant from "@codant/core/ant";
import type * as Memory from "@codant/core/memory";
import type { MemoryStore } from "@codant/core/memory";
import { BusError, BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";

import { ScoutRuntime } from "../src/scout.js";
import { ScoutMemory } from "../src/scout-memory.js";
import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";

// Only a callback value: the pipeline is mocked and never reads this source.
const compactSource = resolve("unused-sessions", "session.arc-1.jsonl");

const mocks = vi.hoisted(() => ({
  workers: [] as {
    signal?: AbortSignal;
    done: () => void;
    fail: (error: Error) => void;
    onFatal?: (error: Error) => void;
  }[],
  stopSession: vi.fn(),
  drainSession: vi.fn(),
  doc: vi.fn(),
  diff: vi.fn(),
  review: vi.fn(),
  cleanup: vi.fn(),
  session: undefined as
    | {
        onCompacted?: (summary: string, root: string, sourcePath?: string) => void;
        onFatal?: (error: Error) => void;
      }
    | undefined,
  pipeline: {
    extractCompacted: vi.fn(),
    consolidate: vi.fn(),
    sweepSessions: vi.fn(),
    runForSession: vi.fn(),
    extractAntibody: vi.fn(),
  },
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  prepareWorktree: mocks.doc,
  cleanupWorktree: mocks.cleanup,
  buildChangeDiff: mocks.diff,
  reviewDiff: mocks.review,
  SessionManager: class {
    constructor(deps: typeof mocks.session) {
      mocks.session = deps;
    }
    stop = mocks.stopSession;
    drain = mocks.drainSession;
    setSkillsConfig(): void {}
  },
  WorkerAnt: class {
    id = `worker-${mocks.workers.length}`;
    constructor(
      private readonly deps: { signal?: AbortSignal; onFatal?: (error: Error) => void },
    ) {}
    runTask(): Promise<void> {
      return new Promise((done, fail) => mocks.workers.push({ ...this.deps, done, fail }));
    }
    takeChanged(): Map<string, { backupPath?: string }> {
      return new Map();
    }
  },
}));
vi.mock("@codant/core/memory", async (original) => ({
  ...(await original<typeof Memory>()),
  MemoryPipeline: function () {
    return mocks.pipeline;
  },
}));
vi.mock("@codant/core/hooks", () => ({ hookEngine: () => ({ emit(): void {} }) }));
vi.mock("../src/task-facts.js", () => ({ appendTaskFact(): void {} }));
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((done) => {
      resolve = done;
    }),
    resolve: (value) => resolve(value),
  };
}
function fixture(extra: Partial<ConstructorParameters<typeof ScoutRuntime>[0]> = {}): {
  runtime: ScoutRuntime;
  bus: PheromoneBus;
  registry: AntRegistry;
  root: string;
} {
  const bus = new PheromoneBus(new FakeClock());
  const registry = new AntRegistry();
  const root = bus.submit({ title: "root" }).id;
  const runtime = new ScoutRuntime({
    bus,
    registry,
    modelClient: {} as ModelClient,
    schedulerConfig: {
      enabled: true,
      thresholdPersist: false,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 20,
    },
    ...extra,
  });
  return { bus, registry, runtime, root };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.workers = [];
  mocks.stopSession.mockReset();
  mocks.drainSession.mockResolvedValue(undefined);
  mocks.diff.mockResolvedValue(undefined);
  mocks.pipeline.extractCompacted.mockResolvedValue([]);
  mocks.pipeline.runForSession.mockResolvedValue(undefined);
  mocks.pipeline.extractAntibody.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("ScoutRuntime owned stop", () => {
  it.each(["runHunt", "runWorkerHunt"] as const)(
    "%s retains real ownership after stop without a registry",
    async (run) => {
      const bus = new PheromoneBus(new FakeClock());
      const root = bus.submit({ title: "registry-less" }).id;
      const runtime = new ScoutRuntime({ bus, modelClient: {} as ModelClient });
      runtime[run](root, "unused");
      runtime.stop();
      expect(runtime.hasActiveWork()).toBe(true);
      let drained = false;
      const draining = runtime.drain().then(() => {
        drained = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(drained).toBe(false);
      expect(mocks.workers[0]?.signal?.aborted).toBe(true);
      mocks.workers[0]?.done();
      await draining;
      expect(drained).toBe(true);
      expect(runtime.hasActiveWork()).toBe(false);
      expect(mocks.drainSession).toHaveBeenCalled();
    },
  );

  it("registers task completion before synchronous registry observers and keeps setup failures synchronous", async () => {
    const { runtime, registry, root } = fixture();
    let draining: Promise<void> | undefined,
      drained = false;
    registry.setOnChange(({ kind }) => {
      if (kind !== "registered") return;
      draining = runtime.drain().then(() => {
        drained = true;
      });
    });
    runtime.runHunt(root, "unused");
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    expect(() => runtime.runWorkerHunt(root, "unused")).toThrow("already active");
    expect(mocks.workers).toHaveLength(1);
    runtime.stop();
    mocks.workers[0]?.done();
    await draining;
    expect(drained).toBe(true);
  });

  it("keeps a root owned until its required review and existing antibody chain settle", async () => {
    const review = deferred<unknown>(),
      antibody = deferred<undefined>();
    mocks.diff.mockResolvedValue("mock diff");
    mocks.review.mockReturnValue(review.promise);
    mocks.pipeline.extractAntibody.mockReturnValue(antibody.promise);
    const { runtime, bus, root } = fixture({ memory: { root: "unused" } as MemoryStore });
    runtime.runHunt(root, "unused");
    bus.fail(root, "worker-0", 1, "failure requiring memory");
    mocks.workers[0]?.done();
    let drained = false;
    const draining = runtime.drain().then(() => {
      drained = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    review.resolve({ verdict: "pass", findings: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pipeline.extractAntibody).toHaveBeenCalledOnce();
    expect(drained).toBe(false);
    runtime.stop();
    antibody.resolve(undefined);
    await draining;
    expect(drained).toBe(true);
  });

  it("locks dispatch before synchronous abort listeners can submit new owned work", async () => {
    const { runtime, bus, root } = fixture();
    runtime.runHunt(root, "unused");
    const later = bus.submit({ title: "reentrant dispatch" });
    const rejected = vi.fn();
    mocks.workers[0]?.signal?.addEventListener("abort", () => {
      try {
        runtime.runHunt(later.id, "unused");
      } catch (error) {
        rejected(error);
      }
    });
    runtime.stop();
    expect(rejected).toHaveBeenCalledOnce();
    expect(mocks.workers).toHaveLength(1);
    mocks.workers[0]?.done();
    await runtime.drain();
  });

  it("waits for the real root even when Session draining rejects", async () => {
    const { runtime, root } = fixture();
    runtime.runHunt(root, "unused");
    const failure = new Error("session drain failed");
    mocks.drainSession.mockRejectedValueOnce(failure);
    runtime.stop();
    let drained = false;
    const draining = runtime.drain().catch((error: unknown) => {
      drained = true;
      return error;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    mocks.workers[0]?.done();
    expect(await draining).toMatchObject({ errors: [failure] });
  });
  it.each(["revoked", "empty"])(
    "does not replace a %s decomposition with an independent root",
    async (kind) => {
      const { runtime, bus, root } = fixture({ dataDir: "unused" });
      bus.claim(root, "parent");
      const error = new BusError("invalidTaskState", "parent execution revoked");
      vi.spyOn(bus, "decompose").mockImplementation(() => {
        if (kind === "revoked") throw error;
        return [];
      });
      const before = bus.state(),
        submit = vi.spyOn(bus, "submit");
      await expect(
        runtime.spawnSubtask({
          task: "child",
          caste: "worker",
          kind: "code",
          files: [],
          turns: 1,
          parentTaskId: root,
          parentSignal: undefined,
          workspaceRoot: "unused",
        }),
      ).rejects.toThrow(kind === "revoked" ? error : "decompose 空返回");
      expect(bus.state()).toEqual(before);
      expect(submit).not.toHaveBeenCalled();
      expect(mocks.doc).not.toHaveBeenCalled();
      expect(mocks.workers).toEqual([]);
    },
  );

  it("routes its actual SessionManager fatal callback to the runtime owner", () => {
    const onFatal = vi.fn();
    const { runtime } = fixture({ onFatal });
    const failure = new BusStorageError(new Error("session storage failed"));
    mocks.session?.onFatal?.(failure);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(mocks.stopSession).toHaveBeenCalledOnce();
    expect(() => runtime.runHunt("later", "unused")).toThrow("stopped");
  });
  it.each(["runHunt", "runWorkerHunt"] as const)(
    "%s stops and reports a failed worker without finalizing success",
    async (run) => {
      const onFatal = vi.fn();
      const { runtime, bus, registry, root } = fixture({ onFatal });
      runtime[run](root, "unused");
      const error = new BusStorageError(new Error("worker journal failed"));
      const seq = bus.lastSeq();
      expect(mocks.workers[0]?.onFatal).toBeTypeOf("function");
      mocks.workers[0]?.fail(error);
      await vi.advanceTimersByTimeAsync(0);
      expect(onFatal).toHaveBeenCalledExactlyOnceWith(error);
      expect(mocks.workers[0]?.signal?.aborted).toBe(true);
      expect(registry.list()).toEqual([]);
      expect(bus.lastSeq()).toBe(seq);
      expect(mocks.diff).not.toHaveBeenCalled();
      expect(() => runtime[run](root, "unused")).toThrow("stopped");
    },
  );

  it("does not fall back to a new root when decompose reports a storage fault", async () => {
    const onFatal = vi.fn();
    const { runtime, bus, root } = fixture({ onFatal });
    bus.claim(root, "parent");
    const error = new BusStorageError(new Error("decompose failed"));
    vi.spyOn(bus, "decompose").mockImplementation(() => {
      throw error;
    });
    const submit = vi.spyOn(bus, "submit");
    await expect(
      runtime.spawnSubtask({
        task: "child",
        caste: "worker",
        kind: "code",
        files: [],
        turns: 1,
        parentTaskId: root,
        parentSignal: undefined,
        workspaceRoot: "unused",
      }),
    ).rejects.toBe(error);
    expect(submit).not.toHaveBeenCalled();
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(error);
    expect(mocks.workers).toEqual([]);
  });

  it("preserves a claim fault and notifies its owner even if stop and notification fail", () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const error = new BusStorageError(new Error("claim failed"));
    const onFatal = vi.fn(() => {
      throw new Error("notify failed");
    });
    const { runtime, bus, root, registry } = fixture({ onFatal });
    mocks.stopSession.mockImplementation(() => {
      throw new Error("session stop failed");
    });
    vi.spyOn(bus, "claim").mockImplementation(() => {
      throw error;
    });
    expect(() => runtime.runHunt(root, "unused")).toThrow(error);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(error);
    expect(registry.list()).toEqual([]);
    expect(mocks.workers).toEqual([]);
  });

  it("consumes a late root completion read failure instead of an unhandled rejection", async () => {
    const onFatal = vi.fn();
    const { runtime, bus, root } = fixture({ onFatal });
    runtime.runHunt(root, "unused");
    const error = new BusStorageError(new Error("completion read failed"));
    vi.spyOn(bus, "taskGet").mockImplementation(() => {
      throw error;
    });
    mocks.workers[0]?.done();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(error);
    expect(mocks.diff).not.toHaveBeenCalled();
  });

  it("reports a detached child dispatch failure and stops before worker execution", async () => {
    const onFatal = vi.fn();
    const { runtime, bus, root } = fixture({ onFatal });
    bus.claim(root, "parent");
    const error = new BusStorageError(new Error("child claim failed"));
    vi.spyOn(bus, "claim").mockImplementation(() => {
      throw error;
    });
    await runtime.spawnSubtask({
      task: "child",
      caste: "worker",
      kind: "code",
      files: [],
      turns: 1,
      parentTaskId: root,
      parentSignal: undefined,
      workspaceRoot: "unused",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(error);
    expect(mocks.workers).toEqual([]);
    expect(() => runtime.runHunt(root, "unused")).toThrow("stopped");
  });

  it("reports a review persistence failure without treating the review as success", async () => {
    const onFatal = vi.fn();
    const { runtime, bus, registry, root } = fixture({ onFatal });
    runtime.runHunt(root, "unused");
    bus.setAcceptance(root, "worker-0", 1, "done");
    bus.release(root, "worker-0", 1);
    mocks.diff.mockResolvedValue("mock diff");
    mocks.review.mockResolvedValue({ verdict: "pass", findings: [] });
    const error = new BusStorageError(new Error("review journal failed"));
    vi.spyOn(bus, "depositExternal").mockImplementation(() => {
      throw error;
    });
    mocks.workers[0]?.done();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(error);
    expect(registry.list()).toEqual([]);
    expect(mocks.cleanup).not.toHaveBeenCalled();
  });

  it("keeps an antibody task read storage error visible to its runtime caller", async () => {
    const bus = new PheromoneBus(new FakeClock());
    const memory = new ScoutMemory({
      bus,
      modelClient: {} as ModelClient,
      memory: { root: "unused" } as MemoryStore,
    });
    const error = new BusStorageError(new Error("antibody task read failed"));
    vi.spyOn(bus, "taskGet").mockImplementation(() => {
      throw error;
    });
    await expect(memory.extractAntibodyOnFailure("task", "unused")).rejects.toBe(error);
  });

  it("aborts roots, clears approval timers and rejects new work through the actual owner", async () => {
    const { runtime, bus, registry, root } = fixture();
    runtime.runHunt(root, "unused");
    runtime.approvals.connect("owner", () => undefined);
    const approval = runtime.approvals.run("owner", () =>
      runtime.requestApproval({
        approvalId: "pending",
        tool: "test",
        path: "unused",
      }),
    );
    const owner = new DefaultSwarmOwner();
    owner.scoutRuntime = runtime;
    const seq = bus.lastSeq();
    let closed = false;
    const closing = owner.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(false);
    expect(mocks.workers[0]?.signal?.aborted).toBe(true);
    expect(await approval).toBe("abort");
    expect(mocks.stopSession).toHaveBeenCalledOnce();
    expect(registry.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => runtime.runHunt(root, "unused")).toThrow("stopped");
    expect(runtime.approvals.resolveApproval("pending", "approved", "owner")).toBe(false);
    mocks.workers[0]?.done();
    await closing;
    await vi.advanceTimersByTimeAsync(0);
    expect(bus.lastSeq()).toBe(seq);
    expect(mocks.diff).not.toHaveBeenCalled();
  });

  it("rejects exit admission after stop and does not consolidate pending extraction", async () => {
    const extract = deferred<unknown[]>();
    mocks.pipeline.extractCompacted.mockReturnValue(extract.promise);
    const { runtime } = fixture({
      memory: { root: "unused-memory", writeEnabled: true } as MemoryStore,
    });
    try {
      mocks.session?.onCompacted?.("summary", "unused", compactSource);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.pipeline.extractCompacted).toHaveBeenCalledOnce();
      runtime.stop();
      extract.resolve([{}]);
      await vi.advanceTimersByTimeAsync(0);
      await expect(runtime.scheduleConsolidation("later", "unused")).rejects.toThrow("stopped");
      await runtime.sweepMemories("unused");
      expect(mocks.pipeline.consolidate).not.toHaveBeenCalled();
      expect(mocks.pipeline.runForSession).not.toHaveBeenCalled();
      expect(mocks.pipeline.sweepSessions).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      extract.resolve([]);
      runtime.stop();
      await runtime.drain();
    }
  });

  it("keeps a late worktree without constructing a worker or cleaning the artifact", async () => {
    const worktree = deferred<{ dir: string }>();
    mocks.doc.mockReturnValue(worktree.promise);
    const { runtime, bus, root } = fixture({ dataDir: "unused" });
    bus.claim(root, "parent");
    await runtime.spawnSubtask({
      task: "child",
      caste: "worker",
      kind: "code",
      files: [],
      turns: 1,
      parentTaskId: root,
      parentSignal: undefined,
      workspaceRoot: "unused",
    });
    runtime.stop();
    const seq = bus.lastSeq();
    worktree.resolve({ dir: "retained" });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.workers).toEqual([]);
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(bus.lastSeq()).toBe(seq);
  });

  it("ignores a late review and removes its owned soldier", async () => {
    const review = deferred<unknown>();
    mocks.diff.mockResolvedValue("mock diff");
    mocks.review.mockReturnValue(review.promise);
    const { runtime, bus, registry, root } = fixture();
    runtime.runHunt(root, "unused");
    bus.setAcceptance(root, "worker-0", 1, "done");
    bus.release(root, "worker-0", 1);
    mocks.workers[0]?.done();
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.list().some((item) => item.caste === "soldier")).toBe(true);
    runtime.stop();
    const seq = bus.lastSeq();
    review.resolve({ verdict: "pass", findings: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.list()).toEqual([]);
    expect(bus.lastSeq()).toBe(seq);
  });

  it("continues every owned cleanup after a session stop failure", async () => {
    const { runtime, registry, root } = fixture();
    runtime.runHunt(root, "unused");
    const notified = vi.fn();
    runtime.approvals.connect("owner", notified);
    const approval = runtime.approvals.run("owner", () =>
      runtime.requestApproval({
        approvalId: "pending",
        tool: "test",
        path: "unused",
      }),
    );
    expect(notified).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    mocks.stopSession.mockImplementation(() => {
      throw new Error("session failed");
    });
    expect(() => runtime.stop()).toThrow(AggregateError);
    expect(await approval).toBe("abort");
    expect(registry.list()).toEqual([]);
    expect(mocks.workers[0]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => runtime.stop()).not.toThrow();
  });

  it.each(["runHunt", "runWorkerHunt"] as const)(
    "%s does not retain or dispatch a handle returned by a registration callback that stopped runtime",
    (run) => {
      const { runtime, registry, root, bus } = fixture();
      const seq = bus.lastSeq();
      registry.setOnChange(({ kind }) => {
        if (kind === "registered") runtime.stop();
      });
      expect(() => runtime[run](root, "unused")).toThrow("stopped");
      expect(registry.list()).toEqual([]);
      expect(mocks.workers).toEqual([]);
      expect(bus.taskGet(root).task.status).toBe("pending");
      expect(bus.lastSeq()).toBe(seq);
    },
  );
});
