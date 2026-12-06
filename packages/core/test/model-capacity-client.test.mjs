// DDD34 S2 client: actual selection/lifecycle and shared capacity implementation.
// loadUserConfig and CredentialManager are explicit RAM gates: these tests do not
// validate file parsing, keyring/storage ownership or native credential operations.
// Wire/search entry points are denied. Only fixed source/compiler/Zod reads occur.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const sourceNames = [
  "client",
  "model-endpoint",
  "types",
  "model-budget-context",
  "capacity-config",
  "capacity-owner",
  "capacity-admission",
  "capacity-registry",
  "capacity-window",
  "capacity-adaptive",
  "capacity-body",
  "capacity-state",
  "capacity-probe",
  "capacity-view",
  "request-log-observer",
  "request-log",
  "usage-tokens",
  "budget-usage",
  "capacity-request-state",
];
const sourceUrl = (name) => new URL(`../src/model/${name}.ts`, import.meta.url).href;
const allowed = new Set(sourceNames.map(sourceUrl));
const configPath = "/RAM/capacity-client/config.toml";
const authPath = "/RAM/capacity-client/auth.toml";
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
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
function fulfilled(result) {
  assert.equal(result.status, "fulfilled");
  return result.value;
}
function failure(result, klass, code) {
  assert.equal(result.status, "rejected");
  assert.ok(result.error instanceof klass);
  if (code !== undefined) assert.equal(result.error.code, code);
}
async function fixture() {
  const deny = () => assert.fail("S2 client attempted unreviewed import, native IO or model work");
  const reads = [],
    configQueue = [],
    credentialQueue = [],
    credentialCalls = [],
    managers = [];
  const timers = new Map();
  let activeReads = 0,
    timerId = 0;
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      URL,
      AbortController,
      AbortSignal,
      DOMException,
      structuredClone,
      Buffer,
      TextEncoder,
      queueMicrotask,
      performance: Object.freeze({ now: () => 0 }),
      fetch: deny,
      setInterval: deny,
      setTimeout(callback, delay) {
        assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 30_000);
        assert.ok(timerId < 32, "finite RAM timer registration");
        assert.equal(timers.size, 0, "one owner wake only");
        const id = ++timerId;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  class RamCredentials {
    #jobs = new Set();
    #closing = false;
    #drain;
    drainCalls = 0;
    constructor(options) {
      assert.equal(options.authFile, authPath);
      assert.equal(managers.length, 0);
      managers.push(this);
    }
    get hasActiveWork() {
      return this.#jobs.size > 0;
    }
    resolve(provider, env) {
      assert.equal(this.#closing, false, "client must not start credentials after close");
      assert.ok(credentialCalls.length < 16);
      const gate = credentialQueue.shift();
      assert.ok(gate, "each credential request has an explicit finite RAM gate");
      credentialCalls.push({ provider, env });
      const job = gate.promise;
      this.#jobs.add(job);
      void job.then(
        () => this.#jobs.delete(job),
        () => this.#jobs.delete(job),
      );
      return job;
    }
    getMetadata() {
      return deny();
    }
    drain() {
      this.drainCalls += 1;
      this.#closing = true;
      return (this.#drain ??= Promise.allSettled([...this.#jobs]).then(() => undefined));
    }
  }
  const boundaries = [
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
    [
      sourceUrl("discover"),
      { discoverIntoConfig: deny, ModelDiscoveryFailure: class extends Error {} },
    ],
    ["zod", { z }],
    [
      sourceUrl("config"),
      {
        loadUserConfig: async (path) => {
          assert.equal(path, configPath);
          assert.ok(reads.length < 16, "finite configuration reads");
          assert.equal(activeReads, 0, "actual client serializes config reads");
          const item = configQueue.shift();
          assert.ok(item, "every config read has an explicit RAM result");
          activeReads += 1;
          reads.push(path);
          try {
            if (item.error !== undefined) throw item.error;
            return item.gate === undefined ? item.value : await item.gate.promise;
          } finally {
            activeReads -= 1;
          }
        },
      },
    ],
    [sourceUrl("credential-manager"), { CredentialManager: RamCredentials }],
    [
      sourceUrl("anthropic"),
      {
        AnthropicMessagesAdapter: class {
          constructor() {
            deny();
          }
        },
      },
    ],
    [
      sourceUrl("chat"),
      {
        ChatCompletionsAdapter: class {
          constructor() {
            deny();
          }
        },
      },
    ],
    [
      sourceUrl("responses"),
      {
        OpenAIResponsesAdapter: class {
          constructor() {
            deny();
          }
        },
      },
    ],
    [new URL("../src/search/plan.ts", import.meta.url).href, { resolveSearchPlan: deny }],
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
    assert.ok(allowed.has(url), `Unreviewed client source: ${url}`);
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
      `export { ModelClient } from "${sourceUrl("client")}";`,
      `export { resolveCapacityConfig } from "${sourceUrl("capacity-config")}";`,
      `export { ModelFailure, ConfigError } from "${sourceUrl("types")}";`,
    ].join("\n"),
    { context, identifier: "ram:///capacity-client-entry.js", importModuleDynamically: deny },
  );
  await entry.link((specifier, parent) =>
    load(
      specifier.startsWith(".")
        ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
        : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1_000 });
  assert.equal(cache.size, sourceNames.length + boundaries.length);
  assert.equal(context.process, undefined);
  return {
    ...entry.namespace,
    client: new entry.namespace.ModelClient({
      configFile: configPath,
      authFile: authPath,
      fetchImpl: deny,
    }),
    reads,
    timers,
    credentialCalls,
    managers,
    enqueue(value) {
      configQueue.push({ value });
    },
    enqueueError(error) {
      configQueue.push({ error });
    },
    configGate() {
      const gate = deferred();
      configQueue.push({ gate });
      return gate;
    },
    credentialGate() {
      const gate = deferred();
      credentialQueue.push(gate);
      return gate;
    },
  };
}
function configured(f, { revision = 1, credential = false, reordered = false, limit = 2 } = {}) {
  const group = {
    scope: "account",
    max_concurrency: limit,
    tpm: 20,
    source_kind: "user",
    source: "Declared account capacity",
    observed_at: "2026-10-11",
  };
  const groups = reordered
    ? { h: { ...group }, g: { ...group } }
    : { g: { ...group }, h: { ...group } };
  const provider = {
    type: revision === 1 ? "openai-chat-completions" : "anthropic-messages",
    base_url:
      revision === 1
        ? reordered
          ? "https://CAPACITY.example:443/v1/"
          : "https://capacity.example/v1"
        : "https://capacity.example/v2",
    auth: credential ? "credential" : "none",
    api_key_env: reordered ? "DIFFERENT_ENV_NAME" : "RAM_CAPACITY_KEY",
    capacity_groups: reordered ? ["h", "g"] : ["g", "h"],
  };
  const providers = reordered
    ? { q: { ...provider }, p: { ...provider } }
    : { p: { ...provider }, q: { ...provider } };
  const m = {
    provider: "p",
    model: `remote-model-${revision}`,
    context_window: 8192,
    max_output_tokens: 64,
  };
  const alias = { ...m, provider: "q" };
  const models = reordered ? { alias, m } : { m, alias };
  return {
    defaultModel: "m",
    providers,
    models,
    modelCapacity: f.resolveCapacityConfig({ groups }, providers, models),
  };
}
const create = (reference, options = {}) =>
  reference.owner.createRequest(reference.binding, {
    demand: { kind: "token-free" },
    purpose: "conversation",
    ...options,
  });

test("S2 client serializes configuration selection before asynchronous credentials and preserves each captured binding", async () => {
  const f = await fixture(),
    { client } = f;
  assert.equal(client.capacityRevision, 0);
  const oldConfig = f.configGate(),
    newConfig = f.configGate();
  const oldCredential = f.credentialGate(),
    newCredential = f.credentialGate();
  const oldBind = observe(client.bind()),
    newBind = observe(client.bind());
  await flush();
  assert.equal(f.reads.length, 1);
  assert.equal(f.credentialCalls.length, 0);
  assert.equal(client.hasActiveWork, true);
  oldConfig.resolve(configured(f, { credential: true, limit: 1 }));
  await flush();
  assert.equal(f.reads.length, 2, "second config need not wait for the first credential");
  assert.equal(f.credentialCalls.length, 1);
  newConfig.resolve(configured(f, { revision: 2, credential: true, limit: 1 }));
  await flush();
  assert.equal(f.credentialCalls.length, 2);
  newCredential.resolve({ apiKey: "RAM-new-key", envNames: ["RAM_CAPACITY_KEY"] });
  await flush();
  const newer = fulfilled(newBind);
  assert.equal(oldBind.status, "pending");
  oldCredential.resolve({ apiKey: "RAM-old-key", envNames: ["RAM_CAPACITY_KEY"] });
  await flush();
  const older = fulfilled(oldBind),
    oldRef = client.capacityFor(older),
    newRef = client.capacityFor(newer);
  assert.equal(older.model, "remote-model-1");
  assert.equal(older.baseUrl, "https://capacity.example/v1");
  assert.equal(older.apiKey, "RAM-old-key");
  assert.equal(newer.model, "remote-model-2");
  assert.equal(newer.apiKey, "RAM-new-key");
  assert.equal(oldRef.owner, newRef.owner);
  assert.equal(oldRef.configRevision, 1);
  assert.equal(newRef.configRevision, 2);
  assert.equal(client.capacityRevision, 2, "late credential cannot roll configuration backward");
  const original = await oldRef.owner.acquire(create(oldRef));
  assert.equal(oldRef.owner.markSent(original), true);
  const waiting = observe(newRef.owner.acquire(create(newRef)));
  await flush();
  assert.equal(waiting.status, "pending", "old and new selections share actual capacity");
  assert.equal(oldRef.owner.finish(original), true);
  await flush();
  assert.equal(newRef.owner.refundUnsent(fulfilled(waiting)), true);
  await client.drain();
  assert.equal(client.hasActiveWork, false);
  assert.equal(f.timers.size, 0);
});

test("S2 client keeps capacity references private, preserves scope identity and does not erase debt on stable or changed product reads", async () => {
  const f = await fixture(),
    { client } = f;
  f.enqueue(configured(f));
  const bound = await client.bind(),
    ref = client.capacityFor(bound);
  assert.ok(Object.isFrozen(ref));
  assert.ok(Object.isFrozen(ref.binding));
  const scoped = client.scopeBound(bound);
  assert.notEqual(scoped, bound);
  assert.equal(client.capacityFor(scoped).owner, ref.owner);
  assert.equal(client.capacityFor(scoped).binding, ref.binding);
  assert.deepEqual(client.capacityFor(scoped).context, ref.context);
  assert.ok(Object.isFrozen(scoped));
  assert.equal(Object.getOwnPropertySymbols(scoped).length, 0);
  const serialized = JSON.parse(JSON.stringify(scoped));
  for (const key of ["capacity", "capacityOwner", "capacityBinding", "configRevision"])
    assert.equal(
      Object.hasOwn(serialized, key),
      false,
      "host capacity references are not serialized on BoundModel",
    );
  assert.throws(() => client.capacityFor({ ...bound }), f.ModelFailure);
  const original = await ref.owner.acquire(
    create(ref, { demand: { kind: "tokens", input: 8, output: 2 } }),
  );
  assert.equal(ref.owner.markSent(original), true);
  assert.equal(ref.owner.finish(original, { input: 12, output: 3 }), true);
  f.enqueue(configured(f, { reordered: true }));
  const reordered = await client.bind();
  assert.equal(
    client.capacityRevision,
    1,
    "record/reference order, endpoint spelling and credential names do not change capacity facts",
  );
  assert.equal(client.capacityFor(reordered).configRevision, 1);
  assert.equal(client.capacityFor(reordered).owner, ref.owner);
  f.enqueue(configured(f, { revision: 2 }));
  const changed = await client.bind(),
    changedRef = client.capacityFor(changed);
  assert.equal(client.capacityRevision, 2);
  assert.equal(changedRef.configRevision, 2);
  assert.equal(changedRef.owner, ref.owner);
  assert.equal(
    client.capacityFor(scoped).configRevision,
    ref.configRevision,
    "a scoped old snapshot keeps its captured revision",
  );
  const abort = new AbortController();
  const debtWait = observe(
    ref.owner.acquire(
      create(changedRef, {
        demand: { kind: "tokens", input: 6, output: 0 },
        signal: abort.signal,
      }),
    ),
  );
  await flush();
  assert.equal(
    debtWait.status,
    "pending",
    "actual previous 15-token debt survives both config reads",
  );
  abort.abort();
  await flush();
  failure(debtWait, f.ModelFailure, "TIMEOUT");
  await client.drain();
  assert.equal(client.hasActiveWork, false);
  assert.equal(f.timers.size, 0);
});

test("S2 client recovers its serial configuration tail after failed reads without applying partial versions", async () => {
  const f = await fixture(),
    { client } = f;
  f.enqueueError(new f.ConfigError("RAM invalid configuration"));
  const first = observe(client.bind());
  await flush();
  failure(first, f.ConfigError);
  assert.equal(client.capacityRevision, 0);
  assert.equal(client.hasActiveWork, false);
  f.enqueue(configured(f));
  const original = await client.bind();
  assert.equal(client.capacityRevision, 1);
  f.enqueueError(new f.ConfigError("RAM unreadable next configuration"));
  const failed = observe(client.readHuntCheckConfig());
  await flush();
  failure(failed, f.ConfigError);
  assert.equal(client.capacityRevision, 1);
  f.enqueue(configured(f, { revision: 2 }));
  const recovered = await client.bind();
  assert.equal(recovered.model, "remote-model-2");
  assert.equal(client.capacityRevision, 2);
  assert.equal(client.capacityFor(original).owner, client.capacityFor(recovered).owner);
  assert.equal(f.reads.length, 4);
  await client.drain();
  assert.equal(client.hasActiveWork, false);
});

test("S2 client close rejects late bindings and drains original config, credential and sent capacity work together", async () => {
  const f = await fixture(),
    { client } = f;
  f.enqueue(configured(f));
  const original = await client.bind(),
    ref = client.capacityFor(original);
  const physical = await ref.owner.acquire(create(ref));
  assert.equal(ref.owner.markSent(physical), true);
  f.enqueue(configured(f, { credential: true }));
  const credential = f.credentialGate();
  const lateCredential = observe(client.bind());
  await flush();
  assert.equal(f.credentialCalls.length, 1);
  const pendingConfig = f.configGate();
  const lateConfig = observe(client.bind());
  await flush();
  assert.equal(f.reads.length, 3);
  assert.equal(client.hasActiveWork, true);
  client.close();
  client.close();
  const draining = client.drain(),
    drain = observe(draining);
  assert.equal(client.drain(), draining, "drain retains its original completion promise");
  assert.equal(physical.signal.aborted, true);
  assert.equal(
    client.capacityFor(original),
    ref,
    "closing physical owner still finds its original reference",
  );
  pendingConfig.resolve(configured(f, { revision: 2 }));
  await flush();
  failure(lateConfig, f.ModelFailure, "INVALID");
  assert.equal(client.capacityRevision, 1, "late config cannot apply after close");
  assert.equal(drain.status, "pending");
  credential.resolve({ apiKey: "RAM-late-key", envNames: ["RAM_CAPACITY_KEY"] });
  await flush();
  failure(lateCredential, f.ModelFailure, "INVALID");
  assert.equal(
    drain.status,
    "pending",
    "settled config and credential do not release the sent response",
  );
  assert.equal(client.hasActiveWork, true);
  const afterClose = observe(client.bind());
  await flush();
  failure(afterClose, f.ModelFailure, "INVALID");
  assert.throws(() => client.resolveCredential("p"), f.ModelFailure);
  assert.equal(f.reads.length, 3);
  assert.equal(f.credentialCalls.length, 1);
  assert.equal(ref.owner.finish(physical), true);
  await draining;
  fulfilled(drain);
  assert.equal(client.hasActiveWork, false);
  assert.equal(f.managers[0].drainCalls, 1);
  assert.equal(f.timers.size, 0);
});
