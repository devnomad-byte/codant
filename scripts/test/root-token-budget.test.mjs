// DDD21 S4 only. ROOT sole NEW/failed executor after the final source gates.
// Real factory/ModelClient/wires/http/SSE/budget facts; fixed memory HTTP and fileless SQL.
// All native actuators remain DENY. Original using/close and existing test bodies are unchanged.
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

const isolation = { budgetWire: true, subtaskWorktreeDeclined: true, schedulerState: true };
const endpoint = (wire) =>
  "https://memory.invalid/v1/" +
  {
    "openai-chat-completions": "chat/completions",
    "anthropic-messages": "messages",
    "openai-responses": "responses",
  }[wire];
const config = (
  wire = "openai-chat-completions",
  budget = 1_000_000,
  retry = 0,
  output = 32,
  baseUrl = "https://memory.invalid/v1",
) => `default_model="fixture"
[providers.fixture]
type="${wire}"
base_url="${baseUrl}"
auth="none"
request_max_retries=${retry}
[models.fixture]
provider="fixture"
model="actual-fixture-model"
max_output_tokens=${output}
[scheduler]
max_parallel_ants=3
threshold_persist=false
shared_token_budget=${budget}
`;
const usage = (wire, input, output) =>
  wire === "openai-chat-completions"
    ? {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: input + output,
        prompt_tokens_details: { cached_tokens: 3 },
        completion_tokens_details: { reasoning_tokens: 2 },
      }
    : wire === "anthropic-messages"
      ? {
          input_tokens: input,
          output_tokens: output,
          cache_creation_input_tokens: 4,
          cache_read_input_tokens: 6,
          cache_creation: { ephemeral_5m_input_tokens: 4 },
        }
      : {
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
          input_tokens_details: { cached_tokens: 3 },
          output_tokens_details: { reasoning_tokens: 2 },
        };
const payload = (wire, input = 10, output = 7, text = "Owned wire answer") =>
  wire === "openai-chat-completions"
    ? {
        model: "actual-fixture-model",
        choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: usage(wire, input, output),
      }
    : wire === "anthropic-messages"
      ? {
          type: "message",
          model: "actual-fixture-model",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          usage: usage(wire, input, output),
        }
      : {
          model: "actual-fixture-model",
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
          ],
          usage: usage(wire, input, output),
        };
const event = (value) =>
  "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\n\n";
const stream = (wire) =>
  wire === "openai-chat-completions"
    ? [
        event({
          choices: [{ delta: { content: "Owned streamed answer" } }],
          usage: usage(wire, 10, 3),
        }),
        event({ choices: [{ delta: {}, finish_reason: "stop" }], usage: usage(wire, 20, 9) }),
        event("[DONE]"),
      ]
    : wire === "anthropic-messages"
      ? [
          event({ type: "message_start", message: { usage: usage(wire, 10, 3) } }),
          event({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "Owned streamed answer" },
          }),
          event({ type: "content_block_stop", index: 0 }),
          event({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: usage(wire, 20, 9),
          }),
          event({ type: "message_stop" }),
        ]
      : [
          event({
            type: "response.created",
            response: { status: "in_progress", usage: usage(wire, 10, 3) },
          }),
          event({ type: "response.output_text.delta", delta: "Owned streamed answer" }),
          event({
            type: "response.completed",
            response: { status: "completed", output: [], usage: usage(wire, 20, 9) },
          }),
        ];
async function setup(h, budget = 1_000_000) {
  h.configFiles.set(path.join(dir, "config.toml"), config("openai-chat-completions", budget));
  const factory = await h.factory();
  assert.equal(h.state.factoryModelClients.length, 1);
  assert.equal(h.state.budgetOwners.length, 1, "Actual default factory must own the shared budget");
  return {
    factory,
    bus: factory.swarm.bus,
    runtime: factory.swarm.scoutRuntime,
    client: h.state.factoryModelClients[0],
    owner: h.state.budgetOwners[0],
    units: await h.budgetUnits(),
  };
}
function root(owned, title) {
  const task = owned.bus.submit({ title, kind: "code" });
  owned.owner.initialize(task.id);
  return task.id;
}
function facts(bus, id) {
  let cursor;
  const result = [];
  let pages = 0;
  do {
    assert.ok(++pages <= 8);
    const page = bus.evidence(id, cursor, 100);
    for (const entry of page.data) {
      let value;
      try {
        value = JSON.parse(entry.text);
      } catch {
        continue;
      }
      if (value?.source === "root-token-budget") {
        assert.equal(entry.complete, true);
        assert.equal(entry.source, "appendEvidence");
        assert.equal(entry.version, 1);
        result.push(value);
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return { values: result, pages };
}
async function binding(h, owned, id, wire, retry = 0, purpose = "task") {
  h.configFiles.set(
    path.join(dir, "config.toml"),
    config(wire, owned.owner.snapshot(id).limit, retry),
  );
  const scope = owned.owner.scope(id, purpose),
    bound = await owned.client.bind("fixture", scope);
  assert.ok(Object.isFrozen(bound) && Object.isFrozen(scope));
  assert.equal(bound.budgetScope, scope);
  assert.equal(bound.wire, wire);
  assert.equal(scope.rootId, owned.bus.taskGet(id).task.rootTaskId);
  return { scope, bound, adapter: owned.client.adapterFor(bound) };
}
const request = (signal) => ({
  messages: [{ role: "user", content: "Owned budget request" }],
  signal,
});
const answerStream = (text) => [
  event({
    choices: [{ delta: { content: text }, finish_reason: "stop" }],
    usage: usage("openai-chat-completions", 20, 9),
  }),
  event("[DONE]"),
];
const readStream = [
  event({
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "owned-budget-read",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"a.txt"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: usage("openai-chat-completions", 10, 7),
  }),
  event("[DONE]"),
];
const summary =
  "## 任务意图\n完成原会话请求。\n## 生效约束\n保留原预算与权限。\n## 已完成\n只读取了有界 Map 内容。\n## 未知与风险\n原生端点未验证。\n## 下一步计划\n基于原事实继续回答。";

async function sessionSend(h, owned, managed, socket, responseId, text, plans) {
  const before = h.state.budgetBindings.length;
  h.budgetWire.plans.push(...plans);
  socket.request(responseId, "session/send", { sessionId: managed.session.id, text });
  const reply = await receive(socket, responseId);
  assert.equal(reply.error, undefined);
  const bindings = h.state.budgetBindings.slice(before),
    message = bindings.find((value) => value.scope?.purpose === "message");
  assert.ok(message, "Actual Session→WorkerMessage must bind its original task scope");
  assert.equal(message.scope.rootId, message.scope.taskId);
  assert.equal(owned.runtime.sessions.captureTask(message.scope.taskId), undefined);
  assert.equal(owned.bus.executionSnapshot(message.scope.taskId).lease, undefined);
  return { reply: reply.result.reply, bindings, rootId: message.scope.rootId };
}

async function actualTask(h, owned, title, plans, approveWeb = false) {
  const hold = h.gate();
  plans[0].wait = hold.wait;
  const first = h.budgetWire.requests.length + 1;
  h.budgetWire.plans.push(...plans);
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request("owned-budget-task", "task/submit", { title, real: true, cwd: workspaceRoot });
  const reply = await receive(socket, "owned-budget-task");
  assert.equal(reply.error, undefined);
  const id = reply.result.taskId;
  await until(
    () =>
      h.budgetWire.requests.length === first &&
      h.state.taskOwner.capture(id)?.identity !== undefined,
  );
  const original = h.state.taskOwner.capture(id);
  assert.equal(owned.bus.executionSnapshot(id).lease.agentId, original.identity.agentId);
  hold.release();
  if (approveWeb) {
    let done = false;
    original.done.then(() => {
      done = true;
    });
    const approved = new Set();
    while (!done) {
      await until(
        () =>
          done ||
          socket.frames.some(
            (frame) =>
              frame.method === "approval/request" && !approved.has(frame.params.approvalId),
          ),
      );
      if (done) break;
      const approval = socket.frames.find(
        (frame) => frame.method === "approval/request" && !approved.has(frame.params.approvalId),
      ).params;
      assert.ok(approved.size < 2);
      assert.equal(approval.tool, "web_search");
      approved.add(approval.approvalId);
      const responseId = "owned-kimi-approval-" + approved.size;
      socket.request(responseId, "approval/respond", {
        approvalId: approval.approvalId,
        decision: "approved",
      });
      assert.equal((await receive(socket, responseId)).error, undefined);
    }
    assert.equal(approved.size, 2, "Each fixed memory search uses the original approval consumer");
  }
  await original.done;
  assert.equal(h.state.taskOwner.capture(id), undefined);
  assert.equal(owned.bus.executionSnapshot(id).lease, undefined);
  assert.ok(
    h.state.taskResults.some((value) => value.taskId === id && value.result.kind === "answer"),
  );
  assert.equal(
    owned.bus.taskGet(id).task.status,
    "failed",
    "A provider answer cannot fabricate original host acceptance",
  );
  return { id, original, socket };
}

async function heldParent(h, owned, plan) {
  const hold = h.gate();
  plan.wait = hold.wait;
  h.budgetWire.plans.push(plan);
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request("owned-budget-parent", "task/submit", {
    title: "Owned shared budget parent",
    real: true,
    cwd: workspaceRoot,
  });
  const reply = await receive(socket, "owned-budget-parent");
  assert.equal(reply.error, undefined);
  const id = reply.result.taskId;
  await until(
    () =>
      h.budgetWire.requests.length === 1 && h.state.taskOwner.capture(id)?.identity !== undefined,
  );
  const original = h.state.taskOwner.capture(id);
  assert.equal(owned.runtime.budgetOwner, owned.owner);
  assert.equal(owned.bus.executionSnapshot(id).lease.agentId, original.identity.agentId);
  return { id, original, socket, hold };
}
const childInput = (parent, task, files) => ({
  task,
  files,
  caste: "worker",
  kind: "code",
  turns: 1,
  parentTaskId: parent.id,
  parentSignal: parent.original.controller.signal,
  workspaceRoot,
});

test("DDD21 S4 A: actual factory parent/children share live reservations; refund wakes queue and permanent unknown refuses before IDs", async () => {
  let originalParentReservation;
  await using(
    async (h) => {
      h.project("a.txt", "Owned declared a\n");
      h.project("b.txt", "Owned declared b\n");
      const owned = await setup(h, 60000),
        wire = "openai-chat-completions",
        url = endpoint(wire);
      const parent = await heldParent(h, owned, { url, json: payload(wire) });
      const tool = h.budgetWire.requests[0].body.tools.find(
        (value) => value.function.name === "spawn_ant",
      );
      assert.ok(tool);
      assert.match(tool.function.description, /父子任务共享原根 token 预算/);
      assert.doesNotMatch(tool.function.description, /独立 token 预算/);
      for (let observation = 0; observation < 3; observation++)
        owned.bus.deposit(
          parent.id,
          parent.original.identity.agentId,
          parent.original.identity.generation,
          "trail",
          10,
          "Owned original scheduling observation",
        );
      const parentReserve = facts(owned.bus, parent.id).values.find(
        (value) => value.kind === "reserve" && value.taskId === parent.id,
      );
      originalParentReservation =
        parentReserve.reservedInput + parentReserve.reservedOutput + parentReserve.opaqueReserved;
      const firstHold = h.gate();
      h.budgetWire.plans.push({ url, wait: firstHold.wait, json: payload(wire) });
      const first = await owned.runtime
        .delegateBridge()
        .spawnSubtask(childInput(parent, "Owned first same-pool child", ["a.txt"]));
      assert.equal(first.decision, "dispatch");
      await until(
        () =>
          h.budgetWire.requests.length === 2 &&
          h.state.taskOwner.capture(first.taskId)?.identity !== undefined,
      );
      const firstOwner = h.state.taskOwner.capture(first.taskId);
      assert.equal(owned.bus.taskGet(first.taskId).task.rootTaskId, parent.id);
      const beforeAux = owned.owner.snapshot(parent.id);
      assert.ok(beforeAux.activeReserved > originalParentReservation);
      assert.ok(beforeAux.activeReserved <= beforeAux.limit);
      // An actual additional request holds the remaining shared pool while the original physical parent remains live.
      const auxOutput = beforeAux.availableTokens - 2048;
      assert.ok(auxOutput > 0 && auxOutput < 128000);
      h.configFiles.set(path.join(dir, "config.toml"), config(wire, 60000, 0, auxOutput));
      const auxScope = owned.owner.scope(parent.id, "task"),
        auxBound = await owned.client.bind("fixture", auxScope),
        auxHold = h.gate();
      h.budgetWire.plans.push({ url, wait: auxHold.wait, json: payload(wire) });
      const aux = outcome(
        h.own(
          owned.client
            .adapterFor(auxBound)
            .complete(auxBound, request(parent.original.controller.signal)),
        ),
      );
      await until(() => h.budgetWire.requests.length === 3);
      h.configFiles.set(path.join(dir, "config.toml"), config(wire, 60000));
      const held = owned.owner.snapshot(parent.id);
      assert.ok(held.activeReserved <= held.limit && held.availableTokens < 2048);
      const secondHold = h.gate();
      h.budgetWire.plans.push({ url, wait: secondHold.wait, json: payload(wire, 20, 9) });
      const second = await owned.runtime
        .delegateBridge()
        .spawnSubtask(childInput(parent, "Owned second budget-queued child", ["b.txt"]));
      assert.equal(second.decision, "queue");
      assert.match(second.reason, /预算/);
      assert.equal(h.state.taskOwner.capture(second.taskId), undefined);
      assert.equal(owned.bus.taskGet(second.taskId).task.status, "pending");
      assert.equal(owned.bus.taskGet(second.taskId).task.rootTaskId, parent.id);
      assert.equal(h.budgetWire.requests.length, 3);
      auxHold.release();
      assert.equal((await aux).ok, true);
      await until(
        () =>
          h.budgetWire.requests.length === 4 &&
          h.state.taskOwner.capture(second.taskId)?.identity !== undefined,
      );
      const secondOwner = h.state.taskOwner.capture(second.taskId),
        live = owned.owner.snapshot(parent.id);
      assert.ok(live.activeReserved <= live.limit);
      assert.equal(live.confirmedTokens, 17);
      assert.equal(h.state.taskOwner.capture(parent.id), parent.original);
      const reserves = facts(owned.bus, parent.id).values.filter(
        (value) => value.kind === "reserve",
      );
      assert.equal(reserves.length, 4);
      assert.ok(reserves.every((value) => value.rootId === parent.id));
      assert.ok(
        [first.taskId, second.taskId].every((id) =>
          reserves.some((value) => value.taskId === id && value.purpose === "task"),
        ),
      );
      firstHold.release();
      secondHold.release();
      await Promise.all([firstOwner.done, secondOwner.done]);
      for (const id of [first.taskId, second.taskId]) {
        assert.equal(h.state.taskOwner.capture(id), undefined);
        assert.equal(owned.bus.executionSnapshot(id).lease, undefined);
        assert.equal(
          owned.bus.taskGet(id).task.status,
          "failed",
          "Shared budgeting cannot invent child host acceptance",
        );
      }
      parent.hold.release();
      await parent.original.done;
      const settled = owned.owner.snapshot(parent.id);
      assert.equal(settled.activeReserved, 0);
      assert.equal(settled.unknownReserved, 0);
      assert.equal(settled.confirmedTokens, 80);
      assert.equal(h.state.taskOwner.capture(parent.id), undefined);
      assert.equal(owned.bus.taskGet(parent.id).task.status, "failed");
      parent.socket.destroy();
      h.budgetWire.assertSettled();
      assert.equal(await owned.factory.close(), undefined);
    },
    { ...isolation, writeDomains: true },
  );
  await using(
    async (h) => {
      h.project("a.txt", "Owned finite read that holds the original parent action\n");
      h.domainFS.define("other.txt");
      const owned = await setup(h, originalParentReservation + 2048),
        url = endpoint("openai-chat-completions"),
        readHold = h.gate();
      let reading = false;
      h.state.onIO = async (value) => {
        if (value.op === "read" && value.name === path.join(workspaceRoot, "a.txt")) {
          reading = true;
          await readHold.wait;
        }
      };
      const parent = await heldParent(h, owned, {
        url,
        json: {
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "owned-unknown-parent-read",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"a.txt"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      });
      for (let observation = 0; observation < 3; observation++)
        owned.bus.deposit(
          parent.id,
          parent.original.identity.agentId,
          parent.original.identity.generation,
          "trail",
          10,
          "Owned original queued-budget observation",
        );
      const queued = await owned.runtime
        .delegateBridge()
        .spawnSubtask(childInput(parent, "Owned queued intent " + "q".repeat(5000), ["other.txt"]));
      assert.equal(queued.decision, "queue");
      assert.match(queued.reason, /预算/);
      assert.equal(owned.bus.taskGet(queued.taskId).task.status, "pending");
      assert.equal(h.state.taskOwner.capture(queued.taskId), undefined);
      parent.hold.release();
      await until(() => reading && owned.bus.taskGet(queued.taskId).task.status === "cancelled");
      assert.equal(h.state.taskOwner.capture(queued.taskId), undefined);
      assert.equal(owned.bus.executionSnapshot(queued.taskId).lease, undefined);
      const before = owned.owner.snapshot(parent.id);
      assert.equal(before.activeReserved, 0);
      assert.ok(before.unknownReserved > 0);
      assert.ok(before.availableTokens > 0 && before.availableTokens < 4096);
      const ids = plain(owned.bus.state().tasks.map((value) => value.id)),
        dependencies = plain(owned.bus.taskGet(parent.id).task.dependencies);
      const rejected = await owned.runtime
        .delegateBridge()
        .spawnSubtask(
          childInput(parent, "Owned immutable long intent " + "x".repeat(22000), ["other.txt"]),
        );
      assert.equal(rejected.decision, "reject");
      assert.equal(rejected.taskId, undefined);
      assert.match(rejected.reason, /预算/);
      assert.deepEqual(plain(owned.bus.state().tasks.map((value) => value.id)), ids);
      assert.deepEqual(plain(owned.bus.taskGet(parent.id).task.dependencies), dependencies);
      assert.equal(owned.owner.snapshot(parent.id).unknownReserved, before.unknownReserved);
      assert.equal(
        h.budgetWire.requests.length,
        1,
        "Permanent shortage cannot start queued work or create another rejected ID",
      );
      h.state.onIO = undefined;
      readHold.release();
      await parent.original.done;
      assert.equal(h.budgetWire.requests.length, 1);
      assert.equal(h.state.taskOwner.capture(parent.id), undefined);
      assert.equal(owned.bus.taskGet(parent.id).task.status, "failed");
      assert.ok(
        facts(owned.bus, parent.id).values.some(
          (value) => value.kind === "unknown" && value.reason === "usage-incomplete",
        ),
      );
      parent.socket.destroy();
      h.budgetWire.assertSettled();
      assert.equal(await owned.factory.close(), undefined);
    },
    { ...isolation, writeDomains: true },
  );
  await using(async (h) => {
    const owned = await setup(h),
      socket = await h.connection(undefined, undefined, owned.factory.swarm),
      append = owned.bus.appendEvidence;
    const failure = new h.BusStorageError(new Error("Owned fresh budget init EIO"));
    let captured,
      initAttempts = 0;
    owned.bus.appendEvidence = function (id, text, ...rest) {
      let fact;
      try {
        fact = JSON.parse(text);
      } catch {
        return append.call(this, id, text, ...rest);
      }
      if (fact?.source === "root-token-budget" && fact.kind === "init") {
        initAttempts++;
        captured = { id, owner: h.state.taskOwner.capture(id) };
        assert.ok(captured.owner, "Fresh init failure already belongs to the original TaskOwner");
        throw failure;
      }
      return append.call(this, id, text, ...rest);
    };
    socket.request("owned-budget-startup-eio", "task/submit", {
      title: "Owned fresh submit budget fact EIO",
      real: true,
      cwd: workspaceRoot,
    });
    const reply = await receive(socket, "owned-budget-startup-eio");
    assert.equal(reply.error, undefined);
    assert.equal(reply.result.taskId, captured.id);
    await until(() => captured.owner.returned === true);
    assert.equal(h.state.taskOwner.capture(captured.id), captured.owner);
    assert.equal(captured.owner.identity, undefined);
    assert.equal(captured.owner.startup.failure, failure);
    assert.equal(captured.owner.startup.factConfirmed, false);
    assert.equal(owned.bus.taskGet(captured.id).task.status, "pending");
    assert.equal(h.budgetWire.requests.length, 0);
    assert.equal((await outcome(owned.runtime.drain())).ok, false);
    assert.equal((await outcome(owned.factory.close())).ok, false);
    assert.equal(h.state.taskOwner.capture(captured.id), captured.owner);
    assert.equal(h.state.storeConnections[0].isOpen, true);
    assert.equal(initAttempts, 1);
    owned.bus.appendEvidence = append;
    socket.destroy();
    h.budgetWire.assertSettled();
  }, isolation);
});

test("DDD21 S4 B: actual three wire complete/stream terminal usage and cache totals share one root", async () => {
  await using(async (h) => {
    const owned = await setup(h),
      id = root(owned, "Actual wire budget root");
    let expected = 0;
    for (const wire of ["openai-chat-completions", "anthropic-messages", "openai-responses"]) {
      const { bound, adapter } = await binding(h, owned, id, wire),
        controller = new AbortController();
      h.budgetWire.plans.push({ url: endpoint(wire), json: payload(wire) });
      assert.equal(
        (await adapter.complete(bound, request(controller.signal))).text,
        "Owned wire answer",
      );
      expected += wire === "anthropic-messages" ? 27 : 17;
      assert.equal(owned.owner.snapshot(id).confirmedTokens, expected);
      h.budgetWire.plans.push({ url: endpoint(wire), chunks: stream(wire) });
      const events = [];
      for await (const value of adapter.stream(bound, request(controller.signal))) {
        assert.ok(events.length < 16);
        events.push(value);
      }
      assert.equal(events.at(-1).kind, "finish");
      assert.equal(events.at(-1).reason, "stop");
      expected += wire === "anthropic-messages" ? 39 : 29;
      assert.equal(
        owned.owner.snapshot(id).confirmedTokens,
        expected,
        "Cumulative fields replace earlier values",
      );
      assert.equal(owned.owner.snapshot(id).activeReserved, 0);
      assert.equal(owned.owner.snapshot(id).unknownReserved, 0);
    }
    assert.equal(expected, 158);
    assert.equal(h.budgetWire.requests.length, 6);
    for (const value of h.budgetWire.requests)
      assert.equal(value.body.max_tokens ?? value.body.max_output_tokens, 32);
    const ledger = facts(owned.bus, id).values;
    assert.equal(ledger.filter((value) => value.kind === "reserve").length, 6);
    assert.equal(ledger.filter((value) => value.kind === "settle").length, 6);
    assert.ok(
      ledger
        .filter((value) => value.kind === "settle")
        .every((value) => value.rawUsage !== undefined),
    );
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
  await using(async (h) => {
    const owned = await setup(h),
      id = root(owned, "Early complete usage cannot settle an incomplete final frame");
    for (const wire of ["openai-chat-completions", "anthropic-messages", "openai-responses"]) {
      const { bound, adapter } = await binding(h, owned, id, wire),
        controller = new AbortController();
      const chunks =
        wire === "openai-chat-completions"
          ? [
              event({ choices: [{ delta: { content: "Early fact" } }], usage: usage(wire, 10, 3) }),
              event({
                choices: [{ delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 20 },
              }),
              event("[DONE]"),
            ]
          : wire === "anthropic-messages"
            ? [
                event({ type: "message_start", message: { usage: usage(wire, 10, 3) } }),
                event({
                  type: "message_delta",
                  delta: { stop_reason: "end_turn" },
                  usage: {
                    input_tokens: 20,
                    cache_creation_input_tokens: 4,
                    cache_read_input_tokens: 6,
                  },
                }),
                event({ type: "message_stop" }),
              ]
            : [
                event({ type: "response.created", response: { usage: usage(wire, 10, 3) } }),
                event({
                  type: "response.completed",
                  response: { status: "completed", output: [], usage: { input_tokens: 20 } },
                }),
              ];
      h.budgetWire.plans.push({ url: endpoint(wire), chunks });
      const events = [];
      for await (const value of adapter.stream(bound, request(controller.signal))) {
        assert.ok(events.length < 16);
        events.push(value);
      }
      assert.equal(events.at(-1).kind, "finish");
      assert.equal(
        owned.owner.snapshot(id).confirmedTokens,
        0,
        "Early complete usage cannot refund a partial final frame",
      );
      assert.equal(owned.owner.snapshot(id).activeReserved, 0);
    }
    const ledger = facts(owned.bus, id).values,
      unknown = ledger.filter((value) => value.kind === "unknown");
    assert.equal(unknown.length, 3);
    assert.equal(
      ledger.some((value) => value.kind === "settle"),
      false,
    );
    assert.ok(
      unknown.every((value) => value.reason === "usage-incomplete" && value.rawUsage !== undefined),
    );
    assert.ok(owned.owner.snapshot(id).unknownReserved > 0);
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
});

test("DDD21 S4 C: actual HTTP retry has independent tickets; EOF/cancel retain unknown and overrun seals admission", async () => {
  await using(async (h) => {
    const owned = await setup(h),
      id = root(owned, "Actual retry budget root"),
      wire = "openai-chat-completions";
    const { bound, adapter } = await binding(h, owned, id, wire, 1),
      controller = new AbortController();
    h.budgetWire.plans.push(
      {
        url: endpoint(wire),
        status: 429,
        headers: { "retry-after": "0" },
        text: "Owned retryable response",
      },
      { url: endpoint(wire), json: payload(wire) },
    );
    const retry = outcome(h.own(adapter.complete(bound, request(controller.signal))));
    await until(() => [...h.state.timeouts].some((value) => value.milliseconds === 0));
    h.budgetWire.advanceDelay([...h.state.timeouts].find((value) => value.milliseconds === 0));
    assert.equal((await retry).ok, true);
    let ledger = facts(owned.bus, id).values;
    const tickets = ledger.filter((value) => value.kind === "reserve");
    assert.equal(tickets.length, 2);
    assert.notEqual(tickets[0].ticketId, tickets[1].ticketId);
    assert.equal(
      ledger.filter((value) => value.kind === "unknown" && value.reason === "http-failed").length,
      1,
    );
    assert.ok(owned.owner.snapshot(id).unknownReserved > 0);
    h.budgetWire.plans.push({
      url: endpoint(wire),
      chunks: [event({ choices: [{ delta: { content: "Partial" } }], usage: usage(wire, 10, 3) })],
    });
    const partial = [];
    for await (const value of adapter.stream(bound, request(controller.signal))) {
      assert.ok(partial.length < 16);
      partial.push(value);
    }
    assert.equal(partial.at(-1).reason, "error");
    const beforeCancel = owned.owner.snapshot(id).unknownReserved,
      hold = h.gate(),
      aborted = new AbortController();
    h.budgetWire.plans.push({ url: endpoint(wire), wait: hold.wait, json: payload(wire) });
    const cancelled = outcome(h.own(adapter.complete(bound, request(aborted.signal))));
    await until(() => h.budgetWire.requests.length === 4);
    const reason = new Error("Owned explicit budget request cancellation");
    aborted.abort(reason);
    hold.release();
    const cancelledResult = await cancelled;
    assert.equal(cancelledResult.ok, false);
    assert.equal(cancelledResult.error, reason);
    assert.ok(owned.owner.snapshot(id).unknownReserved > beforeCancel);
    h.budgetWire.plans.push({ url: endpoint(wire), json: payload(wire, 2_000_000, 7) });
    await adapter.complete(bound, request(controller.signal));
    const overrun = owned.owner.snapshot(id);
    assert.ok(overrun.availableTokens < 0);
    assert.equal(overrun.admissionClosed, true);
    const sends = h.budgetWire.requests.length;
    const denied = await outcome(adapter.complete(bound, request(controller.signal)));
    assert.equal(denied.ok, false);
    assert.ok(denied.error instanceof owned.units.ModelBudgetError);
    assert.equal(h.budgetWire.requests.length, sends, "Budget refusal is outside transport retry");
    ledger = facts(owned.bus, id).values;
    assert.equal(ledger.filter((value) => value.kind === "reserve").length, 5);
    assert.equal(ledger.filter((value) => value.kind === "unknown").length, 3);
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
});

test("DDD21 S4 E: complete modern Bus pages recover one root; legacy/corrupt/storage failure never invent refunds", async () => {
  await using(async (h) => {
    const owned = await setup(h),
      id = root(owned, "Full modern budget evidence root"),
      wire = "openai-chat-completions";
    const { bound, scope, adapter } = await binding(h, owned, id, wire),
      controller = new AbortController();
    h.budgetWire.plans.push({ url: endpoint(wire), json: payload(wire) });
    await adapter.complete(bound, request(controller.signal));
    let originalPending;
    for (let index = 0; index < 51; index++) {
      const ticket = scope.reserve(bound, { inputEstimate: 0, outputLimit: 1, hosted: false });
      if (index < 50) ticket.unknown("transport-failed");
      else originalPending = ticket;
    }
    const before = owned.owner.snapshot(id),
      full = facts(owned.bus, id);
    assert.equal(full.values.length, 104);
    assert.ok(full.pages > 1);
    assert.match(owned.bus.taskGet(id).task.acceptanceEvidence, /full records retained/);
    assert.equal(before.confirmedTokens, 17);
    assert.equal(before.activeReserved, 1025);
    const recovered = new owned.units.ModelBudgetOwner(owned.bus, 12345);
    const restored = recovered.snapshot(id);
    assert.equal(restored.rootId, id);
    assert.equal(restored.limit, 1_000_000);
    assert.equal(restored.coverage, "from-init");
    assert.equal(restored.confirmedTokens, 17);
    assert.equal(restored.activeReserved, 0);
    assert.equal(restored.unknownReserved, 51 * 1025);
    assert.deepEqual(
      plain(facts(owned.bus, id)),
      full,
      "Recovery reads complete facts without resending or rewriting old history",
    );
    originalPending.unknown("stream-abandoned");
    const legacy = owned.bus.submit({
      title: "Original root without modern budget facts",
      kind: "code",
    });
    owned.bus.appendEvidence(
      legacy.id,
      JSON.stringify({ ordinary: { source: "root-token-budget", kind: "init", limit: 1 } }),
    );
    const legacyScope = recovered.scope(legacy.id, "task"),
      legacySnapshot = recovered.snapshot(legacy.id);
    assert.equal(legacySnapshot.coverage, "legacy-unmeasured");
    assert.equal(legacySnapshot.limit, 12345);
    assert.equal(legacySnapshot.confirmedTokens, 0);
    assert.ok(Number.isSafeInteger(legacySnapshot.effectiveAt));
    assert.equal(
      facts(owned.bus, legacy.id).values.length,
      1,
      "Nested ordinary JSON is never a budget envelope",
    );
    const legacyBound = await owned.client.bind("fixture", legacyScope);
    h.budgetWire.plans.push({ url: endpoint(wire), json: payload(wire) });
    await owned.client.adapterFor(legacyBound).complete(legacyBound, request(controller.signal));
    assert.equal(recovered.snapshot(legacy.id).confirmedTokens, 17);
    const corrupt = owned.bus.submit({ title: "Malformed modern budget root", kind: "code" });
    owned.bus.appendEvidence(corrupt.id, '{"source":"root-token-budget","version":1');
    const fetchCount = h.budgetWire.requests.length;
    const invalid = await outcome(
      Promise.resolve().then(() => recovered.scope(corrupt.id, "task")),
    );
    assert.equal(invalid.ok, false);
    assert.match(String(invalid.error), /预算事实损坏/);
    assert.equal(h.budgetWire.requests.length, fetchCount);
    const storageRoot = root(owned, "Budget reserve append must confirm before actual HTTP");
    const storageBound = await owned.client.bind("fixture", owned.owner.scope(storageRoot, "task"));
    const append = owned.bus.appendEvidence.bind(owned.bus),
      failure = new h.BusStorageError(new Error("Owned budget journal EIO"));
    let attempts = 0;
    owned.bus.appendEvidence = (taskId, text) => {
      const value = JSON.parse(text);
      if (
        taskId === storageRoot &&
        value.source === "root-token-budget" &&
        value.kind === "reserve"
      ) {
        attempts++;
        throw failure;
      }
      return append(taskId, text);
    };
    const failed = await outcome(
      owned.client.adapterFor(storageBound).complete(storageBound, request(controller.signal)),
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.error, failure);
    assert.equal(attempts, 1);
    assert.equal(
      h.budgetWire.requests.length,
      fetchCount,
      "Unconfirmed journal IO is not a retryable transport failure",
    );
    assert.equal(facts(owned.bus, storageRoot).values.length, 1);
    owned.bus.appendEvidence = append;
    recovered.close();
    owned.owner.close();
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
});

test("DDD21 S4 F: actual Worker native continuation and Kimi REST retain same-root unknown tokens and acquired facts", async () => {
  await using(async (h) => {
    const owned = await setup(h),
      wire = "anthropic-messages";
    const hostedConfig = config(wire).replace(
      "[scheduler]",
      'capabilities=["tool_use","web_search"]\n[web_search]\nenabled=true\nmode="hosted"\n[scheduler]',
    );
    h.configFiles.set(path.join(dir, "config.toml"), hostedConfig);
    const pause = {
      ...payload(wire),
      stop_reason: "pause_turn",
      content: [
        { type: "text", text: "Owned native pause" },
        {
          type: "server_tool_use",
          id: "owned-native-search",
          name: "web_search",
          input: { query: "Owned search" },
        },
      ],
      usage: { ...usage(wire, 10, 7), server_tool_use: { web_search_requests: 1 } },
    };
    const resumed = {
      ...payload(wire, 20, 9),
      content: [
        {
          type: "web_search_tool_result",
          tool_use_id: "owned-native-search",
          content: [
            {
              type: "web_search_result",
              url: "https://memory.invalid/source",
              title: "Owned acquired source",
              encrypted_content: "owned-ciphertext",
            },
          ],
        },
        { type: "text", text: "Owned resumed native answer" },
      ],
      usage: { ...usage(wire, 20, 9), server_tool_use: { web_search_requests: 0 } },
    };
    const native = await actualTask(
      h,
      owned,
      "Native continuation stays in the actual root budget",
      [
        { url: endpoint(wire), json: pause },
        {
          url: endpoint(wire),
          json: resumed,
          observe: (actual) => {
            assert.ok(
              actual.body.messages.some(
                (message) =>
                  message.role === "assistant" &&
                  message.content.some((block) => block.id === "owned-native-search"),
              ),
            );
          },
        },
      ],
    );
    assert.equal(h.state.modelRequests[1].nativeSearchContinuation.stopReason, "pause_turn");
    assert.equal(h.state.modelRequests[1].nativeSearchContinuation.source.endpoint, endpoint(wire));
    const nativeFacts = facts(owned.bus, native.id).values,
      nativeReserves = nativeFacts.filter((value) => value.kind === "reserve");
    assert.equal(nativeReserves.length, 2);
    assert.ok(
      nativeReserves.every(
        (value) =>
          value.rootId === native.id &&
          value.taskId === native.id &&
          value.opaqueReserved === 16384,
      ),
    );
    assert.equal(owned.owner.snapshot(native.id).confirmedTokens, 66);
    assert.ok(
      rawTaskRecords(h, native.id).some(
        (record) => record.message?.nativeSearch?.stopReason === "pause_turn",
      ),
    );
    native.socket.destroy();
    const base = "https://api.moonshot.ai/v1",
      chat = base + "/chat/completions";
    const kimiConfig = config("openai-chat-completions", 1_000_000, 0, 32, base).replace(
      "[scheduler]",
      '[web_search]\nenabled=true\nmode="client"\nengine="basic"\n[scheduler]',
    );
    h.configFiles.set(path.join(dir, "config.toml"), kimiConfig);
    const searchCalls = ["nonempty", "empty"].map((value, index) => ({
      id: "owned-kimi-" + index,
      type: "function",
      function: {
        name: "web_search",
        arguments: JSON.stringify({ query: "Owned " + value + " search", count: 1 }),
      },
    }));
    const searchStep = payload("openai-chat-completions");
    searchStep.choices[0] = {
      message: { role: "assistant", content: "", tool_calls: searchCalls },
      finish_reason: "tool_calls",
    };
    const kimi = await actualTask(
      h,
      owned,
      "Actual Kimi tool consumer remains bound to its original search snapshot",
      [
        {
          url: chat,
          json: searchStep,
          observe: () => {
            // Original bound WeakMap search settings must survive a later configuration edit.
            h.configFiles.set(
              path.join(dir, "config.toml"),
              kimiConfig.replace('mode="client"', 'mode="off"'),
            );
          },
        },
        {
          url: base + "/tools/search",
          json: {
            search_results: [
              {
                url: "https://memory.invalid/one",
                title: "Owned Kimi source",
                snippet: "Owned acquired search fact",
              },
            ],
          },
        },
        { url: base + "/tools/search", json: { search_results: [] } },
        { url: chat, json: payload("openai-chat-completions", 20, 9) },
      ],
      true,
    );
    const kimiFacts = facts(owned.bus, kimi.id).values,
      searches = kimiFacts.filter(
        (value) => value.kind === "reserve" && value.request === "kimi-search",
      );
    assert.equal(searches.length, 2);
    assert.ok(
      searches.every(
        (value) =>
          value.rootId === kimi.id && value.purpose === "kimi" && value.opaqueReserved === 16384,
      ),
    );
    const unknown = kimiFacts.filter(
      (value) => value.kind === "unknown" && value.reason === "kimi-token-unknown",
    );
    assert.equal(unknown.length, 2);
    assert.equal(owned.owner.snapshot(kimi.id).unknownReserved, 32768);
    assert.deepEqual(
      unknown.map((value) => value.rawUsage.billable_search_requests),
      [1, 0],
    );
    assert.deepEqual(
      unknown.map((value) => value.rawUsage.kimi_basic_billable_search_requests),
      [1, 0],
    );
    assert.deepEqual(
      unknown.map((value) => value.rawUsage.search_result_count),
      [1, 0],
    );
    assert.ok(
      unknown.every(
        (value) => value.rawUsage.request_attempts === 1 && value.rawUsage.http_status === 200,
      ),
    );
    assert.equal(owned.owner.snapshot(kimi.id).confirmedTokens, 46);
    const toolFacts = rawTaskRecords(h, kimi.id)
      .filter((record) => record.message?.role === "tool")
      .map((record) => record.message.content);
    assert.ok(toolFacts.some((text) => text.includes("Owned Kimi source")));
    assert.ok(toolFacts.some((text) => text.includes("空结果不计费")));
    assert.equal(h.budgetWire.requests.length, 6);
    kimi.socket.destroy();
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
});

test("DDD21 S4 D: actual Session changes root; manual/auto compact and original soldier consume their actual scopes", async () => {
  await using(async (h) => {
    const owned = await setup(h),
      managed = await h.startManaged(owned.runtime.sessions);
    const socket = await h.connection(undefined, undefined, owned.factory.swarm),
      roots = [];
    for (let index = 0; index < 5; index++) {
      const sent = await sessionSend(
        h,
        owned,
        managed,
        socket,
        "owned-manual-turn-" + index,
        "Owned original manual turn " + index,
        [
          {
            url: endpoint("openai-chat-completions"),
            chunks: answerStream("Owned normal Session answer"),
          },
        ],
      );
      roots.push(sent.rootId);
      assert.equal(owned.owner.snapshot(sent.rootId).confirmedTokens, 29);
    }
    assert.equal(new Set(roots).size, 5, "A later human turn receives a fresh real root pool");
    const before = h.state.budgetBindings.length;
    h.budgetWire.plans.push({
      url: endpoint("openai-chat-completions"),
      json: payload("openai-chat-completions", 10, 7, summary),
    });
    socket.request("owned-manual-compact", "session/compact", { sessionId: managed.session.id });
    const compact = await receive(socket, "owned-manual-compact");
    assert.equal(compact.error, undefined);
    assert.equal(compact.result.compacted, true);
    const scoped = h.state.budgetBindings.slice(before);
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].scope.purpose, "compact");
    assert.equal(scoped[0].bound.budgetScope, scoped[0].scope);
    assert.ok(!roots.includes(scoped[0].scope.rootId));
    assert.equal(owned.owner.snapshot(scoped[0].scope.rootId).confirmedTokens, 17);
    assert.ok(managed.session.history.some((value) => value.content.includes("[上下文压缩]")));
    assert.equal(h.budgetWire.requests.length, 6);
    socket.destroy();
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
  await using(async (h) => {
    const owned = await setup(h),
      managed = await h.startManaged(owned.runtime.sessions);
    h.project(
      "a.txt",
      "Owned Map file for actual Session read and original complete soldier diff\n",
    );
    const socket = await h.connection(undefined, undefined, owned.factory.swarm);
    await sessionSend(
      h,
      owned,
      managed,
      socket,
      "owned-auto-prior-one",
      "Owned large original history " + "a".repeat(20000),
      [
        { url: endpoint("openai-chat-completions"), chunks: readStream },
        {
          url: endpoint("openai-chat-completions"),
          chunks: answerStream("Owned first Session answer"),
        },
      ],
    );
    await sessionSend(
      h,
      owned,
      managed,
      socket,
      "owned-auto-prior-two",
      "Owned second original history " + "b".repeat(20000),
      [
        {
          url: endpoint("openai-chat-completions"),
          chunks: answerStream("Owned second Session answer"),
        },
      ],
    );
    h.configFiles.set(
      path.join(dir, "config.toml"),
      config().replace("max_output_tokens=32", "max_output_tokens=32\ncontext_window=15000"),
    );
    const auto = await sessionSend(
      h,
      owned,
      managed,
      socket,
      "owned-auto-current",
      "Owned current turn after necessary automatic compact",
      [
        {
          url: endpoint("openai-chat-completions"),
          json: payload("openai-chat-completions", 10, 7, summary),
        },
        {
          url: endpoint("openai-chat-completions"),
          chunks: answerStream("Owned answer after actual auto compact"),
        },
      ],
    );
    const compact = auto.bindings.find((value) => value.scope?.purpose === "compact");
    assert.ok(compact);
    assert.equal(compact.scope.rootId, auto.rootId);
    assert.equal(compact.scope.taskId, auto.rootId);
    assert.equal(owned.owner.snapshot(auto.rootId).confirmedTokens, 46);
    assert.ok(managed.session.history.some((value) => value.content.includes("[上下文压缩]")));
    const current = facts(owned.bus, auto.rootId).values.filter(
      (value) => value.kind === "reserve",
    );
    assert.deepEqual(
      current.map((value) => value.purpose),
      ["compact", "message"],
    );
    h.state.reviewChanges.set(path.join(workspaceRoot, "a.txt"), {});
    const reviewed = await actualTask(
      h,
      owned,
      "Actual soldier scope uses the original Task root",
      [
        { url: endpoint("openai-chat-completions"), json: payload("openai-chat-completions") },
        {
          url: endpoint("openai-chat-completions"),
          json: payload("openai-chat-completions", 20, 9, '{"verdict":"pass","findings":[]}'),
          observe: (actual) => {
            assert.ok(
              actual.body.messages.some(
                (value) =>
                  value.role === "user" && value.content.includes("--- a.txt (created) ---"),
              ),
            );
            assert.ok(
              h.state.actualRegistry
                .listByCaste("soldier")
                .some((value) => value.status === "running"),
            );
          },
        },
      ],
    );
    const reviewedFacts = facts(owned.bus, reviewed.id).values.filter(
      (value) => value.kind === "reserve",
    );
    assert.deepEqual(
      reviewedFacts.map((value) => value.purpose),
      ["task", "review"],
    );
    assert.equal(owned.owner.snapshot(reviewed.id).confirmedTokens, 46);
    assert.equal(h.state.actualRegistry.listByCaste("soldier").length, 0);
    assert.equal(h.budgetWire.requests.length, 7);
    reviewed.socket.destroy();
    socket.destroy();
    h.budgetWire.assertSettled();
    assert.equal(await owned.factory.close(), undefined);
  }, isolation);
});
