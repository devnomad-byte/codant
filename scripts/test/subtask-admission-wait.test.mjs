// DDD21 S1 only: three NEW groups; import does not register the old S4b tests.
// Actual delegate/Runtime/Worker and TaskStore; Map business/config FS, :memory: SQL,
// finite adapter replies, and an explicitly declined native-worktree preparation.
// Native actuators stay DENY. using() releases captured original capabilities only.
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";

import {
  dir,
  outcome,
  plain,
  rawTaskRecords,
  receive,
  until,
  using,
  workspaceRoot,
} from "./default-task-executor.test.mjs";

const isolation = { subtaskWorktreeDeclined: true };
const call = (name, args, id) => ({ callId: id, name, arguments: JSON.stringify(args) });
const context = (parent) => ({
  parentTaskId: parent.id,
  parentSignal: parent.owner.controller.signal,
  workspaceRoot,
});

async function factory(h) {
  const user = path.join(dir, "config.toml");
  h.configFiles.set(user, h.configFiles.get(user) + "\n[scheduler]\nthreshold_persist=false\n");
  const value = await h.factory();
  return { factory: value, bus: value.swarm.bus, runtime: value.swarm.scoutRuntime };
}

async function parent(h, label, trace = () => {}) {
  const owned = await factory(h),
    hold = h.gate();
  trace("parent factory prepared");
  h.state.modelPlans.push(async () => {
    await hold.wait;
    return h.result("Owned parent result after its captured gate");
  });
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request("parent", "task/submit", { title: label, real: true, cwd: workspaceRoot });
  const response = await receive(socket, "parent");
  assert.equal(response.error, undefined);
  const id = response.result.taskId;
  trace("original parent ID accepted");
  await until(
    () => h.state.taskOwner.capture(id)?.identity !== undefined && h.state.modelCalls === 1,
  );
  return { ...owned, id, owner: h.state.taskOwner.capture(id), hold };
}

function cancellations(bus) {
  const calls = [],
    original = bus.requestCancel.bind(bus);
  bus.requestCancel = (...args) => {
    calls.push(args);
    return original(...args);
  };
  return calls;
}

async function heldChild(h, p, trace = () => {}) {
  const hold = h.gate();
  h.state.modelPlans.push(async () => {
    await hold.wait;
    return h.result("Owned child result after its captured gate");
  });
  const child = await p.runtime.delegateBridge().spawnSubtask({
    task: "Owned child with a held finite read-only model response",
    caste: "worker",
    kind: "code",
    files: ["same.txt"],
    turns: 1,
    ...context(p),
  });
  trace("first child admission returned");
  assert.equal(child.decision, "dispatch");
  await until(
    () =>
      h.state.taskOwner.capture(child.taskId)?.identity !== undefined && h.state.modelCalls === 2,
  );
  return { id: child.taskId, owner: h.state.taskOwner.capture(child.taskId), hold };
}

test("DDD21 S1 NEW A: actual delegate rejects without dependency and preserves full child target with one model step", async () => {
  await using(async (h) => {
    const f = await factory(h),
      label = "Owned S1 actual parent delegate path";
    const longTask =
      "Complete this full delegated target: " +
      "independent requirement; ".repeat(10) +
      "LONG_END_EXPECT_COMPLETE_21: verify and report the complete target.";
    h.project("a.txt", "Owned Map-only read target");
    let parentCalls = 0,
      childCalls = 0,
      parentId;
    const plan = async (request) => {
      assert.ok(
        request.tools.some((tool) => tool.name === "spawn_ant") ||
          request.messages.some(
            (message) => message.role === "user" && message.content === longTask,
          ),
      );
      if (
        request.messages.some((message) => message.role === "user" && message.content === longTask)
      ) {
        childCalls++;
        return h.result("", [call("read_file", { path: "a.txt" }, "owned-child-read")]);
      }
      parentCalls++;
      if (parentCalls === 1) {
        parentId = f.bus.state().tasks.find((task) => task.title === label).id;
        return h.result("", [
          call(
            "spawn_ant",
            { task: "Rejected caste must not leave a card", caste: "soldier", turns: 1 },
            "owned-invalid-spawn",
          ),
        ]);
      }
      if (parentCalls === 2) {
        assert.deepEqual(plain(f.bus.taskGet(parentId).task.dependencies), []);
        assert.equal(f.bus.state(parentId).tasks.length, 1);
        const invalid = request.messages.find(
          (message) => message.role === "tool" && message.toolCallId === "owned-invalid-spawn",
        );
        assert.ok(invalid.content.includes("caste") && !invalid.content.includes("taskId="));
        const actual = await h.delegateUnit();
        const rejected = await actual.executeDelegateTool(
          "spawn_ant",
          JSON.stringify({
            task: "Configured turns rejection must not leave a required dependency",
            turns: 21,
          }),
          f.runtime.delegateBridge(),
          {
            parentTaskId: parentId,
            parentSignal: h.state.taskOwner.capture(parentId).controller.signal,
            workspaceRoot,
          },
        );
        assert.ok(rejected.includes("拒绝") && !rejected.includes("taskId="));
        assert.deepEqual(plain(f.bus.taskGet(parentId).task.dependencies), []);
        assert.equal(f.bus.state(parentId).tasks.length, 1);
        return h.result("", [
          call("spawn_ant", { task: longTask, files: ["a.txt"], turns: 1 }, "owned-full-spawn"),
        ]);
      }
      assert.equal(parentCalls, 3);
      return h.result("Parent response is retained; it cannot replace host acceptance.");
    };
    for (let index = 0; index < 4; index++) h.state.modelPlans.push(plan);
    const socket = await h.connection(undefined, undefined, f.factory.swarm);
    socket.request("full-target", "task/submit", { title: label, real: true, cwd: workspaceRoot });
    const response = await receive(socket, "full-target");
    assert.equal(response.error, undefined);
    await until(() => childCalls === 1 && f.bus.state(response.result.taskId).tasks.length === 2);
    const child = f.bus
      .state(response.result.taskId)
      .tasks.find((task) => task.parentTaskId === response.result.taskId);
    assert.equal(child.title, longTask);
    await until(() => h.state.taskOwner.capture(child.id) === undefined);
    assert.equal(childCalls, 1);
    assert.equal(f.bus.taskGet(child.id).task.status, "failed");
    assert.match(f.bus.taskGet(child.id).task.failure, /最大.*轮次\s*1/);
    assert.ok(
      rawTaskRecords(h, child.id).some(
        (record) => record.message?.role === "user" && record.message.content === longTask,
      ),
    );
    assert.ok(
      h.state.modelRequests.some((request) =>
        request.messages.some((message) => message.role === "user" && message.content === longTask),
      ),
    );
    assert.equal(h.state.httpRequests.length, 0);
  }, isolation);
});

test("DDD21 S1 NEW B: parent scope rejects foreign IDs and positive timeout durably cancels a queued child", async () => {
  let checkpoints = 0;
  const trace = (phase) => {
    assert.ok(++checkpoints <= 10);
    process.stderr.write(`[DDD21 S1 NEW B ${checkpoints}] ${phase}\n`);
  };
  try {
    await using(async (h) => {
      try {
        trace("owned fixture body entered");
        const p = await parent(h, "Owned S1 parent for wait scope", trace);
        trace("original parent model accepted");
        const first = await heldChild(h, p, trace);
        trace("original child model accepted");
        const queued = await p.runtime.delegateBridge().spawnSubtask({
          task: "Queued same-file child",
          caste: "worker",
          kind: "code",
          files: ["same.txt"],
          turns: 1,
          ...context(p),
        });
        assert.equal(queued.decision, "queue");
        assert.equal(h.state.taskOwner.capture(queued.taskId), undefined);
        const foreign = p.bus.submit({ title: "External root must remain untouched" }),
          calls = cancellations(p.bus);
        const actual = await h.delegateUnit(),
          bridge = p.runtime.delegateBridge();
        const rejected = await outcome(
          h.own(
            actual.executeDelegateTool(
              "wait_ants",
              JSON.stringify({
                taskIds: [queued.taskId, foreign.id, p.id, "unowned-missing-id"],
                timeoutS: 1,
              }),
              bridge,
              context(p),
            ),
          ),
        );
        assert.equal(rejected.ok, false);
        assert.equal(calls.length, 0);
        const before = plain(p.bus.executionSnapshot(queued.taskId));
        const snapshot = await bridge.waitSubtasks([queued.taskId], 0, context(p));
        assert.equal(snapshot[0].status, "pending");
        assert.equal(snapshot[0].cancelRequested, false);
        assert.equal(snapshot[0].resourcesSettled, true);
        assert.equal(calls.length, 0);
        assert.deepEqual(plain(p.bus.executionSnapshot(queued.taskId)), before);
        trace("queued scope rejection and zero snapshot verified");
        const beforeTimers = new Set(h.state.timeouts);
        const pending = outcome(h.own(bridge.waitSubtasks([queued.taskId], 1, context(p))));
        await until(() =>
          [...h.state.timeouts].some(
            (timer) => !beforeTimers.has(timer) && timer.milliseconds === 50,
          ),
        );
        const timer = [...h.state.timeouts].find(
          (item) => !beforeTimers.has(item) && item.milliseconds === 50,
        );
        h.advanceSubtaskWait(timer, 1000);
        trace("original 50ms timer advanced; awaiting accepted cancellation receipt");
        const result = await pending;
        assert.equal(result.ok, true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0][0], queued.taskId);
        assert.equal(result.value[0].cancelRequested, true);
        assert.equal(result.value[0].resourcesSettled, true);
        const rows = h.state.storeConnections[0].db
          .prepare("SELECT command, facts FROM journal WHERE command = ?")
          .all("execution.cancel");
        assert.ok(
          rows.some((row) =>
            JSON.parse(row.facts).facts.some(
              (fact) => fact.id === queued.taskId && fact.set?.execution?.cancel !== undefined,
            ),
          ),
        );
        assert.equal(p.bus.taskGet(foreign.id).task.status, "pending");
        assert.equal(p.bus.executionSnapshot(first.id).execution?.cancel, undefined);
        assert.equal(first.owner.controller.signal.aborted, false);
        assert.equal(h.state.modelCalls, 2);
      } finally {
        trace("body left; original using resource cleanup follows");
      }
    }, isolation);
  } finally {
    trace("original using resource cleanup returned");
  }
});

test("DDD21 S1 NEW C: logical terminal retains physical uncertainty and original parent abort ends its wait", async () => {
  await using(async (h) => {
    const p = await parent(h, "Owned S1 parent abort while waiting"),
      child = await heldChild(h, p);
    const calls = cancellations(p.bus),
      bridge = p.runtime.delegateBridge();
    p.bus.cancel(
      child.id,
      "Owned logical terminal observation while the original model response is held",
    );
    assert.equal(h.state.taskOwner.capture(child.id), child.owner);
    const snapshot = await bridge.waitSubtasks([child.id], 0, context(p));
    assert.equal(snapshot[0].status, "cancelled");
    assert.equal(snapshot[0].resourcesSettled, false);
    assert.equal(calls.length, 0);
    const actual = await h.delegateUnit();
    const text = await actual.executeDelegateTool(
      "wait_ants",
      JSON.stringify({ taskIds: [child.id], timeoutS: 0 }),
      bridge,
      context(p),
    );
    assert.ok(text.includes("物理") && text.includes("0/1"));
    const beforeTimers = new Set(h.state.timeouts);
    const waiting = outcome(h.own(bridge.waitSubtasks([child.id], 1, context(p))));
    await until(() =>
      [...h.state.timeouts].some((timer) => !beforeTimers.has(timer) && timer.milliseconds === 50),
    );
    const originalTimer = [...h.state.timeouts].find(
      (timer) => !beforeTimers.has(timer) && timer.milliseconds === 50,
    );
    p.owner.controller.abort(new Error("Owned parent cancellation for the accepted wait"));
    const result = await waiting;
    assert.equal(result.ok, false);
    assert.equal(calls.length, 0);
    assert.equal(h.state.timeouts.has(originalTimer), false);
    assert.ok(
      [...beforeTimers]
        .filter((timer) => timer.milliseconds === 50)
        .every((timer) => h.state.timeouts.has(timer)),
    );
    assert.equal(child.owner.controller.signal.aborted, false);
    assert.equal(h.state.taskOwner.capture(child.id), child.owner);
    assert.equal(h.state.modelCalls, 2);
  }, isolation);
});
