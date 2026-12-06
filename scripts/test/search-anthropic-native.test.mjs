// DDD18 S6c1 NEW: actual complete/body, raw replay guards and failed-step history.
// Author/root FULL review of the final same SHA is required before the unique FIRST.
// Repository-pinned current source/capacity; finite UTF8 response readers.
// No host IO; original JSON EOF/release precedes the late-abort microtask.
import assert from "node:assert/strict";
import test from "node:test";

import { createAnthropicFixture, jsonReply } from "./fixtures/search-anthropic-current.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const bound = () => ({
  alias: "memory-s6c",
  provider: "fixture-anthropic",
  wire: "anthropic-messages",
  baseUrl: "https://api.anthropic.com/v1",
  model: "memory-model",
  apiKey: "memory-only-key",
  contextWindow: 128000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
});
const tools = () => [
  { type: "web_search", vendor: "anthropic", settings: { maxUses: 2 } },
  { name: "memory_lookup", parameters: { type: "object", properties: {} } },
];
const request = (messages = [{ role: "user", content: "memory question" }]) => ({
  messages,
  tools: tools(),
});

async function closed() {
  return createAnthropicFixture(bound());
}

function reply(h, content, stopReason = "end_turn", afterJson) {
  const payload = {
    content,
    stop_reason: stopReason,
    model: "memory-model",
    usage: { input_tokens: 12, output_tokens: 8 },
  };
  jsonReply(h, payload, afterJson);
}
async function rejected(operation) {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail("Expected the actual adapter to reject");
}
const server = (id = "server-1") => ({
  type: "server_tool_use",
  id,
  name: "web_search",
  input: { query: "memory search" },
});
const resultBlock = (content = [], id = "server-1") => ({
  type: "web_search_tool_result",
  tool_use_id: id,
  content,
});
const found = (url = "https://consult.example/read") => ({
  type: "web_search_result",
  url,
  title: "咨询来源",
  page_age: null,
  encrypted_content: "OPAQUE-result",
  future: { nullable: null, nested: [1, "值"] },
});
const client = (id = "client-1") => ({
  type: "tool_use",
  id,
  name: "memory_lookup",
  input: { query: "data only" },
  future: null,
});
const citation = () => ({
  type: "web_search_result_location",
  url: "https://cite.example/a(b)?x=1&y=2",
  title: "文[档]",
  encrypted_index: "OPAQUE-index",
  cited_text: "😀e\u0301",
  future: null,
});
const rawContent = () => [
  { type: "thinking", thinking: "memory thought", signature: "OPAQUE-signature", future: null },
  { type: "text", text: "甲😀e\u0301正文", citations: [citation()], future: { keep: null } },
  server(),
  resultBlock([found(), found(citation().url)]),
  client(),
  { type: "redacted_thinking", data: "OPAQUE-redacted", future: null },
  { type: "text", text: "；尾段", citations: null },
];
function assistantOf(result) {
  return {
    role: "assistant",
    content: result.text,
    ...(result.toolCalls.length ? { toolCalls: plain(result.toolCalls) } : {}),
    ...(result.searchCalls ? { searchCalls: plain(result.searchCalls) } : {}),
    ...(result.nativeSearch ? { nativeSearch: plain(result.nativeSearch) } : {}),
  };
}
const toolResult = (id = "client-1") => ({
  role: "tool",
  toolCallId: id,
  name: "memory_lookup",
  content: "memory result data",
});
const ordinary = (message) => [
  ...(message.content ? [{ type: "text", text: message.content }] : []),
  ...(message.toolCalls ?? []).map((call) => ({
    type: "tool_use",
    id: call.callId,
    name: call.name,
    input: JSON.parse(call.arguments),
  })),
];

test("S6c1: complete preserves ordered opaque blocks and actual next body", async () => {
  const h = await closed();
  const raw = rawContent();
  const original = JSON.stringify(raw);
  reply(h, raw, "tool_use");
  const first = await h.adapter.complete(bound(), request());
  assert.equal(first.finishReason, "tool_use");
  assert.deepEqual(plain(first.toolCalls), [
    { callId: "client-1", name: "memory_lookup", arguments: JSON.stringify(raw[4].input) },
  ]);
  assert.deepEqual(plain(first.nativeSearch.blocks), raw);
  assert.equal(first.nativeSearch.replayable, true);
  assert.equal(first.nativeSearch.tools, undefined);
  assert.equal(h.nativeSearchSchema.safeParse(first.nativeSearch).success, true);
  assert.deepEqual(plain(first.nativeSearch.source), {
    provider: "fixture-anthropic",
    endpoint: "https://api.anthropic.com/v1/messages",
    model: "memory-model",
  });
  assert.equal(first.searchCalls[0].status, "completed");
  assert.equal(first.searchCalls[0].results.length, 2);
  assert.equal(first.searchCalls[0].results[0].pageAge, undefined);
  assert.equal(first.text.includes("OPAQUE-"), false);
  assert.ok(
    first.text.indexOf("(<https://cite.example/a(b)?x=1&y=2>)") < first.text.indexOf("；尾段"),
  );
  assert.ok(first.text.includes("[文\\[档\\]](<https://cite.example/a(b)?x=1&y=2>)"));
  assert.ok(first.text.includes("检索参考来源：[咨询来源](<https://consult.example/read>)"));
  const history = [assistantOf(first), toolResult()];
  const before = JSON.stringify(history);
  reply(h, []);
  await h.adapter.complete(bound(), { ...request(history), onNativeSearchFailure: assert.fail });
  const body = h.state.requests[1].body;
  assert.deepEqual(body.messages, [
    { role: "assistant", content: raw },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "client-1", content: "memory result data" }],
    },
  ]);
  assert.equal(body.messages[0].content.filter((block) => block.type === "tool_use").length, 1);
  for (const field of ["nativeSearch", "onNativeSearchFailure", "source", "version", "replayable"])
    assert.equal(field in body, false);
  assert.equal(JSON.stringify(history), before);
  assert.equal(JSON.stringify(raw), original);
  assert.equal(h.state.fetches, 2);
  assert.equal(h.state.jsons, 2);
  assert.equal(h.state.outside, 0);
});

test("S6c1: result-only replay needs previously retained pending server and unchanged tools", async () => {
  const h = await closed();
  const pendingRaw = [{ type: "text", text: "待执行" }, server(), client()];
  reply(h, pendingRaw, "tool_use");
  const pending = await h.adapter.complete(bound(), request());
  assert.equal(h.state.fetches, 1, "No hidden continuation");
  assert.equal(pending.searchCalls[0].status, "in_progress");
  assert.equal(pending.searchCalls[0].results, undefined);
  assert.equal(pending.nativeSearch.replayable, true);
  assert.deepEqual(plain(pending.nativeSearch.tools), h.state.requests[0].body.tools);
  const prior = [assistantOf(pending), toolResult()];
  for (const content of [
    [],
    { type: "web_search_tool_result_error", error_code: "future_code" },
    [found()],
  ]) {
    const raw = [resultBlock(content), { type: "text", text: "后续正文" }];
    reply(h, raw);
    const next = await h.adapter.complete(bound(), request(prior));
    assert.deepEqual(h.state.requests.at(-1).body.messages[0].content, pendingRaw);
    assert.equal(next.searchCalls[0].action.type, "unknown");
    assert.equal(next.searchCalls[0].status, Array.isArray(content) ? "completed" : "failed");
    if (Array.isArray(content)) assert.equal(next.searchCalls[0].results.length, content.length);
    else {
      assert.equal(next.searchCalls[0].results, undefined);
      assert.ok(next.searchCalls[0].error);
      assert.equal(next.searchCalls[0].error.includes("future_code"), false);
    }
    assert.deepEqual(plain(next.nativeSearch.blocks), raw);
    const history = [
      ...plain(prior),
      assistantOf(next),
      { role: "user", content: "after completed exchange" },
    ];
    const before = JSON.stringify(history);
    reply(h, []);
    await h.adapter.complete(bound(), request(history));
    assert.deepEqual(h.state.requests.at(-1).body.messages[2].content, raw);
    assert.equal(JSON.stringify(history), before);
  }
  reply(h, [resultBlock([]), { type: "text", text: "后续正文" }]);
  const resolved = await h.adapter.complete(bound(), request(prior));
  const seed = [...plain(prior), assistantOf(resolved)];
  for (const reason of [
    "missing-tools",
    "changed-tools",
    "missing-source",
    "orphan",
    "already-resolved",
    "wrong-order",
  ]) {
    const history = plain(seed);
    const req = request(history);
    if (reason === "missing-tools") history[0].nativeSearch.tools = undefined;
    if (reason === "changed-tools") req.tools[0].settings.maxUses = 3;
    if (reason === "missing-source") history[0].nativeSearch.source.provider = "other-provider";
    if (reason === "orphan") history.splice(0, 2);
    if (reason === "already-resolved") history.push(plain(history[2]));
    if (reason === "wrong-order") history.reverse();
    const before = JSON.stringify(history);
    reply(h, []);
    await h.adapter.complete(bound(), req);
    const assistants = h.state.requests
      .at(-1)
      .body.messages.filter((message) => message.role === "assistant");
    const results = assistants
      .flatMap((message) => message.content)
      .filter((block) => block.type === "web_search_tool_result");
    assert.equal(results.length, reason === "already-resolved" ? 1 : 0, reason);
    if (["missing-tools", "changed-tools", "missing-source"].includes(reason))
      assert.deepEqual(assistants[0].content, ordinary(history[0]), reason);
    assert.equal(JSON.stringify(history), before, reason);
  }
  assert.equal(h.state.outside, 0);
});

test("S6c1: source, private shape and client pairing guards keep ordinary history", async () => {
  const h = await closed();
  const raw = [...rawContent(), client("client-2")];
  reply(h, raw, "tool_use");
  const first = await h.adapter.complete(bound(), request());
  const seed = [assistantOf(first), toolResult(), toolResult("client-2")];
  const beforeSeed = JSON.stringify(seed);
  for (const reason of [
    "provider",
    "endpoint",
    "model",
    "wire",
    "disabled",
    "old",
    "schema",
    "unfinished",
    "client-id",
    "client-name",
    "client-input",
    "duplicate-native",
    "duplicate-neutral",
    "cipher",
    "citation",
  ]) {
    const history = plain(seed);
    const model = bound();
    const req = request(history);
    const message = history[0];
    if (reason === "provider") model.provider = "other-provider";
    if (reason === "endpoint") model.baseUrl = "https://other.example/v1";
    if (reason === "model") model.model = "other-model";
    if (reason === "wire") message.nativeSearch.wire = "openai-responses";
    if (reason === "disabled") req.tools = req.tools.filter((tool) => tool.vendor !== "anthropic");
    if (reason === "old") delete message.nativeSearch;
    if (reason === "schema") message.nativeSearch.version = 2;
    if (reason === "unfinished") message.nativeSearch.replayable = false;
    if (reason === "client-id") message.nativeSearch.blocks[4].id = "different-id";
    if (reason === "client-name") message.nativeSearch.blocks[4].name = "different-name";
    if (reason === "client-input") message.nativeSearch.blocks[4].input.query = "changed input";
    if (reason === "duplicate-native") message.nativeSearch.blocks.at(-1).id = "client-1";
    if (reason === "duplicate-neutral") message.toolCalls[1].callId = "client-1";
    if (reason === "cipher") delete message.nativeSearch.blocks[3].content[0].encrypted_content;
    if (reason === "citation") delete message.nativeSearch.blocks[1].citations[0].encrypted_index;
    const before = JSON.stringify(history);
    reply(h, []);
    await h.adapter.complete(model, req);
    assert.deepEqual(
      h.state.requests.at(-1).body.messages,
      [
        { role: "assistant", content: ordinary(message) },
        ...history.slice(1).map((item) => ({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: item.toolCallId, content: item.content }],
        })),
      ],
      reason,
    );
    assert.equal(JSON.stringify(history), before, reason);
  }
  const empty = plain(seed[0]);
  empty.content = "";
  empty.toolCalls = [];
  empty.nativeSearch.blocks = [];
  assert.equal(h.nativeSearchSchema.safeParse(empty.nativeSearch).success, true);
  reply(h, []);
  await h.adapter.complete(bound(), request([empty, { role: "user", content: "keep user" }]));
  assert.deepEqual(h.state.requests.at(-1).body.messages, [{ role: "user", content: "keep user" }]);
  for (const entry of ["complete", "stream-next"]) {
    const model = bound();
    model.baseUrl = "https://user:password@api.anthropic.com/v1";
    model.retry.maxRetries = 3;
    const count = h.state.fetches;
    const invoke = (req) =>
      entry === "complete"
        ? h.adapter.complete(model, req)
        : h.adapter.stream(model, req)[Symbol.asyncIterator]().next();
    const failure = await rejected(() => invoke(request()));
    assert.ok(failure instanceof h.ModelFailure);
    assert.equal(failure.code, "INVALID");
    assert.match(failure.message, /来源/);
    assert.equal(h.state.fetches, count);
    const controller = new AbortController();
    const cause = new Error("owned pre-cancel");
    controller.abort(cause);
    assert.equal(await rejected(() => invoke({ ...request(), signal: controller.signal })), cause);
    assert.equal(h.state.fetches, count);
  }
  assert.equal(JSON.stringify(seed), beforeSeed);
  assert.equal(h.state.outside, 0);
});

test("S6c1: public citations are attached to their text and links have a shared byte budget", async () => {
  const h = await closed();
  const url = `https://long.example/a(b)?x=${"u".repeat(3000)}&y=2`;
  const title = "😀".repeat(270);
  const cite = { ...citation(), url, title };
  const raw = [
    server(),
    resultBlock([found(url)]),
    ...Array.from({ length: 6 }, (_, index) => ({
      type: "text",
      text: `段${index}`,
      citations: [plain(cite), { ...citation(), url: "javascript:memory-only" }],
    })),
  ];
  const before = JSON.stringify(raw);
  reply(h, raw);
  const result = await h.adapter.complete(bound(), request());
  assert.equal(result.nativeSearch.replayable, true);
  assert.deepEqual(plain(result.nativeSearch.blocks), raw);
  const links = result.text.match(/\[[^\n]*?\]\(<[^>\n]+>\)/gu) ?? [];
  const expected = `[${"😀".repeat(256)}](<${url}>)`;
  assert.ok(
    links.length > 1 && links.length < 6,
    "Repeated citations across parts share the limit",
  );
  assert.ok(
    links.every((link) => link === expected),
    "Whole URL and 256 Unicode title code points",
  );
  assert.ok(Buffer.byteLength(links.join(" "), "utf8") <= 16 * 1024);
  assert.equal(result.text.includes("javascript:"), false);
  assert.equal(result.text.includes("OPAQUE-"), false);
  assert.equal(
    result.text.includes("检索参考来源："),
    false,
    "Cited results do not get a second sources footer",
  );
  assert.match(result.text, /部分来源链接超出展示预算，原记录已保留/);
  for (let index = 0; index < 6; index++) assert.ok(result.text.includes(`段${index}`));
  reply(h, []);
  await h.adapter.complete(
    bound(),
    request([assistantOf(result), { role: "user", content: "continue" }]),
  );
  assert.deepEqual(h.state.requests.at(-1).body.messages[0].content, raw);
  assert.equal(JSON.stringify(raw), before);
  assert.equal(h.state.outside, 0);
});

test("S6c1: failures retain acquired raw and honest history without executable calls", async () => {
  const h = await closed();
  for (const reason of ["pause", "client", "search", "cancel", "capacity"]) {
    let raw = rawContent();
    let stop = "tool_use";
    const controller = new AbortController();
    const cause = new Error("owned cancellation after JSON");
    const receiverFailure = new Error("owned receiver failure");
    if (reason === "pause") {
      raw = [{ type: "text", text: "待续接" }, server()];
      stop = "pause_turn";
    }
    if (reason === "client") raw[4].id = "";
    if (reason === "search")
      raw.push(
        server("server-2"),
        resultBlock(
          [
            {
              type: "web_search_result",
              url: 17,
              title: "bad result",
              encrypted_content: "OPAQUE-bad",
            },
          ],
          "server-2",
        ),
      );
    if (reason === "capacity") {
      raw = [
        server(),
        resultBlock([]),
        ...Array.from({ length: 255 }, () => ({ type: "text", text: "容量正文" })),
      ];
      stop = "end_turn";
    }
    const before = JSON.stringify(raw);
    const history = [];
    let received;
    let callbacks = 0;
    reply(h, raw, stop, reason === "cancel" ? () => controller.abort(cause) : undefined);
    const invoke = () =>
      h.adapter.complete(bound(), {
        ...request(),
        signal: controller.signal,
        onNativeSearchFailure(partial) {
          callbacks++;
          received = partial;
          h.recordFailedModelStep(partial, history, "内存夹具未完成");
          if (reason === "cancel") throw receiverFailure;
        },
      });
    const failure = await rejected(async () => {
      if (reason !== "pause") return invoke();
      received = await invoke();
      assert.equal(received.finishReason, "pause");
      assert.equal(received.nativeSearch.replayable, true);
      h.assertModelStep(received, history);
    });
    assert.equal(callbacks, reason === "pause" ? 0 : 1, reason);
    if (reason === "cancel") assert.equal(failure, cause);
    else {
      assert.ok(failure instanceof h.ModelFailure, reason);
      assert.equal(failure.code, "INVALID", reason);
      if (reason === "pause") assert.match(failure.message, /暂停续接/);
      if (reason === "capacity") assert.match(failure.message, /256/);
    }
    assert.deepEqual(plain(received.toolCalls), [], reason);
    assert.deepEqual(plain(received.nativeSearch.blocks), raw, reason);
    assert.equal(received.nativeSearch.replayable, reason === "pause", reason);
    assert.equal(received.nativeSearch.stopReason, stop, reason);
    assert.equal(h.nativeSearchSchema.safeParse(received.nativeSearch).success, true, reason);
    assert.equal(history.length, 2, reason);
    assert.equal(history[0].role, "assistant");
    if (reason === "pause") assert.equal(history[0].nativeSearch.replayable, false);
    assert.equal(history[0].toolCalls, undefined);
    assert.equal(history[1].role, "system");
    assert.match(history[1].content, /本轮未完成/);
    assert.equal(
      history.some((message) => message.role === "tool"),
      false,
    );
    assert.equal(
      new Set(received.searchCalls.map((call) => call.callId)).size,
      received.searchCalls.length,
    );
    assert.equal(received.searchCalls[0].status, reason === "pause" ? "in_progress" : "completed");
    if (reason === "pause")
      assert.deepEqual(plain(received.nativeSearch.tools), h.state.requests.at(-1).body.tools);
    if (reason === "search")
      assert.deepEqual(
        plain(received.searchCalls).map((call) => call.callId),
        ["server-1", "server-2"],
      );
    const oldHistory = JSON.stringify(history);
    reply(h, []);
    await h.adapter.complete(bound(), request(history));
    const next = h.state.requests.at(-1).body;
    assert.deepEqual(next.messages, [
      { role: "assistant", content: [{ type: "text", text: received.text }] },
    ]);
    assert.equal(next.system, history[1].content);
    assert.equal(JSON.stringify(history), oldHistory);
    assert.equal(JSON.stringify(raw), before);
    assert.equal(JSON.stringify(failure).includes("OPAQUE-"), false);
  }
  const full = [
    server(),
    resultBlock([]),
    ...Array.from({ length: 254 }, () => ({ type: "text", text: "容量正文" })),
  ];
  reply(h, full);
  const atLimit = await h.adapter.complete(bound(), request());
  assert.equal(atLimit.nativeSearch.blocks.length, 256);
  assert.equal(atLimit.nativeSearch.replayable, true);
  assert.deepEqual(plain(atLimit.searchCalls[0].results), []);
  const unknown = [...rawContent(), { type: "future_block", opaque: null }];
  reply(h, unknown, "tool_use");
  const unavailable = await h.adapter.complete(bound(), request());
  assert.equal(unavailable.nativeSearch.replayable, false);
  assert.deepEqual(plain(unavailable.nativeSearch.blocks), unknown);
  reply(h, []);
  await h.adapter.complete(bound(), request([assistantOf(unavailable), toolResult()]));
  assert.deepEqual(
    h.state.requests.at(-1).body.messages[0].content,
    ordinary(assistantOf(unavailable)),
  );
  let callbacks = 0;
  let emptyPartial;
  reply(h, [], "pause_turn");
  const noData = await rejected(() =>
    h.adapter.complete(bound(), {
      ...request(),
      onNativeSearchFailure(partial) {
        callbacks++;
        emptyPartial = partial;
      },
    }),
  );
  assert.equal(noData.code, "INVALID");
  assert.equal(callbacks, 1, "The obtained reply has actual stop/source/usage metadata");
  assert.deepEqual(plain(emptyPartial.nativeSearch.blocks), []);
  assert.equal(emptyPartial.nativeSearch.stopReason, "pause_turn");
  assert.equal(emptyPartial.nativeSearch.replayable, false);
  assert.deepEqual(plain(emptyPartial.nativeSearch.usage), { inputTokens: 12, outputTokens: 8 });
  assert.deepEqual(plain(emptyPartial.nativeSearch.source), {
    provider: "fixture-anthropic",
    endpoint: "https://api.anthropic.com/v1/messages",
    model: "memory-model",
  });
  assert.deepEqual(plain(emptyPartial.toolCalls), []);
  assert.deepEqual(plain(emptyPartial.searchCalls ?? []), []);
  assert.equal(h.state.outside, 0);
});

test("S6c1 follow-up: pending tools snapshot uses the dispatched JSON before caller mutation", async () => {
  const h = await closed();
  const req = request();
  req.tools[1].parameters.properties.query = {
    type: "string",
    enum: ["data only", "original option"],
  };
  const raw = [{ type: "text", text: "本轮等待搜索" }, server(), client()];
  const rawBefore = JSON.stringify(raw);
  let mutations = 0;
  reply(h, raw, "tool_use", () => {
    mutations++;
    req.tools[1].parameters.properties.query.enum[1] = "caller changed option";
  });
  const first = await h.adapter.complete(bound(), req);
  const sent = h.state.requests[0].body;
  assert.equal(mutations, 1);
  assert.equal(h.state.fetches, 1, "No hidden continuation");
  assert.equal(first.nativeSearch.replayable, true);
  assert.equal(first.searchCalls[0].status, "in_progress");
  assert.equal(first.searchCalls[0].results, undefined);
  assert.equal(sent.tools[1].input_schema.properties.query.enum[1], "original option");
  assert.equal(req.tools[1].parameters.properties.query.enum[1], "caller changed option");
  assert.deepEqual(plain(first.nativeSearch.tools), sent.tools);
  assert.deepEqual(plain(first.nativeSearch.blocks), raw);
  assert.deepEqual(plain(first.nativeSearch.source), {
    provider: "fixture-anthropic",
    endpoint: "https://api.anthropic.com/v1/messages",
    model: "memory-model",
  });
  const history = [assistantOf(first), toolResult()];
  const historyBefore = JSON.stringify(history);
  const callerAfter = JSON.stringify(req);
  reply(h, []);
  await h.adapter.complete(bound(), { ...req, messages: history });
  const next = h.state.requests[1].body;
  assert.notDeepEqual(next.tools, sent.tools);
  assert.equal(next.tools[1].input_schema.properties.query.enum[1], "caller changed option");
  assert.deepEqual(next.messages, [
    { role: "assistant", content: ordinary(history[0]) },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "client-1", content: "memory result data" }],
    },
  ]);
  assert.equal(
    next.messages[0].content.some((block) => block.type === "server_tool_use"),
    false,
  );
  assert.deepEqual(plain(first.nativeSearch.tools), sent.tools);
  assert.equal(JSON.stringify(history), historyBefore);
  assert.equal(JSON.stringify(req), callerAfter);
  assert.equal(JSON.stringify(raw), rawBefore);
  assert.equal(mutations, 1);
  assert.equal(h.state.fetches, 2);
  assert.equal(h.state.jsons, 2);
  assert.equal(h.state.outside, 0);
});
