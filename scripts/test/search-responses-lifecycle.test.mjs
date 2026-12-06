// Current Responses/Anthropic transport -> collector -> actual API/TUI projection and compact.
// Finite RAM IO only; original lifecycle identities and all unconfirmed graphs are retained.
import assert from "node:assert/strict";
import test from "node:test";

import {
  createResponsesLifecycleFixture,
  jsonReply,
  memoryBody,
} from "./fixtures/search-anthropic-current.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const bound = (wire = "openai-responses") => ({
  alias: "memory-s4",
  provider: "fixture",
  wire,
  baseUrl:
    wire === "anthropic-messages" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1",
  model: "memory-model",
  apiKey: "memory-only-s4-key",
  contextWindow: 128000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  streamIdleTimeoutMs: 300000,
});
const request = (messages = [{ role: "user", content: "memory search" }], signal) => ({
  messages,
  ...(signal !== undefined ? { signal } : {}),
});

const closed = createResponsesLifecycleFixture;

function reply(h, payload) {
  jsonReply(h, payload);
}
function sse(h, events, waitAtEnd = false) {
  const bytes = new TextEncoder().encode(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  );
  assert.ok(bytes.length <= 64 * 1024);
  const { body, stream } = memoryBody(h, bytes, {
    chunkSize: 37,
    tail: waitAtEnd ? "wait" : "eof",
    readLimit: 4096,
  });
  h.state.reply = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: stream,
    json() {
      h.state.outside++;
      throw new Error("SSE must use its original reader");
    },
    text() {
      h.state.outside++;
      throw new Error("No text fallback");
    },
  };
  return body;
}
function capture(h, stream, turnId = "s4-turn", priorMessages = []) {
  const trace = {
    neutral: [],
    core: [],
    wire: [],
    messages: priorMessages,
    history: [],
    controller: undefined,
  };
  h.state.trace = trace;
  (h.state.traces ??= []).push(trace);
  const emitter = new h.TurnEmitter("s4-session", turnId, {
    emit(event) {
      trace.core.push(event);
      const wire = h.toWire(event);
      trace.wire.push(wire);
      // In-memory notification-kind bridge only; actual applyTuiEvent owns the projection.
      const kind = {
        "search/started": "search-start",
        "search/completed": "search-complete",
        "model/text-delta": "assistant-delta",
      }[wire.type];
      if (kind)
        trace.messages = h.apply(trace.messages, {
          ...wire,
          kind,
          ...(wire.delta !== undefined ? { text: wire.delta } : {}),
        });
    },
  });
  async function* observed() {
    for await (const event of stream) {
      trace.neutral.push(event);
      yield event;
    }
  }
  trace.original = h.own(
    h.collectStream(observed(), emitter, "memory-model", trace.history),
    "collectStream",
  );
  trace.promise = h.own(
    trace.original.then(
      (result) => {
        trace.result = result;
        return trace;
      },
      (failure) => {
        trace.failure = failure;
        return trace;
      },
    ),
    "collectStream view",
  );
  return trace;
}
const ends = (trace) =>
  trace.neutral.filter((event) => event.kind === "hosted-search-end").map((event) => event.call);
const starts = (trace) => trace.neutral.filter((event) => event.kind === "hosted-search-start");
const searchEvents = (trace) => trace.core.filter((event) => event.type === "search/completed");
const item = (id, status, action = { type: "search", query: "memory" }) => ({
  type: "web_search_call",
  id,
  ...(status !== undefined ? { status } : {}),
  ...(action !== undefined ? { action } : {}),
});
const added = (value, index = 0) => ({
  type: "response.output_item.added",
  output_index: index,
  item: value,
});
const done = (value, index = 0) => ({
  type: "response.output_item.done",
  output_index: index,
  item: value,
});
const phase = (type, id, index = 0) => ({
  type: "response.web_search_call." + type,
  item_id: id,
  output_index: index,
});
const final = (output = [], status = "completed") => ({
  type: "response." + status,
  response: {
    status,
    output,
    ...(status === "failed" ? { error: { message: "memory failure" } } : {}),
  },
});
const messageItem = {
  type: "message",
  id: "message-0",
  content: [{ type: "output_text", text: "beforeafter" }],
};
function idle(h) {
  assert.equal(h.state.outside, 0);
  assert.equal(h.timers.size, 0);
  for (const body of h.state.bodies) {
    assert.equal(body.cancels, 1);
    assert.equal(body.releases, 1);
  }
}
async function until(predicate) {
  for (let attempt = 0; attempt < 4000; attempt++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned memory stream did not reach the declared stage");
}

test("S4: official item/index SSE flows through the actual consumer and projections", async () => {
  const h = await closed();
  const a = item("search-a", "completed", {
    type: "search",
    query: "alpha",
    queries: ["alpha", "beta"],
  });
  const b = item("search-b", "failed", { type: "open_page", url: null });
  sse(h, [
    added(messageItem, 0),
    { type: "response.output_text.delta", delta: "before" },
    added({ ...a, status: "in_progress" }, 1),
    phase("in_progress", "search-a", 1),
    phase("searching", "search-a", 1),
    phase("completed", "search-a", 1),
    done(a, 1),
    done(a, 1),
    phase("in_progress", "search-a", 1),
    phase("searching", "search-a", 1),
    { type: "response.output_text.delta", delta: "after" },
    {
      ...final([messageItem, a, b]),
      response: {
        status: "completed",
        output: [messageItem, a, b],
        usage: { input_tokens: 7, output_tokens: 3 },
      },
    },
  ]);
  const trace = await capture(h, h.responses.stream(bound(), request())).promise;
  assert.equal(trace.failure, undefined);
  assert.equal(trace.result.text, "beforeafter");
  assert.deepEqual(plain(trace.result.usage), { inputTokens: 7, outputTokens: 3 });
  assert.deepEqual(plain(ends(trace).map((call) => [call.callId, call.status])), [
    ["search-a", "completed"],
    ["search-b", "failed"],
  ]);
  assert.equal(starts(trace).length, 1);
  assert.deepEqual(plain(ends(trace)[0].action), a.action);
  assert.ok(ends(trace).every((call) => !Object.hasOwn(call, "results")));
  assert.deepEqual(plain(searchEvents(trace).map((event) => event.searchStatus)), ["ok", "failed"]);
  assert.ok(searchEvents(trace).every((event) => !Object.hasOwn(event, "resultCount")));
  assert.equal(trace.wire.find((event) => event.type === "search/completed").query, "alpha / beta");
  assert.ok(
    trace.messages.some(
      (row) => row.text.includes("alpha / beta") && row.text.includes("结果数量未知"),
    ),
  );
  assert.ok(
    trace.messages.some((row) => row.text.includes("URL未提供") && row.toolState === "error"),
  );
  assert.deepEqual(
    plain(trace.core.map((event) => event.seq)),
    trace.core.map((_, index) => index + 1),
  );
  assert.equal(h.state.requests[0].url, "https://api.openai.com/v1/responses");
  idle(h);
});

test("S4: complete keeps observed status/action and source-less history preserves public text", async () => {
  const h = await closed();
  const specifications = [
    ["in_progress", { type: "search", query: "single" }],
    ["searching", { type: "search", queries: ["one", "two"] }],
    ["completed", { type: "search", query: "single", queries: ["one", "two"] }],
    ["failed", { type: "open_page", url: "https://a.example/" }],
    ["incomplete", { type: "open_page", url: null }],
    [undefined, { type: "open_page" }],
    ["future_status", { type: "search" }],
    ["completed", { type: "open_page" }],
    ["completed", { type: "find_in_page", url: "https://a.example/", pattern: "needle" }],
    ["completed", { type: "future_action", query: "do not guess" }],
    ["completed", null],
    ["completed", { type: "search" }],
  ];
  const output = [
    messageItem,
    ...specifications.map(([status, action], index) => item("complete-" + index, status, action)),
  ];
  reply(h, { status: "completed", output });
  const result = await h.responses.complete(bound(), request());
  const byId = new Map(result.searchCalls.map((call) => [call.callId, call]));
  const expectedById = new Map([
    ["complete-0", { status: "in_progress", action: { type: "search", query: "single" } }],
    ["complete-1", { status: "searching", action: { type: "search", queries: ["one", "two"] } }],
    [
      "complete-2",
      { status: "completed", action: { type: "search", query: "single", queries: ["one", "two"] } },
    ],
    ["complete-3", { status: "failed", action: { type: "open_page", url: "https://a.example/" } }],
    ["complete-4", { status: "incomplete", action: { type: "open_page", url: null } }],
    ["complete-5", { status: "unknown", action: { type: "open_page" } }],
    ["complete-6", { status: "unknown", action: { type: "search" } }],
    ["complete-7", { status: "completed", action: { type: "open_page" } }],
    [
      "complete-8",
      {
        status: "completed",
        action: { type: "find_in_page", url: "https://a.example/", pattern: "needle" },
      },
    ],
    ["complete-9", { status: "completed", action: { type: "unknown" } }],
    ["complete-10", { status: "completed", action: { type: "unknown" } }],
    ["complete-11", { status: "completed", action: { type: "search" } }],
  ]);
  assert.equal(result.searchCalls.length, expectedById.size);
  assert.equal(byId.size, expectedById.size);
  assert.deepEqual([...byId.keys()].sort(), [...expectedById.keys()].sort());
  for (const [callId, expected] of expectedById) {
    const call = byId.get(callId);
    assert.equal(call.status, expected.status, callId);
    assert.deepEqual(plain(call.action), expected.action, callId);
  }
  assert.ok(result.searchCalls.every((call) => !Object.hasOwn(call, "results")));
  assert.equal(Object.hasOwn(byId.get("complete-7").action, "url"), false);
  assert.equal(byId.get("complete-4").action.url, null);
  assert.deepEqual(plain(byId.get("complete-1").action), {
    type: "search",
    queries: ["one", "two"],
  });
  assert.deepEqual(plain(byId.get("complete-9").action), { type: "unknown" });
  assert.deepEqual(plain(byId.get("complete-10").action), { type: "unknown" });
  const history = [
    { role: "user", content: "source question" },
    { role: "assistant", content: "original answer", searchCalls: result.searchCalls },
  ];
  const before = JSON.stringify(history);
  reply(h, { status: "completed", output: [] });
  await h.responses.complete(bound(), request(history));
  assert.equal(JSON.stringify(history), before);
  const sent = h.state.requests.at(-1).body.input;
  assert.equal(sent.find((entry) => entry.role === "assistant").content, "original answer");
  const replayed = sent.filter((entry) => entry.type === "web_search_call");
  assert.deepEqual(replayed, []);
  assert.deepEqual(sent, [
    { role: "user", content: "source question" },
    { role: "assistant", content: "original answer" },
  ]);
  sse(h, [final()]);
  const streamed = await capture(h, h.responses.stream(bound(), request(history))).promise;
  assert.equal(streamed.failure, undefined);
  assert.deepEqual(h.state.requests.at(-1).body.input, sent);
  assert.equal(JSON.stringify(history), before);
  idle(h);
});

test("S4: ID/index/action conflicts are INVALID and the search state bound is exactly 256", async () => {
  const h = await closed();
  const invalidFrames = [
    [phase("searching", undefined)],
    [phase("completed", "")],
    [phase("in_progress", "   ")],
    [phase("searching", 7)],
    [phase("searching", "a", undefined)],
    [phase("searching", "a", -1)],
    [phase("searching", "a", 0.5)],
    [phase("searching", "a", "0")],
    [phase("searching", "a", 0), phase("completed", "a", 1)],
    [phase("searching", "a", 0), phase("completed", "b", 0)],
    [added(messageItem), phase("searching", "a")],
    [phase("searching", "a"), done(messageItem)],
    [added(item("a", "searching", { type: "search", query: 1 }))],
    [added(item("a", "searching", { type: "search", queries: "one" }))],
    [added(item("a", "searching", { type: "search", queries: ["one", 2] }))],
    [added(item("a", "searching", { type: "open_page", url: 3 }))],
    [added(item("a", "searching", { type: "find_in_page", url: "https://a.example/" }))],
    [added(item("a", "searching", []))],
    [added(item("a", "searching", "bad"))],
    [added(item("a", "searching")), done(item("a", "completed", { type: "open_page", url: null }))],
    [phase("searching", "a"), final([messageItem, item("a", "completed")])],
  ];
  // Helpers' default arguments must not repair a deliberately missing official index.
  invalidFrames[4] = [{ type: "response.web_search_call.searching", item_id: "a" }];
  for (const frames of invalidFrames) {
    sse(h, [...frames, final()]);
    const trace = await capture(h, h.responses.stream(bound(), request())).promise;
    assert.equal(trace.failure?.code, "INVALID", JSON.stringify(frames));
    assert.ok(!trace.neutral.some((event) => event.kind === "finish" && event.reason === "stop"));
  }
  reply(h, {
    status: "completed",
    output: [item("duplicate", "completed"), item("duplicate", "completed")],
  });
  await assert.rejects(
    h.responses.complete(bound(), request()),
    (error) => error.code === "INVALID",
  );
  const calls = Array.from({ length: 256 }, (_, index) => item("bounded-" + index, "completed"));
  reply(h, { status: "completed", output: calls });
  assert.equal((await h.responses.complete(bound(), request())).searchCalls.length, 256);
  reply(h, { status: "completed", output: [...calls, item("bounded-256", "completed")] });
  await assert.rejects(
    h.responses.complete(bound(), request()),
    (error) => error.code === "INVALID" && error.message.includes("256"),
  );
  sse(h, [...calls.map((call, index) => phase("completed", call.id, index)), final(calls)]);
  const full = await capture(h, h.responses.stream(bound(), request())).promise;
  assert.equal(full.failure, undefined);
  assert.equal(ends(full).length, 256);
  sse(
    h,
    Array.from({ length: 257 }, (_, index) => phase("completed", "stream-" + index, index)),
  );
  const overflow = await capture(h, h.responses.stream(bound(), request())).promise;
  assert.equal(overflow.failure?.code, "INVALID");
  assert.equal(ends(overflow).length, 256);
  idle(h);
});

test("S4: dedicated completion survives missing fields, EOF, model failure and cancellation", async () => {
  const h = await closed();
  const action = { type: "search", query: "primary", queries: ["first", "second"] };
  const observed = [
    added(item("evidence", "in_progress", action)),
    phase("searching", "evidence"),
    phase("completed", "evidence"),
  ];
  const cases = [
    { tail: [], failure: "TRANSPORT" },
    { tail: [final([], "failed")], failure: "SERVER" },
    {
      tail: [
        done(item("evidence", undefined, { type: "search" })),
        final([item("evidence", undefined, { type: "search" })]),
      ],
    },
    {
      tail: [
        phase("in_progress", "evidence"),
        phase("searching", "evidence"),
        final([item("evidence", undefined, { type: "search", query: "primary" })]),
      ],
    },
  ];
  for (const specimen of cases) {
    sse(h, [...observed, ...specimen.tail]);
    const trace = await capture(h, h.responses.stream(bound(), request())).promise;
    assert.equal(trace.failure?.code, specimen.failure);
    assert.equal(ends(trace).length, 1);
    assert.equal(ends(trace)[0].status, "completed");
    assert.deepEqual(plain(ends(trace)[0].action), action);
    assert.equal(searchEvents(trace)[0].searchStatus, "ok");
    assert.equal(Object.hasOwn(searchEvents(trace)[0], "resultCount"), false);
    if (specimen.failure) {
      assert.equal(
        trace.history.find((entry) => entry.role === "assistant").searchCalls[0].status,
        "completed",
      );
      assert.match(trace.history.at(-1).content, /未完成/);
    }
  }
  for (const completed of [true, false]) {
    const controller = new AbortController();
    const reason = new Error(completed ? "parent-after-completed" : "parent-pending");
    const body = sse(h, completed ? observed : observed.slice(0, 2), true);
    const trace = capture(h, h.responses.stream(bound(), request(undefined, controller.signal)));
    trace.controller = controller;
    await until(() => body.waiting && h.timers.size === 1);
    controller.abort(reason);
    await trace.promise;
    assert.equal(trace.failure, reason);
    assert.equal(ends(trace).length, 1);
    assert.equal(ends(trace)[0].status, completed ? "completed" : "searching");
    assert.equal(searchEvents(trace)[0].searchStatus, completed ? "ok" : "failed");
    assert.equal(body.reason, reason);
  }
  for (const tail of [[], [final([item("pending", undefined)])]]) {
    sse(h, [added(item("pending", "searching")), phase("in_progress", "pending"), ...tail]);
    const trace = await capture(h, h.responses.stream(bound(), request())).promise;
    assert.equal(ends(trace)[0].status, "searching");
    assert.equal(searchEvents(trace)[0].searchStatus, "failed");
    assert.match(ends(trace)[0].error, /未完成/);
  }
  idle(h);
});

test("S4: explicit terminal conflicts remain INVALID after a prior search end", async () => {
  const h = await closed();
  for (const first of ["completed", "failed", "incomplete"]) {
    for (const second of ["completed", "failed", "incomplete"]) {
      if (first === second) continue;
      sse(h, [
        added(item("ended", "in_progress")),
        done(item("ended", first)),
        done(item("ended", second)),
        final(),
      ]);
      const trace = await capture(h, h.responses.stream(bound(), request())).promise;
      assert.equal(trace.failure?.code, "INVALID", `${first} -> ${second}`);
      assert.equal(ends(trace).length, 1);
      assert.equal(ends(trace)[0].status, first);
      assert.equal(searchEvents(trace).length, 1);
      assert.equal(
        trace.history.find((entry) => entry.role === "assistant").searchCalls[0].status,
        first,
      );
    }
  }
  idle(h);
});

test("S4: neutral consumers distinguish unknown, empty and nonempty results without fake vendor fields", async () => {
  const h = await closed();
  const result = { url: "https://a.example/", title: "one" };
  for (const status of [
    "in_progress",
    "searching",
    "completed",
    "failed",
    "incomplete",
    "unknown",
  ]) {
    for (const results of [undefined, [], [result]]) {
      const call = {
        callId: "neutral",
        wire: "openai-responses",
        status,
        action: { type: "search", queries: ["alpha", "beta"] },
        ...(results !== undefined ? { results } : {}),
      };
      async function* neutral() {
        yield { kind: "hosted-search-start", callId: call.callId, action: call.action };
        yield { kind: "hosted-search-end", call };
        yield { kind: "finish", reason: "stop" };
      }
      const trace = await capture(h, neutral()).promise;
      assert.equal(trace.failure, undefined);
      assert.equal(searchEvents(trace)[0].searchStatus, status === "completed" ? "ok" : "failed");
      assert.equal(Object.hasOwn(searchEvents(trace)[0], "resultCount"), results !== undefined);
      assert.equal(searchEvents(trace)[0].resultCount, results?.length);
      assert.equal(trace.wire.at(-1).resultCount, results?.length);
      const row = trace.messages.at(-1);
      assert.ok(row.text.includes("alpha / beta"));
      if (status !== "completed") assert.ok(row.text.includes("失败") && row.toolState === "error");
      else if (results === undefined) assert.match(row.text, /结果数量未知/);
      else assert.ok(row.text.includes(`${results.length} 条结果`));
    }
  }
  const queries = ["q".repeat(90), "r".repeat(90)];
  const call = {
    callId: "display-bound",
    wire: "openai-responses",
    status: "completed",
    action: { type: "search", queries },
  };
  async function* long() {
    yield { kind: "hosted-search-end", call };
    yield { kind: "finish", reason: "stop" };
  }
  const trace = await capture(h, long()).promise;
  assert.deepEqual(plain(trace.result.searchCalls[0].action.queries), queries);
  assert.equal(trace.core[0].query, queries.join(" / "));
  assert.equal(trace.wire[0].query, queries.join(" / ").slice(0, 120) + "…");
  async function* unknown() {
    yield {
      kind: "hosted-search-end",
      call: { ...call, status: "unknown", action: { type: "unknown" }, error: "搜索调用状态未知" },
    };
    yield { kind: "finish", reason: "stop" };
  }
  const uncertain = await capture(h, unknown()).promise;
  assert.match(uncertain.messages.at(-1).text, /未知搜索动作.*失败/);
  idle(h);
});

test("S4: source-less Anthropic history falls back safely and compact preserves optional results", async () => {
  const h = await closed();
  const encrypted = {
    url: "https://a.example/",
    title: "one",
    pageAge: "2025",
    encryptedContent: "memory-encrypted",
  };
  const calls = [
    { callId: "missing-results", action: { type: "search", query: "alpha" } },
    {
      callId: "empty-results",
      action: { type: "open_page", url: "https://a.example/" },
      results: [],
    },
    {
      callId: "known-results",
      action: { type: "find_in_page", url: "https://a.example/", pattern: "needle" },
      results: [encrypted],
    },
    { callId: "unknown-action", action: { type: "unknown" } },
  ].map((call) => ({ ...call, wire: "anthropic-messages", status: "completed" }));
  const history = [
    { role: "user", content: "original user" },
    { role: "assistant", content: "original text", searchCalls: calls },
  ];
  const before = JSON.stringify(history);
  reply(h, { type: "message", stop_reason: "end_turn", content: [] });
  await h.anthropic.complete(bound("anthropic-messages"), request(history));
  const blocks = h.state.requests.at(-1).body.messages[1].content;
  assert.deepEqual(blocks, [{ type: "text", text: "original text" }]);
  assert.deepEqual(h.state.requests.at(-1).body.messages, [
    { role: "user", content: "original user" },
    { role: "assistant", content: blocks },
  ]);
  assert.equal(JSON.stringify(h.state.requests.at(-1).body).includes("memory-encrypted"), false);
  assert.equal(JSON.stringify(history), before);
  sse(h, [
    { type: "message_start", message: { usage: {} } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_stop" },
  ]);
  const streamed = await capture(
    h,
    h.anthropic.stream(bound("anthropic-messages"), request(history)),
  ).promise;
  assert.equal(streamed.failure, undefined);
  assert.deepEqual(h.state.requests.at(-1).body.messages[1].content, blocks);
  assert.equal(JSON.stringify(history), before);
  for (const action of [
    { type: "search", queries: ["must not guess"] },
    { type: "open_page" },
    { type: "open_page", url: null },
    { type: "find_in_page", url: "https://a.example/" },
    { type: "find_in_page", pattern: "needle" },
  ]) {
    const messages = [
      { role: "assistant", content: "keep", searchCalls: [{ ...calls[0], action }] },
    ];
    for (const mode of ["complete", "stream"]) {
      const httpBefore = h.state.http;
      const fetchBefore = h.state.requests.length;
      const originalMessages = JSON.stringify(messages);
      if (mode === "complete") {
        reply(h, { type: "message", stop_reason: "end_turn", content: [] });
        await h.anthropic.complete(bound("anthropic-messages"), request(messages));
      } else {
        sse(h, [
          { type: "message_start", message: { usage: {} } },
          { type: "message_delta", delta: { stop_reason: "end_turn" } },
          { type: "message_stop" },
        ]);
        const trace = await capture(
          h,
          h.anthropic.stream(bound("anthropic-messages"), request(messages)),
        ).promise;
        assert.equal(trace.failure, undefined);
      }
      assert.equal(h.state.http, httpBefore + 1);
      assert.equal(h.state.requests.length, fetchBefore + 1);
      const sent = h.state.requests.at(-1).body;
      assert.deepEqual(sent.messages, [
        { role: "assistant", content: [{ type: "text", text: "keep" }] },
      ]);
      assert.equal(JSON.stringify(sent).includes("server_tool_use"), false);
      assert.equal(JSON.stringify(sent).includes("memory-encrypted"), false);
      assert.equal(JSON.stringify(messages), originalMessages);
    }
  }
  const controller = new AbortController();
  const cause = new Error("pre-cancelled-parent");
  controller.abort(cause);
  const httpBefore = h.state.http;
  const fetchBefore = h.state.requests.length;
  for (const mode of ["complete", "stream"]) {
    const messages = [
      {
        role: "assistant",
        content: "",
        searchCalls: [{ ...calls[0], action: { type: "search" } }],
      },
    ];
    const operation =
      mode === "complete"
        ? h.anthropic.complete(bound("anthropic-messages"), request(messages, controller.signal))
        : h.anthropic
            .stream(bound("anthropic-messages"), request(messages, controller.signal))
            [Symbol.asyncIterator]()
            .next();
    await assert.rejects(operation, (error) => error === cause);
  }
  assert.equal(h.state.http, httpBefore);
  assert.equal(h.state.requests.length, fetchBefore);
  const compactRequest = h.buildCompactRequest(bound(), "Summarize facts", history);
  const fragment = JSON.parse(
    compactRequest.messages.find((message) => message.role === "user").content,
  );
  const search = JSON.parse(
    fragment.history.find((message) => message.role === "assistant").search,
  );
  assert.equal(Object.hasOwn(search[0], "results"), false);
  assert.deepEqual(plain(search[1].results), []);
  assert.deepEqual(plain(search[2].results), [
    { url: encrypted.url, title: encrypted.title, pageAge: encrypted.pageAge },
  ]);
  assert.equal(JSON.stringify(history), before);
  idle(h);
});

// The single legacy Ink case is replaced by DDD18§15.10 S8; original source/identity retained.

test("S4: final batch failure preserves undispatched facts and prior ends exactly once", async () => {
  const h = await closed();
  const delivered = item("already-delivered", "completed", { type: "search", query: "before" });
  const retained = item("batch-retained", "completed", { type: "search", queries: ["one", "two"] });
  sse(h, [
    done(delivered, 0),
    added(item("batch-retained", "searching", { type: "search", query: "base" }), 1),
    final([delivered, retained, item("", "completed")]),
  ]);
  const trace = await capture(h, h.responses.stream(bound(), request())).promise;
  assert.equal(trace.failure?.code, "INVALID");
  assert.match(trace.failure.message, /ID、索引、状态或动作/);
  assert.equal(
    trace.neutral.find((event) => event.kind === "finish" && event.reason === "error").failure,
    trace.failure,
  );
  assert.ok(!trace.neutral.some((event) => event.kind === "finish" && event.reason === "stop"));
  const calls = ends(trace);
  const byId = new Map(calls.map((call) => [call.callId, call]));
  assert.equal(calls.length, 2);
  assert.equal(byId.size, 2);
  assert.deepEqual([...byId.keys()].sort(), ["already-delivered", "batch-retained"]);
  assert.deepEqual(plain(byId.get("already-delivered").action), delivered.action);
  assert.deepEqual(plain(byId.get("batch-retained").action), {
    type: "search",
    query: "base",
    queries: ["one", "two"],
  });
  assert.ok(calls.every((call) => call.status === "completed" && !Object.hasOwn(call, "results")));
  assert.equal(searchEvents(trace).length, 2);
  assert.ok(searchEvents(trace).every((event) => event.searchStatus === "ok"));
  const evidence = trace.history.find((entry) => entry.role === "assistant");
  assert.equal(evidence.content, "");
  assert.deepEqual(plain(evidence.searchCalls), plain(calls));
  assert.equal(trace.history.at(-1).role, "system");
  assert.match(trace.history.at(-1).content, /本轮未完成/);
  idle(h);
});

test("S4: failed unknown search history omits empty assistant shells in both replay entry points", async () => {
  const h = await closed();
  sse(h, [added(item("unknown-eof", "searching", { type: "future_action" }))]);
  const failed = await capture(h, h.responses.stream(bound(), request())).promise;
  assert.equal(failed.failure?.code, "TRANSPORT");
  assert.equal(failed.history.length, 2);
  assert.equal(failed.history[0].role, "assistant");
  assert.equal(failed.history[0].content, "");
  assert.equal(failed.history[0].searchCalls[0].status, "searching");
  assert.deepEqual(plain(failed.history[0].searchCalls[0].action), { type: "unknown" });
  assert.equal(failed.history[1].role, "system");
  assert.match(failed.history[1].content, /本轮未完成/);
  const history = [{ role: "user", content: "original question" }, ...failed.history];
  const original = JSON.stringify(history);
  const functionCall = {
    callId: "function-data-only",
    name: "memory_only_display",
    arguments: '{"value":"request-data-only"}',
  };
  for (const [wire, adapter] of [
    ["openai-responses", h.responses],
    ["anthropic-messages", h.anthropic],
  ]) {
    // Neutral IR controls are request data only; no tool executor is invoked.
    const control = [
      ...history,
      {
        role: "assistant",
        content: "",
        searchCalls: [
          {
            callId: "known-structure",
            wire,
            status: "completed",
            action: { type: "search", query: "kept structure" },
          },
        ],
        toolCalls: [functionCall],
      },
      {
        role: "tool",
        toolCallId: functionCall.callId,
        name: functionCall.name,
        content: "memory result data",
      },
      { role: "assistant", content: "visible original text" },
    ];
    for (const source of [history, control]) {
      const before = JSON.stringify(source);
      for (const mode of ["complete", "stream"]) {
        const httpBefore = h.state.http;
        const fetchBefore = h.state.requests.length;
        if (mode === "complete") {
          reply(
            h,
            wire === "openai-responses"
              ? { status: "completed", output: [] }
              : { type: "message", stop_reason: "end_turn", content: [] },
          );
          await adapter.complete(bound(wire), request(source));
        } else {
          sse(
            h,
            wire === "openai-responses"
              ? [final()]
              : [
                  { type: "message_start", message: { usage: {} } },
                  { type: "message_delta", delta: { stop_reason: "end_turn" } },
                  { type: "message_stop" },
                ],
          );
          const trace = await capture(h, adapter.stream(bound(wire), request(source))).promise;
          assert.equal(trace.failure, undefined);
        }
        assert.equal(h.state.http, httpBefore + 1);
        assert.equal(h.state.requests.length, fetchBefore + 1);
        const body = h.state.requests.at(-1).body;
        const entries = wire === "openai-responses" ? body.input : body.messages;
        assert.equal(body.stream, mode === "stream");
        assert.equal(body.instructions ?? body.system, failed.history[1].content);
        assert.ok(!JSON.stringify(body).includes("unknown-eof"));
        assert.equal(JSON.stringify(body).includes("known-structure"), false);
        if (source === history) {
          assert.deepEqual(entries, [{ role: "user", content: "original question" }]);
        } else if (wire === "openai-responses") {
          assert.deepEqual(entries, [
            { role: "user", content: "original question" },
            {
              type: "function_call",
              call_id: functionCall.callId,
              name: functionCall.name,
              arguments: functionCall.arguments,
            },
            {
              type: "function_call_output",
              call_id: functionCall.callId,
              output: "memory result data",
            },
            { role: "assistant", content: "visible original text" },
          ]);
        } else {
          assert.deepEqual(entries, [
            { role: "user", content: "original question" },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: functionCall.callId,
                  name: functionCall.name,
                  input: { value: "request-data-only" },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: functionCall.callId,
                  content: "memory result data",
                },
              ],
            },
            { role: "assistant", content: [{ type: "text", text: "visible original text" }] },
          ]);
        }
        assert.equal(JSON.stringify(source), before);
        assert.equal(JSON.stringify(history), original);
      }
    }
  }
  idle(h);
});
