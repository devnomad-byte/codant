// Current Responses SSE/parser/collector/native-history replay, original nine identities.
// All transport/reader/clock ports are finite RAM; original unknown owners remain retained.
import assert from "node:assert/strict";
import test from "node:test";

import {
  createResponsesStreamFixture,
  jsonReply,
  memoryBody,
} from "./fixtures/search-anthropic-current.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const bound = () => ({
  alias: "memory-s6b2",
  provider: "fixture-openai",
  wire: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  model: "memory-model",
  apiKey: "memory-only-key",
  contextWindow: 128000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  streamIdleTimeoutMs: 300000,
});
const request = (messages = [{ role: "user", content: "memory question" }], signal) => ({
  messages,
  tools: [
    { type: "web_search", vendor: "openai", settings: {} },
    { name: "memory_lookup", parameters: { type: "object", properties: {} } },
    { name: "memory_lookup_final", parameters: { type: "object", properties: {} } },
  ],
  ...(signal !== undefined ? { signal } : {}),
});

const closed = createResponsesStreamFixture;

function sse(h, events, { tail = "eof", readFailure, cancelFailure } = {}) {
  const bytes = new TextEncoder().encode(
    events
      .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
      .join(""),
  );
  assert.ok(bytes.length <= 64 * 1024);
  const { body, stream } = memoryBody(h, bytes, {
    chunkSize: 31,
    tail,
    readFailure,
    cancelFailure,
    readLimit: 4096,
    beforeCancel(original) {
      original.beforeCancel = {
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
    json() {
      h.state.outside++;
      throw new Error("SSE must use the actual raw reader");
    },
    text() {
      h.state.outside++;
      throw new Error("No HTTP classification path");
    },
  };
  return body;
}
function capture(h, stream) {
  const trace = { neutral: [], core: [], history: [], done: false, controller: undefined };
  h.state.trace = trace;
  const emitter = new h.TurnEmitter("memory-session", "memory-turn", {
    emit(event) {
      trace.core.push(event);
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
        trace.done = true;
        return trace;
      },
      (failure) => {
        trace.failure = failure;
        trace.done = true;
        return trace;
      },
    ),
    "collectStream view",
  );
  return trace;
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
async function nextBody(h, messages) {
  const before = JSON.stringify(messages);
  jsonReply(h, { status: "completed", output: [] });
  await h.adapter.complete(bound(), request(messages));
  assert.equal(JSON.stringify(messages), before);
  return h.state.requests.at(-1).body;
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

function partial() {
  const citation = {
    type: "url_citation",
    url: "https://cite.example/a(b)?x=1&y=2",
    title: "文档",
    start_index: 1,
    end_index: 7,
    opaque: null,
  };
  const reason = {
    type: "reasoning",
    id: "reason",
    summary: [{ type: "summary_text", text: "摘要完成" }],
    encrypted_content: "OPAQUE-reason",
    future: null,
  };
  const message = {
    type: "message",
    id: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "块正文😀", annotations: [citation], opaque: null }],
  };
  const fn = {
    type: "function_call",
    id: "function",
    call_id: "client",
    name: "memory_lookup",
    arguments: '{"done":true}',
    opaque: null,
  };
  const search = {
    type: "web_search_call",
    id: "search",
    status: "completed",
    action: {
      type: "search",
      queries: ["first", "second"],
      sources: [
        { url: citation.url, title: "重复引用" },
        { url: "https://consult.example/read", title: "咨询来源", opaque: null },
      ],
      opaque: null,
    },
    future: null,
  };
  const events = [
    {
      type: "response.output_item.added",
      output_index: 3,
      item: {
        type: "web_search_call",
        id: "search",
        status: "in_progress",
        action: { type: "search" },
      },
    },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { type: "message", id: "message", role: "assistant", content: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 2,
      item: {
        type: "function_call",
        id: "function",
        call_id: "client",
        name: "memory_lookup",
        arguments: "",
      },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "reasoning", id: "reason", summary: [] },
    },
    {
      type: "response.content_part.added",
      output_index: 1,
      item_id: "message",
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      output_index: 1,
      item_id: "message",
      content_index: 0,
      delta: "草稿😀",
    },
    {
      type: "response.output_text.delta",
      output_index: 1,
      item_id: "message",
      content_index: 0,
      delta: "e\u0301",
    },
    {
      type: "response.output_text.annotation.added",
      output_index: 1,
      item_id: "message",
      content_index: 0,
      annotation_index: 0,
      annotation: citation,
    },
    {
      type: "response.output_text.done",
      output_index: 1,
      item_id: "message",
      content_index: 0,
      text: "收束😀",
    },
    {
      type: "response.content_part.done",
      output_index: 1,
      item_id: "message",
      content_index: 0,
      part: message.content[0],
    },
    {
      type: "response.reasoning_summary_part.added",
      output_index: 0,
      item_id: "reason",
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    },
    {
      type: "response.reasoning_summary_text.delta",
      output_index: 0,
      item_id: "reason",
      summary_index: 0,
      delta: "临时摘要",
    },
    {
      type: "response.reasoning_summary_text.done",
      output_index: 0,
      item_id: "reason",
      summary_index: 0,
      text: "摘要收束",
    },
    {
      type: "response.reasoning_summary_part.done",
      output_index: 0,
      item_id: "reason",
      summary_index: 0,
      part: reason.summary[0],
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 2,
      item_id: "function",
      delta: '{"old":',
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 2,
      item_id: "function",
      delta: "1}",
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 2,
      item_id: "function",
      arguments: fn.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item: reason },
    { type: "response.output_item.done", output_index: 1, item: message },
    { type: "response.output_item.done", output_index: 2, item: fn },
    { type: "response.web_search_call.completed", output_index: 3, item_id: "search" },
    { type: "response.output_item.done", output_index: 3, item: search },
  ];
  return { events, items: [reason, message, fn, search], citation };
}

test("S6b2: real deltas and final rich output control order, functions, public text and next body", async () => {
  const h = await closed();
  const p = partial();
  const final = plain(p.items);
  final[0].encrypted_content = "OPAQUE-final";
  final[0].future = { rich: null };
  final[1].content = [
    {
      ...p.items[1].content[0],
      text: "最终😀e\u0301",
      annotations: [{ ...p.citation, final: null }],
    },
    { type: "output_text", text: "；尾段", annotations: [], future: { keep: true } },
  ];
  final[2].name = "memory_lookup_final";
  final[2].arguments = '{"final":2}';
  const ghost = {
    type: "function_call",
    id: "ghost",
    call_id: "ghost-client",
    name: "memory_lookup",
    arguments: "{}",
  };
  const events = [
    ...p.events,
    { type: "response.output_item.done", output_index: 4, item: ghost },
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: final,
        usage: { input_tokens: 4, output_tokens: 5 },
      },
    },
  ];
  const before = JSON.stringify(events);
  const body = sse(h, events);
  const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
  assert.equal(trace.failure, undefined);
  assert.equal(trace.result.finishReason, "tool_use");
  assert.deepEqual(plain(trace.result.toolCalls), [
    { callId: "client", name: "memory_lookup_final", arguments: '{"final":2}' },
  ]);
  assert.deepEqual(plain(trace.result.nativeSearch.blocks), final);
  assert.equal(trace.result.nativeSearch.replayable, true);
  assert.equal(
    trace.result.text,
    "最终😀e\u0301 [文档](<https://cite.example/a(b)?x=1&y=2>)；尾段\n\n检索参考来源：[咨询来源](<https://consult.example/read>)",
  );
  assert.equal(trace.result.searchCalls[0].results, undefined);
  assert.equal(trace.neutral.filter((event) => event.kind === "hosted-search-end").length, 1);
  assert.ok(publicText(trace.core).startsWith("草稿😀e\u0301"));
  assert.ok(
    publicText(body.beforeCancel.public).includes("[文档](<https://cite.example/a(b)?x=1&y=2>)"),
  );
  assert.ok(publicText(body.beforeCancel.public).includes("检索参考来源"));
  assert.ok(
    body.beforeCancel.neutral.some(
      (event) => event.kind === "native-search" && event.payload.replayable === false,
    ),
  );
  assert.equal(JSON.stringify(trace.core).includes("OPAQUE"), false);
  assert.equal(JSON.stringify(trace.core).includes("nativeSearch"), false);
  clean(h, body);
  const sent = await nextBody(h, continuation(trace.result));
  assert.deepEqual(sent.input, [
    ...final,
    { type: "function_call_output", call_id: "client", output: "memory result" },
    { role: "user", content: "continue" },
  ]);
  assert.equal(sent.input.filter((item) => item.type === "function_call").length, 1);
  assert.equal("nativeSearch" in sent, false);
  assert.deepEqual(sent.include, ["web_search_call.action.sources"]);
  assert.equal(JSON.stringify(events), before);
  assert.equal(h.state.outside, 0);
});

test("S6b2: authoritative empty final output clears observed draft and pending functions", async () => {
  const h = await closed();
  const p = partial();
  const body = sse(h, [
    ...p.events,
    { type: "response.completed", response: { status: "completed", output: [] } },
  ]);
  const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
  assert.equal(trace.failure, undefined);
  assert.equal(trace.result.text, "");
  assert.equal(trace.result.finishReason, "stop");
  assert.deepEqual(plain(trace.result.toolCalls), []);
  assert.deepEqual(plain(trace.result.nativeSearch.blocks), []);
  assert.equal(trace.result.nativeSearch.replayable, true);
  assert.ok(
    trace.neutral.some((event) => event.kind === "native-search" && event.displayText === ""),
  );
  assert.ok(
    publicText(trace.core).startsWith("草稿😀e\u0301"),
    "Existing delta facts are not rewritten",
  );
  clean(h, body);
  const sent = await nextBody(h, continuation(trace.result));
  assert.deepEqual(sent.input, [{ role: "user", content: "continue" }]);
  assert.equal(h.state.outside, 0);
});

test("S6b2: missing final array keeps indexed delta/done evidence and ordinary function fallback", async () => {
  const h = await closed();
  const p = partial();
  const before = JSON.stringify(p);
  const body = sse(h, [
    ...p.events,
    { type: "response.completed", response: { status: "completed" } },
  ]);
  const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
  assert.equal(trace.failure, undefined);
  assert.deepEqual(plain(trace.result.nativeSearch.blocks), p.items);
  assert.equal(trace.result.nativeSearch.replayable, false);
  assert.deepEqual(plain(trace.result.toolCalls), [
    { callId: "client", name: "memory_lookup", arguments: '{"done":true}' },
  ]);
  assert.ok(trace.result.text.startsWith("草稿😀e\u0301"));
  assert.ok(trace.result.text.includes("引用来源"));
  assert.equal(
    trace.neutral.some(
      (event) => event.kind === "native-search" && event.displayText !== undefined,
    ),
    false,
  );
  clean(h, body);
  const sent = await nextBody(h, continuation(trace.result));
  assert.deepEqual(sent.input, [
    { role: "assistant", content: trace.result.text },
    { type: "function_call", call_id: "client", name: "memory_lookup", arguments: '{"done":true}' },
    { type: "function_call_output", call_id: "client", output: "memory result" },
    { role: "user", content: "continue" },
  ]);
  assert.equal(JSON.stringify(p), before);
  assert.equal(h.state.outside, 0);
});

test("S6b2: EOF, read, damaged frame, server failure and close rejection retain acquired facts", async () => {
  for (const fault of ["eof", "read", "frame", "server", "server-invalid-search", "close"]) {
    const h = await closed();
    const p = partial();
    const primary = new h.ModelFailure("TRANSPORT", "Owned read failure");
    const closing = new h.ModelFailure("TRANSPORT", "Owned close failure");
    let events = p.events;
    let acquired = p.items;
    if (fault === "read") {
      // A read failure observes the actual deltas, without later item/part/arguments done overwrites.
      events = events.filter((event) => !event.type.endsWith(".done"));
      acquired = [
        {
          type: "reasoning",
          id: "reason",
          summary: [{ type: "summary_text", text: "临时摘要" }],
        },
        {
          type: "message",
          id: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "草稿😀e\u0301", annotations: [p.citation] }],
        },
        {
          type: "function_call",
          id: "function",
          call_id: "client",
          name: "memory_lookup",
          arguments: '{"old":1}',
        },
        {
          type: "web_search_call",
          id: "search",
          status: "in_progress",
          action: { type: "search" },
        },
      ];
    }
    if (fault === "frame") events = [...events, "{bad json"];
    if (fault.startsWith("server")) {
      if (fault === "server-invalid-search") {
        acquired = plain(p.items);
        acquired[3].action = {
          type: "find_in_page",
          url: "https://consult.example/read",
          pattern: 42,
        };
      }
      events = [
        ...events,
        {
          type: "response.failed",
          response: {
            status: "failed",
            error: { message: "owned server failure" },
            output: acquired,
          },
        },
      ];
    }
    if (fault === "close") {
      // No search added/done/progress: the completed fact exists only in real final output.
      events = [
        ...events.filter((event) => event.output_index !== 3),
        { type: "response.completed", response: { status: "completed", output: p.items } },
      ];
    }
    const body = sse(h, events, {
      tail: fault === "read" ? "reject" : "eof",
      readFailure: primary,
      ...(fault === "close" ? { cancelFailure: closing } : {}),
    });
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    assert.equal(trace.result, undefined);
    assert.ok(trace.failure);
    if (fault === "read") assert.equal(trace.failure, primary);
    else if (fault === "close") assert.equal(trace.failure, closing);
    else
      assert.equal(
        trace.failure.code,
        fault === "frame" ? "INVALID" : fault.startsWith("server") ? "SERVER" : "TRANSPORT",
      );
    if (fault.startsWith("server")) {
      assert.equal(trace.failure, h.state.classified.at(-1));
      assert.equal(trace.failure.message, "模型服务端错误");
    }
    const saved = trace.history.find((message) => message.role === "assistant");
    assert.ok(saved);
    assert.equal(saved.nativeSearch.replayable, false);
    assert.deepEqual(plain(saved.nativeSearch.blocks), acquired);
    assert.equal(saved.toolCalls, undefined);
    assert.equal(
      trace.neutral.some((event) => event.kind === "tool-call"),
      false,
    );
    assert.equal(
      trace.neutral.some((event) => event.kind === "native-search" && event.payload.replayable),
      false,
    );
    assert.equal(
      saved.searchCalls.filter((call) => call.callId === "search" && call.status === "completed")
        .length,
      1,
    );
    assert.ok(saved.content.includes("[文档](<https://cite.example/a(b)?x=1&y=2>)"));
    assert.ok(publicText(body.beforeCancel.public).includes("引用来源"));
    assert.ok(
      body.beforeCancel.neutral.some(
        (event) => event.kind === "native-search" && !event.payload.replayable,
      ),
    );
    if (fault === "close")
      assert.equal(
        body.beforeCancel.neutral.filter(
          (event) => event.kind === "hosted-search-end" && event.call.status === "completed",
        ).length,
        1,
      );
    assert.ok(trace.history.at(-1).content.startsWith("本轮未完成："));
    assert.equal(JSON.stringify(trace.core).includes("OPAQUE"), false);
    assert.equal(JSON.stringify(trace.failure).includes("nativeSearch"), false);
    clean(h, body);
    const replay = fault === "close" ? await closed() : h;
    const sent = await nextBody(replay, [...trace.history, { role: "user", content: "continue" }]);
    assert.deepEqual(sent.input, [
      { role: "assistant", content: saved.content },
      { role: "user", content: "continue" },
    ]);
    assert.equal(sent.instructions, trace.history.at(-1).content);
    assert.equal(h.state.outside, 0);
    if (fault === "close") h.acknowledgeStreamCloseFailure(closing, trace, body);
  }
});

test("S6b2: owned cancellation and cancel rejection preserve causes, evidence and one release", async () => {
  for (const fault of ["cancel", "read-and-close", "cancel-and-close"]) {
    const h = await closed();
    const p = partial();
    const controller = new AbortController();
    const primary = new h.ModelFailure("TRANSPORT", "Owned primary failure");
    const secondary = new h.ModelFailure("TRANSPORT", "Owned cancel rejection");
    const body = sse(h, p.events, {
      tail: fault === "read-and-close" ? "reject" : "wait",
      readFailure: primary,
      ...(fault !== "cancel" ? { cancelFailure: secondary } : {}),
    });
    const trace = capture(h, h.adapter.stream(bound(), request(undefined, controller.signal)));
    trace.controller = controller;
    if (fault !== "read-and-close") {
      let ready = false;
      for (let count = 0; count < 4096; count++) {
        if (h.state.requests.length === 1 && body.waiting) {
          ready = true;
          break;
        }
        if (trace.done) break;
        await Promise.resolve();
      }
      assert.equal(ready, true, "Cancellation follows actual dispatch and the owned pending read");
      controller.abort(primary);
    }
    await trace.promise;
    if (fault === "cancel") assert.equal(trace.failure, primary);
    else {
      assert.ok(Array.isArray(trace.failure.errors));
      assert.ok(trace.failure.errors.includes(primary));
      assert.ok(trace.failure.errors.includes(secondary));
    }
    const saved = trace.history.find((message) => message.role === "assistant");
    assert.deepEqual(plain(saved.nativeSearch.blocks), p.items);
    assert.equal(saved.nativeSearch.replayable, false);
    assert.equal(saved.toolCalls, undefined);
    assert.ok(publicText(trace.core).includes("引用来源"));
    assert.equal(
      trace.neutral.some((event) => event.kind === "tool-call"),
      false,
    );
    assert.equal(saved.searchCalls.filter((call) => call.callId === "search").length, 1);
    assert.ok(trace.history.at(-1).content.startsWith("本轮未完成："));
    clean(h, body);
    if (fault !== "cancel") h.acknowledgeStreamCloseFailure(secondary, trace, body);
  }
});

test("S6b2: real non-search item ownership and position guards retain prior evidence", async () => {
  for (const invalid of ["identity", "position", "collision", "annotation-gap"]) {
    const h = await closed();
    const p = partial();
    const events = [
      { type: "response.output_item.added", output_index: 0, item: p.items[3] },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: {
          type: "message",
          id: "guard-message",
          role: "assistant",
          content: [{ type: "output_text", text: "", annotations: [p.citation] }],
        },
      },
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: "guard-message",
        content_index: 0,
        delta: "可见事实",
      },
    ];
    if (invalid === "identity")
      events.push({
        type: "response.output_text.delta",
        output_index: 1,
        item_id: "wrong-owner",
        content_index: 0,
        delta: "不得串入",
      });
    if (invalid === "position")
      events.push({ type: "response.output_item.added", output_index: 256, item: p.items[1] });
    if (invalid === "collision")
      events.push({
        type: "response.output_item.done",
        output_index: 1,
        item: { ...p.items[1], id: "different-owner" },
      });
    if (invalid === "annotation-gap")
      events.push({
        type: "response.output_text.annotation.added",
        output_index: 1,
        item_id: "guard-message",
        content_index: 0,
        annotation_index: 3,
        annotation: p.citation,
      });
    const body = sse(h, events);
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    assert.equal(trace.failure.code, "INVALID", invalid);
    const saved = trace.history.find((message) => message.role === "assistant");
    assert.equal(saved.nativeSearch.replayable, false);
    assert.equal(saved.nativeSearch.blocks.length, 2);
    assert.equal(saved.nativeSearch.blocks[1].id, "guard-message");
    assert.equal(saved.nativeSearch.blocks[1].content[0].text, "可见事实");
    assert.equal(saved.content.includes("不得串入"), false);
    assert.equal(saved.toolCalls, undefined);
    assert.ok(publicText(body.beforeCancel.public).includes("引用来源"));
    clean(h, body);
  }
});

test("S6b2 follow-up: final-only body and empty output survive close failure in history and next body", async () => {
  for (const empty of [false, true]) {
    const h = await closed();
    const p = partial();
    const final = empty ? [] : plain(p.items);
    if (!empty) final[1].content[0].text = "最终独有😀正文";
    const before = JSON.stringify(final);
    const closing = new h.ModelFailure("TRANSPORT", "Owned final close failure");
    const body = sse(
      h,
      [
        ...p.events.filter((event) => event.output_index === 1 && !event.type.endsWith(".done")),
        { type: "response.completed", response: { status: "completed", output: final } },
      ],
      { cancelFailure: closing },
    );
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    const expected = empty
      ? ""
      : "最终独有😀正文 [文档](<https://cite.example/a(b)?x=1&y=2>)\n\n检索参考来源：[咨询来源](<https://consult.example/read>)";
    assert.equal(trace.failure, closing);
    assert.equal(trace.result, undefined);
    const saved = trace.history.find((message) => message.role === "assistant");
    assert.equal(saved.content, expected);
    assert.deepEqual(plain(saved.nativeSearch.blocks), final);
    assert.equal(saved.nativeSearch.replayable, false);
    assert.equal(saved.toolCalls, undefined);
    assert.ok(
      body.beforeCancel.neutral.some(
        (event) =>
          event.kind === "native-search" &&
          !event.payload.replayable &&
          event.displayText === expected,
      ),
    );
    assert.equal(
      trace.neutral.some((event) => event.kind === "tool-call"),
      false,
    );
    assert.equal(
      trace.neutral.some((event) => event.kind === "finish" && event.reason !== "error"),
      false,
    );
    assert.equal(
      trace.core.some(
        (event) => event.type === "model/completed" || event.type === "turn/completed",
      ),
      false,
    );
    if (!empty)
      assert.ok(
        publicText(body.beforeCancel.public).includes(
          "[文档](<https://cite.example/a(b)?x=1&y=2>)",
        ),
      );
    clean(h, body);
    const replay = await closed();
    const sent = await nextBody(replay, [...trace.history, { role: "user", content: "continue" }]);
    assert.deepEqual(sent.input, [
      ...(empty ? [] : [{ role: "assistant", content: expected }]),
      { role: "user", content: "continue" },
    ]);
    assert.equal(sent.instructions, trace.history.at(-1).content);
    assert.equal(JSON.stringify(final), before);
    assert.equal(h.state.outside, 0);
    h.acknowledgeStreamCloseFailure(closing, trace, body);
  }
});

test("S6b2 follow-up: invalid annotation values cannot overwrite acquired raw and public citation", async () => {
  for (const value of [undefined, null, "not an annotation", [], {}, { type: "" }]) {
    const h = await closed();
    const p = partial();
    const message = {
      type: "message",
      id: "annotation-message",
      role: "assistant",
      content: [{ type: "output_text", text: "", annotations: [] }],
    };
    const events = [
      { type: "response.output_item.added", output_index: 0, item: p.items[3] },
      { type: "response.output_item.added", output_index: 1, item: message },
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: message.id,
        content_index: 0,
        delta: "已知正文😀",
      },
      {
        type: "response.output_text.annotation.added",
        output_index: 1,
        item_id: message.id,
        content_index: 0,
        annotation_index: 0,
        annotation: p.citation,
      },
      {
        type: "response.output_text.annotation.added",
        output_index: 1,
        item_id: message.id,
        content_index: 0,
        annotation_index: 0,
        ...(value === undefined ? {} : { annotation: value }),
      },
    ];
    const before = JSON.stringify(events);
    const body = sse(h, events);
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    assert.equal(trace.failure.code, "INVALID");
    assert.equal(trace.result, undefined);
    const saved = trace.history.find((record) => record.role === "assistant");
    assert.deepEqual(plain(saved.nativeSearch.blocks), [
      p.items[3],
      {
        ...message,
        content: [{ type: "output_text", text: "已知正文😀", annotations: [p.citation] }],
      },
    ]);
    assert.equal(saved.nativeSearch.replayable, false);
    assert.equal(saved.toolCalls, undefined);
    assert.ok(saved.content.startsWith("已知正文😀"));
    assert.ok(saved.content.includes("[文档](<https://cite.example/a(b)?x=1&y=2>)"));
    assert.ok(
      publicText(body.beforeCancel.public).includes("[文档](<https://cite.example/a(b)?x=1&y=2>)"),
    );
    assert.equal(
      trace.neutral.some((event) => event.kind === "tool-call"),
      false,
    );
    assert.equal(JSON.stringify(events), before);
    clean(h, body);
  }
});

test("S6b2 follow-up: recognized event positions reject before public text and unknown or closed events stay ignored", async () => {
  const forbidden = "不得交付的文字";
  const cases = [
    [
      "unregistered-output",
      {
        type: "response.output_text.delta",
        output_index: 8,
        item_id: "guard-message",
        content_index: 0,
        delta: forbidden,
      },
    ],
    [
      "invalid-output",
      {
        type: "response.output_text.delta",
        output_index: 1.5,
        item_id: "guard-message",
        content_index: 0,
        delta: forbidden,
      },
    ],
    [
      "output-limit",
      {
        type: "response.output_text.delta",
        output_index: 256,
        item_id: "guard-message",
        content_index: 0,
        delta: forbidden,
      },
    ],
    [
      "content-missing",
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: "guard-message",
        delta: forbidden,
      },
    ],
    [
      "content-gap",
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: "guard-message",
        content_index: 2,
        delta: forbidden,
      },
    ],
    [
      "content-limit",
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: "guard-message",
        content_index: 256,
        delta: forbidden,
      },
    ],
    [
      "wrong-args-block",
      {
        type: "response.function_call_arguments.delta",
        output_index: 1,
        item_id: "guard-message",
        delta: forbidden,
      },
    ],
    [
      "missing-args-done",
      { type: "response.function_call_arguments.done", output_index: 3, item_id: "guard-function" },
    ],
    [
      "content-part-hole",
      {
        type: "response.content_part.added",
        output_index: 1,
        item_id: "guard-message",
        content_index: 3,
        part: { type: "output_text", text: forbidden },
      },
    ],
    [
      "content-part-empty-type",
      {
        type: "response.content_part.done",
        output_index: 1,
        item_id: "guard-message",
        content_index: 0,
        part: { type: "", text: forbidden },
      },
    ],
    [
      "summary-part-index",
      {
        type: "response.reasoning_summary_part.added",
        output_index: 2,
        item_id: "guard-reason",
        summary_index: -1,
        part: { type: "summary_text", text: forbidden },
      },
    ],
    [
      "summary-part-hole",
      {
        type: "response.reasoning_summary_part.done",
        output_index: 2,
        item_id: "guard-reason",
        summary_index: 2,
        part: { type: "summary_text", text: forbidden },
      },
    ],
    [
      "wrong-text-part",
      {
        type: "response.output_text.done",
        output_index: 1,
        item_id: "guard-message",
        content_index: 1,
        text: forbidden,
      },
    ],
    [
      "summary-gap",
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 2,
        item_id: "guard-reason",
        summary_index: 1,
        delta: forbidden,
      },
    ],
    [
      "summary-limit",
      {
        type: "response.reasoning_summary_text.done",
        output_index: 2,
        item_id: "guard-reason",
        summary_index: 256,
        text: forbidden,
      },
    ],
    [
      "annotation-hole",
      {
        type: "response.output_text.annotation.added",
        output_index: 1,
        item_id: "guard-message",
        content_index: 0,
        annotation_index: 2,
        annotation: { type: "url_citation", url: "https://unused.example/", title: forbidden },
      },
    ],
    [
      "unknown",
      {
        type: "response.future_notice",
        output_index: -1,
        item_id: "wrong-owner",
        content_index: 256,
        delta: forbidden,
      },
    ],
    [
      "closed-late",
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: "wrong-owner",
        content_index: 256,
        delta: forbidden,
      },
    ],
  ];
  for (const [name, event] of cases) {
    const h = await closed();
    const p = partial();
    const message = {
      type: "message",
      id: "guard-message",
      role: "assistant",
      content: [
        { type: "output_text", text: "", annotations: [p.citation] },
        { type: "refusal", refusal: "已知拒绝" },
      ],
    };
    const reason = {
      type: "reasoning",
      id: "guard-reason",
      summary: [{ type: "summary_text", text: "已知摘要" }],
    };
    const fn = {
      type: "function_call",
      id: "guard-function",
      call_id: "guard-client",
      name: "memory_lookup",
      arguments: '{"before":1}',
    };
    const acquired = [
      p.items[3],
      { ...message, content: [{ ...message.content[0], text: "已有正文" }, message.content[1]] },
      reason,
      fn,
    ];
    const ignored = name === "unknown" || name === "closed-late";
    const events = [
      ...[p.items[3], message, reason, fn].map((item, output_index) => ({
        type: "response.output_item.added",
        output_index,
        item,
      })),
      {
        type: "response.output_text.delta",
        output_index: 1,
        item_id: message.id,
        content_index: 0,
        delta: "已有正文",
      },
      ...(name === "closed-late"
        ? [{ type: "response.output_item.done", output_index: 1, item: acquired[1] }]
        : []),
      event,
      ...(ignored ? [{ type: "response.completed", response: { status: "completed" } }] : []),
    ];
    const before = JSON.stringify(events);
    const body = sse(h, events);
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    if (ignored) {
      assert.equal(trace.failure, undefined, name);
      assert.equal(trace.result.finishReason, "stop", name);
      assert.deepEqual(plain(trace.result.nativeSearch.blocks), acquired, name);
      assert.deepEqual(plain(trace.result.toolCalls), [], name);
      assert.equal(trace.result.nativeSearch.replayable, false, name);
    } else {
      assert.equal(trace.failure.code, "INVALID", name);
      assert.equal(trace.result, undefined, name);
      const saved = trace.history.find((record) => record.role === "assistant");
      assert.deepEqual(plain(saved.nativeSearch.blocks), acquired, name);
      assert.equal(saved.nativeSearch.replayable, false, name);
      assert.equal(saved.toolCalls, undefined, name);
    }
    assert.equal(publicText(trace.core).includes(forbidden), false, name);
    assert.ok(publicText(body.beforeCancel.public).startsWith("已有正文"), name);
    assert.ok(
      publicText(body.beforeCancel.public).includes("[文档](<https://cite.example/a(b)?x=1&y=2>)"),
      name,
    );
    assert.equal(
      trace.neutral.some((item) => item.kind === "tool-call"),
      false,
      name,
    );
    assert.equal(JSON.stringify(events), before, name);
    clean(h, body);
  }
});
