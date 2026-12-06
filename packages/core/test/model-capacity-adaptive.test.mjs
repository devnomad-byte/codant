// DDD34 S3c1: actual client, three wire adapters, HTTP, request budget and capacity owner.
// Configuration reads and one root-reservation callback are finite RAM boundaries. Credentials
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
  "model/capacity-adaptive",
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
    assert.fail("S3c1 attempted unreviewed import, native IO or unconfigured model work");
  const ram = clock(),
    calls = [],
    replies = [];
  let configuration,
    reads = 0;
  const fetchImpl = async (input, init) => {
    assert.ok(calls.length < 32, "finite physical fetch count");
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
          assert.equal(path, "/RAM/capacity-adaptive/config.toml");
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
    assert.ok(allowed.has(url), `Unreviewed S3c1 source: ${url}`);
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
      "Math.random = () => 0.5;",
    ].join("\n"),
    { context, identifier: "ram:///capacity-adaptive-entry.js", importModuleDynamically: deny },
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
      ["other", "openai-chat-completions"],
      ["free", "openai-chat-completions"],
    ].map(([name, type]) => [
      name,
      {
        type,
        base_url: "https://capacity.invalid/v1",
        auth: "none",
        request_max_retries: 0,
        stream_idle_timeout_ms: 1000,
        capacity_groups: name === "other" ? ["h"] : name === "free" ? ["k"] : ["g"],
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
  const baseGroup = {
    scope: "account",
    max_concurrency: 8,
    source_kind: "user",
    source: "Declared capacity",
    observed_at: "2026-10-11",
  };
  let groups = {
    g: { ...baseGroup, ...groupPatch },
    h: { ...baseGroup },
    k: { ...baseGroup },
  };
  const configure = (nextGroups = groups, mappings = {}) => {
    groups = nextGroups;
    for (const [provider, ids] of Object.entries(mappings)) {
      assert.ok(Object.hasOwn(providers, provider));
      providers[provider] = { ...providers[provider], capacity_groups: ids };
    }
    configuration = {
      defaultModel: "chat",
      providers: structuredClone(providers),
      models: structuredClone(models),
      modelCapacity: entry.namespace.resolveCapacityConfig(
        { ...configPatch, groups },
        providers,
        models,
      ),
    };
  };
  configure();
  const client = new entry.namespace.ModelClient({
    configFile: "/RAM/capacity-adaptive/config.toml",
    fetchImpl,
  });
  return {
    ...entry.namespace,
    client,
    ram,
    calls,
    replies,
    fetchImpl,
    baseGroup,
    configure,
    async bind(alias = "chat", scope) {
      const bound = await client.bind(alias, scope);
      return { bound, adapter: client.adapterFor(bound), reference: client.capacityFor(bound) };
    },
  };
}

const request = (extra = {}) => ({ messages: [{ role: "user", content: "Reply OK." }], ...extra });
function payload(wire, withUsage = true) {
  if (wire === "chat")
    return {
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
      ...(withUsage ? { usage: { prompt_tokens: 1, completion_tokens: 1 } } : {}),
    };
  if (wire === "anthropic")
    return {
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      ...(withUsage ? { usage: { input_tokens: 1, output_tokens: 1 } } : {}),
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
    ...(withUsage ? { usage: { input_tokens: 1, output_tokens: 1 } } : {}),
  };
}
const jsonResponse = (wire = "chat", withUsage = true) =>
  new Response(JSON.stringify(payload(wire, withUsage)));
const errorResponse = (status, headers = {}) => new Response("{}", { status, headers });
function gatedJson(value, options = {}) {
  const cancelling = deferred();
  let controller,
    cancellations = 0,
    settled = false;
  const body = new ReadableStream({
    start(next) {
      controller = next;
      controller.enqueue(encoder.encode(JSON.stringify(value)));
    },
    cancel() {
      cancellations += 1;
      return cancelling.promise;
    },
  });
  return {
    response: new Response(body, options),
    body,
    get cancellations() {
      return cancellations;
    },
    settle() {
      assert.equal(settled, false, "RAM body completion is once-only");
      settled = true;
      if (cancellations === 0) controller.close();
      cancelling.resolve();
    },
  };
}
function gatedSse(frames) {
  const close = deferred();
  let cancellations = 0;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")),
      );
    },
    cancel() {
      cancellations += 1;
      return close.promise;
    },
  });
  return {
    close,
    body,
    get cancellations() {
      return cancellations;
    },
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
  };
}
async function collect(stream, events) {
  for await (const event of stream) {
    assert.ok(events.length < 16);
    events.push(event);
  }
}
function gatedRequests(f, selected, count, withUsage = true) {
  assert.ok(count >= 1 && count <= 8);
  return Array.from({ length: count }, () => {
    const gate = gatedJson(payload("chat", withUsage));
    f.replies.push(gate.response);
    return { gate, result: observe(selected.adapter.complete(selected.bound, request())) };
  });
}
async function settleRequests(items) {
  for (const { gate } of items) gate.settle();
  await flush();
  for (const { result } of items) assert.equal(ok(result).text, "OK");
}

test("S3c1 real concurrent overload headers share one decrease, server cooldown and one physically complete recovery probe", async () => {
  const f = await fixture(),
    selected = await f.bind();
  const failures = Array.from({ length: 4 }, (_, index) => {
    const gate = gatedJson(
      {},
      { status: index === 3 ? 503 : 429, headers: { "retry-after": "2" } },
    );
    f.replies.push(gate.response);
    return { gate, result: observe(selected.adapter.complete(selected.bound, request())) };
  });
  await flush();
  assert.equal(f.calls.length, 4);
  const followers = gatedRequests(f, selected, 5, false);
  await flush();
  assert.equal(
    f.calls.length,
    4,
    "headers already share congestion while original error bodies remain open",
  );
  for (const { result } of failures) assert.equal(result.status, "pending");
  for (const { gate } of failures) gate.settle();
  await flush();
  for (let index = 0; index < failures.length; index += 1)
    failed(failures[index].result, f.ModelFailure, index === 3 ? "SERVER" : "RATE_LIMIT");
  await f.ram.advance(1999);
  assert.equal(f.calls.length, 4);
  await f.ram.advance(2000);
  assert.equal(f.calls.length, 5, "only one original request probes after shared cooldown");
  assert.equal(
    followers[0].result.status,
    "pending",
    "complete JSON bytes without EOF are not recovery",
  );
  followers[0].gate.settle();
  await flush();
  assert.equal(ok(followers[0].result).text, "OK");
  assert.equal(
    f.calls.length,
    9,
    "one storm halves eight to four only once; valid success needs no usage",
  );
  const next = gatedRequests(f, selected, 2);
  await flush();
  assert.equal(f.calls.length, 9);
  await f.ram.advance(32000);
  followers[1].gate.settle();
  await flush();
  assert.equal(
    f.calls.length,
    11,
    "one complete success after thirty seconds adds one admission slot",
  );
  const last = gatedRequests(f, selected, 2);
  await flush();
  assert.equal(f.calls.length, 11);
  followers[2].gate.settle();
  await flush();
  assert.equal(f.calls.length, 12, "additional same-time successes cannot repeatedly add capacity");
  assert.equal(last[1].result.status, "pending");
  await settleRequests([...followers.slice(3), ...next, ...last]);
  await f.client.drain();
  assert.equal(f.ram.timers.size, 0);

  // This RAM peer supplies a synchronous, original-owner congestion fact in the real
  // root-reservation callback. The adapter request, revoked hold and requeue are real.
  const revoked = await fixture({ max_concurrency: 2 });
  let reference,
    peer,
    reserves = 0,
    settles = 0,
    unknowns = 0;
  const scoped = await revoked.bind("chat", {
    rootId: "ram-revoked-root",
    taskId: "ram-revoked-task",
    purpose: "task",
    reserve() {
      reserves += 1;
      assert.ok(reserves <= 2);
      if (reserves === 1) {
        reference.owner.failure(
          peer,
          new revoked.ModelFailure("RATE_LIMIT", "RAM peer congestion", {
            status: 429,
            reason: "rate-limit",
            retryAfterMs: 1000,
          }),
          500,
        );
        assert.equal(reference.owner.finish(peer), true);
      }
      return {
        settle() {
          settles += 1;
        },
        unknown() {
          unknowns += 1;
        },
      };
    },
    reserveSearch() {
      assert.fail("not a search request");
    },
  });
  reference = scoped.reference;
  peer = await reference.owner.acquire(
    reference.owner.createRequest(reference.binding, {
      demand: { kind: "token-free" },
      purpose: "conversation",
    }),
  );
  assert.equal(reference.owner.markSent(peer), true);
  revoked.replies.push(jsonResponse());
  const requeued = observe(scoped.adapter.complete(scoped.bound, request()));
  await flush();
  assert.equal(reserves, 1);
  assert.equal(
    unknowns,
    1,
    "revoked unsent root reservation follows its existing unknown-ledger path",
  );
  assert.equal(
    revoked.calls.length,
    0,
    "markSent rechecks an already granted hold after a real host callback",
  );
  assert.equal(requeued.status, "pending");
  await revoked.ram.advance(999);
  assert.equal(revoked.calls.length, 0);
  await revoked.ram.advance(1000);
  assert.equal(ok(requeued).text, "OK");
  assert.equal(reserves, 2);
  assert.equal(settles, 1);
  assert.equal(
    revoked.calls.length,
    1,
    "requeue preserves the request even when HTTP maxRetries is zero",
  );
  await revoked.client.drain();
  assert.equal(revoked.ram.timers.size, 0);

  for (const wire of ["anthropic", "responses"]) {
    const s = await fixture(),
      selection = await s.bind(wire);
    s.replies.push(errorResponse(503, { "retry-after": "1" }));
    const overloaded = observe(selection.adapter.complete(selection.bound, request()));
    await flush();
    failed(overloaded, s.ModelFailure, "SERVER");
    const terminal =
      wire === "anthropic"
        ? [
            { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } },
            { type: "message_delta", delta: { stop_reason: "end_turn" } },
            { type: "message_stop" },
          ]
        : [
            { type: "response.output_text.delta", delta: "OK" },
            { type: "response.completed", response: payload("responses", false) },
          ];
    const stream = gatedSse(terminal),
      events = [];
    s.replies.push(stream.response);
    const probe = observe(collect(selection.adapter.stream(selection.bound, request()), events));
    s.replies.push(jsonResponse(wire));
    const follower = observe(selection.adapter.complete(selection.bound, request()));
    await s.ram.advance(1000);
    assert.equal(s.calls.length, 2);
    assert.equal(stream.cancellations, 1);
    assert.equal(probe.status, "pending");
    assert.equal(
      follower.status,
      "pending",
      `${wire} terminal does not restore before original cancellation`,
    );
    stream.close.resolve();
    await flush();
    ok(probe);
    assert.equal(
      ok(follower).text,
      "OK",
      `${wire} complete protocol success recovers despite missing usage`,
    );
    assert.equal(s.calls.length, 3);
    await s.client.drain();
    assert.equal(s.ram.timers.size, 0);
  }
});

test("S3c1 real failures share a three-error circuit while invalid responses, caller cancellation and configured caps retain their own semantics", async () => {
  const f = await fixture({ max_concurrency: 2 }),
    selected = await f.bind();
  const failures = [
    errorResponse(500),
    () => Promise.reject(new Error("RAM connection failed")),
    errorResponse(502, { "retry-after": "2" }),
  ];
  for (let index = 0; index < failures.length; index += 1) {
    f.replies.push(failures[index]);
    const result = observe(selected.adapter.complete(selected.bound, request()));
    await flush();
    failed(result, f.ModelFailure, index === 1 ? "TRANSPORT" : "SERVER");
    assert.equal(
      f.calls.length,
      index + 1,
      "first two general failures permit the next real request",
    );
  }
  const recovering = gatedRequests(f, selected, 3, false);
  await flush();
  assert.equal(f.calls.length, 3, "the third consecutive general failure shares a cooldown");
  await f.ram.advance(1999);
  assert.equal(f.calls.length, 3);
  await f.ram.advance(2000);
  assert.equal(f.calls.length, 4);
  recovering[0].gate.settle();
  await flush();
  assert.equal(
    f.calls.length,
    6,
    "single probe succeeds without usage and restores configured two slots",
  );
  await f.ram.advance(32000);
  const capped = gatedRequests(f, selected, 2);
  recovering[1].gate.settle();
  await flush();
  assert.equal(
    f.calls.length,
    7,
    "recovery never exceeds configured concurrency even after thirty seconds",
  );
  assert.equal(capped[1].result.status, "pending");
  await settleRequests([...recovering.slice(2), ...capped]);
  await f.client.drain();

  const unbounded = await fixture({}, { max_wait_ms: 1000 }),
    limited = await unbounded.bind();
  for (let index = 0; index < 3; index += 1) {
    unbounded.replies.push(
      errorResponse(500, index === 2 ? { "retry-after": "999999999999999999999" } : {}),
    );
    const rejected = observe(limited.adapter.complete(limited.bound, request()));
    await flush();
    failed(rejected, unbounded.ModelFailure, "SERVER");
  }
  const tooLong = observe(limited.adapter.complete(limited.bound, request()));
  await flush();
  await unbounded.ram.advance(999);
  assert.equal(
    tooLong.status,
    "pending",
    "unrepresentable third-failure advice is never replaced with a short fallback",
  );
  assert.equal(unbounded.calls.length, 3);
  await unbounded.ram.advance(1000);
  failed(tooLong, unbounded.ModelFailure, "TIMEOUT");
  await unbounded.client.drain();
  assert.equal(unbounded.ram.timers.size, 0);

  const noCongestion = await fixture({ max_concurrency: 2 }),
    ordinary = await noCongestion.bind();
  for (let index = 0; index < 3; index += 1) {
    noCongestion.replies.push(new Response("{}"));
    const invalid = observe(ordinary.adapter.complete(ordinary.bound, request()));
    await flush();
    failed(invalid, noCongestion.ModelFailure, "INVALID");
  }
  const caller = new AbortController(),
    cancelledBody = gatedJson(payload("chat"));
  noCongestion.replies.push(cancelledBody.response);
  const cancelled = observe(
    ordinary.adapter.complete(ordinary.bound, request({ signal: caller.signal })),
  );
  await flush();
  caller.abort(new Error("RAM user cancelled"));
  await flush();
  assert.equal(cancelledBody.cancellations, 1);
  cancelledBody.settle();
  await flush();
  failed(cancelled);
  const allowed = gatedRequests(noCongestion, ordinary, 2);
  await flush();
  assert.equal(
    noCongestion.calls.length,
    6,
    "invalid protocol and caller abort neither halve nor cool down the account",
  );
  await settleRequests(allowed);
  await noCongestion.client.drain();
  assert.equal(noCongestion.ram.timers.size, 0);
});

test("S3c1 HTTP and three real wire hard failures block original groups before physical close without replay or stale-success recovery", async () => {
  const f = await fixture({ max_concurrency: 2 });
  f.configure(undefined, { chat: ["g", "h"] });
  const combined = await f.bind(),
    other = await f.bind("other"),
    free = await f.bind("free");
  const stale = gatedJson(payload("chat")),
    arriving = deferred(),
    deniedBody = gatedJson({}, { status: 401 });
  f.replies.push(stale.response, () => arriving.promise);
  const staleResult = observe(other.adapter.complete(other.bound, request()));
  const denied = observe(combined.adapter.complete(combined.bound, request()));
  await flush();
  assert.equal(f.calls.length, 2);
  // The combined group has one slot left; a held real request fills it until the hard header arrives.
  const held = gatedRequests(f, combined, 1);
  await flush();
  assert.equal(f.calls.length, 3);
  const waiting = observe(combined.adapter.complete(combined.bound, request()));
  await flush();
  assert.equal(waiting.status, "pending");
  arriving.resolve(deniedBody.response);
  await flush();
  failed(waiting, f.ModelFailure, "AUTH");
  assert.equal(
    denied.status,
    "pending",
    "401 headers block while the original body remains physically owned",
  );
  assert.equal(
    f.calls[0].signal.aborted,
    false,
    "hard block does not abort previously sent requests",
  );
  const newOther = observe(other.adapter.complete(other.bound, request()));
  await flush();
  failed(newOther, f.ModelFailure, "AUTH");
  f.replies.push(jsonResponse());
  assert.equal((await free.adapter.complete(free.bound, request())).text, "OK");
  stale.settle();
  deniedBody.settle();
  await settleRequests(held);
  assert.equal(ok(staleResult).text, "OK");
  failed(denied, f.ModelFailure, "AUTH");
  const stillBlocked = observe(other.adapter.complete(other.bound, request()));
  await flush();
  failed(stillBlocked, f.ModelFailure, "AUTH");
  assert.equal(f.calls.length, 4, "late ordinary successes cannot clear a newer hard block");
  await f.client.drain();

  for (const status of [401, 429]) {
    const raced = await fixture(),
      chosen = await raced.bind(),
      caller = new AbortController();
    raced.replies.push(() => {
      caller.abort(new Error("RAM cancel simultaneous with received provider failure headers"));
      return errorResponse(status, { "retry-after": "1" });
    });
    const cancelled = observe(
      chosen.adapter.complete(chosen.bound, request({ signal: caller.signal })),
    );
    await flush();
    failed(cancelled);
    const after = observe(chosen.adapter.complete(chosen.bound, request()));
    await flush();
    assert.equal(
      raced.calls.length,
      1,
      "caller cancellation cannot erase a failure already received from HTTP",
    );
    if (status === 401) failed(after, raced.ModelFailure, "AUTH");
    else {
      assert.equal(after.status, "pending");
      raced.replies.push(jsonResponse());
      await raced.ram.advance(999);
      assert.equal(raced.calls.length, 1);
      await raced.ram.advance(1000);
      assert.equal(ok(after).text, "OK");
      assert.equal(raced.calls.length, 2);
    }
    await raced.client.drain();
    assert.equal(raced.ram.timers.size, 0);
  }

  for (const wire of ["chat", "anthropic", "responses"]) {
    const s = await fixture(),
      selected = await s.bind(wire),
      independent = await s.bind("other");
    const partial =
      wire === "chat"
        ? { choices: [{ delta: { content: "partial" } }] }
        : wire === "anthropic"
          ? { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } }
          : { type: "response.output_text.delta", delta: "partial" };
    const failure =
      wire === "chat"
        ? { error: { code: "insufficient_quota" } }
        : wire === "anthropic"
          ? {
              type: "error",
              error: {
                type: "rate_limit_error",
                details: { error_code: "enforced_spend_limit_reached" },
              },
            }
          : {
              type: "response.failed",
              response: { status: "failed", error: { code: "insufficient_quota" } },
            };
    const stream = gatedSse([partial, failure]),
      events = [];
    s.replies.push(stream.response);
    const reading = observe(collect(selected.adapter.stream(selected.bound, request()), events));
    await flush();
    assert.ok(events.some((event) => event.kind === "text-delta"));
    assert.equal(stream.cancellations, 1);
    assert.equal(reading.status, "pending");
    const blocked = observe(selected.adapter.complete(selected.bound, request()));
    await flush();
    failed(blocked, s.ModelFailure, "QUOTA");
    s.replies.push(jsonResponse());
    assert.equal((await independent.adapter.complete(independent.bound, request())).text, "OK");
    assert.equal(
      s.client.hasActiveWork,
      true,
      "hard feedback cannot release an unconfirmed original cancellation",
    );
    stream.close.resolve();
    await flush();
    ok(reading);
    assert.ok(events.some((event) => event.kind === "finish" && event.failure?.code === "QUOTA"));
    assert.equal(s.calls.length, 2, `${wire} partial output is never replayed`);
    assert.equal(stream.body.locked, false);
    await s.client.drain();
    assert.equal(s.ram.timers.size, 0);
  }
});

test("S3c1 original cooldown and hard block survive config remapping and retired-group reuse after ordinary window debt expires", async () => {
  const f = await fixture(),
    original = await f.bind();
  f.replies.push(errorResponse(429, { "retry-after": "90" }));
  const failure = observe(original.adapter.complete(original.bound, request()));
  await flush();
  failed(failure, f.ModelFailure, "RATE_LIMIT");
  const groups = { g: { ...f.baseGroup }, h: { ...f.baseGroup }, k: { ...f.baseGroup } };
  f.configure(groups, { chat: ["h"] });
  const remapped = await f.bind();
  f.replies.push(jsonResponse());
  assert.equal((await remapped.adapter.complete(remapped.bound, request())).text, "OK");
  const abort = new AbortController();
  const oldWaiting = observe(
    original.adapter.complete(original.bound, request({ signal: abort.signal })),
  );
  await flush();
  assert.equal(
    oldWaiting.status,
    "pending",
    "old binding does not escape its original group's cooldown",
  );
  abort.abort(new Error("RAM cancel waiting original binding"));
  await flush();
  failed(oldWaiting);
  await f.ram.advance(61000);
  f.configure({ h: groups.h, k: groups.k }, { chat: ["h"], anthropic: ["h"], responses: ["h"] });
  await f.bind();
  f.configure(groups, { chat: ["g"] });
  const readded = await f.bind();
  const invalidOld = observe(original.adapter.complete(original.bound, request()));
  await flush();
  failed(invalidOld, f.ModelFailure, "INVALID");
  const pending = gatedRequests(f, readded, 1);
  await flush();
  assert.equal(
    f.calls.length,
    2,
    "retired group retains cooldown even after RPM/token windows age out",
  );
  await f.ram.advance(89999);
  assert.equal(f.calls.length, 2);
  await f.ram.advance(90000);
  assert.equal(f.calls.length, 3);
  await settleRequests(pending);
  await f.client.drain();

  const h = await fixture(),
    denied = await h.bind();
  h.replies.push(errorResponse(403));
  const hard = observe(denied.adapter.complete(denied.bound, request()));
  await flush();
  failed(hard, h.ModelFailure, "AUTH");
  await h.ram.advance(61000);
  h.configure(
    { h: { ...h.baseGroup }, k: { ...h.baseGroup } },
    { chat: ["h"], anthropic: ["h"], responses: ["h"] },
  );
  await h.bind();
  h.configure(
    { g: { ...h.baseGroup, scope: "product" }, h: { ...h.baseGroup }, k: { ...h.baseGroup } },
    { chat: ["g"] },
  );
  const returned = await h.bind();
  const blocked = observe(returned.adapter.complete(returned.bound, request()));
  await flush();
  failed(blocked, h.ModelFailure, "AUTH");
  assert.equal(
    h.calls.length,
    1,
    "re-adding an ID or changing scope cannot silently clear its hard block",
  );
  await h.client.drain();
  assert.equal(h.ram.timers.size, 0);
});
