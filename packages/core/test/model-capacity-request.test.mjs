// DDD34 S3b: actual client, three wire adapters, HTTP, request budget and capacity owner.
// Configuration reads and root-accounting callbacks are finite RAM boundaries; credentials
// are anonymous and credential/search IO is denied. Native Response/ReadableStream use
// finite in-memory producers. This does not validate provider endpoints or native sockets.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { types } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod"),
  { createParser } = require("eventsource-parser");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
assert.equal(require("eventsource-parser/package.json").version, "4.1.1");
const sources = [
  "model/client",
  "model/capacity-body",
  "model/capacity-owner",
  "model/capacity-admission",
  "model/capacity-registry",
  "model/capacity-window",
  "model/capacity-config",
  "model/model-endpoint",
  "model/model-budget-context",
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
  "model/json-body",
  "context/estimate",
  "context/user-file-projection",
  "context/user-file-history",
  "context/file-attachment-schema",
  "model/budget-usage",
  "model/anthropic",
  "model/anthropic-search",
  "model/native-search",
  "context/native-search-schema",
  "model/anthropic-native",
  "model/native-citations",
  "model/responses",
  "model/responses-search",
  "model/responses-native",
  "model/capacity-adaptive",
  "model/capacity-state",
  "model/capacity-probe",
  "model/capacity-view",
  "model/request-log-observer",
  "model/request-log",
  "model/usage-tokens",
  "model/capacity-request-state",
];
const sourceUrl = (name) => new URL(`../src/${name}.ts`, import.meta.url).href;
const allowed = new Set(sources.map(sourceUrl));
const encoder = new TextEncoder();
const flush = async () => {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
};
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function observe(promise) {
  const result = { status: "pending" };
  promise.then(
    (value) => {
      result.status = "fulfilled";
      result.value = value;
    },
    (error) => {
      result.status = "rejected";
      result.error = error;
    },
  );
  return result;
}
function ok(result) {
  assert.equal(result.status, "fulfilled");
  return result.value;
}
function failed(result, Type, code) {
  assert.equal(result.status, "rejected");
  if (Type !== undefined) assert.ok(result.error instanceof Type);
  if (code !== undefined) assert.equal(result.error.code, code);
}
function clock() {
  let now = 0,
    next = 0,
    callbacks = 0;
  const timers = new Map();
  const schedule = (callback, ms) => {
    assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 30_000);
    assert.ok(next < 256 && timers.size < 8, "finite owner/reader/delay timers");
    const id = ++next;
    timers.set(id, { callback, at: now + ms });
    return id;
  };
  const clear = (id) => {
    timers.delete(id);
  };
  return {
    now: () => now,
    schedule,
    clear,
    timers,
    delay(ms, value, { signal } = {}) {
      return new Promise((resolve, reject) => {
        let id;
        const abort = () => {
          clear(id);
          signal?.removeEventListener("abort", abort);
          reject(
            Object.assign(new Error("RAM delay aborted"), {
              name: "AbortError",
              cause: signal?.reason,
            }),
          );
        };
        id = schedule(() => {
          signal?.removeEventListener("abort", abort);
          resolve(value);
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    },
    async advance(target) {
      assert.ok(target >= now && target <= 120_000);
      for (;;) {
        const due = [...timers]
          .filter(([, item]) => item.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        assert.ok(++callbacks <= 256);
        const [id, item] = due;
        clear(id);
        now = item.at;
        item.callback();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}
async function fixture(groupPatch = {}, configPatch = {}) {
  const deny = () =>
    assert.fail("S3b attempted unreviewed import, native IO or unconfigured model work");
  const ram = clock(),
    calls = [],
    replies = [];
  let configuration,
    reads = 0;
  const fetchImpl = async (input, init) => {
    assert.ok(calls.length < 16, "finite physical fetch count");
    assert.equal(typeof init?.body, "string");
    assert.ok(Buffer.byteLength(init.body) < 16 * 1024, "bounded wire fixture");
    const response = replies.shift();
    assert.ok(response, "every physical request requires a configured RAM response");
    calls.push({ input, ...init });
    return typeof response === "function" ? response(input, init) : response;
  };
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
      structuredClone,
      performance: Object.freeze({ now: ram.now }),
      setTimeout: ram.schedule,
      clearTimeout: ram.clear,
      setInterval: deny,
      fetch: deny,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const boundaries = [
    ["node:crypto", { createHash, randomUUID: deny }],
    ["node:fs/promises", { open: deny, rename: deny }],
    [
      sourceUrl("model/discover"),
      { discoverIntoConfig: deny, ModelDiscoveryFailure: class extends Error {} },
    ],
    ["zod", { z }],
    ["eventsource-parser", { createParser }],
    ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
    ["node:timers/promises", { setTimeout: ram.delay }],
    [
      sourceUrl("model/config"),
      {
        loadUserConfig: async (path) => {
          assert.equal(path, "/RAM/capacity-request/config.toml");
          assert.ok(++reads <= 12);
          return configuration;
        },
      },
    ],
    [
      sourceUrl("model/credential-manager"),
      {
        CredentialManager: class {
          get hasActiveWork() {
            return false;
          }
          resolve() {
            return deny();
          }
          getMetadata() {
            return deny();
          }
          drain() {
            return Promise.resolve();
          }
        },
      },
    ],
    [sourceUrl("search/plan"), { resolveSearchPlan: deny }],
  ];
  const cache = new Map(
    boundaries.map(([name, values]) => [
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    ]),
  );
  const load = (url) => {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unreviewed S3b source: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
      { context, identifier: url, importModuleDynamically: deny },
    );
    cache.set(url, module);
    return module;
  };
  const entry = new SourceTextModule(
    [
      `export { ModelClient } from "${sourceUrl("model/client")}";`,
      `export { resolveCapacityConfig } from "${sourceUrl("model/capacity-config")}";`,
      `export { ModelFailure } from "${sourceUrl("model/types")}";`,
      `export { ChatCompletionsAdapter } from "${sourceUrl("model/chat")}";`,
    ].join("\n"),
    { context, identifier: "ram:///capacity-request-entry.js", importModuleDynamically: deny },
  );
  await entry.link((specifier, parent) =>
    load(
      specifier.startsWith(".")
        ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
        : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1_000 });
  assert.equal(cache.size, sources.length + boundaries.length);
  assert.equal(context.process, undefined);
  const providers = Object.fromEntries(
    [
      ["chat", "openai-chat-completions"],
      ["anthropic", "anthropic-messages"],
      ["responses", "openai-responses"],
    ].map(([name, type]) => [
      name,
      {
        type,
        base_url: "https://capacity.invalid/v1",
        auth: "none",
        request_max_retries: 2,
        stream_idle_timeout_ms: 1000,
        capacity_groups: ["g"],
      },
    ]),
  );
  const models = Object.fromEntries(
    Object.keys(providers).map((provider) => [
      provider,
      {
        provider,
        model: "fixture-model",
        context_window: 8192,
        max_output_tokens: 16,
      },
    ]),
  );
  configuration = {
    defaultModel: "chat",
    providers,
    models,
    modelCapacity: entry.namespace.resolveCapacityConfig(
      {
        ...configPatch,
        groups: {
          g: {
            scope: "account",
            max_concurrency: 1,
            source_kind: "user",
            source: "Declared capacity",
            observed_at: "2026-10-11",
            ...groupPatch,
          },
        },
      },
      providers,
      models,
    ),
  };
  const client = new entry.namespace.ModelClient({
    configFile: "/RAM/capacity-request/config.toml",
    fetchImpl,
  });
  return {
    ...entry.namespace,
    client,
    ram,
    calls,
    replies,
    fetchImpl,
    async bind(alias = "chat", scope) {
      const bound = await client.bind(alias, scope);
      return { bound, adapter: client.adapterFor(bound), reference: client.capacityFor(bound) };
    },
  };
}
const request = (extra = {}) => ({ messages: [{ role: "user", content: "Reply OK." }], ...extra });
const acquire = (reference, extra = {}) =>
  reference.owner.acquire(
    reference.owner.createRequest(reference.binding, {
      demand: { kind: "token-free" },
      purpose: "conversation",
      ...extra,
    }),
  );
function rootScope(hooks = {}) {
  const records = { reserves: [], settles: [], unknowns: [] };
  return {
    records,
    scope: {
      rootId: "root-request",
      taskId: "task-request",
      purpose: "task",
      reserve(bound, facts) {
        records.reserves.push({ bound, facts });
        hooks.reserve?.();
        return {
          settle(input, output) {
            records.settles.push({ input, output });
            hooks.settle?.();
          },
          unknown(reason) {
            records.unknowns.push(reason);
            hooks.unknown?.();
          },
        };
      },
      reserveSearch() {
        assert.fail("not a search test");
      },
    },
  };
}
function payload(wire, input = 1, output = 1) {
  if (wire === "chat")
    return {
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: input, completion_tokens: output },
    };
  if (wire === "anthropic")
    return {
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      usage: { input_tokens: input, output_tokens: output },
    };
  return {
    id: "ram-response",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "OK", annotations: [] }],
      },
    ],
    usage: { input_tokens: input, output_tokens: output },
  };
}
const jsonResponse = (wire, input, output) =>
  new Response(JSON.stringify(payload(wire, input, output)), { status: 200 });
function gatedJson(value, status = 200) {
  const cancel = deferred();
  let controller,
    cancellations = 0;
  const body = new ReadableStream({
    start(valueController) {
      controller = valueController;
      controller.enqueue(encoder.encode(JSON.stringify(value)));
    },
    cancel() {
      cancellations += 1;
      return cancel.promise;
    },
  });
  return {
    response: new Response(body, { status }),
    body,
    get cancellations() {
      return cancellations;
    },
    settle() {
      if (cancellations === 0) controller.close();
      cancel.resolve();
    },
  };
}
function gatedSse(frames, closeFailure) {
  const close = deferred();
  let cancellations = 0;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          frames
            .map(
              (frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`,
            )
            .join(""),
        ),
      );
    },
    cancel() {
      cancellations += 1;
      return closeFailure === undefined ? close.promise : Promise.reject(closeFailure);
    },
  });
  return {
    body,
    close,
    get cancellations() {
      return cancellations;
    },
    response: new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
  };
}
function frames(wire) {
  if (wire === "chat")
    return [
      {
        choices: [{ delta: { content: "OK" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      "[DONE]",
    ];
  if (wire === "anthropic")
    return [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
  return [
    { type: "response.output_text.delta", delta: "OK" },
    { type: "response.completed", response: payload("responses") },
  ];
}
async function collect(stream, events) {
  for await (const event of stream) {
    assert.ok(events.length < 16);
    events.push(event);
  }
}

test("S3b real requests acquire shared capacity before root reservation and meter complete usage even without a root", async () => {
  const f = await fixture(),
    root = rootScope(),
    selected = await f.bind("chat", root.scope);
  const held = await acquire(selected.reference);
  assert.equal(selected.reference.owner.markSent(held), true);
  const controller = new AbortController();
  const cancelled = observe(
    selected.adapter.complete(selected.bound, request({ signal: controller.signal })),
  );
  await flush();
  assert.equal(cancelled.status, "pending");
  assert.equal(root.records.reserves.length, 0);
  assert.equal(f.calls.length, 0);
  controller.abort(new Error("RAM cancelled before capacity"));
  await flush();
  failed(cancelled);
  assert.equal(root.records.reserves.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(selected.reference.owner.finish(held), true);
  const reserveError = new Error("RAM root reservation rejected");
  const denied = rootScope({
    reserve() {
      throw reserveError;
    },
  });
  const scoped = f.client.scopeBound(selected.bound, denied.scope);
  const reserveFailed = observe(selected.adapter.complete(scoped, request()));
  await flush();
  failed(reserveFailed);
  assert.equal(reserveFailed.error, reserveError);
  assert.equal(f.calls.length, 0);
  assert.equal(
    f.client.hasActiveWork,
    false,
    "failed root reserve refunds unsent capacity and body",
  );
  let ignoredHooks = 0;
  const ignoredIterator = [1, 2];
  Object.defineProperty(ignoredIterator, Symbol.iterator, {
    value() {
      ignoredHooks += 1;
      throw new Error("ignored JSON iterator must not execute");
    },
  });
  const parameters = { description: "ordinary schema", values: ignoredIterator };
  Object.defineProperty(parameters, "type", {
    get() {
      ignoredHooks += 1;
      throw new Error("ignored nonenumerable type must not execute");
    },
  });
  f.replies.push(jsonResponse("chat"));
  assert.equal(
    (
      await selected.adapter.complete(
        selected.bound,
        request({
          tools: [{ name: "fixture_tool", parameters }],
        }),
      )
    ).text,
    "OK",
  );
  assert.equal(ignoredHooks, 0);
  assert.deepEqual(JSON.parse(f.calls[0].body).tools[0].function.parameters, {
    description: "ordinary schema",
    values: [1, 2],
  });
  assert.equal(root.records.reserves.length, 1);
  assert.equal(root.records.settles.length, 1);
  assert.ok(root.records.reserves[0].facts.inputEstimate > 0);
  await f.client.drain();
  assert.equal(f.ram.timers.size, 0);

  const unscoped = await fixture({ tpm: 500 }),
    noRoot = await unscoped.bind();
  const oversized = observe(
    noRoot.adapter.complete(noRoot.bound, request({ maxOutputTokens: 501 })),
  );
  await flush();
  failed(oversized, unscoped.ModelFailure, "INVALID");
  assert.equal(unscoped.calls.length, 0);
  unscoped.replies.push(jsonResponse("chat", 400, 100));
  await noRoot.adapter.complete(noRoot.bound, request());
  const stop = new AbortController();
  const waiting = observe(noRoot.adapter.complete(noRoot.bound, request({ signal: stop.signal })));
  await flush();
  assert.equal(
    waiting.status,
    "pending",
    "no-root real 500-token usage still consumes the shared TPM window",
  );
  assert.equal(unscoped.calls.length, 1);
  stop.abort(new Error("RAM stop queued"));
  await flush();
  failed(waiting);
  assert.equal(unscoped.client.hasActiveWork, false);
  await unscoped.client.drain();
  assert.equal(unscoped.ram.timers.size, 0);
});

test("S3b retries retain one logical body and original deadline while every physical attempt obeys RPM and owner close interrupts backoff", async () => {
  const f = await fixture({ rpm: 2 }),
    root = rootScope(),
    selected = await f.bind("chat", root.scope);
  f.replies.push(
    new Response("{}", { status: 503, headers: { "retry-after": "0" } }),
    jsonResponse("chat"),
  );
  const result = observe(selected.adapter.complete(selected.bound, request()));
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(root.records.reserves.length, 1);
  assert.equal(f.client.hasActiveWork, true, "the body remains owned between physical attempts");
  await f.ram.advance(29_999);
  assert.equal(f.calls.length, 1);
  await f.ram.advance(30_000);
  assert.equal(ok(result).text, "OK");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].body, f.calls[1].body);
  assert.equal(root.records.reserves.length, 2);
  assert.equal(root.records.unknowns.length, 1);
  assert.equal(root.records.settles.length, 1);
  const limited = observe(acquire(selected.reference));
  await f.ram.advance(60_000);
  assert.equal(limited.status, "pending", "the failed first HTTP still consumed RPM");
  await f.ram.advance(61_000);
  assert.equal(selected.reference.owner.refundUnsent(ok(limited)), true);
  await f.client.drain();

  const deadline = await fixture({}, { max_wait_ms: 1000 }),
    short = await deadline.bind();
  deadline.replies.push(new Response("{}", { status: 503, headers: { "retry-after": "2" } }));
  const timed = observe(short.adapter.complete(short.bound, request()));
  await flush();
  await deadline.ram.advance(2000);
  failed(timed, deadline.ModelFailure, "TIMEOUT");
  assert.equal(deadline.calls.length, 1, "retry does not start a fresh admission deadline");
  await deadline.client.drain();

  const closing = await fixture(),
    toClose = await closing.bind();
  closing.replies.push(new Response("{}", { status: 503, headers: { "retry-after": "60" } }));
  const backoff = observe(toClose.adapter.complete(toClose.bound, request()));
  await flush();
  assert.equal(backoff.status, "pending");
  assert.equal(closing.calls.length, 1);
  closing.client.close();
  await flush();
  failed(backoff);
  await closing.client.drain();
  assert.equal(closing.calls.length, 1);
  assert.equal(closing.ram.timers.size, 0);
});

test("S3b all three wire JSON and SSE paths retain capacity until original response completion and reader cancellation", async () => {
  for (const wire of ["chat", "anthropic", "responses"]) {
    const f = await fixture(),
      selected = await f.bind(wire),
      gate = gatedJson(payload(wire));
    f.replies.push(gate.response);
    const result = observe(selected.adapter.complete(selected.bound, request()));
    await flush();
    assert.equal(f.calls.length, 1);
    assert.equal(result.status, "pending", `${wire}: headers and all JSON bytes are not EOF`);
    const waiting = observe(acquire(selected.reference));
    await flush();
    assert.equal(waiting.status, "pending");
    gate.settle();
    await flush();
    assert.equal(ok(result).text, "OK");
    assert.equal(selected.reference.owner.refundUnsent(ok(waiting)), true);
    assert.equal(gate.body.locked, false);
    await f.client.drain();
    assert.equal(f.ram.timers.size, 0);

    const s = await fixture(),
      streamSelection = await s.bind(wire),
      original = gatedSse(frames(wire)),
      events = [];
    s.replies.push(original.response);
    const consuming = observe(
      collect(streamSelection.adapter.stream(streamSelection.bound, request()), events),
    );
    await flush();
    assert.ok(events.some((event) => event.kind === "text-delta"));
    assert.equal(original.cancellations, 1);
    assert.equal(
      consuming.status,
      "pending",
      `${wire}: terminal/usage does not complete original cancellation`,
    );
    const blocked = observe(acquire(streamSelection.reference));
    await flush();
    assert.equal(blocked.status, "pending");
    original.close.resolve();
    await flush();
    ok(consuming);
    assert.ok(events.some((event) => event.kind === "finish" && event.reason === "stop"));
    assert.equal(streamSelection.reference.owner.refundUnsent(ok(blocked)), true);
    assert.equal(original.body.locked, false);
    await s.client.drain();
    assert.equal(s.ram.timers.size, 0);
  }
});

test("S3b cancellation and accounting exceptions preserve the original physical body, and failed close never invents release", async () => {
  const f = await fixture(),
    selected = await f.bind(),
    gate = gatedJson(payload("chat")),
    abort = new AbortController();
  f.replies.push(gate.response);
  const result = observe(
    selected.adapter.complete(selected.bound, request({ signal: abort.signal })),
  );
  await flush();
  abort.abort(new Error("RAM caller cancellation"));
  await flush();
  assert.equal(gate.cancellations, 1);
  assert.equal(f.client.hasActiveWork, true);
  const draining = observe(f.client.drain());
  await flush();
  assert.equal(draining.status, "pending");
  gate.settle();
  await flush();
  failed(result);
  ok(draining);
  assert.equal(f.client.hasActiveWork, false);
  assert.equal(f.ram.timers.size, 0);

  const accountingError = new Error("RAM root unknown callback failed");
  const root = rootScope({
    unknown() {
      throw accountingError;
    },
  });
  const e = await fixture(),
    failing = await e.bind("chat", root.scope),
    errorBody = gatedJson({ error: { type: "server_error" } }, 503);
  e.replies.push(errorBody.response);
  const accounting = observe(failing.adapter.complete(failing.bound, request()));
  await flush();
  assert.equal(
    accounting.status,
    "pending",
    "root callback cannot bypass the original error response owner",
  );
  assert.equal(e.client.hasActiveWork, true);
  errorBody.settle();
  await flush();
  failed(accounting);
  assert.equal(accounting.error, accountingError);
  assert.equal(e.calls.length, 1);
  assert.equal(e.client.hasActiveWork, false);
  await e.client.drain();
  assert.equal(e.ram.timers.size, 0);

  const malformed = await fixture(),
    malformedSelection = await malformed.bind();
  malformed.replies.push(new Response("not JSON", { status: 200 }));
  const parsed = observe(malformedSelection.adapter.complete(malformedSelection.bound, request()));
  await flush();
  failed(parsed);
  assert.equal(
    malformed.client.hasActiveWork,
    false,
    "complete read followed by parse failure releases physical capacity",
  );
  await malformed.client.drain();

  // Explicit finite reader ports isolate two original-read outcomes not reproducible with
  // one native stream: an unrelated rejected read versus the expected abort companion.
  for (const expectedAbort of [false, true]) {
    const r = await fixture(),
      rs = await r.bind(),
      caller = new AbortController();
    const originalError = new Error("RAM unexpected read failure");
    let rejectRead,
      readCalls = 0,
      cancelCalls = 0,
      releases = 0;
    const reader = {
      read() {
        assert.equal(++readCalls, 1);
        return expectedAbort
          ? new Promise((_, reject) => {
              rejectRead = reject;
            })
          : Promise.reject(originalError);
      },
      cancel() {
        assert.equal(++cancelCalls, 1);
        if (expectedAbort)
          rejectRead(new DOMException("RAM expected abort companion", "AbortError"));
        return Promise.resolve();
      },
      releaseLock() {
        releases += 1;
      },
    };
    r.replies.push({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: { getReader: () => reader },
    });
    const outcome = observe(rs.adapter.complete(rs.bound, request({ signal: caller.signal })));
    await flush();
    if (expectedAbort) {
      caller.abort(new Error("RAM caller reason"));
      await flush();
    }
    failed(outcome);
    assert.equal(cancelCalls, 1);
    if (expectedAbort) {
      assert.equal(releases, 1);
      assert.equal(r.client.hasActiveWork, false);
      await r.client.drain();
    } else {
      assert.equal(releases, 0);
      assert.equal(
        r.client.hasActiveWork,
        true,
        "unrelated read rejection remains physically uncertain despite successful cancel",
      );
      const held = observe(r.client.drain());
      await flush();
      assert.equal(held.status, "pending");
    }
    assert.equal(r.ram.timers.size, 0);
  }

  const unknown = await fixture(),
    broken = await unknown.bind(),
    closeFailure = new Error("RAM original cancel failed");
  const stream = gatedSse(
    [{ choices: [{ delta: { content: "partial" } }] }, { error: { code: "invalid_api_key" } }],
    closeFailure,
  );
  unknown.replies.push(stream.response);
  const collecting = observe(collect(broken.adapter.stream(broken.bound, request()), []));
  await flush();
  failed(collecting);
  assert.equal(stream.cancellations, 1);
  assert.equal(unknown.calls.length, 1);
  assert.equal(
    unknown.client.hasActiveWork,
    true,
    "failed original close retains the active capacity and body",
  );
  const stillDraining = observe(unknown.client.drain());
  await flush();
  assert.equal(stillDraining.status, "pending");
  assert.equal(unknown.client.hasActiveWork, true);
  assert.equal(unknown.ram.timers.size, 0);
  // Intentionally unresolved RAM ownership: no real handle, timer or cleanup is involved.
});
