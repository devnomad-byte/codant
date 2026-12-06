import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Ant from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { ScoutRuntime } from "../src/scout.js";
import { ScoutSubtasks } from "../src/scout-subtasks.js";

const mocks = vi.hoisted(() => ({
  workers: [] as { taskId: string; done: () => void }[],
  prepare: vi.fn(),
  merge: vi.fn(),
  cleanup: vi.fn(),
  diff: vi.fn(),
  review: vi.fn(),
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  prepareWorktree: mocks.prepare,
  mergeBack: mocks.merge,
  cleanupWorktree: mocks.cleanup,
  buildChangeDiff: mocks.diff,
  reviewDiff: mocks.review,
  SessionManager: class {
    activeTurns = 0;
    stop(): void {}
    async drain(): Promise<void> {}
  },
  WorkerAnt: class {
    id = `worker-${mocks.workers.length}`;
    runTask(taskId: string): Promise<void> {
      return new Promise((done) => mocks.workers.push({ taskId, done }));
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
  mocks.prepare.mockImplementation(async (taskId: string) => ({
    taskId,
    dir: `retained/${taskId}`,
    baseSha: "base",
    rootWorkspace: "unused",
  }));
  mocks.merge.mockResolvedValue({ ok: true, conflicts: [], diffBytes: 10 });
  mocks.diff.mockResolvedValue(undefined);
  mocks.review.mockResolvedValue({ verdict: "pass", findings: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function fixture() {
  const bus = new PheromoneBus(new FakeClock()),
    root = bus.submit({ title: "parent" });
  bus.claim(root.id, "parent");
  const runtime = new ScoutRuntime({
    bus,
    modelClient: {} as ModelClient,
    dataDir: "unused",
    schedulerConfig: {
      enabled: true,
      thresholdPersist: false,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 20,
    },
  });
  const spawn = (file = "a.ts") =>
    runtime.spawnSubtask({
      task: "child",
      caste: "worker",
      kind: "code",
      files: [file],
      turns: 10,
      parentTaskId: root.id,
      parentSignal: undefined,
      workspaceRoot: "unused",
    });
  return { bus, root, runtime, spawn };
}
function complete(bus: PheromoneBus, taskId: string): void {
  const lease = bus.taskGet(taskId).lease;
  if (!lease) throw new Error("Missing fixture lease");
  bus.complete(taskId, lease.agentId, lease.generation);
}

it("keeps preparing children owned after stop and retains a late worktree", async () => {
  const stop = vi.spyOn(ScoutSubtasks.prototype, "stop");
  const preparation = Promise.withResolvers<Ant.HuntWorktree>();
  mocks.prepare.mockReturnValue(preparation.promise);
  const f = fixture(),
    child = await f.spawn();
  f.runtime.stop();
  const subtasks = stop.mock.contexts[0] as ScoutSubtasks | undefined;
  expect(subtasks?.reservedFiles.has(child.taskId)).toBe(true);
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  preparation.resolve({
    taskId: child.taskId,
    dir: "retained",
    baseSha: "base",
    rootWorkspace: "unused",
  });
  await draining;
  expect(subtasks?.meta.get(child.taskId)?.worktree?.dir).toBe("retained");
  expect(subtasks?.reservedFiles.has(child.taskId)).toBe(false);
  expect(mocks.workers).toEqual([]);
  expect(mocks.cleanup).not.toHaveBeenCalled();
});

it("owns the completed child through review and the real merge response", async () => {
  const review = Promise.withResolvers<unknown>(),
    merge = Promise.withResolvers<unknown>();
  mocks.diff.mockResolvedValue("+ child");
  mocks.review.mockReturnValue(review.promise);
  mocks.merge.mockReturnValue(merge.promise);
  const f = fixture(),
    child = await f.spawn();
  await vi.advanceTimersByTimeAsync(0);
  complete(f.bus, child.taskId);
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  mocks.workers[0]?.done();
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  review.resolve({ verdict: "pass", findings: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.merge).toHaveBeenCalledOnce();
  expect(drained).toBe(false);
  merge.resolve({ ok: true, conflicts: [], diffBytes: 10 });
  await draining;
  expect(mocks.cleanup).not.toHaveBeenCalled();
});

it("rechecks a durable ancestor cancellation after worktree preparation", async () => {
  const preparation = Promise.withResolvers<Ant.HuntWorktree>();
  mocks.prepare.mockReturnValue(preparation.promise);
  const f = fixture(),
    child = await f.spawn();
  f.bus.requestCancel(f.root.id, "stop preparing");
  preparation.resolve({
    taskId: child.taskId,
    dir: "retained",
    baseSha: "base",
    rootWorkspace: "unused",
  });
  await f.runtime.drain();
  expect(mocks.workers).toEqual([]);
  expect(mocks.cleanup).not.toHaveBeenCalled();
});

it("does not dispatch a queued merge after its durable ancestor was cancelled", async () => {
  const firstMerge = Promise.withResolvers<unknown>();
  mocks.merge.mockReturnValueOnce(firstMerge.promise);
  const f = fixture(),
    one = await f.spawn(),
    two = await f.spawn("b.ts");
  await vi.advanceTimersByTimeAsync(0);
  complete(f.bus, one.taskId);
  complete(f.bus, two.taskId);
  mocks.workers[0]?.done();
  mocks.workers[1]?.done();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.merge).toHaveBeenCalledOnce();
  f.bus.requestCancel(f.root.id, "queued merge cancellation");
  firstMerge.resolve({ ok: true, conflicts: [], diffBytes: 10 });
  await f.runtime.drain();
  expect(mocks.merge).toHaveBeenCalledOnce();
  expect(mocks.cleanup).not.toHaveBeenCalled();
});

it("waits for already started threshold persistence after child execution", async () => {
  const persistence = Promise.withResolvers<undefined>();
  vi.spyOn(ScoutSubtasks.prototype, "persistThresholds").mockReturnValue(persistence.promise);
  const f = fixture(),
    child = await f.spawn();
  await vi.advanceTimersByTimeAsync(0);
  complete(f.bus, child.taskId);
  mocks.workers[0]?.done();
  await vi.advanceTimersByTimeAsync(0);
  f.runtime.stop();
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  persistence.resolve(undefined);
  await draining;
});

it.each(["runHunt", "runWorkerHunt"] as const)(
  "%s owns and aborts an ignored-abort root review",
  async (method) => {
    const review = Promise.withResolvers<unknown>();
    mocks.diff.mockResolvedValue("+ root");
    mocks.review.mockReturnValue(review.promise);
    const bus = new PheromoneBus(new FakeClock()),
      task = bus.submit({ title: "root" });
    const deposit = vi.spyOn(bus, "depositExternal");
    const runtime = new ScoutRuntime({
      bus,
      modelClient: {} as ModelClient,
      schedulerConfig: {
        enabled: false,
        thresholdPersist: false,
        maxParallelAnts: 3,
        maxTurnsPerSubtask: 20,
      },
    });
    runtime[method](task.id, "unused");
    complete(bus, task.id);
    mocks.workers[0]?.done();
    await vi.advanceTimersByTimeAsync(0);
    const signal = mocks.review.mock.calls[0]?.[3] as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
    runtime.stop();
    expect(signal?.aborted).toBe(true);
    let drained = false;
    const draining = runtime.drain().then(() => {
      drained = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    review.resolve({ verdict: "pass", findings: [] });
    await draining;
    expect(deposit).not.toHaveBeenCalled();
  },
);
