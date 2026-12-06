// DDD18 S5 NEW. Author/root review this exact file before the unique FIRST.
// Actual Anthropic adapter -> HTTP guards -> SseReader/parser -> collectStream/history.
// Fixed readonly source loader; HTTP/raw body/clock are memory-only. No host writes or cleanup.
// Scout is never instantiated; config, credentials, tools, subprocesses and other IO are DENY.
import assert from "node:assert/strict";
import test from "node:test";

import {
  createAnthropicFixture,
  jsonReply,
  memoryBody,
} from "./fixtures/search-anthropic-current.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const bound = () => ({
  alias: "memory-s5",
  provider: "fixture",
  wire: "anthropic-messages",
  baseUrl: "https://api.anthropic.com/v1",
  model: "memory-model",
  apiKey: "memory-only-s5-key",
  contextWindow: 128000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  streamIdleTimeoutMs: 300000,
});
const request = (signal) => ({
  messages: [{ role: "user", content: "memory search" }],
  tools: [{ type: "web_search", vendor: "anthropic", settings: { maxUses: 4 } }],
  ...(signal !== undefined ? { signal } : {}),
});

async function closed() {
  return createAnthropicFixture(bound(), "lifecycle");
}

function reply(h, content, reason = "end_turn") {
  const payload = { type: "message", model: "memory-model", content, stop_reason: reason };
  jsonReply(h, payload);
}
function sse(h, events, tail = "eof", failure) {
  // Full official JSON frames; deliberately small byte chunks use the real UTF8 decoder/parser.
  const bytes = new TextEncoder().encode(
    events
      .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
      .join(""),
  );
  const { body, stream } = memoryBody(h, bytes, { chunkSize: 37, tail, readFailure: failure });
  h.state.reply = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: stream,
    json: async () => {
      throw new Error("SSE must use the actual raw reader");
    },
    text: async () => "",
  };
  return body;
}
function capture(h, stream) {
  const trace = { neutral: [], core: [], history: [], done: false };
  h.state.trace = trace;
  const emitter = new h.TurnEmitter("s5-session", "s5-turn", {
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
const ends = (trace) =>
  trace.neutral.filter((event) => event.kind === "hosted-search-end").map((event) => event.call);
const starts = (trace) => trace.neutral.filter((event) => event.kind === "hosted-search-start");
const byId = (calls) => new Map(calls.map((call) => [call.callId, call]));
const server = (id, input) => ({ type: "server_tool_use", id, name: "web_search", input });
const result = (id, content) => ({ type: "web_search_tool_result", tool_use_id: id, content });
const page = {
  type: "web_search_result",
  url: "https://memory.example/source",
  title: "内存来源",
  page_age: null,
  encrypted_content: "private-encrypted-memory-value",
};
const begin = (index, content_block) => ({ type: "content_block_start", index, content_block });
const stop = (index) => ({ type: "content_block_stop", index });
const delta = (index, partial_json) => ({
  type: "content_block_delta",
  index,
  delta: { type: "input_json_delta", partial_json },
});
const finish = (reason = "end_turn") => [
  { type: "message_delta", delta: { stop_reason: reason } },
  { type: "message_stop" },
];
function frames(content, reason = "end_turn") {
  return content
    .flatMap((block, index) => [
      begin(index, block),
      ...(block.type === "text"
        ? [{ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }]
        : []),
      stop(index),
    ])
    .concat(finish(reason));
}
function idle(h, requests = 1) {
  assert.equal(h.state.outside, 0);
  assert.equal(h.state.http, requests);
  assert.equal(h.state.requests.length, requests);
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
  assert.fail("Owned memory reader did not reach its declared stage");
}
const invalid = (error) => error?.code === "INVALID";

test("S5: actual complete and stream distinguish error objects, successful zero and real results", async () => {
  const errors = [
    ["too_many_requests", "搜索被限流，请稍后重试"],
    ["invalid_tool_input", "搜索参数无效，请检查查询条件"],
    ["max_uses_exceeded", "已达到本次请求的搜索次数上限"],
    ["query_too_long", "搜索查询过长，请缩短查询"],
    ["request_too_large", "搜索请求过大，请缩小查询或域限制"],
    ["unavailable", "搜索服务暂不可用，请稍后重试"],
    ["private-unknown-code", "搜索失败：厂商返回未知错误，请稍后重试"],
  ];
  const content = [
    { type: "text", text: "before" },
    server("empty", { query: "zero" }),
    result("empty", []),
    server("pages", { query: "results" }),
    result("pages", [
      page,
      {
        type: "web_search_result",
        url: "https://memory.example/second",
        title: "第二来源",
        page_age: "2025-01-02",
      },
    ]),
    ...errors.flatMap(([code]) => [
      server("error-" + code, { query: code }),
      result("error-" + code, {
        type: "web_search_tool_result_error",
        error_code: code,
        message: "private-remote-text",
      }),
    ]),
    { type: "text", text: "after" },
  ];
  for (const mode of ["complete", "stream"]) {
    const h = await closed();
    let actual;
    let trace;
    if (mode === "complete") {
      reply(h, content);
      actual = await h.adapter.complete(bound(), request());
    } else {
      // Each text delta adds new bytes; the start does not repeat the completed text.
      sse(
        h,
        content
          .flatMap((block, index) => [
            begin(index, block.type === "text" ? { ...block, text: "" } : block),
            ...(block.type === "text"
              ? [
                  {
                    type: "content_block_delta",
                    index,
                    delta: { type: "text_delta", text: block.text },
                  },
                ]
              : []),
            stop(index),
          ])
          .concat(finish()),
      );
      trace = await capture(h, h.adapter.stream(bound(), request())).promise;
      assert.equal(trace.failure, undefined);
      actual = trace.result;
      assert.equal(ends(trace).length, 9);
      assert.equal(starts(trace).length, 9);
      assert.equal(JSON.stringify(trace.core).includes(page.encrypted_content), false);
      assert.equal(JSON.stringify(trace.core).includes("private-remote-text"), false);
      const completed = trace.core.filter((event) => event.type === "search/completed");
      assert.equal(completed.find((event) => event.query === "zero").resultCount, 0);
      assert.equal(completed.find((event) => event.query === "results").resultCount, 2);
      assert.ok(
        completed
          .filter((event) => event.searchStatus === "failed")
          .every((event) => !Object.hasOwn(event, "resultCount")),
      );
    }
    assert.equal(
      actual.text,
      "beforeafter\n\n检索参考来源：[内存来源](<https://memory.example/source>) [第二来源](<https://memory.example/second>)",
    );
    assert.equal(actual.finishReason, "stop");
    const calls = byId(actual.searchCalls);
    assert.equal(calls.size, 9);
    assert.equal(calls.get("empty").status, "completed");
    assert.deepEqual(plain(calls.get("empty").results), []);
    assert.equal(calls.get("pages").status, "completed");
    const found = calls.get("pages").results;
    assert.equal(found[0].encryptedContent, page.encrypted_content);
    assert.equal(Object.hasOwn(found[0], "pageAge"), false);
    assert.equal(found[1].pageAge, "2025-01-02");
    assert.equal(Object.hasOwn(found[1], "encryptedContent"), false);
    for (const [code, message] of errors) {
      const call = calls.get("error-" + code);
      assert.equal(call.status, "failed");
      assert.equal(Object.hasOwn(call, "results"), false);
      assert.equal(call.error, message);
      assert.equal(call.error.includes("private-remote-text"), false);
      assert.equal(call.error.includes("private-unknown-code"), false);
    }
    idle(h);
  }
});

test("S5: actual pending searches retain start input and deltas beside unexecuted client tool data", async () => {
  const client = {
    type: "tool_use",
    id: "client-data",
    name: "memory_only_display",
    input: { label: "safe data" },
  };
  const foreign = {
    type: "server_tool_use",
    id: "foreign",
    name: "other_server_tool",
    input: { query: 99 },
  };
  for (const mode of ["complete", "stream"]) {
    const h = await closed();
    let actual;
    if (mode === "complete") {
      reply(
        h,
        [
          server("full", { query: "start 输入" }),
          foreign,
          server("delta", { query: "delta 查询" }),
          server("unknown", {}),
          client,
        ],
        "tool_use",
      );
      actual = await h.adapter.complete(bound(), request());
    } else {
      sse(h, [
        begin(0, foreign),
        stop(0),
        begin(1, server("full", { query: "start 输入" })),
        stop(1),
        stop(1),
        begin(2, server("delta", {})),
        delta(2, '{"query":"delta '),
        delta(2, '查询"}'),
        stop(2),
        begin(3, server("unknown", {})),
        stop(3),
        begin(4, client),
        stop(4),
        ...finish("tool_use"),
      ]);
      const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
      assert.equal(trace.failure, undefined);
      assert.equal(starts(trace).length, 3);
      assert.equal(ends(trace).length, 3);
      assert.ok(
        trace.core
          .filter((event) => event.type === "search/completed")
          .every(
            (event) => event.searchStatus === "failed" && !Object.hasOwn(event, "resultCount"),
          ),
      );
      actual = trace.result;
    }
    assert.equal(actual.finishReason, "tool_use");
    const calls = byId(actual.searchCalls);
    assert.deepEqual([...calls.keys()].sort(), ["delta", "full", "unknown"]);
    assert.deepEqual(plain(calls.get("full").action), { type: "search", query: "start 输入" });
    assert.deepEqual(plain(calls.get("delta").action), { type: "search", query: "delta 查询" });
    assert.deepEqual(plain(calls.get("unknown").action), { type: "unknown" });
    for (const call of calls.values()) {
      assert.equal(call.status, "in_progress");
      assert.equal(Object.hasOwn(call, "results"), false);
      assert.equal(call.error, "搜索尚未完成或待执行");
    }
    assert.deepEqual(plain(actual.toolCalls), [
      {
        callId: "client-data",
        name: "memory_only_display",
        arguments: JSON.stringify(client.input),
      },
    ]);
    assert.equal(h.state.requests[0].body.tools[0].type, "web_search_20250305");
    idle(h); // collectStream returns client data; no Scout/Worker or tool executor is called.
  }
});

test("S5: actual index and ID routing deduplicates blocks and preserves facts on conflicts", async () => {
  const good = await closed();
  const use = server("kept", { query: "paired query" });
  const found = result("kept", [page]);
  sse(good, [
    begin(0, { type: "text", text: "" }),
    stop(0),
    begin(1, use),
    begin(1, use),
    stop(1),
    stop(1),
    begin(2, found),
    begin(2, found),
    stop(2),
    stop(2),
    ...finish(),
  ]);
  const valid = await capture(good, good.adapter.stream(bound(), request())).promise;
  assert.equal(valid.failure, undefined);
  assert.equal(starts(valid).length, 1);
  assert.equal(ends(valid).length, 1);
  assert.equal(ends(valid)[0].callId, "kept");
  assert.deepEqual(plain(ends(valid)[0].action), { type: "search", query: "paired query" });
  idle(good);
  const conflicts = [
    { ignored: true, events: [begin(0, server("other", { query: "changed ID" }))] },
    { ignored: true, events: [begin(1, result("kept", []))] },
    { ignored: false, events: [begin(2, server("kept", { query: "second server index" }))] },
    { ignored: false, events: [begin(2, result("kept", [page]))] },
    {
      ignored: false,
      events: [begin(2, { type: "text", text: "" }), begin(2, server("other", {}))],
    },
    {
      ignored: false,
      events: [
        begin(2, server("pending", { query: "original" })),
        delta(2, '{"query":"changed"}'),
        stop(2),
      ],
    },
  ];
  for (const { ignored, events } of conflicts) {
    const h = await closed();
    sse(h, [
      begin(0, use),
      stop(0),
      begin(1, found),
      stop(1),
      ...events,
      ...(ignored ? finish() : []),
    ]);
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    if (ignored) {
      assert.equal(trace.failure, undefined);
      assert.equal(trace.result.finishReason, "stop");
      assert.deepEqual(plain(trace.result.nativeSearch.blocks), [use, found]);
      assert.deepEqual(plain(trace.result.searchCalls), plain(ends(valid)));
      assert.deepEqual(plain(trace.result.searchCalls.map((call) => call.callId)), ["kept"]);
      assert.equal(starts(trace).length, 1);
      assert.equal(ends(trace).length, 1);
      assert.equal(trace.history.length, 0);
    } else {
      assert.equal(trace.failure?.code, "INVALID");
      assert.equal(
        trace.history
          .find((message) => message.role === "assistant")
          .searchCalls.filter((call) => call.callId === "kept").length,
        1,
      );
      assert.match(trace.history.at(-1).content, /本轮未完成/);
    }
    const kept = ends(trace).filter((call) => call.callId === "kept");
    assert.equal(kept.length, 1);
    assert.equal(kept[0].status, "completed");
    assert.equal(kept[0].results[0].url, page.url);
    idle(h);
  }
  const h = await closed();
  reply(h, [use, found, use]);
  await assert.rejects(h.adapter.complete(bound(), request()), invalid);
  idle(h);
});

test("S5: actual malformed inputs and results reject, and capacity failure flushes 256 legal calls", async () => {
  const malformed = [
    server("", {}),
    server("   ", {}),
    server(7, {}),
    server("bad", null),
    server("bad", []),
    server("bad", { query: 9 }),
    result("", []),
    result("bad", {}),
    result("bad", { type: "web_search_tool_result_error", error_code: 9 }),
    result("bad", [{ type: "other", url: page.url, title: page.title }]),
    result("bad", [{ ...page, url: 9 }]),
    result("bad", [{ ...page, title: null }]),
    result("bad", [{ ...page, page_age: 9 }]),
    result("bad", [{ ...page, encrypted_content: null }]),
  ];
  for (const block of malformed) {
    const complete = await closed();
    reply(complete, [block]);
    await assert.rejects(complete.adapter.complete(bound(), request()), invalid);
    idle(complete);
    const h = await closed();
    sse(h, [begin(0, server("retained", { query: "legal" })), stop(0), begin(1, block)]);
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    assert.equal(trace.failure?.code, "INVALID");
    assert.equal(ends(trace).filter((call) => call.callId === "retained").length, 1);
    assert.ok(
      ends(trace).every(
        (call) =>
          typeof call.callId === "string" &&
          call.callId.trim().length > 0 &&
          call.status !== "completed" &&
          !Object.hasOwn(call, "results"),
      ),
    );
    assert.match(trace.history.at(-1).content, /本轮未完成/);
    idle(h);
  }
  for (const extra of [
    [begin(-1, server("bad", {}))],
    [begin(1.5, server("bad", {}))],
    [begin(undefined, server("bad", {}))],
    [begin(1, server("bad", {})), delta(1, '{"query":'), stop(1), ...finish()],
    [begin(1, server("bad", {})), delta(1, 9)],
  ]) {
    const h = await closed();
    sse(h, [begin(0, server("retained", {})), stop(0), ...extra]);
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    assert.equal(trace.failure?.code, "INVALID");
    assert.equal(ends(trace).filter((call) => call.callId === "retained").length, 1);
    idle(h);
  }
  for (const count of [256, 257]) {
    const content = Array.from({ length: count }, (_, index) =>
      server("capacity-" + index, { query: "query " + index }),
    );
    const complete = await closed();
    reply(complete, content);
    if (count === 257) await assert.rejects(complete.adapter.complete(bound(), request()), invalid);
    else
      assert.equal((await complete.adapter.complete(bound(), request())).searchCalls.length, 256);
    idle(complete);
    const h = await closed();
    const events = frames(content);
    events.splice(2, 0, begin(0, content[0])); // Same block adds no record or quota charge.
    sse(h, events);
    const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
    assert.equal(trace.failure?.code, count === 257 ? "INVALID" : undefined);
    assert.equal(ends(trace).length, 256);
    assert.equal(new Set(ends(trace).map((call) => call.callId)).size, 256);
    assert.ok(
      ends(trace).every((call) => call.status === "in_progress" && !Object.hasOwn(call, "results")),
    );
    if (count === 257)
      assert.equal(
        trace.history.find((message) => message.role === "assistant").searchCalls.length,
        256,
      );
    idle(h);
  }
});

test("S5: actual orphan results keep their real IDs and unknown actions without hidden followup", async () => {
  const content = [
    result("orphan-empty", []),
    result("orphan-pages", [page]),
    result("orphan-error", { type: "web_search_tool_result_error", error_code: "unavailable" }),
  ];
  for (const mode of ["complete", "stream"]) {
    const h = await closed();
    let actual;
    if (mode === "complete") {
      reply(h, content);
      actual = await h.adapter.complete(bound(), request());
    } else {
      sse(h, [
        begin(0, content[0]),
        stop(0),
        begin(1, content[1]),
        stop(1),
        begin(2, content[2]),
        stop(2),
        ...finish(),
      ]);
      const trace = await capture(h, h.adapter.stream(bound(), request())).promise;
      assert.equal(trace.failure, undefined);
      assert.equal(starts(trace).length, 3);
      assert.equal(ends(trace).length, 3);
      assert.ok(
        trace.core
          .filter((event) => event.type === "search/started")
          .every((event) => event.query === "未知搜索动作"),
      );
      actual = trace.result;
    }
    const calls = byId(actual.searchCalls);
    assert.deepEqual([...calls.keys()].sort(), ["orphan-empty", "orphan-error", "orphan-pages"]);
    assert.ok([...calls.values()].every((call) => call.action.type === "unknown"));
    assert.equal(calls.get("orphan-empty").status, "completed");
    assert.deepEqual(plain(calls.get("orphan-empty").results), []);
    assert.equal(calls.get("orphan-pages").results[0].encryptedContent, page.encrypted_content);
    assert.equal(calls.get("orphan-error").status, "failed");
    assert.equal(Object.hasOwn(calls.get("orphan-error"), "results"), false);
    idle(h);
  }
});

test("S5: actual EOF, failures and cancellation retain acquired results without parsing unfinished input", async () => {
  for (const ending of ["eof", "read", "json", "error", "pause", "cancel", "timeout"]) {
    const h = await closed();
    const controller = new AbortController();
    const cause = new Error("owned S5 cancellation");
    const readFailure = new h.ModelFailure("RATE_LIMIT", "owned S5 read failure");
    const events = [
      begin(0, server("received", { query: "already obtained" })),
      stop(0),
      begin(1, result("received", [page])), // Full result is already at start; no result stop follows.
      begin(2, server("pending", {})),
      delta(2, '{"query":"unfinished'),
    ];
    if (ending === "json") events.push("{");
    if (ending === "error")
      events.push({ type: "error", error: { message: "original-model-failure" } });
    if (ending === "pause") events.push(...finish("pause_turn"));
    const body = sse(
      h,
      events,
      ending === "read" ? "reject" : ending === "cancel" || ending === "timeout" ? "wait" : "eof",
      readFailure,
    );
    const trace = capture(h, h.adapter.stream(bound(), request(controller.signal)));
    try {
      if (ending === "cancel" || ending === "timeout") {
        await until(
          () =>
            h.state.requests.length === 1 &&
            body.waiting &&
            h.timers.size === 1 &&
            ends(trace).some((call) => call.callId === "received"),
        );
        if (ending === "cancel") controller.abort(cause);
        else [...h.timers.values()][0].callback();
      }
      await trace.promise;
      if (ending === "cancel") assert.equal(trace.failure, cause);
      else if (ending === "read") assert.equal(trace.failure, readFailure);
      else
        assert.equal(
          trace.failure?.code,
          ending === "pause" || ending === "error" || ending === "json"
            ? "INVALID"
            : ending === "timeout"
              ? "TIMEOUT"
              : "TRANSPORT",
        );
      if (ending === "error") {
        assert.equal(trace.failure.message, "模型请求或响应无效");
        assert.doesNotMatch(trace.failure.message, /original-model-failure/);
      }
      if (ending === "eof") assert.match(trace.failure.message, /message_stop/);
      const calls = byId(ends(trace));
      assert.equal(ends(trace).length, 2);
      assert.equal(starts(trace).length, 2);
      assert.equal(calls.get("received").status, "completed");
      assert.equal(calls.get("received").results[0].encryptedContent, page.encrypted_content);
      assert.equal(Object.hasOwn(calls.get("received"), "error"), false);
      assert.equal(calls.get("pending").status, "in_progress");
      assert.deepEqual(plain(calls.get("pending").action), { type: "unknown" });
      assert.equal(Object.hasOwn(calls.get("pending"), "results"), false);
      const kept = trace.history.find((message) => message.role === "assistant");
      assert.equal(kept.searchCalls.length, 2);
      assert.equal(
        byId(kept.searchCalls).get("received").results[0].encryptedContent,
        page.encrypted_content,
      );
      assert.match(trace.history.at(-1).content, /本轮未完成/);
      assert.equal(JSON.stringify(trace.core).includes(page.encrypted_content), false);
      idle(h);
    } finally {
      trace.controller = controller;
      if (trace.done) await trace.promise;
    }
  }
});

test("S5 follow-up: cancel rejection preserves search facts and original failure causes", async () => {
  for (const mode of ["read", "cancel"]) {
    const h = await closed();
    const controller = new AbortController();
    const primary =
      mode === "read"
        ? new h.ModelFailure("RATE_LIMIT", "owned follow-up read failure")
        : new Error("owned follow-up parent cancellation");
    const cancelFailure = new Error("owned follow-up cancel rejection");
    const body = sse(
      h,
      [
        begin(0, server("received", { query: "already obtained" })),
        stop(0),
        begin(1, result("received", [page])),
        begin(2, server("pending", {})),
        delta(2, '{"query":"unfinished'),
      ],
      mode === "read" ? "reject" : "wait",
      primary,
    );
    // Inject into the original reader without acquiring it before the actual SseReader.
    const reader = body.reader;
    const originalCancel = reader.cancel.bind(reader);
    h.expectedCloseFailures.add(cancelFailure);
    reader.cancel = (reason) => {
      const original = originalCancel(reason); // Already observed by memoryBody at creation.
      return h.own(
        original.then(
          () => {
            assert.equal(mode, "cancel");
            throw cancelFailure;
          },
          (error) => {
            assert.equal(mode, "read");
            assert.equal(error, primary);
            throw cancelFailure;
          },
        ),
        "injected reader.cancel",
      );
    };
    const trace = capture(h, h.adapter.stream(bound(), request(controller.signal)));
    try {
      if (mode === "cancel") {
        await until(
          () =>
            h.state.requests.length === 1 &&
            body.waiting &&
            h.timers.size === 1 &&
            ends(trace).some((call) => call.callId === "received"),
        );
        controller.abort(primary);
      }
      await trace.promise;
      assert.equal(trace.result, undefined);
      const errors = trace.failure?.errors;
      assert.ok(Array.isArray(errors)); // AggregateError is created in the actual adapter's VM realm.
      assert.equal(new Set(errors).size, 2);
      assert.ok(errors.includes(primary));
      assert.ok(errors.includes(cancelFailure));
      const calls = byId(ends(trace));
      assert.equal(ends(trace).length, 2);
      assert.equal(starts(trace).length, 2);
      assert.equal(calls.size, 2);
      assert.equal(calls.get("received").status, "completed");
      assert.equal(calls.get("received").results[0].encryptedContent, page.encrypted_content);
      assert.equal(calls.get("pending").status, "in_progress");
      assert.deepEqual(plain(calls.get("pending").action), { type: "unknown" });
      assert.equal(Object.hasOwn(calls.get("pending"), "results"), false);
      const kept = trace.history.find((message) => message.role === "assistant");
      assert.equal(kept.searchCalls.length, 2);
      assert.equal(byId(kept.searchCalls).get("received").status, "completed");
      assert.equal(byId(kept.searchCalls).get("pending").status, "in_progress");
      assert.match(trace.history.at(-1).content, /本轮未完成/);
      assert.equal(body.reason, primary);
      idle(h);
    } finally {
      trace.controller = controller;
      if (trace.done) await trace.promise;
    }
  }
});
