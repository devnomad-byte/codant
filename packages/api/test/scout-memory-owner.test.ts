import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import type * as Memory from "@codant/core/memory";
import type { JobQueue, MemoryStore } from "@codant/core/memory";
import type { ModelClient } from "@codant/core/model";
import type * as Ant from "@codant/core/ant";
import type * as Hooks from "@codant/core/hooks";
import { ScoutMemory } from "../src/scout-memory.js";
import { ScoutRuntime } from "../src/scout.js";
import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";

// Only a callback value: the pipeline is mocked and never reads this source.
const compactSource = resolve("unused-sessions", "session.arc-1.jsonl");

const state = vi.hoisted(() => ({
  pipeline: {
    extractCompacted: vi.fn(),
    consolidate: vi.fn(),
    sweepSessions: vi.fn(),
    runForSession: vi.fn(),
    extractAntibody: vi.fn(),
    sessionGeneration: vi.fn(),
    drain: vi.fn(),
  },
  tick: vi.fn(),
  enqueueExit: vi.fn(),
  drainSession: vi.fn(),
  drainMemory: vi.fn(),
  retryReady: undefined as ((sessionsDir: string) => void) | undefined,
  batchReady: undefined as
    ((sessionsDir: string, run: () => Promise<void>) => Promise<void>) | undefined,
  batchScheduleFailure: undefined as ((error: unknown) => void) | undefined,
  retryScheduleFailure: undefined as ((error: unknown) => void) | undefined,
  onCompacted: undefined as
    ((summary: string, root: string, sourcePath?: string) => void) | undefined,
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  SessionManager: class {
    activeTurns = 0;
    constructor(deps: {
      onCompacted?: (summary: string, root: string, sourcePath?: string) => void;
    }) {
      state.onCompacted = deps.onCompacted;
    }
    stop(): void {}
    drain = state.drainSession;
  },
}));
vi.mock("@codant/core/hooks", async (original) => ({
  ...(await original<typeof Hooks>()),
  hookEngine: () => ({ enabled: false, emit(): void {} }),
}));
vi.mock("@codant/core/memory", async (original) => ({
  ...(await original<typeof Memory>()),
  MemoryPipeline: function () {
    return state.pipeline;
  },
  MemoryScheduler: class {
    constructor(deps: {
      onRetryReady?: (sessionsDir: string) => void;
      onBatchReady?: (sessionsDir: string, run: () => Promise<void>) => Promise<void>;
      onBatchScheduleFailure?: (error: unknown) => void;
      onRetryScheduleFailure?: (error: unknown) => void;
    }) {
      state.retryReady = deps.onRetryReady;
      state.batchReady = deps.onBatchReady;
      state.batchScheduleFailure = deps.onBatchScheduleFailure;
      state.retryScheduleFailure = deps.onRetryScheduleFailure;
    }
    tick = state.tick;
    enqueueExit = state.enqueueExit;
    drain = state.drainMemory;
  },
}));
let pendingPeer: ScoutMemory | undefined;
beforeEach(() => {
  if (pendingPeer?.hasActiveWork) throw new Error("Original memory peer remains active");
  vi.useFakeTimers();
  vi.resetAllMocks();
  state.retryReady = undefined;
  state.batchReady = undefined;
  state.batchScheduleFailure = undefined;
  state.retryScheduleFailure = undefined;
  for (const method of Object.values(state.pipeline)) method.mockResolvedValue(undefined);
  state.pipeline.extractCompacted.mockResolvedValue([]);
  state.tick.mockResolvedValue(undefined);
  state.drainSession.mockResolvedValue(undefined);
  state.drainMemory.mockResolvedValue(undefined);
});

describe("exec memory queue acceptance", () => {
  const watermark = `sha256-v1:${"a".repeat(64)}`;
  const sessionId = "fixture-session",
    workspace = resolve("fixture-workspace");

  function execFixture(status: string | undefined, processed: boolean, enabled = true) {
    const store = {
      root: resolve("fixture-memory"),
      writeEnabled: enabled,
      hasProcessed: vi.fn(() => processed),
      drain: vi.fn(async () => {}),
    };
    const queue = { enqueue: vi.fn(), status: vi.fn(() => status) };
    const memory = new ScoutMemory({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: {} as ModelClient,
      memory: store as unknown as MemoryStore,
      jobQueue: queue as unknown as JobQueue,
    });
    const key = JSON.stringify({ version: 1, name: `${sessionId}.jsonl`, watermark });
    return { memory, store, queue, key };
  }

  it.each([
    ["pending", false, true],
    ["running", false, true],
    ["done", true, true],
    ["done", false, false],
    ["failed", false, false],
    [undefined, false, false],
  ])(
    "checks an existing %s job and its processed watermark",
    async (status, processed, accepted) => {
      const f = execFixture(status, processed);
      state.pipeline.sessionGeneration.mockResolvedValueOnce(watermark);
      const operation = f.memory.scheduleExecConsolidation(sessionId, workspace);
      if (accepted) await expect(operation).resolves.toBeUndefined();
      else await expect(operation).rejects.toThrow("受理或结算未确认");
      expect(state.pipeline.sessionGeneration).toHaveBeenCalledExactlyOnceWith(
        join(resolve("fixture-memory", ".."), "sessions", `${sessionId}.jsonl`),
        workspace,
      );
      expect(f.queue.enqueue).toHaveBeenCalledExactlyOnceWith("memory-phase1", f.key);
      expect(f.queue.status).toHaveBeenCalledExactlyOnceWith("memory-phase1", f.key);
      if (status === "done")
        expect(f.store.hasProcessed).toHaveBeenCalledExactlyOnceWith(
          `${sessionId}.jsonl`,
          watermark,
        );
      await vi.advanceTimersByTimeAsync(0);
      await f.memory.drain();
    },
  );

  it("does not queue when writing is off or the old source has no owner", async () => {
    const disabled = execFixture("pending", false, false);
    await disabled.memory.scheduleExecConsolidation(sessionId, workspace);
    expect(state.pipeline.sessionGeneration).not.toHaveBeenCalled();
    expect(disabled.queue.enqueue).not.toHaveBeenCalled();
    await disabled.memory.drain();
    const unowned = execFixture("pending", false);
    state.pipeline.sessionGeneration.mockResolvedValueOnce(undefined);
    await unowned.memory.scheduleExecConsolidation(sessionId, workspace);
    expect(unowned.queue.enqueue).not.toHaveBeenCalled();
    await unowned.memory.drain();
  });

  it("keeps the original source error and does not enqueue after a failed read", async () => {
    const f = execFixture("pending", false),
      cause = new Error("fixture source close failed");
    state.pipeline.sessionGeneration.mockRejectedValueOnce(cause);
    await expect(f.memory.scheduleExecConsolidation(sessionId, workspace)).rejects.toBe(cause);
    expect(f.queue.enqueue).not.toHaveBeenCalled();
    await f.memory.drain();
  });
});
afterEach(() => {
  if (pendingPeer?.hasActiveWork) throw new Error("Original memory peer graph retained");
  vi.clearAllTimers();
  vi.useRealTimers();
});
function deferred() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function fixture(withJobs = false) {
  const bus = new PheromoneBus(new FakeClock()),
    taskId = bus.submit({ title: "failure" }).id;
  const lease = bus.claim(taskId, "worker");
  bus.fail(taskId, "worker", lease.generation, "known failure");
  const onFatal = vi.fn();
  const memory = new ScoutMemory({
    bus,
    modelClient: {} as ModelClient,
    memory: { root: "unused-memory", writeEnabled: true } as MemoryStore,
    ...(withJobs ? { jobQueue: {} as JobQueue } : {}),
    onFatal,
  });
  return { memory, onFatal, taskId };
}

describe("ScoutMemory keeps actual background ownership through shutdown", () => {
  it("routes continuation batches through the existing write and close gate", async () => {
    let enabled = true;
    const notices: { reason: string; message: string; cause?: unknown }[] = [];
    const store = {
      root: resolve("RAM-MEMORY"),
      get writeEnabled() {
        return enabled;
      },
      setEnabled: async (write?: boolean) => {
        if (write !== undefined) enabled = write;
      },
    } as unknown as MemoryStore;
    const memory = new ScoutMemory({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: {} as ModelClient,
      memory: store,
      jobQueue: {} as JobQueue,
      onDegraded: (notice) => notices.push(notice),
    });
    const sessions = join(resolve(store.root, ".."), "sessions");
    await memory.sweepMemories(sessions, false);
    const batch = state.batchReady;
    if (batch === undefined) throw new Error("Original batch callback was not registered");
    const run = vi.fn(async () => {});
    const failure = new Error("fixture batch schedule failure");
    state.batchScheduleFailure?.(failure);
    expect(notices).toMatchObject([{ reason: "sweep_failed", cause: failure }]);
    expect(notices[0]?.message).toContain("续批");
    await memory.setEnabled(false);
    await batch(sessions, run);
    expect(run).not.toHaveBeenCalled();
    await memory.setEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    await batch(sessions, run);
    expect(run).toHaveBeenCalledTimes(1);
    await memory.drain();
    await batch(sessions, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("routes retry wakeups through the write gate and resumes after enabling memory", async () => {
    let enabled = false;
    const store = {
      root: resolve("RAM-MEMORY"),
      get writeEnabled() {
        return enabled;
      },
      setEnabled: async (write?: boolean) => {
        if (write !== undefined) enabled = write;
      },
    } as unknown as MemoryStore;
    const notices: unknown[] = [];
    const memory = new ScoutMemory({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: {} as ModelClient,
      memory: store,
      jobQueue: {} as JobQueue,
      onDegraded: (notice) => notices.push(notice),
    });
    const sessions = join(resolve(store.root, ".."), "sessions");
    await memory.setEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.tick).toHaveBeenCalledExactlyOnceWith(sessions, false);
    await memory.setEnabled(false);
    state.retryReady?.(sessions);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.tick).toHaveBeenCalledTimes(1);
    await memory.setEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.tick).toHaveBeenCalledTimes(2);
    const failure = new Error("fixture retry scheduling failure");
    state.retryScheduleFailure?.(failure);
    expect(notices).toMatchObject([{ reason: "sweep_failed", cause: failure }]);
    await memory.drain();
    state.retryReady?.(sessions);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.tick).toHaveBeenCalledTimes(2);
  });

  it.each(["compact", "sweep", "exit", "antibody", "jobs"])(
    "waits for an in-flight %s operation rather than its scheduling callback",
    async (kind) => {
      const f = fixture(kind === "jobs" || kind === "exit"),
        gate = deferred();
      let outgoing: Promise<unknown> | undefined;
      if (kind === "compact") {
        state.pipeline.extractCompacted.mockReturnValueOnce(gate.promise);
        f.memory.onCompacted("summary", "root", compactSource);
      } else if (kind === "exit") {
        state.tick.mockReturnValueOnce(gate.promise);
        await f.memory.scheduleConsolidation("session", "root");
        expect(state.enqueueExit).toHaveBeenCalledWith("session.jsonl", "root");
        expect(state.tick).toHaveBeenCalledWith(
          join(resolve("unused-memory", ".."), "sessions"),
          false,
        );
      } else if (kind === "antibody") {
        state.pipeline.extractAntibody.mockReturnValueOnce(gate.promise);
        outgoing = f.memory.extractAntibodyOnFailure(f.taskId, "root");
      } else {
        (kind === "jobs" ? state.tick : state.pipeline.sweepSessions).mockReturnValueOnce(
          gate.promise,
        );
        outgoing = f.memory.sweepMemories("sessions");
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(f.memory.hasActiveWork).toBe(true);
      const draining = f.memory.drain();
      expect(f.memory.drain()).toBe(draining);
      let done = false;
      void draining.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      expect(f.memory.hasActiveWork).toBe(true);
      gate.resolve();
      await outgoing;
      await draining;
      expect(f.memory.hasActiveWork).toBe(false);
      expect(state.pipeline.consolidate).not.toHaveBeenCalled();
    },
  );

  it("registers the actual owner before synchronous setup reenters drain", async () => {
    const { memory } = fixture(),
      gate = deferred();
    let draining: Promise<void> | undefined,
      finished = false;
    state.pipeline.sweepSessions.mockImplementationOnce(() => {
      draining = memory.drain();
      void draining.then(() => {
        finished = true;
      });
      return gate.promise;
    });
    const outgoing = memory.sweepMemories("sessions").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(false);
    gate.resolve();
    await outgoing;
    await draining;
    expect(finished).toBe(true);
  });

  it("retains ownership of consolidation after extraction has already returned", async () => {
    const { memory } = fixture(),
      gate = deferred();
    state.pipeline.extractCompacted.mockResolvedValueOnce([
      { title: "candidate", type: "project", importance: 7, content: "candidate" },
    ]);
    state.pipeline.consolidate.mockReturnValueOnce(gate.promise);
    memory.onCompacted("summary", "root", compactSource);
    await vi.advanceTimersByTimeAsync(0);
    expect(memory.hasActiveWork).toBe(true);
    let finished = false;
    const draining = memory.drain().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(false);
    gate.resolve();
    await draining;
    expect(finished).toBe(true);
  });

  it("does not finish drain early when one background peer fails", async () => {
    const { memory } = fixture(true),
      gate = deferred(),
      failure = new Error("extract failed");
    pendingPeer = memory;
    state.tick.mockRejectedValueOnce(failure).mockReturnValueOnce(gate.promise);
    const failed = memory.sweepMemories("failed-peer"),
      rejected = failed.then(
        () => undefined,
        (error: unknown) => error,
      );
    const outgoing = memory.sweepMemories("sessions");
    await vi.advanceTimersByTimeAsync(0);
    expect(await rejected).toBe(failure);
    let finished = false;
    const draining = memory.drain();
    void draining.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(false);
    gate.resolve();
    await outgoing;
    await expect(draining).resolves.toBeUndefined();
    expect(finished).toBe(true);
    expect(state.drainMemory).toHaveBeenCalledOnce();
    expect(memory.hasActiveWork).toBe(false);
    pendingPeer = undefined;
  });

  it("preserves a typed background storage cause and freezes admission immediately", async () => {
    const { memory, onFatal } = fixture(),
      failure = new BusStorageError(new Error("commit failed"));
    onFatal.mockImplementation(() => memory.stop());
    state.pipeline.extractCompacted.mockRejectedValueOnce(failure);
    memory.onCompacted("summary", "root", compactSource);
    await vi.advanceTimersByTimeAsync(0);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    await memory.sweepMemories("late");
    expect(state.pipeline.sweepSessions).not.toHaveBeenCalled();
    await expect(memory.drain()).rejects.toMatchObject({ cause: failure, errors: [failure] });
  });

  it.each([undefined, new Error("Session drain failed")])(
    "actually waits for memory before closing default-owned databases: %s",
    async (failure) => {
      const gate = deferred(),
        closed = vi.fn();
      const memory = {
        root: "unused-memory",
        writeEnabled: true,
        close: closed,
      } as unknown as MemoryStore;
      const runtime = new ScoutRuntime({
        bus: new PheromoneBus(new FakeClock()),
        modelClient: {} as ModelClient,
        memory,
      });
      const owner = new DefaultSwarmOwner();
      owner.scoutRuntime = runtime;
      owner.memory = memory;
      state.pipeline.extractCompacted.mockReturnValueOnce(gate.promise);
      state.onCompacted?.("summary", "root", compactSource);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.hasActiveWork()).toBe(true);
      if (failure) state.drainSession.mockRejectedValueOnce(failure);
      let done = false;
      const closing = owner.close().then(
        () => {
          done = true;
        },
        (error: unknown) => {
          done = true;
          return error;
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      expect(closed).not.toHaveBeenCalled();
      gate.resolve();
      await closing;
      expect(done).toBe(true);
      expect(closed).toHaveBeenCalledOnce();
      expect(runtime.hasActiveWork()).toBe(false);
    },
  );

  it("freezes the actual Scout runtime on the first typed background failure", async () => {
    const failure = new BusStorageError(new Error("commit failed")),
      onFatal = vi.fn();
    const runtime = new ScoutRuntime({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: {} as ModelClient,
      memory: { root: "unused-memory", writeEnabled: true } as MemoryStore,
      onFatal,
    });
    const stopping = vi.spyOn(runtime, "stop");
    state.pipeline.extractCompacted.mockRejectedValueOnce(failure);
    state.onCompacted?.("summary", "root", compactSource);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopping).toHaveBeenCalledOnce();
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    await expect(runtime.drain()).rejects.toMatchObject({
      errors: [expect.objectContaining({ cause: failure })],
    });
  });
});
