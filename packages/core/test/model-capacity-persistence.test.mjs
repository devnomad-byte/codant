// DDD34 S3c2: real client, owner, derived-state file, HTTP and adapter consumers.
// Configuration and bounded filesystem ports are RAM-only; credentials are anonymous.
// No daemon, native filesystem mutation, network, tools or cleanup runs here.
// This does not validate native filesystem durability, locks or provider endpoints.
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
  "model/capacity-state",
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
const STATE_PATH = "/RAM/capacity-state/model-capacity-state.json";
function storage(initial) {
  const files = new Map(initial === undefined ? [] : [[STATE_PATH, Buffer.from(initial)]]);
  const handles = new Set(),
    writes = [],
    operations = [];
  let opens = 0,
    readBytes = 0,
    failNext,
    writeGate;
  const record = (name) => {
    assert.ok(operations.length < 256);
    operations.push(name);
  };
  const normalized = (path) => String(path).replaceAll("\\", "/");
  return {
    handles,
    writes,
    operations,
    get text() {
      return files.get(STATE_PATH)?.toString("utf8");
    },
    get readBytes() {
      return readBytes;
    },
    fail(operation) {
      assert.ok(["read", "write", "close", "rename"].includes(operation));
      failNext = operation;
    },
    blockNextWrite() {
      assert.equal(writeGate, undefined);
      writeGate = deferred();
      return writeGate;
    },
    async open(path, flags, mode) {
      path = normalized(path);
      assert.ok(++opens <= 64);
      assert.ok(
        path === STATE_PATH || (path.startsWith(`${STATE_PATH}.`) && path.endsWith(".tmp")),
      );
      assert.ok(flags === "r" || flags === "wx");
      record(`open:${flags}`);
      if (flags === "r") {
        assert.equal(path, STATE_PATH);
        if (!files.has(path)) throw Object.assign(new Error("RAM absent"), { code: "ENOENT" });
      } else {
        assert.notEqual(path, STATE_PATH);
        assert.equal(mode, 0o600);
        assert.equal(files.has(path), false, "candidate must be exclusive");
        files.set(path, Buffer.alloc(0));
      }
      let offset = 0,
        reads = 0,
        closed = false,
        closes = 0;
      const handle = {
        async read(buffer, start, length, position) {
          record("read");
          assert.equal(flags, "r");
          assert.equal(closed, false);
          assert.ok(++reads <= 8);
          assert.equal(position, null);
          assert.ok(buffer.length <= 262145 && start >= 0 && start + length <= buffer.length);
          if (failNext === "read") {
            failNext = undefined;
            throw new Error("RAM read failed");
          }
          const bytes = files.get(path),
            count = Math.min(length, 65537, bytes.length - offset);
          bytes.copy(buffer, start, offset, offset + count);
          offset += count;
          readBytes += count;
          return { bytesRead: count, buffer };
        },
        async writeFile(content, encoding) {
          record("write");
          assert.equal(flags, "wx");
          assert.equal(closed, false);
          assert.equal(encoding, "utf8");
          const bytes = Buffer.from(content);
          assert.ok(bytes.length <= 262144 && writes.length < 32);
          writes.push(bytes.toString("utf8"));
          if (failNext === "write") {
            failNext = undefined;
            throw new Error("RAM write failed");
          }
          const gate = writeGate;
          writeGate = undefined;
          if (gate !== undefined) await gate.promise;
          files.set(path, bytes);
        },
        async sync() {
          record("sync");
          assert.equal(flags, "wx");
          assert.equal(closed, false);
        },
        async close() {
          record("close");
          assert.equal(++closes, 1, "retain original close, never retry an uncertain handle");
          if (failNext === "close") {
            failNext = undefined;
            throw new Error("RAM close unconfirmed");
          }
          closed = true;
          handles.delete(handle);
        },
      };
      handles.add(handle);
      assert.ok(handles.size <= 1, "one original state-file IO owner");
      return handle;
    },
    async rename(from, to) {
      record("rename");
      from = normalized(from);
      to = normalized(to);
      assert.equal(to, STATE_PATH);
      assert.ok(from.startsWith(`${STATE_PATH}.`) && from.endsWith(".tmp"));
      assert.equal(handles.size, 0, "sync and confirmed close precede replacement");
      if (failNext === "rename") {
        failNext = undefined;
        throw new Error("RAM rename failed");
      }
      assert.ok(files.has(from));
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
}
async function fixture(store = storage(), wallStart = 1_791_676_800_000) {
  const deny = () =>
    assert.fail("S3c2 attempted unreviewed import, native IO or unconfigured model work");
  const ram = clock(),
    calls = [],
    replies = [];
  let configuration,
    reads = 0,
    wallDrift = 0,
    uuids = 0;
  class RamDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [wallStart + ram.now() + wallDrift] : args));
    }
    static now() {
      return wallStart + ram.now() + wallDrift;
    }
  }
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
      Date: RamDate,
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
    [
      sourceUrl("model/discover"),
      { discoverIntoConfig: deny, ModelDiscoveryFailure: class extends Error {} },
    ],
    ["zod", { z }],
    ["node:fs/promises", { open: store.open, rename: store.rename }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(++uuids <= 32);
          return `00000000-0000-4000-8000-${String(uuids).padStart(12, "0")}`;
        },
      },
    ],
    ["eventsource-parser", { createParser }],
    ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
    ["node:timers/promises", { setTimeout: ram.delay }],
    [
      sourceUrl("model/config"),
      {
        loadUserConfig: async (path) => {
          assert.equal(path, "/RAM/capacity-persistence/config.toml");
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
    assert.ok(allowed.has(url), `Unreviewed S3c2 source: ${url}`);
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
    g: { ...baseGroup },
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
      modelCapacity: entry.namespace.resolveCapacityConfig({ groups }, providers, models),
    };
  };
  configure();
  const client = new entry.namespace.ModelClient({
    configFile: "/RAM/capacity-persistence/config.toml",
    fetchImpl,
    capacityStatePath: STATE_PATH,
  });
  return {
    ...entry.namespace,
    client,
    ram,
    calls,
    replies,
    fetchImpl,
    baseGroup,
    store,
    wallNow: () => RamDate.now(),
    drift(ms) {
      assert.ok(Number.isSafeInteger(ms) && Math.abs(ms) <= 120000);
      wallDrift = ms;
    },
    configure,
    async bind(alias = "chat", scope) {
      const bound = await client.bind(alias, scope);
      return { bound, adapter: client.adapterFor(bound), reference: client.capacityFor(bound) };
    },
  };
}

const request = () => ({ messages: [{ role: "user", content: "Reply OK." }] });
const payload = () => ({
  choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});
const success = () => new Response(JSON.stringify(payload()));
const failure = (status, headers = {}) => new Response("{}", { status, headers });
function gatedJson() {
  const closed = deferred();
  let controller,
    cancelled = 0,
    settled = false;
  const body = new ReadableStream({
    start(value) {
      controller = value;
      controller.enqueue(encoder.encode(JSON.stringify(payload())));
    },
    cancel() {
      cancelled += 1;
      return closed.promise;
    },
  });
  return {
    response: new Response(body),
    get cancelled() {
      return cancelled;
    },
    settle() {
      assert.equal(settled, false);
      settled = true;
      if (cancelled === 0) controller.close();
      closed.resolve();
    },
  };
}
function send(selected) {
  return selected.adapter.complete(selected.bound, request());
}
async function rejectsClosed(f) {
  const closing = observe(f.client.drain());
  await flush();
  failed(closing, f.ModelFailure, "INVALID");
}

test("S3c2 real provider failures save bounded derived facts and a new client restores their actual admission gates", async () => {
  const first = await fixture();
  await first.client.ready();
  const selected = await first.bind(),
    other = await first.bind("other");
  const initial = [gatedJson(), gatedJson()];
  first.replies.push(...initial.map((gate) => gate.response));
  const initialResults = initial.map(() => observe(send(selected)));
  await flush();
  assert.equal(first.calls.length, 0);
  await first.ram.advance(59999);
  assert.equal(first.calls.length, 0);
  await first.ram.advance(60000);
  assert.equal(
    first.calls.length,
    1,
    "fresh persistent owner starts at concurrency one after its sixty-second guard",
  );
  initial[0].settle();
  await flush();
  assert.equal(ok(initialResults[0]).text, "OK");
  assert.equal(first.calls.length, 2);
  initial[1].settle();
  await flush();
  assert.equal(ok(initialResults[1]).text, "OK");
  first.replies.push(failure(429, { "retry-after": "90" }));
  const congested = observe(send(selected));
  await flush();
  failed(congested, first.ModelFailure, "RATE_LIMIT");
  first.replies.push(failure(401));
  const hard = observe(send(other));
  await flush();
  failed(hard, first.ModelFailure, "AUTH");
  const saved = first.store.text,
    snapshot = JSON.parse(saved);
  assert.deepEqual(Object.keys(snapshot).sort(), ["groups", "recordedAt", "version"]);
  assert.equal(snapshot.version, 1);
  assert.ok(Buffer.byteLength(saved) <= 262144);
  assert.deepEqual(snapshot.groups.map((group) => group.id).sort(), ["user:g", "user:h"]);
  const cooling = snapshot.groups.find((group) => group.id === "user:g"),
    blocked = snapshot.groups.find((group) => group.id === "user:h");
  assert.equal(cooling.cooldown.reason, "rate-limit");
  assert.equal(cooling.cooldown.notBefore, first.wallNow() + 90000);
  assert.equal(blocked.blockedReason, "authentication");
  for (const group of snapshot.groups) {
    assert.deepEqual(
      Object.keys(group).filter(
        (key) => !["id", "identity", "recordedAt", "blockedReason", "cooldown"].includes(key),
      ),
      [],
    );
    assert.match(group.identity.fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(group.recordedAt, snapshot.recordedAt);
  }
  assert.equal(
    /Reply OK|fixture-model|capacity\.invalid/.test(saved),
    false,
    "state contains no prompt, provider URL or model body",
  );
  await first.client.drain();
  assert.equal(first.store.handles.size, 0);

  const restored = await fixture(storage(saved), first.wallNow());
  await restored.client.ready();
  const current = await restored.bind(),
    denied = await restored.bind("other"),
    independent = await restored.bind("free");
  assert.equal(restored.calls.length, 0, "restoration does not replay old work");
  const stillDenied = observe(send(denied));
  await flush();
  failed(stillDenied, restored.ModelFailure, "AUTH");
  const coolingRequest = observe(send(current));
  const independentBodies = [gatedJson(), gatedJson()];
  restored.replies.push(...independentBodies.map((gate) => gate.response));
  const independentResults = independentBodies.map(() => observe(send(independent)));
  await flush();
  await restored.ram.advance(59999);
  assert.equal(restored.calls.length, 0);
  await restored.ram.advance(60000);
  assert.equal(restored.calls.length, 1, "restart guard applies to new unblocked groups too");
  independentBodies[0].settle();
  await flush();
  assert.equal(ok(independentResults[0]).text, "OK");
  assert.equal(restored.calls.length, 2);
  independentBodies[1].settle();
  await flush();
  assert.equal(ok(independentResults[1]).text, "OK");
  assert.equal(coolingRequest.status, "pending");
  const probe = gatedJson();
  restored.replies.push(probe.response);
  await restored.ram.advance(89999);
  assert.equal(restored.calls.length, 2);
  await restored.ram.advance(90000);
  assert.equal(
    restored.calls.length,
    3,
    "absolute server deadline survives a new monotonic origin",
  );
  probe.settle();
  await flush();
  assert.equal(ok(coolingRequest).text, "OK");
  const remaining = JSON.parse(restored.store.text);
  assert.deepEqual(
    remaining.groups.map((group) => group.id),
    ["user:h"],
    "actual completed probe persists removal of only the expired cooldown",
  );
  for (let index = 0; index < 3; index += 1) {
    restored.replies.push(failure(500));
    const transient = observe(send(current));
    await flush();
    failed(transient, restored.ModelFailure, "SERVER");
  }
  const later = JSON.parse(restored.store.text).groups.find((group) => group.id === "user:g");
  assert.equal(
    later.cooldown.reason,
    "transient-failures",
    "a new general-failure circuit does not retain the previous rate-limit reason",
  );
  assert.equal(later.cooldown.notBefore, restored.wallNow() + 500);
  const hardAgain = observe(send(denied));
  await flush();
  failed(hardAgain, restored.ModelFailure, "AUTH");
  await restored.client.drain();
  assert.equal(restored.store.handles.size, 0);
  assert.equal(restored.ram.timers.size, 0);
});

test("S3c2 invalid or oversized reads and abnormal wall time seal real client admission instead of resetting state", async () => {
  const wall = 1_791_676_800_000;
  const cases = [
    "{",
    " ".repeat(262145),
    JSON.stringify({ version: 1, recordedAt: wall, groups: [], unexpected: true }),
    JSON.stringify({ version: 1, recordedAt: wall + 1, groups: [] }),
  ];
  for (const content of cases) {
    const f = await fixture(storage(content), wall);
    const ready = observe(f.client.ready());
    await flush();
    failed(ready, f.ModelFailure, "INVALID");
    const binding = observe(f.bind());
    await flush();
    failed(binding, f.ModelFailure, "INVALID");
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.writes.length, 0);
    assert.ok(f.store.readBytes <= 262145);
    assert.equal(f.store.handles.size, 0);
    await rejectsClosed(f);
  }
  const f = await fixture();
  await f.client.ready();
  const selected = await f.bind();
  await f.ram.advance(60000);
  f.drift(-2000);
  const backwards = observe(send(selected));
  await flush();
  failed(backwards, f.ModelFailure, "INVALID");
  assert.equal(f.calls.length, 0, "runtime wall-clock drift does not shorten recovery gates");
  await f.client.drain();
  assert.equal(f.store.handles.size, 0);
});

test("S3c2 failed and pending saves seal or wait for new admission while original model and file resources remain owned", async () => {
  const failedWrite = await fixture();
  await failedWrite.client.ready();
  const active = await failedWrite.bind(),
    denied = await failedWrite.bind("other"),
    fresh = await failedWrite.bind("free");
  await failedWrite.ram.advance(60000);
  const original = gatedJson();
  failedWrite.replies.push(original.response);
  const originalResult = observe(send(active));
  await flush();
  const before = failedWrite.store.text;
  failedWrite.store.fail("write");
  failedWrite.replies.push(failure(401));
  const providerFailure = observe(send(denied));
  await flush();
  failed(providerFailure);
  assert.equal(
    failedWrite.store.text,
    before,
    "failed candidate cannot replace the original derived snapshot",
  );
  assert.equal(
    failedWrite.calls[0].signal.aborted,
    false,
    "persistence failure does not abort original sent work",
  );
  const newRequest = observe(send(fresh));
  await flush();
  failed(newRequest, failedWrite.ModelFailure, "INVALID");
  assert.equal(failedWrite.calls.length, 2);
  const draining = observe(failedWrite.client.drain());
  await flush();
  assert.equal(draining.status, "pending");
  assert.equal(original.cancelled, 1);
  original.settle();
  await flush();
  failed(originalResult);
  failed(draining, failedWrite.ModelFailure, "INVALID");
  assert.equal(failedWrite.store.handles.size, 0);
  assert.equal(failedWrite.client.hasActiveWork, false);

  const pending = await fixture();
  await pending.client.ready();
  const model = await pending.bind(),
    auth = await pending.bind("other"),
    quota = await pending.bind("free");
  await pending.ram.advance(60000);
  const body = gatedJson(),
    authArrival = deferred(),
    quotaArrival = deferred();
  pending.replies.push(
    body.response,
    () => authArrival.promise,
    () => quotaArrival.promise,
  );
  const running = observe(send(model)),
    authentication = observe(send(auth)),
    balance = observe(send(quota));
  await flush();
  assert.equal(pending.calls.length, 3);
  const previous = pending.store.text,
    writing = pending.store.blockNextWrite();
  authArrival.resolve(failure(401));
  quotaArrival.resolve(
    new Response(JSON.stringify({ error: { code: "enforced_spend_limit_reached" } }), {
      status: 402,
    }),
  );
  await flush();
  failed(authentication, pending.ModelFailure, "AUTH");
  failed(balance, pending.ModelFailure, "QUOTA");
  assert.equal(pending.store.text, previous);
  assert.equal(pending.store.handles.size, 1);
  body.settle();
  await flush();
  assert.equal(ok(running).text, "OK");
  const queued = observe(send(model));
  await flush();
  assert.equal(
    queued.status,
    "pending",
    "a free model group still waits for its owner's original state write",
  );
  assert.equal(pending.calls.length, 3);
  const closing = observe(pending.client.drain());
  await flush();
  assert.equal(closing.status, "pending");
  failed(queued);
  assert.equal(
    closing.status,
    "pending",
    "model completion does not discard the original pending writer",
  );
  writing.resolve();
  await flush();
  ok(closing);
  assert.deepEqual(
    JSON.parse(pending.store.text)
      .groups.map((group) => group.id)
      .sort(),
    ["user:h", "user:k"],
    "latest coalesced state retains both actual failures",
  );
  assert.equal(
    JSON.parse(pending.store.text).groups.find((group) => group.id === "user:k").blockedReason,
    "quota",
    "complete machine code upgrades the same HTTP402 attempt's preliminary balance reason",
  );
  assert.equal(pending.store.handles.size, 0);
  assert.equal(pending.client.hasActiveWork, false);

  const uncertain = await fixture();
  await uncertain.client.ready();
  const chosen = await uncertain.bind();
  await uncertain.ram.advance(60000);
  uncertain.store.fail("close");
  uncertain.replies.push(failure(401));
  const result = observe(send(chosen));
  await flush();
  failed(result);
  assert.equal(uncertain.store.handles.size, 1);
  await rejectsClosed(uncertain);
  assert.equal(
    uncertain.client.hasActiveWork,
    true,
    "failed original close retains its file owner after a rejected drain",
  );
  assert.equal(uncertain.ram.timers.size, 0);
  // The retained handle is a RAM object, not an operating-system descriptor; no cleanup runs.
});
