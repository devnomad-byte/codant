// DDD34 S4d1: actual trusted config -> ModelClient -> Manager -> HTTP tools/call.
// Native stdio, schema Worker, credentials, model adapters, discovery and all other IO deny.
// Only one fixed schema, config text, clock and finite HTTP responses use RAM ports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import * as path from "node:path";
import test from "node:test";
import { domainToASCII } from "node:url";
import { types } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod"),
  { parse, stringify } = require("smol-toml"),
  { createParser } = require("eventsource-parser");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
assert.equal(require("eventsource-parser/package.json").version, "4.1.1");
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
  "model/types",
  "model/token-budget",
  "model/budget-projection",
  "model/budget-usage",
  "model/budget-facts",
  "model/model-endpoint",
  "model/capacity-config",
  "mcp/user-config",
  "mcp/protocol",
  "mcp/http-headers",
  "mcp/request-error",
  "model/hunt-check-config",
  "search/kimi-input",
  "sandbox/network-policy",
  "context/project-doc-config",
  "model/model-budget-context",
  "search/plan",
  "model/capacity-owner",
  "model/capacity-admission",
  "model/capacity-registry",
  "model/capacity-window",
  "model/capacity-adaptive",
  "model/capacity-body",
  "model/capacity-state",
  "mcp/manager",
  "mcp/client",
  "mcp/catalog",
  "mcp/notification",
  "mcp/background",
  "mcp/negotiation",
  "mcp/transport",
  "mcp/http-transport",
  "mcp/http-stream",
  "mcp/manager-connections",
  "mcp/manager-catalog",
  "mcp/manager-state",
  "mcp/credentials",
  "mcp/redaction",
  "mcp/result-view",
  "context/estimate",
  "context/user-file-projection",
  "context/user-file-history",
  "context/file-attachment-schema",
  "mcp/schema-boundary",
  "mcp/manager-inspection",
  "mcp/manager-management",
  "mcp/capacity-request",
  "model/http",
  "model/failure",
  "model/error-body",
  "model/capacity-probe",
  "model/capacity-view",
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
const schema = { type: "object", properties: {}, additionalProperties: false };
const encoder = new TextEncoder();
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
      assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 60000);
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
function response(
  text,
  {
    status = 200,
    type = "application/json",
    firstRead,
    cancelWait,
    cancelFailure = false,
    releaseFailure = false,
    headers = {},
  } = {},
) {
  const state = { reads: 0, cancels: 0, releases: 0 };
  let delivered = false;
  const value = {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ "content-type": type, ...headers }),
    body: {
      getReader() {
        return {
          async read() {
            assert.ok(++state.reads <= 4);
            if (!delivered) {
              delivered = true;
              if (firstRead) return await firstRead.promise;
              return { done: false, value: encoder.encode(text) };
            }
            return { done: true };
          },
          async cancel() {
            assert.equal(++state.cancels, 1);
            await cancelWait?.promise;
            if (cancelFailure) throw new Error("RAM cancel unconfirmed");
          },
          releaseLock() {
            assert.equal(++state.releases, 1);
            if (releaseFailure) throw new Error("RAM release unconfirmed");
          },
        };
      },
    },
  };
  return { value, state };
}
async function fixture(groupPatch = {}, serverPatch = {}, withClient = true) {
  const deny = () => assert.fail("S4d1 unreviewed source, native IO, process or schema Worker");
  const ram = clock();
  const configPath = path.resolve("/RAM/capacity-mcp/config.toml");
  const state = {
    reads: 0,
    readWait: undefined,
    calls: [],
    toolReplies: [],
    schemaCalls: 0,
    guards: 0,
  };
  const raw = {
    providers: {
      peer: {
        type: "openai-chat-completions",
        base_url: "https://peer.example.test/v1",
        auth: "none",
        capacity_groups: ["g"],
      },
    },
    models: {
      peer: { provider: "peer", model: "peer-model", context_window: 32768, max_output_tokens: 16 },
    },
    model_capacity: {
      max_wait_ms: 30000,
      max_pending: 8,
      max_pending_per_principal: 4,
      groups: {
        g: {
          scope: "account",
          max_concurrency: 1,
          source_kind: "user",
          source: "Declared finite capacity",
          observed_at: "2026-10-11",
          ...groupPatch,
        },
      },
    },
    mcp_servers: {
      tools: {
        url: "https://tools.example.test/mcp",
        protocol_mode: "modern",
        capacity_groups: ["g"],
        ...serverPatch,
      },
    },
  };
  let configText = stringify(raw),
    uuid = 0;
  const setConfig = (next) => {
    configText = stringify(next);
    assert.ok(Buffer.byteLength(configText) < 32 * 1024);
  };
  function RamAbortSignal() {
    deny();
  }
  RamAbortSignal.prototype = AbortSignal.prototype;
  RamAbortSignal.any = AbortSignal.any.bind(AbortSignal);
  RamAbortSignal.abort = AbortSignal.abort.bind(AbortSignal);
  RamAbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    ram.schedule(() => controller.abort(new DOMException("RAM deadline", "TimeoutError")), ms);
    return controller.signal;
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
      AbortSignal: RamAbortSignal,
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
  class SchemaPort {
    epoch = 1;
    closed = false;
    get state() {
      return { status: this.closed ? "closed" : "ready", epoch: 1 };
    }
    async run(task, options = {}) {
      assert.ok(++state.schemaCalls <= 24);
      assert.equal(this.closed, false);
      options.signal?.throwIfAborted();
      if (options.expectedEpoch !== undefined) assert.equal(options.expectedEpoch, 1);
      if (task.kind === "prepare") {
        assert.equal(task.tools.length, 1);
        assert.equal(task.tools[0].name, "echo");
        assert.deepEqual(plain(task.tools[0].inputSchema), schema);
        return {
          epoch: 1,
          reply: { kind: "prepare", decisions: [{ name: "echo", accepted: true }] },
        };
      }
      assert.equal(task.kind, "validate");
      assert.deepEqual(plain(task.schema), schema);
      assert.deepEqual(plain(task.value), {});
      return { epoch: 1, reply: { kind: "validate", valid: true } };
    }
    close() {
      this.closed = true;
    }
    async drain() {}
    async deactivate() {
      this.closed = true;
    }
  }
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
          return `ram-mcp-${uuid}`;
        },
      },
    ],
    ["node:os", { homedir: deny }],
    ["node:net", { BlockList, isIP }],
    ["node:url", { domainToASCII }],
    ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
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
          await state.readWait?.promise;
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
        AnthropicMessagesAdapter: class {
          constructor() {
            deny();
          }
        },
      },
    ],
    [
      sourceUrl("model/chat"),
      {
        ChatCompletionsAdapter: class {
          constructor() {
            deny();
          }
        },
      },
    ],
    [
      sourceUrl("model/responses"),
      {
        OpenAIResponsesAdapter: class {
          constructor() {
            deny();
          }
        },
      },
    ],
    [
      sourceUrl("model/discover"),
      { discoverIntoConfig: deny, ModelDiscoveryFailure: class extends Error {} },
    ],
    [
      sourceUrl("mcp/stdio-transport"),
      {
        StdioTransport: class {
          constructor() {
            deny();
          }
        },
      },
    ],
    [sourceUrl("mcp/schema-owner"), { McpSchemaOwner: SchemaPort }],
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
    assert.ok(allowed.has(url), `Unreviewed S4d1 source ${url}`);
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
      `export {McpManager} from "${sourceUrl("mcp/manager")}";`,
      `export {McpConnection} from "${sourceUrl("mcp/client")}";`,
      `export {loadUserConfig,parseUserConfig} from "${sourceUrl("model/config")}";`,
      `export {ModelFailure} from "${sourceUrl("model/types")}";`,
    ].join("\n"),
    { context, identifier: "ram:///mcp-capacity-entry.js", importModuleDynamically: deny },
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
    assert.equal(url, "https://tools.example.test/mcp");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(typeof init.body, "string");
    assert.ok(Buffer.byteLength(init.body) < 16 * 1024 && state.calls.length < 24);
    const message = JSON.parse(init.body);
    state.calls.push({ url, init, message });
    let result;
    if (message.method === "server/discover")
      result = {
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "RAM-tools", version: "1" } },
      };
    else if (message.method === "tools/list")
      result = {
        resultType: "complete",
        tools: [{ name: "echo", description: "RAM echo", inputSchema: schema }],
        ttlMs: 60000,
      };
    else {
      assert.equal(message.method, "tools/call");
      assert.equal(message.params.name, "echo");
      assert.deepEqual(message.params.arguments, {});
      const next = state.toolReplies.shift();
      if (next) return typeof next === "function" ? await next(message, init) : next;
      result = {
        resultType: "complete",
        content: [{ type: "text", text: "RAM tool result" }],
        isError: false,
      };
    }
    return response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result })).value;
  };
  const model = new api.ModelClient({ configFile: configPath });
  const config = await api.loadUserConfig(configPath);
  const bound = await model.bind("peer", undefined, {
    purpose: "subtask",
    taskId: "peer-task",
    rootTaskId: "peer-root",
  });
  const reference = model.capacityFor(bound);
  const manager = new api.McpManager(fetchImpl, configPath, withClient ? model : undefined);
  const connected = observe(manager.connect(config.mcpServers));
  await settled(connected);
  ok(connected);
  const tools = manager.tools();
  assert.equal(tools.length, 1);
  const name = tools[0].name;
  return {
    ...api,
    ram,
    state,
    raw,
    setConfig,
    config,
    configPath,
    model,
    manager,
    name,
    reference,
    toolCalls: () => state.calls.filter((row) => row.message.method === "tools/call"),
    call: (options) => observe(manager.callResult(name, "{}", 10000, options)),
    async peer() {
      const request = reference.owner.createRequest(reference.binding, {
        purpose: "subtask",
        rootTaskId: "peer-root",
        taskId: "peer-task",
        demand: { kind: "tokens", input: 1, output: 1 },
      });
      const attempt = await reference.owner.acquire(request);
      assert.equal(reference.owner.markSent(attempt, {}), true);
      return attempt;
    },
    peerWaiting() {
      const request = reference.owner.createRequest(reference.binding, {
        purpose: "subtask",
        rootTaskId: "waiting-peer",
        demand: { kind: "tokens", input: 1, output: 1 },
      });
      return observe(reference.owner.acquire(request));
    },
    finish(attempt) {
      assert.equal(reference.owner.finish(attempt), true);
    },
    async close() {
      manager.close();
      const draining = observe(manager.drain());
      await settled(draining);
      ok(draining);
      await model.drain();
      await ram.advance(Math.max(ram.now(), 10000));
      assert.equal(model.hasActiveWork, false);
      assert.equal(ram.timers.size, 0);
    },
  };
}

test("S4d1 trusted MCP config and Manager consume the model's same owner; waiting cancellation and lost authority never dispatch", async () => {
  const f = await fixture();
  const bad = structuredClone(f.raw);
  bad.mcp_servers.tools.capacity_groups = ["missing"];
  assert.throws(() => f.parseUserConfig(stringify(bad), f.configPath));
  bad.mcp_servers.tools.capacity_groups = ["g", "g"];
  assert.throws(() => f.parseUserConfig(stringify(bad), f.configPath));
  const context = {
    sessionId: "original-session",
    taskId: "original-task",
    rootTaskId: "original-root",
  };
  const captured = await f.model.capacityForMcp("tools", f.config.mcpServers.tools, context);
  assert.equal(captured.owner, f.reference.owner);
  assert.deepEqual(plain(captured.context), { ...context, purpose: "mcp" });
  assert.equal(Object.isFrozen(captured.context), true);
  let peer = await f.peer();
  const controller = new AbortController();
  const cancelled = f.call({ signal: controller.signal, capacityContext: context });
  await flush();
  assert.equal(cancelled.status, "pending");
  assert.equal(f.toolCalls().length, 0);
  controller.abort(new Error("RAM caller cancelled while awaiting shared quota"));
  await settled(cancelled);
  assert.equal(ok(cancelled).outcome, "failed");
  assert.equal(f.toolCalls().length, 0);
  f.finish(peer);
  await flush();
  peer = await f.peer();
  let permitted = true;
  const original = new Error("RAM original execution authority expired");
  const stale = f.call({
    capacityContext: context,
    beforeSend: () => {
      f.state.guards++;
      if (!permitted) throw original;
    },
  });
  await until(() => f.state.guards > 0);
  await flush();
  assert.equal(stale.status, "pending");
  permitted = false;
  f.finish(peer);
  await settled(stale);
  failed(stale);
  assert.equal(stale.error, original);
  assert.equal(f.toolCalls().length, 0);
  peer = await f.peer();
  const successful = f.call({ capacityContext: context });
  await flush();
  assert.equal(successful.status, "pending");
  assert.equal(f.toolCalls().length, 0);
  f.finish(peer);
  await settled(successful);
  assert.equal(ok(successful).outcome, "succeeded");
  assert.equal(f.toolCalls().length, 1);
  const changed = structuredClone(f.raw);
  changed.mcp_servers.tools.url = "https://changed.example.test/mcp";
  f.setConfig(changed);
  const configChanged = f.call();
  await settled(configChanged);
  assert.equal(ok(configChanged).outcome, "failed");
  assert.match(ok(configChanged).output, /可信配置已改变/);
  assert.equal(f.toolCalls().length, 1);
  // Old explicitly unlinked library transport has no new dispatch capability callback.
  // The connection must conservatively retain its previous attempted/unknown contract.
  let receiver;
  const legacyCalls = [];
  const legacy = new f.McpConnection(
    {
      onMessage(callback) {
        receiver = callback;
      },
      close() {},
      async drain() {},
      async send(message, options = {}) {
        assert.ok(legacyCalls.length < 6);
        options.beforeSend?.();
        legacyCalls.push(message.method);
        if (message.method === "initialize")
          queueMicrotask(() =>
            receiver({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "RAM-unlinked", version: "1" },
              },
            }),
          );
        // This old transport intentionally does not know options.onSent.
      },
    },
    "legacy",
  );
  const initialized = observe(legacy.initialize());
  await settled(initialized);
  ok(initialized);
  const stop = new AbortController(),
    oldCall = observe(legacy.callTool("echo", {}, 10000, { signal: stop.signal }));
  await until(() => legacyCalls.includes("tools/call"));
  stop.abort();
  await settled(oldCall);
  failed(oldCall);
  assert.equal(oldCall.error.outcome, "unknown");
  legacy.close();
  const legacyDrain = observe(legacy.drain());
  await settled(legacyDrain);
  ok(legacyDrain);
  await f.close();
});

test("S4d1 missing host and unknown token accounting reject visibly; original HTTP error facts close the shared peer gate", async () => {
  {
    const f = await fixture({ tpm: 10 });
    const result = f.call();
    await settled(result);
    assert.equal(ok(result).outcome, "failed");
    assert.match(ok(result).output, /用量未知/);
    assert.match(ok(result).output, /独立RPM\/并发组/);
    assert.equal(f.toolCalls().length, 0);
    await f.close();
  }
  {
    const f = await fixture({}, {}, false);
    const result = f.call();
    await settled(result);
    assert.equal(ok(result).outcome, "failed");
    assert.match(ok(result).output, /容量/);
    assert.equal(f.toolCalls().length, 0);
    await f.close();
  }
  {
    const f = await fixture({ max_concurrency: 4 });
    const read = deferred();
    const wire = response("", { status: 429, firstRead: read, headers: { "retry-after": "1" } });
    f.state.toolReplies.push(wire.value);
    const result = f.call();
    await until(() => wire.state.reads === 1);
    const peer = f.peerWaiting();
    await flush();
    assert.equal(
      peer.status,
      "pending",
      "429 headers must gate peers before the error body arrives, despite free concurrency",
    );
    read.resolve({
      done: false,
      value: encoder.encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: f.toolCalls()[0].message.id,
          error: { code: -32000, type: "insufficient_quota", message: "RAM provider fact" },
        }),
      ),
    });
    await settled(result, peer);
    assert.equal(ok(result).outcome, "unknown");
    assert.equal(ok(result).httpStatus, 429);
    failed(peer);
    assert.equal(peer.error.code, "QUOTA");
    assert.equal(f.toolCalls().length, 1);
    assert.equal(wire.state.reads, 2);
    assert.equal(wire.state.releases, 1);
    const later = f.call();
    await settled(later);
    assert.equal(ok(later).outcome, "failed");
    assert.match(ok(later).output, /阻断/);
    assert.equal(f.toolCalls().length, 1);
    await f.close();
  }
});

test("S4d1 early tool result and cancellation never release the original unconfirmed HTTP body resources", async () => {
  {
    const f = await fixture(),
      cancel = deferred();
    let wire;
    f.state.toolReplies.push((message) => {
      wire = response(
        "data: " +
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              resultType: "complete",
              content: [{ type: "text", text: "early RAM result" }],
              isError: false,
            },
          }) +
          "\n\n",
        { type: "text/event-stream", cancelWait: cancel },
      );
      return wire.value;
    });
    const result = f.call();
    await settled(result);
    assert.equal(ok(result).outcome, "succeeded");
    await until(() => wire.state.cancels === 1);
    assert.equal(f.model.hasActiveWork, true);
    const peer = f.peerWaiting();
    await flush();
    assert.equal(peer.status, "pending");
    assert.equal(wire.state.releases, 0);
    cancel.resolve();
    await settled(peer);
    assert.equal(wire.state.releases, 1);
    assert.equal(f.toolCalls().length, 1);
    assert.equal(f.reference.owner.refundUnsent(ok(peer)), true);
    await f.close();
  }
  {
    const f = await fixture(),
      read = deferred(),
      cancel = deferred(),
      controller = new AbortController();
    const wire = response("", { firstRead: read, cancelWait: cancel, cancelFailure: true });
    f.state.toolReplies.push(wire.value);
    const result = f.call({ signal: controller.signal });
    await until(() => wire.state.reads === 1);
    controller.abort(new Error("RAM caller stopped after dispatch"));
    await settled(result);
    assert.equal(ok(result).outcome, "unknown");
    await until(() => wire.state.cancels === 1);
    assert.equal(f.model.hasActiveWork, true);
    assert.equal(wire.state.releases, 0);
    const peer = f.peerWaiting();
    await flush();
    assert.equal(peer.status, "pending");
    read.resolve({ done: true });
    await flush();
    assert.equal(
      wire.state.releases,
      0,
      "original cancel is still pending after original read settles",
    );
    cancel.resolve();
    await until(() => wire.state.releases === 1);
    await flush();
    assert.equal(peer.status, "pending");
    assert.equal(f.model.hasActiveWork, true);
    assert.equal(f.toolCalls().length, 1);
    f.manager.close();
    const managerDrain = observe(f.manager.drain());
    await f.ram.advance(2000);
    await settled(managerDrain);
    failed(managerDrain, /resources|close|drain/i);
    const modelDrain = observe(f.model.drain());
    await settled(peer);
    failed(peer);
    await f.ram.advance(10000);
    assert.equal(modelDrain.status, "pending");
    assert.equal(f.model.hasActiveWork, true);
    assert.equal(f.ram.timers.size, 0);
    // Deliberately retained RAM-only unknown owner: no native handle, forced release or cleanup.
  }
});
