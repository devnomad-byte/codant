// DDD34 S4c2: real negotiation/RPC/projection/shared client and CLI/API render chain.
// Core discovery is an explicit finite RAM port: its entity implementation passed S4c1.
// No native socket, process, filesystem mutation, daemon, model, or cleanup is executed.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
const sources = [
  "api/protocol-initialization",
  "api/daily-protocol",
  "api/session-queue-protocol",
  "api/image-input-protocol",
  "api/daily-input-protocol",
  "api/permission-ceiling-protocol",
  "api/submission-protocol",
  "api/hunt-artifact-protocol",
  "api/hunt-protocol",
  "api/mcp-protocol",
  "api/exec-protocol",
  "api/session-event-protocol",
  "api/session-input-protocol",
  "api/network-protocol",
  "api/model-rpc",
  "api/model-list-protocol",
  "api/protocol",
  "api/feature-protocol-registry",
  "api/session-usage-protocol",
  "api/approval-notice-protocol",
  "api/file-suggestion-protocol",
  "api/skills-protocol",
  "api/task-plan-protocol",
  "api/session-plan-protocol",
  "api/task-observe-protocol",
  "api/hook-diagnostic-protocol",
  "api/workspace-diff-protocol",
  "api/model-discovery-protocol",
  "api/scheduler-protocol",
  "api/model-discovery-client",
  "api/model",
  "api/model-status-client",
  "api/framing",
  "cli/model",
  "cli/model-status",
  "core/context/file-attachment-schema",
  "core/context/file-suggestion-schema",
  "core/context/workspace-diff-schema",
  "api/command-rule-protocol",
  "api/desktop-protocol",
  "api/history-attachment-protocol",
  "api/log-protocol",
  "api/mcp-client",
  "api/mcp-ipc",
  "api/memory-usage-protocol",
  "api/model-capacity-client",
  "api/model-capacity-protocol",
  "api/model-list-page",
  "api/network-client",
  "api/sandbox-protocol",
  "api/session-handshake",
  "api/session-history-protocol",
  "api/task-change-protocol",
  "api/task-history-protocol",
  "cli/capacity-command",
  "cli/capacity-display",
  "cli/model-capacity",
  "core/context/history-attachment-schema",
  "core/context/memory-usage-schema",
  "core/context/task-change-schema",
  "core/context/task-history-schema",
  "core/desktop/grant-schema",
  "core/model/request-log",
  "core/model/types",
  "core/sandbox/command-rule-schema",
];
const sourceUrl = (name) => {
  const [pkg, ...rest] = name.split("/");
  return new URL(`../../${pkg}/src/${rest.join("/")}.ts`, import.meta.url).href;
};
const aliases = {
  "@codant/api/model": "api/model",
  "@codant/core/file-attachment": "core/context/file-attachment-schema",
  "@codant/core/file-suggestion": "core/context/file-suggestion-schema",
  "@codant/core/workspace-diff": "core/context/workspace-diff-schema",
  "@codant/core/memory-usage": "core/context/memory-usage-schema",
  "@codant/core/desktop/grant-schema": "core/desktop/grant-schema",
  "@codant/core/command-rules/schema": "core/sandbox/command-rule-schema",
  "@codant/core/task-history": "core/context/task-history-schema",
  "@codant/core/task-change": "core/context/task-change-schema",
  "@codant/api/mcp-ipc": "api/mcp-ipc",
  "@codant/core/model-request-log": "core/model/request-log",
  "@codant/core/history-attachment": "core/context/history-attachment-schema",
};
const allowed = new Set(sources.map(sourceUrl));
const plain = (value) => JSON.parse(JSON.stringify(value));
async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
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
async function until(predicate) {
  for (let i = 0; i < 24 && !predicate(); i++) await flush();
  assert.ok(predicate(), "finite RAM stage must be reached");
}
const settled = (...results) => until(() => results.every((result) => result.status !== "pending"));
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
      assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 150000);
      assert.ok(++next <= 128 && timers.size < 8);
      timers.set(next, { callback, at: now + ms });
      return next;
    },
    clear(id) {
      timers.delete(id);
    },
    async advance(target) {
      assert.ok(target >= now && target <= 140000);
      for (;;) {
        const due = [...timers]
          .filter(([, v]) => v.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        assert.ok(++calls <= 128);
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
const added = (id) => ({
  alias: `local/${id}`,
  model: id,
  contextWindow: 4096,
  known: false,
  source: "discovered",
  availability: "server-visible",
  contextBudget: { source: "conservative-local", serviceVerified: false },
});
const smallReports = () => [
  { provider: "local", status: "discovered", added: [added("tiny")], skippedNonChat: [] },
];

async function fixture() {
  const deny = () => assert.fail("S4c2 unreviewed source or native IO");
  const ram = clock();
  const state = {
    stdout: "",
    stderr: "",
    questions: [],
    answers: [],
    sockets: [],
    requests: [],
    frames: [],
    jobs: new Set(),
    discoveries: [],
    configReads: 0,
    localLists: 0,
    localClients: 0,
    localDrains: 0,
    localUse: [],
    reports: smallReports(),
    discoverWait: undefined,
    configWait: undefined,
    available: true,
    tty: false,
    localConfig: path.resolve("/RAM/daemon/config.toml"),
    configSource: path.resolve("/RAM/daemon/config.toml"),
  };
  const write = (key) => (value) => {
    assert.equal(typeof value, "string");
    assert.ok(Buffer.byteLength(state[key]) + Buffer.byteLength(value) < 128 * 1024);
    state[key] += value;
    return true;
  };
  const output = { stdout: { write: write("stdout") }, stderr: { write: write("stderr") } };
  let exports;
  const modelClient = {
    async readHuntCheckConfig() {
      assert.ok(++state.configReads <= 8);
      await state.configWait?.promise;
      return { configSource: state.configSource };
    },
    async discover(options) {
      assert.ok(state.discoveries.length < 8);
      assert.ok(options.signal instanceof AbortSignal);
      state.discoveries.push(options);
      return state.discoverWait === undefined ? state.reports : await state.discoverWait.promise;
    },
    list: deny,
    bind: deny,
    adapterFor: deny,
  };
  function server(deliver = () => true) {
    const messages = [];
    const send = (value) => {
      assert.ok(messages.length < 40);
      const frame = JSON.stringify(value) + "\n";
      assert.ok(Buffer.byteLength(frame) <= 64 * 1024);
      messages.push(plain(value));
      state.frames.push(frame);
      return deliver(frame);
    };
    const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
    const protocol = new exports.initialization.ConnectionProtocol({
      instanceId: "RAM-daemon",
      available: () => ({
        runtime: false,
        history: false,
        shutdown: false,
        submission: false,
        queries: false,
        modelDiscovery: state.available,
        inputQueue: true,
        permissionCeiling: true,
      }),
      connectApprovals() {},
      onInitialized() {},
      send,
      fail,
      failOperation: (id) => fail(id, -32000, "RAM operation failed"),
    });
    const requests = new exports.ModelRequests({
      modelClient,
      discoveryEnabled: () => protocol.modelDiscoveryEnabled,
      send,
      fail,
      failOperation: (id) => fail(id, -32000, "Original model operation failed"),
      run(operation, onFailure) {
        assert.ok(state.jobs.size < 8);
        const original = Promise.resolve().then(operation);
        state.jobs.add(original);
        void original.then(
          () => state.jobs.delete(original),
          (error) => {
            state.jobs.delete(original);
            onFailure(error);
          },
        );
      },
    });
    return {
      protocol,
      requests,
      messages,
      dispatch(frame) {
        assert.ok(state.requests.length < 48);
        state.requests.push(plain(frame));
        if (frame.method === "daemon/initialize") protocol.initialize(frame.id, frame.params);
        else {
          assert.equal(protocol.initialized, true);
          assert.equal(requests.handle(frame.id, frame.method, frame.params), true);
        }
      },
    };
  }
  const createConnection = (endpoint) => {
    assert.equal(endpoint, "ram://discovery");
    assert.ok(state.sockets.length < 8);
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.ends = 0;
    socket.destroys = 0;
    const endpointServer = server((frame) => {
      if (socket.destroyed) return false;
      queueMicrotask(() => {
        if (!socket.destroyed) {
          const bytes = Buffer.from(frame),
            half = Math.floor(bytes.length / 2);
          socket.emit("data", bytes.subarray(0, half));
          socket.emit("data", bytes.subarray(half));
        }
      });
      return true;
    });
    const decoder = new exports.JsonLineDecoder();
    socket.write = (text) => {
      assert.equal(socket.destroyed, false);
      assert.ok(Buffer.byteLength(text) <= 64 * 1024);
      for (const frame of decoder.push(Buffer.from(text)))
        endpointServer.dispatch(JSON.parse(frame));
      return true;
    };
    socket.end = () => {
      assert.equal(++socket.ends, 1);
      socket.destroyed = true;
      queueMicrotask(() => socket.emit("close"));
    };
    socket.destroy = () => {
      if (socket.destroyed) return;
      assert.equal(++socket.destroys, 1);
      socket.destroyed = true;
      queueMicrotask(() => socket.emit("close"));
    };
    socket.server = endpointServer;
    state.sockets.push(socket);
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  };
  const publicModel = {
    runSmoke: deny,
    authFilePath: () => path.resolve("/RAM/local/auth.toml"),
    configFilePath: () => state.localConfig,
    BUILTIN_PROVIDERS: {},
    getBuiltinModelSuggestions: () => [],
    loadUserConfig: async () => ({
      providers: {
        local: {
          type: "openai-chat-completions",
          base_url: "http://127.0.0.1:11434/v1",
          auth: "none",
        },
      },
    }),
    ModelClient: class {
      constructor() {
        assert.ok(++state.localClients <= 2);
      }
      async list() {
        state.localLists++;
        return [
          {
            alias: "local/tiny",
            provider: "local",
            model: "tiny",
            wire: "openai-chat-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            credential: "none",
            envNames: [],
            contextWindow: 4096,
            capabilities: [],
            isDefault: false,
            modelOrigin: "discovered",
            contextBudget: { source: "conservative-local", serviceVerified: false },
            endpointClass: "loopback",
          },
        ];
      }
      async drain() {
        state.localDrains++;
      }
    },
    setDefaultModel: async (alias, configFile) => {
      assert.equal(configFile, undefined);
      assert.ok(state.localUse.length < 2);
      state.localUse.push(alias);
    },
    loginCredential: deny,
    logoutCredential: deny,
    CredentialManager: class {
      constructor() {
        deny();
      }
    },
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
      TextEncoder,
      TextDecoder,
      Uint8Array,
      Buffer,
      URL,
      structuredClone,
      process: Object.freeze(output),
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
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const boundaries = [
    ["zod", { z }],
    ["node:path", { ...path }],
    ["node:crypto", { createHash: deny, randomUUID: deny }],
    ["node:net", { createConnection }],
    [
      "node:process",
      {
        stdin: {
          get isTTY() {
            return state.tty;
          },
        },
      },
    ],
    ["@codant/core/model", publicModel],
    [
      "@codant/core/platform",
      {
        runtimePaths: (directory) => {
          assert.ok(directory === undefined || directory === "/RAM/data");
          return { endpoint: "ram://discovery" };
        },
      },
    ],
    [
      sourceUrl("cli/model-prompt"),
      {
        askModelQuestion: async (prompt) => {
          assert.ok(state.questions.length < 3);
          state.questions.push(prompt);
          assert.ok(state.answers.length);
          return state.answers.shift();
        },
      },
    ],
    [
      sourceUrl("cli/model-credentials"),
      { loginCommand: deny, logoutCommand: deny, reportCredentialResult: deny },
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
    assert.ok(allowed.has(url), `Unreviewed S4c2 source ${url}`);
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
      `export * as initialization from "${sourceUrl("api/protocol-initialization")}";`,
      `export {ModelRequests} from "${sourceUrl("api/model-rpc")}";`,
      `export * as discoveryProtocol from "${sourceUrl("api/model-discovery-protocol")}";`,
      `export {createModelDiscoveryClient} from "${sourceUrl("api/model-discovery-client")}";`,
      `export {discoverModels} from "${sourceUrl("api/model")}";`,
      `export {runModelCommand} from "${sourceUrl("cli/model")}";`,
      `export {JsonLineDecoder} from "${sourceUrl("api/framing")}";`,
    ].join("\n"),
    { context, identifier: "ram:///discovery-rpc-entry.js", importModuleDynamically: deny },
  );
  await entry.link((specifier, parent) =>
    load(
      aliases[specifier]
        ? sourceUrl(aliases[specifier])
        : specifier.startsWith(".")
          ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
          : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1000 });
  assert.equal(cache.size, sources.length + boundaries.length);
  exports = entry.namespace;
  return { ...exports, state, ram, server };
}
const idle = (f) => {
  assert.equal(f.state.jobs.size, 0);
  assert.equal(f.ram.timers.size, 0);
};

function rawClient(f, { initializeWait, transform = (value) => value } = {}) {
  const calls = [],
    pending = new Map();
  let sequence = 0,
    current = true;
  const server = f.server((frame) => {
    const response = JSON.parse(frame);
    const original = pending.get(response.id);
    assert.ok(original);
    pending.delete(response.id);
    original.resolve(response);
    return true;
  });
  const client = f.createModelDiscoveryClient({
    isCurrent: () => current,
    async call(method, params, timeout) {
      assert.ok(calls.length < 8 && timeout > 0 && timeout <= 130000);
      calls.push({ method, params: plain(params), timeout });
      const id = String(++sequence),
        result = deferred();
      pending.set(id, result);
      server.dispatch({ jsonrpc: "2.0", id, method, params });
      if (method === "daemon/initialize") await initializeWait?.promise;
      const response = await result.promise;
      if (response.error) throw new Error(response.error.message);
      return transform(response.result, method);
    },
  });
  return {
    client,
    calls,
    server,
    revoke() {
      current = false;
    },
  };
}
const notice =
  "模型发现由已运行的 daemon 使用其配置、环境变量与凭证执行；不会继承当前 CLI 新增的环境变量。请先运行 codant serve。\n";
const preview = (f, mismatch = false) =>
  "Daemon配置：" +
  JSON.stringify(f.state.configSource) +
  "\n" +
  "local：新目录已提交\n+ local/tiny  服务可见，未确认加载或兼容；本地保守预算 4096 tokens，服务窗口未验证。\n" +
  "统计：1个厂商，已新增1个模型，跳过0个非对话模型，0个厂商失败。\n" +
  (mismatch
    ? "当前CLI使用不同配置；请在上述daemon配置中查阅完整结果并设置默认模型。\n"
    : "现有别名和默认配置保留；可用 model use 选择，model test 验证所选连接。\n");

test("S4c2 strict dedicated negotiation preserves old receipts and RPC bounds full discovery totals", async () => {
  const f = await fixture(),
    p = f.initialization;
  for (let version = 1; version <= 14; version++) {
    const server = f.server(),
      name = `0.${version}`;
    server.protocol.initialize(
      "old",
      version === 14
        ? { protocolVersion: name, requestPermissionCeiling: true, nonInteractive: true }
        : { protocolVersion: name },
    );
    assert.equal(server.protocol.initialized, true);
    assert.equal(server.protocol.modelDiscoveryEnabled, false);
    const result = server.messages[0].result;
    const schema =
      version === 1
        ? p.initializeResponseSchema
        : version === 14
          ? p.initializeInputQueueResponseSchema
          : p[`initializeV${version}ResponseSchema`];
    assert.equal(schema.safeParse(result).success, true);
    assert.equal(result.capabilities.includes("model/discover"), false);
    assert.equal(
      schema.safeParse({ ...result, capabilities: [...result.capabilities, "model/discover"] })
        .success,
      false,
    );
    if (version === 1) {
      server.requests.handle("old-call", "model/discover", {});
      assert.equal(server.messages[1].error.code, -32601);
    }
  }
  for (const params of [
    { protocolVersion: "0.13", requestModelDiscovery: true },
    { protocolVersion: "0.1", requestModelDiscovery: false },
    { protocolVersion: "0.1", requestModelDiscovery: true, unknown: true },
  ]) {
    const rejected = f.server();
    rejected.protocol.initialize("bad-init", params);
    assert.equal(rejected.protocol.initialized, false);
    assert.equal(rejected.messages[0].error.code, -32602);
  }
  assert.equal(f.state.discoveries.length, 0);
  const server = f.server();
  server.protocol.initialize("new", { protocolVersion: "0.1", requestModelDiscovery: true });
  assert.equal(server.protocol.modelDiscoveryEnabled, true);
  assert.equal(
    p.initializeModelDiscoveryResponseSchema.safeParse(server.messages[0].result).success,
    true,
  );
  for (const params of [
    { configFile: "/client/config" },
    { authFile: "/client/auth" },
    { provider: "bad\nprovider" },
  ]) {
    server.requests.handle("bad-params", "model/discover", params);
    assert.equal(server.messages.at(-1).error.code, -32602);
  }
  server.requests.handle('"'.repeat(2049), "model/discover", {});
  assert.equal(server.messages.at(-1).error.code, -32600);
  assert.equal(f.state.configReads, 0);
  assert.equal(f.state.discoveries.length, 0);
  f.state.configSource = "x".repeat(4097);
  server.requests.handle("bad-path", "model/discover", {});
  await until(() => f.state.jobs.size === 0);
  assert.equal(server.messages.at(-1).error.code, -32000);
  assert.equal(f.state.discoveries.length, 0);
  f.state.configSource = path.resolve("/RAM/daemon/config.toml");
  f.state.reports = [
    {
      provider: "local",
      status: "discovered",
      added: Array.from({ length: 4096 }, (_, i) => added("模型".repeat(80) + i)),
      skippedNonChat: [],
    },
    {
      provider: "second",
      status: "failed",
      reason: "auth",
      added: [],
      skippedNonChat: ["embed-hidden"],
    },
  ];
  server.requests.handle("large", "model/discover", { provider: "local" });
  await until(() => f.state.jobs.size === 0);
  const result = server.messages.at(-1).result;
  assert.equal(f.discoveryProtocol.modelDiscoverResponseSchema.safeParse(result).success, true);
  assert.deepEqual(result.totals, { providers: 2, added: 4096, skippedNonChat: 1, failed: 1 });
  assert.equal(result.truncated, true);
  assert.equal(result.reports[0].addedCount, 4096);
  assert.ok(result.reports[0].added.length < 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 48 * 1024);
  assert.ok(Buffer.byteLength(f.state.frames.at(-1)) <= 64 * 1024);
  const decoded = new f.JsonLineDecoder().push(Buffer.from(f.state.frames.at(-1)));
  assert.equal(JSON.parse(decoded[0]).result.totals.added, 4096);
  assert.equal(f.state.discoveries.length, 1);
  assert.equal(f.state.discoveries[0].provider, "local");
  idle(f);
});

test("S4c2 CLI uses the real API and RPC chain, renders receipts, and stops setup before a different local config is selected", async (t) => {
  {
    const f = await fixture();
    const result = observe(f.runModelCommand(["discover", "local"]));
    await settled(result);
    assert.equal(ok(result), 0);
    assert.equal(f.state.stdout, notice + preview(f));
    assert.equal(f.state.stderr, "");
    assert.deepEqual(
      f.state.requests.map((row) => row.method),
      ["daemon/initialize", "model/discover"],
    );
    assert.deepEqual(f.state.requests[0].params, {
      protocolVersion: "0.1",
      requestModelDiscovery: true,
    });
    assert.equal(f.state.discoveries.length, 1);
    assert.equal(f.state.sockets.length, 1);
    assert.equal(f.state.sockets[0].ends, 1);
    assert.equal(f.state.localClients, 0);
    assert.deepEqual(f.state.localUse, []);
    t.diagnostic("Actual CLI discover stdout snapshot:\n" + f.state.stdout);
    idle(f);
  }
  {
    const f = await fixture();
    f.state.tty = true;
    f.state.answers.push("local");
    f.state.localConfig = path.resolve("/RAM/other/config.toml");
    const result = observe(f.runModelCommand(["setup"]));
    await settled(result);
    assert.equal(ok(result), 1);
    assert.equal(
      f.state.stdout,
      notice +
        "选择厂商（回车=deepseek）：local\n连接端点：http://127.0.0.1:11434/v1\n正在读取模型列表…\n" +
        preview(f, true),
    );
    assert.equal(
      f.state.stderr,
      "Daemon使用不同配置；已停止当前CLI的默认模型选择，请在上述daemon配置中查阅并设置默认模型。\n",
    );
    assert.deepEqual(f.state.questions, ["厂商: "]);
    assert.equal(f.state.localClients, 0);
    assert.equal(f.state.localLists, 0);
    assert.deepEqual(f.state.localUse, []);
    assert.equal(f.state.discoveries.length, 1);
    t.diagnostic(
      "Actual CLI setup different-config stdout/stderr snapshot:\n" +
        f.state.stdout +
        f.state.stderr,
    );
    idle(f);
  }
  {
    const f = await fixture();
    f.state.tty = true;
    f.state.answers.push("local", "");
    const result = observe(f.runModelCommand(["setup"]));
    await settled(result);
    assert.equal(ok(result), 0);
    assert.equal(f.state.localLists, 1);
    assert.equal(f.state.localDrains, 1);
    assert.deepEqual(f.state.localUse, ["local/tiny"]);
    assert.deepEqual(f.state.questions, ["厂商: ", "设为默认（回车=local/tiny）: "]);
    assert.equal(
      f.state.stdout,
      notice +
        "选择厂商（回车=deepseek）：local\n连接端点：http://127.0.0.1:11434/v1\n正在读取模型列表…\n" +
        preview(f) +
        "  local/tiny  配置为无需密钥；目录发现，当前加载未知，能力未实测；本地保守预算4096 tokens，服务窗口未验证；连接本机地址，实际推理位置未知\n完成。默认模型：local/tiny。运行 codant model test 验证连接。\n",
    );
    assert.equal(f.state.stderr, "");
    t.diagnostic("Actual CLI setup same-config stdout snapshot:\n" + f.state.stdout);
    idle(f);
  }
});

test("S4c2 common management client negotiates once, honors the remaining deadline and never replays an unconfirmed RPC", async () => {
  {
    const f = await fixture(),
      gate = deferred(),
      connection = rawClient(f, { initializeWait: gate });
    const first = observe(connection.client.discover({ provider: "local" }));
    await until(() => connection.calls.length === 1);
    await f.ram.advance(5000);
    gate.resolve();
    await settled(first);
    assert.equal(ok(first).totals.added, 1);
    assert.equal(connection.calls[0].timeout, 130000);
    assert.equal(connection.calls[1].timeout, 125000);
    const second = observe(connection.client.discover({ provider: "local" }));
    await settled(second);
    assert.deepEqual(
      connection.calls.map((row) => row.method),
      ["daemon/initialize", "model/discover", "model/discover"],
    );
    assert.equal(f.state.discoveries.length, 2);
    idle(f);
  }
  {
    const f = await fixture();
    f.state.available = false;
    const connection = rawClient(f);
    const result = observe(connection.client.discover());
    await settled(result);
    failed(result, /不可用/);
    const later = observe(connection.client.discover());
    await settled(later);
    failed(later);
    assert.equal(connection.calls.length, 1, "failed initialization is not silently retried");
    assert.equal(f.state.discoveries.length, 0);
    idle(f);
  }
  {
    const f = await fixture();
    const connection = rawClient(f, {
      transform: (value, method) => (method === "model/discover" ? { bad: "receipt" } : value),
    });
    const result = observe(connection.client.discover());
    await settled(result);
    failed(result, /回执格式无效/);
    assert.equal(connection.calls.length, 2);
    assert.equal(f.state.discoveries.length, 1);
    idle(f);
  }
  {
    const f = await fixture();
    f.state.discoverWait = deferred();
    const connection = rawClient(f);
    const result = observe(connection.client.discover());
    await until(() => f.state.discoveries.length === 1);
    connection.revoke();
    f.state.discoverWait.resolve(smallReports());
    await settled(result);
    failed(result, /结果未确认/);
    assert.equal(connection.calls.length, 2);
    assert.equal(f.state.discoveries.length, 1);
    idle(f);
  }
  {
    const f = await fixture();
    for (const options of [{ configFile: undefined }, { authFile: undefined }]) {
      const rejected = observe(f.discoverModels(options));
      await settled(rejected);
      failed(rejected, /不接受客户端/);
    }
    assert.equal(f.state.sockets.length, 0);
    f.state.discoverWait = deferred();
    const result = observe(f.discoverModels({ provider: "local" }));
    await until(() => f.state.discoveries.length === 1);
    await f.ram.advance(119999);
    assert.equal(f.state.discoveries[0].signal.aborted, false);
    await f.ram.advance(120000);
    assert.equal(f.state.discoveries[0].signal.aborted, true);
    assert.equal(result.status, "pending");
    assert.equal(f.state.jobs.size, 1);
    await f.ram.advance(130000);
    await settled(result);
    failed(result, /结果未确认/);
    assert.equal(
      f.state.jobs.size,
      1,
      "client deadline cannot complete the server's original operation",
    );
    assert.equal(f.state.sockets.length, 1);
    assert.equal(f.state.sockets[0].destroys, 1);
    assert.equal(f.state.discoveries.length, 1);
    assert.deepEqual(
      f.state.requests.map((row) => row.method),
      ["daemon/initialize", "model/discover"],
    );
    f.state.discoverWait.resolve(smallReports());
    await until(() => f.state.jobs.size === 0);
    assert.equal(result.status, "rejected");
    idle(f);
  }
});
