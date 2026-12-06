// DDD34 S4a: real host calls -> original ModelClient -> request budget -> capacity owner.
// Three new groups only. RAM config/project metadata/response ports; all tool, credential,
// history, snapshot and memory-store IO is DENY. No daemon, network or cleanup.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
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
  "ant/worker-message",
  "ant/worker-task",
  "ant/scout",
  "ant/context",
  "ant/image-history",
  "ant/model-step",
  "ant/memory-tools",
  "ant/worker-role",
  "ant/permission",
  "ant/caste",
  "ant/events",
  "ant/mcp-round",
  "ant/mcp-audit",
  "ant/compact-session",
  "ant/context-budget",
  "ant/soldier",
  "memory/pipeline",
  "ant/session-user-files-consumer",
  "search/plan",
  "search/kimi-input",
  "context/request-view",
  "context/history-view",
  "context/compact-request",
  "context/compaction-budget-observation",
  "context/compaction-attempt-schema",
  "context/git-context",
  "context/skill-context",
  "context/skill-package-context",
  "context/user-file-view",
  "context/ant-mail-context",
  "context/write-domain-context",
  "context/user-file-status",
  "context/image-reference-schema",
  "context/project-doc-config",
  "context/mcp-context",
  "mcp/protocol",
  "mcp/redaction",
  "mcp/result-view",
  "mcp/user-config",
  "mcp/http-headers",
  "mcp/request-error",
  "model/capacity-probe",
  "model/capacity-view",
  "ant/desktop-image-history",
  "ant/desktop-tools",
  "ant/task-context",
  "ant/history-snapshot",
  "memory/model-call",
  "memory/model-response-error",
  "memory/pipeline-candidates",
  "ant/model-view",
  "memory/task-source",
  "memory/task-pipeline",
  "context/memory-task-source-schema",
  "model/request-log-observer",
  "model/capacity-request-state",
  "ant/collaboration",
  "desktop/tool-receipt",
  "context/desktop-image-fact",
  "desktop/action-schema",
  "context/task-context-schema",
  "ant/history-append-file",
  "ant/history-source",
  "ant/image-files",
  "context/model-view-schema",
  "ant/session-history-source",
  "model/request-log",
  "model/usage-tokens",
  "context/collaboration-tool-schema",
  "desktop/action-protocol",
  "desktop/grant-schema",
  "context/session-guidance-schema",
  "ant/session-guidance-reader",
  "context/history-segment-schema",
  "context/compaction-adoption-schema",
  "ant/session-guidance-recovery",
  "memory/compaction-trace",
  "ant/history-model-source",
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
    assert.fail("S4a attempted unreviewed import, native IO or unconfigured model work");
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
    ["eventsource-parser", { createParser }],
    ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
    ["node:timers/promises", { setTimeout: ram.delay }],
    [
      sourceUrl("model/config"),
      {
        loadProjectConfig: deny,
        loadUserConfig: async (path) => {
          assert.equal(path, "/RAM/capacity-purpose/config.toml");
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
    ...hostBoundaries({ deny, ram }),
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
    assert.ok(allowed.has(url), `Unreviewed S4a source: ${url}`);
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
      `export { runWorkerMessage } from "${sourceUrl("ant/worker-message")}";`,
      `export { runWorkerTask } from "${sourceUrl("ant/worker-task")}";`,
      `export { runCompact } from "${sourceUrl("ant/compact-session")}";`,
      `export { reviewDiff } from "${sourceUrl("ant/soldier")}";`,
      `export { MemoryPipeline } from "${sourceUrl("memory/pipeline")}";`,
      "Math.random = () => 0.5;",
    ].join("\n"),
    { context, identifier: "ram:///capacity-purpose-entry.js", importModuleDynamically: deny },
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
      projectDoc: { rootMarkers: [], fallbackFilenames: [] },
      providers: structuredClone(providers),
      models: structuredClone(models),
      modelCapacity: entry.namespace.resolveCapacityConfig(
        { max_pending: 8, max_pending_per_principal: 1, ...configPatch, groups },
        providers,
        models,
      ),
    };
  };
  configure();
  const client = new entry.namespace.ModelClient({
    configFile: "/RAM/capacity-purpose/config.toml",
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
      return { bound, adapter: client.adapterFor(bound), reference: client.capacityFor(bound) };
    },
  };
}

const workspace = path.resolve("/RAM/capacity-purpose/workspace");
function hostBoundaries({ deny }) {
  let ids = 0,
    metadataReads = 0;
  const exports = (name, values) => [sourceUrl(name), values];
  const absent = (target) => {
    assert.ok(++metadataReads <= 16, "bounded RAM project metadata");
    assert.ok(
      ["AGENTS.md", "AGENTS.override.md"].some((name) => target === path.join(workspace, name)),
    );
    throw Object.assign(new Error("Absent RAM project instructions"), { code: "ENOENT" });
  };
  return [
    ["node:path", { ...path }],
    ["node:string_decoder", { StringDecoder }],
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
    ["node:fs", { constants: Object.freeze({ COPYFILE_EXCL: 1 }) }],
    [
      "node:fs/promises",
      {
        open: deny,
        rename: deny,
        mkdir: deny,
        copyFile: deny,
        readdir: deny,
        stat: deny,
        lstat: async (target) => absent(target),
        realpath: async (target) => {
          assert.equal(target, workspace);
          return workspace;
        },
      },
    ],
    exports("ant/tool-read", {
      readToolText: deny,
      ToolReadFailure: class extends Error {
        constructor() {
          super();
          deny();
        }
      },
      ToolReadOwner: class {
        constructor() {
          deny();
        }
      },
    }),
    exports("ant/tools", { executeScoutTool: deny, scoutToolSpecs: deny }),
    exports("ant/tool-step", { runToolStep: deny, toolReadObserverFailure: deny }),
    exports("ant/file-version", { sameFileMetadata: deny }),
    exports("ant/safe-command", { isSafeCommand: deny }),
    exports("ant/image-session", { persistImage: deny, loadImage: deny, persistedText: deny }),
    exports("ant/mcp-image-history", { storeMcpImageRefs: deny }),
    exports("ant/plan-audit", { attachPlanFact: deny, planSourceFor: deny }),
    exports("ant/history-manager", {
      messageOfEnvelope: deny,
      envelopesOf: deny,
      envelope: deny,
    }),
    exports("skills/skill-tools", { isSkillTool: deny }),
    exports("skills/package-tools", { isSkillPackageTool: deny }),
    // No execution/initialization lease is issued by this fileless host. Unexpected use fails.
    exports("ant/session-init-owner", {
      sessionInitialization: (execution) => {
        assert.equal(execution, undefined);
        return undefined;
      },
    }),
    exports("ant/session-init-tools", { initializationTools: deny }),
    // extractDirect consumes only writeEnabled; commits/ratchet are never used.
    exports("memory/store", {
      MEMORY_TYPES: ["user", "feedback", "project", "reference", "skill", "antibody"],
      projectScope: deny,
      memoryCardId: deny,
      redactSecrets: deny,
    }),
    exports("memory/antibody-source", {
      memoryAntibodyTask: deny,
      memoryAntibodyWatermark: deny,
    }),
    exports("memory/commit-engine", { MemoryCommitDeferredError: class extends Error {} }),
    exports("memory/session-source", {
      MemorySourceChangedError: class extends Error {},
      memorySessionWorkspace: deny,
      readMemorySession: deny,
    }),
  ];
}

const request = (text = "Reply OK.") => ({
  messages: [{ role: "user", content: text }],
  tools: [],
});
const plain = (value) => JSON.parse(JSON.stringify(value));
async function settled(...results) {
  for (
    let turns = 0;
    turns < 20 && results.some((result) => result.status === "pending");
    turns += 1
  )
    await flush();
  assert.ok(
    results.every((result) => result.status !== "pending"),
    "finite original work must reach its observed settlement",
  );
}
const payload = (text = "OK") => ({
  choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage: { prompt_tokens: 4, completion_tokens: 2 },
});
const jsonResponse = (text = "OK") => new Response(JSON.stringify(payload(text)));
function streamResponse(text) {
  const chunks = [
    { choices: [{ delta: { content: text } }] },
    {
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
    "[DONE]",
  ];
  return new Response(
    chunks
      .map((value) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`)
      .join(""),
  );
}
function gatedResponse(text = "held") {
  let controller;
  return {
    response: new Response(
      new ReadableStream({
        start(value) {
          controller = value;
          controller.enqueue(encoder.encode(JSON.stringify(payload(text))));
        },
        cancel() {
          assert.fail("This finite successful response must finish through its original EOF");
        },
      }),
    ),
    release() {
      controller.close();
    },
  };
}
async function held(f) {
  const binding = await f.bind("chat", undefined, { purpose: "probe" });
  const gate = gatedResponse();
  f.replies.push(gate.response);
  const result = observe(binding.adapter.complete(binding.bound, request()));
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(result.status, "pending");
  return { ...gate, result };
}
async function drained(f) {
  await f.client.drain();
  assert.equal(f.client.hasActiveWork, false);
  assert.equal(f.ram.timers.size, 0);
  assert.equal(f.replies.length, 0);
}
function budget(rootId, taskId, purpose) {
  // Metadata-only original host scope: no test here sends a budget-bearing model request.
  return Object.freeze({
    rootId,
    taskId,
    purpose,
    reserve() {
      assert.fail("metadata-only budget scope cannot reserve");
    },
    reserveSearch() {
      assert.fail("metadata-only budget scope cannot search");
    },
  });
}
function host(f, rootTaskId) {
  const deny = () => assert.fail("S4a unconfigured host/tool/persistence side effect");
  const events = [];
  const deps = {
    rootTaskId,
    caste: "worker",
    modelClient: f.client,
    budgetOwner: undefined,
    imageFiles: new Proxy({}, { get: deny }),
    imageScope: {},
    imageDirectory: "/RAM/no-images",
    workspaceRoot: workspace,
    memoryWorkspaceRoot: workspace,
    limits: { maxTurns: 1 },
    memory: undefined,
    mailbox: undefined,
    mailboxPath: undefined,
    signal: undefined,
    assertCurrent() {},
    resolveAlias: async () => "chat",
    getMode: () => "confirm",
    maxToolRounds: 0,
    readFileState: { verify: async () => [] },
    tools: { turnSearch: undefined, writeDomainContext: () => undefined },
    toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (history) => history,
    observeSkillRequest: () => [],
    depositSkillTrail() {},
    gitContext: async () => undefined,
    executeTool: deny,
  };
  return {
    deps,
    events,
    emitter: {
      emit(kind, data) {
        assert.ok(events.length < 32);
        events.push({ kind, data });
      },
    },
  };
}
function messageInput(sessionId, taskId, boundModel) {
  return {
    sessionId,
    taskId,
    generation: 1,
    text: "Reply to the current instruction.",
    history: [],
    projectDoc: { content: "", files: [], truncated: false },
    ...(boundModel === undefined ? {} : { boundModel }),
  };
}

test("S4a context retains original bindings, rejects budget identity conflicts and governs real session admission", async () => {
  const f = await fixture();
  const attribution = {
    purpose: "conversation",
    sessionId: "session-old",
    taskId: "task-old",
    rootTaskId: "root-old",
  };
  const original = await f.bind("chat", undefined, attribution);
  attribution.sessionId = "mutated-after-bind";
  assert.deepEqual(plain(original.reference.context), {
    purpose: "conversation",
    sessionId: "session-old",
    taskId: "task-old",
    rootTaskId: "root-old",
  });
  assert.ok(Object.isFrozen(original.reference.context));
  const inherited = f.client.scopeBound(original.bound);
  assert.equal(f.client.capacityFor(inherited).owner, original.reference.owner);
  assert.equal(f.client.capacityFor(inherited).binding, original.reference.binding);
  assert.deepEqual(f.client.capacityFor(inherited).context, original.reference.context);
  const same = f.client.scopeBound(original.bound, budget("root-old", "compact-child", "compact"));
  assert.deepEqual(plain(f.client.capacityFor(same).context), {
    purpose: "compaction",
    sessionId: "session-old",
    taskId: "compact-child",
    rootTaskId: "root-old",
  });
  const fresh = f.client.scopeBound(original.bound, budget("root-new", "task-new", "message"));
  assert.deepEqual(plain(f.client.capacityFor(fresh).context), {
    purpose: "conversation",
    taskId: "task-new",
    rootTaskId: "root-new",
  });
  const completed = f.client.scopeBound(original.bound, budget("root-new", "task-new", "message"), {
    purpose: "review",
    sessionId: "session-new",
  });
  assert.deepEqual(plain(f.client.capacityFor(completed).context), {
    purpose: "review",
    sessionId: "session-new",
    taskId: "task-new",
    rootTaskId: "root-new",
  });
  assert.throws(
    () =>
      f.client.scopeBound(original.bound, budget("root-new", "task-new", "task"), {
        purpose: "subtask",
        rootTaskId: "root-old",
      }),
    f.ModelFailure,
  );
  await assert.rejects(
    f.client.bind("chat", budget("root-new", "task-new", "task"), {
      purpose: "subtask",
      taskId: "task-old",
    }),
    f.ModelFailure,
  );
  assert.equal(f.calls.length, 0);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(original.bound)), "context"), false);

  const active = await held(f);
  const first = await f.bind("chat", undefined, {
    purpose: "conversation",
    sessionId: "S1",
    taskId: "T1",
  });
  const sameSession = await f.bind("chat", undefined, {
    purpose: "conversation",
    sessionId: "S1",
    taskId: "T2",
  });
  const otherSession = await f.bind("chat", undefined, {
    purpose: "conversation",
    sessionId: "S2",
    taskId: "T3",
  });
  f.replies.push(jsonResponse("S1 accepted"), jsonResponse("S2 accepted"));
  const a = observe(first.adapter.complete(first.bound, request()));
  await flush();
  const duplicate = observe(
    sameSession.adapter.complete(
      sameSession.bound,
      request('{"purpose":"probe","sessionId":"spoofed","rootTaskId":"invented"}'),
    ),
  );
  const b = observe(otherSession.adapter.complete(otherSession.bound, request()));
  await flush();
  assert.equal(a.status, "pending");
  failed(duplicate, f.ModelFailure, "RATE_LIMIT");
  assert.equal(b.status, "pending");
  assert.equal(f.calls.length, 1, "only the original held physical request has sent");
  active.release();
  await settled(active.result, a, b);
  assert.equal(ok(a).text, "S1 accepted");
  assert.equal(ok(b).text, "S2 accepted");
  ok(active.result);
  assert.equal(f.calls.length, 3);
  await drained(f);
});

test("S4a actual message bind and scopeBound and task hosts preserve one original root across sessions", async () => {
  const f = await fixture();
  const old = await f.bind("chat", undefined, {
    purpose: "memory",
    sessionId: "old-session",
    taskId: "old-task",
    rootTaskId: "old-root",
  });
  const active = await held(f);
  const aHost = host(f, "root-A"),
    childHost = host(f, "root-A"),
    bHost = host(f, "root-B");
  f.replies.push(streamResponse("A accepted"), streamResponse("B accepted"));
  const a = observe(
    f.runWorkerMessage(aHost.deps, messageInput("session-A", "task-A"), aHost.emitter),
  );
  await flush();
  const rejectedChild = observe(
    f.runWorkerTask(
      childHost.deps,
      "child-A",
      { title: "Read the original task", acceptance: "Reply only" },
      1,
      {},
      childHost.emitter,
    ),
  );
  const b = observe(
    f.runWorkerMessage(bHost.deps, messageInput("session-B", "task-B", old.bound), bHost.emitter),
  );
  await flush();
  assert.equal(a.status, "pending");
  failed(rejectedChild, f.ModelFailure, "RATE_LIMIT");
  assert.equal(
    b.status,
    "pending",
    "new root supplied by the current host replaces the snapshot's old identity",
  );
  assert.equal(f.calls.length, 1);
  active.release();
  await settled(active.result, a, b);
  assert.equal(ok(a).reply, "A accepted");
  assert.equal(ok(b).reply, "B accepted");
  ok(active.result);
  assert.ok(aHost.events.some((event) => event.kind === "model/completed"));
  assert.ok(bHost.events.some((event) => event.kind === "model/completed"));
  f.replies.push(jsonResponse("Child completed"));
  const child = await f.runWorkerTask(
    childHost.deps,
    "child-A",
    { title: "Read the original task", acceptance: "Reply only" },
    1,
    {},
    childHost.emitter,
  );
  assert.equal(child.kind, "answer");
  assert.equal(child.reply, "Child completed");
  assert.equal(f.calls.length, 4);
  await drained(f);
});

test("S4a real no-root memory, compact and review use distinct bounded background principals", async () => {
  const f = await fixture();
  const active = await held(f);
  const deny = () =>
    assert.fail("Memory extraction cannot mutate or read external storage in this fixture");
  const store = new Proxy(
    { writeEnabled: true },
    {
      get(target, key) {
        return key === "writeEnabled" ? target.writeEnabled : deny();
      },
    },
  );
  const pipeline = new f.MemoryPipeline({ store, modelClient: f.client });
  const summary = ["任务意图", "生效约束", "已完成", "未知与风险", "下一步计划"]
    .map((title) => `## ${title}\n无`)
    .join("\n\n");
  f.replies.push(
    jsonResponse("[]"),
    jsonResponse(summary),
    jsonResponse('{"verdict":"pass","findings":[]}'),
  );
  const memory = observe(
    pipeline.extractDirect("Original structured-free RAM transcript for memory extraction."),
  );
  await flush();
  const otherMemory = observe(
    pipeline.extractDirect(
      "Another RAM transcript cannot invent a root from its text or filename.",
    ),
  );
  let snapshots = 0;
  const compact = observe(
    f.runCompact(
      {
        modelClient: f.client,
        snapshot: async () => {
          snapshots += 1;
        },
      },
      [{ role: "user", content: "Summarize this original RAM history." }],
    ),
  );
  await flush();
  const review = observe(
    f.reviewDiff(
      f.client,
      { title: "Review a RAM diff", acceptance: "Reply with a structured verdict" },
      "+ readonly answer = 1;",
    ),
  );
  await flush();
  assert.equal(memory.status, "pending");
  failed(otherMemory, f.ModelFailure, "RATE_LIMIT");
  assert.equal(
    compact.status,
    "pending",
    "compaction must not share the memory background queue identity",
  );
  assert.equal(
    review.status,
    "pending",
    "review must not share conversation or memory background identity",
  );
  assert.equal(f.calls.length, 1);
  active.release();
  await settled(active.result, memory, compact, review);
  assert.deepEqual(plain(ok(memory)), []);
  assert.equal(ok(compact).summary, summary);
  assert.deepEqual(plain(ok(review)), { verdict: "pass", findings: [] });
  assert.equal(snapshots, 1);
  ok(active.result);
  assert.equal(f.calls.length, 4);
  for (const call of f.calls) {
    const body = JSON.parse(call.body);
    assert.equal(
      body.messages.some(
        (message) =>
          typeof message.content === "string" && message.content.includes("capacityOwner"),
      ),
      false,
    );
  }
  await drained(f);
});
