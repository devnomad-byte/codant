import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Ant from "@codant/core/ant";
import { BusError, FakeClock, PheromoneBus, TaskStore } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { ScoutRuntime } from "../src/scout.js";
import { ScoutReview } from "../src/scout-review.js";
import { ScoutSubtasks } from "../src/scout-subtasks.js";

const mocks = vi.hoisted(() => ({
  workers: [] as { signal: AbortSignal; done: () => void }[],
  prepare: vi.fn(),
}));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  prepareWorktree: mocks.prepare,
  cleanupWorktree: vi.fn(),
  mergeBack: async () => ({ ok: true, conflicts: [], diffBytes: 0 }),
  WorkerAnt: class {
    id = `scout-worker-${mocks.workers.length}`;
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
const runtimes: ScoutRuntime[] = [],
  releases: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  mocks.workers = [];
  mocks.prepare.mockReset().mockResolvedValue(undefined);
  vi.spyOn(ScoutReview.prototype, "review").mockResolvedValue(undefined);
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-cancel-integration-")));
});
afterEach(async () => {
  try {
    releases.splice(0).forEach((release) => release());
    mocks.workers.forEach((worker) => worker.done());
    for (const runtime of runtimes.splice(0)) {
      runtime.stop();
      await runtime.drain();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});
function gate<T>(value: T) {
  const done = Promise.withResolvers<T>();
  releases.push(() => done.resolve(value));
  return done;
}
function fixture(run = true, store?: TaskStore) {
  const bus = new PheromoneBus(new FakeClock(), store ? { store } : {}),
    root = bus.submit({ title: "root" });
  const workspaceRoot = mkdtempSync(join(tmpdir(), "codant-cancel-workspace-"));
  const runtime = new ScoutRuntime({
    bus,
    dataDir: workspaceRoot,
    modelClient: {} as ModelClient,
    schedulerConfig: {
      enabled: true,
      thresholdPersist: false,
      maxParallelAnts: 10,
      maxTurnsPerSubtask: 20,
    },
  });
  runtimes.push(runtime);
  if (run) runtime.runHunt(root.id, workspaceRoot);
  const child = (parentTaskId = root.id, files = ["child.ts"]) =>
    runtime.spawnSubtask({
      task: "child",
      caste: "worker",
      kind: "code",
      files,
      turns: 10,
      parentTaskId,
      parentSignal: undefined,
      workspaceRoot,
    });
  return { bus, root, runtime, workspaceRoot, child };
}
function leaseOf(bus: PheromoneBus, taskId: string) {
  const lease = bus.executionSnapshot(taskId).lease;
  if (!lease) throw new Error("Missing fixture lease");
  return lease;
}
async function sessionTurn(f: ReturnType<typeof fixture>) {
  const session = await f.runtime.sessions.start(f.workspaceRoot);
  const worker = f.runtime.sessions.get(session.id)?.scout;
  if (!worker) throw new Error("Missing actual Session worker");
  vi.spyOn(f.runtime.sessions, "autoManageBeforeTurn").mockResolvedValue(undefined);
  const held = gate({ reply: "answer" });
  const run = vi.spyOn(worker, "runMessage").mockReturnValue(held.promise);
  const sending = f.runtime.sessions.send(session.id, "question").catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  const taskId = session.taskId,
    signal = run.mock.calls[0]?.[0].signal;
  if (!taskId || !signal) throw new Error("Missing actual Session turn");
  return { session, worker, taskId, signal, held, sending };
}

it("keeps an externally completed Session physically owned until its ignored-abort IO returns", async () => {
  const f = fixture();
  const lease = leaseOf(f.bus, f.root.id);
  const [card] = f.bus.decompose(f.root.id, lease.agentId, lease.generation, [
    { title: "Session child" },
  ]);
  if (!card) throw new Error("Missing fixture child");
  vi.spyOn(f.bus, "submit").mockReturnValueOnce(card);
  const turn = await sessionTurn(f);
  const sessionLease = leaseOf(f.bus, turn.taskId);
  f.bus.complete(turn.taskId, turn.worker.id, sessionLease.generation, "external winner");
  expect(await f.runtime.cancelHunt(f.root.id, "cancel")).toEqual({ ok: true, converged: false });
  expect(turn.signal.aborted).toBe(true);
  mocks.workers[0]?.done();
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  expect(f.bus.executionSnapshot(f.root.id).lease).toEqual(lease);
  turn.held.resolve({ reply: "late" });
  await turn.sending;
  await draining;
  expect(f.bus.executionSnapshot(turn.taskId).status).toBe("completed");
  expect(f.bus.executionSnapshot(f.root.id).status).toBe("cancelled");
});

it("connects interactive Session cancellation to the actual delegated Scout child finisher", async () => {
  const f = fixture(false),
    turn = await sessionTurn(f),
    child = await f.child(turn.taskId);
  await vi.advanceTimersByTimeAsync(0);
  expect(await f.runtime.sessions.interrupt(turn.session.id)).toEqual({
    ok: true,
    status: "interrupted",
  });
  expect(turn.signal.aborted).toBe(true);
  expect(mocks.workers[0]?.signal.aborted).toBe(true);
  turn.held.resolve({ reply: "late" });
  await turn.sending;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.bus.executionSnapshot(turn.taskId).lease).toBeDefined();
  expect(f.bus.executionSnapshot(child.taskId).status).toBe("claimed");
  mocks.workers[0]?.done();
  await f.runtime.drain();
  expect(f.bus.executionSnapshot(turn.taskId).status).toBe("cancelled");
  expect(f.bus.executionSnapshot(child.taskId).status).toBe("cancelled");
});

it("accepts parent cancellation inside a real Session child's complete observer", async () => {
  const f = fixture(),
    lease = leaseOf(f.bus, f.root.id);
  const [card] = f.bus.decompose(f.root.id, lease.agentId, lease.generation, [
    { title: "Session child" },
  ]);
  if (!card) throw new Error("Missing fixture child");
  vi.spyOn(f.bus, "submit").mockReturnValueOnce(card);
  const turn = await sessionTurn(f),
    request = vi.spyOn(f.bus, "requestCancel");
  let accepted: ReturnType<ScoutRuntime["cancelHunt"]> | undefined,
    captured = false;
  f.bus.subscribe(undefined, (event) => {
    if (
      event.kind === "task/statusChanged" &&
      event.status === "completed" &&
      event.taskId === turn.taskId
    ) {
      captured = f.runtime.sessions.captureTask(turn.taskId) !== undefined;
      accepted = f.runtime.cancelHunt(f.root.id, "completed observer");
    }
  });
  turn.held.resolve({ reply: "answer" });
  expect(await turn.sending).toBe("answer");
  expect(captured).toBe(true);
  expect(await accepted).toEqual({ ok: true, converged: false });
  expect(turn.signal.aborted).toBe(true);
  expect(request.mock.calls.every(([id]) => id === f.root.id)).toBe(true);
  mocks.workers[0]?.done();
  await f.runtime.drain();
  expect(f.bus.executionSnapshot(turn.taskId).status).toBe("completed");
  expect(f.bus.executionSnapshot(f.root.id).status).toBe("cancelled");
});

it("binds the true Scout claim receipt after a reentrant cancellation observer", async () => {
  const f = fixture(false);
  let accepted: ReturnType<ScoutRuntime["cancelHunt"]> | undefined;
  f.bus.subscribe(undefined, (event) => {
    if (event.kind === "lease/claimed" && event.taskId === f.root.id)
      accepted = f.runtime.cancelHunt(f.root.id, "claim observer");
  });
  f.runtime.runHunt(f.root.id, f.workspaceRoot);
  expect(await accepted).toEqual({ ok: true, converged: false });
  await f.runtime.drain();
  expect(mocks.workers).toHaveLength(0);
  expect(f.bus.executionSnapshot(f.root.id).status).toBe("cancelled");
});

it("cancels only the exact deep subtree while true child work is still owned", async () => {
  const f = fixture(),
    child = await f.child();
  await vi.advanceTimersByTimeAsync(0);
  const grandchild = await f.child(child.taskId, ["grandchild.ts"]);
  const sibling = await f.child(f.root.id, ["sibling.ts"]);
  await vi.advanceTimersByTimeAsync(0);
  await f.runtime.cancelHunt(child.taskId, "deep cancel");
  expect(mocks.workers.map((worker) => worker.signal.aborted)).toEqual([false, true, true, false]);
  expect(f.bus.executionSnapshot(f.root.id).execution?.cancel).toBeUndefined();
  mocks.workers[1]?.done();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.bus.executionSnapshot(child.taskId).status).toBe("claimed");
  mocks.workers[2]?.done();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.bus.executionSnapshot(child.taskId).status).toBe("cancelled");
  expect(f.bus.executionSnapshot(grandchild.taskId).status).toBe("cancelled");
  expect(f.bus.executionSnapshot(sibling.taskId).status).toBe("claimed");
});

it("does not review a timed-out completion gate or terminalize an ignored-abort child", async () => {
  const f = fixture(),
    child = await f.child();
  await vi.advanceTimersByTimeAsync(0);
  const taskGet = f.bus.taskGet.bind(f.bus);
  vi.spyOn(f.bus, "taskGet").mockImplementation((id) => {
    const view = taskGet(id);
    return id === f.root.id ? { ...view, task: { ...view.task, status: "completed" } } : view;
  });
  mocks.workers[0]?.done();
  await vi.advanceTimersByTimeAsync(120_500);
  expect(f.bus.executionSnapshot(child.taskId).status).toBe("claimed");
  expect(mocks.workers[1]?.signal.aborted).toBe(true);
  expect(ScoutReview.prototype.review).not.toHaveBeenCalled();
  let drained = false;
  const draining = f.runtime.drain().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(drained).toBe(false);
  mocks.workers[1]?.done();
  await draining;
  expect(f.bus.executionSnapshot(child.taskId).status).toBe("cancelled");
});

it("does not pre-abort a child when the timeout cancellation request is ordinarily refused", async () => {
  const f = fixture(),
    child = await f.child();
  await vi.advanceTimersByTimeAsync(0);
  const taskGet = f.bus.taskGet.bind(f.bus);
  vi.spyOn(f.bus, "taskGet").mockImplementation((id) => {
    const view = taskGet(id);
    return id === f.root.id ? { ...view, task: { ...view.task, status: "completed" } } : view;
  });
  vi.spyOn(f.bus, "requestCancel").mockImplementation(() => {
    throw new BusError("invalidTaskState", "ordinary refusal");
  });
  mocks.workers[0]?.done();
  await vi.advanceTimersByTimeAsync(120_500);
  expect(mocks.workers[1]?.signal.aborted).toBe(false);
  expect(f.bus.executionSnapshot(child.taskId).status).toBe("claimed");
  expect(ScoutReview.prototype.review).not.toHaveBeenCalled();
});

it("does not let a completed intermediate child hide an active deeper leaf from the completion gate", async () => {
  const receivers: ScoutSubtasks[] = [],
    ensure = ScoutSubtasks.prototype.ensureThresholds;
  vi.spyOn(ScoutSubtasks.prototype, "ensureThresholds").mockImplementation(function (
    this: ScoutSubtasks,
  ) {
    receivers.push(this);
    return ensure.call(this);
  });
  const store = new TaskStore(
    join(mkdtempSync(join(tmpdir(), "codant-deep-gate-")), "tasks.sqlite"),
  );
  const f = fixture(true, store);
  try {
    const child = await f.child();
    await vi.advanceTimersByTimeAsync(0);
    const middle = await f.child(child.taskId, ["middle.ts"]);
    await vi.advanceTimersByTimeAsync(0);
    const leaf = await f.child(middle.taskId, ["deep.ts"]);
    await vi.advanceTimersByTimeAsync(0);
    const sibling = await f.child(f.root.id, ["other.ts"]);
    await vi.advanceTimersByTimeAsync(0);
    store.append({
      command: "external completed middle",
      recordedAt: 1_000_000,
      events: [],
      facts: [
        { kind: "task.patch", id: middle.taskId, set: { status: "completed" }, clear: ["lease"] },
      ],
    });
    const taskGet = f.bus.taskGet.bind(f.bus);
    vi.spyOn(f.bus, "taskGet").mockImplementation((id) => {
      const view = taskGet(id),
        status = id === f.root.id || id === child.taskId ? "completed" : view.task.status;
      return { ...view, task: { ...view.task, status } };
    });
    const gating = receivers.at(-1)?.completionGate(child.taskId);
    await vi.advanceTimersByTimeAsync(120_500);
    expect(await gating).toBe(false);
    expect(ScoutReview.prototype.review).not.toHaveBeenCalled();
    expect(mocks.workers[3]?.signal.aborted).toBe(true);
    expect(mocks.workers[2]?.signal.aborted).toBe(false);
    expect(mocks.workers[0]?.signal.aborted).toBe(false);
    expect(mocks.workers[4]?.signal.aborted).toBe(false);
    expect(f.bus.executionSnapshot(sibling.taskId).execution?.cancel).toBeUndefined();
    expect(f.bus.executionSnapshot(leaf.taskId).status).toBe("claimed");
    f.runtime.stop();
    mocks.workers.forEach((worker) => worker.done());
    await f.runtime.drain();
    expect(f.bus.executionSnapshot(leaf.taskId).status).toBe("cancelled");
    expect(f.bus.executionSnapshot(middle.taskId).status).toBe("completed");
  } finally {
    mocks.workers.forEach((worker) => worker.done());
    f.runtime.stop();
    await f.runtime.drain();
    store.close();
  } // Keep the dedicated fixture.
});

it("retains a pending sibling's late worktree and actual owner during alarm cancellation", async () => {
  const receivers: ScoutSubtasks[] = [];
  const ensure = ScoutSubtasks.prototype.ensureThresholds;
  vi.spyOn(ScoutSubtasks.prototype, "ensureThresholds").mockImplementation(function (
    this: ScoutSubtasks,
  ) {
    receivers.push(this);
    return ensure.call(this);
  });
  const f = fixture(),
    first = await f.child();
  await vi.advanceTimersByTimeAsync(0);
  const worktree = {
    taskId: "retained",
    dir: "retained-safe-fixture",
    baseSha: "fixture",
    rootWorkspace: f.workspaceRoot,
  };
  const prepared = gate(worktree);
  mocks.prepare.mockReturnValueOnce(prepared.promise);
  const sibling = await f.child(f.root.id, ["pending.ts"]);
  const lease = leaseOf(f.bus, f.root.id);
  f.bus.deposit(f.root.id, lease.agentId, lease.generation, "alarm", 10);
  f.bus.deposit(f.root.id, lease.agentId, lease.generation, "alarm", 3);
  mocks.workers[1]?.done();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.bus.executionSnapshot(first.taskId).status).toBe("failed");
  const receiver = receivers.at(-1),
    meta = receiver?.meta.get(first.taskId);
  if (!receiver || !meta) throw new Error("Missing actual subtask receiver");
  receiver.handleSubtaskFailure(first.taskId, meta);
  expect(receiver?.meta.has(sibling.taskId)).toBe(true);
  expect(f.bus.executionSnapshot(sibling.taskId).execution?.cancel).toBeDefined();
  expect(f.bus.executionSnapshot(sibling.taskId).status).toBe("pending");
  prepared.resolve(worktree);
  await vi.advanceTimersByTimeAsync(0);
  expect(receiver?.meta.get(sibling.taskId)?.worktree).toEqual(worktree);
  expect(f.bus.executionSnapshot(sibling.taskId).status).toBe("cancelled");
});
