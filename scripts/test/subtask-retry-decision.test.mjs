// S5 NEW A/B/C frozen against final consumers and pins. ROOT is the sole executor.
// No product branch or mock Bus: schema/replay exports, TaskStore and command consumers are real.
// External FS/config/model boundaries use the existing finite fixture. Native execution remains DENY.
import assert from "node:assert/strict";
import test from "node:test";
import * as path from "node:path";
import {
  using,
  plain,
  workspaceRoot,
  dir,
  until,
  receive,
  outcome,
  rawTaskRecords,
} from "./default-task-executor.test.mjs";

const intentId = "11111111-1111-4111-8111-111111111111";
const decisionId = "22222222-2222-4222-8222-222222222222";
const goal = "完整原始目标与完成标准：只读核对当前任务资料，保留全部已知失败与来源。\n".repeat(12);
const methodChange = "改用完整原事实核对，逐项解释差异，不重复原失败请求。";
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((value) => contains(value, target)));
function declaration(parentTaskId, parentAgentId, parentGeneration) {
  return {
    version: 1,
    intentId,
    parentTaskId,
    parentAgentId,
    parentGeneration,
    task: goal,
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
function card(id, title, status = "pending", extra = {}) {
  return {
    id,
    rootTaskId: "schema-parent",
    title,
    acceptance: "保留真实来源",
    status,
    dependencies: [],
    acceptanceMet: false,
    createdAt: 10,
    updatedAt: 10,
    nextGeneration: 0,
    ...extra,
  };
}
async function schemaReplay(h) {
  const u = await h.delegationUnits();
  const original = u.originalDelegationSchema.parse(
    declaration("schema-parent", "original-parent", 1),
  );
  assert.equal(original.task, goal);
  assert.ok(goal.length > 120);
  for (const mutation of [
    { turns: 1.5 },
    { caste: "worker" },
    { workspaceRoot: "other-root" },
    { grant: "must-not-inherit" },
  ])
    assert.equal(
      u.originalDelegationSchema.safeParse({ ...plain(original), ...mutation }).success,
      false,
    );
  const request = {
    version: 1,
    logicalTaskId: "schema-failed",
    previousTaskId: "schema-failed",
    ordinal: 1,
    decisionId,
    agentId: "original-parent",
    generation: 1,
    reason: "原模型请求明确失败且原事实保留。",
    methodChange,
  };
  const retry = u.retryAttemptSchema.parse({
    ...request,
    requestFingerprint: u.retryFingerprint(original, request),
  });
  for (const mutation of [
    { methodChange: undefined },
    { methodChange: "再试一次" },
    { ordinal: 2 },
    { reason: " ", methodChange: " " },
    { reason: "a".repeat(8192) },
  ])
    assert.equal(u.retryAttemptSchema.safeParse({ ...plain(retry), ...mutation }).success, false);
  const description = u.retryDescription(original, retry);
  assert.ok(description.startsWith(goal));
  assert.ok(description.includes(methodChange));
  assert.throws(() => u.retryDescription({ ...plain(original), task: "a".repeat(23999) }, retry));
  const parent = card("schema-parent", "原父", "running", {
    nextGeneration: 1,
    dependencies: ["schema-failed"],
    lease: { agentId: "original-parent", generation: 1, expiresAt: 100 },
  });
  const failed = card("schema-failed", goal, "failed", {
    parentTaskId: parent.id,
    nextGeneration: 1,
    originalDelegation: original,
    failure: "完整原失败，禁止重置",
  });
  const fresh = card("schema-retry", description, "pending", {
    parentTaskId: parent.id,
    originalDelegation: original,
    retryAttempt: retry,
  });
  const tasks = new Map([
    [parent.id, parent],
    [failed.id, failed],
  ]);
  const lookup = (kind, id) =>
    kind === "task" && tasks.has(id) ? { kind, value: tasks.get(id) } : undefined;
  const projected = u.projectFacts(
    [{ kind: "task.create", task: fresh }],
    lookup,
    20,
    "task.retryChild",
    5,
  );
  assert.equal(projected.length, 1);
  assert.equal(projected[0].value.title, description);
  assert.equal(failed.status, "failed");
  assert.equal(failed.failure, "完整原失败，禁止重置");
  for (const key of ["originalDelegation", "retryAttempt"])
    assert.throws(() =>
      u.parseFactBatch({
        schemaVersion: 1,
        facts: [{ kind: "task.patch", id: fresh.id, set: { [key]: fresh[key] } }],
      }),
    );
  for (const mutation of [
    { status: "failed" },
    { nextGeneration: 1 },
    { acceptanceMet: true },
    { lease: parent.lease },
    { execution: { cancel: { requestedAt: 20, reason: "old" } } },
  ])
    assert.throws(() =>
      u.projectFacts(
        [{ kind: "task.create", task: { ...fresh, ...mutation } }],
        lookup,
        20,
        "task.retryChild",
        5,
      ),
    );
  assert.throws(() =>
    u.validateDelegationTree(
      new Map([...tasks, ["duplicate-intent", { ...failed, id: "duplicate-intent" }]]),
    ),
  );
  assert.throws(() =>
    u.validateDelegationTree(
      new Map([...tasks, [fresh.id, fresh], ["retry-twice", { ...fresh, id: "retry-twice" }]]),
    ),
  );
  const retired = {
    kind: "task.delegationRetired",
    source: "task-owner",
    version: 1,
    taskId: failed.id,
    intentId,
    agentId: "original-child",
    generation: 1,
    confirmedAt: 20,
    actionThroughSeq: 4,
  };
  // These are invalid replay fixtures, never a runtime qualification proof or accepted host retirement.
  assert.throws(() => u.projectFacts([retired], lookup, 20, "task.appendEvidence", 5));
  assert.throws(() =>
    u.projectFacts([{ ...retired, actionThroughSeq: 5 }], lookup, 20, "task.delegationRetired", 5),
  );
  assert.throws(() =>
    u.projectFacts([{ ...retired, actionThroughSeq: 0 }], lookup, 20, "task.delegationRetired", 5),
  );
  assert.throws(() =>
    u.projectFacts([{ ...retired, generation: 2 }], lookup, 20, "task.delegationRetired", 5),
  );
  assert.throws(() =>
    u.parseFactBatch({ schemaVersion: 1, facts: [{ ...retired, source: "model" }] }),
  );
  const seen = new Set();
  u.recordDelegationFact(retired, seen);
  assert.throws(() => u.recordDelegationFact(retired, seen));
}
async function actualDeclarationReplay(h) {
  const u = await h.delegationUnits(),
    first = await h.taskStore(),
    { store, bus } = first;
  const parent = bus.submit({ title: "原父有限 schema/replay 用例" });
  const lease = bus.claim(parent.id, "original-parent");
  const original = u.originalDelegationSchema.parse(
    declaration(parent.id, lease.agentId, lease.generation),
  );
  const [created] = bus.decompose(parent.id, lease.agentId, lease.generation, [
    { title: goal, acceptance: "完整原验收", originalDelegation: original },
  ]);
  const childId = created.id;
  const child = store.getProjection("task", childId).value;
  assert.equal(child.title, goal);
  assert.deepEqual(plain(child.originalDelegation), plain(original));
  assert.equal(Object.hasOwn(bus.taskGet(childId).task, "originalDelegation"), false);
  const childLease = bus.claim(childId, "original-child");
  bus.fail(
    childId,
    childLease.agentId,
    childLease.generation,
    "已确认原模型失败；本组不签发退休证明",
  );
  const originalFailed = plain(store.getProjection("task", childId).value);
  const history = bus.delegationHistory(childId);
  assert.equal(history.source, "journal");
  assert.equal(history.sourceComplete, true);
  assert.equal(history.retirement, undefined);
  assert.equal(history.identity.agentId, childLease.agentId);
  const rejectedAt = plain(store.watermarks);
  const shortRetirement = {
    kind: "task.delegationRetired",
    source: "task-owner",
    version: 1,
    taskId: childId,
    intentId,
    agentId: childLease.agentId,
    generation: childLease.generation,
    confirmedAt: 1000,
    actionThroughSeq: 0,
  };
  assert.throws(() =>
    store.append({
      command: "task.delegationRetired",
      recordedAt: 1000,
      facts: [shortRetirement],
      events: [],
    }),
  );
  assert.deepEqual(plain(store.watermarks), rejectedAt);
  assert.throws(() => bus.retireDelegation(childId, "foreign-owner", childLease.generation));
  assert.throws(() => bus.retireDelegation(childId, childLease.agentId, childLease.generation + 1));
  assert.deepEqual(plain(store.watermarks), rejectedAt);
  // Kernel host-command provenance only. This does not stand for API resources/TaskHistory/done proof.
  const retired = bus.retireDelegation(childId, childLease.agentId, childLease.generation);
  assert.equal(retired.source, "task-owner");
  assert.equal(retired.actionThroughSeq, rejectedAt.lastJournalSeq);
  assert.deepEqual(plain(store.getProjection("task", childId).value), originalFailed);
  const atRetirement = plain(store.watermarks);
  assert.deepEqual(
    plain(bus.retireDelegation(childId, childLease.agentId, childLease.generation)),
    plain(retired),
  );
  assert.deepEqual(
    plain(store.watermarks),
    atRetirement,
    "A repeated successful host command must not append",
  );
  assert.deepEqual(plain(bus.delegationHistory(childId).retirement), plain(retired));
  bus.fail(parent.id, lease.agentId, lease.generation, "原父失败保持完整历史");
  const before = plain(store.watermarks),
    entries = plain(store.readJournal(1, 100));
  const invalidCreate = {
    kind: "task.create",
    task: card("modern-after-failed-parent", goal, "pending", {
      rootTaskId: parent.id,
      parentTaskId: parent.id,
      createdAt: 1000,
      updatedAt: 1000,
      originalDelegation: u.originalDelegationSchema.parse({
        ...plain(original),
        intentId: "55555555-5555-4555-8555-555555555555",
      }),
    }),
  };
  assert.throws(
    () =>
      u.projectFacts(
        [invalidCreate],
        (kind, id) => store.getProjection(kind, id),
        1000,
        "task.decompose",
        before.lastJournalSeq + 1,
      ),
    /currently held/,
  );
  assert.throws(() =>
    store.append({
      command: "task.decompose",
      recordedAt: 1000,
      facts: [invalidCreate],
      events: [],
    }),
  );
  assert.deepEqual(plain(store.watermarks), before);
  assert.deepEqual(plain(store.readJournal(1, 100)), entries);
  assert.equal(store.getProjection("task", invalidCreate.task.id), undefined);
  const verified = u.verifyTaskStore(store);
  assert.deepEqual(plain(verified.watermarks), before);
  assert.deepEqual(plain(store.readJournal(1, 100)), entries);
  const second = await h.taskStore();
  assert.equal(second.bus.taskGet(childId).task.id, childId);
  assert.equal(second.bus.taskGet(childId).task.status, "failed");
  assert.deepEqual(
    plain(second.store.getProjection("task", childId).value.originalDelegation),
    plain(original),
  );
  assert.deepEqual(plain(second.store.watermarks), before);
  assert.deepEqual(plain(second.bus.delegationHistory(childId).retirement), plain(retired));
  assert.deepEqual(
    plain(second.store.watermarks),
    before,
    "Cold history observation must not append or execute",
  );
  assert.equal(h.state.modelCalls, 0);
  assert.equal(h.state.prepareCalls, 0);
}

async function committedMemoryAndActionSources(h, mode) {
  const { bus } = h;
  const parent = bus.submit({ title: "有限内核动作来源与 memory 提交前缀" });
  const lease = bus.claim(parent.id, "original-parent");
  const original = declaration(parent.id, lease.agentId, lease.generation);
  const [created] = bus.decompose(parent.id, lease.agentId, lease.generation, [
    { title: goal, originalDelegation: original },
  ]);
  const childId = created.id,
    childLease = bus.claim(childId, "original-child");
  const source = () => bus.delegationHistory(childId);
  assert.equal(source().source, "committed-memory");
  assert.equal(source().sourceComplete, true);
  assert.throws(
    () => bus.retireDelegation(childId, childLease.agentId, childLease.generation),
    "A still-claimed child cannot get a retirement fact",
  );
  if (mode === "model-json") {
    bus.fail(
      childId,
      childLease.agentId,
      childLease.generation,
      "内核输入：失败来源保留，未模拟物理监督",
    );
    const fabricated = {
      kind: "task.delegationRetired",
      source: "task-owner",
      version: 1,
      taskId: childId,
      intentId,
      agentId: childLease.agentId,
      generation: childLease.generation,
      confirmedAt: 1000,
      actionThroughSeq: source().throughSeq,
    };
    bus.appendEvidence(childId, JSON.stringify(fabricated));
    assert.equal(
      source().retirement,
      undefined,
      "Ordinary evidence JSON never signs host retirement",
    );
    const retired = bus.retireDelegation(childId, childLease.agentId, childLease.generation);
    const after = source();
    assert.equal(after.retirement.source, "task-owner");
    assert.deepEqual(plain(after.retirement), plain(retired));
    bus.retireDelegation(childId, childLease.agentId, childLease.generation);
    assert.equal(source().throughSeq, after.throughSeq);
  } else {
    // Control-only real Bus commands: zero IO/command/MCP/hook executor dispatch.
    const first = {
      actionId: "original-control-one",
      agentId: childLease.agentId,
      generation: childLease.generation,
      fingerprint: "a".repeat(64),
    };
    const request = (identity, kind) => ({
      ...identity,
      kind,
      resources: [{ kind: "path", key: workspaceRoot, scope: "tree" }],
    });
    bus.beginAction(childId, request(first, mode === "ever-unknown" ? "file" : "bash"), {
      kind: "policy",
    });
    if (mode === "ever-unknown") {
      bus.settleAction(childId, {
        ...first,
        outcome: "unknown",
        message: "原unknown不可由最后成功掩盖；未派发IO",
      });
      bus.settleAction(childId, {
        ...first,
        outcome: "succeeded",
        message: "迟到原控制回执；未派发IO",
      });
    } else {
      bus.settleAction(childId, {
        ...first,
        outcome: "succeeded",
        message: "早外部动作控制来源；无执行器",
      });
      const last = { ...first, actionId: "original-control-two", fingerprint: "b".repeat(64) };
      bus.beginAction(childId, request(last, "file"), { kind: "policy" });
      bus.settleAction(childId, {
        ...last,
        outcome: "succeeded",
        message: "最后文件回执不能覆盖完整前缀",
      });
    }
    bus.fail(childId, childLease.agentId, childLease.generation, "原全部动作仍需核查");
    const history = source();
    assert.equal(history.sourceComplete, true);
    assert.equal(history.replaySafe, false);
    assert.equal(history.task.execution.receipt.outcome, "succeeded");
    if (mode === "ever-unknown") {
      assert.equal(history.actions.length, 1);
      assert.equal(history.actions[0].everUnknown, true);
      assert.match(history.reason, /unknown|完整结算/);
    } else {
      assert.equal(history.actions.length, 2);
      assert.equal(history.actions[0].started.kind, "bash");
      assert.match(history.reason, /外部命令|副作用/);
    }
    assert.equal(
      history.retirement,
      undefined,
      "This negative control fixture must not certify physical retirement",
    );
  }
  bus.fail(parent.id, lease.agentId, lease.generation, "内核负例原父保留，不执行模型");
  assert.equal(h.state.modelCalls, 0);
  assert.equal(h.state.prepareCalls, 0);
}
async function legacySource(h) {
  const { bus } = h,
    parent = bus.submit({ title: "原legacy仍可读，但无可信重试资格" });
  const lease = bus.claim(parent.id, "legacy-parent");
  const [child] = bus.decompose(parent.id, lease.agentId, lease.generation, [
    { title: "无新元数据的历史子卡" },
  ]);
  const childLease = bus.claim(child.id, "legacy-child");
  bus.fail(child.id, childLease.agentId, childLease.generation, "原旧失败保存");
  const history = bus.delegationHistory(child.id);
  assert.equal(history.sourceComplete, true);
  assert.equal(history.replaySafe, false);
  assert.match(history.reason, /旧任务|原委派/);
  assert.equal(
    bus.retireDelegation(child.id, childLease.agentId, childLease.generation),
    undefined,
  );
  assert.equal(bus.delegationHistory(child.id).throughSeq, history.throughSeq);
  bus.fail(parent.id, lease.agentId, lease.generation, "原父失败保存");
}

async function retirementCommitProfile(h, mode) {
  // Real TaskStore transaction over the bounded :memory: SQL port, never API physical retirement proof.
  const u = await h.delegationUnits(),
    { store, bus } = await h.taskStore();
  const parent = bus.submit({ title: "原退休事务有限 COMMIT 故障" }),
    lease = bus.claim(parent.id, "original-parent");
  const [child] = bus.decompose(parent.id, lease.agentId, lease.generation, [
    { title: goal, originalDelegation: declaration(parent.id, lease.agentId, lease.generation) },
  ]);
  const childLease = bus.claim(child.id, "original-child");
  bus.fail(
    child.id,
    childLease.agentId,
    childLease.generation,
    "原模型失败保持，未产生API物理证明",
  );
  const before = plain(store.watermarks),
    originalParent = plain(store.getProjection("task", parent.id).value),
    originalFailed = plain(store.getProjection("task", child.id).value),
    journal = plain(store.readJournal(1, 100));
  const injected = new Error("Owned one retirement COMMIT failure");
  const fault = {
    command: mode === "wrong-command" ? "task.retryChild" : "task.delegationRetired",
    error: injected,
  };
  h.state.storeCommitFault = fault;
  const observedAt = h.state.storeSqlEvents.length;
  if (mode === "fault") {
    let failure;
    try {
      bus.retireDelegation(child.id, childLease.agentId, childLease.generation);
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.name, "BusStorageError");
    assert.ok(contains(failure, injected));
    assert.equal(
      h.state.storeCommitFault,
      undefined,
      "The exact original COMMIT must consume the single fault",
    );
    const observed = h.state.storeSqlEvents.slice(observedAt);
    assert.equal(observed.length, 2);
    assert.equal(observed[0].sql, "COMMIT");
    assert.equal(observed[0].command, "task.delegationRetired");
    assert.equal(observed[0].fault, true);
    assert.equal(observed[0].succeeded, false);
    assert.equal(observed[1].sql, "ROLLBACK");
    assert.equal(observed[1].succeeded, true);
    assert.equal(
      observed[1].command,
      undefined,
      "COMMIT cleared the original command before rollback",
    );
    assert.deepEqual(plain(store.watermarks), before);
    assert.deepEqual(plain(store.readJournal(1, 100)), journal);
    assert.deepEqual(plain(store.getProjection("task", parent.id).value), originalParent);
    assert.deepEqual(plain(store.getProjection("task", child.id).value), originalFailed);
    assert.throws(
      () => bus.delegationHistory(child.id),
      (error) => error === failure,
    );
    assert.throws(
      () => bus.retireDelegation(child.id, childLease.agentId, childLease.generation),
      (error) => error === failure,
    );
    assert.equal(
      h.state.storeSqlEvents.length,
      observedAt + 2,
      "A poisoned Bus cannot open a compensation transaction",
    );
    u.verifyTaskStore(store); // Read the original store directly, never treat the poisoned Bus as healthy.
    const cold = await h.taskStore({ observeOnly: true });
    u.verifyTaskStore(cold.store);
    assert.deepEqual(plain(cold.store.readJournal(1, 100)), journal);
    assert.deepEqual(plain(cold.store.getProjection("task", child.id).value), originalFailed);
    assert.deepEqual(plain(cold.store.watermarks), before);
    // No API owner/executor was created; original finally only closes its captured fileless database.
  } else {
    const retired = bus.retireDelegation(child.id, childLease.agentId, childLease.generation);
    assert.equal(retired.source, "task-owner");
    assert.equal(h.state.storeCommitFault, fault);
    if (mode === "wrong-command") {
      const observed = h.state.storeSqlEvents.slice(observedAt);
      assert.equal(observed.length, 1);
      assert.equal(observed[0].command, "task.delegationRetired");
      assert.equal(observed[0].fault, false);
      assert.equal(observed[0].succeeded, true);
    } else assert.equal(h.state.storeSqlEvents.length, 0, "The profile is disabled by default");
    assert.deepEqual(plain(store.getProjection("task", child.id).value), originalFailed);
    bus.fail(parent.id, lease.agentId, lease.generation, "有限正常体原父收束");
  }
  assert.equal(h.state.modelCalls, 0);
  assert.equal(h.state.prepareCalls, 0);
}

async function kernelFixture(h, { legacy = false, siblings = false } = {}) {
  const u = await h.delegationUnits(),
    { store, bus } = await h.taskStore();
  const parent = bus.submit({ title: "S5 原子内核：保完整失败和决定" }),
    lease = bus.claim(parent.id, "original-parent");
  const original = declaration(parent.id, lease.agentId, lease.generation);
  const selected = {
    title: goal,
    acceptance: "完整原验收",
    ...(legacy ? {} : { originalDelegation: original }),
  };
  const definitions = siblings
    ? [{ title: "原前置兄弟" }, selected, { title: "原后置兄弟" }]
    : [selected];
  const children = bus.decompose(parent.id, lease.agentId, lease.generation, definitions);
  const child = children[siblings ? 1 : 0],
    childLease = bus.claim(child.id, "original-child");
  bus.fail(child.id, childLease.agentId, childLease.generation, "原首次失败全文，所有字段必须保留");
  return {
    h,
    u,
    bus,
    store,
    parent,
    lease,
    child,
    childLease,
    original,
    oldFailed: plain(store.getProjection("task", child.id).value),
  };
}
const retryRequest = (k) => ({
  failedTaskId: k.child.id,
  decisionId,
  reason: "原只读模型失败，按完整来源解释差异。",
  methodChange,
});
function kernelRetire(k) {
  // Exact host kernel command witness only; real TaskOwner/TaskHistory proof is mandatory in B/C.
  const result = k.bus.retireDelegation(k.child.id, k.childLease.agentId, k.childLease.generation);
  assert.equal(result.source, "task-owner");
  assert.equal(k.bus.delegationHistory(k.child.id).sourceComplete, true);
}
function finishKernel(k) {
  k.bus.cancel(k.parent.id, "正常内核测试体收束；无API执行器或物理退休声明");
  assert.deepEqual(plain(k.store.getProjection("task", k.child.id).value), k.oldFailed);
  assert.equal(k.h.state.modelCalls, 0);
  assert.equal(k.h.state.prepareCalls, 0);
}

function malformedAtomicFacts(k) {
  const { u, store, parent, lease, child } = k,
    current = store.getProjection("task", parent.id).value;
  const original = store.getProjection("task", child.id).value.originalDelegation;
  const details = {
    version: 1,
    logicalTaskId: child.id,
    previousTaskId: child.id,
    ordinal: 1,
    decisionId,
    agentId: lease.agentId,
    generation: lease.generation,
    reason: "有限损坏同批见证",
    methodChange,
  };
  const retry = u.retryAttemptSchema.parse({
    ...details,
    requestFingerprint: u.retryFingerprint(original, details),
  });
  const fresh = card("negative-only-attempt", u.retryDescription(original, details), "pending", {
    rootTaskId: parent.id,
    parentTaskId: parent.id,
    acceptance: store.getProjection("task", child.id).value.acceptance,
    originalDelegation: original,
    retryAttempt: retry,
  });
  const retryFacts = u.parseFactBatch({
    schemaVersion: 1,
    facts: [
      { kind: "task.create", task: fresh },
      {
        kind: "task.patch",
        id: parent.id,
        set: {
          dependencies: current.dependencies.map((id) => (id === child.id ? fresh.id : id)),
          updatedAt: 1000,
        },
      },
    ],
  }).facts;
  const deciding = {
    kind: "task.childDecision",
    source: "host-delegation",
    version: 1,
    parentTaskId: parent.id,
    taskId: child.id,
    logicalTaskId: child.id,
    agentId: lease.agentId,
    generation: lease.generation,
    decisionId,
    classification: "abandon",
    reason: "有限损坏取消见证",
  };
  const decision = u.childDecisionSchema.parse({
    ...deciding,
    requestFingerprint: u.childDecisionFingerprint(deciding),
  });
  const decisionFacts = u.parseFactBatch({
    schemaVersion: 1,
    facts: [
      decision,
      {
        kind: "task.patch",
        id: parent.id,
        set: {
          execution: {
            version: 1,
            cancel: {
              requestedAt: 1000,
              reason: `子任务决定 ${decisionId}：abandon；任务 ${child.id}`,
            },
          },
        },
      },
    ],
  }).facts;
  const lookup = (id) => store.getProjection("task", id)?.value;
  u.validateDelegationCommandFacts(retryFacts, lookup, "task.retryChild");
  u.validateDelegationCommandFacts(decisionFacts, lookup, "task.abandonChild");
  const before = plain(store.watermarks),
    journal = plain(store.readJournal(1, 100));
  const malformed = [
    ["task.retryChild", [retryFacts[0]]],
    ["task.retryChild", [retryFacts[1]]],
    [
      "task.retryChild",
      [retryFacts[0], { ...retryFacts[1], set: { dependencies: [], updatedAt: 1000 } }],
    ],
    [
      "task.retryChild",
      [...retryFacts, { kind: "task.patch", id: child.id, set: { failure: "禁止覆盖" } }],
    ],
    ["task.abandonChild", [decisionFacts[0]]],
    ["task.abandonChild", [decisionFacts[1]]],
    [
      "task.abandonChild",
      [
        decisionFacts[0],
        {
          ...decisionFacts[1],
          set: {
            execution: { version: 1, cancel: { requestedAt: 1000, reason: "定位不匹配的坏见证" } },
          },
        },
      ],
    ],
  ];
  for (const [command, facts] of malformed) {
    assert.throws(() => u.validateDelegationCommandFacts(facts, lookup, command));
    // Actual TaskStore whole-entry validation and original rollback, no unsafe SQL/data mutation.
    assert.throws(() => store.append({ command, recordedAt: 1000, facts, events: [] }));
    assert.deepEqual(plain(store.watermarks), before);
    assert.deepEqual(plain(store.readJournal(1, 100)), journal);
    assert.equal(store.getProjection("task", fresh.id), undefined);
  }
  const changedAcceptance = [
    { ...retryFacts[0], task: { ...retryFacts[0].task, acceptance: "不得替换原完成标准" } },
    retryFacts[1],
  ];
  assert.throws(() =>
    u.projectFacts(
      changedAcceptance,
      (kind, id) => store.getProjection(kind, id),
      1000,
      "task.retryChild",
      before.lastJournalSeq + 1,
    ),
  );
  assert.throws(() =>
    store.append({
      command: "task.retryChild",
      recordedAt: 1000,
      facts: changedAcceptance,
      events: [],
    }),
  );
  assert.deepEqual(plain(store.watermarks), before);
  assert.deepEqual(plain(store.readJournal(1, 100)), journal);
  u.verifyTaskStore(store);
  assert.equal(k.bus.delegationHistory(child.id).retirement.source, "task-owner");
}

async function actualRetryAtomic(k) {
  const { u, bus, store, parent, lease, child } = k,
    request = retryRequest(k);
  let before = plain(store.watermarks);
  assert.throws(
    () => bus.retryChild(parent.id, lease.agentId, lease.generation, request),
    /退休|确认/,
  );
  assert.deepEqual(plain(store.watermarks), before);
  assert.equal(bus.executionSnapshot(parent.id).execution?.cancel, undefined);
  kernelRetire(k);
  malformedAtomicFacts(k);
  before = plain(store.watermarks);
  const originalParent = plain(store.getProjection("task", parent.id).value);
  for (const changed of [
    { methodChange: undefined },
    { methodChange: "再试一次" },
    { reason: " " },
    { reason: "a".repeat(8192) },
  ])
    assert.throws(() =>
      bus.retryChild(parent.id, lease.agentId, lease.generation, { ...request, ...changed }),
    );
  assert.throws(() => bus.retryChild(parent.id, "foreign-parent", lease.generation, request));
  assert.throws(() => bus.retryChild(parent.id, lease.agentId, lease.generation + 1, request));
  assert.throws(() =>
    bus.retryChild(parent.id, lease.agentId, lease.generation, {
      ...request,
      failedTaskId: parent.id,
    }),
  );
  assert.deepEqual(plain(store.watermarks), before);
  assert.deepEqual(plain(store.getProjection("task", parent.id).value), originalParent);
  const result = bus.retryChild(parent.id, lease.agentId, lease.generation, request);
  assert.equal(result.kind, "accepted");
  assert.equal(result.created, true);
  assert.notEqual(result.task.id, child.id);
  assert.equal(result.task.status, "pending");
  assert.equal(result.task.rootTaskId, parent.id);
  assert.equal(Object.hasOwn(result.task, "retryAttempt"), false);
  const fresh = store.getProjection("task", result.task.id).value;
  assert.deepEqual(plain(fresh.originalDelegation), k.original);
  assert.equal(fresh.title, u.retryDescription(fresh.originalDelegation, request));
  assert.equal(fresh.nextGeneration, 0);
  assert.equal(fresh.lease, undefined);
  assert.equal(fresh.execution, undefined);
  assert.equal(fresh.acceptanceMet, false);
  assert.equal(fresh.retryAttempt.ordinal, 1);
  assert.equal(fresh.retryAttempt.logicalTaskId, child.id);
  assert.equal(fresh.retryAttempt.previousTaskId, child.id);
  assert.deepEqual(
    plain(store.getProjection("task", parent.id).value.dependencies),
    originalParent.dependencies.map((id) => (id === child.id ? fresh.id : id)),
  );
  assert.deepEqual(plain(store.getProjection("task", child.id).value), k.oldFailed);
  const entry = store.readJournal(before.lastJournalSeq + 1, 10);
  assert.equal(entry.length, 1);
  assert.equal(entry[0].command, "task.retryChild");
  assert.equal(entry[0].facts.length, 2);
  assert.equal(entry[0].facts[0].kind, "task.create");
  assert.equal(entry[0].facts[1].kind, "task.patch");
  const acceptedAt = plain(store.watermarks),
    repeated = bus.retryChild(parent.id, lease.agentId, lease.generation, request);
  assert.equal(repeated.created, false);
  assert.equal(repeated.task.id, fresh.id);
  for (const changed of [
    { reason: request.reason + "不同原因" },
    { methodChange: methodChange + "不同方法" },
    { decisionId: "33333333-3333-4333-8333-333333333333" },
  ])
    assert.throws(() =>
      bus.retryChild(parent.id, lease.agentId, lease.generation, { ...request, ...changed }),
    );
  assert.deepEqual(plain(store.watermarks), acceptedAt);
  const freshLease = bus.claim(fresh.id, "fresh-retry-child");
  bus.fail(fresh.id, freshLease.agentId, freshLease.generation, "第二次失败全文必须保留");
  const failedRetry = plain(store.getProjection("task", fresh.id).value),
    second = {
      ...request,
      failedTaskId: fresh.id,
      decisionId: "44444444-4444-4444-8444-444444444444",
    };
  const rejected = bus.retryChild(parent.id, lease.agentId, lease.generation, second);
  assert.equal(rejected.kind, "rejected");
  assert.equal(rejected.created, true);
  assert.equal(rejected.decision.classification, "permanent-rejection");
  assert.equal(rejected.decision.logicalTaskId, child.id);
  assert.deepEqual(plain(rejected.decision.retryRequest), { reason: second.reason, methodChange });
  assert.ok(store.getProjection("task", parent.id).value.execution.cancel);
  const rejectedAt = plain(store.watermarks);
  assert.equal(bus.retryChild(parent.id, lease.agentId, lease.generation, second).created, false);
  assert.throws(() =>
    bus.retryChild(parent.id, lease.agentId, lease.generation, {
      ...second,
      methodChange: methodChange + "异请求",
    }),
  );
  assert.deepEqual(plain(store.watermarks), rejectedAt);
  assert.deepEqual(plain(store.getProjection("task", fresh.id).value), failedRetry);
  finishKernel(k);
  const closedAt = plain(store.watermarks),
    cold = await k.h.taskStore();
  u.verifyTaskStore(cold.store);
  const observed = cold.bus.retryChild(parent.id, lease.agentId, lease.generation, request);
  assert.equal(observed.created, false);
  assert.equal(observed.task.id, fresh.id);
  assert.equal(observed.task.status, "failed");
  assert.equal(cold.bus.delegationHistory(fresh.id).decisions.length, 1);
  assert.deepEqual(plain(cold.store.watermarks), closedAt);
}

async function actualDecisionAtomic(k, mode) {
  const { bus, store, parent, lease, child, u } = k,
    request = retryRequest(k);
  const input = {
    failedTaskId: child.id,
    decisionId,
    reason: "保留完整失败，明确放弃当前必要子任务。",
  };
  const call = (value) =>
    mode === "permanent"
      ? bus.retryChild(parent.id, lease.agentId, lease.generation, value)
      : bus.abandonChild(parent.id, lease.agentId, lease.generation, value);
  const selected = mode === "permanent" ? request : input,
    before = plain(store.watermarks);
  const result = call(selected);
  assert.equal(result.created, true);
  assert.equal(result.decision.source, "host-delegation");
  assert.equal(
    result.decision.classification,
    mode === "permanent" ? "permanent-rejection" : "abandon",
  );
  if (mode === "permanent") {
    assert.equal(result.kind, "rejected");
    assert.deepEqual(plain(result.decision.retryRequest), { reason: request.reason, methodChange });
  } else {
    assert.equal(result.decision.retryRequest, undefined);
    const d = result.decision;
    assert.equal(
      d.requestFingerprint,
      u.delegationFingerprint([
        1,
        "child-decision",
        d.parentTaskId,
        d.taskId,
        d.logicalTaskId,
        d.agentId,
        d.generation,
        d.decisionId,
        d.classification,
        d.reason,
      ]),
      "Old no-retryRequest tuple remains compatible",
    );
    assert.equal(
      u.childDecisionSchema.safeParse({
        ...plain(d),
        retryRequest: { reason: request.reason, methodChange },
      }).success,
      false,
    );
  }
  const entry = store.readJournal(before.lastJournalSeq + 1, 10);
  assert.equal(entry.length, 1);
  assert.equal(entry[0].command, "task.abandonChild");
  assert.equal(entry[0].facts.length, 2);
  assert.equal(entry[0].facts[0].kind, "task.childDecision");
  assert.equal(entry[0].facts[1].id, parent.id);
  assert.equal(
    store.getProjection("task", parent.id).value.execution.cancel.reason,
    `子任务决定 ${decisionId}：${result.decision.classification}；任务 ${child.id}`,
  );
  const decidedAt = plain(store.watermarks);
  assert.equal(call(selected).created, false);
  assert.throws(() => call({ ...selected, reason: selected.reason + "不同完整请求" }));
  if (mode === "permanent")
    assert.throws(() => call({ ...selected, methodChange: methodChange + "不同方法" }));
  assert.deepEqual(plain(store.watermarks), decidedAt);
  assert.deepEqual(plain(store.getProjection("task", child.id).value), k.oldFailed);
  finishKernel(k);
  const closedAt = plain(store.watermarks),
    cold = await k.h.taskStore();
  u.verifyTaskStore(cold.store);
  assert.equal(cold.bus.delegationHistory(child.id).decisions.length, 1);
  assert.equal(cold.bus.delegationHistory(child.id).retirement, undefined);
  const repeated =
    mode === "permanent"
      ? cold.bus.retryChild(parent.id, lease.agentId, lease.generation, selected)
      : cold.bus.abandonChild(parent.id, lease.agentId, lease.generation, selected);
  assert.equal(repeated.created, false);
  assert.deepEqual(plain(cold.store.watermarks), closedAt);
}

async function actualDecisionCompetition(k) {
  kernelRetire(k);
  const { bus, store, parent, lease } = k,
    first = retryRequest(k),
    second = {
      ...first,
      decisionId: "33333333-3333-4333-8333-333333333333",
      methodChange: methodChange + "核对第二种方案。",
    };
  // Two concurrent callers enter the actual synchronous transactions; one effective dependency wins.
  const results = await Promise.allSettled(
    [first, second].map((request) =>
      Promise.resolve().then(() =>
        bus.retryChild(parent.id, lease.agentId, lease.generation, request),
      ),
    ),
  );
  assert.equal(results.filter((value) => value.status === "fulfilled").length, 1);
  assert.equal(results.filter((value) => value.status === "rejected").length, 1);
  const attempts = store
    .scanProjections("task", 0, 128)
    .filter((row) => row.projection.value.retryAttempt?.logicalTaskId === k.child.id);
  assert.equal(attempts.length, 1);
  assert.deepEqual(plain(store.getProjection("task", parent.id).value.dependencies), [
    attempts[0].projection.value.id,
  ]);
  k.u.verifyTaskStore(store);
  finishKernel(k);
}

async function atomicCommitFailure(k, command) {
  const { h, bus, store, parent, lease, child, u } = k;
  if (command === "task.retryChild") kernelRetire(k);
  const before = plain(store.watermarks),
    journal = plain(store.readJournal(1, 100)),
    originalParent = plain(store.getProjection("task", parent.id).value),
    tasks = plain(store.scanProjections("task", 0, 128));
  const injected = new Error("Owned once " + command + " COMMIT failure");
  h.state.storeCommitFault = { command, error: injected };
  const observedAt = h.state.storeSqlEvents.length;
  let failure;
  try {
    if (command === "task.retryChild")
      bus.retryChild(parent.id, lease.agentId, lease.generation, retryRequest(k));
    else
      bus.abandonChild(parent.id, lease.agentId, lease.generation, {
        failedTaskId: child.id,
        decisionId,
        reason: "有限原子回滚负例",
      });
  } catch (error) {
    failure = error;
  }
  assert.equal(failure?.name, "BusStorageError");
  assert.ok(contains(failure, injected));
  assert.equal(h.state.storeCommitFault, undefined);
  const observed = h.state.storeSqlEvents.slice(observedAt);
  assert.equal(observed.length, 2);
  assert.equal(observed[0].command, command);
  assert.equal(observed[0].sql, "COMMIT");
  assert.equal(observed[0].fault, true);
  assert.equal(observed[0].succeeded, false);
  assert.equal(observed[1].sql, "ROLLBACK");
  assert.equal(observed[1].succeeded, true);
  assert.equal(observed[1].command, undefined);
  assert.deepEqual(plain(store.watermarks), before);
  assert.deepEqual(plain(store.readJournal(1, 100)), journal);
  assert.deepEqual(plain(store.getProjection("task", parent.id).value), originalParent);
  assert.deepEqual(plain(store.scanProjections("task", 0, 128)), tasks);
  assert.throws(
    () => bus.delegationHistory(child.id),
    (error) => error === failure,
  );
  const cold = await h.taskStore({ observeOnly: true });
  u.verifyTaskStore(cold.store);
  assert.deepEqual(plain(cold.store.watermarks), before);
  assert.deepEqual(plain(cold.store.readJournal(1, 100)), journal);
  assert.deepEqual(plain(cold.store.scanProjections("task", 0, 128)), tasks);
  assert.equal(h.state.modelCalls, 0);
  assert.equal(h.state.prepareCalls, 0);
}

test("DDD21 S5 A: original declaration schema and actual verified replay", async () => {
  await using(schemaReplay);
  await using(actualDeclarationReplay);
  await using((h) => committedMemoryAndActionSources(h, "model-json"));
  await using((h) => committedMemoryAndActionSources(h, "ever-unknown"));
  await using((h) => committedMemoryAndActionSources(h, "early-external"));
  await using(legacySource);
  await using((h) => retirementCommitProfile(h, "fault"), { delegationTransactions: true });
  await using((h) => retirementCommitProfile(h, "wrong-command"), { delegationTransactions: true });
  await using((h) => retirementCommitProfile(h, "default-off"));
  await using(async (h) => actualRetryAtomic(await kernelFixture(h, { siblings: true })));
  await using(async (h) => actualDecisionAtomic(await kernelFixture(h), "abandon"));
  await using(async (h) =>
    actualDecisionAtomic(await kernelFixture(h, { legacy: true }), "permanent"),
  );
  await using(async (h) => actualDecisionCompetition(await kernelFixture(h)));
  await using(async (h) => atomicCommitFailure(await kernelFixture(h), "task.retryChild"), {
    delegationTransactions: true,
  });
  await using(async (h) => atomicCommitFailure(await kernelFixture(h), "task.abandonChild"), {
    delegationTransactions: true,
  });
});
// B/C reuse the existing S4 finite actual-wire profile, not its adapter replay shortcut.
const isolation = {
  budgetWire: true,
  writeDomains: true,
  schedulerState: true,
  subtaskWorktreeDeclined: true,
};
const url = "https://memory.invalid/v1/chat/completions";
const configuration = `default_model="fixture"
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
max_parallel_ants=3
threshold_persist=false
shared_token_budget=1000000
`;
const wireCall = (id, name, args) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const answer = (text, calls = []) => ({
  model: "actual-fixture-model",
  choices: [
    {
      message: {
        role: "assistant",
        content: text,
        ...(calls.length ? { tool_calls: calls } : {}),
      },
      finish_reason: calls.length ? "tool_calls" : "stop",
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 },
});
const data = (value) =>
  "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\n\n";
const messageStream = (text, calls = []) => [
  data({
    choices: [
      {
        delta: {
          ...(text ? { content: text } : {}),
          ...(calls.length
            ? { tool_calls: calls.map((value, index) => ({ index, ...value })) }
            : {}),
        },
        finish_reason: calls.length ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 },
  }),
  data("[DONE]"),
];
async function actualFactory(h, prepare) {
  h.configFiles.set(path.join(dir, "config.toml"), configuration);
  const factory = await h.factory(prepare);
  return {
    factory,
    bus: factory.swarm.bus,
    runtime: factory.swarm.scoutRuntime,
    budget: h.state.budgetOwners[0],
  };
}
function stimulus(owned, id, identity) {
  for (let observation = 0; observation < 3; observation++)
    owned.bus.deposit(
      id,
      identity.agentId,
      identity.generation,
      "trail",
      10,
      "Original finite scheduling observation",
    );
}
function hostAcceptance(owned, id) {
  const lease = owned.bus.executionSnapshot(id).lease;
  assert.ok(lease);
  // Explicit finite host evidence producer, not DDD29 validation, native merge or checks.
  owned.bus.setAcceptance(
    id,
    lease.agentId,
    lease.generation,
    "Finite same-generation host receipt; external acceptance remains unverified",
  );
}
const userText = (request) =>
  request.body.messages
    .filter((value) => value.role === "user")
    .map((value) => String(value.content))
    .join("\n");
const toolRecord = (records, name, id) =>
  records.find(
    (value) =>
      value.message?.role === "tool" &&
      value.message.name === name &&
      (id === undefined || value.message.toolCallId === id),
  );

test("DDD21 S5 B: actual Task tools preserve failed intent and dispatch one fresh bounded approved attempt", async () => {
  await using(async (h) => {
    h.project("a.txt", "Owned original retry baseline\n");
    h.project("gone.txt");
    const owned = await actualFactory(h),
      units = await h.writeUnits(),
      finish = h.gate();
    let parentId,
      parentOwner,
      oldId,
      oldOwner,
      freshId,
      freshOwner,
      oldFailed,
      originalIntent,
      finalWaiting = false;
    let parentRequests = 0,
      oldRequests = 0,
      freshRequests = 0,
      soldierRequests = 0;
    const retryArgs = () => ({
      taskId: oldId,
      decisionId,
      reason: "原验收未满足，保留不可用读来源和完整目标。",
      methodChange,
    });
    const route = async (plan, request) => {
      const text = userText(request);
      if (text.includes("代码变更：")) {
        soldierRequests++;
        assert.equal(soldierRequests, 1);
        assert.ok(
          text.includes("Owned original retry baseline") &&
            text.includes("Owned fresh approved retry result"),
        );
        assert.ok(
          h.state.actualRegistry.listByCaste("soldier").some((value) => value.status === "running"),
        );
        plan.json = answer('{"verdict":"pass","findings":[]}');
        return;
      }
      if (text.includes(goal)) {
        const isFresh = text.includes(methodChange),
          id = owned.bus.taskGet(parentId).task.dependencies[0];
        const owner = h.state.taskOwner.capture(id);
        assert.ok(owner?.identity);
        assert.equal(owner.identity.generation, 1);
        if (!isFresh) {
          oldId = id;
          oldOwner ??= owner;
          oldRequests++;
          originalIntent ??= plain(owned.bus.delegationHistory(id).task.originalDelegation);
          assert.equal(originalIntent.task, goal);
          assert.equal(originalIntent.turns, 2);
          assert.deepEqual(originalIntent.files, ["a.txt"]);
          assert.equal(originalIntent.permissionCeiling, "confirm");
          plan.json =
            oldRequests === 1
              ? answer("", [
                  wireCall("original-unavailable-read", "read_file", { path: "gone.txt" }),
                ])
              : answer(
                  "Owned failed attempt retained its unavailable read result; no acceptance was fabricated",
                );
          assert.ok(oldRequests <= 2);
          return;
        }
        freshId = id;
        freshOwner ??= owner;
        freshRequests++;
        assert.notEqual(owner.antId, oldOwner.antId);
        assert.notEqual(owner.done, oldOwner.done);
        const deps = h.state.runtimeDeps.find((value) => value.id === owner.antId);
        assert.equal(deps.limits.maxTurns, 2);
        assert.equal(deps.getMode(), "confirm");
        assert.equal(deps.delegate, undefined);
        assert.equal(deps.budgetOwner, owned.budget);
        assert.ok(
          !(request.body.tools ?? []).some((value) =>
            ["spawn_ant", "retry_ant", "abandon_ant"].includes(value.function.name),
          ),
        );
        if (freshRequests === 1)
          plan.json = answer("", [
            wireCall("fresh-approved-write", "write_file", {
              path: "a.txt",
              content: "Owned fresh approved retry result\n",
            }),
          ]);
        else {
          assert.equal(freshRequests, 2);
          const written = toolRecord(rawTaskRecords(h, id), "write_file", "fresh-approved-write");
          assert.ok(written);
          assert.equal(written.observation.isError, false, written.message.content);
          assert.match(written.message.content, /已写入/);
          assert.equal(owned.bus.executionSnapshot(id).execution.receipt.outcome, "succeeded");
          hostAcceptance(owned, id);
          plan.json = answer("Owned fresh approved retry answer");
        }
        return;
      }
      parentRequests++;
      if (parentRequests === 1) {
        parentId = h.state.taskOwner.taskIds.find(
          (id) => owned.bus.taskGet(id).task.parentTaskId === undefined,
        );
        parentOwner = h.state.taskOwner.capture(parentId);
        assert.ok(parentOwner.identity);
        stimulus(owned, parentId, parentOwner.identity);
        assert.ok(request.body.tools.some((value) => value.function.name === "retry_ant"));
        plan.json = answer("", [
          wireCall("actual-original-spawn", "spawn_ant", {
            task: goal,
            caste: "worker",
            kind: "code",
            files: ["a.txt"],
            turns: 2,
          }),
        ]);
      } else if (parentRequests === 2) {
        await until(() => oldOwner !== undefined);
        await oldOwner.done;
        oldFailed = plain(owned.bus.delegationHistory(oldId).task);
        assert.equal(oldFailed.status, "failed");
        assert.match(oldFailed.failure, /验收未确认/);
        const retirement = owned.bus.delegationHistory(oldId).retirement;
        assert.equal(retirement.source, "task-owner");
        assert.equal(retirement.agentId, oldOwner.identity.agentId);
        const unavailable = toolRecord(rawTaskRecords(h, oldId), "read_file");
        assert.equal(unavailable.observation.kind, "tool-result");
        assert.equal(unavailable.observation.readFailure.kind, "unavailable");
        assert.equal(unavailable.observation.isError, true);
        assert.equal(h.state.taskOwner.capture(oldId), undefined);
        owned.runtime.setPermissionMode("full");
        plan.json = answer("", [
          wireCall("actual-retry", "retry_ant", retryArgs()),
          wireCall("actual-repeat-retry", "retry_ant", retryArgs()),
          wireCall("actual-conflicting-retry", "retry_ant", {
            ...retryArgs(),
            reason: "同决定不同请求必须拒绝",
          }),
          wireCall("actual-missing-method", "retry_ant", {
            taskId: oldId,
            decisionId,
            reason: "不能绕过明确换法",
          }),
          wireCall("actual-classification-reject", "abandon_ant", {
            taskId: oldId,
            decisionId,
            reason: "参数错误不得取消",
            classification: "permanent-rejection",
          }),
        ]);
      } else {
        assert.equal(parentRequests, 3);
        await until(() => freshOwner !== undefined);
        await freshOwner.done;
        assert.equal(soldierRequests, 1);
        finalWaiting = true;
        await finish.wait;
        hostAcceptance(owned, parentId);
        plan.json = answer("Owned parent completes its effective retry dependency");
      }
    };
    for (let index = 0; index < 8; index++) {
      const plan = { url };
      plan.observe = (request) => route(plan, request);
      h.budgetWire.plans.push(plan);
    }
    const socket = await h.connection(undefined, undefined, owned.factory.swarm);
    socket.request("actual-retry-parent", "task/submit", {
      title: "S5 actual original Task parent",
      real: true,
      cwd: workspaceRoot,
    });
    const response = await receive(socket, "actual-retry-parent");
    assert.equal(response.error, undefined);
    await until(() => socket.frames.some((value) => value.method === "approval/request"));
    const approval = socket.frames.find((value) => value.method === "approval/request").params;
    assert.equal(approval.tool, "write_file");
    assert.equal(
      owned.bus.executionSnapshot(freshId).execution.approval.agentId,
      freshOwner.identity.agentId,
    );
    socket.request("actual-fresh-approval", "approval/respond", {
      approvalId: approval.approvalId,
      decision: "approved",
    });
    assert.equal((await receive(socket, "actual-fresh-approval")).error, undefined);
    await until(() => finalWaiting);
    assert.equal(owned.bus.taskGet(freshId).task.status, "completed");
    assert.deepEqual(plain(owned.bus.delegationHistory(oldId).task), oldFailed);
    assert.deepEqual(
      plain(owned.bus.delegationHistory(freshId).task.originalDelegation),
      originalIntent,
    );
    assert.deepEqual(plain(owned.bus.taskGet(parentId).task.dependencies), [freshId]);
    assert.equal(
      h.state.files.get(path.join(workspaceRoot, "a.txt")).bytes.toString("utf8"),
      "Owned fresh approved retry result\n",
    );
    assert.equal(h.state.runtimeScope.snapshot().length, 0);
    assert.equal(h.state.taskOwner.capture(freshId), undefined);
    const actor = h.state.runtimeWorkers.find((value) => value.id === parentOwner.antId),
      authority = new units.WorkerWriteAuthority(
        owned.bus,
        actor.id,
        parentOwner.controller.signal,
        h.state.runtimeScope,
      );
    const direct = h.toolsFor(actor, parentOwner.controller.signal, {
      bus: owned.bus,
      authority,
      delegate: owned.runtime.delegateBridge(),
      delegateTaskId: parentId,
    });
    const planResult = await direct.executeResult(
      "retry_ant",
      JSON.stringify(retryArgs()),
      parentId,
      parentOwner.identity.generation,
      "plan",
    );
    assert.equal(planResult.isError, true);
    assert.match(planResult.output, /计划模式/);
    const noBridge = h.toolsFor(actor, parentOwner.controller.signal, {
      bus: owned.bus,
      authority,
    });
    const denied = await noBridge.executeResult(
      "retry_ant",
      JSON.stringify(retryArgs()),
      parentId,
      parentOwner.identity.generation,
      "full",
    );
    assert.equal(denied.isError, true);
    assert.equal(owned.bus.executionSnapshot(parentId).execution?.cancel, undefined);
    const raw = rawTaskRecords(h, parentId);
    assert.match(toolRecord(raw, "retry_ant", "actual-repeat-retry").message.content, /未再次派发/);
    assert.match(
      toolRecord(raw, "retry_ant", "actual-conflicting-retry").message.content,
      /错误|不同请求|决定/,
    );
    assert.match(toolRecord(raw, "retry_ant", "actual-missing-method").message.content, /明确换法/);
    assert.match(toolRecord(raw, "abandon_ant").message.content, /只接受/);
    assert.equal(
      h.state.prepareCalls,
      2,
      "Original and fresh attempt each use the original native-declined preparation path once",
    );
    assert.equal(h.state.mergeCalls, 0);
    finish.release();
    await parentOwner.done;
    assert.equal(owned.bus.taskGet(parentId).task.status, "completed");
    assert.equal(owned.bus.taskGet(oldId).task.status, "failed");
    assert.equal(h.state.modelCalls, 8);
    assert.equal(h.state.streamCalls, 0);
    assert.equal(owned.budget.snapshot(parentId).confirmedTokens, 136);
    const scoped = h.state.budgetBindings.filter((value) => value.scope !== undefined);
    for (const id of [parentId, oldId, freshId])
      assert.ok(scoped.some((value) => value.scope.taskId === id));
    assert.ok(
      scoped.every(
        (value) => value.scope.rootId === parentId && value.bound.budgetScope === value.scope,
      ),
    );
    assert.equal(h.state.actualRegistry.listByCaste("worker").length, 0);
    socket.destroy();
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
});

async function cancelledMessage(h, hooksEnabled) {
  const owned = await actualFactory(h),
    managed = await h.startManaged(owned.runtime.sessions);
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  h.project("a.txt", "Owned unexecuted post-cancel read\n");
  let rootId,
    originalParent,
    childId,
    childOwner,
    oldFailed,
    postBefore,
    readsBefore,
    parentRequests = 0;
  const first = {
    url,
    observe(request) {
      assert.equal(request.body.stream, true);
      parentRequests++;
      rootId = h.state.budgetBindings.findLast((value) => value.scope.purpose === "message").scope
        .taskId;
      originalParent = owned.runtime.sessions.captureTask(rootId);
      assert.ok(originalParent.identity);
      stimulus(owned, rootId, originalParent.identity);
      first.chunks = messageStream("", [
        wireCall("message-original-spawn", "spawn_ant", {
          task: goal,
          caste: "scout",
          kind: "review",
          turns: 1,
          files: [],
        }),
      ]);
    },
  };
  const later = () => {
    const plan = {
      url,
      observe: async (request) => {
        if (request.body.stream !== true) {
          childId = owned.bus.taskGet(rootId).task.dependencies[0];
          childOwner = h.state.taskOwner.capture(childId);
          assert.ok(childOwner.identity);
          plan.error = new Error("Owned original child model request failed");
          return;
        }
        parentRequests++;
        assert.equal(parentRequests, 2);
        await until(() => childOwner !== undefined);
        await childOwner.done;
        oldFailed = plain(owned.bus.delegationHistory(childId).task);
        assert.equal(oldFailed.status, "failed");
        assert.equal(
          owned.bus.delegationHistory(childId).retirement.agentId,
          childOwner.identity.agentId,
        );
        postBefore = h.state.postTools;
        readsBefore = h.state.events.filter((value) => value.which === "project:a.txt").length;
        plan.chunks = messageStream("", [
          wireCall("message-acquired-abandon", "abandon_ant", {
            taskId: childId,
            decisionId,
            reason: "保留原失败，明确放弃这个必要子任务。",
          }),
          wireCall("message-must-not-read-after-cancel", "read_file", { path: "a.txt" }),
        ]);
      },
    };
    return plan;
  };
  h.budgetWire.plans.push(first, later(), later());
  socket.request("actual-message-abandon", "session/send", {
    sessionId: managed.session.id,
    text: "S5 original actual Message caller",
  });
  await receive(socket, "actual-message-abandon");
  await originalParent.done;
  await until(() => owned.bus.taskGet(rootId).task.status === "cancelled");
  assert.deepEqual(plain(owned.bus.delegationHistory(childId).task), oldFailed);
  const decision = owned.bus.delegationHistory(childId).decisions;
  assert.equal(decision.length, 1);
  assert.equal(decision[0].classification, "abandon");
  assert.equal(decision[0].decisionId, decisionId);
  assert.equal(decision[0].source, "host-delegation");
  const calls = managed.session.history
    .filter((value) => value.role === "assistant")
    .flatMap((value) => value.toolCalls ?? []);
  assert.ok(calls.some((value) => value.callId === "message-acquired-abandon"));
  const tool = managed.session.history.find(
    (value) => value.role === "tool" && value.toolCallId === "message-acquired-abandon",
  );
  assert.ok(tool);
  assert.match(tool.content, /原父取消已受理/);
  assert.match(tool.content, /取消受理不代表已停止或物理资源已回收/);
  assert.equal(
    managed.session.history.some(
      (value) => value.role === "tool" && value.toolCallId === "message-must-not-read-after-cancel",
    ),
    false,
  );
  const raw = h.state.files
    .get(h.storageFor(managed.session.id).raw)
    .bytes.toString("utf8")
    .trimEnd()
    .split("\n")
    .map((value) => JSON.parse(value));
  assert.ok(
    raw.some(
      (value) =>
        value.role === "assistant" &&
        value.toolCalls?.some((call) => call.callId === "message-acquired-abandon"),
    ),
  );
  assert.ok(
    raw.some(
      (value) =>
        value.role === "tool" &&
        value.toolCallId === "message-acquired-abandon" &&
        value.content === tool.content,
    ),
  );
  assert.equal(
    h.state.postTools,
    postBefore,
    "An acquired cancellation receipt cannot run a posthook",
  );
  assert.equal(
    h.state.events.filter((value) => value.which === "project:a.txt").length,
    readsBefore,
  );
  assert.equal(h.state.streamCalls, 2);
  assert.equal(h.state.modelCalls, 1);
  assert.equal(h.budgetWire.requests.length, 3);
  if (hooksEnabled) assert.ok(h.state.preTools >= 2);
  else assert.equal(h.state.preTools, 0);
  assert.equal(owned.runtime.sessions.captureTask(rootId), undefined);
  assert.equal(h.state.taskOwner.capture(childId), undefined);
  assert.equal(owned.bus.executionSnapshot(rootId).lease, undefined);
  assert.equal(h.state.runtimeScope.snapshot().length, 0);
  socket.destroy();
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

async function secondFailureMessage(h) {
  const owned = await actualFactory(h),
    managed = await h.startManaged(owned.runtime.sessions);
  const socket = await h.connection(undefined, undefined, owned.factory.swarm),
    freshRelease = h.gate();
  let rootId,
    originalParent,
    oldId,
    oldOwner,
    freshId,
    freshOwner,
    oldFailed,
    parentRequests = 0;
  const route = async (plan, request) => {
    if (request.body.stream !== true) {
      const id = owned.bus.taskGet(rootId).task.dependencies[0],
        owner = h.state.taskOwner.capture(id);
      assert.ok(owner.identity);
      if (oldId === undefined) {
        oldId = id;
        oldOwner = owner;
      } else {
        freshId = id;
        freshOwner = owner;
        assert.notEqual(id, oldId);
        plan.wait = freshRelease.wait;
      }
      plan.error = new Error("Owned actual model failure for " + id);
      return;
    }
    parentRequests++;
    if (parentRequests === 1) {
      rootId = h.state.budgetBindings.findLast((value) => value.scope.purpose === "message").scope
        .taskId;
      originalParent = owned.runtime.sessions.captureTask(rootId);
      stimulus(owned, rootId, originalParent.identity);
      plan.chunks = messageStream("", [
        wireCall("second-failure-spawn", "spawn_ant", {
          task: goal,
          caste: "scout",
          kind: "review",
          turns: 1,
          files: [],
        }),
      ]);
    } else if (parentRequests === 2) {
      await until(() => oldOwner !== undefined);
      await oldOwner.done;
      oldFailed = plain(owned.bus.delegationHistory(oldId).task);
      plan.chunks = messageStream("", [
        wireCall("second-failure-retry", "retry_ant", {
          taskId: oldId,
          decisionId,
          reason: "原模型失败，保留来源，只作一次明确换法。",
          methodChange,
        }),
      ]);
    } else {
      assert.equal(parentRequests, 3);
      await until(() => freshOwner !== undefined);
      assert.ok(
        managed.session.history.some(
          (value) => value.role === "tool" && value.toolCallId === "second-failure-retry",
        ),
      );
      freshRelease.release();
      await freshOwner.done;
      // Original failure supervision aborts this already-issued fetch; no fourth model turn is scripted.
      plan.chunks = messageStream("Owned unconsumed answer after second failure");
    }
  };
  for (let index = 0; index < 5; index++) {
    const plan = { url };
    plan.observe = (request) => route(plan, request);
    h.budgetWire.plans.push(plan);
  }
  socket.request("actual-message-second-fail", "session/send", {
    sessionId: managed.session.id,
    text: "S5 original second-failure Message caller",
  });
  await receive(socket, "actual-message-second-fail");
  await originalParent.done;
  await freshOwner.done;
  await until(() => owned.bus.taskGet(rootId).task.status === "cancelled");
  assert.deepEqual(plain(owned.bus.delegationHistory(oldId).task), oldFailed);
  const replacement = owned.bus.delegationHistory(freshId);
  assert.equal(replacement.task.status, "failed");
  assert.equal(replacement.task.retryAttempt.ordinal, 1);
  assert.equal(replacement.decisions.length, 1);
  assert.equal(replacement.decisions[0].classification, "permanent-rejection");
  assert.match(replacement.decisions[0].reason, /再次失败|第三次/);
  assert.equal(
    owned.bus.state(rootId).tasks.filter((value) => value.parentTaskId === rootId).length,
    2,
  );
  assert.equal(h.state.modelCalls, 2);
  assert.equal(h.state.streamCalls, 3);
  assert.equal(h.budgetWire.requests.length, 5);
  assert.equal(owned.budget.snapshot(rootId).unknownReserved > 0, true);
  const scoped = h.state.budgetBindings.filter((value) => value.scope !== undefined);
  for (const id of [rootId, oldId, freshId])
    assert.ok(scoped.some((value) => value.scope.taskId === id));
  assert.ok(
    scoped.every(
      (value) => value.scope.rootId === rootId && value.bound.budgetScope === value.scope,
    ),
  );
  assert.equal(h.state.taskOwner.capture(freshId), undefined);
  assert.equal(owned.bus.executionSnapshot(rootId).lease, undefined);
  socket.destroy();
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

async function preparingCancellation(h, startupFailure) {
  const prepare = h.gate(),
    parentHold = h.gate();
  let owned, child, originalParent, parentId;
  owned = await actualFactory(h, async (id, _workspace, current) => {
    if (owned.bus.taskGet(id).task.parentTaskId === undefined) return current();
    child = { id, owner: h.state.taskOwner.capture(id) };
    assert.ok(child.owner);
    assert.equal(child.owner.identity, undefined);
    assert.equal(owned.bus.delegationHistory(id).task.nextGeneration, 0);
    if (startupFailure)
      throw new Error("Owned preclaim startup failure must close without a forged retirement");
    await prepare.wait;
    return current();
  });
  const parentPlan = {
    url,
    wait: parentHold.wait,
    json: answer("Owned parent ordinary response"),
    observe: () => {
      parentId = h.state.taskOwner.taskIds[0];
      originalParent = h.state.taskOwner.capture(parentId);
      stimulus(owned, parentId, originalParent.identity);
    },
  };
  h.budgetWire.plans.push(parentPlan);
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request("actual-preparing-parent", "task/submit", {
    title: "S5 actual preparing parent",
    real: true,
    cwd: workspaceRoot,
  });
  assert.equal((await receive(socket, "actual-preparing-parent")).error, undefined);
  await until(() => originalParent !== undefined);
  const accepted = await owned.runtime.delegateBridge().spawnSubtask({
    task: goal,
    caste: "worker",
    kind: "code",
    turns: 1,
    files: [],
    parentTaskId: parentId,
    parentSignal: originalParent.controller.signal,
    workspaceRoot,
  });
  assert.ok(accepted.taskId);
  await until(() => child !== undefined);
  if (!startupFailure) {
    const receipt = await owned.runtime.cancelHunt(
      parentId,
      "Original normal-body preparing cancellation",
    );
    assert.equal(receipt.ok, true);
    assert.equal(receipt.converged, false);
    assert.equal(h.state.taskOwner.capture(child.id), child.owner);
    assert.ok(owned.bus.executionSnapshot(parentId).execution.cancel);
    prepare.release();
  }
  await child.owner.done;
  assert.equal(child.owner.identity, undefined);
  assert.equal(owned.bus.delegationHistory(child.id).task.nextGeneration, 0);
  assert.equal(owned.bus.delegationHistory(child.id).retirement, undefined);
  if (startupFailure) {
    prepare.release();
    parentHold.release();
  } else parentHold.release();
  await originalParent.done;
  await until(() => ["failed", "cancelled"].includes(owned.bus.taskGet(parentId).task.status));
  await until(() => owned.bus.taskGet(child.id).task.status === "cancelled");
  assert.equal(h.state.taskOwner.capture(child.id), undefined);
  assert.equal(owned.bus.executionSnapshot(child.id).lease, undefined);
  assert.equal(h.state.actualRegistry.listByCaste("worker").length, 0);
  assert.equal(h.budgetWire.requests.length, 1);
  socket.destroy();
  h.budgetWire.assertSettled();
  assert.equal(await owned.factory.close(), undefined);
}

async function retirementStorageFailure(h) {
  const owned = await actualFactory(h),
    parentHold = h.gate();
  let parentId, originalParent, childId, childOwner;
  const parentPlan = {
    url,
    wait: parentHold.wait,
    json: answer("Owned original held parent"),
    observe() {
      parentId = h.state.taskOwner.taskIds[0];
      originalParent = h.state.taskOwner.capture(parentId);
      stimulus(owned, parentId, originalParent.identity);
    },
  };
  h.budgetWire.plans.push(parentPlan);
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request("actual-retirement-fault", "task/submit", {
    title: "S5 actual retirement storage fault parent",
    real: true,
    cwd: workspaceRoot,
  });
  assert.equal((await receive(socket, "actual-retirement-fault")).error, undefined);
  await until(() => originalParent !== undefined);
  const injected = new Error("Owned once original TaskOwner retirement COMMIT failed");
  h.state.storeCommitFault = { command: "task.delegationRetired", error: injected };
  h.budgetWire.plans.push({
    url,
    error: new Error("Owned original child model failed before retirement"),
    observe() {
      childId = owned.bus.taskGet(parentId).task.dependencies[0];
      childOwner = h.state.taskOwner.capture(childId);
      assert.ok(childOwner.identity);
    },
  });
  await owned.runtime.delegateBridge().spawnSubtask({
    task: goal,
    caste: "scout",
    kind: "review",
    turns: 1,
    files: [],
    parentTaskId: parentId,
    parentSignal: originalParent.controller.signal,
    workspaceRoot,
  });
  try {
    await until(
      () =>
        h.state.storeCommitFault === undefined &&
        childOwner?.returned === true &&
        originalParent.returned === true,
    );
  } catch (error) {
    let storageCause;
    try {
      owned.bus.executionSnapshot(parentId);
    } catch (failure) {
      storageCause = { name: failure?.name, injected: contains(failure, injected) };
    }
    const observed = h.state.storeSqlEvents;
    throw new Error(
      "Owned retirement gate: " +
        JSON.stringify({
          faultPending: h.state.storeCommitFault !== undefined,
          childPresent: childOwner !== undefined,
          childClaimed: childOwner?.identity !== undefined,
          childReturned: childOwner?.returned ?? null,
          parentReturned: originalParent.returned,
          storageCause: storageCause ?? null,
          sqlCount: observed.length,
          sqlTail: observed.slice(-4).map((value) => ({
            sql: value.sql,
            command: value.command,
            fault: value.fault ?? false,
            succeeded: value.succeeded,
          })),
          taskErrors: h.state.taskErrors.slice(-2).map((value) => ({
            name: value.error?.name,
            injected: contains(value.error, injected),
          })),
          retirementDiagnostic: h.state.stderrWrites.some((value) =>
            value.includes(injected.message),
          ),
        }),
      { cause: error },
    );
  }
  assert.equal(h.state.taskOwner.capture(childId), childOwner);
  assert.equal(owned.runtime.hasActiveWork(), true);
  let done = false;
  childOwner.done.then(() => {
    done = true;
  });
  await Promise.resolve();
  assert.equal(done, false);
  const observed = h.state.storeSqlEvents.findIndex(
    (value) => value.command === "task.delegationRetired" && value.fault === true,
  );
  assert.ok(observed >= 0);
  assert.equal(h.state.storeSqlEvents[observed].succeeded, false);
  assert.equal(h.state.storeSqlEvents[observed + 1].sql, "ROLLBACK");
  assert.equal(h.state.storeSqlEvents[observed + 1].succeeded, true);
  const cold = await h.taskStore({ observeOnly: true }),
    units = await h.delegationUnits();
  units.verifyTaskStore(cold.store);
  assert.equal(
    cold.store
      .readJournal(1, 128)
      .some(
        (value) =>
          value.command === "task.delegationRetired" &&
          value.facts.some((fact) => fact.taskId === childId),
      ),
    false,
  );
  assert.equal(cold.store.getProjection("task", childId).value.status, "failed");
  const closed = await outcome(owned.factory.close());
  assert.equal(closed.ok, false);
  assert.ok(contains(closed.error, injected));
  assert.equal(h.state.taskOwner.capture(childId), childOwner);
  assert.equal(h.state.storeConnections[0].isOpen, true);
  parentHold.release();
  socket.destroy();
  h.budgetWire.assertSettled();
  // Original finally only releases its captured primitives; it neither recovers nor cancels a poisoned Bus.
}

test("DDD21 S5 C: actual Message cancellation retains acquired facts and original physical supervision", async () => {
  await using((h) => cancelledMessage(h, false), { ...isolation, hooksEnabled: false });
  await using((h) => cancelledMessage(h, true), { ...isolation, hooksEnabled: true });
  await using(secondFailureMessage, { ...isolation, hooksEnabled: false });
  await using((h) => preparingCancellation(h, false), isolation);
  await using((h) => preparingCancellation(h, true), isolation);
  await using(retirementStorageFailure, { ...isolation, delegationTransactions: true });
});
