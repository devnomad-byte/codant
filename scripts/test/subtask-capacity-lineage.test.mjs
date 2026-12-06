// DDD21 S2a only: three NEW groups; importing the harness registers no old tests.
// Actual factory/Registry/TaskOwner/Runtime/Worker and finite model replies.
// Map business/config FS and literal :memory: SQL; native actuators remain DENY.
// Memory preparation and native worktree IO are explicit existing substitutes.
// Only original gates/controllers are disturbed in the body; using() is unchanged.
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

const isolation = { subtaskWorktreeDeclined: true };
const context = (parent) => ({
  parentTaskId: parent.id,
  parentSignal: parent.owner.controller.signal,
  workspaceRoot,
});
const taskIds = (bus) => plain(bus.state().tasks.map((task) => task.id));
const childInput = (parent, title, files) => ({
  task: title,
  caste: "worker",
  kind: "code",
  files,
  turns: 1,
  ...context(parent),
});
const handleOf = (h, id) => {
  const owner = h.state.taskOwner.capture(id);
  assert.ok(owner?.antId, "The actual physical owner must already bind its registered ant");
  const handle = h.state.actualRegistry.get(owner.antId);
  assert.ok(handle);
  return { owner, handle };
};

async function factory(h, maxParallelAnts, memoryPrepare) {
  const user = path.join(dir, "config.toml");
  const cap = maxParallelAnts === undefined ? "" : `max_parallel_ants=${maxParallelAnts}\n`;
  h.configFiles.set(
    user,
    h.configFiles.get(user) + `\n[scheduler]\n${cap}threshold_persist=false\n`,
  );
  const value = await h.factory(memoryPrepare);
  return { factory: value, bus: value.swarm.bus, runtime: value.swarm.scoutRuntime };
}

async function parent(h, owned, title, requestId) {
  const hold = h.gate(),
    expectedCalls = h.state.modelCalls + 1;
  h.state.modelPlans.push(async () => {
    await hold.wait;
    return h.result("Original parent response after its captured gate");
  });
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request(requestId, "task/submit", { title, real: true, cwd: workspaceRoot });
  const response = await receive(socket, requestId);
  assert.equal(response.error, undefined);
  const id = response.result.taskId;
  await until(
    () =>
      h.state.taskOwner.capture(id)?.identity !== undefined && h.state.modelCalls === expectedCalls,
  );
  const { owner, handle } = handleOf(h, id);
  assert.equal(owner.identity.agentId, handle.id);
  assert.equal(handle.depth, 0);
  return { id, owner, handle, hold };
}

function planHeldChild(h, title) {
  const hold = h.gate();
  h.state.modelPlans.push(async (request) => {
    assert.ok(
      request.messages.some((message) => message.role === "user" && message.content === title),
    );
    await hold.wait;
    return h.result("Original child response after its captured gate");
  });
  return hold;
}

async function rejectedBeforeCard(owned, input) {
  const cards = taskIds(owned.bus);
  const dependencies = plain(owned.bus.taskGet(input.parentTaskId).task.dependencies);
  const result = await outcome(owned.runtime.delegateBridge().spawnSubtask(input));
  if (result.ok) {
    assert.equal(result.value.decision, "reject");
    assert.equal(result.value.taskId, undefined);
  } else {
    assert.match(String(result.error), /父|子任务|单层|深度|parent|depth/);
  }
  assert.deepEqual(taskIds(owned.bus), cards);
  assert.deepEqual(plain(owned.bus.taskGet(input.parentTaskId).task.dependencies), dependencies);
}

test("DDD21 S2a NEW A: concurrency one dispatches its first child and physical release wakes a valid queued ID once", async () => {
  await using(async (h) => {
    const owned = await factory(h, 1),
      bridge = owned.runtime.delegateBridge();
    const stale = await parent(h, owned, "Owned S2a old parent", "old-parent");
    const valid = await parent(h, owned, "Owned S2a valid parent", "valid-parent");
    let actualSubtasks;
    const originalDrain = h.state.Subtasks.prototype.drainPending;
    h.state.Subtasks.prototype.drainPending = function (...args) {
      actualSubtasks = this; // Pass-through observation of the actual original public consumer.
      return originalDrain.apply(this, args);
    };
    const firstTitle = "Owned S2a first child at concurrency one";
    const firstHold = planHeldChild(h, firstTitle);
    const first = await bridge.spawnSubtask(childInput(valid, firstTitle, ["a.txt"]));
    assert.equal(first.decision, "dispatch");
    await until(
      () =>
        h.state.modelCalls === 3 && h.state.taskOwner.capture(first.taskId)?.identity !== undefined,
    );
    const physical = handleOf(h, first.taskId);
    assert.equal(physical.handle.parent, valid.handle.id);
    assert.equal(physical.handle.depth, 1);
    const oldQueued = await bridge.spawnSubtask(
      childInput(stale, "Owned S2a old queued child", ["b.txt"]),
    );
    const queuedTitle = "Owned S2a queued complete target retained until the original slot release";
    const queued = await bridge.spawnSubtask(childInput(valid, queuedTitle, ["b.txt"]));
    assert.equal(oldQueued.decision, "queue");
    assert.equal(queued.decision, "queue");
    assert.match(queued.reason, /并行/);
    assert.equal(h.state.taskOwner.capture(queued.taskId), undefined);
    assert.equal(h.state.actualRegistry.listByCaste("worker").length, 3);
    stale.owner.controller.abort(
      new Error("Original old parent loses authority while its model gate remains held"),
    );
    const receipt = await owned.runtime.cancelHunt(
      first.taskId,
      "Original first-child cancellation before physical model return",
    );
    assert.equal(receipt.converged, false);
    // A real Bus terminal observation cannot replace the held original model/owner/slot.
    owned.bus.cancel(
      first.taskId,
      "Logical cancellation while the accepted original model is still held",
    );
    assert.equal(owned.bus.taskGet(first.taskId).task.status, "cancelled");
    assert.equal(h.state.taskOwner.capture(first.taskId), physical.owner);
    assert.equal(h.state.actualRegistry.get(physical.handle.id), physical.handle);
    assert.equal(h.state.modelCalls, 3);
    planHeldChild(h, queuedTitle); // Fourth and final original gate; no extra owned wait.
    firstHold.release();
    await until(() => actualSubtasks !== undefined);
    // Two bounded normal-body wakeups use the same real public consumer, never its private release.
    await Promise.all([actualSubtasks.drainPending(), actualSubtasks.drainPending()]);
    await until(
      () =>
        h.state.modelCalls === 4 &&
        h.state.taskOwner.capture(queued.taskId)?.identity !== undefined,
    );
    assert.equal(h.state.taskOwner.capture(first.taskId), undefined);
    assert.equal(h.state.actualRegistry.get(physical.handle.id), undefined);
    assert.equal(h.state.taskOwner.capture(oldQueued.taskId), undefined);
    assert.equal(owned.bus.taskGet(queued.taskId).task.id, queued.taskId);
    assert.equal(owned.bus.taskGet(queued.taskId).task.title, queuedTitle);
    assert.equal(handleOf(h, queued.taskId).handle.parent, valid.handle.id);
    assert.equal(
      h.state.events.filter((event) => event.op === "run-task" && event.taskId === queued.taskId)
        .length,
      1,
    );
    assert.equal(
      h.state.modelRequests.filter((request) =>
        request.messages.some(
          (message) => message.role === "user" && message.content === queuedTitle,
        ),
      ).length,
      1,
    );
    assert.equal(h.state.actualRegistry.listByCaste("worker").length, 3);
  }, isolation);
});

test("DDD21 S2a NEW B: actual pending-init lineage precedes the held preparation await and parent abort uses the original startup supervisor", async () => {
  await using(async (h) => {
    const prepareHold = h.gate();
    let owned, prepared;
    const prepare = async (id, root, current) => {
      assert.equal(root, workspaceRoot);
      const task = owned.bus.taskGet(id).task;
      if (task.parentTaskId === undefined) return current();
      assert.equal(prepared, undefined, "Only one captured original child preparation may be held");
      const physical = handleOf(h, id),
        parentOwner = h.state.taskOwner.capture(task.parentTaskId);
      assert.equal(physical.handle.status, "pending-init");
      assert.equal(physical.handle.parent, parentOwner.identity.agentId);
      assert.equal(physical.handle.depth, 1);
      assert.equal(
        physical.owner.identity,
        undefined,
        "No Worker claim or model before preparation",
      );
      prepared = { id, ...physical };
      await prepareHold.wait;
      return current(); // Original authority check; no substitute stop/cancel/completion.
    };
    owned = await factory(h, undefined, prepare);
    const p = await parent(h, owned, "Owned S2a parent before child preparation", "prepare-parent");
    const child = await owned.runtime
      .delegateBridge()
      .spawnSubtask(childInput(p, "Owned S2a preparation held before claim", ["a.txt"]));
    assert.equal(child.decision, "dispatch");
    assert.equal(prepared.id, child.taskId);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(
      h.state.prepareCalls,
      0,
      "The earlier Antibody boundary remains held before worktree IO",
    );
    const queued = await owned.runtime
      .delegateBridge()
      .spawnSubtask(
        childInput(p, "Owned S2a same-file child remains queued during preparation", ["a.txt"]),
      );
    assert.equal(queued.decision, "queue");
    assert.match(queued.reason, /文件.*相交/);
    assert.equal(h.state.taskOwner.capture(queued.taskId), undefined);
    p.owner.controller.abort(
      new Error("Original parent abort during the accepted child preparation"),
    );
    assert.equal(h.state.taskOwner.capture(child.taskId), prepared.owner);
    assert.equal(h.state.actualRegistry.get(prepared.handle.id), prepared.handle);
    assert.equal(prepared.handle.status, "pending-init");
    assert.equal(h.state.actualRegistry.listByCaste("worker").length, 2);
    assert.equal(h.state.modelCalls, 1);
    prepareHold.release();
    await until(() => h.state.taskOwner.capture(child.taskId) === undefined);
    assert.equal(h.state.actualRegistry.get(prepared.handle.id), undefined);
    assert.equal(owned.bus.taskGet(child.taskId).task.status, "cancelled");
    assert.equal(owned.bus.executionSnapshot(child.taskId).lease, undefined);
    assert.equal(h.state.taskOwner.capture(queued.taskId), undefined);
    assert.equal(h.state.modelCalls, 1);
    const facts = Array.from(owned.bus.evidence(child.taskId, undefined, 100).data)
      .map((entry) => {
        try {
          return JSON.parse(entry.text);
        } catch {
          return undefined;
        }
      })
      .filter((fact) => fact?.source === "task-startup-failure");
    assert.equal(facts.length, 1);
    assert.equal(facts[0].taskId, child.taskId);
    assert.equal(facts[0].rootTaskId, p.id);
    assert.equal(facts[0].workspaceRoot, workspaceRoot);
  }, isolation);
});

test("DDD21 S2a NEW C: the actual default parent plus three workers have real slots and unknown parent or depth two cannot create a card", async () => {
  await using(async (h) => {
    const owned = await factory(h),
      registry = h.state.actualRegistry;
    const p = await parent(h, owned, "Owned S2a default three-child parent", "capacity-parent");
    const children = [];
    for (const [index, file] of ["a.txt", "b.txt", "budget.txt"].entries()) {
      const title = `Owned S2a independent default child ${index + 1}`;
      planHeldChild(h, title);
      const child = await owned.runtime.delegateBridge().spawnSubtask(childInput(p, title, [file]));
      assert.equal(child.decision, "dispatch");
      try {
        await until(
          () =>
            h.state.modelCalls === index + 2 &&
            h.state.taskOwner.capture(child.taskId)?.identity !== undefined,
        );
      } catch (error) {
        const diagnostic = { index, file, taskId: child.taskId, modelCalls: h.state.modelCalls };
        const brief = (value) => String(value?.stack ?? value).slice(0, 650);
        try {
          const snapshot = owned.bus.executionSnapshot(child.taskId),
            original = h.state.taskOwner.capture(child.taskId);
          diagnostic.status = snapshot.status;
          diagnostic.owner =
            original === undefined
              ? null
              : {
                  antId: original.antId,
                  identity: original.identity,
                  returned: original.returned,
                  aborted: original.controller.signal.aborted,
                  startup:
                    original.startup === undefined
                      ? null
                      : {
                          factConfirmed: original.startup.factConfirmed,
                          terminal: original.startup.terminal,
                          failure: brief(original.startup.failure),
                        },
                };
          diagnostic.taskErrors = h.state.taskErrors
            .slice(-3)
            .map((item) => ({ taskId: item.taskId, error: brief(item.error) }));
          diagnostic.evidence = Array.from(owned.bus.evidence(child.taskId, undefined, 20).data)
            .slice(-6)
            .map((entry) => entry.text.slice(0, 500));
          diagnostic.events = h.state.events.slice(-6).map((event) => ({
            op: event.op,
            taskId: event.taskId,
            which: event.which,
            flags: event.flags,
            count: event.count,
          }));
        } catch (observation) {
          diagnostic.observationError = brief(observation);
        }
        let text = JSON.stringify(diagnostic);
        while (Buffer.byteLength(text, "utf8") > 4000) text = text.slice(0, -128);
        process.stderr.write(`[DDD21 S2a C failed gate] ${text}\n`);
        throw error;
      }
      const physical = handleOf(h, child.taskId);
      assert.equal(physical.handle.parent, p.handle.id);
      assert.equal(physical.handle.depth, 1);
      assert.equal(physical.handle.status, "running");
      children.push({ id: child.taskId, ...physical });
      if (index === 0) {
        assert.equal(registry.capacityOf("worker", physical.handle.id).depthOk, false);
        assert.throws(() => registry.register("worker", physical.handle.id), /深度|depth/);
        await rejectedBeforeCard(
          owned,
          childInput(children[0], "Depth two must not create a task", ["denied.txt"]),
        );
      }
    }
    assert.equal(registry.listByCaste("worker").length, 4);
    assert.equal(registry.capacityOf("worker", p.handle.id).slotsFree, false);
    assert.equal(h.state.modelCalls, 4);
    assert.equal(children.length, 3);
    // Pure Registry state disturbance on the captured original parent; no filesystem IO.
    // Its physical owner/controllers/model gate remain original and using() releases them.
    registry.unregister(p.handle.id, "Owned pure Registry missing-parent observation");
    assert.equal(registry.get(p.handle.id), undefined);
    assert.equal(h.state.taskOwner.capture(p.id), p.owner);
    assert.equal(registry.capacityOf("worker", p.handle.id).depthOk, false);
    assert.throws(() => registry.register("worker", p.handle.id), /父|parent|存在/);
    await rejectedBeforeCard(
      owned,
      childInput(p, "Missing real registered parent must not create a task", ["gone.txt"]),
    );
    assert.equal(h.state.modelCalls, 4);
    assert.equal(registry.listByCaste("worker").length, 3);
  }, isolation);
});
