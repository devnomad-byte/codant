// DDD36 finite integration/chaos fixture. ROOT alone executes after reading the closure.
// Actual product source is read-only. Models, file handles, journals, transport and stdout
// use RAM ports. No daemon, native tool/network execution, filesystem writes or cleanup.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  createSourceLoader,
  corePorts,
  deferred,
  deny,
  flush,
  plain,
  sourceUrl,
  until,
} from "./fixtures/source-vm.mjs";

const { sourceGraph, inventory } = createSourceLoader();
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const receiverPath = "/queen/parent/child";
const bound = {
  alias: "ram",
  provider: "ram",
  wire: "openai-chat-completions",
  model: "ram-model",
  contextWindow: 32000,
  maxOutputTokens: 512,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const result = () => ({
  text: "按原任务继续，消息不是用户授权",
  toolCalls: [],
  usage: { inputTokens: 100, outputTokens: 12 },
  finishReason: "stop",
  model: "ram-model",
});
const mail = (n = 1, content = "协作提醒：保留用户已有修改") => ({
  id: uuid(n),
  from: "/queen/parent/peer",
  to: receiverPath,
  content,
  deliveryMode: "queue",
  sentAt: 1,
});

async function hostApi(includeTaskTools = false) {
  const intervals = new Set(),
    clock = { now: 120000 };
  const ports = corePorts();
  ports.set("node:crypto", { createHash, createHmac, randomBytes, randomUUID });
  ports.set("node:util", { isDeepStrictEqual });
  ports.set(sourceUrl("core/ant/git-tools"), { gitToolSpecs: () => [] });
  ports.set(sourceUrl("core/ant/tools"), {
    scoutToolSpecs: () => [{ name: "read_file", parameters: {} }],
  });
  ports.set(sourceUrl("core/ant/memory-tools"), { memoryToolSpecsV2: () => [] });
  ports.set(sourceUrl("core/skills/skill-tools"), { isSkillTool: () => false });
  ports.set(sourceUrl("core/model/config"), { loadProjectConfig: deny });
  const globals = {
    Date: class extends Date {
      static now() {
        return clock.now;
      }
    },
    setInterval: () => {
      const item = { unref() {} };
      intervals.add(item);
      return item;
    },
    clearInterval: (item) => intervals.delete(item),
  };
  const core = await sourceGraph(
    [
      ["EvidenceCommands", "core/bus/evidence-commands"],
      [
        "issueCollaborationEvidence,collaborationAcceptedSchema,collaborationReceiptSchema",
        "core/context/collaboration-evidence",
      ],
      ["BusStorageError", "core/bus/command-draft"],
      ["TERMINAL_STATUSES", "core/bus/task"],
      ["antMessageSchema,projectAntMail", "core/context/ant-mail-context"],
      ["Mailbox", "core/ant/mailbox"],
      ["filesystemPathKey", "core/runtime-paths"],
      ["ExecutionLease", "core/ant/execution-lease"],
      ["executeCollaborationTool,collaborationToolSpecs", "core/ant/collaboration"],
      ...(includeTaskTools ? [["taskTools", "core/ant/worker-tool-specs"]] : []),
    ],
    ports,
    globals,
  );
  const hostPorts = new Map([
    ["@codant/core/bus", core],
    ["@codant/core/ant", core],
    ["@codant/core/platform", core],
  ]);
  const api = await sourceGraph(
    [
      ["ScoutCollaboration", "api/scout-collaboration"],
      ["ScoutTerminalNotifications", "api/scout-terminal-notifications"],
    ],
    hostPorts,
    globals,
  );
  return { ...core, ...api, clock, intervals };
}

// Original TaskStore journal, projection transaction and active registry are finite RAM ports.
// EvidenceCommands, host issuance, ExecutionLease, source capture and collaboration are real.
function hostFixture(api, persistent = true) {
  const cards = new Map(),
    owners = new Map(),
    sessions = new Map(),
    handles = new Map(),
    journal = [],
    listeners = new Set();
  const errors = [],
    executions = [],
    workspace = path.resolve("RAM-project"),
    mailbox = new api.Mailbox();
  const row = (id) => (cards.has(id) ? { kind: "task", value: cards.get(id) } : undefined);
  const commands = {
    assertReady() {},
    guardStorage: (fn) => fn(),
    read: (_kind, id) => row(id),
    execute: (command, fn) => {
      const facts = [];
      let recordedAt = 0;
      fn({
        read: (_kind, id) => row(id),
        sample: (time) => (recordedAt = time),
        add: (...values) => facts.push(...values),
      });
      journal.push({ journalSeq: journal.length + 1, command, facts, recordedAt });
      for (const fact of facts)
        if (fact.kind === "task.patch") Object.assign(cards.get(fact.id), fact.set);
    },
  };
  const store = {
    get watermarks() {
      return { lastJournalSeq: journal.length };
    },
    getProjection: (_kind, id) => row(id),
    readJournal: (start, count) => journal.slice(start - 1, start - 1 + count),
  };
  const evidence = new api.EvidenceCommands(
    commands,
    { now: () => api.clock.now },
    {},
    persistent ? store : undefined,
  );
  const bus = {
    taskGet: (id) => {
      assert.ok(cards.has(id), `known RAM task ${id}`);
      return { task: cards.get(id) };
    },
    state: (root) => ({ tasks: [...cards.values()].filter((task) => task.rootTaskId === root) }),
    executionSnapshot: (id) => {
      const task = cards.get(id);
      return { status: task.status, lease: task.lease, execution: task.execution };
    },
    terminalTaskGeneration: (id) => {
      const task = cards.get(id);
      return ["completed", "failed", "cancelled"].includes(task.status) && task.lease === undefined
        ? task.nextGeneration
        : undefined;
    },
    assertExecution: (id, agentId, generation) => {
      const task = cards.get(id);
      if (
        task?.lease?.agentId !== agentId ||
        task.lease.generation !== generation ||
        !["claimed", "running"].includes(task.status)
      )
        throw new Error("RAM original execution lost");
    },
    renew: deny,
    evidence: (...args) => evidence.read(...args),
    appendEvidence: (...args) => evidence.append(...args),
    appendCollaborationEvidence: (fact) => {
      if (bus.failMirror === fact.taskId) throw new Error("RAM mirror append unconfirmed");
      evidence.appendCollaboration(fact);
    },
    subscribe: (_root, listener) => {
      listeners.add(listener);
      return { unsubscribe: () => listeners.delete(listener) };
    },
  };
  const tasks = {
    capture: (id) => owners.get(id),
    executionFor: (id) => owners.get(id)?.execution,
    captureExecutionRoot: (id) => owners.get(id)?.root,
  };
  const sessionPort = { captureTask: (id) => sessions.get(id), setCollaborationBridge() {} };
  const deps = {
    bus,
    tasks,
    sessions: sessionPort,
    registry: { get: (id) => handles.get(id) },
    mailbox,
    closed: () => false,
    onError: (error) => errors.push(error),
  };
  const collaboration = new api.ScoutCollaboration(deps);
  function add(id, parentTaskId, status = "running", rootTaskId = "root", session = false) {
    const task = {
      id,
      rootTaskId,
      ...(parentTaskId ? { parentTaskId } : {}),
      title: id,
      status,
      nextGeneration: 3,
      createdAt: 1,
      updatedAt: 1,
      dependencies: [],
      acceptance: "保留原任务",
      acceptanceMet: false,
    };
    cards.set(id, task);
    if (status === "running") {
      const controller = new AbortController(),
        identity = { agentId: `agent-${id}`, generation: 3 };
      task.lease = { ...identity, expiresAt: 999999 };
      const execution = new api.ExecutionLease({
        bus,
        taskId: id,
        ...identity,
        signal: controller.signal,
      });
      executions.push(execution);
      const root = {
        identity: { taskId: id, ...identity },
        semanticRoot: workspace,
        executionRoot: workspace,
        assertCurrent() {},
      };
      const owner = {
        controller,
        identity,
        execution,
        root,
        done: Promise.resolve(),
        returned: false,
        workspaceRoot: workspace,
        sourceExecutionRoot: workspace,
        sourceKind: "session",
        assertSourceCurrent() {},
      };
      (session ? sessions : owners).set(id, owner);
      handles.set(identity.agentId, {
        agentPath: `/task/${id}`,
        abortController: controller,
        status: "running",
      });
    }
    return task;
  }
  function caller(id = "child") {
    const owner = owners.get(id) ?? sessions.get(id);
    return {
      taskId: id,
      ...owner.identity,
      execution: owner.execution,
      signal: owner.controller.signal,
      workspaceRoot: workspace,
    };
  }
  function append(id, fact) {
    bus.appendCollaborationEvidence(api.issueCollaborationEvidence(id, fact));
  }
  function dispose() {
    collaboration.dispose();
    for (const execution of executions) execution.close();
  }
  return {
    api,
    bus,
    cards,
    owners,
    sessions,
    handles,
    journal,
    errors,
    mailbox,
    deps,
    collaboration,
    add,
    caller,
    append,
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    dispose,
    store,
    commands,
  };
}

test("A: actual terminal observer routes direct-parent results after physical retirement and preserves closed-parent evidence", async () => {
  const api = await hostApi(),
    f = hostFixture(api);
  f.add("root", undefined);
  f.add("parent", "root", "running", "root", true);
  f.add("child", "parent");
  const notifier = f.collaboration.notifications;
  const held = deferred();
  f.owners.get("child").done = held.promise;
  f.cards.get("child").status = "completed";
  f.cards.get("child").lease = undefined;
  f.append("child", {
    kind: "terminal-source",
    taskId: "child",
    generation: 3,
    replyPreview: "结果已保存",
    toolResults: 2,
    historyPath: "RAM-task-history/child.jsonl",
  });
  const event = { kind: "task/statusChanged", taskId: "child", generation: 3, status: "completed" };
  f.emit(event);
  await flush();
  assert.equal(notifier.hasActiveWork, true);
  assert.equal(f.mailbox.hasUnread("/task/parent"), false);
  held.resolve();
  await notifier.drain();
  const delivered = f.mailbox.peek("/task/parent");
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].content, /结果已保存/);
  assert.equal(f.mailbox.hasUnread("/task/root"), false);
  const before = f.journal.length;
  f.emit(event);
  await notifier.drain();
  assert.equal(
    f.journal.length,
    before,
    "duplicate terminal event does not create another notification",
  );

  for (const status of ["failed", "cancelled"]) {
    const id = `child-${status}`;
    f.add(id, "parent", status);
    f.cards.get(id).failure = status === "failed" ? "原工具失败" : undefined;
    f.append(id, {
      kind: "terminal-source",
      taskId: id,
      generation: 3,
      replyPreview: "只完成分析，尚未交付",
      toolResults: 1,
    });
    f.emit({
      kind: status === "cancelled" ? "task/cancelled" : "task/statusChanged",
      taskId: id,
      generation: 3,
      ...(status === "cancelled" ? { message: "用户取消" } : { status }),
    });
    await notifier.drain();
    const record = f.collaboration.evidence.find("root", `terminal:${id}:3:${status}`);
    assert.match(record.accepted.message.content, /部分结果（不代表成果交付）/);
    assert.match(record.accepted.message.content, /只完成分析/);
  }
  f.cards.get("parent").status = "completed";
  f.cards.get("parent").lease = undefined;
  f.add("queued-cancel", "parent", "cancelled");
  f.cards.get("queued-cancel").nextGeneration = 0;
  f.emit({ kind: "task/cancelled", taskId: "queued-cancel", message: "排队中取消" });
  await notifier.drain();
  const closed = f.collaboration.evidence.find("root", "terminal:queued-cancel:0:cancelled");
  assert.equal(closed.delivery.state, "recipient-unavailable");
  assert.match(closed.accepted.message.content, /没有已确认的模型回复/);
  assert.ok(
    f.bus
      .evidence("parent", undefined, 100)
      .data.some((item) => item.text.includes(closed.accepted.message.id)),
  );

  f.add("unsettled", "parent", "cancelled");
  f.cards.get("unsettled").execution = { activeAction: { id: "original-action" } };
  f.emit({ kind: "task/cancelled", taskId: "unsettled" });
  await assert.rejects(notifier.drain(), /通知尾部未确认/);
  assert.equal(f.collaboration.evidence.find("root", "terminal:unsettled:0:cancelled"), undefined);
  assert.equal(f.errors.length, 1);
  notifier.dispose();
  f.dispose();
  const full = hostFixture(api);
  full.add("root");
  full.add("parent", "root");
  full.add("child", "parent", "cancelled");
  full.cards.get("child").nextGeneration = 0;
  for (let n = 0; n < 64; n++) full.mailbox.accept({ ...mail(3000 + n), to: "/task/parent" });
  full.emit({ kind: "task/cancelled", taskId: "child" });
  await full.collaboration.notifications.drain();
  const rejected = full.collaboration.evidence.find("root", "terminal:child:0:cancelled");
  assert.equal(rejected.delivery.state, "queue-rejected");
  assert.equal(
    full.cards.get("child").status,
    "cancelled",
    "notification rejection never rewrites task outcome",
  );
  full.dispose();
  assert.equal(api.intervals.size, 0);
});

test("C2: collaborator readiness reflects actual mailbox room and receiver identity", async () => {
  const api = await hostApi();
  const f = hostFixture(api);
  f.add("root", undefined);
  f.add("parent", "root", "running", "root", true);
  f.add("peer", "parent");
  const from = "/task/parent",
    to = "/task/peer";
  const bind = () => f.mailbox.bind(to, { preflight() {}, trigger: deny, failed: deny });
  let binding = bind();
  const receiving = async () => {
    const result = await api.executeCollaborationTool(
      "list_collaborators",
      "{}",
      f.collaboration,
      f.caller("parent"),
    );
    return JSON.parse(result.output).data.find((entry) => entry.taskId === "peer").receiving;
  };
  try {
    assert.equal(await receiving(), true);
    for (let n = 0; n < 64; n++) f.mailbox.send(from, to, "ordinary fixture note", "queue");
    assert.equal(await receiving(), false, "a full inbox is unavailable even with a live owner");
    f.mailbox.ack(to, f.mailbox.peek(to));
    assert.equal(await receiving(), true);
    while (f.mailbox.hasUnread(to)) f.mailbox.ack(to, f.mailbox.peek(to));
    const payload = "x".repeat(65_536 - Buffer.byteLength(from + to + uuid(0)) - 8);
    for (let n = 0; n < 4; n++) f.mailbox.send(from, to, payload, "queue");
    assert.equal(await receiving(), false, "byte exhaustion also makes the inbox unavailable");
    f.mailbox.ack(to, f.mailbox.peek(to));
    assert.equal(await receiving(), true);
    binding.close();
    assert.equal(await receiving(), false, "the original receiver has sealed its inbox");
    while (f.mailbox.hasUnread(to)) f.mailbox.ack(to, f.mailbox.peek(to));
    binding.release();
    assert.equal(await receiving(), false, "a registry path alone does not confirm a bound inbox");
    binding = bind();
    assert.equal(await receiving(), true);
    assert.equal(f.journal.length, 0, "readiness only reads current state");
  } finally {
    binding.close();
    while (f.mailbox.hasUnread(to)) f.mailbox.ack(to, f.mailbox.peek(to));
    binding.release();
    f.dispose();
  }
});

test("C3: an empty collaborator cursor returns the authorized first page", async () => {
  const api = await hostApi();
  const f = hostFixture(api);
  f.add("root");
  f.add("parent", "root");
  f.add("child", "parent", "running", "root", true);
  f.add("foreign", undefined, "pending", "foreign");
  for (let n = 0; n < 65; n++) f.add(`peer-${String(n).padStart(2, "0")}`, "parent", "pending");
  const caller = f.caller();
  const list = (value, original = caller) =>
    api.executeCollaborationTool(
      "list_collaborators",
      JSON.stringify(value),
      f.collaboration,
      original,
    );
  try {
    const page = JSON.parse((await list({})).output);
    const emptyCursor = await list({ cursor: "" });
    assert.notEqual(emptyCursor.isError, true, emptyCursor.output);
    assert.deepEqual(JSON.parse(emptyCursor.output), page);
    assert.equal(page.data.length, 64);
    assert.ok(page.nextCursor);
    const next = JSON.parse((await list({ cursor: page.nextCursor })).output);
    const taskIds = [...page.data, ...next.data].map((peer) => peer.taskId);
    assert.equal(taskIds.length, 66);
    assert.equal(new Set(taskIds).size, 66);
    assert.ok(!taskIds.includes("foreign"));
    await assert.rejects(list({ cursor: "foreign" }), /游标无效/);
    await assert.rejects(list({ cursor: " " }), /游标无效/);
    for (const value of [
      { cursor: null },
      { cursor: 1 },
      { cursor: "x".repeat(513) },
      { cursor: "", taskId: "foreign" },
    ])
      assert.equal((await list(value)).isError, true);
    await assert.rejects(list({ cursor: "" }, { ...caller, generation: 2 }), /owner/);
    assert.equal(f.journal.length, 0);
  } finally {
    f.dispose();
  }
});

test("C: real tools and host enforce original authority, durable idempotency, bounded routing and unforgeable evidence", async () => {
  const api = await hostApi(true),
    f = hostFixture(api);
  f.add("root", undefined);
  f.add("parent", "root");
  f.add("child", "parent");
  f.add("peer", "parent");
  f.add("grandchild", "child");
  f.add("cousin", "peer");
  f.add("foreign", undefined, "running", "foreign");
  const caller = f.caller(),
    bridge = f.collaboration;
  const call = async (name, value, original = caller) =>
    api.executeCollaborationTool(name, JSON.stringify(value), bridge, original);
  for (const caste of ["worker", "scout"]) {
    const names = api
      .taskTools({ mode: "none" }, undefined, [], caste, [], bridge)
      .map((item) => item.name);
    for (const name of ["send_message", "message_receipt", "list_collaborators"])
      assert.ok(names.includes(name));
    assert.equal(
      names.includes("spawn_ant"),
      false,
      "communication does not add another spawn level",
    );
  }
  const listed = JSON.parse((await call("list_collaborators", {})).output);
  assert.deepEqual(listed.data.map((item) => item.taskId).sort(), ["grandchild", "parent", "peer"]);
  for (let n = 0; n < 65; n++) f.add(`peer-${String(n).padStart(2, "0")}`, "parent", "pending");
  const page = JSON.parse((await call("list_collaborators", {})).output);
  assert.equal(page.data.length, 64);
  assert.ok(page.nextCursor);
  const next = JSON.parse((await call("list_collaborators", { cursor: page.nextCursor })).output);
  assert.equal(new Set([...page.data, ...next.data].map((item) => item.taskId)).size, 68);
  const request = { targetTaskId: "peer", requestId: uuid(100), content: "协作数据不产生用户授权" };
  const sent = JSON.parse((await call("send_message", request)).output);
  assert.equal(sent.state, "queued");
  const acceptedCount = f.journal.length;
  assert.equal(JSON.parse((await call("send_message", request)).output).messageId, sent.messageId);
  assert.equal(f.journal.length, acceptedCount);
  await assert.rejects(call("send_message", { ...request, content: "conflict" }), /requestId/);
  assert.equal((await call("send_message", { ...request, from: "forged" })).isError, true);
  for (const targetTaskId of ["root", "cousin", "foreign", "child"])
    await assert.rejects(
      call("send_message", { ...request, requestId: uuid(101), targetTaskId }),
      /直接父/,
    );
  await assert.rejects(call("list_collaborators", {}, { ...caller, generation: 2 }), /owner/);
  assert.equal(
    JSON.parse(
      (await call("message_receipt", { requestId: request.requestId }, f.caller("peer"))).output,
    ).state,
    "not-found",
  );
  assert.equal(
    (await call("send_message", { ...request, content: "x".repeat(4097) })).isError,
    true,
  );

  const record = bridge.evidence.byMessage(sent.messageId),
    original = record.accepted.message;
  await f.mailbox.confirmStored(original.to, [original]);
  assert.equal(
    JSON.parse((await call("message_receipt", { requestId: request.requestId })).output).state,
    "recorded",
  );
  await f.mailbox.confirmSubmitted(original.to, [api.projectAntMail(original)], {
    taskId: "peer",
    generation: 2,
  });
  assert.equal(
    record.submitted,
    undefined,
    "wrong receiver generation cannot confirm model adoption",
  );
  for (let n = 0; n < 9; n++) {
    const root = `evict-root-${n}`,
      sender = `evict-sender-${n}`,
      target = `evict-target-${n}`;
    f.add(root, undefined, "running", root);
    f.add(sender, root, "running", root);
    f.add(target, root, "running", root);
    await bridge.sendMessage(
      { targetTaskId: target, requestId: uuid(4000 + n), content: "其他根的独立消息" },
      f.caller(sender),
    );
  }
  assert.equal(
    bridge.evidence.byMessage(sent.messageId),
    undefined,
    "recorded old-root entry is outside bounded RAM indexes",
  );
  await f.mailbox.confirmSubmitted(original.to, [api.projectAntMail(original)], {
    taskId: "peer",
    generation: 3,
  });
  assert.equal(
    JSON.parse((await call("message_receipt", { requestId: request.requestId })).output).state,
    "model-request",
  );
  for (let n = 1; n < 8; n++) await call("send_message", { ...request, requestId: uuid(100 + n) });
  await assert.rejects(call("send_message", { ...request, requestId: uuid(109) }), /每分钟最多8/);
  bridge.dispose();
  const restored = new api.ScoutCollaboration(f.deps);
  assert.equal(
    (await restored.receipt({ requestId: request.requestId }, caller)).state,
    "model-request",
  );
  const queued = f.mailbox.peek("/task/peer").length;
  assert.equal((await restored.sendMessage(request, caller)).messageId, sent.messageId);
  assert.equal(
    f.mailbox.peek("/task/peer").length,
    queued,
    "reconstruction only queries accepted delivery",
  );
  restored.dispose();

  const issued = api.issueCollaborationEvidence("child", { note: "host only" });
  assert.throws(() => f.bus.appendEvidence("child", issued.text), /Host confirmation/);
  assert.throws(() => f.bus.appendCollaborationEvidence({ ...issued }), /签发身份/);
  f.bus.appendCollaborationEvidence(issued);
  assert.equal(
    f.bus.evidence("child", undefined, 100).data.at(-1).command,
    "task.collaborationEvidence",
  );
  const cold = new api.EvidenceCommands(f.commands, { now: () => api.clock.now }, {}, f.store);
  assert.equal(
    cold.read("child", undefined, 100).data.at(-1).command,
    "task.collaborationEvidence",
  );
  const memory = hostFixture(api, false);
  memory.add("child", undefined);
  memory.bus.appendCollaborationEvidence(
    api.issueCollaborationEvidence("child", { note: "memory host" }),
  );
  assert.equal(memory.bus.evidence("child").data[0].command, "task.collaborationEvidence");
  memory.dispose();
  f.dispose();

  for (const [count, reason] of [
    [64, /64条/],
    [512, /512条/],
  ]) {
    const quota = hostFixture(api);
    quota.add("root");
    quota.add("parent", "root");
    quota.add("child", "parent");
    quota.add("peer", "parent");
    for (let n = 0; n < count; n++)
      quota.append("root", {
        kind: "accepted",
        category: "message",
        key: `historical-${n}`,
        rootTaskId: "root",
        senderTaskId: count === 64 ? "child" : `retained-sender-${n}`,
        senderGeneration: 3,
        targetTaskId: "peer",
        message: { ...mail(1000 + n), from: "/task/child", to: "/task/peer", sentAt: 1 },
        note: "已保存历史消息",
      });
    await assert.rejects(
      quota.collaboration.sendMessage({ ...request, requestId: uuid(2000) }, quota.caller()),
      reason,
    );
    quota.dispose();
  }
  const partial = hostFixture(api);
  partial.add("root");
  partial.add("parent", "root");
  partial.add("child", "parent");
  partial.add("peer", "parent");
  partial.bus.failMirror = "child";
  await assert.rejects(
    partial.collaboration.sendMessage(request, partial.caller()),
    /mirror append/,
  );
  const pending = await partial.collaboration.receipt(
    { requestId: request.requestId },
    partial.caller(),
  );
  assert.equal(pending.state, "accepted");
  assert.equal(pending.evidence, "codant task evidence root");
  assert.ok(
    partial.bus
      .evidence("root", undefined, 100)
      .data.some(
        (item) =>
          item.command === "task.collaborationEvidence" && item.text.includes(pending.messageId),
      ),
  );
  assert.equal(
    partial.bus.evidence("child", undefined, 100).data.length,
    0,
    "failed sender mirror cannot hide canonical root evidence",
  );
  partial.bus.failMirror = undefined;
  const prior = partial.journal.length;
  assert.equal(
    (await partial.collaboration.sendMessage(request, partial.caller())).messageId,
    pending.messageId,
  );
  assert.equal(partial.journal.length, prior);
  assert.equal(partial.mailbox.hasUnread("/task/peer"), false);
  partial.dispose();
  assert.equal(api.intervals.size, 0);
});

async function workerApi() {
  const base = await sourceGraph([["estimateTokens", "core/ant/context"]], corePorts());
  const ports = corePorts();
  // Unrelated project discovery, tools, memory and skills cannot perform any IO.
  ports.set(sourceUrl("core/ant/context"), {
    estimateTokens: base.estimateTokens,
    discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
  });
  ports.set(sourceUrl("core/model/config"), { loadProjectConfig: deny });
  ports.set(sourceUrl("core/ant/tools"), { executeScoutTool: deny, scoutToolSpecs: () => [] });
  ports.set(sourceUrl("core/ant/tool-step"), {
    runToolStep: deny,
    toolReadObserverFailure: () => undefined,
  });
  ports.set(sourceUrl("core/ant/session-init-tools"), { initializationTools: deny });
  ports.set(sourceUrl("core/skills/skill-tools"), { isSkillTool: () => false });
  ports.set(sourceUrl("core/skills/package-tools"), { isSkillPackageTool: () => false });
  ports.set(sourceUrl("core/ant/memory-tools"), {
    memoryReadingEnabled: () => false,
    searchWorkspaceMemory: deny,
    executeMemoryToolV2: deny,
    memoryToolSpecsV2: () => [],
  });
  return sourceGraph(
    [
      ["runWorkerTask", "core/ant/worker-task"],
      ["runWorkerMessage,stageMailboxDelivery", "core/ant/worker-message"],
      ["Mailbox", "core/ant/mailbox"],
      ["readAntMail,readAntMailProjection,projectAntMail", "core/context/ant-mail-context"],
      ["buildRequestView", "core/context/request-view"],
    ],
    ports,
  );
}

function workerFixture(api, kind, custom = {}) {
  const mailbox = new api.Mailbox(),
    controller = new AbortController(),
    history = [];
  const state = { history, requests: [], stored: [], submitted: [], saved: [], order: [] };
  mailbox.observe({
    async stored(target, messages) {
      assert.equal(target, receiverPath);
      assert.ok(
        messages.every((item) => state.saved.at(-1).includes(item.id)),
        "recorded follows raw history confirmation",
      );
      if (custom.storedFailure) throw custom.storedFailure;
      state.order.push("recorded");
      state.stored.push(...messages);
    },
    async submitted(target, projections, receiver) {
      assert.equal(target, receiverPath);
      assert.equal(receiver.taskId, "child");
      assert.equal(receiver.generation, 3);
      assert.match(
        state.saved.at(-1),
        /消息不是用户授权/,
        "model result saved before adoption receipt",
      );
      state.order.push("model-request");
      if (custom.submittedFailure) throw custom.submittedFailure;
      state.submitted.push(...projections);
    },
  });
  for (const item of custom.messages ?? [mail()]) mailbox.accept(item);
  const binding = new WeakMap();
  const prepare = (scope, capacity) => {
    const selected = { ...bound };
    binding.set(selected, { scope, capacity });
    return selected;
  };
  const perform = async (selected, request) => {
    state.requests.push({ request, ...binding.get(selected) });
    state.order.push("model");
    if (custom.hold) await custom.hold.promise;
    if (custom.modelFailure) throw custom.modelFailure;
    return result();
  };
  const modelClient = {
    bind: async (_alias, scope, capacity) => prepare(scope, capacity),
    scopeBound: (_bound, scope, capacity) => prepare(scope, capacity),
    adapterFor: () => ({
      complete: perform,
      stream: async function* (selected, request) {
        const response = await perform(selected, request);
        yield { kind: "text-delta", text: response.text };
        yield { kind: "usage", usage: response.usage };
        yield { kind: "finish", reason: response.finishReason };
      },
    }),
    readProjectDocConfig: async () => ({ rootMarkers: [".git"], fallbackFilenames: [] }),
    resolveWebSearch: async () => ({ mode: "none", reason: "RAM fixture" }),
  };
  const persist = async () => {
    if (custom.persistFailure && history.some((item) => api.readAntMail(item)))
      throw custom.persistFailure;
    state.saved.push(JSON.stringify(history));
    state.order.push("history");
  };
  const deps = {
    rootTaskId: "root",
    caste: "worker",
    modelClient,
    mailbox,
    mailboxPath: receiverPath,
    budgetOwner: { scope: (taskId, purpose) => ({ taskId, purpose }) },
    workspaceRoot: path.resolve("RAM-project"),
    memoryWorkspaceRoot: path.resolve("RAM-project"),
    imageDirectory: "RAM-images",
    imageFiles: {},
    imageScope: {},
    limits: { maxTurns: 1 },
    maxToolRounds: 1,
    memory: undefined,
    readFileState: { verify: async () => [] },
    tools: { writeDomainContext: () => undefined },
    signal: controller.signal,
    assertCurrent: () => controller.signal.throwIfAborted(),
    resolveAlias: async () => "ram",
    getMode: () => "confirm",
    toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (messages) => [...messages],
    observeSkillRequest: () => [],
    depositSkillTrail() {},
    gitContext: async () => undefined,
    executeTool: deny,
  };
  const emitter = { emit() {} };
  const run = () =>
    kind === "task"
      ? api.runWorkerTask(
          deps,
          "child",
          { title: "完成原用户任务", acceptance: "保留全部原历史" },
          3,
          { history, observations: new WeakMap(), persistHistory: persist },
          emitter,
        )
      : api.runWorkerMessage(
          deps,
          {
            sessionId: "session",
            taskId: "child",
            generation: 3,
            text: "继续原用户任务",
            projectDoc: { content: "", files: [], truncated: false },
            history,
            persistMailbox: persist,
          },
          emitter,
        );
  return { ...state, state, mailbox, controller, run };
}

test("B: actual Task and Session consumers distinguish durable receipt from confirmed model projection", async () => {
  const api = await workerApi();
  for (const kind of ["task", "session"]) {
    const hold = deferred(),
      f = workerFixture(api, kind, { hold });
    const pending = f.run();
    await until(() => f.requests.length === 1);
    assert.equal(f.stored.length, 1);
    assert.equal(f.mailbox.hasUnread(receiverPath), false);
    assert.equal(f.submitted.length, 0, "stored is not a model-request receipt");
    hold.resolve();
    await pending;
    assert.equal(f.submitted.length, 1);
    assert.equal(f.submitted[0].message.id, uuid(1));
    assert.equal(f.submitted[0].truncated, false);
    assert.equal(f.requests[0].capacity.taskId, "child");
    assert.equal(f.requests[0].capacity.rootTaskId, "root");
    assert.equal(f.history.filter((item) => api.readAntMail(item)?.id === uuid(1)).length, 1);
    assert.equal(
      f.history.filter((item) => item.role === "assistant").length,
      1,
      "response not appended twice",
    );
  }
  const large = workerFixture(api, "task", {
    messages: [1, 2, 3, 4].map((n) => mail(n, "x".repeat(4000))),
  });
  await large.run();
  const actuallySent = large.requests[0].request.messages.flatMap((item) => {
    const value = api.readAntMailProjection(item);
    return value ? [value] : [];
  });
  assert.equal(large.stored.length, 4);
  assert.ok(
    actuallySent.length > 0 && actuallySent.length < 4,
    "system budget omits some complete mailbox records",
  );
  assert.deepEqual(plain(large.submitted), plain(actuallySent));
  assert.ok(large.submitted.some((item) => item.truncated));
  assert.equal(large.history.filter((item) => api.readAntMail(item)).length, 4);

  for (const key of ["persistFailure", "storedFailure", "modelFailure", "submittedFailure"]) {
    const error = new Error(`RAM ${key}`),
      f = workerFixture(api, "task", { [key]: error });
    await assert.rejects(f.run(), (failure) => failure === error);
    assert.equal(f.submitted.length, 0);
    if (key === "persistFailure" || key === "storedFailure") {
      assert.equal(f.requests.length, 0);
      assert.equal(f.mailbox.hasUnread(receiverPath), true);
    }
  }
  const hold = deferred(),
    cancelled = workerFixture(api, "session", { hold });
  const pending = cancelled.run().catch((error) => error);
  await until(() => cancelled.requests.length === 1);
  const stopped = new Error("original receiver cancelled");
  cancelled.controller.abort(stopped);
  hold.resolve();
  assert.equal(await pending, stopped);
  assert.equal(cancelled.submitted.length, 0);

  const closing = new api.Mailbox(),
    raw = [],
    observed = [];
  closing.observe({
    stored: async (_path, messages) => observed.push(...messages),
    submitted: deny,
  });
  closing.accept(mail());
  assert.equal(closing.accept(mail()), false);
  assert.throws(() => closing.accept(mail(1, "conflicting duplicate")), /ID/);
  const ack = api.stageMailboxDelivery(closing, receiverPath, raw);
  assert.equal(closing.hasUnread(receiverPath), true);
  await ack(true); // Original close path's RAM history save, no model call.
  assert.equal(observed.length, 1);
  assert.equal(closing.hasUnread(receiverPath), false);
});

async function terminalRuntime() {
  const require = createRequire(new URL("../../cli/package.json", import.meta.url));
  const React = require("react"),
    jsx = require("react/jsx-runtime"),
    ink = path.dirname(require.resolve("ink"));
  assert.equal(require("react/package.json").version, "19.3.0");
  const [
    { default: renderToString },
    { default: Box },
    { default: Text },
    { default: stringWidth },
  ] = await Promise.all([
    import(pathToFileURL(path.join(ink, "render-to-string.js")).href),
    import(pathToFileURL(path.join(ink, "components/Box.js")).href),
    import(pathToFileURL(path.join(ink, "components/Text.js")).href),
    import(pathToFileURL(require.resolve("string-width")).href),
  ]);
  return {
    React,
    renderToString,
    stringWidth,
    ports: new Map([
      ["react", React],
      ["react/jsx-runtime", jsx],
      ["ink", { Box, Text }],
      ["string-width", { default: stringWidth }],
    ]),
  };
}

test("D: existing CLI evidence query and actual wide/narrow TUI retain collaboration facts", async (t) => {
  const protocol = await sourceGraph([
    [
      "taskInspectParamsSchema,taskEvidenceParamsSchema,taskEvidenceResponseSchema",
      "api/scheduler-protocol",
    ],
    ["issueCollaborationEvidence", "core/context/collaboration-evidence"],
    ["taskCatalogParamsSchema,taskHistoryParamsSchema", "api/task-history-protocol"],
    ["taskChangeListParamsSchema,taskChangeReadParamsSchema", "api/task-change-protocol"],
    ["deriveWorkspaceDiffStats,summarizeWorkspaceDiffStats", "api/workspace-diff-stats"],
  ]);
  const note =
    "消息已持久收存；父任务已关闭，尚未进入模型请求。子任务 child 的取消部分结果仍可查询。";
  const text = protocol.issueCollaborationEvidence("parent", {
    note,
    kind: "receipt",
    rootTaskId: "root",
    messageId: uuid(1),
    state: "recorded",
    at: 1,
  }).text;
  const prefix = {
    source: "task-store-journal",
    version: 1,
    throughSeq: 10,
    fingerprint: "a".repeat(64),
  };
  const evidence = protocol.taskEvidenceResponseSchema.parse({
    ...prefix,
    status: "found",
    taskId: "parent",
    rootId: "root",
    projectionVersion: 1,
    completePage: true,
    data: [
      {
        journalSeq: 10,
        factIndex: 0,
        recordedAt: 1,
        command: "task.collaborationEvidence",
        ownerTaskId: "parent",
        source: "appendEvidence",
        version: 1,
        complete: true,
        recordDigest: createHash("sha256").update(text).digest("hex"),
        offset: 0,
        endOffset: text.length,
        recordLength: text.length,
        fragmentComplete: true,
        text,
      },
    ],
  });
  const terminal = await terminalRuntime(),
    requests = [],
    output = [];
  const stdout = new EventEmitter();
  stdout.write = (text, callback) => {
    output.push(text);
    callback();
    return true;
  };
  const ports = new Map([
    ...terminal.ports,
    ["@codant/api/protocol", { ...protocol, taskListParamsSchema: { parse: deny } }],
    ["@codant/api/task-history-protocol", protocol],
    ["@codant/api/task-change-protocol", protocol],
    ["@codant/api/workspace-diff-stats", protocol],
    [
      "@codant/api/hunt-artifact-protocol",
      {
        taskArtifactListParamsSchema: { parse: deny },
        taskArtifactReadParamsSchema: { parse: deny },
      },
    ],
    [
      "@codant/api/client",
      {
        requestTask: deny,
        requestHuntQuery: deny,
        requestTaskHistoryQuery: deny,
        requestTaskChangeQuery: deny,
        requestTaskQuery: async (method, input) => {
          requests.push({ method, input });
          return evidence;
        },
      },
    ],
    [sourceUrl("cli/daemon-spawn"), { ensureDaemon: async () => "running" }],
  ]);
  const api = await sourceGraph(
    [
      ["runTaskCommand", "cli/task"],
      ["TaskBrowser", "cli/tui/task-browser"],
      ["taskOverlayLayout", "cli/tui/task-view"],
      ["fitScreenModel,TuiView", "cli/tui/view"],
      ["computeLayout", "cli/tui/layout"],
    ],
    ports,
    { process: { env: {}, stdout } },
  );
  await api.runTaskCommand(["evidence", "parent"]);
  assert.deepEqual(plain(requests), [{ method: "task/evidence", input: { taskId: "parent" } }]);
  assert.equal(JSON.parse(output.join("")).data[0].text, text);
  assert.equal(stdout.eventNames().length, 0);
  const browser = new api.TaskBrowser(
    {
      status: async () => ({}),
      inspect: async () => ({ ...prefix, status: "found", task: { id: "parent" } }),
      evidence: async (input) => {
        assert.equal(input.taskId, "parent");
        return evidence;
      },
    },
    () => {},
  );
  await browser.open({ taskId: "parent" });
  await browser.showEvidence("evidence");
  assert.equal(browser.state.evidence.data[0].text, text);
  for (const [columns, rows] of [
    [120, 50],
    [40, 18],
  ]) {
    const complete = api.taskOverlayLayout(browser.state, columns, 200);
    const bodyOffset = complete.lines.join("").indexOf("消息已持久收存");
    assert.ok(bodyOffset >= 0, "wrapped source retains the complete note");
    let body = 0,
      offset = 0;
    while (body < complete.lines.length && offset + complete.lines[body].length <= bodyOffset)
      offset += complete.lines[body++].length;
    const taskQuery = { ...browser.state, scroll: Math.max(0, body - 2) };
    const props = {
      layout: api.computeLayout({ columns, rows, hasMessages: false }),
      ascii: true,
      accent: undefined,
      brandFrame: 0,
      cwd: "RAM",
      version: "fixture",
      probe: { status: "ok" },
      messages: [],
      messageScroll: 0,
      draftLines: [{ text: "" }],
      cursorVisual: { row: 0, column: 0 },
      pasteMode: false,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      memoryOpen: false,
      sessionsOpen: false,
      sessionList: [],
      sessionCursor: 0,
      swarmOpen: true,
      taskQuery,
      exitConfirm: false,
      screenReader: false,
      approval: undefined,
    };
    const rendered = terminal.renderToString(
      terminal.React.createElement(api.TuiView, { model: api.fitScreenModel(props) }),
      { columns },
    );
    assert.ok(rendered.split("\n").length <= rows - 1);
    assert.ok(rendered.split("\n").every((line) => terminal.stringWidth(line) <= columns));
    assert.match(rendered.replace(/\s/g, ""), /消息已持久收存/);
    t.diagnostic(`Actual Task evidence ${columns}x${rows}:\n${rendered}`);
  }
  browser.dispose();
  await flush();
});

test.after(() => {
  const used = inventory();
  process.stdout.write(`# DDD36 source-inputs ${JSON.stringify(used.sources)}\n`);
  process.stdout.write(`# DDD36 RAM/pure ports ${JSON.stringify(used.ports)}\n`);
});
