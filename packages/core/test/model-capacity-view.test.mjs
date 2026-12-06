// DDD34 S5a independent actual client/owner state and change notifications.
// Configuration and capacity-state filesystem ports are bounded RAM; no endpoint, process or cleanup IO.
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
  { parse, stringify } = require("smol-toml");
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
  "model/types",
  "model/capacity-config",
  "model/capacity-owner",
  "model/capacity-admission",
  "model/capacity-view",
  "model/token-budget",
  "mcp/user-config",
  "model/hunt-check-config",
  "search/kimi-input",
  "sandbox/network-policy",
  "context/project-doc-config",
  "model/capacity-registry",
  "model/capacity-body",
  "model/capacity-state",
  "model/budget-projection",
  "model/budget-facts",
  "mcp/protocol",
  "mcp/http-headers",
  "model/capacity-window",
  "model/capacity-adaptive",
  "model/budget-usage",
  "mcp/request-error",
  "model/capacity-probe",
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
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const STATE_PATH = "/RAM/capacity-view/model-capacity-state.json";
const WALL = 1_800_000_000_000;
function storage(initial, heldRead = false) {
  const files = new Map(initial === undefined ? [] : [[STATE_PATH, Buffer.from(initial)]]),
    handles = new Set(),
    writes = [];
  let opened = 0,
    actions = 0,
    failWrite = false;
  const readGate = heldRead ? deferred() : undefined;
  function action() {
    assert.ok(++actions <= 96);
  }
  return {
    handles,
    writes,
    readGate,
    failNextWrite() {
      failWrite = true;
    },
    async open(name, flag, mode) {
      action();
      assert.ok(++opened <= 24);
      name = String(name).replaceAll("\\", "/");
      assert.ok(
        name === STATE_PATH || (name.startsWith(STATE_PATH + ".") && name.endsWith(".tmp")),
      );
      assert.ok(flag === "r" || flag === "wx");
      if (flag === "r") {
        assert.equal(name, STATE_PATH);
        if (!files.has(name)) throw Object.assign(new Error("RAM absent"), { code: "ENOENT" });
      } else {
        assert.equal(mode, 0o600);
        assert.notEqual(name, STATE_PATH);
        assert.equal(files.has(name), false);
        files.set(name, Buffer.alloc(0));
      }
      let offset = 0,
        closed = false,
        reads = 0;
      const handle = {
        async read(buffer, start, length, position) {
          action();
          assert.equal(flag, "r");
          assert.equal(closed, false);
          assert.equal(position, null);
          assert.ok(++reads <= 8);
          assert.ok(buffer.length <= 262145 && start >= 0 && start + length <= buffer.length);
          await readGate?.promise;
          const bytes = files.get(name),
            count = Math.min(length, 65537, bytes.length - offset);
          bytes.copy(buffer, start, offset, offset + count);
          offset += count;
          return { bytesRead: count, buffer };
        },
        async writeFile(content, encoding) {
          action();
          assert.equal(flag, "wx");
          assert.equal(closed, false);
          assert.equal(encoding, "utf8");
          assert.ok(Buffer.byteLength(content) <= 262144 && writes.length < 16);
          writes.push(content);
          if (failWrite) {
            failWrite = false;
            throw new Error("RAM capacity persistence failed");
          }
          files.set(name, Buffer.from(content));
        },
        async sync() {
          action();
          assert.equal(closed, false);
          assert.equal(flag, "wx");
        },
        async close() {
          action();
          assert.equal(closed, false);
          closed = true;
          handles.delete(handle);
        },
      };
      handles.add(handle);
      assert.ok(handles.size <= 1);
      return handle;
    },
    async rename(from, to) {
      action();
      from = String(from).replaceAll("\\", "/");
      to = String(to).replaceAll("\\", "/");
      assert.equal(to, STATE_PATH);
      assert.ok(from.startsWith(STATE_PATH + ".") && from.endsWith(".tmp"));
      assert.ok(files.has(from));
      assert.equal(handles.size, 0);
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
}
async function fixture({ persist = false, initialState, heldRead = false, groupPatch = {} } = {}) {
  const deny = () =>
    assert.fail("S5a unreviewed source, native IO, network, process or credential");
  const ram = clock(),
    store = storage(initialState, heldRead),
    state = { reads: 0, configFailure: false, microtasks: 0, wallOffset: 0 };
  const configPath = path.resolve("/RAM/capacity-view/config.toml");
  let raw = {
    providers: {
      peer: {
        type: "openai-chat-completions",
        base_url: "https://peer.example.test/v1",
        auth: "none",
        capacity_groups: ["g"],
      },
      local: {
        type: "openai-chat-completions",
        base_url: "https://default.example.test/v1",
        auth: "none",
      },
    },
    models: {
      peer: { provider: "peer", model: "peer-model", context_window: 32768, max_output_tokens: 16 },
      local: {
        provider: "local",
        model: "default-model",
        context_window: 32768,
        max_output_tokens: 16,
      },
    },
    model_capacity: {
      max_wait_ms: 30000,
      max_pending: 8,
      max_pending_per_principal: 4,
      groups: {
        g: {
          scope: "account",
          max_concurrency: 2,
          source_kind: "user",
          source: "Declared user account policy",
          observed_at: "2026-10-11",
          ...groupPatch,
        },
      },
    },
  };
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
      AbortSignal,
      Headers,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      URL,
      Buffer,
      structuredClone,
      process: Object.freeze({ env: Object.freeze({}) }),
      Date: class extends Date {
        static now() {
          return WALL + ram.now() + state.wallOffset;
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
        open: persist ? store.open : deny,
        rename: persist ? store.rename : deny,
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
      sourceUrl("model/anthropic"),
      {
        AnthropicMessagesAdapter: function AnthropicMessagesAdapter() {
          deny();
        },
      },
    ],
    [
      sourceUrl("model/chat"),
      {
        ChatCompletionsAdapter: function ChatCompletionsAdapter() {
          deny();
        },
      },
    ],
    [
      sourceUrl("model/responses"),
      {
        OpenAIResponsesAdapter: function OpenAIResponsesAdapter() {
          deny();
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
    assert.ok(allowed.has(url), `Unreviewed S5a source ${url}`);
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
    { context, identifier: "ram:///capacity-view-entry.js", importModuleDynamically: deny },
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

  const client = new api.ModelClient({
    configFile: configPath,
    ...(persist ? { capacityStatePath: STATE_PATH } : {}),
  });
  return {
    ...api,
    client,
    ram,
    store,
    state,
    configPath,
    configure,
    get raw() {
      return structuredClone(raw);
    },
    async bind(
      alias = "peer",
      context = {
        purpose: "subtask",
        sessionId: "original-session",
        taskId: "original-task",
        rootTaskId: "original-root",
      },
    ) {
      const bound = await client.bind(alias, undefined, context);
      return client.capacityFor(bound);
    },
    request(reference, options = {}) {
      const request = reference.owner.createRequest(reference.binding, {
        ...reference.context,
        demand: { kind: "tokens", input: 3, output: 2 },
        ...options,
      });
      return { request, result: observe(reference.owner.acquire(request)) };
    },
    async close() {
      const drain = observe(client.drain());
      await settled(drain);
      ok(drain);
      assert.equal(client.hasActiveWork, false);
      assert.equal(ram.timers.size, 0);
      assert.equal(store.handles.size, 0);
    },
  };
}

function group(snapshot, id = "user:g") {
  const value = snapshot.groups.find((row) => row.id === id);
  assert.ok(value, id);
  return value;
}
function requestView(snapshot, id) {
  const value = snapshot.requests.find((row) => row.requestId === id);
  assert.ok(value, id);
  return value;
}
async function read(client) {
  const result = observe(client.readCapacity());
  await settled(result);
  return ok(result);
}

test("S5a real trusted client snapshots expose exact lifecycle, original identity and retired metadata", async () => {
  const f = await fixture();
  assert.equal(f.client.capacitySnapshot().status, "unconfigured");
  const initial = await read(f.client);
  assert.equal(initial.status, "ready");
  assert.equal(initial.configRevision, 1);
  const configured = group(initial),
    fallback = group(initial, "origin:https://default.example.test");
  assert.deepEqual(plain(configured.configuration), {
    maxConcurrency: 2,
    rpm: null,
    tpm: null,
    inputTpm: null,
    outputTpm: null,
    sourceKind: "user",
    source: "Declared user account policy",
    observedAt: "2026-10-11",
  });
  assert.equal(fallback.configuration.maxConcurrency, 4);
  assert.equal(fallback.configuration.sourceKind, "local-policy");
  for (const key of ["source", "observedAt", "rpm", "tpm", "inputTpm", "outputTpm"])
    assert.equal(fallback.configuration[key], null);
  const unchanged = await read(f.client);
  assert.equal(unchanged.seq, initial.seq);
  const ref = await f.bind(),
    owner = ref.owner;
  const body = owner.serializeBody({ content: "RAM private body must not appear in a view" });
  const stop = new AbortController(),
    large = { kind: "tokens", input: Number.MAX_SAFE_INTEGER, output: 0 };
  const a = f.request(ref, { signal: stop.signal, demand: large });
  await settled(a.result);
  const attemptA = ok(a.result);
  let view = f.client.capacitySnapshot();
  const aId = view.requests[0].requestId;
  assert.match(aId, /^[1-9][0-9]*$/);
  assert.equal(requestView(view, aId).phase, "held");
  assert.deepEqual(plain(requestView(view, aId).context), plain(ref.context));
  assert.deepEqual(plain(requestView(view, aId).groupIds), ["user:g"]);
  assert.equal(requestView(view, aId).deadlineMonoMs, 30000);
  assert.equal(owner.markSent(attemptA, {}), true);
  const b = f.request(ref, { demand: large, taskId: "second-task" });
  await settled(b.result);
  const attemptB = ok(b.result);
  view = f.client.capacitySnapshot();
  const bId = view.requests.find((row) => row.context.taskId === "second-task").requestId;
  const c = f.request(ref, { purpose: "review", taskId: "queued-review" });
  await flush();
  view = f.client.capacitySnapshot();
  assert.deepEqual(plain(group(view).counts), { held: 1, sent: 1, queued: 1, closing: 0 });
  assert.equal(group(view).window.inputTokens, "18014398509481982");
  assert.equal(group(view).window.rpmUsed, "1");
  assert.equal(view.requests.find((row) => row.context.taskId === "queued-review").phase, "queued");
  stop.abort(new Error("RAM caller result returned but original entity still closes"));
  view = f.client.capacitySnapshot();
  assert.equal(requestView(view, aId).phase, "closing");
  assert.equal(group(view).counts.sent, 1);
  assert.equal(group(view).counts.closing, 1);
  assert.equal(view.bodies.count, 1);
  assert.equal(view.bodies.bytes, Buffer.byteLength(body.body));
  assert.doesNotMatch(JSON.stringify(view), /RAM private body|RAM caller result|api.?key/i);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(Object.isFrozen(view.groups), true);
  assert.equal(Object.isFrozen(group(view).configuration), true);
  assert.equal(owner.refundUnsent(attemptB), true);
  await settled(c.result);
  assert.equal(owner.refundUnsent(ok(c.result)), true);
  const retry = observe(owner.acquire(b.request));
  await settled(retry);
  assert.equal(
    requestView(f.client.capacitySnapshot(), bId).phase,
    "held",
    "same logical request keeps its ID after unsent reacquisition",
  );
  assert.equal(owner.refundUnsent(ok(retry)), true);
  const retired = f.raw;
  delete retired.model_capacity.groups.g;
  delete retired.providers.peer.capacity_groups;
  f.configure(retired);
  view = await read(f.client);
  assert.equal(group(view).metadata, "retired");
  assert.deepEqual(plain(group(view).configuration), plain(configured.configuration));
  assert.equal(requestView(view, aId).phase, "closing");
  assert.deepEqual(plain(requestView(view, aId).groupIds), ["user:g"]);
  f.state.configFailure = true;
  const unavailable = observe(f.client.readCapacity());
  await settled(unavailable);
  failed(unavailable);
  f.state.configFailure = false;
  assert.equal(
    group(f.client.capacitySnapshot()).configuration.source,
    "Declared user account policy",
  );
  assert.equal(owner.finish(attemptA), true);
  assert.equal(owner.releaseBody(body), true);
  assert.equal(group(f.client.capacitySnapshot()).window.unknownRequests, "1");
  await f.close();
  assert.equal(f.client.capacitySnapshot().status, "closed");
});

test("S5a actual cooldown and window boundaries invalidate once; subscriptions expose only seq and close cleanly", async () => {
  const f = await fixture({ groupPatch: { max_concurrency: 4 } }),
    ref = await f.bind(),
    owner = ref.owner;
  await flush();
  const changes = [];
  let observerFailures = 0;
  const detach = f.client.observeCapacity((seq) => {
    assert.equal(typeof seq, "string");
    assert.match(seq, /^[0-9]+$/);
    changes.push(seq);
  });
  f.client.observeCapacity(() => {
    observerFailures++;
    throw new Error("RAM observer failure");
  });
  const original = f.request(ref);
  await settled(original.result);
  await flush();
  const ticket = ok(original.result),
    before = changes.length;
  assert.equal(owner.markSent(ticket, {}), true);
  owner.failure(
    ticket,
    new f.ModelFailure("RATE_LIMIT", "RAM private provider error", {
      status: 429,
      retryAfterMs: 1000,
      reason: "rate-limit",
    }),
    1000,
  );
  assert.equal(owner.finish(ticket), true);
  await flush();
  assert.equal(
    changes.length,
    before + 1,
    "synchronous mutations share one invalidation microtask",
  );
  assert.equal(observerFailures, 1);
  let view = f.client.capacitySnapshot();
  assert.equal(group(view).effectiveConcurrency, 2);
  assert.deepEqual(plain(group(view).cooldown), {
    reason: "rate-limit",
    phase: "cooling",
    notBeforeMonoMs: 1000,
    probeActive: false,
  });
  assert.equal(changes.at(-1), view.seq);
  assert.doesNotMatch(JSON.stringify(view), /RAM private provider error/);
  assert.equal(f.ram.timers.size, 1);
  const cooled = changes.length;
  await f.ram.advance(999);
  assert.equal(changes.length, cooled);
  await f.ram.advance(1000);
  assert.equal(changes.length, cooled + 1);
  view = f.client.capacitySnapshot();
  assert.equal(group(view).cooldown.phase, "half-open");
  assert.equal(group(view).cooldown.probeActive, false);
  const probe = f.request(ref, { purpose: "probe", taskId: "probe-task" });
  await settled(probe.result);
  assert.equal(group(f.client.capacitySnapshot()).cooldown.probeActive, true);
  assert.equal(owner.markSent(ok(probe.result), {}), true);
  assert.equal(owner.finish(ok(probe.result), { input: 0, output: 0 }, true), true);
  await flush();
  assert.equal(group(f.client.capacitySnapshot()).cooldown, null);
  const windowChanges = changes.length;
  await f.ram.advance(60999);
  assert.equal(changes.length, windowChanges);
  await f.ram.advance(61000);
  assert.equal(changes.length, windowChanges + 1);
  assert.equal(group(f.client.capacitySnapshot()).window.rpmUsed, "1");
  detach();
  assert.equal(f.ram.timers.size, 0);
  const detached = changes.length;
  await f.ram.advance(62000);
  assert.equal(changes.length, detached);
  assert.equal(group(f.client.capacitySnapshot()).window.rpmUsed, "0");
  const finalChanges = [];
  const finalDetach = f.client.observeCapacity((seq) => finalChanges.push(seq));
  const hard = f.request(ref, { purpose: "probe" });
  await settled(hard.result);
  assert.equal(owner.markSent(ok(hard.result), {}), true);
  owner.failure(
    ok(hard.result),
    new f.ModelFailure("QUOTA", "RAM secret account message", { reason: "quota", status: 402 }),
    0,
  );
  assert.equal(group(f.client.capacitySnapshot()).blockedReason, "quota");
  assert.equal(owner.finish(ok(hard.result)), true);
  await flush();
  assert.ok(f.ram.timers.size > 0);
  assert.ok(finalChanges.length > 0);
  for (let index = 1; index < changes.length; index++)
    assert.ok(BigInt(changes[index]) > BigInt(changes[index - 1]));
  f.client.close();
  assert.equal(f.ram.timers.size, 0);
  finalDetach();
  await f.close();
});

test("S5a restored group has unknown configuration; persistence failure seals new work while originals drain", async () => {
  const initial = JSON.stringify({
    version: 1,
    recordedAt: WALL,
    groups: [
      {
        id: "user:orphan",
        identity: { scope: "account", fingerprint: "a".repeat(64) },
        blockedReason: "quota",
        recordedAt: WALL,
      },
    ],
  });
  const f = await fixture({ persist: true, initialState: initial, heldRead: true });
  assert.equal(f.client.capacitySnapshot().status, "restoring");
  const changes = [],
    detach = f.client.observeCapacity((seq) => changes.push(seq));
  const reading = observe(f.client.readCapacity());
  await flush();
  assert.equal(reading.status, "pending");
  f.store.readGate.resolve();
  await settled(reading);
  const loaded = ok(reading);
  assert.equal(loaded.status, "ready");
  assert.equal(loaded.startupUntilMonoMs, 60000);
  const restored = group(loaded, "user:orphan");
  assert.equal(restored.metadata, "restored");
  assert.equal(restored.configuration, null);
  assert.equal(restored.scope, "account");
  assert.equal(restored.blockedReason, "quota");
  assert.equal(restored.effectiveConcurrency, 1);
  assert.equal(group(loaded).configuration.sourceKind, "user");
  assert.ok(changes.length > 0);
  await f.ram.advance(60000);
  assert.equal(f.client.capacitySnapshot().startupUntilMonoMs, null);
  const ref = await f.bind(),
    owner = ref.owner,
    original = f.request(ref);
  await settled(original.result);
  const ticket = ok(original.result);
  assert.equal(owner.markSent(ticket, {}), true);
  f.store.failNextWrite();
  owner.failure(
    ticket,
    new f.ModelFailure("RATE_LIMIT", "RAM private quota evidence", {
      status: 429,
      retryAfterMs: 1000,
    }),
    1000,
  );
  assert.equal(f.client.capacitySnapshot().status, "saving");
  await flush();
  assert.equal(f.client.capacitySnapshot().status, "sealed");
  assert.equal(
    ticket.signal.aborted,
    false,
    "storage failure never fakes original physical cancellation",
  );
  assert.throws(
    () => f.request(ref),
    (error) => error instanceof f.ModelFailure && error.code === "INVALID",
  );
  assert.equal(f.client.capacitySnapshot().requests[0].phase, "closing");
  const draining = observe(f.client.drain());
  await flush();
  assert.equal(draining.status, "pending");
  assert.equal(f.client.capacitySnapshot().status, "closing");
  assert.equal(owner.finish(ticket), true);
  await settled(draining);
  failed(draining);
  assert.equal(draining.error.code, "INVALID");
  assert.equal(f.client.hasActiveWork, false);
  assert.equal(f.client.capacitySnapshot().status, "closed");
  detach();
  assert.equal(f.ram.timers.size, 0);
  assert.equal(f.store.handles.size, 0);
  assert.doesNotMatch(JSON.stringify(f.client.capacitySnapshot()), /RAM private quota evidence/);
});

test("S5a pure snapshots do not seal a held request on wall drift; real send admission still enforces the clock guard", async () => {
  const f = await fixture({ persist: true });
  await read(f.client);
  await f.ram.advance(60000);
  const ref = await f.bind(),
    original = f.request(ref);
  await settled(original.result);
  const held = ok(original.result),
    before = f.client.capacitySnapshot();
  assert.equal(before.status, "ready");
  assert.equal(before.requests.length, 1);
  assert.equal(before.requests[0].phase, "held");
  assert.equal(held.signal.aborted, false);
  const requestId = before.requests[0].requestId;
  // Only the bounded RAM wall-clock port changes; the actual monotonic clock does not move.
  f.state.wallOffset = 2001;
  const sync = f.client.capacitySnapshot(),
    trusted = await read(f.client);
  for (const view of [sync, trusted]) {
    assert.equal(view.observedMonoMs, before.observedMonoMs);
    assert.equal(view.seq, before.seq, "observation must not invalidate the capacity ledger");
    assert.equal(view.status, "ready");
    assert.equal(requestView(view, requestId).phase, "held");
    assert.equal(group(view).counts.held, 1);
    assert.equal(group(view).blockedReason, null);
  }
  assert.equal(
    held.signal.aborted,
    false,
    "read-only views cannot cancel the original held request",
  );
  assert.equal(
    ref.owner.readyToSend(held),
    false,
    "real admission keeps the existing wall-clock guard",
  );
  const sealed = f.client.capacitySnapshot();
  assert.equal(sealed.status, "sealed");
  assert.equal(held.signal.aborted, true);
  assert.equal(sealed.requests.length, 0);
  assert.equal(group(sealed).counts.held, 0);
  assert.equal(group(sealed).window.rpmUsed, "0", "clock failure must not invent a send");
  assert.throws(
    () => f.request(ref),
    (error) => error instanceof f.ModelFailure && error.code === "INVALID",
  );
  await f.close();
});
