// DDD34 S4d2: actual ModelClient -> Manager -> stdio -> shared capacity owner.
// The entire process-spawn module is a finite RAM EventEmitter port. No OS process,
// child_process, filesystem writes, schema Worker, HTTP, model endpoint or cleanup runs.
// Replies, original write callbacks, drain, exit and physical close are independent.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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
  "mcp/stdio-transport",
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
async function fixture() {
  const deny = () => assert.fail("S4d2 unreviewed source, native IO, process or schema Worker");
  const ram = clock();
  const configPath = path.resolve("/RAM/capacity-mcp-stdio/config.toml");
  const state = {
    reads: 0,
    calls: [],
    toolPlans: [],
    spawns: 0,
    ends: 0,
    kills: 0,
    exited: false,
    closed: false,
    replies: 0,
    drains: 0,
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
        },
      },
    },
    mcp_servers: {
      tools: {
        command: "ram-mcp-program",
        args: [],
        protocol_mode: "modern",
        capacity_groups: ["g"],
      },
    },
  };
  const configText = stringify(raw);
  assert.ok(Buffer.byteLength(configText) < 32 * 1024);
  let uuid = 0;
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
  // No native process object exists. Even end()/kill() only increment RAM counters.
  const processPort = new EventEmitter();
  processPort.stdin = new EventEmitter();
  processPort.stdout = new EventEmitter();
  processPort.stderr = new EventEmitter();
  const toolResult = {
    resultType: "complete",
    content: [{ type: "text", text: "RAM tool result" }],
    isError: false,
  };
  const emitReply = (message) => {
    assert.equal(state.closed, false);
    assert.ok(++state.replies <= 32);
    const wire = JSON.stringify(message) + "\n";
    assert.ok(Buffer.byteLength(wire) < 16 * 1024);
    processPort.stdout.emit("data", Buffer.from(wire));
  };
  processPort.stdin.write = (line, callback) => {
    assert.equal(state.closed, false);
    assert.equal(typeof line, "string");
    assert.ok(line.endsWith("\n") && Buffer.byteLength(line) < 16 * 1024);
    assert.ok(state.calls.length < 24);
    const message = JSON.parse(line);
    let result,
      plan = {};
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
    else if (message.method === "tools/call") {
      assert.equal(message.params.name, "echo");
      assert.deepEqual(message.params.arguments, {});
      plan = state.toolPlans.shift() ?? {};
      result = toolResult;
    } else {
      assert.equal(message.method, "notifications/cancelled");
      assert.equal(message.id, undefined);
    }
    const row = {
      message,
      confirmed: false,
      writable: plan.writable !== false,
      complete() {
        assert.equal(row.confirmed, false);
        row.confirmed = true;
        callback();
      },
      reply(value = result) {
        assert.ok(Number.isSafeInteger(message.id));
        emitReply({ jsonrpc: "2.0", id: message.id, result: value });
      },
    };
    state.calls.push(row);
    if (plan.callback !== false) queueMicrotask(() => row.complete());
    if (result !== undefined && plan.reply !== false) queueMicrotask(() => row.reply());
    return row.writable;
  };
  processPort.stdin.end = () => {
    assert.ok(++state.ends <= 1);
  };
  processPort.kill = () => {
    assert.ok(++state.kills <= 1);
    return true;
  };
  const physical = {
    reply: emitReply,
    drain() {
      assert.ok(++state.drains <= 8);
      processPort.stdin.emit("drain");
    },
    exit() {
      assert.equal(state.exited, false);
      state.exited = true;
      processPort.emit("exit", 0, null);
    },
    close() {
      assert.equal(state.closed, false);
      state.closed = true;
      processPort.emit("close", 0, null);
    },
  };
  const boundaries = [
    [
      sourceUrl("mcp/process-spawn"),
      {
        spawnMcpProcess(input) {
          assert.ok(++state.spawns <= 1);
          assert.equal(input.command, "ram-mcp-program");
          assert.deepEqual(plain(input.args), []);
          return processPort;
        },
      },
    ],
    ["zod", { z }],
    ["smol-toml", { parse, stringify }],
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
    ["node:util", { TextDecoder, types: Object.freeze({ isProxy: types.isProxy }) }],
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
      sourceUrl("mcp/http-transport"),
      {
        HttpTransport: class {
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
    assert.ok(allowed.has(url), `Unreviewed S4d2 source ${url}`);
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
  const model = new api.ModelClient({ configFile: configPath });
  const config = await api.loadUserConfig(configPath);
  const bound = await model.bind("peer", undefined, {
    purpose: "subtask",
    taskId: "peer-task",
    rootTaskId: "peer-root",
  });
  const reference = model.capacityFor(bound);
  const manager = new api.McpManager(deny, configPath, model);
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
    physical,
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
      if (!state.closed) physical.close();
      const draining = observe(manager.drain());
      await settled(draining);
      ok(draining);
      const modelDrain = observe(model.drain());
      await settled(modelDrain);
      ok(modelDrain);
      await ram.advance(Math.max(ram.now(), 10000));
      assert.equal(model.hasActiveWork, false);
      assert.equal(ram.timers.size, 0);
    },
  };
}

test("S4d2 trusted stdio shares the model owner; wait cancellation and lost authority do not write", async () => {
  const f = await fixture();
  const context = { sessionId: "stdio-session", taskId: "stdio-task", rootTaskId: "stdio-root" };
  const capture = await f.model.capacityForMcp("tools", f.config.mcpServers.tools, context);
  assert.equal(capture.owner, f.reference.owner);
  assert.deepEqual(plain(capture.context), { ...context, purpose: "mcp" });
  assert.equal(f.state.spawns, 1);
  let peer = await f.peer();
  const controller = new AbortController();
  const cancelled = f.call({ signal: controller.signal, capacityContext: context });
  await flush();
  assert.equal(cancelled.status, "pending");
  assert.equal(f.toolCalls().length, 0);
  controller.abort(new Error("RAM wait cancellation"));
  await settled(cancelled);
  assert.equal(ok(cancelled).outcome, "failed");
  assert.equal(f.toolCalls().length, 0);
  f.finish(peer);
  await flush();
  peer = await f.peer();
  let permitted = true;
  const original = new Error("RAM original authority expired while waiting");
  const stale = f.call({
    capacityContext: context,
    beforeSend() {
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
  const sent = f.call({ capacityContext: context });
  await flush();
  assert.equal(sent.status, "pending");
  f.finish(peer);
  await settled(sent);
  assert.equal(ok(sent).outcome, "succeeded");
  assert.equal(f.toolCalls().length, 1);
  assert.equal(f.toolCalls()[0].confirmed, true);
  await f.close();
});

test("S4d2 reply can finish business before write confirmation; cancellation retains the original request ID", async () => {
  const f = await fixture();
  f.state.toolPlans.push({ callback: false, reply: false, writable: false });
  const sent = f.call();
  await until(() => f.toolCalls().length === 1);
  const first = f.toolCalls()[0];
  const peer = f.peerWaiting();
  first.reply();
  await settled(sent);
  assert.equal(ok(sent).outcome, "succeeded");
  await flush();
  assert.equal(peer.status, "pending", "reply alone does not confirm the original write");
  first.complete();
  await flush();
  assert.equal(peer.status, "pending", "a false write still needs original drain");
  f.physical.drain();
  await settled(peer);
  assert.equal(f.reference.owner.refundUnsent(ok(peer)), true);
  await flush();

  f.state.toolPlans.push({ callback: false, reply: false });
  const controller = new AbortController();
  const cancelled = f.call({ signal: controller.signal });
  await until(() => f.toolCalls().length === 2);
  const second = f.toolCalls()[1];
  controller.abort(new Error("RAM cancellation after actual write"));
  await settled(cancelled);
  assert.equal(ok(cancelled).outcome, "unknown");
  const waiting = f.peerWaiting();
  f.physical.reply({
    jsonrpc: "2.0",
    id: second.message.id + 1000,
    result: { resultType: "complete", content: [] },
  });
  await flush();
  assert.equal(waiting.status, "pending", "unrelated reply cannot release the original ID");
  second.reply();
  await flush();
  assert.equal(waiting.status, "pending", "late original reply still needs original callback");
  second.complete();
  await settled(waiting);
  assert.equal(f.reference.owner.refundUnsent(ok(waiting)), true);
  assert.equal(f.toolCalls().length, 2);
  await flush();
  const cancellations = () =>
    f.state.calls.filter((row) => row.message.method === "notifications/cancelled");
  const priorNotifications = cancellations().length;
  assert.ok(priorNotifications <= 1);

  // A waits for its real reply; B waits for the shared slot, not the physical write queue.
  f.state.toolPlans.push({ reply: false });
  const stopA = new AbortController();
  const a = f.call({ signal: stopA.signal });
  await until(() => f.toolCalls().length === 3 && f.toolCalls()[2].confirmed);
  const originalA = f.toolCalls()[2];
  const b = f.call();
  await flush();
  assert.equal(b.status, "pending");
  assert.equal(f.toolCalls().length, 3);
  stopA.abort(new Error("RAM cancel A while B awaits shared capacity"));
  await settled(a);
  assert.equal(ok(a).outcome, "unknown");
  await until(() => cancellations().length === priorNotifications + 1);
  assert.equal(cancellations().at(-1).message.params.requestId, originalA.message.id);
  assert.equal(b.status, "pending", "cancel control must not wait behind B's capacity admission");
  assert.equal(f.toolCalls().length, 3);
  originalA.reply();
  await settled(b);
  assert.equal(ok(b).outcome, "succeeded");
  assert.equal(f.toolCalls().length, 4);
  await f.close();
});

test("S4d2 exit and close_failed retain capacity; actual close releases only after every original write callback", async () => {
  const f = await fixture();
  f.state.toolPlans.push({ callback: false, reply: false, writable: false });
  const sent = f.call();
  await until(() => f.toolCalls().length === 1);
  const write = f.toolCalls()[0];
  const waiting = f.peerWaiting();
  f.physical.exit();
  await settled(sent);
  assert.equal(ok(sent).outcome, "unknown");
  await flush();
  assert.equal(waiting.status, "pending");
  assert.equal(f.model.hasActiveWork, true);
  f.manager.close();
  const draining = observe(f.manager.drain());
  await f.ram.advance(2000);
  await settled(draining);
  failed(draining, /MCP original resources close unconfirmed/);
  assert.equal(
    waiting.status,
    "pending",
    "logical close and close_failed are not physical completion",
  );
  assert.equal(f.state.closed, false);
  assert.equal(f.state.ends, 1);
  assert.equal(f.state.kills, 0, "already observed exit does not issue another kill");
  f.physical.close();
  await flush();
  assert.equal(
    waiting.status,
    "pending",
    "process close cannot hide an unconfirmed original write",
  );
  write.complete();
  await settled(waiting);
  assert.equal(f.reference.owner.refundUnsent(ok(waiting)), true);
  assert.equal(f.state.drains, 0, "actual close settles backpressure without a fabricated drain");
  const modelDrain = observe(f.model.drain());
  await settled(modelDrain);
  ok(modelDrain);
  await f.ram.advance(10000);
  assert.equal(f.model.hasActiveWork, false);
  assert.equal(f.ram.timers.size, 0);
  assert.equal(f.toolCalls().length, 1);
  // The Manager retains the original close_failed outcome; no retry erases that evidence.
  const retained = observe(f.manager.drain());
  await settled(retained);
  failed(retained, /MCP original resources close unconfirmed/);
  assert.ok(draining.error instanceof AggregateError);
  assert.ok(retained.error instanceof AggregateError);
  assert.equal(draining.error.errors.length, 1);
  assert.equal(retained.error.errors.length, 1);
  assert.ok(retained.error.errors[0] instanceof AggregateError);
  assert.match(retained.error.errors[0].message, /MCP Manager original resources failed to drain/);
  assert.equal(retained.error.errors[0], draining.error.errors[0]);
});
