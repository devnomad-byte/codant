// DDD34 S5b independent explicit recovery probe through the actual client and three wires.
// Actual three wire adapters use bounded RAM responses; configuration reads only RAM TOML. No native IO/cleanup.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import * as path from "node:path";
import test from "node:test";
import { domainToASCII } from "node:url";
import { TextDecoder, types } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod"),
  { parse, stringify } = require("smol-toml"),
  { createParser } = require("eventsource-parser");
assert.equal(require("eventsource-parser/package.json").version, "4.1.1");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
assert.equal(
  JSON.parse(
    readFileSync(
      path.resolve(path.dirname(require.resolve("smol-toml")), "../package.json"),
      "utf8",
    ),
  ).version,
  "1.8.0",
);
const sources = [
  "model/client",
  "model/config",
  "model/model-endpoint",
  "model/model-budget-context",
  "search/plan",
  "model/anthropic",
  "model/chat",
  "model/responses",
  "model/types",
  "model/capacity-config",
  "model/capacity-owner",
  "model/capacity-admission",
  "model/token-budget",
  "mcp/user-config",
  "model/hunt-check-config",
  "search/kimi-input",
  "sandbox/network-policy",
  "context/project-doc-config",
  "model/failure",
  "model/image-request",
  "model/image-tool-bridge",
  "model/http",
  "model/sse",
  "model/tool-calls",
  "model/request-budget",
  "model/anthropic-search",
  "model/native-search",
  "model/anthropic-native",
  "model/image",
  "model/budget-usage",
  "model/responses-search",
  "model/responses-native",
  "model/capacity-registry",
  "model/capacity-body",
  "model/capacity-state",
  "model/capacity-view",
  "model/budget-projection",
  "model/budget-facts",
  "mcp/protocol",
  "mcp/http-headers",
  "model/image-validation",
  "model/error-body",
  "context/estimate",
  "model/json-body",
  "context/native-search-schema",
  "model/native-citations",
  "model/capacity-window",
  "model/capacity-adaptive",
  "model/capacity-probe",
  "mcp/request-error",
  "context/user-file-projection",
  "context/user-file-history",
  "context/file-attachment-schema",
  "sandbox/git-metadata-policy",
  "platform",
  "model/request-log-observer",
  "model/request-log",
  "model/usage-tokens",
  "model/capacity-request-state",
];
const sourceUrl = (name) => new URL(`../src/${name}.ts`, import.meta.url).href,
  allowed = new Set(sources.map(sourceUrl));
const plain = (value) => JSON.parse(JSON.stringify(value));
async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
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
async function until(check) {
  for (let i = 0; i < 24 && !check(); i++) await flush();
  assert.ok(check(), "finite RAM stage must be reached");
}
const settled = (...results) => until(() => results.every((r) => r.status !== "pending"));
function ok(result) {
  assert.equal(result.status, "fulfilled");
  return result.value;
}
function failed(result, pattern) {
  assert.equal(result.status, "rejected");
  if (pattern) assert.match(String(result.error.message), pattern);
}
function clock() {
  let now = 0,
    next = 0,
    calls = 0;
  const timers = new Map();
  return {
    now: () => now,
    timers,
    schedule(callback, ms) {
      assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 120000);
      assert.ok(++next <= 256 && timers.size < 20);
      timers.set(next, { callback, at: now + ms });
      return next;
    },
    clear(id) {
      timers.delete(id);
    },
    async advance(target) {
      assert.ok(target >= now && target <= 120000);
      for (;;) {
        const due = [...timers]
          .filter(([, v]) => v.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        assert.ok(++calls <= 256);
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

async function fixture() {
  const deny = () =>
    assert.fail("S5b unreviewed source, native IO, network, process or credential");
  const ram = clock(),
    calls = [],
    replies = [],
    state = { reads: 0, configFailure: false, microtasks: 0 };
  const configPath = path.resolve("/RAM/capacity-probe/config.toml");
  let raw = {
    providers: {
      peer: {
        type: "openai-chat-completions",
        base_url: "https://peer.example.test/v1",
        auth: "none",
        capacity_groups: ["g"],
        request_max_retries: 2,
      },
      local: {
        type: "openai-chat-completions",
        base_url: "https://default.example.test/v1",
        auth: "none",
      },
    },
    models: {
      peer: {
        provider: "peer",
        model: "peer-model",
        context_window: 32768,
        max_output_tokens: 128,
      },
      local: {
        provider: "local",
        model: "default-model",
        context_window: 32768,
        max_output_tokens: 128,
      },
    },
    model_capacity: {
      max_wait_ms: 30000,
      max_pending: 8,
      max_pending_per_principal: 4,
      groups: {
        g: {
          scope: "account",
          max_concurrency: 4,
          source_kind: "user",
          source: "Declared user account policy",
          observed_at: "2026-10-11",
        },
      },
    },
  };
  for (const [alias, type] of [
    ["anthropic", "anthropic-messages"],
    ["responses", "openai-responses"],
  ]) {
    raw.providers[alias] = { ...raw.providers.peer, type };
    raw.models[alias] = { ...raw.models.peer, provider: alias };
  }
  raw.model_capacity.groups.h = { ...raw.model_capacity.groups.g, scope: "product" };
  raw.providers.other = { ...raw.providers.peer, capacity_groups: ["h"] };
  raw.models.other = { ...raw.models.peer, provider: "other" };
  raw.models.both = { ...raw.models.peer, capacity_groups: ["h"] };
  let configText = stringify(raw),
    uuid = 0;
  assert.ok(Buffer.byteLength(configText) < 32768);
  const configure = (next) => {
    raw = structuredClone(next);
    configText = stringify(raw);
    assert.ok(Buffer.byteLength(configText) < 32768);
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
      // Product timers must use this fixture clock; no native AbortSignal.timeout handle.
      AbortSignal: Object.freeze({
        any: AbortSignal.any.bind(AbortSignal),
        abort: AbortSignal.abort.bind(AbortSignal),
        timeout: (ms) => {
          const controller = new AbortController();
          ram.schedule(() => controller.abort(new DOMException("RAM timeout", "TimeoutError")), ms);
          return controller.signal;
        },
      }),
      Headers,
      Response,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      URL,
      Buffer,
      structuredClone,
      process: Object.freeze({ env: Object.freeze({}) }),
      Date: class extends Date {
        static now() {
          return ram.now();
        }
      },
      performance: Object.freeze({ now: ram.now }),
      setTimeout: ram.schedule,
      clearTimeout: ram.clear,
      setInterval: deny,
      fetch: deny,
      queueMicrotask: (callback) => {
        assert.ok(++state.microtasks <= 512);
        queueMicrotask(callback);
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const boundaries = [
    ["zod", { z }],
    ["smol-toml", { parse, stringify }],
    ["eventsource-parser", { createParser }],
    ["node:path", { ...path }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(++uuid <= 16);
          return `ram-state-${uuid}`;
        },
      },
    ],
    ["node:os", { homedir: deny }],
    ["node:net", { BlockList, isIP }],
    ["node:url", { domainToASCII }],
    ["node:util", { TextDecoder, types: Object.freeze({ isProxy: types.isProxy }) }],
    ["node:timers/promises", { setTimeout: deny }],
    [
      "node:fs/promises",
      {
        open: deny,
        rename: deny,
        readFile: async (name, encoding) => {
          assert.equal(name, configPath);
          assert.equal(encoding, "utf8");
          assert.ok(++state.reads <= 32);
          if (state.configFailure) throw new Error("RAM config unavailable");
          return configText;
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
          resolve = deny;
          getMetadata = deny;
          close() {}
          async drain() {}
        },
      },
    ],
    [
      sourceUrl("model/discover"),
      { discoverIntoConfig: deny, ModelDiscoveryFailure: class extends Error {} },
    ],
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
    assert.ok(allowed.has(url), `Unreviewed S5b source ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 80 * 1024);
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
      `export {ModelClient} from "${sourceUrl("model/client")}";`,
      `export {loadUserConfig,parseUserConfig} from "${sourceUrl("model/config")}";`,
      `export {ModelFailure} from "${sourceUrl("model/types")}";`,
    ].join("\n"),
    { context, identifier: "ram:///capacity-probe-entry.js", importModuleDynamically: deny },
  );
  await entry.link((specifier, parent) =>
    load(
      specifier.startsWith(".")
        ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
        : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1000 });
  assert.equal(cache.size, sources.length + boundaries.length);
  const api = entry.namespace;

  const fetchImpl = async (url, init) => {
    assert.ok(calls.length < 24);
    assert.equal(typeof init.body, "string");
    assert.ok(Buffer.byteLength(init.body) < 16384);
    assert.ok(
      [
        "https://peer.example.test/v1/chat/completions",
        "https://peer.example.test/v1/responses",
        "https://peer.example.test/v1/messages",
      ].includes(url),
    );
    assert.equal(init.method, "POST");
    const row = { url, init, body: JSON.parse(init.body) };
    calls.push(row);
    const next = replies.shift();
    assert.ok(next, "every send must have a finite configured RAM response");
    return typeof next === "function" ? await next(row) : next;
  };
  const client = new api.ModelClient({ configFile: configPath, fetchImpl });
  return {
    ...api,
    client,
    ram,
    state,
    calls,
    replies,
    configure,
    get raw() {
      return structuredClone(raw);
    },
    async bind(alias = "peer") {
      const bound = await client.bind(alias);
      return { bound, adapter: client.adapterFor(bound), reference: client.capacityFor(bound) };
    },
    async close() {
      const result = observe(client.drain());
      await settled(result);
      ok(result);
      assert.equal(client.hasActiveWork, false);
      // AbortSignal.timeout has no cancellation API; expire its bounded RAM one-shots after shutdown.
      await ram.advance(30000);
      assert.equal(ram.timers.size, 0);
    },
  };
}

const encoder = new TextEncoder();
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
    failCancel(error) {
      assert.equal(settled, false);
      assert.equal(cancellations, 1);
      settled = true;
      cancelling.reject(error);
    },
  };
}

const question = Object.freeze({ messages: [{ role: "user", content: "Reply OK." }] });
function group(f, id = "user:g") {
  const found = f.client.capacitySnapshot().groups.find((value) => value.id === id);
  assert.ok(found, `original group ${id} is visible`);
  return found;
}
function selection(f, alias = "peer", groupId = "user:g") {
  const snapshot = f.client.capacitySnapshot(),
    current = group(f, groupId);
  assert.equal(typeof current.blockRevision, "string");
  assert.notEqual(current.blockedReason, null);
  return {
    alias,
    groupId,
    configRevision: snapshot.configRevision,
    blockRevision: current.blockRevision,
  };
}
function start(f, input = selection(f)) {
  const handle = f.client.startCapacityProbe(input);
  assert.ok(handle.result instanceof Promise || typeof handle.result?.then === "function");
  assert.equal(typeof handle.settled?.then, "function");
  return { handle, result: observe(handle.result), physical: observe(handle.settled) };
}
async function done(probe, status) {
  await settled(probe.result, probe.physical);
  assert.equal(ok(probe.result).status, status);
  assert.equal(ok(probe.physical), undefined);
  return ok(probe.result);
}
function quotaResponse() {
  return new Response(
    JSON.stringify({ error: { code: "insufficient_quota", message: "RAM quota" } }),
    { status: 402 },
  );
}
async function block(f, alias = "peer", id = "user:g") {
  const bound = await f.bind(alias),
    before = f.calls.length;
  assert.equal(
    bound.bound.retry.maxRetries,
    2,
    "ordinary configured requests retain their own retry budget",
  );
  f.replies.push(quotaResponse());
  const original = observe(bound.adapter.complete(bound.bound, question));
  await settled(original);
  failed(original);
  assert.equal(original.error.code, "QUOTA");
  assert.equal(f.calls.length, before + 1);
  assert.notEqual(group(f, id).blockedReason, null);
  return selection(f, alias, id);
}
function fixedRequest(call, wire = "chat") {
  const body = call.body;
  assert.equal(body.model, "peer-model");
  assert.equal(body.stream, false);
  assert.equal(body[wire === "responses" ? "max_output_tokens" : "max_tokens"], 16);
  assert.deepEqual(body[wire === "responses" ? "input" : "messages"], question.messages);
  for (const name of [
    "tools",
    "tool_choice",
    "system",
    "instructions",
    "include",
    "response_format",
    "text",
  ])
    assert.equal(
      Object.hasOwn(body, name),
      false,
      `${name} must not enter the fixed recovery request`,
    );
}

test("S5b one real probe per wire uses the selected current target and every other group limit", async () => {
  for (const [alias, wire] of [
    ["peer", "chat"],
    ["anthropic", "anthropic"],
    ["responses", "responses"],
  ]) {
    const f = await fixture();
    const input = await block(f, alias);
    f.replies.push(jsonResponse(wire, false));
    const probe = start(f, input);
    await done(probe, "recovered");
    assert.equal(
      f.calls.length,
      2,
      "one failed ordinary request and exactly one explicit recovery request",
    );
    fixedRequest(f.calls[1], wire);
    assert.equal(group(f).blockedReason, null);
    assert.equal(group(f).blockRevision, null);
    assert.equal(group(f).effectiveConcurrency, 1);
    assert.equal(f.client.capacitySnapshot().requests.length, 0);
    await f.close();
  }

  const f = await fixture(),
    current = await block(f);
  // Each rejected probe uses the real client entry and cannot consume any RAM response.
  for (const [input, expected] of [
    [{ ...current, alias: "local" }, "failed"],
    [{ ...current, configRevision: current.configRevision - 1 }, "stale"],
    [{ ...current, blockRevision: String(BigInt(current.blockRevision) + 1n) }, "stale"],
  ]) {
    const probe = start(f, input);
    await done(probe, expected);
    assert.equal(f.calls.length, 1);
    assert.equal(group(f).blockRevision, current.blockRevision);
  }
  await block(f, "other", "user:h");
  const both = start(f, selection(f, "both"));
  await done(both, "failed");
  assert.equal(f.calls.length, 2, "the target permit cannot bypass another hard-blocked group");
  assert.notEqual(group(f).blockedReason, null);
  assert.notEqual(group(f, "user:h").blockedReason, null);

  const changed = f.raw;
  changed.model_capacity.groups.g.tpm = 1;
  f.configure(changed);
  await f.client.readCapacity();
  const constrained = start(f, selection(f));
  await done(constrained, "failed");
  assert.equal(f.calls.length, 2, "the target's exact token window is still enforced");
  assert.notEqual(group(f).blockedReason, null);
  await f.close();
});

test("S5b recovery requires original physical completion and a nonempty normal answer, without retries", async () => {
  const f = await fixture();
  await block(f);
  const original = gatedJson(payload("chat", false));
  f.replies.push(original.response);
  const probe = start(f);
  await until(() => f.calls.length === 2);
  await flush();
  assert.equal(
    probe.result.status,
    "pending",
    "complete JSON bytes do not confirm the original body EOF",
  );
  assert.equal(probe.physical.status, "pending");
  assert.notEqual(group(f).blockedReason, null);
  assert.equal(group(f).counts.sent, 1);
  assert.deepEqual(plain(f.client.capacitySnapshot().requests[0].context), { purpose: "probe" });
  assert.equal(f.client.hasActiveWork, true);
  original.settle();
  await done(probe, "recovered");
  assert.equal(group(f).blockedReason, null);
  await f.close();

  const bad = await fixture();
  await block(bad);
  const before = selection(bad).blockRevision;
  const empty = payload("chat", false);
  empty.choices[0].message.content = "   ";
  bad.replies.push(new Response(JSON.stringify(empty)));
  await done(start(bad), "failed");
  assert.equal(group(bad).blockRevision, before);

  const tool = payload("chat", false);
  tool.choices[0].message.content = "";
  tool.choices[0].message.tool_calls = [
    { id: "ram-call", type: "function", function: { name: "ram_only", arguments: "{}" } },
  ];
  tool.choices[0].finish_reason = "tool_calls";
  bad.replies.push(new Response(JSON.stringify(tool)));
  await done(start(bad), "failed");
  assert.equal(group(bad).blockRevision, before);
  assert.equal(bad.calls.length, 3);

  bad.replies.push(errorResponse(503, { "Retry-After": "0" }));
  const failure = await done(start(bad), "failed");
  assert.equal(failure.failureCode, "SERVER");
  assert.equal(
    bad.calls.length,
    4,
    "probe retry.maxRetries=0 overrides the configured ordinary retry count of two",
  );
  assert.notEqual(group(bad).blockedReason, null);
  for (const call of bad.calls.slice(1)) fixedRequest(call);
  await bad.close();
});

test("S5b cancellation, unknown physical closure and late success cannot clear the current hard block", async () => {
  // Both caller cancellation and the product's 30-second deadline have a finite RAM body cancel.
  for (const cancellation of ["caller", "deadline"]) {
    const f = await fixture();
    await block(f);
    const controller = new AbortController(),
      body = gatedJson(payload("chat", false));
    f.replies.push(body.response);
    const before = selection(f),
      probe = start(f, { ...before, signal: controller.signal });
    await until(() => f.calls.length === 2);
    await flush();
    if (cancellation === "caller") controller.abort(new Error("RAM caller cancelled"));
    else await f.ram.advance(30000);
    await until(() => body.cancellations === 1);
    assert.equal(
      probe.result.status,
      "pending",
      "core preserves its original body completion contract",
    );
    assert.equal(probe.physical.status, "pending");
    assert.equal(f.client.hasActiveWork, true);
    assert.equal(group(f).counts.sent, 1);
    assert.equal(group(f).blockRevision, before.blockRevision);
    const closing = observe(f.client.drain());
    await flush();
    assert.equal(
      closing.status,
      "pending",
      "closing waits for the original cancellation acknowledgement",
    );
    body.settle();
    await settled(probe.result, probe.physical, closing);
    ok(probe.physical);
    ok(closing);
    assert.equal(ok(probe.result).status, "failed");
    assert.notEqual(group(f).blockedReason, null);
    assert.equal(f.client.hasActiveWork, false);
    await f.ram.advance(30000);
    assert.equal(f.ram.timers.size, 0);
    assert.equal(f.calls.length, 2);
  }

  // A rejected original cancel is deliberately unconfirmed. All retained resources below
  // are RAM objects; no filesystem, socket, native timer or process can remain open.
  const unknown = await fixture();
  await block(unknown);
  const controller = new AbortController(),
    uncertain = gatedJson(payload("chat", false));
  unknown.replies.push(uncertain.response);
  const uncertainProbe = start(unknown, { ...selection(unknown), signal: controller.signal });
  await until(() => unknown.calls.length === 2);
  await flush();
  controller.abort(new Error("RAM cancel with unconfirmed original close"));
  await until(() => uncertain.cancellations === 1);
  uncertain.failCancel(new Error("RAM original cancellation failed"));
  await settled(uncertainProbe.result);
  assert.equal(ok(uncertainProbe.result).status, "unknown");
  assert.equal(uncertainProbe.physical.status, "pending");
  assert.equal(unknown.client.hasActiveWork, true);
  assert.equal(group(unknown).counts.sent, 1);
  assert.notEqual(group(unknown).blockedReason, null);
  const unknownDrain = observe(unknown.client.drain());
  await unknown.ram.advance(30000);
  assert.equal(
    unknownDrain.status,
    "pending",
    "an unconfirmed original entity cannot be fabricated as closed",
  );
  assert.equal(unknown.ram.timers.size, 0);
  assert.equal(unknown.calls.length, 2);

  const f = await fixture(),
    bound = await f.bind(),
    delayed = deferred();
  f.replies.push(() => delayed.promise);
  const ordinary = observe(bound.adapter.complete(bound.bound, question));
  await until(() => f.calls.length === 1);
  await block(f);
  const old = selection(f),
    body = gatedJson(payload("chat", false));
  f.replies.push(body.response);
  const probe = start(f, old);
  await until(() => f.calls.length === 3);
  delayed.resolve(quotaResponse());
  await settled(ordinary);
  failed(ordinary);
  assert.equal(ordinary.error.code, "QUOTA");
  const newer = group(f).blockRevision;
  assert.notEqual(
    newer,
    old.blockRevision,
    "the original already-sent peer owns a distinct hard-failure generation",
  );
  body.settle();
  await done(probe, "stale");
  assert.equal(group(f).blockRevision, newer);
  assert.notEqual(group(f).blockedReason, null);
  assert.equal(f.calls.length, 3);
  await f.close();
});
