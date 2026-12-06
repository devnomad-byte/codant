// DDD18 S1: current whole client/search/binding and actual capacity; finite RAM IO ports.
// Run only after ROOT same-SHA SOURCE/SAFE, with --experimental-vm-modules.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import nodeTest, { afterEach } from "node:test";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const core = new URL("../../packages/core/src/", import.meta.url);
const require = createRequire(new URL("../package.json", core));
const ts = require("typescript"),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const sourceNames = [
  "model/types",
  "search/plan",
  "search/kimi-input",
  "model/client",
  "model/bound-construction",
  "model/model-endpoint",
  "model/model-budget-context",
  "model/draft",
  "model/capacity-config",
  "model/capacity-owner",
  "model/capacity-registry",
  "model/capacity-window",
  "model/capacity-adaptive",
  "model/capacity-body",
  "model/capacity-state",
  "model/capacity-probe",
  "model/capacity-view",
  "model/request-log-observer",
  "model/request-log",
  "model/usage-tokens",
  "model/budget-usage",
  "model/capacity-request-state",
];
const moduleUrl = (name) => new URL(name + ".ts", core).href;
const sourceCode = new Map();
for (const name of sourceNames) {
  const url = moduleUrl(name);
  const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
    fileName: fileURLToPath(url),
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal(
    result.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error).length ?? 0,
    0,
    "Syntax diagnostics in " + name,
  );
  sourceCode.set(url, result.outputText);
}
const fixtures = new Set(),
  retainedGraphs = new Set();
let retained, current;
function test(title, callback) {
  return nodeTest(title, async () => {
    if (retained !== undefined) throw retained;
    const selected = [];
    current = selected;
    const original = callback();
    assert.equal(selected.length, 1, "one independent VM per original callback");
    const h = selected[0];
    await h.own(original, "original callback");
    // Only after every original business assertion passes may exact known negatives be acknowledged.
    const rejected = h.jobs.filter((job) => job.failure !== undefined);
    const search = rejected.filter((job) => job.label === "resolveWebSearch");
    assert.equal(search.length, h.clients.length === 1 ? 1 : h.clients.length === 2 ? 4 : 0);
    for (const job of rejected) {
      const reason = job.failure.reason;
      if (job.label === "resolveWebSearch") assert.ok(isInvalid(h, reason));
      else {
        assert.ok(job.label === "bind" || job.label === "loadUserConfig");
        assert.notEqual(h.state.readFailure, undefined);
        assert.equal(reason, h.state.readFailure);
      }
      assert.equal(job.done, true);
      h.expected.set(job.original, reason);
    }
    assert.equal(rejected.length, search.length + (h.clients.length === 2 ? 2 : 0));
    h.businessConfirmed = true;
    current = undefined;
  });
}
function idle(h) {
  assert.equal(h.businessConfirmed, true, "failed callback retains its original graph");
  assert.deepEqual(h.denied, []);
  assert.equal(h.timers.size, 0);
  for (const job of h.jobs) {
    assert.equal(job.done, true, "unconfirmed original " + job.label);
    if (job.failure !== undefined) {
      assert.equal(h.expected.has(job.original), true, "unacknowledged original " + job.label);
      assert.equal(h.expected.get(job.original), job.failure.reason);
    }
  }
  for (const manager of h.managers) assert.equal(manager.hasActiveWork, false);
  for (const client of h.clients) {
    assert.equal(client.hasActiveWork, false);
    const snapshot = client.capacitySnapshot();
    assert.equal(snapshot.requests.length, 0);
    assert.equal(snapshot.bodies.count, 0);
    assert.equal(snapshot.bodies.bytes, 0);
    for (const group of snapshot.groups)
      for (const count of Object.values(group.counts)) assert.equal(count, 0);
  }
  for (const { reference } of h.bounds) assert.equal(reference.owner.hasActiveWork, false);
}
afterEach(async () => {
  if (retained !== undefined) throw retained;
  try {
    for (const h of fixtures) idle(h);
    for (const h of fixtures) {
      for (const client of h.clients) {
        client.close();
        await client.drain();
        assert.equal(client.capacitySnapshot().status, "closed");
      }
      await undefined; // Let settlement-only observation tails record the original drain.
      idle(h);
      assert.equal(
        h.managers.every((manager) => manager.drainCalls === 1),
        true,
      );
    }
    fixtures.clear();
  } catch (cause) {
    retainedGraphs.add({ fixtures: [...fixtures], cause });
    retained = cause;
    throw cause;
  }
});

const enabledSearch = {
  enabled: true,
  mode: "auto",
  engine: "auto",
  max_uses: 8,
  context_size: "medium",
  count: 5,
  recency: "noLimit",
  content_size: "medium",
  allowed_domains: [],
  blocked_domains: [],
};
const nativeInput = {
  wire: "openai-chat-completions",
  provider: "untrusted-name",
  baseUrl: "https://open.bigmodel.cn/api/paas/v4",
  webSearch: enabledSearch,
};

function closedModules(config) {
  if (retained !== undefined) throw retained;
  const state = { config, configReads: 0, authReads: 0, adapterCalls: 0, readFailure: undefined };
  const h = {
    state,
    jobs: [],
    expected: new Map(),
    clients: [],
    managers: [],
    bounds: [],
    denied: [],
    timers: new Map(),
    businessConfirmed: false,
  };
  fixtures.add(h);
  assert.ok(current, "fixture belongs to one original callback");
  current.push(h);
  const deny = () => {
    const cause = new Error("S1 unreviewed dependency, IO, discovery or model work forbidden");
    h.denied.push(cause);
    throw cause;
  };
  h.own = (original, label) => {
    const job = { original, label, done: false, failure: undefined };
    h.jobs.push(job);
    const observer = original.then(
      () => {
        job.done = true;
      },
      (reason) => {
        job.done = true;
        job.failure = { reason };
      },
    );
    const view = {
      original: observer,
      label: label + " observer",
      done: false,
      failure: undefined,
    };
    h.jobs.push(view);
    void observer.then(
      () => {
        view.done = true;
      },
      (reason) => {
        view.done = true;
        view.failure = { reason };
      },
    );
    return original;
  };
  const own = h.own;
  const context = createContext(
    {
      URL,
      Error,
      TypeError,
      RangeError,
      structuredClone,
      Buffer,
      TextEncoder,
      AbortController,
      AbortSignal: Object.freeze({ any: AbortSignal.any, timeout: deny }),
      DOMException,
      queueMicrotask,
      performance: Object.freeze({ now: () => 0 }),
      fetch: deny,
      setInterval: deny,
      clearInterval: deny,
      setTimeout(callback, delay) {
        assert.ok(Number.isFinite(delay) && delay >= 0 && h.timers.size < 16);
        const timer = Object.freeze({ callback, delay });
        h.timers.set(timer, timer);
        return timer;
      },
      clearTimeout(timer) {
        assert.equal(h.timers.delete(timer), true, "only an actual owned RAM timer may cancel");
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  h.context = context;
  const modules = new Map();
  for (const [identifier, code] of sourceCode)
    modules.set(
      identifier,
      new SourceTextModule(code, {
        context,
        identifier,
        importModuleDynamically: deny,
      }),
    );
  h.modules = modules;
  class RamCredentials {
    jobs = new Set();
    closing = false;
    completion;
    drainCalls = 0;
    constructor(options) {
      assert.equal(Object.keys(options).length, 0);
      assert.ok(h.managers.length < 2);
      h.managers.push(this);
    }
    get hasActiveWork() {
      return this.jobs.size !== 0;
    }
    resolve() {
      assert.equal(this.closing, false);
      assert.ok(state.authReads < 8);
      state.authReads += 1;
      const original = own(
        Promise.resolve({ apiKey: "memory-only-credential", envNames: [] }),
        "credentials resolve",
      );
      this.jobs.add(original);
      own(
        original.then(
          () => {
            this.jobs.delete(original);
          },
          () => {
            this.jobs.delete(original);
          },
        ),
        "credentials settlement",
      );
      return original;
    }
    getMetadata = deny;
    login = deny;
    drain() {
      assert.equal(this.hasActiveWork, false);
      this.closing = true;
      this.drainCalls += 1;
      return (this.completion ??= own(Promise.resolve(), "credentials drain"));
    }
  }
  const boundaries = [
    ["node:crypto", { createHash, randomUUID: deny }],
    ["node:util", { types }],
    ["node:fs/promises", { open: deny, rename: deny }],
    ["zod", { z }],
    [
      moduleUrl("model/config"),
      {
        loadUserConfig: (file) => {
          assert.equal(file, undefined);
          assert.ok(state.configReads < 8);
          state.configReads += 1;
          return own(
            state.readFailure === undefined
              ? Promise.resolve(state.config)
              : Promise.reject(state.readFailure),
            "loadUserConfig",
          );
        },
        modelTableSchema: Object.freeze({ parse: deny }),
        providerTableSchema: Object.freeze({ parse: deny }),
      },
    ],
    [moduleUrl("model/credential-manager"), { CredentialManager: RamCredentials }],
    [moduleUrl("model/discover"), { discoverIntoConfig: deny, ModelDiscoveryFailure: deny }],
    [moduleUrl("model/discover-service"), { discoverModelIds: deny, ModelDiscoveryFailure: deny }],
    [moduleUrl("model/smoke"), { runSmoke: deny }],
  ];
  for (const [name, exported] of [
    ["anthropic", "AnthropicMessagesAdapter"],
    ["chat", "ChatCompletionsAdapter"],
    ["responses", "OpenAIResponsesAdapter"],
  ])
    boundaries.push([
      moduleUrl("model/" + name),
      {
        // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Constructor sentinel rejects every wire execution.
        [exported]: class {
          constructor() {
            state.adapterCalls += 1;
            deny();
          }
        },
      },
    ]);
  for (const [identifier, values] of boundaries)
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [name, value] of Object.entries(values)) this.setExport(name, value);
        },
        { context, identifier },
      ),
    );
  return own(
    (async () => {
      const client = modules.get(moduleUrl("model/client"));
      await own(
        client.link((specifier, referencing) => {
          const identifier = specifier.startsWith(".")
            ? new URL(specifier, referencing.identifier).href.replace(/\.js$/, ".ts")
            : specifier;
          const dependency = modules.get(identifier);
          if (!dependency) return deny();
          return dependency;
        }),
        "VM link",
      );
      await own(client.evaluate(), "VM evaluate");
      const Actual = client.namespace.ModelClient;
      h.ModelFailure = modules.get(moduleUrl("model/types")).namespace.ModelFailure;
      h.resolve = modules.get(moduleUrl("search/plan")).namespace.resolveSearchPlan;
      for (const name of ["bind", "resolveWebSearch", "resolveCredential", "drain"]) {
        const actual = Actual.prototype[name];
        Actual.prototype[name] = function (...args) {
          const original = own(Reflect.apply(actual, this, args), name);
          if (name === "bind")
            own(
              original.then(
                (bound) => {
                  h.bounds.push({ client: this, bound, reference: this.capacityFor(bound) });
                },
                () => undefined,
              ),
              "original bound reference",
            );
          return original;
        };
      }
      const Drafts = modules.get(moduleUrl("model/draft")).namespace.ModelDrafts;
      const actualDraftDrain = Drafts.prototype.drain;
      Drafts.prototype.drain = function (...args) {
        return own(Reflect.apply(actualDraftDrain, this, args), "original draft drain");
      };
      h.ModelClient = new Proxy(Actual, {
        construct(target, args, newTarget) {
          assert.ok(h.clients.length < 2);
          const original = Reflect.construct(target, args, newTarget);
          h.clients.push(original);
          own(original.ready(), "original client ready");
          return original;
        },
      });
      return h;
    })(),
    "fixture setup",
  );
}

function isInvalid(h, error) {
  return (
    error instanceof h.ModelFailure && error.code === "INVALID" && /web_search/.test(error.message)
  );
}
function expectInvalid(h, operation, label) {
  let failure;
  assert.throws(
    operation,
    (error) => {
      failure = error;
      return isInvalid(h, error);
    },
    label,
  );
  return failure;
}

test("S1: closing switches precede capability and endpoint validation", async () => {
  const h = await closedModules();
  const unusable = { ...nativeInput, baseUrl: "not a URL", capabilities: [] };
  for (const input of [
    { ...unusable, webSearch: undefined },
    { ...unusable, webSearch: { ...enabledSearch, enabled: false, engine: "pro" } },
    { ...unusable, modelWebSearch: false },
    { ...unusable, modelWebSearch: true, webSearch: { ...enabledSearch, mode: "off" } },
  ]) {
    assert.equal(h.resolve(input).mode, "none");
  }
  for (const capabilities of [[], ["tool_use", "streaming"]]) {
    expectInvalid(h, () => h.resolve({ ...nativeInput, capabilities }));
    expectInvalid(h, () =>
      h.resolve({
        ...nativeInput,
        capabilities,
        modelWebSearch: true,
        webSearch: { ...enabledSearch, enabled: false },
      }),
    );
  }
  assert.equal(
    h.resolve({ ...nativeInput, modelWebSearch: true, webSearch: undefined }).mode,
    "hosted",
  );
  assert.equal(h.resolve({ ...nativeInput, capabilities: ["web_search"] }).mode, "hosted");
  assert.equal(h.state.configReads, 0);
  assert.equal(h.state.adapterCalls, 0);
});

test("S1: exact native endpoints determine dialect without trusting provider names", async () => {
  const h = await closedModules();
  const endpoints = [
    ["https://api.openai.com/v1", "openai-responses", "moonshot", "openai"],
    ["https://api.anthropic.com", "anthropic-messages", "openai", "anthropic"],
    ["https://api.anthropic.com/v1/", "anthropic-messages", "moonshot", "anthropic"],
    ["https://open.bigmodel.cn/api/paas/v4", "openai-chat-completions", "moonshot", "zhipu"],
    ["https://api.z.ai/api/paas/v4", "openai-chat-completions", "moonshot", "zhipu"],
    ["https://api.moonshot.ai/v1", "openai-chat-completions", "bigmodel", "kimi"],
    ["https://api.moonshot.cn/v1", "openai-chat-completions", "bigmodel", "kimi"],
    ["https://API.OPENAI.COM.:443/v1///", "openai-responses", "bigmodel", "openai"],
  ];
  for (const [baseUrl, wire, provider, vendor] of endpoints) {
    const plan = h.resolve({ ...nativeInput, baseUrl, wire, provider });
    assert.equal(plan.mode, vendor === "kimi" ? "client-kimi" : "hosted", baseUrl);
    if (vendor === "kimi") {
      assert.equal(plan.tier, "basic");
      assert.equal(plan.tool.name, "web_search");
    } else assert.equal(plan.tool.vendor, vendor);
  }
  assert.equal(h.state.adapterCalls, 0);
});

test("S1: invalid, disguised and mismatched URLs fail without echoing supplied URLs", async () => {
  const h = await closedModules();
  const urls = [
    ["not a URL", "openai-chat-completions"],
    ["file:///api.moonshot.ai/v1", "openai-chat-completions"],
    ["https://fixture-user:fixture-secret@api.moonshot.ai/v1", "openai-chat-completions"],
    ["https://api.moonshot.ai/v1?token=fixture-secret", "openai-chat-completions"],
    ["https://api.moonshot.ai/v1#fixture-secret", "openai-chat-completions"],
    ["https://api.moonshot.ai/v1?", "openai-chat-completions"],
    ["https://api.moonshot.ai/v1#", "openai-chat-completions"],
    ["http://api.moonshot.ai/v1", "openai-chat-completions"],
    ["https://api.moonshot.ai:8443/v1", "openai-chat-completions"],
    ["https://api.moonshot.ai/v1/extra", "openai-chat-completions"],
    ["https://api.openai.com/v1", "openai-chat-completions"],
    ["https://api.moonshot.ai/v1", "openai-responses"],
    ["https://api.anthropic.com/extra", "anthropic-messages"],
    ["https://api.moonshot.ai.invalid/v1", "openai-chat-completions"],
    ["https://api.moonshot.ai@compatible.invalid/v1", "openai-chat-completions"],
    ["https://compatible.invalid/moonshot", "openai-chat-completions"],
    ["https://compatible.invalid/v1?provider=bigmodel.cn", "openai-chat-completions"],
  ];
  for (const [baseUrl, wire] of urls) {
    const failure = expectInvalid(
      h,
      () =>
        h.resolve({
          ...nativeInput,
          baseUrl,
          wire,
          provider: "moonshot",
          capabilities: ["web_search"],
        }),
      baseUrl,
    );
    assert.equal(failure.message.includes(baseUrl), false);
    assert.equal(failure.message.includes("fixture-secret"), false);
  }
  assert.equal(h.state.adapterCalls, 0);
});

test("S1: custom hosted endpoints require explicit search capability and a compatible shape", async () => {
  const h = await closedModules();
  for (const [wire, vendor] of [
    ["openai-responses", "openai"],
    ["anthropic-messages", "anthropic"],
  ]) {
    for (const baseUrl of [
      "http://127.0.0.1:8123/custom/api",
      "https://compatible.invalid:8443/proxy/v2",
    ]) {
      const input = { ...nativeInput, wire, baseUrl, provider: "moonshot" };
      for (const capabilities of [undefined, [], ["tool_use"]]) {
        expectInvalid(h, () => h.resolve({ ...input, capabilities }));
      }
      const plan = h.resolve({ ...input, capabilities: ["web_search"] });
      assert.equal(plan.mode, "hosted");
      assert.equal(plan.tool.vendor, vendor);
      expectInvalid(h, () =>
        h.resolve({
          ...input,
          capabilities: ["web_search"],
          webSearch: { ...enabledSearch, mode: "client" },
        }),
      );
    }
  }
  expectInvalid(h, () =>
    h.resolve({
      ...nativeInput,
      baseUrl: "https://compatible.invalid/v1",
      provider: "moonshot",
      capabilities: ["web_search"],
    }),
  );
  expectInvalid(h, () =>
    h.resolve({
      ...nativeInput,
      baseUrl: "https://api.moonshot.ai/v1",
      webSearch: { ...enabledSearch, mode: "hosted" },
    }),
  );
  expectInvalid(h, () =>
    h.resolve({ ...nativeInput, webSearch: { ...enabledSearch, mode: "client" } }),
  );
  expectInvalid(h, () =>
    h.resolve({ ...nativeInput, webSearch: { ...enabledSearch, engine: "pro" } }),
  );
  assert.equal(h.state.adapterCalls, 0);
});

test("S1: real bind keeps a deep search snapshot while later binds see current config", async () => {
  const initial = {
    defaultModel: "one",
    providers: { p: { type: "openai-responses", base_url: "https://api.openai.com/v1" } },
    models: { one: { provider: "p", model: "fixture-model", capabilities: ["web_search"] } },
    webSearch: {
      ...structuredClone(enabledSearch),
      allowed_domains: ["initial.example"],
      blocked_domains: ["blocked.example"],
      user_location: { country: "CN", city: "Initial" },
    },
  };
  const h = await closedModules(initial);
  const client = new h.ModelClient();
  const old = await client.bind("one");
  assert.equal(Object.isFrozen(old), true);
  assert.equal(Object.isFrozen(old.retry), true);
  assert.throws(() => {
    old.baseUrl = "https://changed.invalid";
  }, TypeError);
  assert.throws(() => {
    old.retry.maxRetries = 99;
  }, TypeError);
  initial.providers.p.base_url = "https://changed.invalid";
  initial.models.one.capabilities[0] = "tool_use";
  initial.models.one.web_search = false;
  initial.webSearch.enabled = false;
  initial.webSearch.allowed_domains[0] = "changed.example";
  initial.webSearch.blocked_domains[0] = "changed-block.example";
  initial.webSearch.user_location.city = "Changed";
  const oldPlan = await client.resolveWebSearch(old);
  assert.equal(oldPlan.mode, "hosted");
  assert.equal(oldPlan.tool.vendor, "openai");
  assert.equal(oldPlan.tool.settings.allowedDomains[0], "initial.example");
  assert.equal(oldPlan.tool.settings.blockedDomains[0], "blocked.example");
  assert.equal(oldPlan.tool.settings.userLocation.city, "Initial");
  oldPlan.tool.settings.allowedDomains[0] = "returned.example";
  oldPlan.tool.settings.blockedDomains[0] = "returned-block.example";
  oldPlan.tool.settings.userLocation.city = "Returned";
  const repeated = await client.resolveWebSearch(old);
  assert.equal(repeated.tool.settings.allowedDomains[0], "initial.example");
  assert.equal(repeated.tool.settings.blockedDomains[0], "blocked.example");
  assert.equal(repeated.tool.settings.userLocation.city, "Initial");
  assert.equal(old.baseUrl, "https://api.openai.com/v1");
  assert.equal(h.state.configReads, 1);
  assert.equal(h.state.authReads, 1);
  h.state.config = {
    defaultModel: "one",
    providers: { p: { type: "openai-chat-completions", base_url: "https://api.moonshot.cn/v1" } },
    models: { one: { provider: "p", model: "next-fixture-model", capabilities: ["web_search"] } },
    webSearch: { ...structuredClone(enabledSearch), engine: "pro", count: 7 },
  };
  const next = await client.bind("one");
  const nextPlan = await client.resolveWebSearch(next);
  assert.equal(nextPlan.mode, "client-kimi");
  assert.equal(nextPlan.tier, "pro");
  assert.equal(nextPlan.limit, 7);
  assert.equal(next.model, "next-fixture-model");
  assert.equal((await client.resolveWebSearch(old)).tool.vendor, "openai");
  h.state.config.models.one.capabilities = [];
  const excluded = await client.bind("one");
  await assert.rejects(
    () => client.resolveWebSearch(excluded),
    (error) => isInvalid(h, error),
  );
  assert.equal((await client.resolveWebSearch(next)).tier, "pro");
  assert.equal(h.state.configReads, 3);
  assert.equal(h.state.authReads, 3);
  assert.equal(h.state.adapterCalls, 0);
});

test("S1: bound ownership is per client and existing snapshots survive later read failure", async () => {
  const config = {
    defaultModel: "one",
    providers: { p: { type: "openai-responses", base_url: "https://api.openai.com/v1" } },
    models: { one: { provider: "p", model: "fixture-model", capabilities: ["web_search"] } },
    webSearch: structuredClone(enabledSearch),
  };
  const h = await closedModules(config);
  const client = new h.ModelClient();
  const peer = new h.ModelClient();
  const own = await client.bind("one");
  const foreign = await peer.bind("one");
  for (const candidate of [{ ...own }, structuredClone(own), foreign]) {
    await assert.rejects(
      () => client.resolveWebSearch(candidate),
      (error) => isInvalid(h, error),
    );
  }
  await assert.rejects(
    () => peer.resolveWebSearch(own),
    (error) => isInvalid(h, error),
  );
  assert.equal(h.state.configReads, 2);
  h.state.readFailure = new Error("Controlled config revision unavailable");
  assert.equal((await client.resolveWebSearch(own)).tool.vendor, "openai");
  assert.equal(h.state.configReads, 2);
  await assert.rejects(
    () => client.bind("one"),
    (error) => error === h.state.readFailure,
  );
  assert.equal((await client.resolveWebSearch(own)).tool.vendor, "openai");
  assert.equal(h.state.configReads, 3);
  assert.equal(h.state.authReads, 2);
  assert.equal(h.state.adapterCalls, 0);
});
