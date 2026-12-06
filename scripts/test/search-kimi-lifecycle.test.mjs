// DDD18 S3b: actual input/plan/kimi/WorkerToolExecution/types/WEB permission.
// Execute only after the final same-SHA safety gate, with --experimental-vm-modules.
import {
  compilerEntry,
  fixtureDependencyRoot,
  fixtureEvidencePath,
} from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const ts = createRequire(import.meta.url)(compilerEntry);
assert.equal(ts.version, "5.9.3");
const core = new URL("../../packages/core/src/", import.meta.url);
const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
const sourceCode = new Map();
for (const name of [
  "model/types",
  "search/plan",
  "search/kimi-input",
  "search/kimi",
  "ant/permission",
  "ant/worker-tool-execution",
  "ant/context-budget",
  "hooks",
]) {
  const url = new URL(`${name}.ts`, core);
  const result = ts.transpileModule(readFileSync(url, "utf8"), {
    fileName: url.pathname,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal(
    result.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
    0,
  );
  sourceCode.set(url.href, result.outputText);
}
const bound = {
  alias: "fixture",
  provider: "p",
  wire: "openai-chat-completions",
  baseUrl: "https://api.moonshot.cn/v1",
  model: "fixture-model",
  apiKey: "memory-only-credential",
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  contextWindow: 128000,
};
const utf8 = new TextEncoder();
const bytes = (text) => utf8.encode(text).byteLength;
const item = (options = {}) => ({
  title: "A title",
  url: "https://docs.example.com/page",
  snippet: "A summary",
  authority: "S",
  date: "2026-10-03",
  site_name: "Docs",
  icon: "https://docs.example.com/icon",
  mime: "text/html",
  text: "",
  chunks: [],
  ...options,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
async function until(condition) {
  for (let i = 0; i < 60 && !condition(); i++) await Promise.resolve();
  assert.ok(condition(), "Expected a controlled memory stage");
}
function caller() {
  const controller = new AbortController();
  const signal = controller.signal,
    listeners = new Set(),
    wrappers = new Map();
  const add = signal.addEventListener.bind(signal),
    remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, listener, options) => {
    if (type !== "abort") return add(type, listener, options);
    const wrapped = (event) => {
      if (options?.once) listeners.delete(listener);
      return typeof listener === "function"
        ? listener.call(signal, event)
        : listener.handleEvent(event);
    };
    listeners.add(listener);
    wrappers.set(listener, wrapped);
    add(type, wrapped, options);
  };
  signal.removeEventListener = (type, listener, options) => {
    if (type === "abort") listeners.delete(listener);
    remove(type, wrappers.get(listener) ?? listener, options);
  };
  return { controller, signal, listeners };
}
function response(value, options = {}) {
  const parts = options.parts ?? [
    utf8.encode(typeof value === "string" ? value : JSON.stringify(value)),
  ];
  const state = { reads: 0, cancelled: 0, bodyCancelled: 0, released: 0 };
  const cancel = () => {
    if (options.cancelError) return Promise.reject(new Error("Controlled cancel rejection"));
    return options.cancelWait?.promise ?? Promise.resolve();
  };
  const body = {
    getReader: () => ({
      read: async () => {
        const index = state.reads++;
        if (options.readWait) return options.readWait.promise;
        return index < parts.length ? { value: parts[index], done: false } : { done: true };
      },
      cancel: () => {
        state.cancelled++;
        return cancel();
      },
      releaseLock: () => {
        state.released++;
      },
    }),
    cancel: () => {
      state.bodyCancelled++;
      return cancel();
    },
  };
  return {
    state,
    body,
    status: options.status ?? 200,
    ok: (options.status ?? 200) === 200,
    headers: {
      get: (name) => (name.toLowerCase() === "content-length" ? (options.length ?? null) : null),
    },
    json: () => {
      throw new Error("Unbounded response.json is outside S3");
    },
    text: () => {
      throw new Error("Unbounded response.text is outside S3");
    },
  };
}

async function closedModules() {
  const state = {
    outsideCalls: 0,
    requests: [],
    approvals: [],
    executionChecks: 0,
    authorized: true,
    sessionApproved: new Set(),
    currentSignal: undefined,
    reply: () => response({ search_results: [] }),
    decide: async () => "approved_for_session",
  };
  const timers = new Map(),
    created = [];
  const clock = {
    now: 0,
    timers,
    created,
    clears: 0,
    setTimeout: (fn, ms) => {
      const handle = {
        unref() {
          return this;
        },
      };
      created.push(ms);
      timers.set(handle, fn);
      return handle;
    },
    clearTimeout: (handle) => {
      clock.clears++;
      timers.delete(handle);
    },
    fire: () => {
      assert.equal(timers.size, 1);
      const [handle, fn] = timers.entries().next().value;
      timers.delete(handle);
      clock.now += 30000;
      fn();
    },
  };
  const outside = () => {
    state.outsideCalls++;
    throw new Error("Non-search IO is unavailable");
  };
  const context = createContext(
    {
      URL,
      Buffer,
      Uint8Array,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      DOMException,
      structuredClone,
      fetch: outside,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      process: Object.freeze({
        get env() {
          return outside();
        },
      }),
      Date: class extends Date {
        static now() {
          return clock.now;
        }
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  for (const [identifier, code] of sourceCode)
    modules.set(
      identifier,
      new SourceTextModule(code, { context, identifier, importModuleDynamically: outside }),
    );
  const replacements = {
    "node:path": {
      isAbsolute: outside,
      join: outside,
      relative: outside,
      resolve: outside,
      sep: "/",
    },
    "node:buffer": { Buffer },
    "ant/delegate": { delegateToolSpecs: () => [], executeDelegateTool: outside },
    "ant/file-action": { executeFileActionResult: outside },
    "ant/command-action": { executeCommandActionResult: outside },
    "ant/mcp-action": { executeMcpActionResult: outside },
    "ant/hook-action": { executeHookAction: outside },
    "ant/safe-command": { isSafeCommand: outside },
    "ant/tools": { executeScoutTool: outside },
    "ant/exec-tools": { executeWebFetch: outside, webFetchTarget: outside },
    "ant/memory-tools": { executeMemoryToolV2: outside, memoryToolSpecsV2: () => [] },
    "ant/git-tools": { executeGitTool: outside, gitToolSpecs: () => [] },
    "ant/worker-tool-specs": { workerToolSpecs: () => [] },
    "ant/patch-format": { parsePatch: outside },
    "ant/plan": { parsePlanArgs: outside, renderPlan: outside },
  };
  for (const [name, exports] of Object.entries(replacements)) {
    const identifier = name.startsWith("node:") ? name : new URL(`${name}.ts`, core).href;
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        },
        { context, identifier },
      ),
    );
  }
  const zodModule = (identifier) => {
    if (modules.has(identifier)) return modules.get(identifier);
    assert.ok(identifier.startsWith(zodRoot) && identifier.endsWith(".js"));
    const module = new SourceTextModule(readFileSync(new URL(identifier), "utf8"), {
      context,
      identifier,
      importModuleDynamically: outside,
    });
    modules.set(identifier, module);
    return module;
  };
  const link = (specifier, referencing) => {
    const parent = referencing.identifier;
    if (parent.startsWith(zodRoot)) {
      assert.ok(specifier.startsWith("."));
      return zodModule(new URL(specifier, parent).href);
    }
    if (sourceCode.has(parent) && specifier === "zod")
      return zodModule(new URL("index.js", zodRoot).href);
    const identifier = specifier.startsWith("node:")
      ? specifier
      : new URL(specifier, parent).href.replace(/\.js$/, ".ts");
    const dependency = modules.get(identifier);
    assert.ok(dependency, `Unlisted S3b dependency: ${specifier}`);
    return dependency;
  };
  for (const name of [
    "search/plan",
    "search/kimi",
    "ant/worker-tool-execution",
    "ant/context-budget",
    "hooks",
  ]) {
    const module = modules.get(new URL(`${name}.ts`, core).href);
    if (module.status === "unlinked") await module.link(link);
    if (module.status === "linked") await module.evaluate();
  }
  const kimi = modules.get(new URL("search/kimi.ts", core).href).namespace;
  const plan = modules.get(new URL("search/plan.ts", core).href).namespace;
  const Worker = modules.get(new URL("ant/worker-tool-execution.ts", core).href).namespace
    .WorkerToolExecution;
  const capture = async (url, init) => {
    state.requests.push({ url, init, body: JSON.parse(init.body) });
    return state.reply(url, init);
  };
  const lost = new Error("Controlled execution loss");
  const deps = {
    bus: {
      assertExecution: (task, id, generation) => {
        assert.deepEqual([task, id, generation], ["task-s3", "worker-s3", 3]);
        state.executionChecks++;
        if (!state.authorized) throw lost;
      },
    },
    id: "worker-s3",
    workspaceRoot: "D:/memory-fixture",
    sessionApproved: state.sessionApproved,
    get signal() {
      return state.currentSignal;
    },
    searchFetch: capture,
    approvalHandler: async (request) => {
      state.approvals.push(request);
      return state.decide(request);
    },
    readFileState: { record: outside },
    bashPolicy: outside,
    sandbox: outside,
    writeContext: {},
    authority: {},
    memory: undefined,
    delegate: undefined,
    mcp: undefined,
  };
  return {
    state,
    clock,
    capture,
    deps,
    lost,
    worker: new Worker(deps),
    execute: kimi.executeKimiWebSearch,
    plan: (options = {}, baseUrl = bound.baseUrl) =>
      plan.resolveSearchPlan({
        wire: bound.wire,
        provider: "p",
        baseUrl,
        webSearch: { ...plan.DEFAULT_WEB_SEARCH, enabled: true, engine: "pro", ...options },
      }),
    dispatch: (worker, args, mode = "confirm") =>
      worker.executeWithHooksResult("web_search", args, {
        taskId: "task-s3",
        generation: 3,
        mode,
        sessionId: "session-s3",
        engine: { enabled: false },
      }),
    ModelFailure: modules.get(new URL("model/types.ts", core).href).namespace.ModelFailure,
    prune: modules.get(new URL("ant/context-budget.ts", core).href).namespace.pruneToolResult,
    toolResultLimit: modules.get(new URL("ant/context-budget.ts", core).href).namespace
      .TOOL_RESULT_LIMIT,
    postInjectLimit: modules.get(new URL("hooks.ts", core).href).namespace.POST_INJECT_LIMIT,
    HookEngine: modules.get(new URL("hooks.ts", core).href).namespace.HookEngine,
  };
}
function idle(h, who) {
  assert.equal(h.clock.timers.size, 0);
  assert.equal(h.state.outsideCalls, 0);
  if (who) assert.equal(who.listeners.size, 0);
}
function errorResult(result) {
  assert.equal(result.isError, true);
  assert.ok(result.output.length > 0);
  assert.equal(result.output.includes(bound.apiKey), false);
}

test("S3b: actual REST entry rejects invalid arguments/settings before fetch or timer", async () => {
  const h = await closedModules();
  for (const args of [
    null,
    [],
    "bad json",
    "null",
    "[]",
    {},
    { query: " " },
    { query: "probe", count: "2" },
    { query: "probe", count: 0 },
    { query: "probe", count: 21 },
    { query: "probe", count: 1.5 },
    { query: "probe", sites: ["one.example"] },
    { query: "蚁".repeat(1366) },
    " ".repeat(8192) + '{"query":"probe"}',
  ]) {
    errorResult(await h.execute(args, bound, "pro", 5, h.capture));
  }
  for (const limit of [0, 21, 50, 1.5])
    errorResult(await h.execute({ query: "probe", count: 1 }, bound, "pro", limit, h.capture));
  for (const [tier, options] of [
    ["basic", { sites: ["one.example"] }],
    ["basic", { timeWindow: {} }],
    ["pro", { includeContent: true }],
    ["pro", { timeWindow: { start: "2023-02-29" } }],
    ["pro", { timeWindow: { start: "2025", end: "2024" } }],
    ["pro", { sites: Array(6).fill("one.example") }],
    ["pro", { sites: Array(1) }],
  ])
    errorResult(await h.execute({ query: "probe" }, bound, tier, 5, h.capture, options));
  assert.equal(h.state.requests.length, 0);
  assert.equal(h.clock.created.length, 0);
  idle(h);
});

test("S3b: Basic selects text explicitly; Pro sends full sites/date precision and ordered chunks", async () => {
  const h = await closedModules();
  const cases = [
    ["basic", {}],
    ["basic", { includeContent: false }],
    ["basic", { includeContent: true }],
    ...[{}, { start: "2024" }, { end: "2024-02" }, { start: "2024-02-29", end: "2025" }].map(
      (timeWindow) => ["pro", { sites: ["one.example", "two.example"], timeWindow }],
    ),
  ];
  for (const [tier, options] of cases) {
    const who = caller();
    const payload = {
      search_results: [
        item(
          tier === "pro"
            ? {
                chunks: [
                  { text: "first正文", score: 0.2 },
                  { text: "second正文", score: 0.9 },
                ],
                text: "DECOY-PRO-TEXT",
              }
            : { text: "selected Basic正文", chunks: undefined },
        ),
      ],
    };
    const encoded = utf8.encode(JSON.stringify(payload));
    const split = tier === "pro" ? encoded.findIndex((byte) => byte > 127) + 1 : 20;
    const body = response(payload, {
      parts: [encoded.subarray(0, split), encoded.subarray(split)],
    });
    h.state.reply = () => body;
    const result = await h.execute('{"query":" probe ","count":2}', bound, tier, 5, h.capture, {
      signal: who.signal,
      ...options,
    });
    assert.notEqual(result.isError, true);
    const sent = h.state.requests.at(-1);
    assert.equal(sent.url, `${bound.baseUrl}/tools/search${tier === "pro" ? "_pro" : ""}`);
    assert.equal(sent.init.redirect, "manual");
    assert.equal(sent.init.method, "POST");
    assert.equal(sent.init.headers.authorization, `Bearer ${bound.apiKey}`);
    assert.equal(sent.body.text_query, "probe");
    assert.equal(sent.body.limit, 2);
    assert.equal(sent.body.timeout_seconds, 20);
    assert.equal(Object.hasOwn(sent.body, "sites"), tier === "pro");
    assert.equal(Object.hasOwn(sent.body, "include_content"), tier === "basic");
    assert.equal(Object.hasOwn(sent.body, "time_window"), tier === "pro");
    if (tier === "pro") {
      assert.deepEqual(sent.body.sites, options.sites);
      assert.deepEqual(sent.body.time_window, options.timeWindow);
      assert.ok(result.output.indexOf("first正文") >= 0);
      assert.ok(result.output.indexOf("second正文") > result.output.indexOf("first正文"));
      assert.equal(result.output.includes("DECOY-PRO-TEXT"), false);
    } else {
      assert.equal(sent.body.include_content, options.includeContent ?? false);
      assert.equal(result.output.includes("selected Basic正文"), options.includeContent === true);
    }
    assert.equal(body.state.released, 1);
    idle(h, who);
  }
  assert.equal(h.clock.created.length, cases.length);
  assert.ok(h.clock.created.every((ms) => ms === 30000));
  assert.equal(h.clock.clears, cases.length);
});

test("S3: fields, result count and complete output obey UTF8 limits with visible omissions", async () => {
  const h = await closedModules();
  const payload = {
    search_results: Array.from({ length: 20 }, (_, n) =>
      item({
        url: `https://docs.example.com/page-${n}/` + "u".repeat(1700) + `?k=${n}`,
        title: "甲".repeat(400),
        snippet: "乙".repeat(800),
        date: "丙".repeat(100),
        authority: "丁".repeat(100),
        site_name: "戊".repeat(100),
        chunks: [{ text: "🐜".repeat(2000), score: 1 }],
      }),
    ),
  };
  h.state.reply = () => response(payload);
  const result = await h.execute({ query: "庚".repeat(1000) }, bound, "pro", 20, h.capture);
  assert.notEqual(result.isError, true);
  assert.ok(bytes(result.output) <= 16 * 1024);
  assert.match(result.output, /截断|省略/);
  assert.equal(result.output.includes("�"), false);
  assert.ok((result.output.match(/庚/gu) ?? []).length * 3 <= 512);
  const completeUrls = new Set(payload.search_results.map((entry) => entry.url));
  const visibleUrls =
    result.output.match(/https:\/\/docs\.example\.com\/page-\d+\/u+(?:\?k=\d+)?/gu) ?? [];
  assert.ok(visibleUrls.length > 0);
  for (const url of visibleUrls)
    assert.ok(completeUrls.has(url), "Global budget must retain whole URLs");
  h.state.reply = () =>
    response({
      search_results: [
        item({
          title: "甲".repeat(400),
          snippet: "乙".repeat(800),
          date: "丙".repeat(100),
          authority: "丁".repeat(100),
          site_name: "戊".repeat(100),
          chunks: [{ text: "🐜".repeat(2000), score: 1 }],
        }),
      ],
    });
  const one = await h.execute({ query: "probe" }, bound, "pro", 1, h.capture);
  for (const [symbol, size, max] of [
    ["甲", 3, 512],
    ["乙", 3, 1024],
    ["丙", 3, 128],
    ["丁", 3, 128],
    ["戊", 3, 128],
    ["🐜", 4, 2048],
  ])
    assert.ok((one.output.match(new RegExp(symbol, "gu")) ?? []).length * size <= max);
  h.state.reply = () =>
    response({
      search_results: [
        item({ url: "https://long.example/" + "u".repeat(2100) }),
        item({ url: "javascript:invalid" }),
        item({ url: "https://valid.example/complete" }),
      ],
    });
  const urls = await h.execute({ query: "probe" }, bound, "pro", 3, h.capture);
  assert.equal(urls.output.includes("https://long.example/"), false);
  assert.equal(urls.output.includes("javascript:"), false);
  assert.ok(urls.output.includes("https://valid.example/complete"));
  assert.match(urls.output, /省略/);
  h.state.reply = () =>
    response({ search_results: [item(), item({ url: "https://extra.example" })] });
  const limited = await h.execute({ query: "probe", count: 1 }, bound, "pro", 5, h.capture);
  assert.equal(limited.output.includes("https://extra.example"), false);
  assert.match(limited.output, /省略/);
  idle(h);
});

test("S3: raw JSON byte limits, strict UTF8 and schemas never invent empty or free results", async () => {
  const h = await closedModules();
  const envelope = JSON.stringify({ search_results: [item({ chunks: [{ text: "", score: 1 }] })] });
  const atLimit = JSON.stringify({
    search_results: [
      item({
        chunks: [{ text: "p".repeat(512 * 1024 - bytes(envelope)), score: 1 }],
      }),
    ],
  });
  const overLimit = utf8.encode(
    JSON.stringify({
      search_results: [
        item({
          chunks: [{ text: "p".repeat(512 * 1024 + 1 - bytes(envelope)), score: 1 }],
        }),
      ],
    }),
  );
  assert.equal(bytes(atLimit), 512 * 1024);
  assert.equal(overLimit.byteLength, 512 * 1024 + 1);
  for (const body of [
    response("not-json " + bound.apiKey),
    response({}),
    response(null),
    response({ search_results: null }),
    response({ search_results: [item({ url: "javascript:invalid" })] }),
    response({}, { parts: [new Uint8Array([0xff])] }),
    response({}, { length: String(512 * 1024 + 1) }),
    response({}, { parts: [overLimit.subarray(0, 512 * 1024), overLimit.subarray(512 * 1024)] }),
  ]) {
    const who = caller();
    h.state.reply = () => body;
    const result = await h.execute({ query: "probe" }, bound, "pro", 5, h.capture, {
      signal: who.signal,
    });
    errorResult(result);
    assert.match(result.output, /未知|无法确认/);
    assert.doesNotMatch(result.output, /未找到结果|空结果不计费/);
    assert.ok(body.state.cancelled + body.state.bodyCancelled >= 1);
    idle(h, who);
    if (body.state.reads > 0) assert.equal(body.state.released, 1);
    if (body.headers.get("content-length")) assert.equal(body.state.reads, 0);
  }
  h.state.reply = () => response(atLimit);
  const boundary = await h.execute({ query: "probe" }, bound, "pro", 1, h.capture);
  assert.notEqual(boundary.isError, true);
  assert.ok(boundary.output.includes("https://docs.example.com/page"));
  assert.ok(bytes(boundary.output) <= 16 * 1024);
  const empty = response({ search_results: [] });
  h.state.reply = () => empty;
  const result = await h.execute({ query: "probe" }, bound, "basic", 5, h.capture);
  assert.notEqual(result.isError, true);
  assert.match(result.output, /不计费/);
  assert.equal(empty.state.released, 1);
  idle(h);
});

test("S3: network and non-200 failures release resources without exposing external errors", async () => {
  const h = await closedModules();
  h.state.reply = () => {
    throw new Error("secret " + bound.apiKey);
  };
  const who = caller();
  const failed = await h.execute({ query: "probe" }, bound, "pro", 5, h.capture, {
    signal: who.signal,
  });
  errorResult(failed);
  assert.match(failed.output, /未知|无法确认/);
  assert.doesNotMatch(failed.output, /不计费|免费/);
  idle(h, who);
  for (const status of [201, 302, 401, 429, 504]) {
    const body = response("secret " + bound.apiKey, { status, cancelError: true });
    h.state.reply = () => body;
    const result = await h.execute({ query: "probe" }, bound, "basic", 5, h.capture);
    errorResult(result);
    assert.ok(result.output.includes(String(status)));
    assert.doesNotMatch(result.output, /不计费|免费/);
    assert.equal(body.state.reads, 0);
    assert.ok(body.state.bodyCancelled >= 1);
    idle(h);
    await Promise.resolve();
  }
});

test("S3: pre-cancellation and cancellation during fetch/read retain the original cause", async () => {
  const h = await closedModules();
  const pre = caller(),
    cause = new Error("Controlled caller cancellation");
  pre.controller.abort(cause);
  await assert.rejects(
    () => h.execute(null, bound, "pro", 5, h.capture, { signal: pre.signal }),
    (error) => error === cause,
  );
  assert.equal(h.state.requests.length, 0);
  assert.equal(h.clock.created.length, 0);
  idle(h, pre);
  const waitingFetch = deferred(),
    who = caller();
  h.state.reply = () => waitingFetch.promise;
  const pending = h.execute({ query: "probe" }, bound, "pro", 5, h.capture, { signal: who.signal });
  await until(() => h.state.requests.length === 1);
  who.controller.abort(cause);
  await assert.rejects(pending, (error) => error === cause);
  idle(h, who);
  assert.equal(h.state.requests[0].init.signal.aborted, true);
  const late = response({}, { cancelError: true });
  waitingFetch.resolve(late);
  await until(() => late.state.bodyCancelled === 1);
  assert.equal(late.state.reads, 0);
  const waitingRead = deferred(),
    reading = caller();
  const body = response({}, { readWait: waitingRead, cancelError: true });
  h.state.reply = () => body;
  const read = h.execute({ query: "probe" }, bound, "pro", 5, h.capture, {
    signal: reading.signal,
  });
  await until(() => body.state.reads === 1);
  reading.controller.abort(cause);
  await assert.rejects(read, (error) => error === cause);
  assert.ok(body.state.cancelled >= 1);
  assert.equal(body.state.released, 1);
  idle(h, reading);
  waitingRead.reject(new Error("Controlled late read rejection"));
  await Promise.resolve();
});

test("S3: one 30s deadline covers uncooperative fetch, body read and cancellation cleanup", async () => {
  const h = await closedModules();
  const fetchWait = deferred(),
    who = caller();
  h.state.reply = () => fetchWait.promise;
  const fetch = h.execute({ query: "probe" }, bound, "pro", 5, h.capture, { signal: who.signal });
  await until(() => h.state.requests.length === 1 && h.clock.timers.size === 1);
  h.clock.fire();
  const timed = await fetch;
  errorResult(timed);
  assert.match(timed.output, /超时/);
  idle(h, who);
  assert.match(timed.output, /未知|无法确认/);
  assert.doesNotMatch(timed.output, /不计费|免费/);
  const late = response({}, { cancelError: true });
  fetchWait.resolve(late);
  await until(() => late.state.bodyCancelled === 1);
  const readWait = deferred(),
    reading = caller();
  const stalled = response({}, { readWait, cancelWait: deferred() });
  h.state.reply = () => stalled;
  const read = h.execute({ query: "probe" }, bound, "pro", 5, h.capture, {
    signal: reading.signal,
  });
  await until(() => stalled.state.reads === 1);
  h.clock.fire();
  const readResult = await read;
  errorResult(readResult);
  assert.match(readResult.output, /超时/);
  assert.match(readResult.output, /未知|无法确认/);
  assert.ok(stalled.state.cancelled >= 1);
  assert.equal(stalled.state.released, 1);
  idle(h, reading);
  readWait.reject(new Error("Controlled abandoned read rejection"));
  await Promise.resolve();
  const cleaning = caller(),
    cleanupWait = deferred();
  const cleanup = response("discarded", { status: 429, cancelWait: cleanupWait });
  h.state.reply = () => cleanup;
  const close = h.execute({ query: "probe" }, bound, "pro", 5, h.capture, {
    signal: cleaning.signal,
  });
  await until(() => cleanup.state.bodyCancelled >= 1);
  h.clock.fire();
  const closeResult = await close;
  errorResult(closeResult);
  assert.match(closeResult.output, /超时/);
  assert.match(closeResult.output, /未知|无法确认/);
  idle(h, cleaning);
  assert.deepEqual(h.clock.created, [30000, 30000, 30000]);
  assert.equal(h.clock.clears, 3);
});

test("S3: actual dispatch rejects late approval after cancellation, turn replacement or execution loss", async () => {
  for (const change of ["cancel", "turn", "lease"]) {
    const h = await closedModules(),
      who = caller(),
      decision = deferred();
    const cause = new Error("Controlled turn cancellation");
    h.state.currentSignal = who.signal;
    h.state.decide = () => decision.promise;
    h.worker.turnSearch = { bound, plan: h.plan({ allowed_domains: ["one.example"] }) };
    const pending = h.dispatch(h.worker, '{"query":"probe"}');
    await until(() => h.state.approvals.length === 1);
    assert.equal(h.state.approvals[0].signal, who.signal);
    if (change === "cancel") who.controller.abort(cause);
    if (change === "turn") h.worker.turnSearch = { bound, plan: h.plan() };
    if (change === "lease") h.state.authorized = false;
    decision.resolve("approved_for_session");
    await assert.rejects(pending, (error) =>
      change === "cancel"
        ? error === cause
        : change === "lease"
          ? error === h.lost
          : typeof error?.message === "string" && error.message.length > 0,
    );
    assert.equal(h.state.requests.length, 0);
    assert.equal(h.state.sessionApproved.size, 0);
    idle(h, who);
  }
});

test("S3: actual dispatch preserves permission denial and approval keys cover the full request", async () => {
  const h = await closedModules(),
    who = caller();
  h.state.currentSignal = who.signal;
  const originalPlan = h.plan({
    allowed_domains: ["one.example", "two.example"],
    time_window: { start: "2024-02", end: "2025" },
  });
  h.worker.turnSearch = { bound, plan: originalPlan };
  for (const args of [
    "null",
    "[]",
    '{"query":"probe","count":0}',
    '{"query":"probe","sites":["one.example"]}',
  ])
    errorResult(await h.dispatch(h.worker, args));
  assert.equal(h.state.approvals.length, 0);
  assert.equal(h.state.requests.length, 0);
  errorResult(await h.dispatch(h.worker, '{"query":"probe"}', "plan"));
  h.deps.approvalHandler = undefined;
  errorResult(await h.dispatch(h.worker, '{"query":"probe"}'));
  h.deps.approvalHandler = async (request) => {
    h.state.approvals.push(request);
    return h.state.decide(request);
  };
  h.state.decide = async () => "unrecognized";
  errorResult(await h.dispatch(h.worker, '{"query":"probe"}'));
  assert.equal(h.state.requests.length, 0);
  assert.equal(h.state.sessionApproved.size, 0);
  h.state.decide = async () => "approved_for_session";
  h.state.sessionApproved.add("web_search:probe");
  h.state.reply = () =>
    response({
      search_results: [
        item({ text: "visible Basic正文", chunks: [{ text: "visible Pro正文", score: 1 }] }),
      ],
    });
  const decision = deferred();
  h.state.decide = () => decision.promise;
  h.worker.turnSearch = {
    bound,
    plan: {
      ...originalPlan,
      sites: ["one.example", "two.example"],
      timeWindow: { start: "2024-02", end: "2025" },
    },
  };
  const pending = h.dispatch(h.worker, '{"query":" probe ","count":5}');
  await until(() => h.state.approvals.length === 2);
  const preview = h.state.approvals.at(-1).preview;
  assert.equal(typeof preview, "string");
  assert.match(preview, /最多\s*5\s*条/);
  assert.match(preview, /Pro.*正文片段/);
  for (const value of ["one.example", "two.example", "2024-02", "2025"])
    assert.ok(preview.includes(value));
  assert.equal(preview.includes(bound.apiKey), false);
  h.worker.turnSearch.plan.sites[0] = "changed-during-approval.example";
  h.worker.turnSearch.plan.timeWindow.start = "2030";
  h.worker.turnSearch.plan.includeContent = true;
  decision.resolve("approved_for_session");
  const first = await pending;
  assert.notEqual(first.isError, true);
  assert.ok(first.output.includes("visible Pro正文"));
  assert.deepEqual(h.state.requests.at(-1).body.sites, ["one.example", "two.example"]);
  assert.deepEqual(h.state.requests.at(-1).body.time_window, { start: "2024-02", end: "2025" });
  assert.equal(Object.hasOwn(h.state.requests.at(-1).body, "include_content"), false);
  assert.equal(h.state.approvals.at(-1).signal, who.signal);
  const approvals = h.state.approvals.length;
  h.state.decide = async () => "approved_for_session";
  h.worker.turnSearch = { bound, plan: originalPlan };
  await h.dispatch(h.worker, '{"query":"probe"}');
  assert.equal(h.state.approvals.length, approvals); // Canonical query and fallback 5 reuse the new key.
  const variants = [
    [
      bound,
      { allowed_domains: ["one.example", "two.example"], time_window: originalPlan.timeWindow },
      6,
    ],
    [bound, { allowed_domains: ["other.example"], time_window: originalPlan.timeWindow }, 5],
    [bound, { time_window: { start: "2024-02", end: "2026" } }, 5],
    [bound, { time_window: { start: "2024-02" } }, 5],
    [bound, { time_window: { end: "2025" } }, 5],
    [bound, { engine: "basic", include_content: false }, 5],
    [bound, { engine: "basic", include_content: true }, 5],
    [
      { ...bound, baseUrl: "https://api.moonshot.ai/v1" },
      { engine: "basic", include_content: true },
      5,
    ],
    [bound, { allowed_domains: ["a.example", "b.example"], time_window: { end: "2025" } }, 17],
  ];
  for (const [model, options, count] of variants) {
    h.worker.turnSearch = { bound: model, plan: h.plan(options, model.baseUrl) };
    assert.notEqual(
      (await h.dispatch(h.worker, JSON.stringify({ query: "probe", count }))).isError,
      true,
    );
    const approved = h.state.approvals.at(-1).preview,
      sent = h.state.requests.at(-1).body;
    if (options.time_window) {
      for (const value of Object.values(options.time_window)) assert.ok(approved.includes(value));
      assert.deepEqual(sent.time_window, { ...options.time_window });
    }
    if (options.engine === "basic") {
      assert.match(approved, options.include_content ? /正文.*开启/ : /正文.*关闭/);
      assert.equal(sent.include_content, options.include_content);
    }
    if (count === 17) {
      const request = h.state.approvals.at(-1);
      assert.equal(request.tool, "web_search");
      assert.equal(request.path, "probe");
      assert.match(approved, /最多\s*17\s*条/);
      assert.match(approved, /Pro.*正文片段/);
      assert.deepEqual(sent.sites, ["a.example", "b.example"]);
      for (const site of sent.sites) assert.ok(approved.includes(site));
      assert.equal(approved.includes(bound.apiKey), false);
      // The one authorized host write is a new, fixed, reviewable Ink input; never overwritten or removed.
      writeFileSync(
        fixtureEvidencePath("CODANT_TEST_SEARCH_EVIDENCE_DIR", "approval-preview.json"),
        JSON.stringify({ tool: request.tool, path: request.path, preview: request.preview }) + "\n",
        { flag: "wx" },
      );
    }
  }
  assert.equal(h.state.approvals.length, approvals + variants.length);
  for (const mode of ["auto", "full"])
    assert.notEqual((await h.dispatch(h.worker, '{"query":"probe"}', mode)).isError, true);
  assert.equal(h.state.approvals.length, approvals + variants.length);
  assert.equal(h.state.requests.length, 4 + variants.length);
  assert.equal(h.state.requests.at(-1).url, "https://api.moonshot.cn/v1/tools/search_pro");
  assert.ok(h.state.executionChecks >= h.state.requests.length * 3);
  idle(h, who);
});

test("S3 budget follow-up: complete Kimi blocks survive actual maximum hooks and worker pruning", async () => {
  const urlPrefix = "https://docs.example.com/maximum/";
  const maximumUrl = urlPrefix + "u".repeat(2048 - bytes(urlPrefix));
  const maximumBodyPrefix = "MAXIMUM-BODY-";
  const cases = [
    {
      name: "ASCII long URLs",
      query: "probe",
      marker: "ASCII-BODY-",
      results: Array.from({ length: 20 }, (_, n) =>
        item({
          url: `https://docs.example.com/ascii-${n}/` + "u".repeat(1800) + `?ref=${n}`,
          title: `ASCII ${n}`,
          snippet: "s".repeat(128),
          chunks: [{ text: "ASCII-BODY-" + "a".repeat(400), score: 1 }],
        }),
      ),
    },
    {
      name: "multibyte text",
      query: "probe",
      marker: "MULTIBYTE-BODY-",
      results: Array.from({ length: 20 }, (_, n) =>
        item({
          url: `https://docs.example.com/multibyte-${n}`,
          title: "甲".repeat(400),
          snippet: "乙".repeat(800),
          date: "丙".repeat(100),
          authority: "丁".repeat(100),
          site_name: "戊".repeat(100),
          chunks: [{ text: "MULTIBYTE-BODY-" + "🐜蚁".repeat(1000), score: 1 }],
        }),
      ),
    },
    {
      name: "maximum single ASCII result",
      query: "q".repeat(512),
      marker: maximumBodyPrefix,
      results: [
        item({
          url: maximumUrl,
          title: "t".repeat(512),
          snippet: "s".repeat(1024),
          date: "d".repeat(128),
          authority: "a".repeat(128),
          site_name: "n".repeat(128),
          chunks: [
            { text: maximumBodyPrefix + "b".repeat(2048 - maximumBodyPrefix.length), score: 1 },
          ],
        }),
      ],
    },
  ];
  assert.equal(bytes(maximumUrl), 2048);
  for (const fixture of cases) {
    const h = await closedModules(),
      who = caller();
    h.state.currentSignal = who.signal;
    h.worker.turnSearch = { bound, plan: h.plan({ count: fixture.results.length }) };
    const payload = { search_results: fixture.results };
    assert.ok(bytes(JSON.stringify(payload)) < 512 * 1024);
    const body = response(payload);
    h.state.reply = () => body;
    const hookText = "H".repeat(h.postInjectLimit + 64);
    let executions = 0,
      preCalls = 0,
      postCalls = 0,
      injected;
    const engine = new h.HookEngine(
      { post_tool_use: [{ command: ["memory-only-fixture"] }] },
      {
        log: () => {
          h.state.outsideCalls++;
          throw new Error("Hook diagnostics are unavailable");
        },
      },
    );
    const memoryExecutor = async (entry, payload, options) => {
      executions++;
      assert.deepEqual(Array.from(entry.command), ["memory-only-fixture"]);
      assert.equal(payload.hook_event_name, "post_tool_use");
      assert.equal(payload.tool_name, "web_search");
      assert.equal(options.signal.aborted, false);
      return { code: 0, stdout: hookText, stderr: "", timedOut: false, outcome: "succeeded" };
    };
    // Worker supplies a real execute callback; this bridge never calls it or any real hook action.
    const bridge = {
      get enabled() {
        return engine.enabled;
      },
      preToolUse: (payload, _workerExecute) => {
        preCalls++;
        return engine.preToolUse(payload, memoryExecutor);
      },
      postToolUse: async (payload, _workerExecute) => {
        postCalls++;
        injected = await engine.postToolUse(payload, memoryExecutor);
        return injected;
      },
    };
    try {
      const outcome = await h.worker.executeWithHooksResult(
        "web_search",
        JSON.stringify({
          query: fixture.query,
          count: fixture.results.length,
        }),
        { taskId: "task-s3", generation: 3, mode: "auto", sessionId: "session-s3", engine: bridge },
      );
      assert.equal(outcome.isError, false, fixture.name);
      assert.equal(preCalls, 1);
      assert.equal(postCalls, 1);
      assert.equal(executions, 1);
      assert.equal(injected, "[hooks] " + "H".repeat(h.postInjectLimit));
      assert.ok(outcome.output.endsWith("\n" + injected));
      const searchOutput = outcome.output.slice(0, -(1 + injected.length));
      const searchLimit = h.toolResultLimit - h.postInjectLimit - "\n[hooks] ".length;
      assert.ok(searchOutput.length <= searchLimit, fixture.name);
      assert.ok(bytes(searchOutput) <= 16 * 1024, fixture.name);
      assert.ok(outcome.output.length <= h.toolResultLimit, fixture.name);
      assert.equal(h.prune(outcome.output), outcome.output, fixture.name);
      assert.match(searchOutput, /省略|截断/);
      assert.ok(searchOutput.includes("正文摘录："));
      assert.ok(searchOutput.includes(fixture.marker));
      assert.equal(searchOutput.includes("�"), false);
      const urls = searchOutput.match(/https?:\/\/[^\s（）]+/gu) ?? [];
      const completeUrls = new Set(fixture.results.map((entry) => entry.url));
      assert.ok(urls.length > 0);
      for (const url of urls) assert.ok(completeUrls.has(url), fixture.name);
      if (fixture.query.length === 512) assert.ok(searchOutput.includes(maximumUrl));
      assert.equal(h.state.requests.length, 1);
      assert.equal(h.state.requests[0].body.text_query, fixture.query);
      assert.equal(h.state.requests[0].body.limit, fixture.results.length);
      assert.equal(h.state.approvals.length, 0);
      assert.equal(body.state.released, 1);
    } finally {
      engine.close();
      await engine.drain();
    }
    idle(h, who);
  }
});
