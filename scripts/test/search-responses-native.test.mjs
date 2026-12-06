// Current Responses complete/replay + failed-step source fixture; original eight intent identities.
// Network/read/cancel/clock ports are finite RAM; the shared helper owns physical-close gates.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  createResponsesNativeFixture,
  jsonReply,
  memoryBody,
} from "./fixtures/search-anthropic-current.mjs";

const core = new URL("../../packages/core/src/", import.meta.url);
const workerSource = readFileSync(new URL("ant/worker-task.ts", core), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const bound = () => ({
  alias: "memory-s6b",
  provider: "fixture-openai",
  wire: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  model: "memory-model",
  apiKey: "memory-only-key",
  contextWindow: 128000,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
});
const tools = () => [
  { type: "web_search", vendor: "openai", settings: {} },
  { name: "memory_lookup", parameters: { type: "object", properties: {} } },
];
const request = (messages = [{ role: "user", content: "memory question" }]) => ({
  messages,
  tools: tools(),
});

const closed = createResponsesNativeFixture;

function reply(h, payload, afterRelease) {
  jsonReply(h, payload, afterRelease);
}
const output = () => [
  {
    type: "reasoning",
    id: "reason",
    summary: [{ type: "summary_text", text: "reason" }],
    encrypted_content: "OPAQUE-marker",
    future: { nullable: null, nested: [1, "值"] },
  },
  {
    type: "message",
    id: "message",
    role: "assistant",
    status: "completed",
    content: [
      {
        type: "output_text",
        text: "甲😀e\u0301正文",
        annotations: [
          {
            type: "url_citation",
            start_index: 1,
            end_index: 7,
            url: "https://cite.example/a(b)?x=1&y=2",
            title: "文档",
            future: null,
          },
        ],
        opaque: { keep: true },
      },
      { type: "output_text", text: "；第二段", annotations: [] },
    ],
  },
  {
    type: "function_call",
    id: "function",
    call_id: "client-1",
    name: "memory_lookup",
    arguments: '{"query":"data only"}',
    future: null,
  },
  {
    type: "web_search_call",
    id: "search",
    status: "completed",
    action: {
      type: "search",
      queries: ["first", "second"],
      sources: [
        { url: "https://cite.example/a(b)?x=1&y=2", title: "重复引用" },
        {
          url: "https://consult.example/read",
          title: "咨询来源",
          encrypted_content: "opaque-source",
        },
      ],
      future: null,
    },
    future: { raw: null },
  },
];
function historyOf(result) {
  return [
    {
      role: "assistant",
      content: result.text,
      toolCalls: result.toolCalls,
      searchCalls: result.searchCalls,
      nativeSearch: result.nativeSearch,
    },
    { role: "tool", toolCallId: "client-1", name: "memory_lookup", content: "memory result" },
    { role: "user", content: "continue" },
  ];
}
function fallbackInput(history) {
  return [
    { role: "assistant", content: history[0].content },
    ...history[0].toolCalls.map((call) => ({
      type: "function_call",
      call_id: call.callId,
      name: call.name,
      arguments: call.arguments,
    })),
    { type: "function_call_output", call_id: "client-1", output: "memory result" },
    { role: "user", content: "continue" },
  ];
}

test("S6b1: complete preserves ordered opaque native output in the actual next body", async () => {
  const h = await closed();
  const raw = output();
  const before = JSON.stringify(raw);
  reply(h, { status: "completed", output: raw, usage: { input_tokens: 12, output_tokens: 8 } });
  const result = await h.adapter.complete(bound(), request());
  assert.equal(result.finishReason, "tool_use");
  assert.deepEqual(plain(result.toolCalls), [
    { callId: "client-1", name: "memory_lookup", arguments: raw[2].arguments },
  ]);
  assert.deepEqual(plain(result.nativeSearch.blocks), raw);
  assert.equal(result.nativeSearch.replayable, true);
  assert.deepEqual(plain(result.nativeSearch.source), {
    provider: "fixture-openai",
    endpoint: "https://api.openai.com/v1/responses",
    model: "memory-model",
  });
  assert.equal("apiKey" in result.nativeSearch.source, false);
  assert.equal(result.searchCalls[0].results, undefined);
  assert.deepEqual(plain(result.searchCalls[0].action), {
    type: "search",
    queries: ["first", "second"],
  });
  const history = historyOf(result);
  const oldHistory = JSON.stringify(history);
  reply(h, { status: "completed", output: [] });
  await h.adapter.complete(bound(), {
    ...request(history),
    onNativeSearchFailure() {
      assert.fail("No failure");
    },
  });
  const body = h.state.requests[1].body;
  assert.deepEqual(body.input, [
    ...raw,
    { type: "function_call_output", call_id: "client-1", output: "memory result" },
    { role: "user", content: "continue" },
  ]);
  assert.equal(body.input.filter((item) => item.type === "function_call").length, 1);
  assert.deepEqual(body.include, ["web_search_call.action.sources"]);
  for (const field of ["nativeSearch", "onNativeSearchFailure", "source", "version", "replayable"])
    assert.equal(field in body, false);
  assert.equal(JSON.stringify(raw), before);
  assert.equal(JSON.stringify(history), oldHistory);
  assert.equal(h.state.outside, 0);
});

test("S6b1: source, tool and shape guards fall back to visible text and paired functions", async () => {
  const h = await closed();
  reply(h, { status: "completed", output: output() });
  const first = await h.adapter.complete(bound(), request());
  const seed = historyOf(first);
  const oldSeed = JSON.stringify(seed);
  for (const reason of [
    "provider",
    "endpoint",
    "model",
    "wire",
    "disabled",
    "old",
    "schema",
    "unfinished",
    "function",
  ]) {
    const history = plain(seed);
    const model = bound();
    const req = request(history);
    if (reason === "provider") model.provider = "other-provider";
    if (reason === "endpoint") model.baseUrl = "https://other.example/v1";
    if (reason === "model") model.model = "other-model";
    if (reason === "wire") history[0].nativeSearch.wire = "anthropic-messages";
    if (reason === "disabled") req.tools = req.tools.filter((tool) => tool.type !== "web_search");
    if (reason === "old") delete history[0].nativeSearch;
    if (reason === "schema") history[0].nativeSearch.version = 2;
    if (reason === "unfinished") history[0].nativeSearch.replayable = false;
    if (reason === "function") history[0].nativeSearch.blocks[2].arguments = '{"changed":true}';
    const before = JSON.stringify(history);
    reply(h, { status: "completed", output: [] });
    await h.adapter.complete(model, req);
    const body = h.state.requests.at(-1).body;
    assert.deepEqual(body.input, fallbackInput(history), reason);
    assert.equal(
      body.input.some((item) => item.type === "web_search_call" || item.type === "reasoning"),
      false,
      reason,
    );
    assert.equal(body.input.filter((item) => item.type === "function_call").length, 1, reason);
    assert.equal("include" in body, reason !== "disabled");
    assert.equal(JSON.stringify(history), before, reason);
  }
  assert.equal(JSON.stringify(seed), oldSeed);
  assert.equal(h.state.outside, 0);
});

test("S6b1: real annotations project safe complete links beside their part within 16KiB", async () => {
  const h = await closed();
  const url = "https://cite.example/a(b)?x=1&y=2";
  const citation = {
    type: "url_citation",
    start_index: 1,
    end_index: 7,
    url,
    title: "Doc[*]_`<>\u0001",
  };
  const longTitle = { ...citation, url: "https://cite.example/emoji", title: "😀".repeat(300) };
  const raw = output();
  raw[1].content = [
    {
      type: "output_text",
      text: "甲😀e\u0301第一段",
      annotations: [
        citation,
        citation,
        longTitle,
        { ...citation, url: "https://user:pass@bad.example/", title: "坏凭证" },
        { ...citation, url: "javascript:bad", title: "坏协议" },
        { ...citation, url: "https://bad.example/\n", title: "坏控制" },
      ],
    },
    { type: "output_text", text: "第二段", annotations: [] },
  ];
  reply(h, { status: "completed", output: raw });
  const result = await h.adapter.complete(bound(), request());
  const escaped = `[Doc\\[\\*\\]\\_\\\`\\<\\> ](<${url}>)`;
  const emojiLink = `[${"😀".repeat(256)}](<https://cite.example/emoji>)`;
  assert.equal(
    result.text,
    `甲😀e\u0301第一段 ${escaped} ${emojiLink}第二段\n\n检索参考来源：[咨询来源](<https://consult.example/read>)`,
  );
  assert.equal(result.searchCalls[0].results, undefined, "Consulted URLs are not result counts");
  assert.deepEqual(
    plain(result.nativeSearch.blocks),
    raw,
    "Indices, titles, invalid URLs and nulls stay raw",
  );
  assert.equal(result.nativeSearch.blocks[1].content[0].annotations[0].start_index, 1);
  assert.equal(result.nativeSearch.blocks[1].content[0].annotations[0].end_index, 7);
  const longUrl = "https://budget.example/" + "x".repeat(700);
  const markdown = `[budget](<${longUrl}>)`;
  const size = Buffer.byteLength(` ${markdown}`, "utf8");
  const fit = Math.floor((16 * 1024) / size);
  const parts = Array.from({ length: 45 }, (_, index) => ({
    type: "output_text",
    text: `正文${index};`,
    annotations: [{ ...citation, url: longUrl, title: "budget" }],
  }));
  const budgetRaw = [{ type: "message", id: "budget-message", role: "assistant", content: parts }];
  const before = JSON.stringify(budgetRaw);
  reply(h, { status: "completed", output: budgetRaw });
  const budget = await h.adapter.complete(bound(), request());
  assert.equal(
    budget.text.split(markdown).length - 1,
    fit,
    "Repeated links in different parts each consume bytes",
  );
  assert.ok(fit * size <= 16 * 1024 && (fit + 1) * size > 16 * 1024);
  assert.equal(budget.text.split(longUrl).length - 1, fit, "Every displayed URL is whole");
  assert.ok(budget.text.includes("正文44;"));
  assert.ok(budget.text.endsWith("\n部分来源链接超出展示预算，原记录已保留。"));
  assert.deepEqual(plain(budget.nativeSearch.blocks), budgetRaw);
  assert.equal(JSON.stringify(budgetRaw), before);
  assert.equal(h.state.outside, 0);
});

test("S6b1: complete failures retain local native evidence without replacing the original cause", async () => {
  for (const reason of ["failed", "incomplete", "function", "search", "cancel"]) {
    const h = await closed();
    const raw = output();
    const payload = { status: "completed", output: raw };
    if (reason === "failed") {
      payload.status = "failed";
      payload.error = { message: "owned failure" };
    }
    if (reason === "incomplete") {
      payload.status = "incomplete";
      payload.incomplete_details = { reason: "unknown" };
    }
    if (reason === "function") raw[2].arguments = "{";
    if (reason === "search")
      raw.push({
        type: "web_search_call",
        id: "bad-search",
        status: "completed",
        action: { type: "search", queries: [9] },
      });
    const controller = new AbortController();
    const primary = new Error("Owned caller cancellation");
    reply(h, payload, reason === "cancel" ? () => controller.abort(primary) : undefined);
    const evidence = [];
    const history = [{ role: "user", content: "memory question" }];
    let failure;
    await assert.rejects(
      h.adapter.complete(bound(), {
        ...request(),
        ...(reason === "cancel" ? { signal: controller.signal } : {}),
        onNativeSearchFailure(partial) {
          evidence.push(partial);
          h.recordFailedModelStep(partial, history, "原生搜索响应未成功结束。");
        },
      }),
      (error) => {
        failure = error;
        if (reason === "cancel") assert.equal(error, primary);
        else assert.equal(error.code, reason === "failed" ? "SERVER" : "INVALID");
        return true;
      },
    );
    assert.equal(evidence.length, 1, reason);
    assert.deepEqual(plain(evidence[0].toolCalls), [], reason);
    assert.equal(evidence[0].nativeSearch.replayable, false, reason);
    assert.deepEqual(plain(evidence[0].nativeSearch.blocks), raw, reason);
    assert.equal(
      evidence[0].searchCalls.filter((call) => call.callId === "search").length,
      1,
      reason,
    );
    assert.ok(evidence[0].text.includes("[文档](<https://cite.example/a(b)?x=1&y=2>)"));
    assert.equal(history.length, 3, reason);
    assert.equal(history[1].toolCalls, undefined, "Failed client tools remain unexecuted data");
    assert.ok(history[2].content.startsWith("本轮未完成："));
    assert.equal(JSON.stringify(failure).includes("OPAQUE-marker"), false);
    assert.equal("onNativeSearchFailure" in h.state.requests[0].body, false);
    const before = JSON.stringify(history);
    reply(h, { status: "completed", output: [] });
    await h.adapter.complete(bound(), request(history));
    const next = h.state.requests[1].body;
    assert.equal(
      next.input.filter((item) => item.type === "function_call" || item.type === "web_search_call")
        .length,
      0,
    );
    assert.equal(next.input.find((item) => item.role === "assistant").content, history[1].content);
    assert.ok(next.instructions.includes("本轮未完成："));
    assert.equal(JSON.stringify(history), before);
    assert.equal(h.state.outside, 0);
  }
  const h = await closed();
  let original;
  const receiverError = new Error("Owned receiver failure");
  const history = [];
  let callbacks = 0;
  reply(h, {
    status: "failed",
    output: output(),
    error: { message: "Owned original model error" },
  });
  await assert.rejects(
    h.adapter.complete(bound(), {
      ...request(),
      onNativeSearchFailure(partial) {
        callbacks++;
        h.recordFailedModelStep(partial, history, "原生搜索响应未成功结束。");
        throw receiverError;
      },
    }),
    (error) => {
      original = h.state.classified.at(-1);
      assert.ok(original instanceof h.ModelFailure);
      return error === original;
    },
  );
  assert.equal(h.state.classified.length, 1);
  assert.equal(callbacks, 1);
  assert.equal(history.length, 2);
  assert.equal(history[0].nativeSearch.replayable, false);
  assert.equal(JSON.stringify(original).includes("nativeSearch"), false);
  assert.equal(h.state.outside, 0);
  for (const reason of ["fetch", "json", "empty-output", "pre-cancel"]) {
    const empty = await closed();
    const original = new Error("Owned no-data failure");
    let callbacks = 0;
    reply(empty, { status: "failed", output: [], error: { message: "empty response" } });
    if (reason === "fetch") empty.state.fetchError = original;
    if (reason === "json") {
      const { stream } = memoryBody(empty, new Uint8Array(0), {
        json: true,
        tail: "reject",
        readFailure: original,
      });
      empty.state.reply = { ...empty.state.reply, body: stream };
    }
    const controller = new AbortController();
    if (reason === "pre-cancel") controller.abort(original);
    await assert.rejects(
      empty.adapter.complete(bound(), {
        ...request(),
        ...(reason === "pre-cancel" ? { signal: controller.signal } : {}),
        onNativeSearchFailure() {
          callbacks++;
        },
      }),
      (error) =>
        reason === "json" || reason === "pre-cancel"
          ? error === original
          : error.code === (reason === "fetch" ? "TRANSPORT" : "SERVER"),
    );
    assert.equal(callbacks, 0, reason);
    assert.equal(empty.state.fetches, reason === "pre-cancel" ? 0 : 1);
    assert.equal(empty.state.outside, 0);
  }
});

test("S6b1: native item capacity, unknown shapes and the actual Worker receiver stay explicit", async () => {
  const h = await closed();
  const raw = [
    output()[3],
    ...Array.from({ length: 255 }, (_, index) => ({
      type: "reasoning",
      id: `reason-${index}`,
      summary: [],
      opaque: { index, value: null },
    })),
  ];
  reply(h, { status: "completed", output: raw });
  const full = await h.adapter.complete(bound(), request());
  assert.equal(full.nativeSearch.blocks.length, 256);
  assert.equal(full.nativeSearch.replayable, true);
  assert.deepEqual(plain(full.nativeSearch.blocks), raw);
  reply(h, {
    status: "completed",
    output: [...raw, { type: "reasoning", id: "overflow", summary: [] }],
  });
  await assert.rejects(h.adapter.complete(bound(), request()), (error) => error.code === "INVALID");
  const unknown = output();
  unknown.push({ type: "future-output", id: "future", opaque: { full: "keep", value: null } });
  reply(h, { status: "completed", output: unknown });
  const future = await h.adapter.complete(bound(), request());
  assert.equal(future.nativeSearch.replayable, false);
  assert.deepEqual(plain(future.nativeSearch.blocks), unknown);
  const history = historyOf(future);
  reply(h, { status: "completed", output: [] });
  await h.adapter.complete(bound(), request(history));
  assert.deepEqual(h.state.requests.at(-1).body.input, fallbackInput(history));
  const start = workerSource.indexOf("const result = await adapter.complete(bound, {");
  assert.ok(start >= 0);
  const end = workerSource.indexOf("registerMcpCalls(result.toolCalls, declaration);", start);
  assert.ok(end > start);
  const consumer = workerSource.slice(start, end);
  assert.match(consumer, /onNativeSearchFailure:\s*\(partial\)\s*=>\s*\{/u);
  assert.match(
    consumer,
    /if \(!audited\) recordFailedModelStep\(partial, history, "原生搜索响应未成功结束。"\)/u,
  );
  assert.match(consumer, /appendModelStep\(partial, history\)/u);
  assert.match(consumer, /content: "本轮未完成：原生搜索响应未成功结束。"/u);
  assert.match(
    workerSource,
    /import \{ appendModelStep, assertModelStep, recordFailedModelStep \} from "\.\/model-step\.js"/u,
  );
  assert.equal(h.state.outside, 0);
});

test("S6b1 follow-up: both request entries reject invalid sources before retry and preserve cancellation", async () => {
  for (const entry of ["complete", "stream-next"]) {
    for (const baseUrl of [
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com/v1?query=1",
      "https://api.openai.com/v1?",
      "https://api.openai.com/v1#fragment",
      "https://api.openai.com/v1#",
      "ftp://api.openai.com/v1",
    ]) {
      const h = await closed();
      const model = {
        ...bound(),
        baseUrl,
        retry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 1 },
      };
      const req = request();
      const before = JSON.stringify(req);
      const pending =
        entry === "complete"
          ? h.adapter.complete(model, req)
          : h.adapter.stream(model, req)[Symbol.asyncIterator]().next();
      await assert.rejects(pending, (error) => error.code === "INVALID", `${entry}: ${baseUrl}`);
      assert.equal(h.state.fetches, 0);
      assert.equal(h.state.jsons, 0);
      assert.equal(h.state.requests.length, 0);
      assert.equal(h.state.outside, 0, "No retry delay, SSE, image or other denied path");
      assert.equal(JSON.stringify(req), before);
    }
    const h = await closed();
    const original = new Error("Owned pre-cancel reason wins over the invalid source");
    const controller = new AbortController();
    controller.abort(original);
    const model = {
      ...bound(),
      baseUrl: "https://user:pass@api.openai.com/v1",
      retry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 1 },
    };
    const req = { ...request(), signal: controller.signal };
    const pending =
      entry === "complete"
        ? h.adapter.complete(model, req)
        : h.adapter.stream(model, req)[Symbol.asyncIterator]().next();
    await assert.rejects(pending, (error) => error === original);
    assert.equal(h.state.fetches, 0);
    assert.equal(h.state.jsons, 0);
    assert.equal(h.state.requests.length, 0);
    assert.equal(h.state.outside, 0);
  }
});

test("S6b1 follow-up: duplicate raw or neutral call IDs cannot fake native one-to-one replay", async () => {
  for (const duplicate of ["raw", "neutral", "both"]) {
    const h = await closed();
    const raw = output();
    raw.push({ ...raw[2], id: "function-2", call_id: "client-2", arguments: '{"query":"second"}' });
    const beforeRaw = JSON.stringify(raw);
    reply(h, { status: "completed", output: raw });
    const first = await h.adapter.complete(bound(), request());
    assert.equal(first.nativeSearch.replayable, true);
    assert.equal(first.toolCalls.length, 2);
    const assistant = {
      role: "assistant",
      content: first.text,
      toolCalls: plain(first.toolCalls),
      searchCalls: plain(first.searchCalls),
      nativeSearch: plain(first.nativeSearch),
    };
    if (duplicate === "raw" || duplicate === "both") {
      assistant.nativeSearch.blocks.at(-1).call_id = "client-1";
      assistant.nativeSearch.blocks.at(-1).arguments = assistant.nativeSearch.blocks[2].arguments;
    }
    if (duplicate === "neutral" || duplicate === "both") {
      assistant.toolCalls[1].callId = "client-1";
      assistant.toolCalls[1].arguments = assistant.toolCalls[0].arguments;
    }
    const results = assistant.toolCalls.map((call, index) => ({
      role: "tool",
      toolCallId: call.callId,
      name: call.name,
      content: `memory result ${index}`,
    }));
    const history = [assistant, ...results, { role: "user", content: "continue" }];
    const beforeHistory = JSON.stringify(history);
    reply(h, { status: "completed", output: [] });
    await h.adapter.complete(bound(), request(history));
    const body = h.state.requests[1].body;
    assert.deepEqual(
      body.input,
      [
        { role: "assistant", content: assistant.content },
        ...assistant.toolCalls.map((call) => ({
          type: "function_call",
          call_id: call.callId,
          name: call.name,
          arguments: call.arguments,
        })),
        ...results.map((result) => ({
          type: "function_call_output",
          call_id: result.toolCallId,
          output: result.content,
        })),
        { role: "user", content: "continue" },
      ],
      duplicate,
    );
    assert.equal(body.input.filter((item) => item.type === "function_call").length, 2);
    assert.equal(body.input.filter((item) => item.type === "function_call_output").length, 2);
    assert.equal(
      body.input.some((item) => item.type === "web_search_call" || item.type === "reasoning"),
      false,
    );
    assert.equal(JSON.stringify(history), beforeHistory, "Bad private data is not rewritten");
    assert.equal(JSON.stringify(raw), beforeRaw, "Acquired original output is unchanged");
    assert.equal(h.state.outside, 0);
  }
});

test("S6b1 follow-up: 257 acquired items survive the failure callback and fall back in the next body", async () => {
  const h = await closed();
  const raw = [
    ...output(),
    ...Array.from({ length: 253 }, (_, index) => ({
      type: "reasoning",
      id: `over-cap-${index}`,
      summary: [],
      opaque: { index, nullable: null },
    })),
  ];
  assert.equal(raw.length, 257);
  const beforeRaw = JSON.stringify(raw);
  const evidence = [];
  const history = [{ role: "user", content: "memory question" }];
  reply(h, { status: "completed", output: raw });
  let original;
  await assert.rejects(
    h.adapter.complete(bound(), {
      ...request(),
      onNativeSearchFailure(partial) {
        evidence.push(partial);
        h.recordFailedModelStep(partial, history, "原生搜索响应未成功结束。");
      },
    }),
    (error) => {
      original = error;
      return error.code === "INVALID";
    },
  );
  assert.equal(evidence.length, 1);
  assert.deepEqual(plain(evidence[0].toolCalls), []);
  assert.equal(evidence[0].nativeSearch.replayable, false);
  assert.equal(evidence[0].nativeSearch.blocks.length, 257);
  assert.deepEqual(
    plain(evidence[0].nativeSearch.blocks),
    raw,
    "No cap truncation in failure evidence",
  );
  assert.equal(evidence[0].searchCalls.filter((call) => call.callId === "search").length, 1);
  assert.equal(history.length, 3);
  assert.notEqual(history[1].nativeSearch, evidence[0].nativeSearch);
  assert.deepEqual(plain(history[1].nativeSearch), plain(evidence[0].nativeSearch));
  assert.equal(history[1].toolCalls, undefined);
  assert.ok(history[2].content.startsWith("本轮未完成："));
  assert.ok(history[1].content.includes("[文档](<https://cite.example/a(b)?x=1&y=2>)"));
  assert.equal(JSON.stringify(original).includes("OPAQUE-marker"), false);
  const beforeHistory = JSON.stringify(history);
  reply(h, { status: "completed", output: [] });
  await h.adapter.complete(bound(), request(history));
  const body = h.state.requests[1].body;
  assert.deepEqual(body.input, [
    { role: "user", content: "memory question" },
    { role: "assistant", content: history[1].content },
  ]);
  assert.ok(body.instructions.includes("本轮未完成："));
  assert.equal("nativeSearch" in body, false);
  assert.equal(JSON.stringify(history), beforeHistory);
  assert.equal(JSON.stringify(raw), beforeRaw);
  assert.equal(h.state.outside, 0);
});
