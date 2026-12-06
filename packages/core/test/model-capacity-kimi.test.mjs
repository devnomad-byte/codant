// DDD34 S4b: actual Worker search dispatch, Kimi, shared ModelClient/owner and HTTP.
// Three new groups only; finite RAM response/lifetime/host-authority ports. All other
// IO/actions denied. No daemon, provider, native filesystem, process or cleanup.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { types } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  { RE2JS } = require("re2js"),
  ts = require("typescript"),
  { z } = require("zod"),
  { createParser } = require("eventsource-parser");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
assert.equal(require("eventsource-parser/package.json").version, "4.1.1");
assert.equal(
  JSON.parse(
    readFileSync(path.resolve(path.dirname(require.resolve("re2js")), "../package.json"), "utf8"),
  ).version,
  "2.8.6",
);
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
  "search/plan",
  "search/kimi-input",
  "search/kimi",
  "search/kimi-request",
  "ant/worker-tool-execution",
  "ant/worker-tool-observations",
  "ant/worker-hook-payload",
  "ant/worker-read-only",
  "ant/worker-role",
  "ant/model-step",
  "ant/permission",
  "ant/caste",
  "ant/memory-tools",
  "ant/context-budget",
  "hooks",
  "hook-config",
  "bus/signals",
  "model/capacity-probe",
  "model/capacity-view",
  "ant/collaboration",
  "ant/desktop-tools",
  "model/request-log-observer",
  "model/capacity-request-state",
  "context/collaboration-tool-schema",
  "desktop/action-schema",
  "desktop/tool-receipt",
  "model/request-log",
  "model/usage-tokens",
  "desktop/action-protocol",
  "desktop/grant-schema",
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
    assert.fail("S4b attempted unreviewed import, native IO or unconfigured model work");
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
    [
      sourceUrl("model/discover"),
      { discoverIntoConfig: deny, ModelDiscoveryFailure: class extends Error {} },
    ],
    ["zod", { z }],
    ["re2js", { RE2JS }],
    ["eventsource-parser", { createParser }],
    ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
    ["node:timers/promises", { setTimeout: ram.delay }],
    [
      sourceUrl("model/config"),
      {
        loadProjectConfig: deny,
        loadUserConfig: async (path) => {
          assert.equal(path, "/RAM/capacity-kimi/config.toml");
          assert.ok(++reads <= 24);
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
    ...hostBoundaries({ deny }),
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
    assert.ok(allowed.has(url), `Unreviewed S4b source: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2023,
        },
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
      `export { executeKimiWebSearch } from "${sourceUrl("search/kimi")}";`,
      `export { WorkerToolExecution } from "${sourceUrl("ant/worker-tool-execution")}";`,
      `export { DEFAULT_WEB_SEARCH } from "${sourceUrl("search/plan")}";`,
      "Math.random = () => 0.5;",
    ].join("\n"),
    {
      context,
      identifier: "ram:///capacity-kimi-entry.js",
      importModuleDynamically: deny,
    },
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
        base_url: "https://api.moonshot.ai/v1",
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
        context_window: 32768,
        max_output_tokens: 16,
      },
    ]),
  );
  const baseGroup = {
    scope: "account",
    max_concurrency: 1,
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
      webSearch: {
        ...entry.namespace.DEFAULT_WEB_SEARCH,
        enabled: true,
        engine: "basic",
        count: 2,
      },
      projectDoc: { rootMarkers: [], fallbackFilenames: [] },
      providers: structuredClone(providers),
      models: structuredClone(models),
      modelCapacity: entry.namespace.resolveCapacityConfig(
        {
          max_pending: 8,
          max_pending_per_principal: 1,
          ...configPatch,
          groups,
        },
        providers,
        models,
      ),
    };
  };
  configure();
  const client = new entry.namespace.ModelClient({
    configFile: "/RAM/capacity-kimi/config.toml",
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
    async bind(alias = "chat", scope, context) {
      const bound = await client.bind(alias, scope, context);
      return {
        bound,
        adapter: client.adapterFor(bound),
        reference: client.capacityFor(bound),
      };
    },
  };
}

function hostBoundaries({ deny }) {
  let ids = 0;
  const port = (name, values) => [sourceUrl(name), values];
  const notSkill = (name) => {
    assert.equal(name, "web_search");
    return false;
  };
  return [
    ["node:path", { ...path }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(++ids <= 64);
          return `00000000-0000-4000-8000-${String(ids).padStart(12, "0")}`;
        },
      },
    ],
    ["node:fs/promises", { open: deny, rename: deny }],
    port("ant/delegate", {
      DelegateCancellationReceipt: class extends Error {},
      delegateToolSpecs: deny,
      executeDelegateTool: deny,
    }),
    port("ant/file-action", { executeFileActionResult: deny }),
    port("ant/command-action", { executeCommandActionResult: deny }),
    port("ant/mcp-action", {
      executeMcpActionResult: deny,
      preflightMcpAction: deny,
    }),
    port("ant/worker-hook-execution", { executeWorkerHook: deny }),
    port("ant/session-init-owner", {
      sessionInitialization: (execution) => {
        assert.equal(execution, undefined);
        return undefined;
      },
    }),
    port("ant/tools", { executeScoutTool: deny }),
    port("ant/tool-step", { toolReadObserverFailure: deny }),
    port("ant/safe-command", { isSafeCommand: deny }),
    port("ant/web-fetch", { webFetchTarget: deny }),
    port("ant/web-fetch-action", { executeWebFetchAction: deny }),
    port("ant/git-tools", { gitToolSpecs: deny, executeGitTool: deny }),
    port("ant/worker-tool-specs", { workerToolSpecs: deny }),
    port("ant/patch-format", { parsePatch: deny }),
    port("ant/plan-updates", {
      PlanUpdates: class {
        update() {
          return deny();
        }
      },
    }),
    // Search is the only admitted tool name. No Skills implementation or authorization is claimed.
    port("skills/skill-tools", { isSkillTool: notSkill }),
    port("skills/package-tools", { isSkillPackageTool: notSkill }),
    port("ant/skill-package-action", {
      executeSkillPackageAction: deny,
      preflightSkillPackageAction: deny,
    }),
    port("memory/store", { projectScope: deny }),
  ];
}

const request = () => ({
  messages: [{ role: "user", content: "Reply OK." }],
  tools: [],
});
const modelPayload = (text = "OK") => ({
  choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage: { prompt_tokens: 4, completion_tokens: 2 },
});
const modelResponse = (text) => new Response(JSON.stringify(modelPayload(text)));
const searchPayload = {
  search_results: [
    {
      url: "https://docs.example.test/search",
      title: "A result",
      snippet: "A bounded search result.",
    },
  ],
};
const searchResponse = () => new Response(JSON.stringify(searchPayload));
async function until(predicate) {
  for (let turn = 0; turn < 20 && !predicate(); turn += 1) await flush();
  assert.ok(predicate(), "bounded RAM stage must be reached");
}
const settled = (...results) => until(() => results.every((result) => result.status !== "pending"));
const searchCalls = (f) => f.calls.filter((call) => call.input.endsWith("/tools/search"));
const searchError = (result) => {
  assert.equal(result.isError, true);
  assert.match(result.output, /错误/);
};
function responsePort({
  status = 200,
  headers = {},
  steps = [],
  cancelWait,
  cancelFailure,
  closeFailure,
} = {}) {
  assert.ok(steps.length <= 4);
  const state = {
    reads: 0,
    readerCancels: 0,
    bodyCancels: 0,
    closes: 0,
    acquired: false,
  };
  const cancel = () =>
    cancelFailure ? Promise.reject(cancelFailure) : (cancelWait?.promise ?? Promise.resolve());
  const reader = {
    read() {
      assert.ok(state.acquired && ++state.reads <= 6);
      return Promise.resolve(steps.shift() ?? { done: true });
    },
    cancel() {
      assert.ok(++state.readerCancels <= 1);
      return cancel();
    },
    releaseLock() {
      assert.equal(++state.closes, 1);
      if (closeFailure) throw closeFailure;
    },
  };
  return {
    state,
    response: {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers(headers),
      body: {
        getReader() {
          assert.equal(state.acquired, false);
          state.acquired = true;
          return reader;
        },
        cancel() {
          assert.equal(state.acquired, false);
          assert.equal(++state.bodyCancels, 1);
          return cancel();
        },
      },
    },
  };
}
function modelGate() {
  let controller;
  return {
    response: new Response(
      new ReadableStream({
        start(value) {
          controller = value;
          controller.enqueue(encoder.encode(JSON.stringify(modelPayload("held"))));
        },
        cancel() {
          assert.fail("Held model must end through original RAM EOF");
        },
      }),
    ),
    release() {
      controller.close();
    },
  };
}
async function holdModel(f) {
  const selected = await f.bind("chat", undefined, { purpose: "probe" });
  const gate = modelGate();
  f.replies.push(gate.response);
  const result = observe(selected.adapter.complete(selected.bound, request()));
  await until(() => f.calls.length === 1);
  assert.equal(result.status, "pending");
  return { ...gate, result };
}
async function drained(f) {
  await f.client.drain();
  assert.equal(f.client.hasActiveWork, false);
  assert.equal(f.ram.timers.size, 0);
  assert.equal(f.replies.length, 0);
}
function scope(onReserve = () => undefined) {
  const facts = [];
  let reservations = 0;
  return {
    facts,
    get reservations() {
      return reservations;
    },
    value: Object.freeze({
      rootId: "root-search",
      taskId: "task-search",
      purpose: "message",
      reserve() {
        assert.fail("Kimi must use the original search reservation method");
      },
      reserveSearch(bound) {
        assert.ok(++reservations <= 4);
        onReserve(bound, reservations);
        let finished = false;
        return {
          id: `search-ticket-${reservations}`,
          settle() {
            assert.fail("Search token usage is unknown, never a fabricated zero");
          },
          unknown(reason, raw) {
            assert.equal(finished, false);
            finished = true;
            facts.push({ reason, raw });
          },
        };
      },
    }),
  };
}
async function worker(f, budget, signal) {
  const selected = await f.bind("chat", budget?.value, {
    purpose: "conversation",
    rootTaskId: "root-search",
    taskId: "task-search",
    sessionId: "session-search",
  });
  const plan = await f.client.resolveWebSearch(selected.bound);
  assert.equal(plan.mode, "client-kimi");
  const deny = () => assert.fail("S4b unexpected host IO or tool dispatch");
  const lost = new Error("Original RAM execution was revoked");
  const state = {
    live: true,
    approvals: 0,
    checks: 0,
    activities: 0,
    readonly: 0,
  };
  const assertCurrent = () => {
    assert.ok(++state.checks <= 128);
    if (!state.live) throw lost;
  };
  const deps = {
    modelClient: f.client,
    caste: "worker",
    id: "worker-search",
    workspaceRoot: path.resolve("/RAM/search"),
    bus: {
      assertExecution(taskId, id, generation) {
        assert.deepEqual([taskId, id, generation], ["task-search", "worker-search", 1]);
        assertCurrent();
      },
    },
    assertCurrent,
    readScope: {},
    readResources: { assertSettled() {}, capture: deny },
    authority: {
      beginToolActivity(taskId, generation) {
        assert.deepEqual([taskId, generation], ["task-search", 1]);
        return ++state.activities;
      },
      recordSafeActivity(taskId, generation, activity, type) {
        assert.deepEqual([taskId, generation, activity, type], ["task-search", 1, 1, "read-only"]);
        state.readonly++;
      },
    },
    signal,
    sessionApproved: new Set(),
    approvalHandler: async ({ tool }) => {
      assert.equal(tool, "web_search");
      state.approvals++;
      return "approved";
    },
    searchFetch: f.fetchImpl,
    readFileState: { record: deny },
    bashPolicy: deny,
    sandbox: deny,
    writeContext: {},
    memory: undefined,
    delegate: undefined,
    mcp: undefined,
  };
  const instance = new f.WorkerToolExecution(deps);
  instance.turnSearch = { bound: selected.bound, plan };
  return {
    selected,
    state,
    lost,
    instance,
    dispatch: () =>
      instance.executeWithHooksResult("web_search", '{"query":"bounded question"}', {
        taskId: "task-search",
        generation: 1,
        mode: "confirm",
        sessionId: "session-search",
        engine: { enabled: false },
      }),
  };
}
function direct(f, selected, signal) {
  return f.executeKimiWebSearch(
    { query: "bounded question" },
    selected.bound,
    "basic",
    2,
    f.fetchImpl,
    {
      capacity: f.client.capacityFor(selected.bound),
      ...(signal === undefined ? {} : { signal }),
    },
  );
}

test("S4b actual Worker approves before capacity wait, then rechecks original execution and reserves only before sending", async () => {
  {
    const f = await fixture(),
      held = await holdModel(f),
      budget = scope();
    const host = await worker(f, budget);
    const result = observe(host.dispatch());
    await until(() => host.state.approvals === 1 && f.ram.timers.size > 0);
    assert.equal(result.status, "pending");
    assert.equal(budget.reservations, 0, "waiting capacity cannot consume original root tokens");
    assert.equal(searchCalls(f).length, 0);
    const sameRoot = await f.bind("chat", undefined, {
      purpose: "subtask",
      taskId: "other-child",
      rootTaskId: "root-search",
      sessionId: "other-session",
    });
    const crowded = observe(sameRoot.adapter.complete(sameRoot.bound, request()));
    await settled(crowded);
    failed(crowded, f.ModelFailure, "RATE_LIMIT");
    assert.equal(
      f.calls.length,
      1,
      "Kimi inherits its host root queue principal despite another task/session",
    );
    host.state.live = false;
    held.release();
    await settled(held.result, result);
    failed(result);
    assert.equal(result.error, host.lost);
    assert.equal(budget.reservations, 0);
    assert.equal(
      searchCalls(f).length,
      0,
      "capacity permission cannot resurrect a revoked execution",
    );
    await drained(f);
  }
  {
    // The only injected fault source is this finite RAM root-reservation callback.
    // It reports a 429 on an actual original peer ticket; Kimi's held attempt,
    // cancellation, same-request requeue and single physical send remain production code.
    const f = await fixture({ max_concurrency: 2 });
    let reference, peer;
    const budget = scope((_bound, count) => {
      if (count !== 1) return;
      reference.owner.failure(
        peer,
        new f.ModelFailure("RATE_LIMIT", "RAM peer congestion", {
          status: 429,
          reason: "rate-limit",
          retryAfterMs: 1000,
        }),
        500,
      );
      assert.equal(reference.owner.finish(peer), true);
    });
    const host = await worker(f, budget);
    reference = host.selected.reference;
    peer = await reference.owner.acquire(
      reference.owner.createRequest(reference.binding, {
        purpose: "probe",
        demand: { kind: "token-free" },
      }),
    );
    assert.equal(reference.owner.markSent(peer), true);
    f.replies.push(searchResponse());
    const result = observe(host.dispatch());
    await until(() => budget.facts.length === 1);
    assert.equal(budget.reservations, 1);
    assert.equal(budget.facts[0].reason, "cancelled");
    assert.equal(budget.facts[0].raw.request_attempts, undefined);
    assert.equal(result.status, "pending");
    assert.equal(f.calls.length, 0);
    await f.ram.advance(999);
    assert.equal(f.calls.length, 0);
    await f.ram.advance(1000);
    await settled(result);
    assert.equal(ok(result).isError, false);
    assert.equal(budget.reservations, 2);
    assert.equal(budget.facts.length, 2);
    assert.equal(budget.facts[1].reason, "kimi-token-unknown");
    assert.equal(budget.facts[1].raw.request_attempts, 1);
    assert.equal(searchCalls(f).length, 1, "requeue must not become a Kimi fetch retry");
    await drained(f);
  }
  {
    const f = await fixture(),
      held = await holdModel(f);
    const budget = scope(() =>
      assert.equal(
        f.calls.length,
        1,
        "root reservation immediately precedes the first search send",
      ),
    );
    const host = await worker(f, budget);
    f.replies.push(searchResponse());
    const result = observe(host.dispatch());
    await until(() => host.state.approvals === 1 && f.ram.timers.size > 0);
    assert.equal(budget.reservations, 0);
    held.release();
    await settled(held.result, result);
    assert.equal(ok(result).isError, false);
    assert.match(ok(result).output, /A bounded search result/);
    assert.equal(budget.reservations, 1);
    assert.equal(budget.facts.length, 1);
    assert.equal(budget.facts[0].reason, "kimi-token-unknown");
    assert.equal(budget.facts[0].raw.request_attempts, 1);
    assert.equal(budget.facts[0].raw.billable_search_requests, 1);
    assert.equal(host.state.readonly, 1);
    assert.equal(searchCalls(f).length, 1);
    assert.equal(searchCalls(f)[0].redirect, "manual");
    await drained(f);
  }
  {
    const f = await fixture(),
      held = await holdModel(f),
      budget = scope();
    const host = await worker(f, budget);
    const result = observe(host.dispatch());
    await until(() => host.state.approvals === 1 && f.ram.timers.size > 0);
    await f.ram.advance(29_999);
    assert.equal(result.status, "pending");
    await f.ram.advance(30_000);
    await settled(result);
    searchError(ok(result));
    assert.match(ok(result).output, /超时|期限/);
    assert.equal(budget.reservations, 0);
    assert.equal(searchCalls(f).length, 0);
    assert.equal(f.client.hasActiveWork, true, "original model body is still held");
    held.release();
    await settled(held.result);
    await drained(f);
  }
});

test("S4b search shares model groups, refuses unknown TPM, and upgrades real 429 headers to a hard provider fact", async () => {
  {
    const f = await fixture({ tpm: 100_000 }),
      budget = scope();
    const host = await worker(f, budget);
    const result = observe(host.dispatch());
    await settled(result);
    searchError(ok(result));
    assert.equal(host.state.approvals, 1);
    assert.equal(budget.reservations, 0);
    assert.equal(
      f.calls.length,
      0,
      "unknown search tokens cannot be declared zero to enter a TPM group",
    );
    await drained(f);
  }
  {
    const f = await fixture({ max_concurrency: 2 }),
      held = await holdModel(f),
      budget = scope();
    const host = await worker(f, budget);
    const raw = deferred();
    const body = responsePort({
      status: 429,
      headers: { "retry-after": "5" },
      steps: [raw.promise],
    });
    f.replies.push(body.response);
    const search = observe(host.dispatch());
    await until(() => body.state.reads === 1);
    const peer = await f.bind("chat", undefined, {
      purpose: "conversation",
      sessionId: "peer",
    });
    const waiting = observe(peer.adapter.complete(peer.bound, request()));
    held.release();
    await settled(held.result);
    await flush();
    assert.equal(search.status, "pending");
    assert.equal(waiting.status, "pending");
    assert.equal(
      f.calls.length,
      2,
      "429 headers cool the shared group before the original error body completes",
    );
    raw.resolve({
      done: false,
      value: encoder.encode('{"error":{"code":"enforced_spend_limit_reached"}}'),
    });
    await settled(search, waiting);
    searchError(ok(search));
    failed(waiting, f.ModelFailure, "QUOTA");
    assert.equal(body.state.closes, 1);
    assert.equal(body.state.readerCancels, 0);
    assert.equal(budget.facts.length, 1);
    assert.equal(searchCalls(f).length, 1, "hard error cannot replay search");
    assert.equal(f.calls.length, 2);
    const later = observe(peer.adapter.complete(peer.bound, request()));
    await settled(later);
    failed(later, f.ModelFailure, "QUOTA");
    await drained(f);
  }
});

test("S4b early cancellation and close retain original late fetch, read, cancel and failed release owners", async () => {
  {
    const f = await fixture(),
      budget = scope(),
      caller = new AbortController();
    const selected = await f.bind("chat", budget.value);
    const fetching = deferred(),
      cancelling = deferred();
    f.replies.push(() => fetching.promise);
    const result = observe(direct(f, selected, caller.signal));
    await until(() => f.calls.length === 1);
    const reason = new Error("Original caller stopped waiting");
    caller.abort(reason);
    await settled(result);
    failed(result);
    assert.equal(result.error, reason);
    assert.equal(f.client.hasActiveWork, true);
    const peer = await f.bind("chat", undefined, {
      purpose: "conversation",
      sessionId: "peer",
    });
    f.replies.push(modelResponse("peer after original cancel"));
    const waiting = observe(peer.adapter.complete(peer.bound, request()));
    await flush();
    assert.equal(waiting.status, "pending");
    const late = responsePort({ cancelWait: cancelling });
    fetching.resolve(late.response);
    await until(() => late.state.bodyCancels === 1);
    assert.equal(late.state.reads, 0, "aborted late response must not become a replacement search");
    assert.equal(waiting.status, "pending");
    assert.equal(f.calls.length, 1);
    cancelling.resolve();
    await settled(waiting);
    assert.equal(ok(waiting).text, "peer after original cancel");
    assert.equal(budget.facts.length, 1);
    assert.equal(searchCalls(f).length, 1);
    await drained(f);
  }
  {
    const f = await fixture(),
      caller = new AbortController();
    const selected = await f.bind();
    const reading = deferred(),
      cancelling = deferred();
    const body = responsePort({
      steps: [reading.promise],
      cancelWait: cancelling,
    });
    f.replies.push(body.response);
    const result = observe(direct(f, selected, caller.signal));
    await until(() => body.state.reads === 1);
    caller.abort(new Error("Original read cancelled"));
    await settled(result);
    failed(result);
    await until(() => body.state.readerCancels === 1);
    const closing = observe(f.client.drain());
    await flush();
    assert.equal(closing.status, "pending");
    cancelling.resolve();
    await flush();
    assert.equal(
      closing.status,
      "pending",
      "cancel resolution cannot substitute for the original unresolved read",
    );
    assert.equal(body.state.closes, 0);
    reading.resolve({ done: true });
    await settled(closing);
    ok(closing);
    assert.equal(body.state.closes, 1);
    assert.equal(f.client.hasActiveWork, false);
    assert.equal(f.ram.timers.size, 0);
  }
  for (const failure of ["cancel", "release"]) {
    const f = await fixture(),
      selected = await f.bind();
    const body = responsePort(
      failure === "cancel"
        ? {
            steps: [{ done: false, value: new Uint8Array(512 * 1024 + 1) }],
            cancelFailure: new Error("Original cancel failed"),
          }
        : {
            steps: [
              {
                done: false,
                value: encoder.encode(JSON.stringify(searchPayload)),
              },
            ],
            closeFailure: new Error("Original release failed"),
          },
    );
    f.replies.push(body.response);
    const result = observe(direct(f, selected));
    await settled(result);
    searchError(ok(result));
    assert.equal(
      f.client.hasActiveWork,
      true,
      "unconfirmed original resource must continue to occupy shared capacity",
    );
    const closing = observe(f.client.drain());
    await flush();
    assert.equal(closing.status, "pending");
    assert.equal(f.calls.length, 1);
    assert.equal(f.ram.timers.size, 0);
    assert.equal(f.replies.length, 0);
    // These are finite RAM-only objects. Their deliberate unknown state has no FD or OS timer,
    // and is never force-finished or cleaned up merely to make the test look idle.
  }
});
