// DDD18 S6a NEW: actual data/collector/history leaves in a sealed memory-only VM.
// Author/root must read the final same-SHA source before the first test execution.
// No adapters, real Worker/tools, model-view filesystem, host writes, or cleanup.
// The exec follow-up uses only a fixed memory kernel and dedicated DENY filesystem/OS routes.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const ts = createRequire(import.meta.url)(compilerEntry);
assert.equal(ts.version, "5.9.3");
const core = new URL("../../packages/core/src/", import.meta.url);
const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
assert.equal(
  JSON.parse(readFileSync(new URL("../package.json", core), "utf8")).dependencies.zod,
  "4.6.5",
);
const sources = new Map();
for (const name of [
  "model/types",
  "context/native-search-schema",
  "context/model-view-schema",
  "context/estimate",
  "context/history-view",
  "context/request-view",
  "ant/model-step",
  "ant/events",
  "ant/scout",
  "ant/history-manager",
  "ant/context-budget",
  "ant/microcompact",
  "exec/run",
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
  sources.set(url.href, result.outputText);
}

const dir = "/memory-s6a";
const id = "session";
const memoryPath = `${dir}/${id}.jsonl`;
async function closedModules(seed = "", withExec = false) {
  const state = {
    raw: Buffer.from(seed, "utf8"),
    outside: 0,
    opens: 0,
    closes: 0,
    mkdirs: 0,
    tailReads: 0,
    appends: 0,
    savedReads: 0,
    fail: undefined,
  };
  const failure = new Error("Owned memory append failure");
  const outside = () => {
    state.outside++;
    throw new Error("Outside the S6a memory fixture");
  };
  const join = (directory, name) =>
    directory === dir && name === `${id}.jsonl` ? memoryPath : outside();
  const memoryFS = {
    stat: outside,
    rename: outside,
    writeFile: outside,
    mkdir: async (directory, options) => {
      if (directory !== dir || options?.recursive !== true) return outside();
      state.mkdirs++;
    },
    open: async (path, flags) => {
      if (path !== memoryPath || flags !== "a+") return outside();
      state.opens++;
      let closed = false;
      const owned = () => {
        if (closed) return outside();
      };
      return {
        stat: async () => {
          owned();
          return { size: state.raw.length };
        },
        read: async (buffer, offset, length, position) => {
          owned();
          if (
            buffer.length !== 1 ||
            offset !== 0 ||
            length !== 1 ||
            position !== state.raw.length - 1
          )
            return outside();
          state.tailReads++;
          if (state.fail === "tail") return { bytesRead: 0, buffer };
          buffer[0] = state.raw[position];
          return { bytesRead: 1, buffer };
        },
        appendFile: async (text, encoding) => {
          owned();
          if (
            typeof text !== "string" ||
            encoding !== "utf8" ||
            Buffer.byteLength(text) > 128 * 1024
          )
            return outside();
          if (state.fail === "append") throw failure;
          if (state.raw.length + Buffer.byteLength(text) > 256 * 1024) return outside();
          state.raw = Buffer.concat([state.raw, Buffer.from(text, "utf8")]);
          state.appends++;
        },
        close: async () => {
          owned();
          closed = true;
          state.closes++;
        },
      };
    },
  };
  if (state.raw.length > 128 * 1024) return outside();
  const context = createContext(
    {
      URL,
      Buffer: Object.freeze({
        byteLength: (value, encoding) => Buffer.byteLength(value, encoding),
        alloc: (length) => (length === 1 ? Buffer.alloc(1) : outside()),
      }),
      process: new Proxy({}, { get: outside }),
      fetch: outside,
      setTimeout: outside,
      clearTimeout: outside,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  const moduleUrl = (name) => new URL(`${name}.ts`, core).href;
  let uuid = 0;
  const replacements = new Map([
    ["node:fs/promises", memoryFS],
    ["node:path", { join, isAbsolute: (path) => typeof path === "string" && path.startsWith("/") }],
    ["node:crypto", { randomUUID: () => `memory-${++uuid}` }],
    [
      moduleUrl("ant/session-history"),
      {
        readSavedSessionFile: async (directory, sessionId) => {
          if (directory !== dir || sessionId !== id) return outside();
          state.savedReads++;
          return state.raw.toString("utf8");
        },
      },
    ],
    [moduleUrl("ant/model-view"), { readModelView: outside }],
    [moduleUrl("model/config"), { loadProjectConfig: outside }],
    [moduleUrl("ant/context"), { discoverProjectDoc: outside }],
    [moduleUrl("ant/tools"), { executeScoutTool: outside, scoutToolSpecs: outside }],
    [
      moduleUrl("ant/memory-tools"),
      {
        executeMemoryToolV2: outside,
        memoryToolSpecsV2: outside,
        memoryReadingEnabled: outside,
        searchWorkspaceMemory: outside,
      },
    ],
    [moduleUrl("ant/file-version"), { sameFileMetadata: outside }],
  ]);
  let execState;
  let modelClient;
  if (withExec) {
    execState = {
      workerCalls: 0,
      leases: 0,
      closes: 0,
      completed: 0,
      failed: 0,
      history: undefined,
    };
    modelClient = new Proxy({}, { get: outside });
    class MemoryBus {
      submit() {
        return { id: "memory-task" };
      }
      claim() {
        return { generation: 1 };
      }
      state() {
        return { tasks: [{ id: "memory-task" }] };
      }
      executionSnapshot() {
        return { status: "claimed", lease: { agentId: "memory-worker", generation: 1 } };
      }
      complete() {
        execState.completed++;
      }
      fail() {
        execState.failed++;
      }
    }
    class MemoryWorker {
      id = "memory-worker";
      async runTask(_task, _claimed, input) {
        execState.workerCalls++;
        execState.history = input.initialHistory;
        return {
          kind: "answer",
          reply: "内存审阅完成",
          hadToolActivity: false,
          history: input.initialHistory ?? [],
        };
      }
    }
    class MemoryLease {
      failure = undefined;
      constructor() {
        execState.leases++;
      }
      assertCurrent() {}
      close() {
        if (execState.closes !== 0) return outside();
        execState.closes++;
      }
    }
    class MemoryBusStorageError extends Error {}
    class MemoryBusError extends Error {}
    replacements.set("memory:exec-fs", { mkdir: outside, writeFile: outside });
    replacements.set("memory:exec-path", { join: outside, resolve: outside });
    replacements.set("memory:exec-os", { homedir: outside });
    replacements.set(moduleUrl("bus/index"), {
      PheromoneBus: MemoryBus,
      systemClock: () => ({ now: () => 1 }),
    });
    replacements.set(moduleUrl("ant/worker"), { WorkerAnt: MemoryWorker });
    replacements.set(moduleUrl("ant/execution-lease"), { ExecutionLease: MemoryLease });
    replacements.set(moduleUrl("bus/command-draft"), { BusStorageError: MemoryBusStorageError });
    replacements.set(moduleUrl("bus/signals"), { BusError: MemoryBusError });
  }
  for (const [identifier, exports] of replacements) {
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
  function getModule(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let code = sources.get(identifier);
    if (code === undefined) {
      if (!identifier.startsWith(zodRoot) || !identifier.endsWith(".js")) return outside();
      code = readFileSync(new URL(identifier), "utf8");
    }
    const module = new SourceTextModule(code, {
      context,
      identifier,
      importModuleDynamically: outside,
    });
    modules.set(identifier, module);
    return module;
  }
  function link(specifier, referencing) {
    const parent = referencing.identifier;
    if (parent === moduleUrl("exec/run")) {
      if (specifier === "node:fs/promises") return modules.get("memory:exec-fs");
      if (specifier === "node:path") return modules.get("memory:exec-path");
      if (specifier === "node:os") return modules.get("memory:exec-os");
    }
    if (sources.has(parent)) {
      if (replacements.has(specifier)) return modules.get(specifier);
      if (specifier === "zod") return getModule(new URL("index.js", zodRoot).href);
      if (specifier.startsWith(".")) {
        const identifier = new URL(specifier, parent).href.replace(/\.js$/, ".ts");
        if (sources.has(identifier) || replacements.has(identifier)) return getModule(identifier);
      }
    } else if (parent.startsWith(zodRoot) && specifier.startsWith(".")) {
      const identifier = new URL(specifier, parent).href;
      if (identifier.startsWith(zodRoot) && identifier.endsWith(".js"))
        return getModule(identifier);
    }
    return outside();
  }
  const leaf = {};
  for (const [key, name] of Object.entries({
    types: "model/types",
    native: "context/native-search-schema",
    view: "context/model-view-schema",
    estimate: "context/estimate",
    request: "context/request-view",
    step: "ant/model-step",
    events: "ant/events",
    scout: "ant/scout",
    history: "ant/history-manager",
    micro: "ant/microcompact",
  })) {
    const module = getModule(moduleUrl(name));
    if (module.status === "unlinked") await module.link(link);
    await module.evaluate();
    leaf[key] = module.namespace;
  }
  if (withExec) {
    const module = getModule(moduleUrl("exec/run"));
    await module.link(link);
    await module.evaluate();
    leaf.exec = { runExec: module.namespace.runExec }; // No sessions-directory or persistence entry.
  }
  const history = leaf.history;
  return {
    state,
    failure,
    ...leaf,
    ...(withExec ? { execState, modelClient } : {}),
    scout: { collectStream: leaf.scout.collectStream }, // No Scout instance or execution entry point.
    history: {
      appendMessage: history.appendMessage,
      appendPersist: history.appendPersist,
      envelope: history.envelope,
      envelopesOf: history.envelopesOf,
      loadFromFile: history.loadFromFile,
      toModelMessages: history.toModelMessages,
      estimateHistoryTokens: history.estimateHistoryTokens,
      atomicRewrite: outside, // The actual rewrite export is never exposed or invoked.
    },
  };
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const idle = (h) => {
  assert.equal(h.state.outside, 0);
  assert.equal(h.state.opens, h.state.closes);
};
function payload(patch = {}) {
  return {
    version: 1,
    wire: "openai-responses",
    source: {
      provider: "openai",
      endpoint: "https://api.openai.com/v1/responses",
      model: "memory-model",
    },
    blocks: [
      {
        type: "message",
        id: "raw-message",
        content: [
          {
            type: "output_text",
            text: "原文",
            annotations: [
              {
                type: "url_citation",
                url: "https://docs.example/source",
                title: null,
                start_index: 0,
                end_index: 2,
                encrypted_index: "PRIVATE-CITATION",
              },
            ],
          },
        ],
        future_vendor_field: { nested: [null, true, 7, { encrypted: "PRIVATE-CONTENT" }] },
      },
    ],
    replayable: true,
    ...patch,
  };
}

test("S6a: private schemas preserve opaque data and current/legacy search contracts", async () => {
  const h = await closedModules();
  const native = payload();
  const before = JSON.stringify(native);
  assert.deepEqual(plain(h.native.nativeSearchSchema.parse(native)), native);
  const anthropic = payload({
    wire: "anthropic-messages",
    source: {
      provider: "anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "memory-model",
    },
    blocks: [{ type: "web_search_tool_result", tool_use_id: "srv", content: [], page_age: null }],
    stopReason: "pause_turn",
    tools: [{ type: "web_search_20250305", name: "web_search", future: null }],
  });
  assert.deepEqual(plain(h.native.nativeSearchSchema.parse(anthropic)), anthropic);
  for (const endpoint of [
    "https://user:secret@api.openai.com/v1/responses",
    "https://api.openai.com/v1/responses?q=x",
    "https://api.openai.com/v1/responses#x",
    "https://api.openai.com/v1/responses?",
    "https://api.openai.com/v1/responses#",
    "file:///memory.json",
    "HTTPS://API.OPENAI.COM/v1/responses",
    "https://api.openai.com:443/v1/responses",
  ])
    assert.equal(
      h.native.nativeSearchSchema.safeParse({ ...native, source: { ...native.source, endpoint } })
        .success,
      false,
      endpoint,
    );
  for (const bad of [
    { ...native, version: 2 },
    { ...native, wire: "openai-chat-completions" },
    { ...native, blocks: [{ type: 7 }] },
    { ...native, blocks: [null] },
    { ...native, replayable: "yes" },
    { ...native, source: { ...native.source, apiKey: "PRIVATE-KEY" } },
  ])
    assert.equal(h.native.nativeSearchSchema.safeParse(bad).success, false);

  const calls = [
    {
      callId: "legacy",
      wire: "openai-responses",
      status: "completed",
      action: { type: "search", query: "old" },
      results: [
        {
          url: "https://docs.example/source",
          title: "source",
          pageAge: "today",
          encryptedContent: "PRIVATE-RESULT",
        },
      ],
    },
    {
      callId: "pending",
      wire: "anthropic-messages",
      status: "in_progress",
      action: { type: "search" },
    },
    {
      callId: "active",
      wire: "openai-responses",
      status: "searching",
      action: { type: "search", queries: ["one", "two"] },
    },
    {
      callId: "failed",
      wire: "openai-responses",
      status: "failed",
      action: { type: "open_page" },
      error: "fixed",
    },
    {
      callId: "cut",
      wire: "openai-responses",
      status: "incomplete",
      action: { type: "open_page", url: null },
    },
    {
      callId: "unknown",
      wire: "anthropic-messages",
      status: "unknown",
      action: { type: "unknown" },
    },
    {
      callId: "empty",
      wire: "openai-responses",
      status: "completed",
      action: { type: "find_in_page", url: "https://docs.example/source", pattern: "p" },
      results: [],
    },
  ];
  const old = { role: "assistant", content: "旧正文", searchCalls: [calls[0]] };
  const current = {
    role: "assistant",
    content: "正文及来源 https://docs.example/source",
    searchCalls: calls,
    nativeSearch: native,
  };
  const view = {
    version: 1,
    kind: "codant-model-view",
    sessionId: id,
    createdAt: 1,
    sourceSnapshot: `${id}.arc-1.jsonl`,
    input: { algorithm: "sha256-json-v1", hash: "a".repeat(64), messageCount: 2 },
    history: [old, current].map((message, index) => ({
      id: `entry-${index}`,
      createdAt: 1,
      source: "assistant",
      message,
    })),
  };
  const viewBefore = JSON.stringify(view);
  const parsed = h.view.modelViewSchema.parse(view);
  assert.deepEqual(plain(parsed), view);
  assert.equal(Object.hasOwn(parsed.history[0].message, "nativeSearch"), false);
  assert.equal(Object.hasOwn(parsed.history[1].message.searchCalls[1], "results"), false);
  assert.deepEqual(plain(parsed.history[1].message.searchCalls[6].results), []);
  const damaged = {
    ...view,
    history: [
      { ...view.history[1], message: { ...current, nativeSearch: { ...native, version: 2 } } },
    ],
  };
  const recovered = h.view.modelViewSchema.parse(damaged).history[0].message;
  assert.equal(recovered.nativeSearch, undefined);
  const { nativeSearch: _private, ...publicFields } = current;
  assert.deepEqual(plain(recovered), publicFields);
  for (const bad of [
    { ...view, version: 2 },
    { ...view, sourceSnapshot: "other.arc-1.jsonl" },
    { ...view, history: [{ ...view.history[1], source: "user" }] },
    { ...view, history: [{ ...view.history[1], message: { ...current, content: 7 } }] },
    {
      ...view,
      history: [
        {
          ...view.history[1],
          message: { ...current, searchCalls: [{ ...calls[0], status: "invented" }] },
        },
      ],
    },
  ])
    assert.equal(h.view.modelViewSchema.safeParse(bad).success, false);
  assert.equal(JSON.stringify(native), before);
  assert.equal(JSON.stringify(view), viewBefore);
  idle(h);
});

test("S6a: actual collector retains private payload and native-only failures without publishing it", async () => {
  const h = await closedModules();
  const native = payload();
  const events = [];
  const emitter = new h.events.TurnEmitter(id, "turn", { emit: (event) => events.push(event) });
  let finished = 0;
  async function* success() {
    try {
      yield { kind: "text-delta", text: "正文 https://docs.example/source" };
      yield { kind: "native-search", payload: native };
      yield { kind: "finish", reason: "stop" };
    } finally {
      finished++;
    }
  }
  const result = await h.scout.collectStream(success(), emitter, "memory-model", []);
  assert.equal(result.nativeSearch, native);
  assert.deepEqual(plain(result.nativeSearch), native);
  assert.equal(result.text, "正文 https://docs.example/source");
  assert.deepEqual(
    events.map((event) => event.type),
    ["model/text-delta"],
  );
  assert.equal(JSON.stringify(events).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(events).includes("nativeSearch"), false);
  assert.equal(finished, 1);

  const partial = payload({ replayable: false });
  const cause = new Error("Owned stream failure");
  const history = [];
  const quiet = [];
  const quietEmitter = new h.events.TurnEmitter(id, "failed", {
    emit: (event) => quiet.push(event),
  });
  async function* failure() {
    try {
      yield { kind: "native-search", payload: partial };
      throw cause;
    } finally {
      finished++;
    }
  }
  await assert.rejects(
    h.scout.collectStream(failure(), quietEmitter, "memory-model", history),
    (error) => error === cause,
  );
  assert.equal(history.length, 2);
  assert.equal(history[0].role, "assistant");
  assert.equal(history[0].content, "");
  assert.equal(history[0].nativeSearch, partial);
  assert.equal(Object.hasOwn(history[0], "toolCalls"), false);
  assert.equal(Object.hasOwn(history[0], "searchCalls"), false);
  assert.equal(history[1].role, "system");
  assert.match(history[1].content, /本轮未完成/);
  assert.deepEqual(quiet, []);
  assert.equal(finished, 2);
  const truncated = [];
  assert.throws(
    () =>
      h.step.assertModelStep(
        { ...result, text: "", toolCalls: [], finishReason: "length", nativeSearch: partial },
        truncated,
      ),
    (error) => error instanceof h.types.ModelFailure && error.code === "INVALID",
  );
  assert.equal(truncated[0].nativeSearch, partial);
  assert.match(truncated[1].content, /本轮未完成/);
  idle(h);
});

test("S6a: actual append/load preserves legacy bytes, private blocks and ordinary pairing", async () => {
  for (const suffix of ["\n", ""]) {
    const old = [
      { ts: 1, role: "user", content: "旧请求" },
      { ts: 2, role: "assistant", content: "旧正文" },
    ];
    const seed = old.map((record) => JSON.stringify(record)).join("\n") + suffix;
    const h = await closedModules(seed);
    const prefix = Buffer.from(seed, "utf8");
    const native = payload({
      blocks: [{ type: "message", future: "汉".repeat(12000), nullable: null }],
    });
    const call = { callId: "ordinary", name: "memory_only_data", arguments: '{"value":1}' };
    const search = {
      callId: "search",
      wire: "openai-responses",
      status: "unknown",
      action: { type: "unknown" },
    };
    const assistant = {
      role: "assistant",
      content: "正文 https://docs.example/source",
      toolCalls: [call],
      searchCalls: [search],
      nativeSearch: native,
    };
    const tool = {
      role: "tool",
      toolCallId: call.callId,
      name: call.name,
      content: "已有结果数据；未执行工具",
    };
    assert.equal(h.estimate.withinItemLimit(assistant), false);
    await h.history.appendMessage(dir, id, assistant);
    await h.history.appendPersist(dir, id, h.history.envelope(tool, "tool"));
    assert.equal(h.state.raw.subarray(0, prefix.length).equals(prefix), true);
    const records = h.state.raw
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(records.slice(0, 2), old);
    assert.deepEqual(records[2].nativeSearch, native); // Audit append does not apply the 10K request limit.
    assert.deepEqual(records[2].toolCalls, [call]);
    assert.deepEqual(records[2].searchCalls, [search]);
    const rawBeforeLoad = Buffer.from(h.state.raw);
    const items = await h.history.loadFromFile(dir, id);
    assert.deepEqual(plain(h.history.toModelMessages(items)), [
      { role: "user", content: old[0].content },
      { role: "assistant", content: old[1].content },
      assistant,
      tool,
    ]);
    assert.equal(h.state.raw.equals(rawBeforeLoad), true);
    assert.equal(h.state.savedReads, 1);
    const beforeInvalid = {
      mkdirs: h.state.mkdirs,
      opens: h.state.opens,
      appends: h.state.appends,
    };
    const invalid = { ...assistant, nativeSearch: { ...native, version: 2 } };
    await assert.rejects(h.history.appendMessage(dir, id, invalid), (error) =>
      Array.isArray(error.issues),
    );
    await assert.rejects(
      h.history.appendPersist(dir, id, {
        id: "bad",
        createdAt: 1,
        source: "assistant",
        message: invalid,
      }),
      (error) => Array.isArray(error.issues),
    );
    assert.deepEqual(
      { mkdirs: h.state.mkdirs, opens: h.state.opens, appends: h.state.appends },
      beforeInvalid,
    );
    assert.equal(h.state.raw.equals(rawBeforeLoad), true);
    assert.equal(h.state.appends, 2);
    idle(h);
  }
});

test("S6a: damaged private records recover text and memory append failures close owned handles", async () => {
  const call = { callId: "ordinary", name: "memory_only_data", arguments: "{}" };
  const records = [
    {
      ts: 1,
      role: "assistant",
      content: "保留正文 https://docs.example/source",
      toolCalls: [call],
      nativeSearch: { ...payload(), version: 2 },
    },
    { ts: 2, role: "tool", toolCallId: call.callId, name: call.name, content: "已有结果" },
  ];
  const seed = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  const h = await closedModules(seed);
  const original = Buffer.from(h.state.raw);
  const restored = h.history.toModelMessages(await h.history.loadFromFile(dir, id));
  assert.deepEqual(plain(restored), [
    { role: "assistant", content: records[0].content, toolCalls: [call] },
    { role: "tool", toolCallId: call.callId, name: call.name, content: records[1].content },
  ]);
  assert.equal(Object.hasOwn(restored[0], "nativeSearch"), false);
  assert.equal(h.state.raw.equals(original), true);
  idle(h);
  for (const fail of ["tail", "append"]) {
    const owned = await closedModules(JSON.stringify({ ts: 1, role: "user", content: "旧记录" }));
    const before = Buffer.from(owned.state.raw);
    owned.state.fail = fail;
    await assert.rejects(
      owned.history.appendMessage(dir, id, {
        role: "assistant",
        content: "新记录",
        nativeSearch: payload(),
      }),
      (error) =>
        fail === "append" ? error === owned.failure : /读取会话末尾失败/.test(error.message),
    );
    assert.equal(owned.state.raw.equals(before), true);
    assert.equal(owned.state.opens, 1);
    assert.equal(owned.state.closes, 1);
    assert.equal(owned.state.appends, 0);
    assert.equal(owned.state.tailReads, 1);
    idle(owned);
  }
});

test("S6a: native JSON is charged whole and actual stripping/microcompact preserve pairing", async () => {
  const h = await closedModules();
  const call = { callId: "ordinary", name: "memory_only_data", arguments: "{}" };
  const nativeOnly = {
    role: "assistant",
    content: "来源 https://docs.example/source",
    nativeSearch: payload(),
  };
  const paired = { ...nativeOnly, toolCalls: [call] };
  const tool = { role: "tool", toolCallId: call.callId, name: call.name, content: "已有工具结果" };
  const before = JSON.stringify(paired);
  const { nativeSearch: _private, ...visible } = paired;
  assert.equal(
    h.estimate.estimateMessage(paired) - h.estimate.estimateMessage(visible),
    h.estimate.estimateText(JSON.stringify(paired.nativeSearch)),
  );
  assert.equal(
    h.history.estimateHistoryTokens(h.history.envelopesOf([paired, tool])),
    h.estimate.estimateMessage(paired) + h.estimate.estimateMessage(tool),
  );
  assert.deepEqual(plain(h.types.stripSearchCalls(nativeOnly)), {
    role: "assistant",
    content: nativeOnly.content,
  });
  const stripped = h.types.stripSearchCalls(paired);
  assert.deepEqual(plain(stripped), visible);
  assert.equal(stripped.toolCalls, paired.toolCalls);
  assert.equal(h.types.stripSearchCalls(tool), tool);
  assert.equal(JSON.stringify(paired), before);

  const huge = {
    ...paired,
    nativeSearch: payload({ blocks: [{ type: "opaque", encrypted: "汉".repeat(12000) }] }),
  };
  assert.ok(h.estimate.estimateMessage(huge) > 10000);
  assert.equal(h.estimate.withinItemLimit(huge), false);
  const anchor = { role: "user", content: "当前请求" };
  const hugeBefore = JSON.stringify(huge);
  const build = (assistant) =>
    h.request.buildRequestView({
      bound: { contextWindow: 64000, maxOutputTokens: 1024 },
      castePrompt: "memory instructions",
      history: [assistant, tool, anchor],
    });
  const under = build(paired);
  assert.equal(under.dropped, 0);
  assert.equal(under.request.messages.includes(paired), true);
  assert.equal(under.request.messages.includes(tool), true);
  const over = build(huge);
  assert.equal(over.dropped, 2);
  assert.equal(over.request.messages.includes(huge), false);
  assert.equal(over.request.messages.includes(tool), false);
  assert.equal(over.request.messages.includes(anchor), true);
  assert.equal(JSON.stringify(over.request).includes("encrypted"), false);
  assert.equal(JSON.stringify(huge), hugeBefore);

  const longTool = { ...tool, content: "安全的已有结果数据 ".repeat(200) };
  const recent = [0, 1, 2, 3, 4].map((index) => ({
    role: "assistant",
    content: `近期 ${index}`,
    nativeSearch: payload(),
  }));
  const history = [nativeOnly, paired, longTool, ...recent];
  const historyBefore = JSON.stringify(history);
  const compacted = h.micro.microcompact(history, 0.8);
  assert.ok(compacted); // A genuine old long tool result satisfies the unchanged clearing trigger.
  assert.equal(compacted.clearedResults, 1);
  assert.ok(compacted.savedEstimateTokens >= 256);
  assert.equal(compacted.history[0].nativeSearch, undefined);
  assert.equal(compacted.history[0].content, nativeOnly.content);
  assert.equal(compacted.history[1].nativeSearch, undefined);
  assert.equal(compacted.history[1].toolCalls, paired.toolCalls);
  assert.equal(compacted.history[2].toolCallId, call.callId);
  assert.match(compacted.history[2].content, /^\[旧工具输出已清理/);
  recent.forEach((message, index) => assert.equal(compacted.history[index + 3], message));
  assert.equal(JSON.stringify(history), historyBefore);
  idle(h);
});

test("S6a follow-up: actual exec input sanitizes native before request budgeting", async () => {
  for (const variant of ["valid", "absent", "version", "endpoint", "blocks"]) {
    const h = await closedModules("", true);
    const invalid = !["valid", "absent"].includes(variant);
    let native;
    if (variant !== "absent") {
      native = invalid
        ? payload({ blocks: [{ type: "opaque", future: "汉".repeat(12000), nullable: null }] })
        : payload();
      if (variant === "version") native.version = 2;
      if (variant === "endpoint") native.source.endpoint += "#invalid";
      if (variant === "blocks") native.blocks[0].type = 7;
    }
    const call = { callId: "ordinary", name: "memory_only_data", arguments: "{}" };
    const assistant = {
      role: "assistant",
      content: "普通正文 https://docs.example/source",
      toolCalls: [call],
      ...(native !== undefined ? { nativeSearch: native } : {}),
    };
    const tool = {
      role: "tool",
      toolCallId: call.callId,
      name: call.name,
      content: "已有工具结果",
    };
    const legacy = { role: "assistant", content: "无私有字段的旧正文" };
    const initialHistory = [assistant, tool, legacy];
    const before = JSON.stringify(initialHistory);
    const anchor = { role: "user", content: "当前请求" };
    const request = (history) =>
      h.request.buildRequestView({
        bound: { contextWindow: 64000, maxOutputTokens: 1024 },
        castePrompt: "memory instructions",
        history: [...history, anchor],
      });
    if (invalid) {
      assert.equal(h.native.nativeSearchSchema.safeParse(native).success, false);
      assert.equal(h.estimate.withinItemLimit(assistant), false);
      assert.equal(request(initialHistory).dropped, 2); // This bad private size really would evict the pair.
    }
    const result = await h.exec.runExec(
      { modelClient: h.modelClient },
      {
        prompt: anchor.content,
        mode: "confirm",
        ephemeral: true,
        workspaceRoot: dir,
        initialHistory,
      },
    );
    assert.deepEqual(plain(result), { exitCode: 0, reply: "内存审阅完成", taskId: "memory-task" });
    const captured = h.execState.history;
    assert.equal(captured.length, 3);
    assert.equal(captured[1], tool);
    assert.equal(captured[2], legacy);
    assert.equal(captured[0].toolCalls, assistant.toolCalls);
    if (invalid) {
      const { nativeSearch: _bad, ...visible } = assistant;
      assert.notEqual(captured[0], assistant);
      assert.equal(Object.hasOwn(captured[0], "nativeSearch"), false);
      assert.deepEqual(plain(captured[0]), visible);
    } else {
      assert.equal(captured[0], assistant);
      assert.equal(captured[0].nativeSearch, native);
      if (native !== undefined) assert.deepEqual(plain(captured[0].nativeSearch), native);
    }
    const projected = request(captured);
    assert.equal(projected.dropped, 0);
    for (const message of captured)
      assert.equal(projected.request.messages.includes(message), true);
    assert.equal(projected.request.messages.includes(anchor), true);
    assert.equal(JSON.stringify(initialHistory), before);
    assert.equal(assistant.nativeSearch, native);
    assert.equal(h.execState.workerCalls, 1);
    assert.equal(h.execState.leases, 1);
    assert.equal(h.execState.closes, 1);
    assert.equal(h.execState.completed, 1);
    assert.equal(h.execState.failed, 0);
    assert.equal(h.state.opens, 0);
    assert.equal(h.state.savedReads, 0);
    idle(h);
  }
});
