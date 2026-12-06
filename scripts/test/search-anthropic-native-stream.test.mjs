// DDD18 S6c2 NEW. Root alone executes after author/root same-SHA FULL gates.
// Actual Messages -> HTTP -> SseReader/parser -> collector/history -> next complete body.
// Fixed readonly sources/packages and bounded owned memory HTTP/reader/clock only.
// No host writes, network, images, Scout/Worker/tool execution, processes or file cleanup.
import assert from "node:assert/strict";
import test from "node:test";

import {
  createAnthropicFixture,
  jsonReply,
  memoryBody,
} from "./fixtures/search-anthropic-current.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const bound = () => ({
  alias: "memory-s6c2",
  provider: "fixture-anthropic",
  wire: "anthropic-messages",
  baseUrl: "https://api.anthropic.com/v1",
  model: "memory-model",
  apiKey: "memory-only-key",
  contextWindow: 128000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  streamIdleTimeoutMs: 300000,
});
const request = (messages = [{ role: "user", content: "memory question" }], signal, tools) => ({
  messages,
  tools: tools ?? [
    { type: "web_search", vendor: "anthropic", settings: {} },
    {
      name: "memory_lookup",
      parameters: {
        type: "object",
        properties: {
          done: { type: "boolean" },
          query: { type: "string", enum: ["first", "original"] },
        },
      },
    },
  ],
  ...(signal !== undefined ? { signal } : {}),
});

async function closed() {
  return createAnthropicFixture(bound(), "stream");
}

function sse(h, events, { tail = "eof", readFailure, cancelFailure } = {}) {
  const bytes = new TextEncoder().encode(
    events
      .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
      .join(""),
  );
  assert.ok(bytes.length <= 64 * 1024);
  const { body, stream } = memoryBody(h, bytes, {
    tail,
    readFailure,
    cancelFailure,
    readLimit: 4096,
    beforeCancel(body) {
      body.beforeCancel = {
        neutral: plain(h.state.trace?.neutral ?? []),
        public: plain(h.state.trace?.core ?? []),
      };
    },
  });
  h.state.reply = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: stream,
    json: async () => {
      h.state.outside++;
      throw new Error("SSE must use the actual raw reader");
    },
    text: async () => {
      h.state.outside++;
      throw new Error("No HTTP classification path");
    },
  };
  return body;
}
function capture(h, stream) {
  const trace = { neutral: [], core: [], history: [], done: false };
  h.state.trace = trace;
  const emitter = new h.TurnEmitter("memory-session", "memory-turn", {
    emit(event) {
      trace.core.push(event);
    },
  });
  async function* observed() {
    for await (const event of stream) {
      assert.ok(trace.neutral.length < 4096);
      trace.neutral.push(event);
      yield event;
    }
  }
  trace.promise = h
    .own(h.collectStream(observed(), emitter, "memory-model", trace.history), "collector")
    .then(
      (result) => {
        trace.result = result;
        trace.done = true;
        return trace;
      },
      (failure) => {
        trace.failure = failure;
        trace.done = true;
        return trace;
      },
    );
  return trace;
}
async function until(predicate) {
  for (let i = 0; i < 4096; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned memory dispatch/read did not reach the required state");
}
async function drain(controller, trace) {
  trace.controller = controller; // Retain the original parent even if its collector is unfinished.
  if (trace.done) await trace.promise;
}
function clean(h, body) {
  assert.equal(body.readers, 1);
  assert.equal(body.cancels, 1);
  assert.equal(body.releases, 1);
  assert.equal(body.waiting, false);
  assert.equal(h.timers.size, 0);
  assert.equal(h.state.outside, 0);
}
const publicText = (events) =>
  events
    .filter((event) => event.type === "model/text-delta")
    .map((event) => event.delta)
    .join("");
const lastCarrier = (trace) =>
  trace.neutral.filter((event) => event.kind === "native-search").at(-1);
const start = (index, content_block) => ({ type: "content_block_start", index, content_block });
const stop = (index) => ({ type: "content_block_stop", index });
const delta = (index, value) => ({ type: "content_block_delta", index, delta: value });
const end = (reason, usage) => [
  { type: "message_delta", delta: { stop_reason: reason }, ...(usage ? { usage } : {}) },
  { type: "message_stop" },
];
async function nextBody(h, messages, tools) {
  const before = JSON.stringify(messages);
  // A known close rejection retains its original capacity/body graph. Replay uses a fresh owner.
  let destination = h;
  if (h.capacity.hasActiveWork) {
    assert.ok(h.expectedCloseFailures.size > 0);
    assert.ok(
      [...h.expectedCloseFailures].every(
        (cause) =>
          h.state.trace.failure === cause || h.state.trace.failure?.errors?.includes(cause),
      ),
    );
    destination = await closed();
  }
  jsonReply(destination, {
    stop_reason: "end_turn",
    content: [{ type: "text", text: "memory reply" }],
  });
  await destination.adapter.complete(bound(), request(messages, undefined, tools));
  assert.equal(JSON.stringify(messages), before);
  return destination.state.requests.at(-1).body;
}
function continuation(result) {
  return [
    {
      role: "assistant",
      content: result.text,
      toolCalls: result.toolCalls,
      searchCalls: result.searchCalls,
      nativeSearch: result.nativeSearch,
    },
    ...result.toolCalls.map((call) => ({
      role: "tool",
      toolCallId: call.callId,
      name: call.name,
      content: "memory result",
    })),
    { role: "user", content: "continue" },
  ];
}
const citation = () => ({
  type: "web_search_result_location",
  url: "https://cite.example/a(b)?x=1&y=2",
  title: "文档[😀]",
  cited_text: "真实引用😀",
  encrypted_index: "CIPHER-index",
  opaque: null,
});
function full() {
  const cite = citation();
  const text = { type: "text", text: "初始😀增量", citations: [cite], future: null };
  const thinking = {
    type: "thinking",
    thinking: "先思补充",
    signature: "signature-final",
    opaque: null,
  };
  const redacted = { type: "redacted_thinking", data: "CIPHER-redacted", opaque: null };
  const server = {
    type: "server_tool_use",
    id: "server",
    name: "web_search",
    input: { query: "memory search" },
    opaque: null,
  };
  const result = {
    type: "web_search_tool_result",
    tool_use_id: "server",
    content: [
      {
        type: "web_search_result",
        url: cite.url,
        title: "已引用来源",
        encrypted_content: "CIPHER-result-1",
        page_age: null,
        opaque: null,
      },
      {
        type: "web_search_result",
        url: "https://consult.example/read",
        title: "检索来源",
        encrypted_content: "CIPHER-result-2",
        page_age: "today",
        opaque: null,
      },
    ],
    opaque: null,
  };
  const fn = {
    type: "tool_use",
    id: "client",
    name: "memory_lookup",
    input: { done: true },
    opaque: null,
  };
  const blocks = [text, thinking, redacted, server, result, fn];
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 17 } } },
    start(0, { ...text, text: "初始😀", citations: null }),
    delta(0, { type: "text_delta", text: "增量" }),
    delta(0, { type: "citations_delta", citation: cite }),
    stop(0),
    start(1, { ...thinking, thinking: "先思", signature: "signature-" }),
    delta(1, { type: "thinking_delta", thinking: "补充" }),
    delta(1, { type: "signature_delta", signature: "signature-final" }),
    stop(1),
    start(2, redacted),
    stop(2),
    start(3, { ...server, input: {} }),
    delta(3, { type: "input_json_delta", partial_json: '{ "query" : "memory search" }' }),
    stop(3),
    start(4, result),
    stop(4),
    start(5, { ...fn, input: {} }),
    delta(5, { type: "input_json_delta", partial_json: '{ "done" : true }' }),
    stop(5),
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    { type: "message_delta", delta: { stop_reason: null }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  ];
  return { blocks, events, cite };
}

test("S6c2: actual ordered increments, citations and canonical tools replay through the next body", async () => {
  const h = await closed();
  const fixture = full();
  const original = JSON.stringify(fixture);
  const controller = new AbortController();
  const body = sse(h, fixture.events);
  const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
  try {
    await trace.promise;
    assert.equal(trace.failure, undefined);
    assert.equal(trace.result.finishReason, "tool_use");
    assert.deepEqual(plain(trace.result.usage), { inputTokens: 17, outputTokens: 10 });
    assert.deepEqual(plain(trace.result.toolCalls), [
      { callId: "client", name: "memory_lookup", arguments: '{"done":true}' },
    ]);
    assert.deepEqual(plain(trace.result.nativeSearch.blocks), fixture.blocks);
    assert.equal(trace.result.nativeSearch.replayable, true);
    assert.deepEqual(plain(trace.result.nativeSearch.source), {
      provider: "fixture-anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "memory-model",
    });
    assert.equal(trace.result.searchCalls[0].callId, "server");
    assert.equal(trace.result.searchCalls[0].status, "completed");
    assert.equal(trace.result.searchCalls[0].action.query, "memory search");
    assert.equal(trace.result.searchCalls[0].results.length, 2);
    assert.equal(trace.result.searchCalls[0].results[0].pageAge, undefined);
    assert.equal(trace.result.searchCalls[0].results[1].pageAge, "today");
    assert.equal(publicText(trace.core).split("初始😀").length - 1, 1);
    assert.ok(publicText(body.beforeCancel.public).includes(`<${fixture.cite.url}>`));
    assert.ok(publicText(body.beforeCancel.public).includes("引用来源："));
    assert.ok(trace.result.text.includes("文档\\[😀\\]"));
    assert.ok(trace.result.text.includes("检索参考来源："));
    assert.ok(!JSON.stringify(trace.core).includes("CIPHER"));
    assert.equal(trace.history.length, 0);
    const sent = await nextBody(h, continuation(trace.result));
    assert.deepEqual(sent.messages[0].content, fixture.blocks);
    assert.equal(sent.messages[0].content.filter((block) => block.type === "tool_use").length, 1);
    assert.equal(sent.messages[1].content[0].tool_use_id, "client");
    assert.equal(JSON.stringify(fixture), original);
    assert.equal(h.state.requests.length, 2);
    clean(h, body);
  } finally {
    await drain(controller, trace);
  }
});

test("S6c2: pending servers use the sent tools snapshot and match a later result-only response", async () => {
  const h = await closed();
  const controller = new AbortController();
  const req = request(undefined, controller.signal);
  const originalTools = plain(req.tools);
  const pending = [
    {
      type: "server_tool_use",
      id: "pending",
      name: "web_search",
      input: { query: "pending query" },
      opaque: null,
    },
    { type: "text", text: "待执行", citations: null },
    { type: "tool_use", id: "client", name: "memory_lookup", input: { done: true } },
  ];
  const events = pending
    .flatMap((block, index) => [start(index, block), stop(index)])
    .concat(end("tool_use"));
  h.state.afterFetch = () => {
    req.tools[1].parameters.properties.query.enum[1] = "changed";
    h.state.afterFetch = undefined;
  };
  const firstBody = sse(h, events);
  const first = capture(h, h.adapter.stream(bound(), req));
  let second;
  try {
    await first.promise;
    assert.equal(first.failure, undefined);
    assert.equal(first.result.nativeSearch.replayable, true);
    assert.deepEqual(plain(first.result.nativeSearch.tools), h.state.requests[0].body.tools);
    assert.equal(
      first.result.nativeSearch.tools[1].input_schema.properties.query.enum[1],
      "original",
    );
    assert.equal(req.tools[1].parameters.properties.query.enum[1], "changed");
    assert.equal(first.result.searchCalls[0].status, "in_progress");
    assert.equal(h.state.requests.length, 1);
    clean(h, firstBody);
    const firstHistory = continuation(first.result);
    const resultOnly = {
      type: "web_search_tool_result",
      tool_use_id: "pending",
      content: [],
      opaque: null,
    };
    const secondBody = sse(h, [start(0, resultOnly), stop(0), ...end("end_turn")]);
    second = capture(
      h,
      h.adapter.stream(bound(), request(firstHistory, controller.signal, originalTools)),
    );
    await second.promise;
    assert.equal(second.failure, undefined);
    assert.deepEqual(h.state.requests[1].body.messages[0].content, pending);
    assert.equal(second.result.nativeSearch.replayable, true);
    assert.equal(second.result.searchCalls[0].callId, "pending");
    assert.equal(second.result.searchCalls[0].action.type, "unknown");
    assert.deepEqual(plain(second.result.searchCalls[0].results), []);
    const history = [...firstHistory, ...continuation(second.result)];
    const before = JSON.stringify(history);
    const sent = await nextBody(h, history, originalTools);
    assert.deepEqual(
      sent.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.content),
      [pending, [resultOnly]],
    );
    const fallback = await nextBody(h, history, req.tools);
    const content = fallback.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content : [],
    );
    assert.equal(
      content.some((block) => ["server_tool_use", "web_search_tool_result"].includes(block.type)),
      false,
    );
    assert.equal(
      content.filter((block) => block.type === "tool_use" && block.id === "client").length,
      1,
    );
    assert.equal(
      content.filter((block) => block.type === "tool_result" && block.tool_use_id === "client")
        .length,
      1,
    );
    assert.equal(
      content.some((block) => block.type === "text" && block.text === "待执行"),
      true,
    );
    assert.equal(JSON.stringify(history), before);
    assert.equal(h.state.requests.length, 4);
    clean(h, secondBody);
  } finally {
    await drain(controller, first);
    if (second) await drain(controller, second);
  }
});

test("S6c2: actual guards reject bad positions and retain bounded facts while duplicates stay silent", async () => {
  const seed = [
    start(0, {
      type: "server_tool_use",
      id: "guard",
      name: "web_search",
      input: { query: "guard query" },
    }),
    stop(0),
    start(1, { type: "web_search_tool_result", tool_use_id: "guard", content: [] }),
    stop(1),
    start(2, { type: "text", text: "kept", citations: null }),
  ];
  const bad = [
    ["unregistered", [delta(7, { type: "text_delta", text: "POISON" })]],
    ["wrong owner", [delta(2, { type: "thinking_delta", thinking: "POISON" })]],
    ["wrong value", [delta(2, { type: "text_delta", text: 7 })]],
    ["bad citation", [delta(2, { type: "citations_delta", citation: null })]],
    ["conflicting start", [start(2, { type: "text", text: "POISON", citations: null })]],
    ["unclosed", end("end_turn")],
    ["gap", [stop(2), start(4, { type: "text", text: "gap" }), stop(4), ...end("end_turn")]],
  ];
  for (const [name, suffix] of bad) {
    const h = await closed();
    const controller = new AbortController();
    const body = sse(h, [...seed, ...suffix]);
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    try {
      await trace.promise;
      assert.equal(trace.failure.code, "INVALID", name);
      const carrier = lastCarrier(trace).payload;
      assert.equal(carrier.replayable, false);
      assert.equal(carrier.blocks[2].text, "kept");
      assert.equal(carrier.blocks[2].citations, null);
      assert.equal(publicText(trace.core).includes("POISON"), false);
      assert.equal(trace.neutral.filter((event) => event.kind === "hosted-search-end").length, 1);
      assert.equal(
        trace.neutral.some((event) => event.kind === "tool-call"),
        false,
      );
      assert.equal(trace.history[0].nativeSearch.replayable, false);
      clean(h, body);
    } finally {
      await drain(controller, trace);
    }
  }
  {
    const h = await closed();
    const controller = new AbortController();
    const future = { type: "future_block", opaque: "CIPHER-future", future: null };
    const body = sse(h, [
      ...seed,
      seed.at(-1),
      { type: "future_event", index: 999 },
      delta(999, { type: "future_delta", opaque: null }),
      delta(2, { type: "text_delta", text: "+" }),
      stop(2),
      delta(2, { type: "text_delta", text: "POISON" }),
      start(2, { type: "text", text: "POISON" }),
      stop(2),
      start(3, future),
      stop(3),
      ...end("end_turn"),
    ]);
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    try {
      await trace.promise;
      assert.equal(trace.failure, undefined);
      assert.equal(trace.result.text, "kept+");
      assert.equal(publicText(trace.core), "kept+");
      assert.deepEqual(plain(trace.result.nativeSearch.blocks[3]), future);
      assert.equal(trace.result.nativeSearch.replayable, false);
      assert.equal(trace.neutral.filter((event) => event.kind === "hosted-search-end").length, 1);
      clean(h, body);
    } finally {
      await drain(controller, trace);
    }
  }
  const capacity = seed.slice(0, 4);
  for (let index = 2; index < 256; index++)
    capacity.push(start(index, { type: "text", text: "x" }), stop(index));
  for (const overflow of [false, true]) {
    const h = await closed();
    const controller = new AbortController();
    const body = sse(h, [
      ...capacity,
      ...(overflow ? [start(256, { type: "text", text: "POISON" })] : end("end_turn")),
    ]);
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    try {
      await trace.promise;
      assert.equal(trace.failure?.code, overflow ? "INVALID" : undefined);
      assert.equal(lastCarrier(trace).payload.blocks.length, 256);
      assert.equal(lastCarrier(trace).payload.replayable, !overflow);
      assert.equal(trace.neutral.filter((event) => event.kind === "hosted-search-end").length, 1);
      assert.equal(publicText(trace.core).includes("POISON"), false);
      clean(h, body);
    } finally {
      await drain(controller, trace);
    }
  }
});

test("S6c2: EOF, read, frame, vendor and cancellation failures keep real partial raw and search facts", async () => {
  const serverArgs = '{"query":"unfinished';
  const clientArgs = '{"done":';
  const events = [
    start(0, { type: "server_tool_use", id: "waiting", name: "web_search", input: {} }),
    delta(0, { type: "input_json_delta", partial_json: serverArgs }),
    start(1, {
      type: "web_search_tool_result",
      tool_use_id: "obtained",
      content: [
        {
          type: "web_search_result",
          url: "https://obtained.example/read",
          title: "已得结果",
          encrypted_content: "CIPHER-obtained",
          page_age: null,
        },
      ],
    }),
    stop(1),
    start(2, { type: "text", text: "已得正文", citations: [citation()] }),
    stop(2),
    start(3, { type: "tool_use", id: "client", name: "memory_lookup", input: {} }),
    delta(3, { type: "input_json_delta", partial_json: clientArgs }),
  ];
  for (const kind of ["eof", "read", "frame", "vendor", "cancel"]) {
    const h = await closed();
    const controller = new AbortController();
    const primary =
      kind === "read"
        ? new h.ModelFailure("TIMEOUT", "owned read failed")
        : new Error("owned parent cancellation");
    const closeFailure = ["read", "cancel"].includes(kind)
      ? new Error("owned cancel rejection")
      : undefined;
    const suffix =
      kind === "frame"
        ? ["{"]
        : kind === "vendor"
          ? [{ type: "error", error: { message: "owned vendor failure" } }]
          : [];
    const body = sse(h, [...events, ...suffix], {
      tail: kind === "read" ? "reject" : kind === "cancel" ? "wait" : "eof",
      readFailure: primary,
      cancelFailure: closeFailure,
    });
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    try {
      if (kind === "cancel") {
        await until(() => h.state.requests.length === 1 && body.waiting && h.timers.size === 1);
        controller.abort(primary);
      }
      await trace.promise;
      if (closeFailure) {
        assert.ok(Array.isArray(trace.failure.errors));
        assert.ok(trace.failure.errors.includes(primary));
        assert.ok(trace.failure.errors.includes(closeFailure));
      } else assert.equal(trace.failure.code, kind === "eof" ? "TRANSPORT" : "INVALID");
      const carrier = lastCarrier(trace).payload;
      assert.equal(carrier.replayable, false);
      assert.equal(carrier.blocks[0].input, serverArgs);
      assert.equal(carrier.blocks[3].input, clientArgs);
      assert.equal(carrier.blocks[1].content[0].encrypted_content, "CIPHER-obtained");
      const facts = new Map(trace.history[0].searchCalls.map((call) => [call.callId, call]));
      assert.equal(facts.get("waiting").status, "in_progress");
      assert.equal(facts.get("waiting").action.type, "unknown");
      assert.equal(facts.get("obtained").status, "completed");
      assert.equal(facts.get("obtained").results.length, 1);
      assert.equal(trace.neutral.filter((event) => event.kind === "hosted-search-end").length, 2);
      assert.equal(
        trace.neutral.some((event) => event.kind === "tool-call"),
        false,
      );
      // Parent abort owns the raw cancel before the adapter can flush its acquired facts.
      if (kind !== "cancel")
        assert.ok(publicText(body.beforeCancel.public).includes(`<${citation().url}>`));
      assert.ok(publicText(trace.core).includes(`<${citation().url}>`));
      assert.equal(JSON.stringify(trace.core).includes("CIPHER"), false);
      assert.ok(trace.history.at(-1).content.includes("本轮未完成"));
      const sent = await nextBody(h, trace.history);
      assert.ok(sent.messages[0].content[0].text.includes("已得正文"));
      assert.ok(sent.system.includes("本轮未完成"));
      assert.equal(JSON.stringify(sent.messages).includes("CIPHER"), false);
      assert.equal(
        sent.messages.some(
          (message) =>
            Array.isArray(message.content) &&
            message.content.some((block) => block.type === "tool_use"),
        ),
        false,
      );
      clean(h, body);
    } finally {
      await drain(controller, trace);
    }
  }
});

test("S6c2: final close failure preserves final presentation before close and pause never hides a request", async () => {
  {
    const h = await closed();
    const fixture = full();
    const controller = new AbortController();
    const failure = new Error("owned final close rejection");
    const body = sse(h, fixture.events, { cancelFailure: failure });
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    try {
      await trace.promise;
      assert.equal(trace.failure, failure);
      const before = body.beforeCancel.neutral.find((event) => event.kind === "native-search");
      assert.equal(before.payload.replayable, false);
      assert.deepEqual(before.payload.blocks, fixture.blocks);
      assert.ok(before.displayText.includes("初始😀增量"));
      assert.ok(before.displayText.includes(`<${fixture.cite.url}>`));
      assert.equal(trace.history[0].content, before.displayText);
      assert.equal(trace.history[0].nativeSearch.replayable, false);
      assert.equal(trace.neutral.filter((event) => event.kind === "hosted-search-end").length, 1);
      assert.equal(
        trace.neutral.some((event) => event.kind === "tool-call"),
        false,
      );
      assert.equal(publicText(trace.core).split("引用来源：").length - 1, 1);
      assert.ok(publicText(body.beforeCancel.public).includes("检索参考来源："));
      assert.equal(JSON.stringify(trace.core).includes("CIPHER"), false);
      const sent = await nextBody(h, trace.history);
      assert.equal(sent.messages[0].content[0].text, before.displayText);
      assert.equal(sent.messages[0].content.length, 1);
      assert.ok(sent.system.includes("本轮未完成"));
      clean(h, body);
    } finally {
      await drain(controller, trace);
    }
  }
  {
    const h = await closed();
    const controller = new AbortController();
    const blocks = [
      { type: "server_tool_use", id: "pause", name: "web_search", input: { query: "pause query" } },
      { type: "text", text: "待继续", citations: null },
    ];
    const body = sse(
      h,
      blocks
        .flatMap((block, index) => [start(index, block), stop(index)])
        .concat(end("pause_turn")),
    );
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    try {
      await trace.promise;
      assert.equal(trace.failure, undefined);
      assert.equal(trace.result.finishReason, "pause");
      assert.equal(lastCarrier(trace).payload.stopReason, "pause_turn");
      assert.deepEqual(plain(lastCarrier(trace).payload.tools), h.state.requests[0].body.tools);
      assert.deepEqual(plain(lastCarrier(trace).payload.blocks), blocks);
      assert.equal(lastCarrier(trace).payload.replayable, true);
      assert.throws(() => h.assertModelStep(trace.result, trace.history), {
        code: "INVALID",
        message: /暂停续接/,
      });
      assert.equal(trace.history[0].nativeSearch.replayable, false);
      assert.equal(trace.result.nativeSearch.replayable, true);
      assert.equal(trace.history[0].content, "待继续");
      assert.equal(
        trace.neutral.some((event) => event.kind === "tool-call"),
        false,
      );
      assert.equal(h.state.requests.length, 1);
      clean(h, body);
    } finally {
      await drain(controller, trace);
    }
  }
});

test("S6c2: real stops retain syntax fragments until max_tokens or normal tool_use determines failure", async () => {
  for (const native of [true, false])
    for (const reason of ["max_tokens", "tool_use"]) {
      const h = await closed();
      const controller = new AbortController();
      const req = request(undefined, controller.signal);
      if (!native) req.tools = req.tools.filter((tool) => tool.vendor !== "anthropic");
      const blocks = native
        ? [
            { type: "server_tool_use", id: "truncated", name: "web_search", input: {} },
            { type: "tool_use", id: "client", name: "memory_lookup", input: {} },
            { type: "text", text: "截断前正文", citations: null },
          ]
        : [
            { type: "tool_use", id: "client", name: "memory_lookup", input: {} },
            { type: "text", text: "截断前正文", citations: null },
          ];
      const events = [{ type: "message_start", message: { usage: { input_tokens: 17 } } }];
      for (const [index, block] of blocks.entries()) {
        events.push(start(index, block));
        if (block.type !== "text")
          events.push(
            delta(index, {
              type: "input_json_delta",
              partial_json: block.type === "server_tool_use" ? '{"query":"cut' : '{"done":',
            }),
          );
        events.push(stop(index));
      }
      events.push(
        { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 91 } },
        { type: "message_delta", delta: { stop_reason: null }, usage: { output_tokens: 91 } },
        { type: "message_stop" },
      );
      const body = sse(h, events);
      const trace = capture(h, h.adapter.stream(bound(), req));
      try {
        await trace.promise;
        assert.equal(
          trace.neutral.some((event) => event.kind === "tool-call"),
          false,
        );
        assert.deepEqual(
          plain(trace.neutral.filter((event) => event.kind === "usage").at(-1).usage),
          { outputTokens: 91 },
        );
        if (reason === "max_tokens") {
          assert.equal(trace.failure, undefined);
          assert.equal(trace.result.finishReason, "length");
          assert.deepEqual(plain(trace.result.usage), { inputTokens: 17, outputTokens: 91 });
          assert.deepEqual(plain(trace.result.toolCalls), []);
          assert.ok(trace.result.text.includes("截断前正文"));
          assert.throws(
            () => h.assertModelStep(trace.result, trace.history),
            (error) => error.code === "INVALID",
          );
        } else assert.equal(trace.failure.code, "INVALID");
        if (native) {
          const carrier = lastCarrier(trace).payload;
          assert.equal(carrier.replayable, false);
          assert.equal(carrier.stopReason, reason);
          assert.equal(carrier.blocks[0].input, '{"query":"cut');
          assert.equal(carrier.blocks[1].input, '{"done":');
          assert.equal(trace.history[0].nativeSearch.replayable, false);
          assert.equal(trace.history[0].searchCalls[0].status, "in_progress");
          assert.equal(trace.history[0].searchCalls[0].action.type, "unknown");
        } else assert.equal(lastCarrier(trace), undefined);
        assert.equal(
          trace.history.some((message) => message.role === "tool"),
          false,
        );
        assert.ok(trace.history.at(-1).content.includes("本轮未完成"));
        const sent = await nextBody(h, trace.history, req.tools);
        assert.ok(sent.messages[0].content[0].text.includes("截断前正文"));
        assert.equal(
          sent.messages[0].content.some(
            (block) => block.type === "tool_use" || block.type === "server_tool_use",
          ),
          false,
        );
        clean(h, body);
      } finally {
        await drain(controller, trace);
      }
    }
});

test("S6c2 follow-up: full signature frames replace earlier values in successful and failed raw history", async () => {
  for (const failed of [false, true]) {
    const h = await closed();
    const controller = new AbortController();
    const server = {
      type: "server_tool_use",
      id: "signature-search",
      name: "web_search",
      input: { query: "signature query" },
      opaque: null,
    };
    const result = { type: "web_search_tool_result", tool_use_id: "signature-search", content: [] };
    const thinking = {
      type: "thinking",
      thinking: "初始思考+增量",
      signature: "CIPHER-signature-last",
      future: null,
    };
    const text = { type: "text", text: "可见正文", citations: null };
    const blocks = [server, result, thinking, text];
    const events = [
      start(0, server),
      stop(0),
      start(1, result),
      stop(1),
      start(2, { ...thinking, thinking: "初始思考", signature: "CIPHER-signature-start" }),
      delta(2, { type: "thinking_delta", thinking: "+增量" }),
      delta(2, { type: "signature_delta", signature: "CIPHER-signature-first" }),
      delta(2, { type: "signature_delta", signature: "CIPHER-signature-last" }),
      stop(2),
      start(3, text),
      stop(3),
      ...(failed ? [] : end("end_turn")),
    ];
    const primary = new h.ModelFailure("TIMEOUT", "owned signature read failure");
    const body = sse(h, events, { tail: failed ? "reject" : "eof", readFailure: primary });
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    try {
      await trace.promise;
      assert.equal(trace.failure, failed ? primary : undefined);
      const carrier = lastCarrier(trace).payload;
      assert.deepEqual(plain(carrier.blocks), blocks);
      assert.equal(carrier.replayable, !failed);
      assert.equal(carrier.blocks[2].signature, "CIPHER-signature-last");
      assert.equal(carrier.blocks[2].thinking, "初始思考+增量");
      assert.equal(publicText(trace.core), "可见正文");
      assert.equal(JSON.stringify(trace.core).includes("CIPHER"), false);
      assert.equal(
        trace.neutral.some((event) => event.kind === "tool-call"),
        false,
      );
      assert.equal(trace.neutral.filter((event) => event.kind === "hosted-search-end").length, 1);
      const history = failed ? trace.history : continuation(trace.result);
      const sent = await nextBody(h, history);
      if (failed) {
        assert.equal(trace.history[0].nativeSearch.replayable, false);
        assert.deepEqual(plain(trace.history[0].nativeSearch.blocks), blocks);
        assert.deepEqual(sent.messages[0].content, [{ type: "text", text: "可见正文" }]);
        assert.ok(sent.system.includes("本轮未完成"));
        assert.equal(JSON.stringify(sent.messages).includes("CIPHER"), false);
      } else {
        assert.equal(trace.result.finishReason, "stop");
        assert.deepEqual(sent.messages[0].content, blocks);
        assert.equal(sent.messages[0].content[2].signature, "CIPHER-signature-last");
        assert.equal(JSON.stringify(sent.messages).includes("CIPHER-signature-start"), false);
        assert.equal(JSON.stringify(sent.messages).includes("CIPHER-signature-first"), false);
      }
      assert.equal(h.state.requests.length, 2);
      clean(h, body);
    } finally {
      await drain(controller, trace);
    }
  }
});
