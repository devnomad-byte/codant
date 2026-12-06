// DDD34 S1b: real three-wire sources, fixed read-only source closure, RAM HTTP/SSE.
// No daemon, credentials, model, tools, native network, filesystem writes or cleanup.
// Timers are bounded RAM registrations; attempting a retry is an assertion failure.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const { z } = require("zod");
const { createParser } = require("eventsource-parser");
assert.equal(ts.version, "5.9.3");
const sources = [
  "model/chat",
  "model/types",
  "model/failure",
  "model/image",
  "model/image-validation",
  "model/image-request",
  "model/image-tool-bridge",
  "model/http",
  "model/error-body",
  "model/sse",
  "model/tool-calls",
  "model/request-budget",
  "context/estimate",
  "context/user-file-projection",
  "context/user-file-history",
  "context/file-attachment-schema",
  "model/budget-usage",
  "model/capacity-body",
  "model/json-body",
  "model/anthropic",
  "model/anthropic-search",
  "model/native-search",
  "context/native-search-schema",
  "model/anthropic-native",
  "model/native-citations",
  "model/responses",
  "model/responses-search",
  "model/responses-native",
  "model/capacity-owner",
  "model/capacity-admission",
  "model/capacity-registry",
  "model/capacity-window",
  "model/capacity-adaptive",
  "model/capacity-state",
  "model/capacity-probe",
  "model/capacity-view",
  "model/capacity-config",
  "model/model-endpoint",
  "model/request-log-observer",
  "model/request-log",
  "model/usage-tokens",
  "model/capacity-request-state",
];
const sourceUrl = (name) => new URL(`../src/${name}.ts`, import.meta.url).href;
const allowed = new Set(sources.map(sourceUrl));
const marker = "PRIVATE-provider-body-DO-NOT-ECHO";
const encoder = new TextEncoder();
const flush = async () => {
  for (let step = 0; step < 80; step += 1) await Promise.resolve();
};
function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

async function fixture() {
  let sequence = 0;
  const timers = new Map();
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      AggregateError,
      DOMException,
      AbortController,
      AbortSignal,
      Headers,
      Response,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      URL,
      Buffer,
      performance: Object.freeze({ now: () => 0 }),
      queueMicrotask,
      setTimeout(callback, ms) {
        assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 1_000);
        assert.ok(timers.size < 4, "finite RAM timer bound");
        const id = ++sequence;
        timers.set(id, callback);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
      fetch() {
        assert.fail("Uninjected network dispatch");
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const cache = new Map();
  for (const [name, exports] of [
    ["node:util", { types: require("node:util").types }],
    [
      "node:crypto",
      {
        createHash: require("node:crypto").createHash,
        randomUUID: () => assert.fail("No persistent state in old fixture"),
      },
    ],
    [
      "node:fs/promises",
      {
        open: () => assert.fail("No filesystem state in old fixture"),
        rename: () => assert.fail("No filesystem state in old fixture"),
      },
    ],
    ["zod", { z }],
    ["eventsource-parser", { createParser }],
    [
      "node:timers/promises",
      {
        setTimeout() {
          assert.fail("In-band error was retried");
        },
      },
    ],
  ]) {
    cache.set(
      name,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  }
  const load = (url) => {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unapproved S1b import: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
      {
        context,
        identifier: url,
        importModuleDynamically() {
          assert.fail("Dynamic import is outside the reviewed closure");
        },
      },
    );
    cache.set(url, module);
    return module;
  };
  const entry = new SourceTextModule(
    [
      `export { ChatCompletionsAdapter } from "${sourceUrl("model/chat")}";`,
      `export { AnthropicMessagesAdapter } from "${sourceUrl("model/anthropic")}";`,
      `export { OpenAIResponsesAdapter } from "${sourceUrl("model/responses")}";`,
      `export { ModelCapacityOwner } from "${sourceUrl("model/capacity-owner")}";`,
      `export { resolveCapacityConfig } from "${sourceUrl("model/capacity-config")}";`,
      `export { ModelFailure } from "${sourceUrl("model/types")}";`,
    ].join("\n"),
    { context },
  );
  await entry.link((specifier, parent) =>
    load(
      specifier.startsWith(".")
        ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
        : specifier,
    ),
  );
  await entry.evaluate();
  assert.equal(cache.size, sources.length + 6, "actual fixed source closure");
  return { ...entry.namespace, timers };
}

function capacityReference(f, model, maxWaitMs = 120_000) {
  const owner = new f.ModelCapacityOwner();
  const config = f.resolveCapacityConfig(
    undefined,
    { [model.provider]: { base_url: model.baseUrl } },
    { [model.alias]: { provider: model.provider } },
  );
  owner.apply(1, { ...config, maxWaitMs });
  return Object.freeze({
    owner,
    binding: owner.bind({ kind: "model", name: model.alias }),
    configRevision: 1,
    context: Object.freeze({ purpose: "conversation" }),
  });
}

function bound(wire, provider = "fixture") {
  return {
    alias: "capacity-wire-fixture",
    provider,
    wire,
    baseUrl: "https://fixture.invalid/v1",
    model: "fixture",
    apiKey: "",
    contextWindow: 8_192,
    maxOutputTokens: 16,
    retry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 2 },
    streamIdleTimeoutMs: 1_000,
  };
}
const request = () => ({ messages: [{ role: "user", content: "fixture question" }] });
function checkFailure(failure, Type, code, reason) {
  assert.ok(failure instanceof Type);
  assert.equal(failure.code, code);
  assert.equal(failure.reason, reason);
  assert.ok(!failure.message.includes(marker), "provider text must not enter diagnostics");
}

test("S1b: three real complete adapters classify in-band errors without replay or raw text", async () => {
  const f = await fixture();
  const cases = [
    [
      f.ChatCompletionsAdapter,
      "bigmodel",
      { error: { code: "1309", message: marker } },
      "QUOTA",
      "expired",
    ],
    [
      f.AnthropicMessagesAdapter,
      "fixture",
      {
        type: "error",
        error: {
          type: "rate_limit_error",
          message: marker,
          details: { error_code: "enforced_spend_limit_reached" },
        },
      },
      "QUOTA",
      "quota",
    ],
    [
      f.OpenAIResponsesAdapter,
      "fixture",
      {
        status: "failed",
        error: { code: "insufficient_quota", message: marker },
        output: [],
      },
      "QUOTA",
      "quota",
    ],
    [
      f.ChatCompletionsAdapter,
      "fixture",
      {
        choices: [{ message: { content: "" }, finish_reason: marker }],
      },
      "INVALID",
      undefined,
    ],
    [
      f.AnthropicMessagesAdapter,
      "fixture",
      { stop_reason: marker, content: [] },
      "INVALID",
      undefined,
    ],
    [
      f.OpenAIResponsesAdapter,
      "fixture",
      {
        status: "incomplete",
        incomplete_details: { reason: marker },
        output: [],
      },
      "INVALID",
      undefined,
    ],
  ];
  for (const [Adapter, provider, payload, code, reason] of cases) {
    let calls = 0;
    let reference;
    const adapter = new Adapter(
      async () => {
        assert.equal(++calls, 1, "one physical request, no automatic replay");
        return new Response(JSON.stringify(payload), { status: 200 });
      },
      (model) => (reference ??= capacityReference(f, model)),
    );
    await assert.rejects(adapter.complete(bound(adapter.wire, provider), request()), (failure) => {
      checkFailure(failure, f.ModelFailure, code, reason);
      return true;
    });
    assert.equal(calls, 1);
  }
  assert.equal(f.timers.size, 0);
});

test("S1b: partial three-wire streams retain original close ownership and never replay", async () => {
  const f = await fixture();
  const cases = [
    [
      f.ChatCompletionsAdapter,
      "bigmodel",
      { choices: [{ delta: { content: "partial" } }] },
      { error: { code: "1311", message: marker } },
      "AUTH",
      "authentication",
    ],
    [
      f.AnthropicMessagesAdapter,
      "fixture",
      { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } },
      { type: "error", error: { type: "overloaded_error", message: marker } },
      "SERVER",
      "overloaded",
    ],
    [
      f.OpenAIResponsesAdapter,
      "fixture",
      { type: "response.output_text.delta", delta: "partial" },
      {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "insufficient_quota", message: marker },
          output: [],
        },
      },
      "QUOTA",
      "quota",
    ],
    [
      f.OpenAIResponsesAdapter,
      "fixture",
      { type: "response.output_text.delta", delta: "partial" },
      { type: "error", code: "rate_limit_exceeded", message: marker },
      "RATE_LIMIT",
      "rate-limit",
    ],
  ];
  for (const [Adapter, provider, first, error, code, reason] of cases) {
    const close = deferred();
    let calls = 0,
      cancellations = 0;
    let reference;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [first, error].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
          ),
        );
      },
      cancel() {
        cancellations += 1;
        return close.promise;
      },
    });
    const adapter = new Adapter(
      async () => {
        assert.equal(++calls, 1);
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      (model) => (reference ??= capacityReference(f, model)),
    );
    const iterator = adapter
      .stream(bound(adapter.wire, provider), request())
      [Symbol.asyncIterator]();
    const firstResult = await iterator.next();
    assert.equal(firstResult.value.kind, "text-delta");
    assert.equal(firstResult.value.text, "partial");
    let settled = false;
    const terminal = iterator.next().then((value) => {
      settled = true;
      return value;
    });
    await flush();
    assert.equal(cancellations, 1);
    assert.equal(
      settled,
      false,
      "terminal must wait for the original cancellation acknowledgement",
    );
    assert.equal(body.locked, true);
    close.resolve();
    const result = await terminal;
    assert.equal(result.value.kind, "finish");
    assert.equal(result.value.reason, "error");
    checkFailure(result.value.failure, f.ModelFailure, code, reason);
    assert.equal(body.locked, false);
    assert.equal((await iterator.next()).done, true);
    assert.equal(calls, 1);
    assert.equal(cancellations, 1);
    assert.equal(f.timers.size, 0);
  }
});
