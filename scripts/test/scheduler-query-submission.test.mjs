// DDD21 S6 NEW A/B/C/D. ROOT alone executes after final consumers and source pins freeze.
// Actual factory/Session/TaskStore/query/RPC consumers; finite Map/HTTP/:memory: SQL boundaries.
// Native actuation remains DENY. Original shared using/close and all previously green bodies stay unchanged.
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

const isolation = {
  s6Queries: true,
  budgetWire: true,
  schedulerState: true,
  subtaskWorktreeDeclined: true,
};
const url = "https://memory.invalid/v1/chat/completions";
const ids = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
];
const description =
  "完整并行任务：核对已授权资料，保留原完整目标。\n验收：逐项解释来源、未知和完成状态。\n中文🪺与多行正文必须原样保存。";
const configuration = (enabled = true, parallel = 3) => `default_model="fixture"
[providers.fixture]
type="openai-chat-completions"
base_url="https://memory.invalid/v1"
auth="none"
request_max_retries=0
[models.fixture]
provider="fixture"
model="actual-fixture-model"
max_output_tokens=32
[scheduler]
enabled=${enabled}
max_parallel_ants=${parallel}
threshold_persist=false
shared_token_budget=1000000
`;
const stream = (text) => [
  "data: " +
    JSON.stringify({
      choices: [{ delta: { content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 },
    }) +
    "\n\n",
  "data: [DONE]\n\n",
];
async function setup(h, enabled = true, parallel = 3) {
  h.configFiles.set(path.join(dir, "config.toml"), configuration(enabled, parallel));
  const factory = await h.factory(),
    store = (await h.taskStore({ observeOnly: true })).store;
  return {
    factory,
    store,
    bus: factory.swarm.bus,
    runtime: factory.swarm.scoutRuntime,
    queries: factory.swarm.taskQueries,
    budget: h.state.budgetOwners[0],
  };
}
async function connect(h, owned, observe) {
  const socket = await h.connection(undefined, undefined, owned.factory.swarm, {
    skipInitialize: true,
    onFrame: observe,
  });
  socket.request("s6-init", "daemon/initialize", { protocolVersion: "0.6" });
  const reply = await receive(socket, "s6-init");
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.protocolVersion, "0.6");
  for (const method of [
    "session/send-submission",
    "session/taskAccepted",
    "scheduler/status",
    "task/inspect",
    "task/evidence",
  ])
    assert.ok(reply.result.capabilities.includes(method));
  return socket;
}
async function startSession(socket) {
  socket.request("s6-first-session", "session/start", { cwd: workspaceRoot });
  const reply = await receive(socket, "s6-first-session");
  assert.equal(reply.error, undefined);
  assert.equal(typeof reply.result.sessionId, "string");
  return reply.result.sessionId;
}
async function rpc(socket, id, method, params) {
  socket.request(id, method, params);
  const response = await receive(socket, id);
  assert.equal(response.error, undefined);
  return response.result;
}
function snapshot(store) {
  return plain({
    watermarks: store.watermarks,
    journal: store.readJournal(1, 128),
    tasks: store.scanProjections("task", 0, 128),
  });
}
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((value) => contains(value, target)));

async function actualSubmission(h) {
  const owned = await setup(h),
    first = h.gate(),
    second = h.gate(),
    receipts = [];
  const socket = await connect(h, owned, (frame) => {
    const value = JSON.parse(frame);
    if (value.method !== "session/taskAccepted") return;
    const receipt = value.params,
      original = owned.runtime.sessions.captureTask(receipt.taskId);
    assert.ok(original, "Early receipt follows actual original Session owner registration");
    assert.equal(original.identity.generation, undefined);
    assert.equal(owned.bus.executionSnapshot(receipt.taskId).status, "pending");
    assert.equal(
      owned.budget.peek(receipt.taskId),
      undefined,
      "Receipt precedes budget initialization",
    );
    assert.equal(
      owned.store.getProjection("task", receipt.taskId).value.sessionSubmission.submissionId,
      receipt.submissionId,
    );
    receipts.push({ receipt, original });
  });
  const sessionId = await startSession(socket),
    originalEntry = owned.runtime.sessions.get(sessionId);
  assert.ok(originalEntry);
  assert.equal(h.state.modelCalls + h.state.streamCalls, 0);
  h.budgetWire.plans.push(
    ...[first, second].map((gate, index) => ({
      url,
      wait: gate.wait,
      chunks: stream("Owned S6 parallel answer " + index),
      observe(request) {
        assert.ok(
          request.body.messages.some(
            (value) => value.role === "user" && value.content === description,
          ),
        );
        const directive = request.body.messages.find(
          (value) =>
            value.role === "user" &&
            typeof value.content === "string" &&
            value.content.includes('"source":"parallel-session-submission"'),
        );
        assert.ok(directive);
        assert.equal(JSON.parse(directive.content).submissionId, ids[index]);
      },
    })),
  );
  socket.request("s6-original", "session/send", {
    sessionId,
    text: description,
    intent: "parallel",
    submissionId: ids[0],
  });
  await until(() => receipts.length === 1 && h.budgetWire.requests.length === 1);
  const original = receipts[0];
  assert.equal(original.receipt.taskId, original.receipt.rootTaskId);
  assert.equal(
    socket.frames.some((value) => value.id === "s6-original"),
    false,
    "Local send and early receipt are not final completion",
  );
  socket.request("s6-queued", "session/send", {
    sessionId,
    text: description,
    intent: "parallel",
    submissionId: ids[1],
  });
  const pending = await rpc(socket, "s6-duplicate-pending", "session/send", {
    sessionId,
    text: description,
    intent: "parallel",
    submissionId: ids[1],
  });
  assert.deepEqual(plain(pending), { status: "pending", sessionId, submissionId: ids[1] });
  const unknown = await rpc(socket, "s6-pending-query", "task/inspect", { submissionId: ids[1] });
  assert.equal(unknown.status, "not-found");
  assert.ok(Number.isSafeInteger(unknown.throughSeq));
  assert.match(unknown.reason, /队列|重发/);
  assert.equal(h.budgetWire.requests.length, 1);
  const accepted = await rpc(socket, "s6-duplicate-committed", "session/send", {
    sessionId,
    text: description,
    intent: "parallel",
    submissionId: ids[0],
  });
  assert.equal(accepted.status, "alreadyAccepted");
  assert.deepEqual(plain(accepted.receipt), original.receipt);
  const beforeConflict = snapshot(owned.store);
  socket.request("s6-conflicting", "session/send", {
    sessionId,
    text: description + "不同请求",
    intent: "parallel",
    submissionId: ids[0],
  });
  assert.ok((await receive(socket, "s6-conflicting")).error);
  assert.deepEqual(snapshot(owned.store), beforeConflict);
  assert.equal(
    owned.runtime.sessions.captureTask(original.receipt.taskId).controller.signal.aborted,
    false,
  );
  first.release();
  const completed = await receive(socket, "s6-original");
  assert.equal(completed.error, undefined);
  assert.equal(completed.result.status, "completed");
  assert.deepEqual(plain(completed.result.receipt), original.receipt);
  await original.original.done;
  await until(() => receipts.length === 2 && h.budgetWire.requests.length === 2);
  const queued = receipts[1];
  assert.notEqual(queued.receipt.taskId, original.receipt.taskId);
  assert.equal(owned.runtime.sessions.get(sessionId), originalEntry);
  const raw = h.state.files.get(h.storageFor(sessionId).raw).bytes.toString("utf8");
  assert.ok(
    raw.includes(JSON.stringify(description).slice(1, -1)),
    "The original multi-line user body persists without the host instruction replacing it",
  );
  socket.destroy();
  assert.equal(queued.original.controller.signal.aborted, false);
  const replacement = await connect(h, owned);
  const located = await rpc(replacement, "s6-uuid-no-session", "task/inspect", {
    submissionId: ids[1],
  });
  assert.equal(located.status, "found");
  assert.equal(located.task.id, queued.receipt.taskId);
  const repeated = await rpc(replacement, "s6-disconnected-repeat", "session/send", {
    sessionId,
    text: description,
    intent: "parallel",
    submissionId: ids[1],
  });
  assert.equal(repeated.status, "alreadyAccepted");
  assert.deepEqual(plain(repeated.receipt), queued.receipt);
  assert.equal(
    h.budgetWire.requests.length,
    2,
    "Disconnect and duplicate do not replay the accepted original turn",
  );
  second.release();
  await queued.original.done;
  const finished = await rpc(replacement, "s6-final-independent", "task/inspect", {
    submissionId: ids[1],
  });
  assert.equal(finished.task.status, "completed");
  assert.equal(finished.budget.confirmedTokens, 17);
  assert.equal(owned.runtime.sessions.captureTask(queued.receipt.taskId), undefined);
  assert.equal(h.state.streamCalls, 2);
  assert.equal(h.state.modelCalls, 0);
  replacement.destroy();
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

async function submissionRejected(h, enabled, parallel, stopped = false) {
  const owned = await setup(h, enabled, parallel),
    socket = await connect(h, owned),
    sessionId = await startSession(socket);
  if (stopped) owned.runtime.stop();
  const before = snapshot(owned.store);
  socket.request("s6-refused-before-root", "session/send", {
    sessionId,
    text: description,
    intent: "parallel",
    submissionId: ids[0],
  });
  const reply = await receive(socket, "s6-refused-before-root");
  assert.ok(reply.error);
  assert.equal(
    socket.frames.some((value) => value.method === "session/taskAccepted"),
    false,
  );
  assert.deepEqual(snapshot(owned.store), before);
  assert.equal(h.budgetWire.requests.length, 0);
  socket.destroy();
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

async function initializationFailure(h) {
  const owned = await setup(h),
    socket = await connect(h, owned),
    sessionId = await startSession(socket);
  const injected = new h.BusStorageError(new Error("Owned S6 original budget init EIO")),
    append = owned.bus.appendEvidence;
  let original,
    attempts = 0;
  owned.bus.appendEvidence = function (id, text, ...rest) {
    let fact;
    try {
      fact = JSON.parse(text);
    } catch {
      return append.call(this, id, text, ...rest);
    }
    if (fact.source === "root-token-budget" && fact.kind === "init") {
      attempts++;
      original = {
        id,
        owner: owned.runtime.sessions.captureTask(id),
        task: plain(owned.store.getProjection("task", id).value),
        execution: plain(owned.bus.executionSnapshot(id)),
      };
      assert.ok(original.owner);
      assert.equal(original.owner.identity.generation, undefined);
      throw injected;
    }
    return append.call(this, id, text, ...rest);
  };
  socket.request("s6-init-failed", "session/send", {
    sessionId,
    text: description,
    intent: "parallel",
    submissionId: ids[0],
  });
  const failed = await receive(socket, "s6-init-failed");
  assert.ok(failed.error);
  const early = socket.frames.find((value) => value.method === "session/taskAccepted").params;
  assert.deepEqual(plain(failed.error.data.receipt), early);
  assert.equal(early.taskId, original.id);
  const physical = await original.owner.done;
  assert.equal(physical.agentId, original.owner.identity.agentId);
  assert.equal(physical.generation, undefined);
  assert.equal(original.execution.lease, undefined);
  assert.equal(original.task.nextGeneration, 0);
  assert.equal(original.task.status, "pending");
  assert.equal(h.budgetWire.requests.length, 0);
  assert.equal(attempts, 1);
  const closed = await outcome(owned.factory.close());
  assert.equal(closed.ok, true);
  const observation = owned.runtime.schedulerObservation();
  assert.equal(observation.failed, true);
  assert.equal(observation.stopped, true);
  assert.ok(observation.failure.includes(injected.message));
  assert.ok(failed.error.message.includes(injected.message));
  assert.deepEqual(plain(await original.owner.done), plain(physical));
  assert.equal(
    h.state.storeConnections[0].isOpen,
    false,
    "Zero-resource fatal shutdown uses original confirmed close",
  );
  const cold = (await h.taskStore({ observeOnly: true })).store;
  assert.deepEqual(plain(cold.getProjection("task", original.id).value), original.task);
  assert.equal(
    cold.getProjection("task", original.id).value.sessionSubmission.submissionId,
    early.submissionId,
  );
  cold.close();
  owned.bus.appendEvidence = append;
  socket.destroy();
  h.budgetWire.assertSettled();
}

test("DDD21 S6 A: real Session parallel submission owns early durable receipts, duplicate FIFO and disconnect recovery", async () => {
  await using(actualSubmission, isolation);
  await using((h) => submissionRejected(h, false, 3), isolation);
  await using((h) => submissionRejected(h, true, 0), isolation);
  await using((h) => submissionRejected(h, true, 3, true), isolation);
  await using(initializationFailure, isolation);
});

function originalIntent(parentId, lease) {
  return {
    version: 1,
    intentId: ids[0],
    parentTaskId: parentId,
    parentAgentId: lease.agentId,
    parentGeneration: lease.generation,
    task: description,
    caste: "scout",
    kind: "review",
    turns: 1,
    workspaceRoot,
    files: [],
    writeDomain: {
      root: { path: workspaceRoot, physical: workspaceRoot, key: workspaceRoot },
      kind: "read-only",
      targets: [],
    },
    permissionCeiling: "plan",
  };
}
const coldObservation = () => ({ source: "cold-unknown", observedAt: 1000, owned: false });
function historicalQuery(u, owned, store = owned.store, bus) {
  return new u.TaskQuery(
    new u.TaskQuerySource({
      store,
      ...(bus === undefined ? {} : { bus }),
      scheduler: () => owned.runtime.schedulerObservation(),
      live: coldObservation,
    }),
  );
}
async function records(query, taskId, firstCursor, throughSeq) {
  let cursor = firstCursor,
    pages = 0;
  const data = [];
  do {
    assert.ok(++pages <= 48, "Explicit finite pages, never an unbounded historical download");
    const page = await query.evidence(
      { taskId, ...(cursor === undefined ? {} : { cursor }), limit: 2 },
      "s6-read-" + pages,
    );
    assert.equal(page.status, "found");
    if (throughSeq !== undefined) assert.equal(page.throughSeq, throughSeq);
    data.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return data;
}
function mergedRecords(data) {
  const result = new Map();
  for (const record of data) {
    const key = [record.journalSeq, record.factIndex, record.source].join(":");
    const previous = result.get(key);
    assert.equal(record.offset, previous?.endOffset ?? 0);
    result.set(key, { ...plain(record), text: (previous?.text ?? "") + record.text });
  }
  return [...result.values()];
}

async function fixedHistoricalPrefix(h) {
  const owned = await setup(h),
    u = await h.taskQueryUnits(),
    schema = await h.delegationUnits();
  const parent = owned.bus.submit({ title: "原 root 的完整有效依赖、旧失败与查询水位" }),
    lease = owned.bus.claim(parent.id, "s6-original-parent");
  const [old, sibling] = owned.bus.decompose(parent.id, lease.agentId, lease.generation, [
    {
      title: description,
      acceptance: "完整原验收",
      originalDelegation: originalIntent(parent.id, lease),
    },
    { title: "原无新委派元数据的直属兄弟" },
  ]);
  const childLease = owned.bus.claim(old.id, "s6-original-child");
  owned.bus.fail(
    old.id,
    childLease.agentId,
    childLease.generation,
    "完整原失败，不以当前 attempt 覆盖历史",
  );
  const originalFailed = plain(owned.store.getProjection("task", old.id).value);
  // Actual kernel typed provenance for a cold display fixture. This is not API physical-retirement acceptance.
  owned.bus.retireDelegation(old.id, childLease.agentId, childLease.generation);
  const fresh = owned.bus.retryChild(parent.id, lease.agentId, lease.generation, {
    failedTaskId: old.id,
    decisionId: ids[1],
    reason: "保留原只读失败和完整原目标。",
    methodChange: "改按原完整来源逐项比对差异并解释未知，不重复失败请求。",
  });
  assert.equal(fresh.kind, "accepted");
  owned.budget.initialize(parent.id);
  const scope = owned.budget.scope(fresh.task.id, "task"),
    bound = await owned.factory.swarm.modelClient.bind("fixture", scope);
  const settled = scope.reserve(bound, { inputEstimate: 10, outputLimit: 32, hosted: false });
  settled.settle(10, 7, { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 });
  const unknown = scope.reserve(bound, { inputEstimate: 4, outputLimit: 16, hosted: false });
  unknown.unknown("response-incomplete", { prompt_tokens: 2 });
  const unfinished = scope.reserve(bound, { inputEstimate: 3, outputLimit: 8, hosted: false });
  const hostDecision = {
    version: 1,
    source: "subtask-schedule",
    decision: "queue",
    reason: "原有限来源输入",
    fileScope: { checked: true },
    rawStimulus: 5,
    waitIncrement: 0,
    stimulus: 5,
    threshold: 6,
    thresholdSource: "stored",
    concentrations: { trail: 0 },
    alarmPause: false,
    capacity: 4,
    runningSubAnts: 1,
    budget: {
      snapshot: plain(owned.budget.peek(parent.id)),
      requirement: { minimum: 1038 },
      decision: "queue",
      reason: "活动票占用",
    },
  };
  // A bounded host evidence input exercises the actual decision projection; no fake scheduler computation.
  owned.bus.appendEvidence(parent.id, JSON.stringify(hostDecision));
  const before = snapshot(owned.store),
    beforeOwner = plain(owned.budget.peek(parent.id)),
    io = plain(h.schedulerIO.events),
    owners = h.state.budgetOwners.length;
  const status = owned.queries.status("s6-status-pure");
  assert.equal(status.enabled, true);
  assert.equal(status.threshold.loaded, false);
  const first = await owned.queries.inspect({ taskId: parent.id, limit: 1 }, "s6-prefix-first");
  assert.equal(first.children.length, 1);
  assert.equal(first.children[0].id, old.id);
  assert.equal(first.children[0].effective, false);
  assert.equal(first.children[0].status, "failed");
  assert.equal(first.children[0].dependencyPosition, 0);
  assert.equal(first.childrenComplete, false);
  assert.deepEqual(plain(first.effectiveDependencies), [fresh.task.id, sibling.id]);
  assert.equal(first.budget.state, "historical");
  assert.equal(first.budget.confirmedTokens, 17);
  assert.equal(first.budget.unknownReserved, 1048);
  assert.equal(first.budget.historicalUnsettledReserved, 1038);
  assert.equal(first.live.source, "cold-unknown");
  assert.equal(first.live.returned, undefined);
  for (const category of ["queue", "file", "threshold", "budget"])
    assert.equal(first.latestDecisions.find((value) => value.category === category).state, "known");
  const oldCard = await owned.queries.inspect({ taskId: old.id }, "s6-old-full");
  const fixedRecords = await records(
    owned.queries,
    old.id,
    oldCard.fullTaskCursor,
    first.throughSeq,
  );
  const fixedOld = JSON.parse(mergedRecords(fixedRecords)[0].text);
  assert.deepEqual(fixedOld, originalFailed);
  assert.deepEqual(snapshot(owned.store), before);
  assert.deepEqual(plain(owned.budget.peek(parent.id)), beforeOwner);
  assert.deepEqual(plain(h.schedulerIO.events), io);
  assert.equal(h.state.budgetOwners.length, owners);
  const prefixCursor = first.nextCursor;
  const laterLease = owned.bus.claim(fresh.task.id, "s6-later-child");
  owned.bus.fail(
    fresh.task.id,
    laterLease.agentId,
    laterLease.generation,
    "此失败仅在后续水位可见",
  );
  owned.bus.appendEvidence(parent.id, "AFTER_FIXED_PREFIX_MUST_NOT_LEAK");
  unfinished.unknown("cancelled");
  const current = snapshot(owned.store),
    currentOwner = plain(owned.budget.peek(parent.id));
  const coldStore = (await h.taskStore({ observeOnly: true })).store;
  schema.verifyTaskStore(coldStore);
  const cold = historicalQuery(u, owned, coldStore);
  const page2 = await cold.inspect(
    { taskId: parent.id, cursor: prefixCursor, limit: 1 },
    "s6-prefix-second",
  );
  assert.equal(page2.throughSeq, first.throughSeq);
  assert.equal(page2.children[0].id, sibling.id);
  const page3 = await cold.inspect(
    { taskId: parent.id, cursor: page2.nextCursor, limit: 1 },
    "s6-prefix-third",
  );
  assert.equal(page3.throughSeq, first.throughSeq);
  assert.equal(page3.children[0].id, fresh.task.id);
  assert.equal(page3.children[0].attempt, 1);
  assert.equal(page3.children[0].logicalTaskId, old.id);
  assert.equal(page3.children[0].status, "pending");
  assert.equal(page3.children[0].effective, true);
  assert.equal(page3.childrenComplete, true);
  assert.equal(page3.budget.historicalUnsettledReserved, 1038);
  const rootFull = await cold.evidence(
    { taskId: parent.id, cursor: first.fullTaskCursor, limit: 50 },
    "s6-fixed-root-card",
  );
  assert.equal(rootFull.throughSeq, first.throughSeq);
  assert.equal(rootFull.data[0].text.includes("AFTER_FIXED_PREFIX_MUST_NOT_LEAK"), false);
  const now = await cold.inspect({ taskId: fresh.task.id }, "s6-current-failed");
  assert.equal(now.task.status, "failed");
  assert.equal(now.budget.historicalUnsettledReserved, 0);
  const all = mergedRecords(await records(cold, parent.id));
  assert.ok(
    all.some((value) => value.source === "task.delegationRetired" && value.ownerTaskId === old.id),
  );
  assert.ok(
    all.some(
      (value) =>
        value.source === "task.create" &&
        JSON.parse(value.text).task.retryAttempt?.decisionId === ids[1],
    ),
  );
  assert.deepEqual(snapshot(coldStore), current);
  assert.deepEqual(snapshot(owned.store), current);
  assert.deepEqual(plain(owned.budget.peek(parent.id)), currentOwner);
  assert.deepEqual(plain(owned.store.getProjection("task", old.id).value), originalFailed);
  assert.equal(h.state.modelCalls + h.state.streamCalls, 0);
  assert.equal(h.budgetWire.requests.length, 0);
  const siblingLease = owned.bus.claim(sibling.id, "s6-original-sibling");
  owned.bus.fail(
    sibling.id,
    siblingLease.agentId,
    siblingLease.generation,
    "旧无新元数据失败来源仍如实保留",
  );
  owned.bus.abandonChild(parent.id, lease.agentId, lease.generation, {
    failedTaskId: sibling.id,
    decisionId: ids[2],
    reason: "明确放弃这个当前必要旧子任务，保留原失败与决定。",
  });
  const typed = mergedRecords(await records(cold, parent.id));
  assert.ok(
    typed.some(
      (value) => value.source === "task.childDecision" && value.ownerTaskId === sibling.id,
    ),
  );
  owned.bus.cancel(parent.id, "有限查询正常体收束原父，无 API 物理 owner 声称");
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

async function uninitializedAndCorruptBudget(h) {
  const owned = await setup(h),
    u = await h.taskQueryUnits(),
    cold = historicalQuery(u, owned);
  const legacy = owned.bus.submit({ title: "旧 root，生效前用量未知" }),
    before = snapshot(owned.store);
  const unseen = await cold.inspect({ taskId: legacy.id }, "s6-uninitialized");
  assert.deepEqual(plain(unseen.budget), {
    state: "uninitialized",
    rootId: legacy.id,
    source: "root-token-budget",
    version: 1,
  });
  assert.equal(owned.budget.peek(legacy.id), undefined);
  assert.deepEqual(snapshot(owned.store), before);
  const scope = owned.budget.scope(legacy.id, "task");
  const bound = await owned.factory.swarm.modelClient.bind("fixture", scope);
  const ticket = scope.reserve(bound, { inputEstimate: 1, outputLimit: 2, hosted: false });
  ticket.unknown("transport-failed");
  const start = await cold.inspect({ taskId: legacy.id }, "s6-legacy-start");
  assert.equal(start.budget.coverage, "legacy-unmeasured");
  assert.equal(start.budget.confirmedTokens, 0);
  assert.equal(start.budget.unknownReserved, 1028);
  assert.ok(Number.isSafeInteger(start.budget.effectiveAt));
  const association = {
    version: 1,
    submissionId: ids[3],
    sessionId: "original-kernel-session",
    kind: "parallel",
    requestFingerprint: "a".repeat(64),
  };
  const created = owned.bus.acceptSessionSubmission({
    title: "原全局 UUID 关联的 cold 定位",
    sessionSubmission: association,
  });
  assert.equal(created.created, true);
  const durableAt = snapshot(owned.store),
    duplicated = owned.bus.acceptSessionSubmission({
      title: "原全局 UUID 关联的 cold 定位",
      sessionSubmission: association,
    });
  assert.equal(duplicated.created, false);
  assert.equal(duplicated.task.id, created.task.id);
  assert.throws(() =>
    owned.bus.acceptSessionSubmission({
      title: "异现场不能占旧 UUID",
      sessionSubmission: { ...association, sessionId: "different-session" },
    }),
  );
  const duplicateCard = {
    ...plain(owned.store.getProjection("task", created.task.id).value),
    id: "another-root",
    rootTaskId: "another-root",
  };
  assert.throws(() =>
    owned.store.append({
      command: "task.submit",
      recordedAt: 1000,
      facts: [{ kind: "task.create", task: duplicateCard }],
      events: [],
    }),
  );
  assert.deepEqual(snapshot(owned.store), durableAt);
  const reopened = (await h.taskStore({ observeOnly: true })).store,
    actualCold = historicalQuery(u, owned, reopened);
  (await h.delegationUnits()).verifyTaskStore(reopened);
  const located = await actualCold.inspect({ submissionId: ids[3] }, "s6-global-cold-uuid");
  assert.equal(located.task.id, created.task.id);
  await assert.rejects(
    actualCold.inspect(
      { submissionId: ids[3], sessionId: "different-session" },
      "s6-cold-wrong-session",
    ),
  );
  assert.deepEqual(snapshot(reopened), durableAt);
  const broken = owned.bus.submit({ title: "坏现代预算仍须明确失败" });
  owned.bus.appendEvidence(
    broken.id,
    '{"source":"root-token-budget","kind":"reserve","version":1}',
  );
  const malformedAt = snapshot(owned.store);
  await assert.rejects(cold.inspect({ taskId: broken.id }, "s6-bad-modern-budget"));
  assert.deepEqual(snapshot(owned.store), malformedAt);
  assert.equal(owned.budget.peek(broken.id), undefined);
  assert.equal(h.budgetWire.requests.length, 0);
  assert.equal(h.state.budgetOwners.length, 1);
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

test("DDD21 S6 B: original fixed journal prefix preserves failed attempts, typed provenance and pure budget states", async () => {
  await using(fixedHistoricalPrefix, isolation);
  await using(uninitializedAndCorruptBudget, isolation);
});

const encodeCursor = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
function boundary(text, offset) {
  const before = text.charCodeAt(offset - 1),
    after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}
async function framedEvidence(h) {
  const owned = await setup(h),
    u = await h.taskQueryUnits(),
    observed = [];
  const socket = await connect(h, owned, (frame) => {
    const response = JSON.parse(frame);
    if (typeof response.id === "string" && response.id.startsWith("片")) {
      assert.ok(
        Buffer.byteLength(frame, "utf8") <= 32 * 1024,
        "Actual serialized JSON/LF/id/cursor fits inside unchanged framing",
      );
      observed.push({ id: response.id, bytes: Buffer.byteLength(frame, "utf8") });
    }
  });
  const title = '完整中文🪺标题\n引用\\"'.repeat(600),
    acceptance = "完整验收🪺而不是8K预览\n".repeat(900);
  const root = owned.bus.submit({ title, acceptance });
  const secrets = [
    "owned-user",
    "owned-password",
    "owned-query-token",
    "owned-header-credential",
    "sk-ownedsecret1234567890123456",
    "ownedcrossfragment",
  ];
  const original =
    '中文🪺引用"反斜杠\\与换行\n'.repeat(1800) +
    " https://owned-user:owned-password@memory.invalid/path?token=owned-query-token&keep=1 " +
    "Authorization: Bearer owned-header-credential\n" +
    "sk-ownedsecret1234567890123456 " +
    "sk-" +
    "ownedcrossfragment".repeat(2300) +
    "\n" +
    '尾部中文🪺"\\\n'.repeat(1600);
  assert.ok(Buffer.byteLength(original, "utf8") > 32 * 1024);
  owned.bus.appendEvidence(root.id, original);
  const originalAt = snapshot(owned.store),
    inspect = await rpc(socket, "s6-long-card-preview", "task/inspect", { taskId: root.id });
  assert.equal(inspect.status, "found");
  assert.ok(inspect.task.titlePreview.length <= 1024);
  assert.ok(inspect.task.acceptancePreview.length <= 1024);
  assert.equal(inspect.task.titlePreview === title, false);
  const expected = u.redactEventText(original),
    fragments = [],
    pages = [];
  const requestId = (index) => ("片" + index + '🪺中文"\\\n'.repeat(25)).padEnd(256, "x");
  let cursor,
    pageIndex = 0;
  do {
    assert.ok(++pageIndex <= 32);
    const page = await rpc(socket, requestId(pageIndex), "task/evidence", {
      taskId: root.id,
      limit: 1,
      ...(cursor === undefined ? {} : { cursor }),
    });
    assert.equal(page.status, "found");
    assert.equal(page.throughSeq, inspect.throughSeq);
    pages.push(page);
    for (const record of page.data) {
      assert.ok(boundary(record.text, 0) && boundary(record.text, record.text.length));
      assert.equal(
        /^[\udc00-\udfff]|[\ud800-\udbff]$/u.test(record.text),
        false,
        "Never split one Unicode code point",
      );
      for (const secret of secrets)
        assert.equal(
          record.text.includes(secret),
          false,
          "Whole-record redaction precedes each fragment",
        );
      if (record.source === "appendEvidence") fragments.push(record);
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  assert.ok(fragments.length > 1);
  assert.ok(observed.length > 1);
  const reconstructed = mergedRecords(fragments)[0];
  assert.equal(reconstructed.text, expected);
  assert.equal(reconstructed.fragmentComplete, true);
  assert.equal(reconstructed.complete, true);
  assert.equal(reconstructed.version, 1);
  assert.ok(reconstructed.text.includes("[REDACTED_SECRET]"));
  const full = mergedRecords(
    await records(owned.queries, root.id, inspect.fullTaskCursor, inspect.throughSeq),
  );
  assert.equal(full.length, 1);
  assert.equal(full[0].source, "task-projection");
  const actualCard = JSON.parse(full[0].text);
  assert.equal(actualCard.title, title);
  assert.equal(actualCard.acceptance, acceptance);
  assert.ok(actualCard.acceptanceEvidence.length <= 8000);
  const lastPage = pages.at(-1),
    lastRecord = lastPage.data.at(-1);
  const terminal = encodeCursor({
    version: 1,
    projectionVersion: 1,
    scope: "evidence",
    taskId: root.id,
    rootId: root.id,
    throughSeq: lastPage.throughSeq,
    fingerprint: lastPage.fingerprint,
    journalSeq: lastRecord.journalSeq,
    factIndex: lastRecord.factIndex,
    recordSource: lastRecord.source,
    recordDigest: lastRecord.recordDigest,
    offset: lastRecord.recordLength,
  });
  const empty = await rpc(socket, "s6-empty-terminal", "task/evidence", {
    taskId: root.id,
    cursor: terminal,
  });
  assert.equal(empty.status, "found");
  assert.equal(empty.data.length, 0);
  assert.equal(empty.completePage, true);
  assert.equal(empty.throughSeq, inspect.throughSeq);
  assert.equal(empty.fingerprint, inspect.fingerprint);
  const decoded = plain(u.decodeTaskQueryCursor(inspect.fullTaskCursor));
  const invalid = [
    "%%%",
    encodeCursor({ ...decoded, version: 2 }),
    encodeCursor({ ...decoded, rootId: "foreign-root" }),
    encodeCursor({ ...decoded, throughSeq: inspect.throughSeq + 100 }),
    encodeCursor({ ...decoded, fingerprint: "0".repeat(64) }),
    encodeCursor({ ...decoded, recordDigest: "0".repeat(64) }),
    encodeCursor({ ...decoded, recordSource: "unknown-source" }),
    encodeCursor({ ...decoded, offset: full[0].recordLength + 1 }),
    encodeCursor({ ...decoded, offset: full[0].text.indexOf("🪺") + 1 }),
  ];
  for (const [index, bad] of invalid.entries()) {
    socket.request("s6-invalid-cursor-" + index, "task/evidence", { taskId: root.id, cursor: bad });
    assert.equal((await receive(socket, "s6-invalid-cursor-" + index)).error.code, -32602);
  }
  socket.request("x".repeat(257), "task/inspect", { taskId: root.id });
  assert.equal((await receive(socket, "x".repeat(257))).error.code, -32602);
  const controller = new AbortController();
  controller.abort(new Error("Cancel only this observer"));
  await assert.rejects(
    owned.queries.evidence({ taskId: root.id }, "s6-observer-cancel", controller.signal),
  );
  assert.equal(owned.bus.executionSnapshot(root.id).execution?.cancel, undefined);
  assert.deepEqual(snapshot(owned.store), originalAt);
  assert.equal(owned.budget.peek(root.id), undefined);
  socket.destroy();
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

async function legacyAndUnsupported(h) {
  const owned = await setup(h),
    u = await h.taskQueryUnits();
  const id = "legacy-original-root",
    card = {
      id,
      rootTaskId: id,
      title: "历史创建只有原 legacySnapshot",
      acceptance: "原历史验收",
      acceptanceEvidence: "旧来源中文🪺并不等于完整 journal evidence",
      status: "failed",
      failure: "保留完整旧失败",
      dependencies: [],
      acceptanceMet: false,
      createdAt: 1000,
      updatedAt: 1000,
      nextGeneration: 0,
    };
  // Bounded original legacy journal input, not an invented retirement or modern budget producer.
  owned.store.append({
    command: "task.submit",
    recordedAt: 1000,
    facts: [{ kind: "task.create", task: card }],
    events: [],
  });
  const query = historicalQuery(u, owned),
    before = snapshot(owned.store);
  const result = await query.inspect({ taskId: id }, "s6-legacy-source");
  assert.equal(result.task.status, "failed");
  assert.equal(result.budget.state, "uninitialized");
  const legacy = mergedRecords(await records(query, id));
  assert.ok(
    legacy.some(
      (value) =>
        value.source === "legacySnapshot" &&
        value.version === 0 &&
        value.complete === false &&
        value.text === card.acceptanceEvidence,
    ),
  );
  const absent = await query.inspect({ submissionId: ids[3] }, "s6-absent-submission-no-session");
  assert.equal(absent.status, "not-found");
  assert.equal(absent.throughSeq, before.watermarks.lastJournalSeq);
  assert.match(absent.reason, /队列|重发/);
  const unsupported = new u.TaskQuery(
    new u.TaskQuerySource({
      bus: h.bus,
      scheduler: () => owned.runtime.schedulerObservation(),
      live: coldObservation,
    }),
  );
  const preview = h.bus.submit({ title: "纯 Bus 如实有限预览，不能伪造完整存储" });
  h.bus.appendEvidence(preview.id, "原有限预览事实");
  const socket = await h.connection(
    undefined,
    undefined,
    { ...owned.factory.swarm, taskQueries: unsupported },
    { skipInitialize: true },
  );
  socket.request("s6-unsupported-init", "daemon/initialize", { protocolVersion: "0.6" });
  assert.equal((await receive(socket, "s6-unsupported-init")).error, undefined);
  const noStore = await rpc(socket, "s6-no-store-inspect", "task/inspect", { taskId: preview.id });
  assert.equal(noStore.status, "unsupported");
  assert.equal(noStore.source, "unavailable");
  assert.equal(noStore.available.source, "bus-current-preview");
  assert.equal(noStore.available.consistentHistory, false);
  assert.equal(noStore.available.evidencePageComplete, false);
  assert.equal(noStore.throughSeq, undefined);
  const noHistory = await rpc(socket, "s6-no-store-evidence", "task/evidence", {
    taskId: preview.id,
  });
  assert.equal(noHistory.status, "unsupported");
  assert.equal(noHistory.throughSeq, undefined);
  assert.deepEqual(snapshot(owned.store), before);
  assert.equal(h.state.budgetOwners.length, 1);
  assert.equal(h.budgetWire.requests.length, 0);
  socket.destroy();
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

test("DDD21 S6 C: actual bounded framing redacts whole Unicode records and retains explicit source/cursor failures", async () => {
  await using(framedEvidence, isolation);
  await using(legacyAndUnsupported, isolation);
});

async function mountedSchedulerRoot(t, h) {
  const owned = await setup(h),
    gate = h.gate(),
    resumedGate = h.gate();
  let firstSession;
  const { withSchedulerRoot } = await import("./scheduler-root-profile.mjs");
  h.budgetWire.plans.push(
    {
      url,
      wait: gate.wait,
      chunks: stream("Owned S6 Root answer"),
      observe(request) {
        assert.ok(
          request.body.messages.some(
            (value) => value.role === "user" && value.content === description,
          ),
        );
      },
    },
    { url, wait: resumedGate.wait, chunks: stream("Owned S6 restored Root answer") },
  );
  await withSchedulerRoot(t, h, owned, workspaceRoot, async ({ mount }) => {
    await mount("first", async (ctx) => {
      ctx.hold("model/list");
      await ctx.wait(
        () =>
          ctx.held.some((value) => value.method === "model/list") &&
          ctx.daemon?.state.status === "connected",
      );
      assert.equal(
        ctx.daemon.state.sessionId,
        undefined,
        "First Root /task is tested before bootstrap has created a Session",
      );
      await ctx.type("/task " + description);
      await ctx.key("", { return: true });
      await ctx.wait(
        () =>
          ctx.responses.some((value) => value.method === "session/taskAccepted") &&
          h.budgetWire.requests.length === 1,
      );
      const receipt = ctx.responses.find((value) => value.method === "session/taskAccepted").params;
      firstSession = receipt.sessionId;
      const sent = ctx.requests.find((value) => value.method === "session/send");
      assert.equal(sent.params.intent, "parallel");
      assert.equal(sent.params.text, description);
      assert.equal(sent.params.submissionId, receipt.submissionId);
      assert.equal(receipt.taskId, receipt.rootTaskId);
      assert.equal(ctx.daemon.state.sessionId, receipt.sessionId);
      const original = owned.runtime.sessions.captureTask(receipt.taskId);
      assert.ok(original);
      await ctx.frame(
        "early-owned-receipt",
        ["已受理", receipt.taskId, receipt.rootTaskId, receipt.submissionId],
        ["任务已完成"],
      );
      ctx.release("model/list");
      await ctx.wait(() => ctx.daemon.state.model === "fixture");
      assert.equal(ctx.requests.filter((value) => value.method === "session/start").length, 1);
      assert.equal(
        ctx.daemon.state.sessionId,
        receipt.sessionId,
        "Late model information cannot replace the first /task Session",
      );
      await ctx.key("a", { ctrl: true });
      await ctx.wait(
        () =>
          ctx.daemon.swarm.loaded &&
          ctx.daemon.swarm.tasks.some((value) => value.id === receipt.taskId),
      );
      await ctx.key("", { tab: true });
      await ctx.key("", { home: true });
      assert.equal(ctx.panel.props.swarmView, "matrix");
      const receiptRow = ctx.daemon.swarm.tasks.findIndex((value) => value.id === receipt.taskId);
      assert.ok(
        receiptRow >= 0 && receiptRow < 32,
        "Original matrix includes the receipt task after its seed cards",
      );
      for (let row = 0; row < receiptRow; row++) await ctx.key("", { downArrow: true });
      assert.equal(ctx.panel.props.swarmSelectedId, receipt.taskId);
      await ctx.key("", { return: true });
      await ctx.wait(() => ctx.panel.props.taskQuery?.phase === "ready");
      assert.equal(
        ctx.panel.props.taskQuery.inspection.task.id,
        receipt.taskId,
        "Actual Root matrix Enter reads the selected same task",
      );
      await ctx.frame("live-signal-separate", [
        receipt.taskId,
        "中断信号（实时观察）",
        "不能据此判断已停止",
      ]);
      await ctx.key("", { escape: true });
      await ctx.key("", { escape: true });
      gate.release();
      await original.done;
      await ctx.wait(() => !ctx.daemon.state.busy && ctx.text().includes("Owned S6 Root answer"));
      assert.equal(ctx.daemon.state.sessionId, receipt.sessionId);
      assert.equal(ctx.requests.filter((value) => value.method === "session/start").length, 1);
      await ctx.frame("original-answer-retained", ["Owned S6 Root answer"]);

      // Bounded real Bus/store view input. These cards never acquire API physical owner proof.
      const parent = owned.bus.submit({
        title: "完整中文🪺任务字段".repeat(160),
        acceptance: "保留原完整验收要求".repeat(120),
      });
      owned.budget.initialize(parent.id);
      const lease = owned.bus.claim(parent.id, "s6-ink-kernel-view");
      const children = owned.bus.decompose(
        parent.id,
        lease.agentId,
        lease.generation,
        Array.from({ length: 11 }, (_, index) => ({
          title: "原逻辑子任务 " + index,
          acceptance: "仅读取原卡和水位",
        })),
      );
      const oldLease = owned.bus.claim(children[0].id, "s6-ink-old-failed");
      owned.bus.fail(
        children[0].id,
        oldLease.agentId,
        oldLease.generation,
        "原失败不能以物理缺席伪造完成".repeat(100),
      );
      owned.bus.appendEvidence(
        parent.id,
        JSON.stringify({
          version: 1,
          source: "subtask-schedule",
          decision: "queue",
          reason: "原有界完整事实显示输入",
          fileScope: { checked: true, conflict: null },
          rawStimulus: 5,
          waitIncrement: 0,
          stimulus: 5,
          threshold: 6,
          thresholdSource: "stored",
          concentrations: { trail: 0 },
          capacity: 4,
          runningSubAnts: 0,
          budget: {
            snapshot: plain(owned.budget.peek(parent.id)),
            requirement: { requiredTokens: 1038 },
            decision: "queue",
            reason: "有界显示输入，未执行任何子模型",
          },
        }),
      );
      await ctx.type("/ants " + parent.id);
      await ctx.key("", { return: true });
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.inspection?.task.id === parent.id,
      );
      const first = plain(ctx.panel.props.taskQuery.inspection),
        firstThrough = first.throughSeq;
      assert.equal(first.children.length, 10);
      assert.ok(first.nextCursor);
      await ctx.frame("actual-query-summary", [
        "原任务只读查询",
        parent.id,
        "历史水位 " + firstThrough,
        "额度 1000000",
      ]);
      const late = owned.bus.submit({ title: "翻页期间后来提交，不能偷换之前水位" });
      owned.bus.appendEvidence(parent.id, "S6_LATER_PREFIX_VISIBLE_ONLY_AFTER_EXPLICIT_REFRESH");
      const queryReads = () =>
        ctx.requests.filter((value) => value.method === "task/inspect").length;
      await ctx.key("n");
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.inspection?.children[0]?.id === children[10].id,
      );
      assert.equal(ctx.panel.props.taskQuery.inspection.throughSeq, firstThrough);
      const beforeBack = queryReads();
      await ctx.key("p");
      await ctx.wait(
        () => ctx.panel.props.taskQuery.inspection?.children[0]?.id === children[0].id,
      );
      assert.deepEqual(plain(ctx.panel.props.taskQuery.inspection), first);
      assert.equal(queryReads(), beforeBack);
      await ctx.key("n");
      await ctx.wait(
        () => ctx.panel.props.taskQuery.inspection?.children[0]?.id === children[10].id,
      );
      const beforeHome = queryReads();
      await ctx.key("", { home: true });
      assert.deepEqual(plain(ctx.panel.props.taskQuery.inspection), first);
      assert.equal(queryReads(), beforeHome);
      await ctx.frame("back-home-fixed-prefix", ["历史水位 " + firstThrough]);
      await ctx.key("r");
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.inspection?.throughSeq > firstThrough,
      );
      const refreshed = ctx.panel.props.taskQuery.inspection.throughSeq;
      await ctx.key("f");
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.mode === "fields",
      );
      const complete = JSON.parse(
        ctx.panel.props.taskQuery.evidence.data.map((value) => value.text).join(""),
      );
      assert.equal(complete.title, parent.title);
      assert.equal(complete.acceptance, parent.acceptance);
      assert.equal(ctx.panel.props.taskQuery.evidence.throughSeq, refreshed);
      await ctx.frame("full-fields", ["完整授权且已脱敏内容", "task-projection"]);
      await ctx.key("e");
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.mode === "evidence",
      );
      const evidenceFirst = plain(ctx.panel.props.taskQuery.evidence);
      assert.ok(evidenceFirst.nextCursor);
      await ctx.key("n");
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.evidence?.data[0]?.journalSeq !==
            evidenceFirst.data[0].journalSeq,
      );
      const beforeEvidenceBack = ctx.requests.filter(
        (value) => value.method === "task/evidence",
      ).length;
      await ctx.key("p");
      assert.deepEqual(plain(ctx.panel.props.taskQuery.evidence), evidenceFirst);
      assert.equal(
        ctx.requests.filter((value) => value.method === "task/evidence").length,
        beforeEvidenceBack,
      );
      for (const key of ["1", "2", "3", "4"]) {
        await ctx.key(key);
        await ctx.wait(
          () =>
            ctx.panel.props.taskQuery?.phase === "ready" &&
            ctx.panel.props.taskQuery.mode === "decision",
        );
        assert.ok(
          ctx.panel.props.taskQuery.evidence.data.some((value) =>
            value.text.includes('"source":"subtask-schedule"'),
          ),
        );
      }
      await ctx.frame("full-decision", ["subtask-schedule"]);
      await ctx.key("", { downArrow: true });
      await ctx.key("", { upArrow: true });
      await ctx.key("", { home: true });
      await ctx.resize(80);
      await ctx.frame("narrow-whole-id", ["原任务只读查询"]);
      await ctx.resize(160);
      await ctx.key("", { escape: true });
      await ctx.key("", { escape: true });
      await ctx.type("/ants --submission 99999999-9999-4999-8999-999999999999");
      await ctx.key("", { return: true });
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.inspection?.status === "not-found",
      );
      await ctx.frame("independent-uuid-no-record", [
        "99999999-9999-4999-8999-999999999999",
        "不会自动重发",
      ]);
      await ctx.key("", { escape: true });
      await ctx.key("", { escape: true });
      await ctx.type("/ants " + parent.id);
      await ctx.key("", { return: true });
      await ctx.wait(
        () =>
          ctx.panel.props.taskQuery?.phase === "ready" &&
          ctx.panel.props.taskQuery.inspection?.task.id === parent.id,
      );
      const retained = plain(ctx.panel.props.taskQuery.inspection);
      owned.bus.cancel(parent.id, "有限显示树正常体已结束");
      owned.bus.cancel(late.id, "有限后来卡正常体已结束");
      ctx.drop();
      await ctx.wait(() => ctx.panel.props.taskQuery?.phase === "disconnected");
      assert.deepEqual(plain(ctx.panel.props.taskQuery.inspection), retained);
      await ctx.frame("disconnected-retains-page", [
        "连接已断开",
        "上次成功页",
        "历史水位 " + retained.throughSeq,
      ]);
    });
    await mount(
      "scene",
      async (ctx) => {
        ctx.hold("session/attach");
        await ctx.wait(() => ctx.held.some((value) => value.method === "session/attach"));
        assert.equal(ctx.daemon.state.sessionId, firstSession);
        assert.equal(ctx.requests.filter((value) => value.method === "session/resume").length, 1);
        assert.equal(ctx.requests.filter((value) => value.method === "session/start").length, 0);
        // Only the external attachment input is fixed; actual command, Composer and mounted daemon remain consumers.
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLcAAAAAASUVORK5CYII=";
        const submittedImage = { mime: "image/png", dataB64: png, label: "有限原附件.png" };
        const laterImage = { mime: "image/png", dataB64: png, label: "提交期间新添，必须保留.png" };
        let images = [submittedImage],
          messages = [];
        const composer = new ctx.Composer("/task " + description),
          composerRef = { current: composer };
        assert.equal(
          ctx.schedulerCommand({
            text: composer.text,
            daemon: ctx.daemon,
            panel: ctx.panel,
            composerRef,
            images: [submittedImage],
            setImages: (update) => {
              images = typeof update === "function" ? update(images) : update;
            },
            addMessage: (text, kind) => messages.push({ text, kind }),
          }),
          true,
        );
        images.push(laterImage);
        await ctx.flush();
        assert.equal(composer.text, "/task " + description);
        assert.deepEqual(messages, []);
        assert.equal(
          ctx.requests.some(
            (value) => value.method === "scheduler/status" || value.method === "session/send",
          ),
          false,
        );
        assert.equal(
          h.budgetWire.requests.length,
          1,
          "Actual first restore/attach must confirm before /task can dispatch",
        );
        ctx.release("session/attach");
        await ctx.wait(
          () =>
            ctx.responses.some((value) => value.method === "session/taskAccepted") &&
            h.budgetWire.requests.length === 2,
        );
        const resumedReceipt = ctx.responses.find(
          (value) => value.method === "session/taskAccepted",
        ).params;
        assert.equal(resumedReceipt.sessionId, firstSession);
        const resumedInput = ctx.requests.find((value) => value.method === "session/send").params;
        assert.deepEqual(resumedInput.images, [{ mime: "image/png", dataB64: png }]);
        assert.equal(resumedInput.text, description);
        assert.equal(resumedInput.intent, "parallel");
        assert.equal(composer.text, "");
        assert.deepEqual(messages, [{ text: description, kind: "user" }]);
        assert.deepEqual(images, [laterImage]);
        assert.equal(images[0], laterImage);
        const resumedOriginal = owned.runtime.sessions.captureTask(resumedReceipt.taskId);
        assert.ok(resumedOriginal);
        resumedGate.release();
        await resumedOriginal.done;
        await ctx.wait(
          () => !ctx.daemon.state.busy && ctx.text().includes("Owned S6 restored Root answer"),
        );
        await ctx.frame("resume-confirmed-task", ["Owned S6 restored Root answer"]);
        const initialSession = ctx.daemon.state.sessionId,
          beforeModels = h.budgetWire.requests.length;
        const stale = "/task 旧现场完整任务\n验收：现场变更后必须保留草稿，不能误发到新会话";
        ctx.hold("scheduler/status");
        await ctx.type(stale);
        await ctx.key("", { return: true });
        await ctx.wait(() => ctx.held.some((value) => value.method === "scheduler/status"));
        await ctx.daemon.newSession();
        await ctx.wait(
          () => ctx.daemon.state.sessionId !== initialSession && !ctx.daemon.state.busy,
        );
        const newSession = ctx.daemon.state.sessionId;
        ctx.release("scheduler/status");
        await ctx.wait(() => ctx.text().includes("未将旧任务提交到新现场"));
        assert.equal(ctx.requests.filter((value) => value.method === "session/send").length, 1);
        assert.equal(h.budgetWire.requests.length, beforeModels);
        await ctx.frame("changed-scene-keeps-draft", ["草稿已保留", "旧现场完整任务"]);
        ctx.dropSend = true;
        await ctx.key("", { return: true });
        await ctx.wait(
          () =>
            ctx.requests.filter((value) => value.method === "session/send").length === 2 &&
            ctx.text().includes("受理结果未知"),
        );
        const input = ctx.requests.filter((value) => value.method === "session/send").at(-1).params;
        assert.equal(input.sessionId, newSession);
        assert.equal(input.intent, "parallel");
        assert.equal(input.text, stale.slice("/task".length).trim());
        assert.match(input.submissionId, /^[0-9a-f-]{36}$/u);
        assert.equal(
          ctx.responses.filter((value) => value.method === "session/taskAccepted").length,
          1,
        );
        assert.equal(h.budgetWire.requests.length, beforeModels);
        await ctx.frame("unknown-full-uuid-query", [
          "受理结果未知",
          "/ants --submission " + input.submissionId,
          "不会自动重发",
        ]);
        for (let index = 0; index < 3; index++) await ctx.flush();
        assert.equal(
          ctx.requests.filter((value) => value.method === "session/send").length,
          2,
          "Disconnect cannot replay the attempted input",
        );
        assert.equal(h.budgetWire.requests.length, beforeModels);
        await ctx.type("/task 连接已关闭，完整多行描述\n验收：不得新建或自动重发");
        await ctx.key("", { return: true });
        await ctx.frame("closed-client-retains-draft", ["草稿已保留", "连接已关闭"]);
        assert.equal(ctx.requests.filter((value) => value.method === "session/send").length, 2);
        assert.equal(h.budgetWire.requests.length, beforeModels);
      },
      { continueLast: true },
    );
  });
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

test("DDD21 S6 D: actual Root and Ink own multiline first submission, fixed query pages and connection-scene feedback", async (t) => {
  await using((h) => mountedSchedulerRoot(t, h), { ...isolation, s6RootControllerRetention: true });
});
