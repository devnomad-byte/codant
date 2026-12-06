import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Ant from "@codant/core/ant";
import { BusError, BusStorageError, FakeClock, PheromoneBus, TaskStore } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { ScoutRuntime } from "../src/scout.js";

const mocks = vi.hoisted(() => ({
  workers: [] as { signal: AbortSignal; done: () => void }[],
  session: vi.fn(),
  completion: vi.fn(),
  cleanup: vi.fn(),
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  prepareWorktree: async () => undefined,
  cleanupWorktree: mocks.cleanup,
  SessionManager: class {
    activeTurns = 0;
    stop(): void {}
    async drain(): Promise<void> {}
    interruptTask = mocks.session;
    captureTask = mocks.completion;
  },
  WorkerAnt: class {
    id = `worker-${mocks.workers.length}`;
    constructor(private readonly deps: { signal: AbortSignal }) {}
    runTask(): Promise<void> {
      return new Promise((done) => mocks.workers.push({ signal: this.deps.signal, done }));
    }
    takeChanged(): Map<string, { backupPath?: string }> {
      return new Map();
    }
  },
}));
vi.mock("@codant/core/hooks", () => ({ hookEngine: () => ({ enabled: false, emit(): void {} }) }));
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.workers = [];
  mocks.session.mockReset();
  mocks.completion.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function fixture(run = true, store?: TaskStore) {
  const clock = new FakeClock(),
    bus = new PheromoneBus(clock, store === undefined ? {} : { store }),
    root = bus.submit({ title: "root" });
  const fatal = vi.fn();
  const runtime = new ScoutRuntime({
    bus,
    modelClient: {} as ModelClient,
    onFatal: fatal,
    schedulerConfig: {
      enabled: true,
      thresholdPersist: false,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 20,
    },
  });
  if (run) runtime.runHunt(root.id, "unused");
  const child = () =>
    runtime.spawnSubtask({
      task: "child",
      caste: "worker",
      kind: "code",
      files: ["a.ts"],
      turns: 10,
      parentTaskId: root.id,
      parentSignal: undefined,
      workspaceRoot: "unused",
    });
  return { bus, clock, root, runtime, fatal, child };
}
function leaseOf(bus: PheromoneBus, taskId: string) {
  const lease = bus.taskGet(taskId).lease;
  if (lease === undefined) throw new Error("Missing fixture lease");
  return lease;
}

it("persists before abort and accepts without claiming ignored-abort work has stopped", async () => {
  const f = fixture(),
    signal = mocks.workers[0]?.signal;
  let persistedAtAbort = false;
  signal?.addEventListener("abort", () => {
    persistedAtAbort = f.bus.executionControl(f.root.id)?.cancel !== undefined;
  });
  expect(await f.runtime.cancelHunt(f.root.id, "cancel")).toEqual({ ok: true, converged: false });
  expect(persistedAtAbort).toBe(true);
  expect(f.bus.taskGet(f.root.id).task.status).toBe("claimed");
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(11_000);
  expect(drained).toBe(false);
  mocks.workers[0]?.done();
  await draining;
  expect(f.bus.taskGet(f.root.id).task.status).toBe("cancelled");
  expect(mocks.cleanup).not.toHaveBeenCalled();
});

it.each([false, true])(
  "request rejection preserves its cause and aborts only for storage=%s",
  async (storage) => {
    const f = fixture(),
      error = storage
        ? new BusStorageError(new Error("journal"))
        : new BusError("invalidTaskState", "rejected");
    vi.spyOn(f.bus, "requestCancel").mockImplementation(() => {
      throw error;
    });
    await expect(f.runtime.cancelHunt(f.root.id, "cancel")).rejects.toBe(error);
    expect(mocks.workers[0]?.signal.aborted).toBe(storage);
    expect(f.fatal).toHaveBeenCalledTimes(storage ? 1 : 0);
    if (storage) expect(f.fatal).toHaveBeenCalledWith(error);
    expect(f.bus.taskGet(f.root.id).task.status).toBe("claimed");
    mocks.workers[0]?.done();
    f.runtime.stop();
    await f.runtime.drain();
  },
);

it("waits for a completed child's actual done even after its root done", async () => {
  const f = fixture(),
    child = await f.child();
  await vi.advanceTimersByTimeAsync(0);
  const lease = leaseOf(f.bus, child.taskId);
  f.bus.complete(child.taskId, lease.agentId, lease.generation);
  await f.runtime.cancelHunt(f.root.id, "cancel");
  mocks.workers[0]?.done();
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  expect(f.bus.taskGet(f.root.id).task.status).toBe("claimed");
  mocks.workers[1]?.done();
  await draining;
  expect(f.bus.taskGet(f.root.id).task.status).toBe("cancelled");
  expect(f.bus.taskGet(child.taskId).task.status).toBe("completed");
});

it.each(["active", "unknown"] as const)(
  "retains the whole tree when a child action is %s",
  async (outcome) => {
    const f = fixture(),
      child = await f.child();
    await vi.advanceTimersByTimeAsync(0);
    const lease = leaseOf(f.bus, child.taskId);
    const action = {
      actionId: "action",
      agentId: lease.agentId,
      generation: lease.generation,
      fingerprint: "a".repeat(64),
      kind: "file" as const,
      resources: [{ kind: "global" as const }],
    };
    f.bus.beginAction(child.taskId, action, { kind: "policy" });
    if (outcome === "unknown")
      f.bus.settleAction(child.taskId, {
        actionId: action.actionId,
        agentId: lease.agentId,
        generation: lease.generation,
        fingerprint: action.fingerprint,
        outcome: "unknown",
      });
    await f.runtime.cancelHunt(f.root.id, "cancel");
    mocks.workers.forEach((worker) => worker.done());
    await f.runtime.drain();
    expect(f.bus.taskGet(f.root.id).task.status).toBe("claimed");
    expect(f.bus.taskGet(child.taskId).lease).toEqual(lease);
  },
);

it("does not use an old Scout done as proof that a peer generation has stopped", async () => {
  const f = fixture(),
    old = leaseOf(f.bus, f.root.id);
  f.bus.release(f.root.id, old.agentId, old.generation);
  const peer = f.bus.claim(f.root.id, "peer");
  await f.runtime.cancelHunt(f.root.id, "cancel");
  mocks.workers[0]?.done();
  await f.runtime.drain();
  expect(f.bus.taskGet(f.root.id).lease).toEqual(peer);
  expect(f.bus.taskGet(f.root.id).task.status).toBe("claimed");
});

it("retains a lease with no owner and waits for an exact Session receipt", async () => {
  const f = fixture(false),
    lease = f.bus.claim(f.root.id, "session");
  const done = Promise.withResolvers<{ agentId: string; generation: number }>();
  mocks.session.mockReturnValueOnce(done.promise);
  await f.runtime.cancelHunt(f.root.id, "cancel");
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  done.resolve({ agentId: lease.agentId, generation: lease.generation });
  await draining;
  expect(f.bus.taskGet(f.root.id).task.status).toBe("cancelled");
  const unowned = fixture(false),
    peer = unowned.bus.claim(unowned.root.id, "peer");
  await unowned.runtime.cancelHunt(unowned.root.id, "cancel");
  await unowned.runtime.drain();
  expect(unowned.bus.taskGet(unowned.root.id).lease).toEqual(peer);
});

it("waits for a completed Session card without re-cancelling it or dropping its Scout owner", async () => {
  const f = fixture(),
    child = await f.child();
  await vi.advanceTimersByTimeAsync(0);
  const lease = leaseOf(f.bus, child.taskId);
  f.bus.complete(child.taskId, lease.agentId, lease.generation);
  const completion = Promise.withResolvers<{ agentId: string; generation: number }>();
  const controller = new AbortController();
  mocks.completion.mockImplementation((taskId: string) =>
    taskId === child.taskId ? { controller, done: completion.promise } : undefined,
  );
  mocks.session.mockImplementation((taskId: string) => {
    if (taskId === child.taskId) throw new BusError("invalidTaskState", "completed Session");
  });
  expect(await f.runtime.cancelHunt(f.root.id, "cancel")).toEqual({ ok: true, converged: false });
  expect(controller.signal.aborted).toBe(true);
  expect(mocks.workers.every((worker) => worker.signal.aborted)).toBe(true);
  expect(mocks.session).not.toHaveBeenCalledWith(child.taskId, "cancel");
  mocks.workers.forEach((worker) => worker.done());
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  completion.resolve({ agentId: lease.agentId, generation: lease.generation });
  await draining;
  expect(f.bus.taskGet(f.root.id).task.status).toBe("cancelled");
  expect(f.bus.taskGet(child.taskId).task.status).toBe("completed");
});

it("keeps captured Session done when its cancellation bridge races with a terminal winner", async () => {
  const f = fixture(),
    child = await f.child();
  await vi.advanceTimersByTimeAsync(0);
  const lease = leaseOf(f.bus, child.taskId),
    controller = new AbortController();
  const completion = Promise.withResolvers<{ agentId: string; generation: number }>();
  mocks.completion.mockImplementation((id: string) =>
    id === child.taskId ? { controller, done: completion.promise } : undefined,
  );
  mocks.session.mockImplementation((id: string) => {
    if (id !== child.taskId) return undefined;
    f.bus.cancel(id, "terminal winner");
    f.bus.requestCancel(id, "losing request");
  });
  expect(await f.runtime.cancelHunt(f.root.id, "cancel")).toEqual({ ok: true, converged: false });
  expect(controller.signal.aborted).toBe(true);
  mocks.workers.forEach((worker) => worker.done());
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  completion.resolve({ agentId: lease.agentId, generation: lease.generation });
  await draining;
  expect(f.bus.taskGet(child.taskId).task.status).toBe("cancelled");
});

it("keeps a durable peer child lease even when the bus card cache still names the old owner", async () => {
  const store = new TaskStore(
    join(mkdtempSync(join(tmpdir(), "codant-cancel-peer-")), "tasks.sqlite"),
  );
  try {
    const f = fixture(true, store),
      child = await f.child();
    await vi.advanceTimersByTimeAsync(0);
    const old = leaseOf(f.bus, child.taskId);
    const peer = {
      agentId: "peer",
      generation: old.generation + 1,
      expiresAt: old.expiresAt + 5000,
    };
    store.append({
      command: "peer takeover",
      recordedAt: 1_000_000,
      facts: [
        {
          kind: "task.patch",
          id: child.taskId,
          set: { lease: peer, nextGeneration: peer.generation },
        },
      ],
      events: [],
    });
    expect(f.bus.taskGet(child.taskId).lease).toEqual(old);
    const snapshot = f.bus.executionSnapshot(child.taskId),
      watermark = store.watermarks;
    expect(snapshot.lease).toEqual(peer);
    if (snapshot.lease !== undefined) snapshot.lease.agentId = "caller mutation";
    snapshot.status = "failed";
    expect(f.bus.executionSnapshot(child.taskId)).toMatchObject({ status: "claimed", lease: peer });
    expect(store.watermarks).toEqual(watermark);
    f.clock.advance(121);
    await f.runtime.cancelHunt(f.root.id, "cancel");
    mocks.workers.forEach((worker) => worker.done());
    await f.runtime.drain();
    expect(store.getProjection("task", child.taskId)).toMatchObject({
      value: { status: "claimed", lease: peer },
    });
    expect(f.bus.taskGet(f.root.id).task.status).toBe("pending");
  } finally {
    store.close();
  } // Retain the dedicated fixture.
});
