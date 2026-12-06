// DDD21 S2b only: NEW consumers, bounded Maps/timers and finite model replies.
// Importing the shared harness does not register its old green groups.
// Actual Runtime/Subtasks/Queue/Threshold state and DefaultSwarmOwner stay real.
// Derived-state filesystem IO is an exact Map substitute; native actuators are DENY.
// All accepted queues and IO converge in the body. using()/its original finally are unchanged.
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";

import {
  dir,
  outcome,
  plain,
  receive,
  until,
  using,
  workspaceRoot,
} from "./default-task-executor.test.mjs";

const isolation = { subtaskWorktreeDeclined: true, schedulerState: true };

const seedState = (io, text) => {
  assert.equal(typeof text, "string");
  assert.ok(Buffer.byteLength(text) <= 65538);
  io.files.set(io.path, { bytes: Buffer.from(text) });
};
const readState = (io) => JSON.parse(io.files.get(io.path).bytes.toString("utf8"));
const hasCause = (error, target) =>
  error === target ||
  (error?.cause !== undefined && hasCause(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => hasCause(item, target)));

const inputFor = (parent, task, files) => ({
  task,
  caste: "worker",
  kind: "code",
  files,
  turns: 1,
  parentTaskId: parent.id,
  parentSignal: parent.owner.controller.signal,
  workspaceRoot,
});
const queueTimer = (h) => {
  const timers = [...h.state.timeouts].filter((value) => value.milliseconds === 1000);
  assert.equal(timers.length, 1);
  return timers[0];
};
const facts = (bus, id) =>
  Array.from(bus.evidence(id, undefined, 100).data).flatMap((entry) => {
    const offset = entry.text.indexOf('{"version":1,"source":"subtask-schedule"');
    return offset < 0 ? [] : [JSON.parse(entry.text.slice(offset))];
  });

async function factory(h) {
  const config = path.join(dir, "config.toml");
  h.configFiles.set(
    config,
    h.configFiles.get(config) + "\n[scheduler]\nmax_parallel_ants=1\nthreshold_persist=false\n",
  );
  const value = await h.factory();
  const owned = { factory: value, bus: value.swarm.bus, runtime: value.swarm.scoutRuntime };
  const { ScoutSubtaskQueue, ScoutThresholdState } = await h.schedulerUnits();
  const observed = {};
  const reserve = ScoutSubtaskQueue.prototype.reserve;
  ScoutSubtaskQueue.prototype.reserve = function (...args) {
    observed.queue = this;
    return reserve.apply(this, args);
  };
  const ensure = h.state.Subtasks.prototype.ensureThresholds;
  h.state.Subtasks.prototype.ensureThresholds = function (...args) {
    observed.subtasks = this;
    return ensure.apply(this, args);
  };
  const stateEnsure = ScoutThresholdState.prototype.ensure;
  ScoutThresholdState.prototype.ensure = function (...args) {
    observed.state = this;
    return stateEnsure.apply(this, args);
  };
  owned.observed = observed;
  return owned;
}

function heldModel(h, title) {
  const hold = h.gate();
  h.state.modelPlans.push(async (request) => {
    assert.ok(
      request.messages.some((message) => message.role === "user" && message.content === title),
    );
    await hold.wait;
    return h.result("Original captured model response");
  });
  return hold;
}

async function parent(h, owned, title) {
  const hold = heldModel(h, title),
    socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request("original-parent", "task/submit", { title, real: true, cwd: workspaceRoot });
  const response = await receive(socket, "original-parent");
  assert.equal(response.error, undefined);
  const id = response.result.taskId;
  await until(
    () => h.state.taskOwner.capture(id)?.identity !== undefined && h.state.modelCalls === 1,
  );
  return { id, hold, owner: h.state.taskOwner.capture(id) };
}

async function rejectWithoutCard(owned, input) {
  const before = plain(owned.bus.state().tasks.map((task) => task.id));
  const dependencies = plain(owned.bus.taskGet(input.parentTaskId).task.dependencies);
  const result = await owned.runtime.delegateBridge().spawnSubtask(input);
  assert.equal(result.decision, "reject");
  assert.equal(result.taskId, undefined);
  assert.match(result.reason, /待派容量/);
  assert.deepEqual(plain(owned.bus.state().tasks.map((task) => task.id)), before);
  assert.deepEqual(plain(owned.bus.taskGet(input.parentTaskId).task.dependencies), dependencies);
}

async function finishOriginalParent(h, owned, parent, holds) {
  const originals = [...h.state.taskOwner.taskIds].map((id) => h.state.taskOwner.capture(id));
  await h.own(owned.runtime.cancelHunt(parent.id, "Normal-body original parent cancellation"));
  parent.hold.release();
  for (const hold of holds) hold.release();
  await Promise.all(originals.map((owner) => owner.done));
  await h.own(owned.observed.queue.drain());
  owned.runtime.stop();
  await h.own(owned.runtime.drain());
  assert.equal(owned.runtime.hasActiveWork(), false);
  assert.equal(h.state.taskOwner.taskIds.length, 0);
  assert.equal([...h.state.timeouts].filter((value) => value.milliseconds === 1000).length, 0);
}

test("DDD21 S2b NEW A: actual queue reservations bound admission before cards, FIFO survives release and expiry does not await theta", async () => {
  await using(async (h) => {
    const owned = await factory(h),
      p = await parent(h, owned, "Owned S2b FIFO parent");
    const firstTitle = "Owned S2b first physical child",
      firstHold = heldModel(h, firstTitle);
    const first = await owned.runtime
      .delegateBridge()
      .spawnSubtask(inputFor(p, firstTitle, ["a.txt"]));
    assert.equal(first.decision, "dispatch");
    await until(
      () =>
        h.state.modelCalls === 2 && h.state.taskOwner.capture(first.taskId)?.identity !== undefined,
    );
    const { queue, subtasks } = owned.observed;
    assert.ok(queue && subtasks);

    // These are actual pre-card memory tickets, not 128 replayed tasks or an E2E claim.
    const smallInput = inputFor(p, "Bounded waiting declaration", ["a.txt"]),
      reservations = [];
    for (let index = 0; index < 128; index++) {
      const reservation = queue.reserve(smallInput);
      assert.ok(reservation);
      reservations.push(reservation);
    }
    assert.equal(queue.reserve(smallInput), undefined);
    await rejectWithoutCard(owned, smallInput);
    for (const reservation of reservations) queue.releaseReservation(reservation);
    const byteInput = inputFor(
      p,
      "蚁".repeat(8000),
      Array.from({ length: 8 }, (_, index) => index + "蚁".repeat(1365)),
    );
    const declaration = JSON.stringify({
      task: byteInput.task,
      caste: byteInput.caste,
      kind: byteInput.kind,
      files: byteInput.files,
      turns: byteInput.turns,
      parentTaskId: byteInput.parentTaskId,
      workspaceRoot: byteInput.workspaceRoot,
    });
    const bytes = Buffer.byteLength(declaration, "utf8"),
      byteReservations = [];
    assert.ok(
      bytes > declaration.length,
      "Full UTF-8 declaration, including workspace and caste, owns the quota",
    );
    for (let index = 0; index < 128; index++) {
      const reservation = queue.reserve(byteInput);
      if (reservation === undefined) break;
      assert.equal(reservation.bytes, bytes);
      assert.equal(reservation.declaration, declaration);
      byteReservations.push(reservation);
    }
    assert.equal(byteReservations.length, Math.floor((4 * 1024 * 1024) / bytes));
    await rejectWithoutCard(owned, byteInput);
    for (const reservation of byteReservations) queue.releaseReservation(reservation);

    const olderTitle = "Owned S2b older eligible child",
      newerTitle = "Owned S2b newer expiring child";
    const older = await owned.runtime
      .delegateBridge()
      .spawnSubtask(inputFor(p, olderTitle, ["a.txt"]));
    const newer = await owned.runtime
      .delegateBridge()
      .spawnSubtask(inputFor(p, newerTitle, ["b.txt"]));
    assert.equal(older.decision, "queue");
    assert.equal(newer.decision, "queue");
    const olderHold = heldModel(h, olderTitle);
    await h.own(owned.runtime.cancelHunt(first.taskId, "Original physical child release for FIFO"));
    firstHold.release();
    await until(
      () =>
        h.state.modelCalls === 3 && h.state.taskOwner.capture(older.taskId)?.identity !== undefined,
    );
    assert.equal(h.state.taskOwner.capture(newer.taskId), undefined);
    assert.equal(owned.bus.taskGet(older.taskId).task.title, olderTitle);
    assert.equal(
      h.state.modelRequests.filter((request) =>
        request.messages.some((message) => message.content === olderTitle),
      ).length,
      1,
    );

    const thetaHold = h.gate(),
      originalEnsure = subtasks.ensureThresholds.bind(subtasks);
    let waitingTheta = false;
    subtasks.ensureThresholds = async (...args) => {
      const table = await originalEnsure(...args);
      if (!waitingTheta) {
        waitingTheta = true;
        await thetaHold.wait;
      }
      return table; // Explicit original-theta return barrier; first-load IO is separately covered by C.
    };
    const cancels = [],
      cancel = owned.runtime.cancelHunt;
    owned.runtime.cancelHunt = function (...args) {
      cancels.push(args);
      return cancel.apply(this, args);
    };
    const scanning = h.own(queue.wake());
    let scanned = false;
    scanning.then(() => {
      scanned = true;
    });
    await until(() => waitingTheta);
    h.advanceQueueTimer(queueTimer(h), 600001);
    await until(
      () =>
        cancels.some(([id]) => id === newer.taskId) &&
        owned.bus.executionSnapshot(newer.taskId).execution?.cancel !== undefined,
    );
    assert.equal(
      scanned,
      false,
      "Expiry uses the original cancel owner without waiting behind theta's actual consumer await",
    );
    assert.equal(queue.wake(), scanning, "Repeated wakeups keep the same original scan flight");
    assert.equal(cancels.filter(([id]) => id === newer.taskId).length, 1);
    assert.equal(h.state.modelCalls, 3);
    thetaHold.release();
    await scanning;
    await h.own(queue.drain());
    await until(() => owned.bus.executionSnapshot(newer.taskId).status === "cancelled");
    await h.own(queue.wake());
    assert.equal(cancels.filter(([id]) => id === newer.taskId).length, 1);
    assert.equal(owned.bus.taskGet(newer.taskId).task.title, newerTitle);
    assert.equal(
      Array.from(owned.bus.evidence(newer.taskId, undefined, 100).data).filter((entry) =>
        entry.text.includes('"source":"subtask-queue-cancel"'),
      ).length,
      1,
    );
    await finishOriginalParent(h, owned, p, [olderHold]);
  }, isolation);
});

test("DDD21 S2b NEW B: worst-case aging reaches nine after 80 seconds while capacity and original alarm pause still gate dispatch", async () => {
  await using(async (h) => {
    const owned = await factory(h),
      p = await parent(h, owned, "Owned S2b aged parent");
    const firstTitle = "Owned S2b held capacity child",
      firstHold = heldModel(h, firstTitle);
    const first = await owned.runtime
      .delegateBridge()
      .spawnSubtask(inputFor(p, firstTitle, ["a.txt"]));
    assert.equal(first.decision, "dispatch");
    await until(
      () =>
        h.state.modelCalls === 2 && h.state.taskOwner.capture(first.taskId)?.identity !== undefined,
    );
    const { queue, state } = owned.observed,
      table = await owned.observed.subtasks.ensureThresholds();
    for (let step = 0; step < 7; step++) state.reinforce("worker", "code", false);
    assert.equal(table.threshold("worker", "code"), 9);
    const identity = p.owner.identity;
    for (let step = 0; step < 4; step++)
      owned.bus.deposit(
        p.id,
        identity.agentId,
        identity.generation,
        "doubt",
        10,
        "Original bounded doubtful observation",
      );
    const title = "Owned S2b aged waiting child";
    const aged = await owned.runtime.delegateBridge().spawnSubtask(inputFor(p, title, ["b.txt"]));
    assert.equal(aged.decision, "queue");
    h.advanceQueueTimer(queueTimer(h), 80000);
    await h.own(queue.wake());
    const agedDecision = facts(owned.bus, aged.taskId).at(-1);
    assert.equal(agedDecision.rawStimulus, 1);
    assert.equal(agedDecision.waitIncrement, 8);
    assert.equal(agedDecision.stimulus, 9);
    assert.equal(agedDecision.threshold, 9);
    assert.equal(agedDecision.decision, "queue");
    assert.match(agedDecision.reason, /并行/);
    assert.equal(h.state.modelCalls, 2);
    const alarms = [6, 6].map((amount) =>
      owned.bus.deposit(
        p.id,
        identity.agentId,
        identity.generation,
        "alarm",
        amount,
        "Original bounded alarm source",
      ),
    );
    await h.own(queue.wake());
    const paused = facts(owned.bus, aged.taskId).at(-1);
    assert.equal(paused.alarmPause.parentTaskId, p.id);
    assert.equal(paused.alarmPause.alarm, 12);
    assert.equal(paused.alarmPause.scope, "runtime-scheduler");
    assert.match(paused.reason, /熔断/);
    h.advanceQueueTimer(queueTimer(h), 1000);
    await h.own(queue.wake());
    assert.equal(
      facts(owned.bus, aged.taskId).at(-1).alarmPause.until,
      paused.alarmPause.until,
      "A repeated high alarm tick cannot push the original pause deadline forward",
    );
    await h.own(
      owned.runtime.cancelHunt(first.taskId, "Original capacity child release during alarm pause"),
    );
    firstHold.release();
    await until(() => h.state.taskOwner.capture(first.taskId) === undefined);
    await h.own(queue.wake());
    assert.equal(h.state.modelCalls, 2, "Aging and physical release do not bypass the alarm pause");
    for (const alarm of alarms)
      owned.bus.resolveAlarm(alarm.id, identity.agentId, identity.generation);
    await h.own(queue.wake());
    assert.equal(h.state.modelCalls, 2);
    const agedHold = heldModel(h, title);
    h.advanceQueueTimer(queueTimer(h), 300001);
    await h.own(queue.wake());
    await until(
      () =>
        h.state.modelCalls === 3 && h.state.taskOwner.capture(aged.taskId)?.identity !== undefined,
    );
    const dispatched = facts(owned.bus, aged.taskId).at(-1);
    assert.equal(dispatched.decision, "dispatch");
    assert.equal(dispatched.stimulus, 9);
    assert.equal(dispatched.alarmPause, undefined);
    assert.equal(
      h.state.modelRequests.filter((request) =>
        request.messages.some((message) => message.content === title),
      ).length,
      1,
    );
    const closeQueued = await owned.runtime
      .delegateBridge()
      .spawnSubtask(inputFor(p, "Owned S2b queued during original close", ["b.txt"]));
    assert.equal(closeQueued.decision, "queue");
    const originals = [...h.state.taskOwner.taskIds].map((id) => h.state.taskOwner.capture(id));
    let cancelledQueued;
    const originalCancel = owned.bus.cancel;
    owned.bus.cancel = function (...args) {
      const value = originalCancel.apply(this, args);
      if (args[0] === p.id) cancelledQueued = this.executionSnapshot(closeQueued.taskId).status;
      return value; // Read the actual original tree-cancel result before the database can close.
    };
    const closing = outcome(h.own(owned.factory.close()));
    let closed = false;
    closing.then(() => {
      closed = true;
    });
    for (let step = 0; step < 8; step++) await Promise.resolve();
    assert.equal(closed, false);
    assert.equal(owned.runtime.hasActiveWork(), true);
    assert.equal(h.state.taskOwner.capture(closeQueued.taskId), undefined);
    assert.equal(owned.bus.executionSnapshot(closeQueued.taskId).status, "pending");
    assert.equal([...h.state.timeouts].filter((value) => value.milliseconds === 1000).length, 0);
    p.hold.release();
    agedHold.release();
    await Promise.all(originals.map((owner) => owner.done));
    const closedResult = await closing;
    assert.equal(closedResult.ok, true);
    assert.equal(cancelledQueued, "cancelled");
    assert.equal(queue.has(closeQueued.taskId), false);
    assert.equal(owned.runtime.hasActiveWork(), false);
    assert.equal(h.state.taskOwner.taskIds.length, 0);
    assert.equal(h.state.modelCalls, 3);
    assert.ok(h.state.events.some((event) => event.op === "task-store-close"));
  }, isolation);
});

test("DDD21 S2b NEW C: explicit dataDir state has single load, serial snapshots, bounded errors and the real shutdown consumer", async () => {
  await using(async (h) => {
    const runtime = await h.runtime({ noRegistry: true, schedulerState: true });
    const { ScoutThresholdState } = await h.schedulerUnits();
    let subtasks, actualState;
    const active = Object.getOwnPropertyDescriptor(h.state.Subtasks.prototype, "hasActiveWork");
    Object.defineProperty(h.state.Subtasks.prototype, "hasActiveWork", {
      ...active,
      get() {
        subtasks = this;
        return active.get.call(this);
      },
    });
    const originalEnsure = ScoutThresholdState.prototype.ensure;
    ScoutThresholdState.prototype.ensure = function (...args) {
      actualState = this;
      return originalEnsure.apply(this, args);
    };
    assert.equal(runtime.hasActiveWork(), false);
    assert.ok(subtasks);
    const io = h.schedulerIO;
    assert.notEqual(
      io.dataDir,
      dir,
      "Actual Runtime explicit dataDir must differ from the environment root",
    );
    const legacy = { worker: { code: 9, search: 5.5, review: 8, other: 3 } };
    seedState(io, JSON.stringify(legacy));
    const loadHold = h.gate();
    let heldRead = false;
    io.onIO = async (event) => {
      if (event.op === "read" && !heldRead) {
        heldRead = true;
        await loadHold.wait;
      }
    };
    const first = h.own(subtasks.ensureThresholds());
    const second = h.own(subtasks.ensureThresholds());
    assert.equal(
      first,
      second,
      "The actual Subtasks consumer must share the state owner's first load",
    );
    await until(() => heldRead);
    assert.equal(runtime.hasActiveWork(), true);
    assert.equal(io.events.filter((event) => event.op === "open" && event.flags === "r").length, 1);
    assert.equal(io.events.find((event) => event.op === "open").name, io.path);
    loadHold.release();
    const [table, sameTable] = await Promise.all([first, second]);
    assert.equal(table, sameTable);
    assert.equal(table.threshold("worker", "code"), 9);
    assert.equal(table.threshold("worker", "search"), 5.5);
    assert.equal(actualState.source, "loaded");
    assert.equal(runtime.hasActiveWork(), false);

    const firstSaveHold = h.gate();
    let heldWrite = false;
    io.onIO = async (event) => {
      if (event.op === "write" && !heldWrite) {
        heldWrite = true;
        await firstSaveHold.wait;
      }
    };
    actualState.reinforce("worker", "code", true);
    const saveOne = h.own(subtasks.persistThresholds());
    await until(() => heldWrite);
    actualState.reinforce("worker", "code", true);
    const saveTwo = h.own(subtasks.persistThresholds());
    assert.equal(runtime.hasActiveWork(), true);
    assert.equal(actualState.status.pendingSaves, 2);
    assert.equal(io.events.filter((event) => event.op === "write").length, 1);
    assert.equal(JSON.parse(io.events.find((event) => event.op === "write").text).worker.code, 8.1);
    firstSaveHold.release();
    await Promise.all([saveOne, saveTwo]);
    const writes = io.events.filter((event) => event.op === "write");
    assert.deepEqual(
      writes.map((event) => JSON.parse(event.text).worker.code),
      [8.1, 7.3],
    );
    assert.equal(readState(io).worker.code, 7.3);
    assert.equal(actualState.status.unsaved, false);
    const publishing = io.events.filter(
      (event) =>
        ["open", "write", "sync", "close", "rename"].includes(event.op) &&
        (event.flags === "wx" || event.name?.endsWith(".tmp") || event.op === "rename"),
    );
    assert.deepEqual(
      publishing.map((event) => event.op),
      ["open", "write", "sync", "close", "rename", "open", "write", "sync", "close", "rename"],
    );
    assert.ok(
      publishing.filter((event) => event.op === "open").every((event) => event.mode === 0o600),
    );

    const thirdSaveHold = h.gate();
    const saveFailure = new Error("Owned derived-state publication failure");
    let heldThird = false;
    io.onIO = async (event) => {
      if (event.op === "write" && !heldThird) {
        heldThird = true;
        await thirdSaveHold.wait;
      }
      if (event.op === "rename") throw saveFailure;
    };
    actualState.reinforce("worker", "code", true);
    const failedSave = outcome(h.own(subtasks.persistThresholds()));
    await until(() => heldThird);
    const { store } = await h.taskStore();
    const owner = await h.defaultOwner();
    owner.scoutRuntime = runtime;
    owner.taskStore = store;
    const closing = outcome(h.own(owner.close())); // Actual accepted normal-body shutdown operation.
    let closed = false;
    closing.then(() => {
      closed = true;
    });
    for (let step = 0; step < 8; step++) await Promise.resolve();
    assert.equal(runtime.hasActiveWork(), true);
    assert.equal(store.isOpen, true);
    assert.equal(
      closed,
      false,
      "DefaultSwarmOwner must wait for the accepted state save through Runtime.drain",
    );
    await assert.rejects(subtasks.persistThresholds(), /调度阈值状态已停止/);
    thirdSaveHold.release();
    const [saveResult, closeResult] = await Promise.all([failedSave, closing]);
    assert.equal(saveResult.ok, false);
    assert.equal(saveResult.error, saveFailure);
    assert.equal(closeResult.ok, false);
    assert.equal(hasCause(closeResult.error, saveFailure), true);
    assert.equal(runtime.hasActiveWork(), false);
    assert.equal(
      store.isOpen,
      false,
      "Original IO has returned, so original DB resources can now close",
    );
    assert.equal(readState(io).worker.code, 7.3);
    assert.equal(actualState.status.unsaved, true);
    assert.equal(actualState.status.saveFailed, true);
    assert.ok(
      [...io.files.keys()].some((name) => name.endsWith(".tmp")),
      "Failed candidate is retained, never cleaned by deletion",
    );
    io.onIO = undefined;

    // The real state owner safely classifies both bounded overflow and invalid JSON.
    // These two reader branches use no Runtime dispatch, retry, model or native IO.
    const diagnostics = [];
    seedState(io, "x".repeat(65538));
    const oversized = new ScoutThresholdState({
      dataDir: io.dataDir,
      persist: true,
      onError: (error) => diagnostics.push(error),
    });
    const readStart = io.events.length;
    const overflowTable = await h.own(oversized.ensure());
    assert.equal(overflowTable.threshold("worker", "code"), 5);
    assert.equal(oversized.source, "error-default");
    const overflowReads = io.events.slice(readStart).filter((event) => event.op === "read");
    assert.equal(overflowReads.length, 1);
    assert.equal(overflowReads[0].length, 65537);
    oversized.stop();
    seedState(io, "{broken-private-content");
    const malformed = new ScoutThresholdState({
      dataDir: io.dataDir,
      persist: true,
      onError: (error) => diagnostics.push(error),
    });
    await h.own(malformed.ensure());
    assert.equal(malformed.source, "error-default");
    assert.equal(diagnostics.length, 2);
    assert.ok(
      diagnostics.every(
        (error) =>
          !String(error.stack ?? error).includes("broken-private-content") &&
          !String(error.cause?.stack ?? error.cause).includes("broken-private-content"),
      ),
    );
    malformed.stop();
    assert.equal(h.state.modelCalls, 0);
    assert.equal(h.state.handles.size, 0);
  }, isolation);
});
