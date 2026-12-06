// DDD34 S5: actual IPC/negotiation/RPC/pages/receipts/common client and CLI/TUI presentation.
// Core ModelClient, sockets, approval identity, hook lifecycle and time are finite RAM ports.
// No native connection, daemon, model, tool, subprocess, filesystem mutation or cleanup.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
const require = createRequire(import.meta.url),
  cliRequire = createRequire(new URL("../../cli/package.json", import.meta.url));
const ts = require("typescript"),
  { z } = require("zod"),
  React = cliRequire("react"),
  jsx = cliRequire("react/jsx-runtime");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
assert.equal(cliRequire("react/package.json").version, "19.3.0");
const inkDirectory = path.dirname(cliRequire.resolve("ink"));
// Ink's read-only standalone renderer binds no terminal or input and frees only Yoga memory.
const [{ default: renderToString }, { default: Box }, { default: Text }, { default: stringWidth }] =
  await Promise.all([
    import(pathToFileURL(path.join(inkDirectory, "render-to-string.js")).href),
    import(pathToFileURL(path.join(inkDirectory, "components/Box.js")).href),
    import(pathToFileURL(path.join(inkDirectory, "components/Text.js")).href),
    import(pathToFileURL(cliRequire.resolve("string-width")).href),
  ]);
const sources = [
  "api/mcp-ipc",
  "api/protocol-initialization",
  "api/model-capacity-rpc",
  "api/model-capacity-operations",
  "cli/model-capacity",
  "cli/tui/daemon-capacity",
  "cli/tui/messages",
  "cli/tui/view",
  "cli/tui/layout",
  "api/framing",
  "api/protocol",
  "api/session-handshake",
  "api/mcp-client",
  "api/network-client",
  "api/model-capacity-client",
  "api/model-capacity-protocol",
  "api/session-model-protocol",
  "api/model-setup-protocol",
  "api/daily-protocol",
  "api/session-queue-protocol",
  "api/permission-ceiling-protocol",
  "api/hunt-artifact-protocol",
  "api/hunt-protocol",
  "api/mcp-protocol",
  "api/exec-protocol",
  "api/session-input-protocol",
  "api/network-protocol",
  "api/model-capacity-view",
  "cli/capacity-command",
  "cli/capacity-display",
  "cli/tui/status-view",
  "cli/tui/conversation-view",
  "cli/tui/screen-text",
  "cli/tui/list-view",
  "cli/tui/swarm-view",
  "cli/tui/history-view",
  "cli/tui/memory-view",
  "cli/tui/skill-view",
  "cli/tui/workspace-diff-view",
  "cli/tui/mcp-view",
  "cli/tui/model-view",
  "cli/tui/model-setup-view",
  "cli/tui/relative-time",
  "cli/tui/composer",
  "cli/tui/image-draft-view",
  "cli/tui/mention-view",
  "cli/tui/queue-view",
  "cli/tui/queue-saved-view",
  "cli/tui/brand",
  "api/model-list-protocol",
  "api/feature-protocol-registry",
  "api/session-event-protocol",
  "api/session-output-protocol",
  "api/session-input-view-protocol",
  "api/file-suggestion-protocol",
  "api/daily-input-protocol",
  "api/image-input-protocol",
  "api/skills-protocol",
  "api/submission-protocol",
  "api/scheduler-protocol",
  "core/context/file-attachment-schema",
  "cli/tui/approval",
  "cli/tui/transcript",
  "cli/tui/task-view",
  "cli/tui/skill-browser",
  "cli/tui/mcp-actions",
  "api/session-usage-protocol",
  "api/approval-notice-protocol",
  "api/task-plan-protocol",
  "api/session-plan-protocol",
  "api/task-observe-protocol",
  "api/hook-diagnostic-protocol",
  "api/workspace-diff-protocol",
  "api/model-discovery-protocol",
  "core/context/file-suggestion-schema",
  "core/context/workspace-diff-schema",
  "api/memory-usage-protocol",
  "api/desktop-protocol",
  "api/command-rule-protocol",
  "api/task-history-protocol",
  "api/task-change-protocol",
  "cli/tui/copy-view",
  "cli/tui/computer-view",
  "api/session-history-protocol",
  "api/sandbox-protocol",
  "api/log-protocol",
  "core/context/memory-usage-schema",
  "core/desktop/grant-schema",
  "core/sandbox/command-rule-schema",
  "core/context/task-history-schema",
  "core/context/task-change-schema",
  "cli/tui/task-history-view",
  "cli/tui/task-change-view",
  "api/workspace-diff-stats",
  "cli/computer-command",
  "core/model/request-log",
  "api/history-attachment-protocol",
  "core/model/types",
  "core/model/model-endpoint",
  "core/context/session-model-selection-schema",
  "core/context/history-attachment-schema",
  "core/mcp/config-diagnostic",
  "core/ant/permission",
  "core/ant/safe-command",
];
const sourceUrl = (name) =>
  new URL(
    `../../${name.replace("/", "/src/")}${["cli/tui/view", "cli/tui/approval"].includes(name) ? ".tsx" : ".ts"}`,
    import.meta.url,
  ).href;
const aliases = {
  "@codant/api/mcp-ipc": "api/mcp-ipc",
  "@codant/api/model-capacity-protocol": "api/model-capacity-protocol",
  "@codant/api/workspace-diff-protocol": "api/workspace-diff-protocol",
  "@codant/core/file-attachment": "core/context/file-attachment-schema",
  "@codant/core/file-suggestion": "core/context/file-suggestion-schema",
  "@codant/core/workspace-diff": "core/context/workspace-diff-schema",
  "@codant/core/memory-usage": "core/context/memory-usage-schema",
  "@codant/core/desktop/grant-schema": "core/desktop/grant-schema",
  "@codant/core/command-rules/schema": "core/sandbox/command-rule-schema",
  "@codant/core/task-history": "core/context/task-history-schema",
  "@codant/core/task-change": "core/context/task-change-schema",
  "@codant/api/workspace-diff-stats": "api/workspace-diff-stats",
  "@codant/core/model-request-log": "core/model/request-log",
  "@codant/core/history-attachment": "core/context/history-attachment-schema",
  "@codant/core/session-model/schema": "core/context/session-model-selection-schema",
  "@codant/core/mcp-config-diagnostic": "core/mcp/config-diagnostic",
  "@codant/core/permission-mode": "core/ant/permission",
};
const allowed = new Set(sources.map(sourceUrl)),
  plain = (value) => JSON.parse(JSON.stringify(value));
const moduleUrls = new Map(
  sources.map((name) => [sourceUrl(name).replace(/\.tsx?$/, ".js"), sourceUrl(name)]),
);
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
async function until(check) {
  for (let i = 0; i < 24 && !check(); i++) await flush();
  assert.ok(check(), "finite RAM stage reached");
}
function observe(promise) {
  const r = { status: "pending" };
  promise.then(
    (value) => Object.assign(r, { status: "fulfilled", value }),
    (error) => Object.assign(r, { status: "rejected", error }),
  );
  return r;
}
const settled = (...values) => until(() => values.every((value) => value.status !== "pending"));
function ok(r) {
  assert.equal(r.status, "fulfilled");
  return r.value;
}
function immutable(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
function snapshot(groups = 1, seq = "7") {
  return immutable({
    seq,
    configRevision: 3,
    observedMonoMs: 10000,
    startupUntilMonoMs: null,
    status: "ready",
    bodies: { count: 1, bytes: 123 },
    groups: Array.from({ length: groups }, (_, i) => ({
      id: `user:g${i}`,
      scope: "account",
      metadata: i === 0 ? "current" : "restored",
      configuration:
        i === 0
          ? {
              maxConcurrency: 5,
              rpm: 10,
              tpm: null,
              inputTpm: null,
              outputTpm: null,
              sourceKind: "user",
              source: "RAM account policy",
              observedAt: "2026-10-11",
            }
          : null,
      effectiveConcurrency: 1,
      blockedReason: i === 0 ? "quota" : null,
      blockRevision: i === 0 ? "9" : null,
      cooldown:
        i === 0
          ? { reason: "rate-limit", phase: "half-open", notBeforeMonoMs: 8000, probeActive: false }
          : null,
      counts: { held: 0, sent: i === 0 ? 1 : 0, queued: 0, closing: i === 0 ? 1 : 0 },
      window: {
        rpmUsed: "1",
        inputTokens: "9007199254740993",
        outputTokens: "16",
        unknownRequests: "1",
        nextChangeMonoMs: 60000,
      },
    })),
    requests: [
      {
        requestId: "123",
        context: {
          purpose: "subtask",
          sessionId: "ram-session",
          taskId: "ram-task",
          rootTaskId: "ram-root",
        },
        groupIds: ["user:g0"],
        phase: "closing",
        deadlineMonoMs: 15000,
        demand: "tokens",
      },
    ],
  });
}

async function fixture({ large = false, capacityAvailable = true } = {}) {
  const deny = () => assert.fail("unreviewed native IO or import");
  const state = {
    now: 10000,
    serial: 0,
    microtasks: 0,
    reads: 0,
    starts: [],
    stdout: [],
    stderr: [],
    snapshot: snapshot(large ? 31 : 1),
    capacityAvailable,
    afterPage: undefined,
    backpressure: false,
    tty: false,
    session: { sessionId: "ram-session", busy: true },
  };
  const timers = new Map(),
    sockets = [],
    listeners = new Set(),
    effects = [],
    transportEvents = new EventEmitter();
  let timerId = 0,
    api;
  const schedule = (fn, ms) => {
    assert.ok(ms >= 0 && ms <= 45000 && timers.size < 32 && ++timerId <= 256);
    timers.set(timerId, fn);
    return timerId;
  };
  const clear = (id) => timers.delete(id);
  const core = {
    capacitySnapshot() {
      return state.snapshot;
    },
    async readCapacity() {
      assert.ok(++state.reads <= 16);
      return state.snapshot;
    },
    observeCapacity(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    startCapacityProbe(input) {
      assert.ok(state.starts.length < 8);
      input.assertAuthorized();
      const result = deferred(),
        physical = deferred();
      const row = { input, result, physical, stdoutAtStart: state.stdout.join("") };
      state.starts.push(row);
      return { result: result.promise, settled: physical.promise };
    },
  };
  let operations;
  function socketFactory(endpoint) {
    assert.equal(endpoint, "ram:capacity");
    assert.ok(sockets.length < 8);
    const socket = new EventEmitter();
    socket.writableLength = 0;
    socket.destroyed = false;
    socket.calls = [];
    socket.frames = [];
    const ownerId = `ram-owner-${sockets.length}`,
      pending = new Set();
    let live = true;
    const send = (value) => {
      if (!live) return false;
      const frame = JSON.stringify(value) + "\n";
      assert.ok(Buffer.byteLength(frame) <= 65536);
      socket.frames.push(plain(value));
      if (value.method === "model/capacityChanged")
        transportEvents.emit("capacityChanged", plain(value));
      queueMicrotask(() => {
        if (live) socket.emit("data", Buffer.from(frame));
      });
      if (value.result?.nextCursor && state.afterPage) {
        const fn = state.afterPage;
        state.afterPage = undefined;
        fn();
      }
      const accepted = !state.backpressure;
      state.backpressure = false;
      return accepted;
    };
    const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
    const run = (operation, onFailure) => {
      assert.ok(pending.size < 32);
      const work = Promise.resolve().then(operation).catch(onFailure);
      pending.add(work);
      void work.then(() => pending.delete(work));
    };
    const protocol = new api.ConnectionProtocol({
      instanceId: "ram-daemon",
      available: () => ({
        runtime: true,
        history: false,
        shutdown: false,
        submission: true,
        queries: false,
        permissionCeiling: true,
        inputQueue: true,
        modelCapacity: state.capacityAvailable,
      }),
      connectApprovals() {},
      onInitialized() {
        requests.onInitialized();
      },
      send,
      fail,
      failOperation: (id, error) => fail(id, -32000, String(error.message)),
    });
    const approvals = {
      captureInteractiveOwnerCheck(id) {
        assert.equal(id, ownerId);
        return () => {
          if (!live) throw new Error("original RAM interactive owner disconnected");
        };
      },
    };
    const requests = api.connectModelCapacity(
      socket,
      "ram-daemon",
      {
        modelClient: core,
        capacityOperations: operations,
        scoutRuntime: {
          approvals,
          sessions: {
            status(id) {
              assert.equal(id, state.session.sessionId);
              return { busy: state.session.busy };
            },
          },
        },
      },
      protocol,
      ownerId,
      () => state.session.sessionId,
      {
        run,
        send,
        fail,
        failOperation: (id, error) => fail(id, -32000, String(error.message)),
      },
    );
    socket.write = (frame, callback) => {
      assert.ok(live && socket.calls.length < 80);
      assert.ok(Buffer.byteLength(frame) <= 65536);
      const value = JSON.parse(frame);
      socket.calls.push(value);
      if (value.method === "daemon/initialize") protocol.initialize(value.id, value.params);
      else assert.equal(requests.handle(value.id, value.method, value.params), true);
      callback?.();
      return true;
    };
    socket.destroy = () => {
      if (!live) return;
      live = false;
      socket.destroyed = true;
      socket.emit("close");
    };
    Object.assign(socket, { protocol, requests, send, pending });
    sockets.push(socket);
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  }
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      Buffer,
      URL,
      Uint8Array,
      TextDecoder,
      TextEncoder,
      structuredClone,
      Date: class extends Date {
        static now() {
          return 1700000000000;
        }
      },
      performance: { now: () => state.now },
      setTimeout: schedule,
      clearTimeout: clear,
      setInterval: deny,
      fetch: deny,
      queueMicrotask: (fn) => {
        assert.ok(++state.microtasks <= 256);
        queueMicrotask(fn);
      },
      process: Object.freeze({
        env: Object.freeze({ NO_COLOR: "1" }),
        stdin: {
          get isTTY() {
            return state.tty;
          },
        },
        stdout: {
          get isTTY() {
            return state.tty;
          },
          write(value) {
            assert.ok(Buffer.byteLength(value) < 65536 && state.stdout.length < 16);
            state.stdout.push(value);
          },
        },
        stderr: {
          write(value) {
            assert.ok(Buffer.byteLength(value) < 8192 && state.stderr.length < 16);
            state.stderr.push(value);
          },
        },
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const ports = [
    ["zod", { z }],
    ["node:path", { posix: path.posix, win32: path.win32 }],
    ["node:crypto", { randomUUID: () => uuid(++state.serial) }],
    ["node:net", { createConnection: socketFactory }],
    ["@codant/core/platform", { runtimePaths: () => ({ endpoint: "ram:capacity" }) }],
    // This finite hook dispatcher isolates mount/unmount. Actual hook code, event reducer and Ink view run below.
    [
      "react",
      {
        useRef: (value) => ({ current: value }),
        useCallback: (fn) => fn,
        useEffect: (fn) => {
          assert.ok(effects.length < 4);
          effects.push(fn());
        },
      },
    ],
    ["react/jsx-runtime", jsx],
    ["ink", { Box, Text }],
    ["string-width", { default: stringWidth }],
  ];
  const cache = new Map(
    ports.map(([name, values]) => [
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
  const compile = (source, file) =>
    ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2023,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
  function load(url) {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `unreviewed source ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 128 * 1024);
    const module = new SourceTextModule(compile(source, url), {
      context,
      identifier: url,
      importModuleDynamically: deny,
    });
    cache.set(url, module);
    return module;
  }
  const entrySource = [
    `export {connectMcpClient} from "${sourceUrl("api/mcp-ipc")}";`,
    `export {ConnectionProtocol} from "${sourceUrl("api/protocol-initialization")}";`,
    `export {connectModelCapacity} from "${sourceUrl("api/model-capacity-rpc")}";`,
    `export {ModelCapacityOperations} from "${sourceUrl("api/model-capacity-operations")}";`,
    `export {runCapacityCommand} from "${sourceUrl("cli/model-capacity")}";`,
    `export {useDaemonCapacity} from "${sourceUrl("cli/tui/daemon-capacity")}";`,
    `export {applyTuiEvent} from "${sourceUrl("cli/tui/messages")}";`,
    `export {fitScreenModel,TuiView} from "${sourceUrl("cli/tui/view")}";`,
    `export {computeLayout} from "${sourceUrl("cli/tui/layout")}";`,
    `export {capacityActivityText,capacityWaitUntil} from "${sourceUrl("cli/capacity-display")}";`,
  ].join("\n");
  const entry = new SourceTextModule(compile(entrySource, "entry.ts"), {
    context,
    identifier: "ram:///capacity-management.js",
    importModuleDynamically: deny,
  });
  await entry.link((specifier, parent) =>
    load(
      aliases[specifier]
        ? sourceUrl(aliases[specifier])
        : specifier.startsWith(".")
          ? (moduleUrls.get(new URL(specifier, parent.identifier).href) ??
            new URL(specifier, parent.identifier).href)
          : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1000 });
  api = entry.namespace;
  assert.equal(cache.size, sources.length + ports.length);
  operations = new api.ModelCapacityOperations(core);
  return {
    api,
    state,
    sockets,
    timers,
    core,
    operations,
    transportEvents,
    async connect(options) {
      return api.connectMcpClient(undefined, options);
    },
    change(seq) {
      state.snapshot = immutable({ ...state.snapshot, seq });
      for (const fn of [...listeners]) fn(seq);
    },
    get subscriptions() {
      return listeners.size;
    },
    close() {
      for (const cleanup of effects) cleanup?.();
      for (const socket of sockets) socket.destroy();
      assert.equal(listeners.size, 0);
      assert.equal(timers.size, 0);
    },
  };
}

const probeInput = (operationId = uuid(100)) => ({
  instanceId: "ram-daemon",
  operationId,
  alias: "ram-model",
  groupId: "user:g0",
  configRevision: 3,
  blockRevision: "9",
});

test("attach refresh publishes an already queued session after subscribing, without a capacity read", async () => {
  const f = await fixture();
  const queued = plain(snapshot());
  queued.groups[0].blockedReason =
    queued.groups[0].blockRevision =
    queued.groups[0].cooldown =
      null;
  queued.requests[0].phase = "queued";
  queued.startupUntilMonoMs = 70000;
  f.state.snapshot = immutable(queued);
  const connection = await f.connect({ interactive: true });
  const socket = f.sockets[0],
    before = socket.frames.length,
    reads = f.state.reads;
  assert.equal(f.subscriptions, 1);
  socket.requests.refreshActivity();
  const notice = socket.frames
    .slice(before)
    .find((frame) => frame.method === "model/capacityChanged");
  assert.equal(notice.params.activity.sessionId, "ram-session");
  assert.equal(notice.params.activity.phase, "queued");
  assert.equal(notice.params.activity.untilAt, 1700000060);
  assert.equal(f.state.reads, reads);
  connection.close();
  f.close();
});

test("capacity listener is bound before connect and validates the current connection dynamically", async () => {
  const f = await fixture();
  const client = new EventEmitter();
  let connected = false,
    instanceId = "old",
    calls = 0,
    activity;
  Object.defineProperties(client, {
    connected: { get: () => connected },
    instanceId: { get: () => (connected ? instanceId : undefined) },
    capacity: {
      get: () => ({
        changed: (notification) => {
          calls++;
          return connected && notification.params.instanceId === instanceId
            ? notification.params.seq
            : undefined;
        },
      }),
    },
  });
  const session = { current: "ram-session" };
  const hook = f.api.useDaemonCapacity(
    { current: client },
    { current: () => {} },
    session,
    (value) => {
      activity = value;
    },
  );
  const unbind = hook.bind(client);
  assert.equal(client.listenerCount("capacityChanged"), 1);
  const notice = (id, sessionId, seq) => ({
    jsonrpc: "2.0",
    method: "model/capacityChanged",
    params: { instanceId: id, seq, activity: { sessionId, phase: "queued", untilAt: null } },
  });
  connected = true;
  client.emit("capacityChanged", notice("old", "ram-session", "1"));
  assert.equal(activity?.sessionId, "ram-session");
  instanceId = "new";
  client.emit("capacityChanged", notice("old", "ram-session", "2"));
  assert.equal(calls, 2);
  client.emit("capacityChanged", notice("new", "other-session", "1"));
  assert.equal(activity?.sessionId, "ram-session");
  session.current = "other-session";
  client.emit("capacityChanged", notice("new", "other-session", "1"));
  assert.equal(activity?.sessionId, "other-session");
  unbind();
  assert.equal(client.listenerCount("capacityChanged"), 0);
  f.close();
});

test("S5 management accepts one initialization, reads coherent bounded pages and invalidates without polling; old daemon stays unsupported", async () => {
  const f = await fixture({ large: true }),
    connection = await f.connect({ interactive: true }),
    socket = f.sockets[0];
  const initializationAttempts = socket.calls.filter((row) => row.method === "daemon/initialize");
  const initializationResponses = initializationAttempts.map((attempt) => {
    const responses = socket.frames.filter((frame) => frame.id === attempt.id);
    assert.equal(responses.length, 1);
    return responses[0];
  });
  assert.equal(initializationResponses.filter((frame) => frame.result !== undefined).length, 1);
  assert.ok(initializationResponses.at(-1)?.result);
  for (const frame of initializationResponses.slice(0, -1)) assert.equal(frame.error?.code, -32001);
  assert.equal(socket.protocol.nonInteractive, false);
  assert.equal(socket.protocol.modelCapacityEnabled, true);
  assert.equal(
    f.subscriptions,
    1,
    "the negotiated connection observes activity before a manual read",
  );
  assert.equal(f.state.reads, 0);
  f.state.afterPage = () => {
    f.state.snapshot = snapshot(1, "8");
    f.change("8");
  };
  const reading = connection.capacity.read();
  assert.equal(connection.capacity.read(), reading);
  const result = await reading;
  assert.equal(result.seq, "7");
  assert.equal(result.data.length, 32);
  assert.deepEqual(plain(result.totals), { groups: 31, requests: 1 });
  assert.equal(f.state.reads, 1);
  assert.equal(result.data[0].window.inputTokens, "9007199254740993");
  assert.equal(result.data.at(-1).deadlineAt, 1700000005);
  assert.equal(
    socket.calls.filter((row) => row.method === "daemon/initialize").length,
    initializationAttempts.length,
    "capacity pagination reuses the original accepted initialization",
  );
  assert.equal(socket.calls.filter((row) => row.method === "model/capacity").length, 2);
  const notice = socket.frames.find((row) => row.method === "model/capacityChanged");
  assert.equal(connection.capacity.changed(notice), "8");
  assert.equal(
    connection.capacity.changed({ ...notice, params: { ...notice.params, instanceId: "old" } }),
    undefined,
  );
  assert.equal(f.subscriptions, 1);
  for (const frame of socket.frames.filter((row) => row.result?.snapshotId))
    assert.ok(Buffer.byteLength(JSON.stringify(frame.result)) <= 48 * 1024);
  f.state.backpressure = true;
  f.change("9");
  await flush();
  assert.equal(f.state.reads, 1, "notifications must not poll or send a model request");
  assert.equal(f.state.starts.length, 0);
  assert.equal(
    f.subscriptions,
    1,
    "a false send result represents an already-buffered notification, not disconnect",
  );
  assert.equal((await connection.capacity.read()).seq, "9");
  assert.equal(f.state.reads, 2);
  assert.equal(f.subscriptions, 1);
  const queued = plain(snapshot());
  queued.groups[0].blockedReason =
    queued.groups[0].blockRevision =
    queued.groups[0].cooldown =
      null;
  queued.requests[0].phase = "queued";
  f.state.snapshot = immutable(queued);
  f.change("10");
  await flush();
  assert.equal(socket.frames.at(-1).params.activity.phase, "queued");
  assert.equal(socket.frames.at(-1).params.activity.sessionId, "ram-session");
  assert.equal(socket.frames.at(-1).params.activity.taskId, "ram-task");
  const other = plain(queued);
  other.requests[0].context.sessionId = "another-session";
  f.state.snapshot = immutable(other);
  f.change("11");
  await flush();
  assert.equal(
    socket.frames.at(-1).params.activity.phase,
    "idle",
    "another session's queued work is not attributed to this connection",
  );
  f.state.session.busy = false;
  f.change("12");
  await flush();
  assert.equal(socket.frames.at(-1).params.activity.phase, "idle");
  assert.equal(f.state.reads, 2);
  connection.close();
  f.close();
  const old = await fixture({ capacityAvailable: false }),
    legacy = await old.connect();
  const legacyAttempts = old.sockets[0].calls.filter((row) => row.method === "daemon/initialize");
  const legacyResponses = legacyAttempts.map((attempt) => {
    const responses = old.sockets[0].frames.filter((frame) => frame.id === attempt.id);
    assert.equal(responses.length, 1);
    return responses[0];
  });
  assert.equal(legacyResponses.filter((frame) => frame.result !== undefined).length, 1);
  assert.ok(legacyResponses.at(-1)?.result);
  for (const frame of legacyResponses.slice(0, -1)) assert.equal(frame.error?.code, -32001);
  assert.equal(
    Object.hasOwn(legacyAttempts.at(-1).params, "requestModelCapacity"),
    false,
    "only definite opt-in rejection permits the legacy handshake without capacity",
  );
  assert.equal(old.sockets[0].protocol.modelCapacityEnabled, false);
  await assert.rejects(legacy.capacity.read(), /不支持/);
  assert.equal(old.state.reads, 0);
  assert.equal(old.state.starts.length, 0);
  legacy.close();
  old.close();
});

test("S5 management rejects default noninteractive authority; one original operation survives disconnect and is only queried", async () => {
  const f = await fixture(),
    defaultConnection = await f.connect();
  assert.equal(f.sockets[0].protocol.nonInteractive, true);
  await defaultConnection.capacity.probe(probeInput());
  assert.equal(f.state.starts.length, 0);
  defaultConnection.close();
  const interactive = await f.connect({ interactive: true }),
    input = probeInput(uuid(101));
  const first = observe(interactive.capacity.probe(input)),
    duplicate = observe(interactive.capacity.probe(input));
  await until(() => f.state.starts.length === 1);
  await flush();
  assert.equal(first.status, "pending");
  assert.equal(duplicate.status, "pending");
  interactive.close();
  await settled(first, duplicate);
  assert.equal(ok(first).status, "unknown");
  assert.equal(ok(first).reason, "transport-unconfirmed");
  assert.equal(ok(duplicate).operationId, input.operationId);
  assert.throws(
    () => f.state.starts[0].input.assertAuthorized(),
    /original RAM interactive owner disconnected/,
  );
  const reconnected = await f.connect(),
    statusInput = { instanceId: input.instanceId, operationId: input.operationId },
    pending = await reconnected.capacity.status(statusInput);
  assert.equal(pending.status, "pending");
  assert.equal(pending.physicalSettled, false);
  f.state.starts[0].result.resolve({ status: "unknown" });
  await flush();
  const unknown = await reconnected.capacity.status(statusInput);
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.physicalSettled, false);
  f.state.starts[0].physical.resolve();
  await flush();
  const ended = await reconnected.capacity.status(statusInput);
  assert.equal(ended.status, "unknown");
  assert.equal(ended.physicalSettled, true);
  assert.equal(f.state.starts.length, 1);
  assert.ok(
    f.sockets[2].calls.every((row) =>
      ["daemon/initialize", "model/capacityProbeStatus"].includes(row.method),
    ),
  );
  const gone = await reconnected.capacity.status({
    instanceId: "previous-daemon",
    operationId: input.operationId,
  });
  assert.equal(gone.reason, "instance-changed");
  reconnected.close();
  f.close();
});

test("S5 actual CLI output and TUI transcript render the shared facts and mark notification-stale snapshots", async (t) => {
  const f = await fixture();
  assert.equal(await f.api.runCapacityCommand(["refresh"]), 0);
  const cli = f.state.stdout.join("");
  assert.match(cli, /容量组 1 · 请求 1/);
  assert.match(cli, /TPM 未知/);
  assert.match(cli, /9007199254740993/);
  assert.match(cli, /硬阻断：额度耗尽/);
  assert.equal(f.state.stderr.length, 0);
  assert.equal(await f.api.runCapacityCommand(["probe", "user:g0", "ram-model"]), 1);
  assert.equal(
    f.sockets.length,
    1,
    "non-TTY probe is refused before creating a management connection",
  );
  assert.equal(f.state.starts.length, 0);
  assert.match(f.state.stderr.join(""), /交互|TTY/);
  f.state.tty = true;
  const probeCommand = observe(f.api.runCapacityCommand(["probe", "user:g0", "ram-model"]));
  await until(() => f.state.starts.length === 1);
  const dispatched = f.sockets[1].calls.find((row) => row.method === "model/capacityProbe");
  assert.equal(f.sockets[1].protocol.nonInteractive, false);
  assert.ok(
    f.state.starts[0].stdoutAtStart.includes(dispatched.params.operationId),
    "CLI displays the original ID before dispatch",
  );
  f.state.starts[0].result.resolve({ status: "unknown" });
  f.state.starts[0].physical.resolve();
  await settled(probeCommand);
  assert.equal(ok(probeCommand), 1);
  assert.equal(
    await f.api.runCapacityCommand(["status", "ram-daemon", dispatched.params.operationId]),
    1,
  );
  assert.equal(f.state.starts.length, 1, "status only retrieves the original receipt");
  assert.match(f.state.stdout.join(""), /结果未确认，不能据此重发/);
  const connection = await f.connect({ interactive: true }),
    tuiClient = new EventEmitter();
  Object.assign(tuiClient, {
    capacity: connection.capacity,
    connected: true,
    instanceId: "ram-daemon",
  });
  let messages = [],
    activity;
  const events = {
      current: (event) => {
        messages = f.api.applyTuiEvent(messages, event);
      },
    },
    clientRef = { current: tuiClient };
  const bridge = (value) => tuiClient.emit("capacityChanged", value);
  f.transportEvents.on("capacityChanged", bridge);
  const capacity = f.api.useDaemonCapacity(
    clientRef,
    events,
    { current: "ram-session" },
    (value) => {
      activity = value;
    },
  );
  const unbind = capacity.bind(tuiClient);
  const beforeManualRead = f.state.reads;
  f.change("8");
  await flush();
  assert.equal(activity.phase, "blocked");
  assert.equal(
    f.state.reads,
    beforeManualRead,
    "current work receives an automatic hint without a capacity query",
  );
  assert.equal(messages.length, 0);
  await capacity.command("");
  assert.equal(messages.length, 1);
  const reads = f.state.reads;
  const queued = plain(snapshot());
  queued.groups[0].blockedReason =
    queued.groups[0].blockRevision =
    queued.groups[0].cooldown =
      null;
  queued.requests[0].phase = "queued";
  f.state.snapshot = immutable(queued);
  f.change("9");
  await flush();
  assert.equal(f.state.reads, reads);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /原快照已过期，请刷新/);
  assert.equal(activity.phase, "queued");
  const phase = f.api.capacityActivityText(activity);
  assert.match(phase, /等待模型共享容量/);
  const props = {
    layout: f.api.computeLayout({ columns: 120, rows: 50, hasMessages: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "RAM",
    version: "fixture",
    probe: { status: "ok" },
    daemon: {
      status: "connected",
      model: "ram-model",
      sessionId: "ram-session",
      permissionMode: "confirm",
      busy: true,
      phase,
      contextRatio: undefined,
      reconnectAttempt: 0,
      elapsedMs: 0,
    },
    messages,
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
  const model = f.api.fitScreenModel(props),
    rendered = renderToString(React.createElement(f.api.TuiView, { model, accent: undefined }), {
      columns: 120,
    });
  assert.match(rendered, /原快照已过期/);
  assert.match(rendered, /额度耗尽/);
  assert.match(rendered, /9007199254740993/);
  assert.match(rendered, /等待模型共享容量/);
  assert.ok(rendered.split("\n").length <= 49);
  t.diagnostic("CLI capacity/state/probe/status snapshot:\n" + f.state.stdout.join(""));
  t.diagnostic("TUI capacity stale snapshot 120x50:\n" + rendered);
  const narrowModel = f.api.fitScreenModel({
    ...props,
    layout: f.api.computeLayout({ columns: 40, rows: 18, hasMessages: true }),
  });
  const narrow = renderToString(
    React.createElement(f.api.TuiView, { model: narrowModel, accent: undefined }),
    { columns: 40 },
  );
  assert.ok(narrow.split("\n").length <= 17);
  assert.ok(narrow.split("\n").every((line) => stringWidth(line) <= 40));
  t.diagnostic("TUI capacity narrow snapshot 40x18:\n" + narrow);
  f.state.session.busy = false;
  f.change("10");
  await flush();
  assert.equal(activity.phase, "idle");
  assert.equal(f.api.capacityActivityText(activity), undefined);
  assert.equal(f.state.reads, reads);
  f.transportEvents.off("capacityChanged", bridge);
  unbind();
  connection.close();
  f.close();
  assert.equal(tuiClient.listenerCount("capacityChanged"), 0);
});

test("startup protection reports the unsent queued request in the current TUI", async (t) => {
  const f = await fixture();
  const source = plain(snapshot());
  source.startupUntilMonoMs = 70000;
  source.requests[0].phase = "queued";
  f.state.snapshot = immutable(source);
  const connection = await f.connect({ interactive: true });
  const tuiClient = new EventEmitter();
  Object.assign(tuiClient, {
    capacity: connection.capacity,
    connected: true,
    instanceId: "ram-daemon",
  });
  let activity;
  const bridge = (value) => tuiClient.emit("capacityChanged", value);
  f.transportEvents.on("capacityChanged", bridge);
  const capacity = f.api.useDaemonCapacity(
    { current: tuiClient },
    { current: () => assert.fail("activity must not append a transcript event") },
    { current: "ram-session" },
    (value) => {
      activity = value;
    },
  );
  const unbind = capacity.bind(tuiClient);
  const reads = f.state.reads;
  f.change("8");
  await flush();
  assert.equal(activity.phase, "blocked", "hard block has priority");
  const cooling = plain(f.state.snapshot);
  cooling.groups[0].blockedReason = cooling.groups[0].blockRevision = null;
  cooling.groups[0].cooldown.phase = "cooling";
  cooling.groups[0].cooldown.notBeforeMonoMs = 20000;
  f.state.snapshot = immutable(cooling);
  f.change("9");
  await flush();
  assert.equal(activity.phase, "queued", "later startup gate determines the earliest time");
  assert.equal(activity.untilAt, 1700000060);
  const phase = f.api.capacityActivityText(activity);
  assert.match(phase, /待发.*启动保护/);
  assert.match(phase, /结束后仍可能等待/);
  assert.match(phase, /2023-11-14T22:14:20\.000Z/);
  const props = {
    layout: f.api.computeLayout({ columns: 120, rows: 50, hasMessages: false }),
    ascii: false,
    accent: undefined,
    brandFrame: 0,
    cwd: "RAM",
    version: "fixture",
    probe: { status: "ok" },
    daemon: {
      status: "connected",
      model: "ram-model",
      sessionId: "ram-session",
      permissionMode: "confirm",
      busy: true,
      phase,
      capacityWaitUntil: f.api.capacityWaitUntil(activity),
      contextRatio: undefined,
      reconnectAttempt: 0,
      elapsedMs: 0,
    },
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
  for (const [columns, rows] of [
    [120, 50],
    [40, 18],
  ]) {
    const model = f.api.fitScreenModel({
      ...props,
      layout: f.api.computeLayout({ columns, rows, hasMessages: false }),
    });
    const rendered = renderToString(
      React.createElement(f.api.TuiView, { model, accent: undefined }),
      { columns },
    );
    assert.match(rendered, /待发.*启动保护/);
    assert.match(rendered, /2023-11-14T22:14:20\.000Z/);
    if (columns === 40) assert.match(rendered, /Ctrl\+C 关闭客户端/);
    assert.ok(rendered.split("\n").length <= rows - 1);
    assert.ok(rendered.split("\n").every((line) => stringWidth(line) <= columns));
    t.diagnostic(`Startup protection TUI ${columns}x${rows}:\n${rendered}`);
  }
  const legacy = plain(f.state.snapshot);
  legacy.groups[0].cooldown.phase = "half-open";
  legacy.groups[0].cooldown.notBeforeMonoMs = 8000;
  legacy.startupUntilMonoMs = null;
  f.state.snapshot = immutable(legacy);
  f.change("11");
  await flush();
  assert.equal(activity.untilAt, null);
  assert.match(f.api.capacityActivityText(activity), /等待模型共享容量/);
  const expired = plain(f.state.snapshot);
  expired.startupUntilMonoMs = expired.observedMonoMs;
  f.state.snapshot = immutable(expired);
  f.change("12");
  await flush();
  assert.equal(activity.untilAt, null);
  const other = plain(f.state.snapshot);
  other.startupUntilMonoMs = 70000;
  other.requests[0].context.sessionId = "other-session";
  f.state.snapshot = immutable(other);
  f.change("13");
  await flush();
  assert.equal(activity.phase, "idle");
  const active = plain(f.state.snapshot);
  active.requests[0].context.sessionId = "ram-session";
  active.requests[0].phase = "held";
  f.state.snapshot = immutable(active);
  f.change("14");
  await flush();
  assert.equal(activity.phase, "active", "held capacity is not queued");
  assert.equal(f.api.capacityActivityText(activity), undefined);
  const sent = plain(f.state.snapshot);
  sent.requests[0].phase = "sent";
  f.state.snapshot = immutable(sent);
  f.change("15");
  await flush();
  assert.equal(activity.phase, "active");
  assert.equal(f.api.capacityActivityText(activity), undefined);
  assert.equal(f.state.reads, reads, "activity does not poll capacity");
  f.transportEvents.off("capacityChanged", bridge);
  unbind();
  connection.close();
  f.close();
  assert.equal(tuiClient.listenerCount("capacityChanged"), 0);
});

test("session capacity hints use queued groups and omit ambiguous task attribution", async () => {
  const f = await fixture();
  const source = plain(snapshot(2));
  source.startupUntilMonoMs = 70000;
  source.groups[0].blockedReason = source.groups[0].blockRevision = null;
  source.groups[0].cooldown = {
    reason: "rate-limit",
    phase: "cooling",
    notBeforeMonoMs: 20000,
    probeActive: false,
  };
  source.requests[0].phase = "sent";
  delete source.requests[0].context.taskId;
  source.requests.push({
    ...source.requests[0],
    requestId: "124",
    context: { ...source.requests[0].context, taskId: "queued-task" },
    groupIds: ["user:g1"],
    phase: "queued",
  });
  f.state.snapshot = immutable(source);
  const connection = await f.connect({ interactive: true });
  const socket = f.sockets[0];
  f.change("8");
  await flush();
  let activity = socket.frames.at(-1).params.activity;
  assert.equal(
    activity.phase,
    "queued",
    "an unrelated sent group's cooldown is not the queue reason",
  );
  assert.equal(activity.untilAt, 1700000060);
  assert.equal(
    activity.taskId,
    undefined,
    "an unassigned concurrent request makes task attribution ambiguous",
  );

  const mixed = plain(f.state.snapshot);
  mixed.startupUntilMonoMs = null;
  mixed.groups[0].cooldown.phase = "half-open";
  mixed.groups[0].cooldown.notBeforeMonoMs = 8000;
  mixed.groups[1].cooldown = {
    reason: "overloaded",
    phase: "cooling",
    notBeforeMonoMs: 20000,
    probeActive: false,
  };
  mixed.requests[1].groupIds = ["user:g0", "user:g1"];
  f.state.snapshot = immutable(mixed);
  f.change("9");
  await flush();
  activity = socket.frames.at(-1).params.activity;
  assert.equal(
    activity.phase,
    "cooling",
    "a later cooling group is not hidden by an earlier half-open group",
  );
  assert.equal(activity.reason, "overloaded");
  assert.equal(activity.untilAt, 1700000010);

  const unknown = plain(f.state.snapshot);
  unknown.groups[1].cooldown.notBeforeMonoMs = null;
  f.state.snapshot = immutable(unknown);
  f.change("10");
  await flush();
  assert.equal(socket.frames.at(-1).params.activity.untilAt, null);

  const blocked = plain(f.state.snapshot);
  blocked.requests = [];
  blocked.groups[0].blockedReason = "quota";
  blocked.groups[0].blockRevision = "9";
  f.state.snapshot = immutable(blocked);
  f.change("11");
  await flush();
  assert.equal(
    socket.frames.at(-1).params.activity.phase,
    "blocked",
    "the last group's hard block remains visible",
  );
  f.state.session.sessionId = "other-session";
  f.change("12");
  await flush();
  assert.equal(
    socket.frames.at(-1).params.activity.phase,
    "idle",
    "switching sessions clears cached groups",
  );
  connection.close();
  f.close();
});

test("session capacity hints combine a request's gates before comparing queued requests", async () => {
  const f = await fixture();
  const source = plain(snapshot(2));
  source.groups[0].blockedReason = source.groups[0].blockRevision = null;
  source.groups[0].cooldown = {
    reason: "rate-limit",
    phase: "cooling",
    notBeforeMonoMs: 20000,
    probeActive: false,
  };
  source.groups[1].cooldown = {
    reason: "overloaded",
    phase: "cooling",
    notBeforeMonoMs: 40000,
    probeActive: false,
  };
  source.requests[0].phase = "queued";
  source.requests[0].groupIds = ["user:g0", "user:g1"];
  source.requests[0].deadlineMonoMs = 120000;
  const connection = await f.connect({ interactive: true });
  let seq = 7;
  const activity = async () => {
    f.state.snapshot = immutable(plain(source));
    f.change(String(++seq));
    await flush();
    const { phase, reason, untilAt } = f.sockets[0].frames.at(-1).params.activity;
    return { phase, reason, untilAt };
  };
  try {
    assert.deepEqual(await activity(), {
      phase: "cooling",
      reason: "overloaded",
      untilAt: 1700000030,
    });

    source.startupUntilMonoMs = 70000;
    assert.deepEqual(await activity(), {
      phase: "queued",
      reason: undefined,
      untilAt: 1700000060,
    });

    source.startupUntilMonoMs = null;
    source.requests.push({ ...source.requests[0], requestId: "124", groupIds: ["user:g0"] });
    assert.deepEqual(await activity(), {
      phase: "cooling",
      reason: "rate-limit",
      untilAt: 1700000010,
    });

    source.groups[1].cooldown.notBeforeMonoMs = null;
    assert.deepEqual(await activity(), {
      phase: "cooling",
      reason: "rate-limit",
      untilAt: 1700000010,
    });
    source.requests.pop();
    assert.deepEqual(await activity(), {
      phase: "cooling",
      reason: "overloaded",
      untilAt: null,
    });

    source.groups[0].cooldown.phase = "half-open";
    source.groups[0].cooldown.notBeforeMonoMs = 10000;
    source.requests.push({ ...source.requests[0], requestId: "125", groupIds: ["user:g0"] });
    assert.deepEqual(await activity(), { phase: "queued", reason: undefined, untilAt: null });
  } finally {
    connection.close();
    f.close();
  }
});
