import {
  compilerEntry,
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
  fixtureEvidencePath,
} from "./fixtures/workspace-dependencies.mjs";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import { feedbackHashes, feedbackAliases } from "./fixtures/session-feedback-sources.mjs";
import {
  installFeedbackCorePorts,
  installFeedbackApiPorts,
  installFeedbackClientPorts,
} from "./fixtures/session-feedback-ports.mjs";
import { feedbackHistory } from "./fixtures/session-feedback-history.mjs";
import { createUnsupportedMcpFacade } from "./fixtures/mcp-unsupported-facade.mjs";
import { createUnsupportedSkillsPorts } from "./fixtures/skills-unsupported-ports.mjs";
// DDD19 S3b NEW. Author/root FULL same-SHA gates precede FIRST.
// Actual backend/API and CLI consumers; Map FS, sockets, hook scheduling and clocks are substitutes.
// Never import old tests, run tools or use native product IO. Only group 6 writes three fixed wx frames.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compiler = compilerEntry;
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const root = new URL("../../", import.meta.url);
const core = new URL("packages/core/src/", root);
const tui = new URL("packages/cli/src/tui/", root);
const api = new URL("packages/api/src/", root);
const fixture = pathToFileURL(
  mkdtempSync(
    fixtureEvidencePath("CODANT_TEST_SESSION_EVIDENCE_DIR", "session-settlement-feedback-"),
  ) + path.sep,
);
const productHashes = feedbackHashes;
const code = new Map();
for (const [name, expected] of Object.entries(productHashes)) {
  const url = new URL(name, root),
    raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, name);
  const compiled = ts.transpileModule(raw, {
    fileName: fileURLToPath(url),
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
    reportDiagnostics: true,
  });
  assert.ok(!compiled.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
  code.set(url.href, compiled.outputText);
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
};
class FixtureDate extends Date {
  constructor(value = 1_759_536_000_000) {
    super(value);
  }
  static now() {
    return 1_759_536_000_000;
  }
}
const outcome = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
async function until(predicate) {
  for (let n = 0; n < 2000; n++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned operation did not reach its bounded observation point");
}
const reply = (text = "Owned answer") => ({
  reply: text,
  usage: { inputTokens: 12, outputTokens: 8, contextWindow: 128_000 },
  usageHistoryComplete: true,
});
function facts(h, input) {
  const pair = [
    h.envelope({ role: "user", content: input.text }, "user"),
    h.envelope({ role: "assistant", content: "Obtained " + input.text }, "assistant"),
  ];
  input.history.push(...pair.map((x) => x.message));
  return pair;
}
function install(h, identifier, exports) {
  if (h.modules.has(identifier)) return;
  h.replacements.set(identifier, exports);
  h.modules.set(
    identifier,
    new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      },
      { context: h.context, identifier },
    ),
  );
}
async function rpc(h, manager = h.manager) {
  const noop = () => {};
  class UnusedHandler {
    constructor() {}
    get supported() {
      return false;
    }
    handle() {
      return false;
    }
    async dispose() {}
  }
  installFeedbackApiPorts((name, value) => install(h, new URL(name, root).href, value), h.outside);
  const types = h.modules.get(new URL("model/types.ts", core).href).namespace;
  install(h, "@codant/core/model", {
    ConfigError: types.ConfigError,
    ModelFailure: types.ModelFailure,
    runSmoke: h.outside,
  });
  install(h, "@codant/core/bus", {
    BusStorageError: h.BusStorageError,
    BusError: class extends Error {
      constructor(code, message) {
        super(message);
        this.code = code;
      }
    },
  });
  install(
    h,
    "@codant/core/ant",
    h.modules.get(new URL("ant/events.ts", core).href)?.namespace ?? {},
  );
  for (const [name, exports] of [
    ["memory-rpc", { handleMemoryRequest: h.outside }],
    ["history-rpc", { SessionHistoryRequests: UnusedHandler }],
    ["daemon-lifecycle-rpc", { DaemonLifecycleRequests: UnusedHandler }],
    [
      "bus-subscription-pump",
      {
        BusSubscriptionPump: class {
          dispose = noop;
          subscribe = h.outside;
          handle(_id, method) {
            if (method.startsWith("bus/")) return h.outside();
            return false;
          }
        },
      },
    ],
  ])
    install(h, new URL(name + ".ts", api).href, exports);
  const socket = new EventEmitter(),
    responses = new Map(),
    waiters = new Map(),
    sent = [];
  let nextId = 0,
    modeChanges = 0;
  Object.assign(socket, {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    write(frame, callback) {
      assert.ok(Buffer.byteLength(frame) <= 64 * 1024);
      const value = JSON.parse(frame);
      sent.push(value);
      if (value.id !== undefined) {
        responses.set(value.id, value);
        waiters.get(value.id)?.resolve(value);
        waiters.delete(value.id);
      }
      callback?.();
      return true;
    },
    destroy() {
      if (socket.destroyed) return;
      socket.destroyed = true;
      socket.emit("close");
    },
    end() {
      if (socket.writableEnded) return;
      socket.writableEnded = true;
      socket.emit("end");
    },
  });
  const connection = h.module(new URL("connection.ts", api).href);
  if (connection.status === "unlinked") await connection.link(h.link);
  if (connection.status === "linked") await connection.evaluate();
  const { SessionEventRouter } = h.modules.get(new URL("session-events.ts", api).href).namespace;
  connection.namespace.acceptConnection(socket, "owned-daemon", {
    bus: h.bus,
    sessionEvents: new SessionEventRouter(),
    modelClient: {},
    scoutRuntime: {
      sessions: manager,
      memory: undefined,
      setPermissionMode(mode, id) {
        modeChanges++;
        manager.setPermissionMode(id, mode);
      },
    },
  });
  const call = (method, params) => {
    assert.equal(socket.destroyed, false);
    const id = "owned-rpc-" + ++nextId,
      pending = deferred();
    assert.ok(waiters.size < 8);
    waiters.set(id, pending);
    socket.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
    return pending.promise;
  };
  assert.ok((await call("daemon/initialize", { protocolVersion: "0.5" })).result);
  return {
    call,
    sent,
    get modeChanges() {
      return modeChanges;
    },
    close() {
      assert.equal(waiters.size, 0);
      socket.destroy();
    },
  };
}

function sealed(context, replacements, deny) {
  const modules = new Map();
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let value;
    if (replacements.has(identifier)) {
      const exports = replacements.get(identifier);
      value = new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, item] of Object.entries(exports)) this.setExport(name, item);
        },
        { context, identifier },
      );
    } else {
      const source = code.get(identifier) ?? zodCode.get(identifier);
      if (source === undefined) return deny("unlisted source");
      value = new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("dynamic import"),
      });
    }
    modules.set(identifier, value);
    return value;
  }
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (feedbackAliases[specifier]) return module(new URL(feedbackAliases[specifier], root).href);
    if (specifier === "@codant/api/mcp-client")
      return module(new URL("packages/api/src/mcp-client.ts", root).href);
    if (specifier === "@codant/api/mcp-protocol")
      return module(new URL("packages/api/src/mcp-protocol.ts", root).href);
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (specifier === "@codant/api/framing") return module(new URL("framing.ts", api).href);
    if (specifier === "@codant/api/protocol") return module(new URL("protocol.ts", api).href);
    if (specifier.startsWith(".")) {
      const url = new URL(specifier, parent.identifier).href;
      const candidates = parent.identifier.startsWith(zodRoot)
        ? [url]
        : [url.replace(/\.js$/, ".ts"), url.replace(/\.js$/, ".tsx")];
      for (const candidate of candidates)
        if (code.has(candidate) || zodCode.has(candidate) || replacements.has(candidate))
          return module(candidate);
    }
    return deny("unlisted import: " + specifier);
  };
  return { module, modules, link };
}

const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
const zodCode = new Map();
function readZod(identifier) {
  if (zodCode.has(identifier)) return;
  assert.ok(identifier.startsWith(zodRoot) && identifier.endsWith(".js") && zodCode.size < 128);
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.ok(Buffer.byteLength(raw) < 512 * 1024);
  zodCode.set(identifier, raw);
  const imports = [
    ...raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm),
    ...raw.matchAll(/^\s*import\s*"([^"]+)"/gm),
  ];
  for (const match of imports) {
    assert.ok(match[1].startsWith("."));
    readZod(new URL(match[1], identifier).href);
  }
}
readZod(new URL("index.js", zodRoot).href);
assert.equal(zodCode.size, 95);
assert.equal(
  hash(
    [...zodCode]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([url, raw]) => url.slice(zodRoot.length) + "\0" + hash(raw) + "\n")
      .join(""),
  ),
  "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
);

async function clientHarness(initialMode = "confirm") {
  const cells = [],
    timers = new Map(),
    clients = [],
    accepted = [],
    delivered = [],
    gates = [];
  let cursor = 0,
    dirty = false,
    current,
    nextTimer = 0,
    outside = 0,
    seq = 0,
    endpoint = "memory-s3b",
    closed = false;
  const deny = (detail) => {
    outside++;
    throw new Error("Outside S3b CLI memory fixture: " + detail);
  };
  const state = {
    sends: [],
    resumes: [],
    attaches: [],
    exits: [],
    sendPlans: [],
    resumePlans: [],
    attachPlans: [],
    modes: new Map(),
    owner: "s3b-session",
    latest: "other-saved-session",
    constructs: 0,
  };
  const noop = () => {};
  const slot = (kind, init) => {
    assert.ok(cursor < 160);
    const index = cursor++;
    if (!cells[index]) cells[index] = { kind, ...init() };
    assert.equal(cells[index].kind, kind);
    return cells[index];
  };
  const changed = (a, b) => !a || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  const React = {
    useRef(value) {
      return slot("ref", () => ({ value: { current: value } })).value;
    },
    useState(initial) {
      const cell = slot("state", () => ({
        value: typeof initial === "function" ? initial() : initial,
      }));
      cell.set ??= (update) => {
        cell.value = typeof update === "function" ? update(cell.value) : update;
        dirty = true;
      };
      return [cell.value, cell.set];
    },
    useCallback(fn, deps) {
      const cell = slot("callback", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.value = fn;
        cell.deps = [...deps];
      }
      return cell.value;
    },
    useEffect(effect, deps) {
      const cell = slot("effect", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.effect = effect;
        cell.deps = [...deps];
        cell.pending = true;
      }
    },
  };
  const clock = (callback, ms) => {
    assert.ok([100, 1000, 5000, 30000].includes(ms));
    assert.ok(timers.size < 16);
    const value = { id: ++nextTimer, callback, ms, unref: () => value };
    timers.set(value.id, value);
    return value;
  };
  const clear = (value) => timers.delete(value?.id);
  const replacements = new Map([
    ["react", React],
    ["node:crypto", { randomUUID: () => `owned-turn-${++state.constructs}` }],
    ["node:net", { createConnection: () => deny("native socket") }],
    ["node:events", { EventEmitter }],
    [
      new URL("daemon-handshake.ts", tui).href,
      { negotiateDaemonProtocol: () => deny("transport handshake") },
    ],
    [new URL("connection-memory.ts", tui).href, { memoryReader: () => deny("memory IO") }],
  ]);
  for (const [name, exports] of [
    ["daemon-history", { useDaemonHistory: () => ({}) }],
    ["daemon-skills", { useDaemonSkills: () => createUnsupportedSkillsPorts(deny) }],
    [
      "daemon-skill-submit",
      { useDaemonSkillSubmit: () => createUnsupportedSkillsPorts(deny).submitSkill },
    ],
    ["daemon-memory", { useDaemonMemory: () => ({}) }],
    [
      "daemon-swarm",
      {
        useDaemonSwarm: () => ({
          swarm: undefined,
          refreshSwarm: deny,
          startSwarm: noop,
          resetSwarm: noop,
          receiveSwarm: deny,
          receiveSwarmBus: deny,
        }),
      },
    ],
    [
      "daemon-approvals",
      {
        useDaemonApprovals: () => ({
          approval: undefined,
          respondApproval: deny,
          receiveApproval: deny,
          resetApprovals: noop,
        }),
      },
    ],
    [
      "daemon-context",
      {
        useDaemonContext: () => ({
          compactNow: deny,
          contextBreakdown: deny,
          resetContext: noop,
        }),
      },
    ],
    [
      "daemon-controls",
      { useDaemonControls: () => ({ setMode: deny, refresh: deny, resetControls: noop }) },
    ],
    [
      "daemon-inventory",
      {
        useDaemonInventory: () => ({
          mcp: createUnsupportedMcpFacade(deny),
          mcpStatus: deny,
          skillsList: deny,
          resetInventory: noop,
        }),
      },
    ],
    [
      "daemon-bootstrap",
      {
        bootstrapDaemon(options) {
          assert.ok(options.isCurrent());
          options.updateState({
            status: "connected",
            sessionId: state.owner,
            model: "fixture-model",
          });
          options.updateState({ permissionMode: initialMode });
          options.onReady();
        },
      },
    ],
  ])
    replacements.set(new URL(name + ".ts", tui).href, exports);
  const context = createContext(
    {
      URL,
      Error,
      Date: FixtureDate,
      TextDecoder,
      TextEncoder,
      AbortController,
      AbortSignal,
      Buffer,
      process: new Proxy(
        {},
        {
          get(_target, key) {
            if (key === "cwd") return () => workspaceRoot;
            if (key === "platform") return process.platform;
            return deny("process");
          },
        },
      ),
      fetch: () => deny("network"),
      console: new Proxy({}, { get: () => deny("console") }),
      setTimeout: clock,
      clearTimeout: clear,
      setInterval: clock,
      clearInterval: clear,
      queueMicrotask: (callback) => {
        assert.ok(accepted.length < 32);
        accepted.push(outcome(Promise.resolve().then(callback)));
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  installFeedbackClientPorts(
    (name, value) =>
      replacements.set(name.startsWith("@") ? name : new URL(name, root).href, value),
    deny,
  );
  const loader = sealed(context, replacements, deny),
    connectionKey = new URL("connection.ts", tui).href;
  const connection = loader.module(connectionKey);
  await connection.link(loader.link);
  await connection.evaluate();
  const TuiRpcError = connection.namespace.TuiRpcError;
  class MemoryClient extends connection.namespace.TuiDaemonClient {
    constructor(name) {
      super(name);
      assert.ok(clients.length < 3);
      this.ready = true;
      clients.push(this);
    }
    get connected() {
      return this.ready;
    }
    get supportsSessionAttachment() {
      return true;
    }
    get supportsSessionResumeCwd() {
      return true;
    }
    disconnect() {
      this.ready = false;
      this.removeAllListeners();
    }
    sessionSend(id, text, options) {
      assert.ok(state.sends.length < 16);
      if (options !== undefined) assert.deepEqual(Reflect.ownKeys(options), ["images"]);
      const record = {
        id,
        text,
        images: options?.images === undefined ? undefined : plain(options.images),
      };
      state.sends.push(record);
      const plan = state.sendPlans.shift();
      assert.equal(typeof plan, "function", "Every memory RPC dispatch has an owned plan");
      return plan(record, this);
    }
    sessionResume(id) {
      state.resumes.push(id);
      const plan = state.resumePlans.shift();
      return plan
        ? plan(id, this)
        : Promise.resolve({
            sessionId: id ?? state.latest,
            restored: 12,
            preview: [{ role: "assistant", text: "only-short-preview" }],
          });
    }
    sessionAttach(id, onAttached) {
      state.attaches.push(id);
      const plan = state.attachPlans.shift();
      const value = plan
        ? plan(id, this)
        : Promise.resolve({
            sessionId: id,
            status: "idle",
            mode: state.modes.get(id) ?? "confirm",
          });
      return Promise.resolve(value).then((info) => {
        onAttached(info);
        return info;
      });
    }
    sessionStart(cwd) {
      assert.equal(cwd, workspaceRoot);
      return Promise.resolve({ sessionId: "new-owner" });
    }
    sessionExit(id) {
      state.exits.push(id);
      return Promise.resolve();
    }
  }
  // The actual class/error is loaded; connection/bootstrap RPC ports stay in owned memory.
  loader.modules.delete(connectionKey);
  replacements.set(connectionKey, { TuiDaemonClient: MemoryClient, TuiRpcError });
  const hook = loader.module(new URL("useDaemon.ts", tui).href),
    messages = loader.module(new URL("daemon-messages.ts", tui).href);
  for (const module of [hook, messages]) {
    if (module.status === "unlinked") await module.link(loader.link);
    if (module.status === "linked") await module.evaluate();
  }
  const render = () => {
    for (let n = 0; n < 20; n++) {
      dirty = false;
      cursor = 0;
      const m = messages.namespace.useDaemonMessages();
      const daemon = hook.namespace.useDaemon((event) => {
        delivered.push(plain(event));
        m.onDaemonEvent(event);
      }, endpoint);
      current = { m, daemon };
      for (const cell of cells)
        if (cell.kind === "effect" && cell.pending) {
          cell.pending = false;
          cell.cleanup?.();
          cell.cleanup = cell.effect();
        }
      if (!dirty) return;
    }
    assert.fail("Owned hook did not stabilize");
  };
  render();
  const track = (promise) => {
    const value = outcome(promise);
    accepted.push(value);
    return promise;
  };
  const pendingSend = () => {
    const gate = deferred();
    gates.push(gate);
    state.sendPlans.push(() => gate.promise);
    return gate;
  };
  return {
    ports: state,
    TuiRpcError,
    delivered,
    render,
    pendingSend,
    ownGate() {
      const gate = deferred();
      gates.push(gate);
      return gate;
    },
    get client() {
      return clients.at(-1);
    },
    get messages() {
      render();
      return current.m.messages;
    },
    get state() {
      render();
      return current.daemon.state;
    },
    addUser(text) {
      current.m.addMessage(text, "user");
      render();
    },
    submit(text, images, onAccepted) {
      render();
      return track(current.daemon.submit(text, images, onAccepted));
    },
    resume(id) {
      render();
      return track(current.daemon.resumeSession(id));
    },
    newSession() {
      render();
      return track(current.daemon.newSession());
    },
    event(type, fields = {}) {
      render();
      clients.at(-1).emit("sessionEvent", {
        sessionId: current.daemon.state.sessionId,
        turnId: "owner-turn",
        seq: ++seq,
        type,
        ...fields,
      });
      render();
    },
    emit(name, value) {
      clients.at(-1).emit(name, value);
      render();
    },
    async settle() {
      for (let n = 0; n < 30; n++) {
        await Promise.resolve();
        render();
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const cell of cells) if (cell.kind === "effect") cell.cleanup?.();
      // Invalidate the owner before settling test-owned promises; no new RPC/business cleanup.
      for (const gate of gates) gate.resolve({ reply: "Owned resource settlement" });
      timers.clear();
      const results = await Promise.all(accepted);
      assert.ok(results.length < 32);
      cells.length = 0;
      assert.equal(timers.size, 0);
      assert.equal(outside, 0);
    },
  };
}

const dir = path.resolve("/.codant-virtual-ddd19-settlement");
const workspaceRoot = path.resolve("/.codant-virtual-ddd19-workspace");
const writesDir = path.join(dir, ".writes");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function backend() {
  let sessionId, rawPath, metadataDir, Lease;
  const workAlias = path.resolve("/.codant-virtual-ddd19-workspace-alias"),
    otherWorkspace = path.resolve("/.codant-virtual-ddd19-other-workspace");
  const state = {
    files: new Map(),
    directories: new Set([dir, workspaceRoot, otherWorkspace]),
    aliasTarget: workspaceRoot,
    workspaceCalls: [],
    readers: new Set(),
    readerFailure: undefined,
    replies: [],
    workspaceGate: undefined,
    allowed: new Set(),
    handles: new Set(),
    events: [],
    faults: [],
    inode: 9_007_199_254_740_993n,
    clock: 1_000_000n,
    now: 21,
    uuids: 0,
    outside: 0,
    danger: 0,
    rawLoads: 0,
    onAppend: undefined,
    plans: [],
    inputs: [],
    workerRuns: 0,
    runningWorkers: 0,
    tasks: new Map(),
    registry: new Map(),
    timers: new Set(),
    submits: 0,
    renewals: 0,
    completes: 0,
    failures: 0,
    cancels: 0,
    workerConstructs: 0,
    hookEvents: [],
    fatal: [],
    executionFailure: undefined,
    terminalFailure: undefined,
    renewalFailure: undefined,
  };
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD19 S3b owned memory fixture");
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const history = feedbackHistory(state, dir, () => sessionId);
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const put = (name, bytes, extra = {}) => {
    if (history.fileAllowed(name)) {
      state.allowed.add(name);
    } else if (name !== rawPath) {
      assert.equal(path.dirname(name), metadataDir);
      assert.match(path.basename(name), /^[0-9a-f-]{36}\.(?:json|done)$/);
      const batchId = path.basename(name).slice(0, -5);
      for (const suffix of ["json", "done"])
        state.allowed.add(path.join(metadataDir, `${batchId}.${suffix}`));
      state.directories.add(writesDir);
      state.directories.add(metadataDir);
    }
    assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
    const old = state.files.get(name),
      stamp = ++state.clock;
    state.files.set(name, {
      bytes: Buffer.from(bytes),
      dev: 18_014_398_509_481_985n,
      ino: old?.ino ?? ++state.inode,
      mtimeNs: stamp,
      ctimeNs: stamp,
      ...extra,
    });
  };
  const info = (cell, bigint, directory = false) => ({
    dev: bigint ? (cell?.dev ?? 1n) : Number(cell?.dev ?? 1n),
    ino: bigint ? (cell?.ino ?? 2n) : Number(cell?.ino ?? 2n),
    size: bigint ? BigInt(cell?.bytes.length ?? 0) : (cell?.bytes.length ?? 0),
    mtimeMs: Number(cell?.mtimeNs ?? 1n) / 1000000,
    mtimeNs: cell?.mtimeNs ?? 1n,
    ctimeNs: cell?.ctimeNs ?? 1n,
    isFile: () => !directory,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  });
  const fault = (which, op, options = {}) => {
    const error = new Error(`Owned ${which} ${op} failure`);
    state.faults.push({ which, op, remaining: 1, skip: 0, ...options, error });
    return error;
  };
  const hit = (which, op) => {
    const rule = state.faults.find(
      (item) => item.which === which && item.op === op && item.remaining,
    );
    if (!rule) return undefined;
    if (rule.skip) {
      rule.skip--;
      return undefined;
    }
    rule.remaining--;
    return rule;
  };
  const memoryFS = {
    stat: async (name) => {
      if (![workspaceRoot, otherWorkspace].includes(name)) return outside();
      state.workspaceCalls.push({ op: "stat", name });
      if (state.workspaceGate) await state.workspaceGate.promise;
      return info(undefined, false, true);
    },
    mkdir: async (name, options) => {
      if (
        (!history.directoryAllowed(name) && ![dir, writesDir, metadataDir].includes(name)) ||
        options?.recursive !== true
      )
        return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      if ([workspaceRoot, otherWorkspace, workAlias].includes(name)) {
        state.workspaceCalls.push({ op: "realpath", name });
        return name === workAlias ? state.aliasTarget : name;
      }
      if (!history.directoryAllowed(name) && ![dir, writesDir, metadataDir].includes(name))
        return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if (history.directoryAllowed(name) || [dir, writesDir, metadataDir].includes(name))
        throw missing();
      if (!history.fileAllowed(name) && !state.allowed.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    readdir: async (name) => {
      if (!history.directoryAllowed(name) && ![dir, writesDir, metadataDir].includes(name))
        return outside();
      if (!state.directories.has(name)) throw missing();
      return [
        ...new Set(
          [...state.files.keys(), ...state.directories]
            .filter((item) => path.dirname(item) === name)
            .map((item) => path.basename(item)),
        ),
      ];
    },
    open: async (name, flags, mode) => {
      if (!history.fileAllowed(name) && !state.allowed.has(name)) return outside();
      assert.ok(mode === 0o600 || (flags === "r" && mode === undefined));
      assert.ok(["r", "wx", "wx+", "ax+", existingAppend].includes(flags));
      const which = history.kind(
        name,
        name === rawPath ? "raw" : name.endsWith(".done") ? "done" : "intent",
      );
      state.events.push({ op: "open", name, which, flags });
      const opening = hit(which, "open");
      if (opening) throw opening.error; // No FD or owned cell is allocated on a failed open.
      let cell = state.files.get(name);
      if (flags === "wx" || flags === "wx+" || flags === "ax+") {
        assert.equal(
          flags === "ax+",
          name === rawPath ||
            (history.fileAllowed(name) && name.endsWith(".jsonl") && flags !== "wx"),
        );
        if (cell) throw Object.assign(new Error("Owned entry exists"), { code: "EEXIST" });
        put(name, "");
        cell = state.files.get(name);
      } else if (!cell) throw missing();
      let ended = false;
      const live = () => {
        if (ended) return outside();
      };
      const handle = {
        stat: async (options) => {
          live();
          return info(cell, options?.bigint);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.ok(
            (Buffer.isBuffer(buffer) || ArrayBuffer.isView(buffer)) &&
              Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 64 * 1024 &&
              Number.isSafeInteger(position) &&
              position >= 0,
          );
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          const count = Math.max(0, Math.min(length, cell.bytes.length - position));
          buffer.set(cell.bytes.subarray(position, position + count), offset);
          state.events.push({ op: "read", which, position, length, count });
          return { bytesRead: count, buffer };
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          state.onAppend?.(which);
          const rule = hit(which, "append"),
            count = rule ? (rule.partial ?? 0) : bytes.length;
          assert.ok(count >= 0 && count <= bytes.length && cell.bytes.length + count <= 512 * 1024);
          if (count) {
            cell.bytes = Buffer.concat([cell.bytes, bytes.subarray(0, count)]);
            cell.mtimeNs = cell.ctimeNs = ++state.clock;
          }
          state.events.push({ op: "append", which, count });
          if (rule) throw rule.error;
        },
        sync: async () => {
          live();
          state.events.push({ op: "sync", which });
          const rule = hit(which, "sync");
          if (rule) throw rule.error;
        },
        close: async () => {
          if (ended) return;
          state.events.push({ op: "close", which });
          const rule = hit(which, "close");
          if (rule) throw rule.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      state.handles.add(handle);
      return handle;
    },
    rename: danger,
    writeFile: danger,
    rm: danger,
    unlink: danger,
    truncate: danger,
  };
  class MemoryDate extends Date {
    static now() {
      assert.ok(state.now < 2000);
      return state.now++;
    }
  }
  const timer = (callback, milliseconds) => {
    assert.ok(
      state.timers.size < 32 && [100, 1000, 5000, 30_000, 60_000, 600_000].includes(milliseconds),
    );
    const value = { callback, milliseconds, unref: () => value };
    state.timers.add(value);
    return value;
  };
  const untimer = (value) => {
    state.timers.delete(value);
  };
  const registry = {
    register(kind) {
      assert.equal(kind, "worker");
      assert.equal(state.registry.size, 0);
      const handle = { id: "owned-worker", abortController: new AbortController() };
      state.registry.set(handle.id, handle);
      return handle;
    },
    get(id) {
      assert.equal(id, "owned-worker");
      return state.registry.get(id);
    },
    resetAbort(id) {
      const handle = registry.get(id);
      assert.ok(handle);
      handle.abortController = new AbortController();
    },
    setStatus(id, status) {
      assert.ok(registry.get(id));
      state.events.push({ op: "registry-status", status });
    },
    setDetail(id, detail) {
      assert.ok(registry.get(id));
      state.events.push({ op: "registry-detail", detail });
    },
    unregister(id, reason) {
      assert.equal(id, "owned-worker");
      state.registry.delete(id);
      state.events.push({ op: "registry-release", reason });
    },
  };
  const task = (id) => {
    const value = state.tasks.get(id);
    assert.ok(value);
    return value;
  };
  const bus = {
    submit(input) {
      assert.ok(state.submits < 12);
      assert.ok(
        input.acceptance.includes("保存会话历史") ||
          input.acceptance === "确认原上下文压缩采用及后置结果",
      );
      const value = { id: "owned-task-" + ++state.submits, status: "pending", execution: {} };
      state.tasks.set(value.id, value);
      return value;
    },
    claim(id, agentId) {
      const value = task(id);
      assert.equal(agentId, "owned-worker");
      value.status = "running";
      value.lease = { agentId, generation: 1 };
      return { generation: 1 };
    },
    assertExecution(id, agentId, generation) {
      if (state.executionFailure) throw state.executionFailure;
      const value = task(id);
      assert.equal(value.status, "running");
      assert.deepEqual(value.lease, { agentId, generation });
    },
    renew(id, agentId, generation) {
      bus.assertExecution(id, agentId, generation);
      state.renewals++;
      if (state.renewalFailure) throw state.renewalFailure;
    },
    state: (id) => ({ tasks: [task(id)] }),
    taskGet: (id) => ({ task: task(id) }),
    executionSnapshot: task,
    requestCancel(id, reason) {
      task(id).execution.cancel = { reason };
    },
    cancel(id, reason) {
      state.cancels++;
      if (state.terminalFailure) throw state.terminalFailure;
      task(id).status = "cancelled";
      task(id).reason = reason;
    },
    fail(id, agentId, generation, reason) {
      assert.deepEqual(task(id).lease, { agentId, generation });
      state.failures++;
      if (state.terminalFailure) throw state.terminalFailure;
      task(id).status = "failed";
      task(id).reason = reason;
    },
    complete(id, agentId, generation, reply) {
      bus.assertExecution(id, agentId, generation);
      state.completes++;
      task(id).status = "completed";
      task(id).reply = reply;
    },
  };
  class MemoryWorker {
    constructor(deps) {
      assert.equal(deps.bus, bus);
      assert.equal(deps.workspaceRoot, workspaceRoot);
      assert.equal(deps.id, "owned-worker");
      assert.ok(++state.workerConstructs <= 4);
      this.id = deps.id;
      this.readFileState = { clear: () => state.events.push({ op: "memory-read-state-clear" }) };
    }
    async runMessage(input) {
      assert.ok(input.execution instanceof Lease && state.workerRuns < 12);
      input.execution.assertFor(bus, input.taskId, this.id, input.generation);
      state.inputs.push(input);
      state.workerRuns++;
      const plan = state.plans.shift();
      assert.equal(typeof plan, "function");
      state.runningWorkers++;
      try {
        return await plan(input);
      } finally {
        state.runningWorkers--;
      }
    }
  }
  const projectConfig = Object.freeze({ rootMarkers: [], fallbackFilenames: [] });
  const context = createContext(
    {
      URL,
      Error,
      AggregateError,
      TextDecoder,
      TextEncoder,
      AbortController,
      AbortSignal,
      Date: MemoryDate,
      Uint8Array,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        concat: (buffers) => {
          assert.ok(buffers.every(Buffer.isBuffer));
          assert.ok(buffers.reduce((n, b) => n + b.length, 0) <= 512 * 1024);
          return Buffer.concat(buffers);
        },
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.alloc(size);
        },
      }),
      process: new Proxy(
        {},
        {
          get(_target, key) {
            if (key === "cwd") return () => workspaceRoot;
            if (key === "platform") return process.platform;
            return outside();
          },
        },
      ),
      fetch: outside,
      setTimeout: timer,
      clearTimeout: untimer,
      setInterval: timer,
      clearInterval: untimer,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    ["node:string_decoder", { StringDecoder }],
    ["node:util", { isDeepStrictEqual }],
    ["node:os", { homedir: outside }],
    [
      "node:fs",
      {
        constants: Object.freeze({ O_RDWR: constants.O_RDWR, O_APPEND: constants.O_APPEND }),
        lstatSync: (name) => {
          assert.ok([workspaceRoot, otherWorkspace].includes(name));
          return info(undefined, true, true);
        },
        statSync: (name) => {
          assert.ok([workspaceRoot, otherWorkspace].includes(name));
          return info(undefined, true, true);
        },
        realpathSync: (name) => {
          assert.ok([workspaceRoot, otherWorkspace].includes(name));
          return name;
        },
      },
    ],
    ["node:fs/promises", memoryFS],
    [
      new URL("ant/session-history.ts", core).href,
      {
        sessionsDir: () => dir,
        listSavedSessions: outside,
        sweepExpiredSessions: outside,
        readSavedSessionFile: async (requestedDir, id) => {
          if (requestedDir !== dir || id !== sessionId) return outside();
          const cell = state.files.get(rawPath);
          if (!cell) throw missing();
          state.rawLoads++;
          return cell.bytes.toString("utf8"); // Narrow same-Map bytes; catalog/raw-reader are not exercised.
        },
      },
    ],
    [
      new URL("ant/worker.ts", core).href,
      { WorkerAnt: MemoryWorker, CompactionFileReadError: class extends Error {} },
    ],
    [new URL("ant/compact-enhanced.ts", core).href, { executeCompact: outside }],
    [new URL("ant/microcompact.ts", core).href, { microcompact: outside }],
    [new URL("memory/compaction-trace.ts", core).href, { projectCompactionTrace: outside }],
    [
      new URL("ant/context.ts", core).href,
      {
        discoverProjectDoc: async (requested, config) => {
          assert.equal(requested, workspaceRoot);
          assert.equal(config, projectConfig);
          return { content: "", files: [], truncated: false };
        },
      },
    ],
    [
      new URL("ant/scout.ts", core).href,
      {
        DEFAULT_SCOUT_LIMITS: Object.freeze({
          maxTurns: 30,
          maxToolRounds: 10,
          trailAmount: 1,
          idleTimeoutS: 600,
        }),
      },
    ],
    [
      new URL("ant/compact-session.ts", core).href,
      { summaryAsMessage: outside, runCompact: outside, snapshotSession: outside },
    ],
    [new URL("hooks.ts", core).href, { hookEngine: outside }],
    [
      new URL("ant/image-session.ts", core).href,
      {
        persistImage: outside,
        persistedText: outside,
        loadImage: outside,
        attachmentsDir: outside,
      },
    ],
    [
      new URL("ant/history-catalog.ts", core).href,
      {
        findSavedSessionFile: async (requested, id) => {
          assert.equal(requested, dir);
          assert.equal(id, sessionId);
          return state.files.has(rawPath)
            ? { id, name: sessionId + ".jsonl", path: rawPath }
            : undefined;
        },
        latestSavedSessionFile: async (requested) => {
          assert.equal(requested, dir);
          return state.files.has(rawPath)
            ? { id: sessionId, name: sessionId + ".jsonl", path: rawPath }
            : undefined;
        },
        readHistoryCatalog: outside,
      },
    ],
    [
      new URL("ant/session-history-reader.ts", core).href,
      {
        SessionHistoryReader: class {
          static async open(requested, id, source, signal) {
            assert.equal(requested, dir);
            assert.equal(id, sessionId);
            assert.equal(source, "sessions");
            signal.throwIfAborted();
            const reader = {
              read: async (cursor) => ({ cursor, rows: [], done: true }),
              close: async () => {
                if (state.readerFailure) {
                  const error = state.readerFailure;
                  state.readerFailure = undefined;
                  throw error;
                }
                state.readers.delete(reader);
              },
            };
            state.readers.add(reader);
            return reader;
          }
        },
      },
    ],
    [new URL("bus/audit-event.ts", core).href, { parseAuditEnvelope: outside }],
    [
      new URL("bus/journal.ts", core).href,
      { parseFactBatch: outside, parseProjectionRow: outside, projectFacts: outside },
    ],
    [
      new URL("bus/signals.ts", core).href,
      {
        BusError: class {
          constructor() {
            outside();
          }
        },
      },
    ],
    [
      new URL("bus/task-store-query.ts", core).href,
      { signalsFromStore: outside, taskTreeFromStore: outside },
    ],
  ]);
  installFeedbackCorePorts(
    (name, value) => replacements.set(new URL(name, root).href, value),
    outside,
  );
  const modules = new Map();
  for (const [identifier, exports] of replacements)
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context, identifier },
      ),
    );
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    const source = code.get(identifier) ?? zodCode.get(identifier);
    if (source === undefined) return outside();
    const value = new SourceTextModule(source, {
      context,
      identifier,
      initializeImportMeta: (meta) => {
        meta.url = identifier;
      },
      importModuleDynamically: outside,
    });
    modules.set(identifier, value);
    return value;
  }
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (feedbackAliases[specifier]) return module(new URL(feedbackAliases[specifier], root).href);
    if (specifier === "@codant/api/mcp-client")
      return module(new URL("packages/api/src/mcp-client.ts", root).href);
    if (specifier === "@codant/api/mcp-protocol")
      return module(new URL("packages/api/src/mcp-protocol.ts", root).href);
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      const resolved = new URL(specifier, parent.identifier).href;
      const identifier = parent.identifier.startsWith(zodRoot)
        ? resolved
        : resolved.replace(/\.js$/, ".ts");
      if (code.has(identifier) || zodCode.has(identifier) || replacements.has(identifier))
        return module(identifier);
    }
    return outside();
  };
  const managerModule = module(new URL("ant/session.ts", core).href);
  await managerModule.link(link);
  await managerModule.evaluate();
  const h = modules.get(new URL("ant/history-manager.ts", core).href).namespace;
  const ConfigError = modules.get(new URL("model/types.ts", core).href).namespace.ConfigError;
  const BusStorageError = modules.get(new URL("bus/command-draft.ts", core).href).namespace
    .BusStorageError;
  Lease = modules.get(new URL("ant/execution-lease.ts", core).href).namespace.ExecutionLease;
  const managerDeps = {
    bus,
    registry,
    modelClient: { readProjectDocConfig: async () => projectConfig },
    limits: { maxTurns: 30, maxToolRounds: 10, trailAmount: 1, idleTimeoutS: 600 },
    hooks: {
      entriesFor: () => [],
      matching: () => [],
      snapshot: () => ({ diagnostics: [] }),
      emit: async (event, data) => {
        assert.equal(data.cwd, workspaceRoot);
        state.hookEvents.push(event);
      },
    },
    compactionAudit: { count: () => 7 },
    onFatal: (error) => state.fatal.push(error),
    onTaskCancel: (id, reason) => {
      assert.ok(state.tasks.has(id));
      state.events.push({ op: "task-cancel", reason });
    },
  };
  const makeManager = () => new managerModule.namespace.SessionManager(managerDeps);
  const manager = makeManager();
  const session = await manager.start(workspaceRoot);
  sessionId = session.id;
  rawPath = path.join(dir, sessionId + ".jsonl");
  metadataDir = path.join(writesDir, sessionId);
  state.allowed.add(rawPath);
  const entry = manager.get(sessionId);
  assert.equal(entry.session, session);
  assert.equal(entry.scout.id, "owned-worker");
  assert.equal(entry.historyWriter.sessionId, sessionId);
  return {
    manager,
    makeManager,
    workAlias,
    otherWorkspace,
    modules,
    module,
    link,
    replacements,
    context,
    memoryFS,
    outside,
    timer,
    untimer,
    entry,
    session,
    bus,
    registry,
    Lease,
    BusStorageError,
    state,
    ConfigError,
    put,
    fault,
    envelope: h.envelope,
    envelopesOf: h.envelopesOf,
    load: () => h.loadModelHistory(dir, sessionId),
    send: (text) => manager.send(sessionId, text),
    raw: () => history.bytes(),
    rows: () => history.bytes().toString("utf8").split("\n").filter(Boolean).map(JSON.parse),
    intents: () =>
      [...state.files]
        .filter(([name]) => name.endsWith(".json"))
        .map(([name, cell]) => ({ name, value: JSON.parse(cell.bytes.toString("utf8")) })),
    renew() {
      const value = [...state.timers].find((item) => item.milliseconds === 30_000);
      assert.ok(value);
      value.callback();
    },
    async close() {
      // No product stop/append/recover/drain: release only owned memory FD/timer objects.
      state.faults = [];
      state.onAppend = undefined;
      for (const handle of [...state.handles]) await handle.close();
      state.timers.clear();
      state.readers.clear();
      assert.equal(state.runningWorkers, 0);
      assert.equal(state.handles.size, 0);
      assert.equal(state.timers.size, 0);
      assert.equal(state.outside, 0);
      assert.equal(state.danger, 0);
    },
  };
}

const rawAppends = (h) =>
  h.state.events.filter((e) => e.op === "append" && e.which === "raw").length;
const shown = (h) => Array.from(h.messages, (x) => x.text).join("\n");
const assistantText = (h) =>
  Array.from(h.messages)
    .filter((x) => x.kind === "assistant")
    .map((x) => x.text)
    .join("");
const images = () => [{ mime: "image/png", dataB64: "bWVtb3J5" }];

test("DDD19 S3b: actual API and Manager confirm active history and apply coldMode only on cold restore", async () => {
  const h = await backend();
  let connection, coldConnection, cold;
  try {
    h.state.plans.push(async (input) => {
      facts(h, input);
      return reply("Full warm answer");
    });
    await h.send("before-confirm");
    h.manager.setPermissionMode(h.session.id, "full");
    const original = {
      entry: h.entry,
      session: h.session,
      scout: h.entry.scout,
      history: h.session.history,
      retained: h.entry.retainedContext,
      usage: h.session.lastUsage,
    };
    connection = await rpc(h);
    assert.ok((await connection.call("mode/set", { mode: "plan" })).result);
    const active = await connection.call("session/resume", {
      sessionId: h.session.id,
      cwd: h.workAlias,
    });
    assert.equal(active.result.sessionId, h.session.id);
    assert.equal(h.manager.get(h.session.id), original.entry);
    assert.equal(h.entry.session, original.session);
    assert.equal(h.entry.scout, original.scout);
    assert.equal(h.session.history, original.history);
    assert.equal(h.entry.retainedContext, original.retained);
    assert.equal(h.session.lastUsage, original.usage);
    assert.equal(h.manager.getPermissionMode(h.session.id), "full");
    assert.equal(connection.modeChanges, 0);
    assert.equal(h.state.workerConstructs, 1);
    assert.equal(
      (await connection.call("session/attach", { sessionId: h.session.id })).result.mode,
      "full",
    );

    const storage = h.fault("raw", "append", { partial: 7 });
    h.state.plans.push(async (input) => {
      facts(h, input);
      return reply("Already obtained second answer");
    });
    const failed = await outcome(h.send("pending-confirm"));
    assert.equal(failed.ok, false);
    assert.ok(contains(failed.error, storage));
    const pending = h.entry.pendingHistory,
      cursor = h.entry.persistedMessages;
    assert.ok(pending);
    const bytes = Buffer.from(h.raw()),
      before = rawAppends(h);
    const wrong = await connection.call("session/resume", {
      sessionId: h.session.id,
      cwd: h.otherWorkspace,
    });
    assert.ok(wrong.error);
    assert.equal(rawAppends(h), before);
    assert.equal(h.entry.pendingHistory, pending);
    assert.equal(h.entry.persistedMessages, cursor);
    assert.deepEqual(h.raw(), bytes);
    const confirmed = await connection.call("session/resume", {
      sessionId: h.session.id,
      cwd: h.workAlias,
    });
    assert.equal(confirmed.result.sessionId, h.session.id);
    assert.equal(h.entry.pendingHistory, undefined);
    assert.equal(h.entry.persistedMessages, pending.end);
    assert.equal(h.rows().filter((x) => x.content === "Obtained pending-confirm").length, 1);
    const saved = h.rows();
    const identities = saved
      .filter((x) => x.role === "user" || x.role === "assistant")
      .map((x) => [x.recordId, x.ts]);
    assert.equal(identities.length, 4);
    assert.ok(identities.every(([id, ts]) => typeof id === "string" && Number.isInteger(ts)));
    connection.close();
    connection = undefined;
    h.manager.stop();
    cold = h.makeManager();
    coldConnection = await rpc(h, cold);
    assert.ok((await coldConnection.call("mode/set", { mode: "auto" })).result);
    const restored = await coldConnection.call("session/resume", {
      sessionId: h.session.id,
      cwd: workspaceRoot,
    });
    assert.equal(restored.result.sessionId, h.session.id);
    assert.equal(cold.getPermissionMode(h.session.id), "auto");
    assert.equal(coldConnection.modeChanges, 0);
    assert.equal(h.state.workerConstructs, 2);
    const restoredHistory = cold.get(h.session.id).session.history;
    assert.deepEqual(plain(restoredHistory), plain(h.session.history));
    assert.deepEqual(
      Array.from(h.envelopesOf(restoredHistory), (item) => [item.id, item.createdAt]),
      identities,
    );
    assert.deepEqual(h.rows(), saved);
    assert.deepEqual(
      h
        .rows()
        .filter((x) => x.role === "user" || x.role === "assistant")
        .map((x) => [x.recordId, x.ts]),
      identities,
    );
    assert.equal(h.state.workerRuns, 2);
    assert.equal(h.state.submits, 2);
  } finally {
    connection?.close();
    coldConnection?.close();
    await h.close();
  }
  for (const laterMode of ["auto", "plan"]) {
    const h = await backend();
    const gate = deferred();
    let connection, confirmation, exiting;
    try {
      h.manager.setPermissionMode(h.session.id, "full");
      const original = { entry: h.entry, session: h.session, scout: h.entry.scout };
      connection = await rpc(h);
      const prepared = await connection.call("mode/set", { mode: "plan" });
      assert.equal(prepared.result.ok, true);
      assert.equal(prepared.result.mode, "plan");
      h.state.workspaceGate = gate;
      const calls = h.state.workspaceCalls.length;
      confirmation = connection.call("session/resume", {
        sessionId: h.session.id,
        cwd: h.workAlias,
      });
      await until(() => h.state.workspaceCalls.slice(calls).some((x) => x.op === "stat"));
      const later = await connection.call("mode/set", { mode: laterMode });
      assert.equal(later.result.ok, true);
      assert.equal(later.result.mode, laterMode);
      gate.resolve();
      const active = await confirmation;
      h.state.workspaceGate = undefined;
      assert.equal(active.result.sessionId, h.session.id);
      assert.equal(h.manager.get(h.session.id), original.entry);
      assert.equal(h.entry.session, original.session);
      assert.equal(h.entry.scout, original.scout);
      assert.equal(h.manager.getPermissionMode(h.session.id), "full");
      assert.equal(connection.modeChanges, 0);
      assert.equal(h.state.workerConstructs, 1);
      assert.equal(h.state.workerRuns, 0);
      assert.equal(h.state.submits, 0);
      exiting = outcome(h.manager.exit(h.session.id));
      assert.equal((await exiting).ok, true);
      assert.equal(h.manager.get(h.session.id), undefined);
      const started = await connection.call("session/start", { cwd: workspaceRoot });
      assert.notEqual(started.result.sessionId, h.session.id);
      assert.equal(h.manager.getPermissionMode(started.result.sessionId), laterMode);
      assert.equal(connection.modeChanges, 1);
      assert.equal(h.state.workerConstructs, 2);
      assert.equal(h.state.workerRuns, 0);
      assert.equal(h.state.submits, 0);
    } finally {
      gate.resolve();
      if (confirmation) await confirmation;
      if (exiting) await exiting;
      connection?.close();
      await h.close();
    }
  }
});

test("DDD19 S3b: actual Manager FIFO, stop fences and mechanically extracted reader/context consumers preserve ownership", async () => {
  for (const interrupt of ["exit", "stop"]) {
    const h = await backend();
    let connection, confirmation, exit;
    const gate = deferred();
    try {
      h.session.history.push(
        h.envelope({ role: "user", content: "Old unconfirmed fact" }, "user").message,
      );
      connection = await rpc(h);
      h.state.workspaceGate = gate;
      const calls = h.state.workspaceCalls.length;
      confirmation = connection.call("session/resume", {
        sessionId: h.session.id,
        cwd: workspaceRoot,
      });
      await until(() => h.state.workspaceCalls.slice(calls).some((x) => x.op === "stat"));
      if (interrupt === "exit") {
        exit = outcome(h.manager.exit(h.session.id));
        const fenced = await connection.call("session/resume", {
          sessionId: h.session.id,
          cwd: workspaceRoot,
        });
        assert.ok(fenced.error);
      } else h.manager.stop();
      gate.resolve();
      const result = await confirmation;
      assert.equal(h.state.workerRuns, 0);
      assert.equal(h.state.submits, 0);
      if (exit) {
        assert.equal(result.result.sessionId, h.session.id);
        assert.equal((await exit).ok, true);
        assert.equal(h.rows().filter((x) => x.content === "Old unconfirmed fact").length, 1);
      } else {
        assert.ok(result.error);
        assert.equal(rawAppends(h), 0);
      }
    } finally {
      gate.resolve();
      if (confirmation) await confirmation;
      if (exit) await exit;
      connection?.close();
      await h.close();
    }
  }
  const h = await backend();
  try {
    h.session.history.push(h.envelope({ role: "user", content: "Pure context" }, "user").message);
    const context = h.manager.contextBreakdown(h.session.id);
    assert.equal(context.compactCount, 7);
    assert.equal(context.source, "estimate");
    assert.ok(context.historyTokens > 0);
    const reader = await h.manager.openHistory(h.session.id, "sessions");
    assert.equal((await h.manager.readHistory(reader, 0)).done, true);
    const failure = new Error("Owned reader close failure");
    h.state.readerFailure = failure;
    assert.equal((await outcome(h.manager.closeHistory(reader))).error, failure);
    assert.equal(h.state.readers.has(reader), true);
    await h.manager.drain();
    assert.equal(h.state.readers.has(reader), false);
    assert.equal(h.manager.contextBreakdown(h.session.id), undefined);
    await h.manager.closeHistory(reader);
  } finally {
    await h.close();
  }
});

test("DDD19 S3b: completed answers retain full text and done tools while empty and existing queues hold text/images once", async () => {
  for (const queued of [false, true]) {
    const h = await clientHarness();
    try {
      let accepted = 0;
      const gate = h.pendingSend(),
        sending = h.submit("attempted", undefined, () => accepted++);
      h.event("turn/started");
      h.event("tool/started", { tool: "data_only" });
      h.event("tool/completed", { tool: "data_only", preview: "Obtained data", isError: false });
      h.event("model/completed", { usage: { inputTokens: 12, outputTokens: 8 } });
      const text = "Completed answer preserved in full " + "A".repeat(240);
      h.event("turn/completed", { reply: text });
      if (queued) await h.submit("queued-before-rejection", images(), () => accepted++);
      gate.reject(new h.TuiRpcError(-32022, "Precise history settlement cause"));
      await sending;
      await h.settle();
      assert.equal(assistantText(h), text);
      const tool = Array.from(h.messages).find((x) => x.kind === "tool");
      assert.equal(tool.toolState, "done");
      assert.ok(shown(h).includes("Precise history settlement cause"));
      assert.ok(shown(h).includes("-32022"));
      assert.match(shown(h), /未确认/);
      assert.ok(!h.delivered.some((x) => x.kind === "turn-failed"));
      await h.submit("queued-after-rejection", images(), () => accepted++);
      await h.settle();
      assert.equal(h.ports.sends.length, 1);
      assert.equal(accepted, queued ? 3 : 2);
      h.emit("sessionState", { sessionId: "s3b-session", status: "idle", mode: "full" });
      await h.settle();
      assert.equal(h.ports.sends.length, 1);
      assert.match(shown(h), /保留/);
      assert.match(shown(h), /\/resume/);
    } finally {
      await h.close();
    }
  }
  const h = await clientHarness();
  try {
    const gate = h.pendingSend(),
      sending = h.submit("attempted-without-terminal");
    gate.reject(new h.TuiRpcError(-32022, "No terminal was received before the RPC rejection"));
    await sending;
    await h.settle();
    assert.match(shown(h), /未确认/);
    assert.ok(!h.delivered.some((x) => ["turn-completed", "turn-failed"].includes(x.kind)));
    await h.submit("unattempted-after-no-terminal", images());
    assert.equal(h.ports.sends.length, 1);
  } finally {
    await h.close();
  }
});

test("DDD19 S3b: ordinary failed/interrupted reasons deduplicate exact API errors and preserve genuinely new reasons", async () => {
  const backendState = await backend();
  let connection;
  let wrapped;
  try {
    connection = await rpc(backendState);
    backendState.state.plans.push(async (input) => {
      facts(backendState, input);
      throw new Error("Ordinary model failure");
    });
    wrapped = (
      await connection.call("session/send", {
        sessionId: backendState.session.id,
        text: "ordinary",
      })
    ).error;
    assert.equal(wrapped.code, -32603);
    assert.equal(wrapped.message, "Internal error: Ordinary model failure");
  } finally {
    connection?.close();
    await backendState.close();
  }
  for (const [type, raw, code, same] of [
    ["turn/failed", "Ordinary model failure", -32020, true],
    ["turn/failed", wrapped.message, wrapped.code, true],
    ["turn/interrupted", wrapped.message, wrapped.code, true],
    ["turn/failed", wrapped.message, -32022, false],
    ["turn/interrupted", "Internal error: Different finalization reason", -32603, false],
  ]) {
    const h = await clientHarness();
    try {
      const gate = h.pendingSend(),
        sending = h.submit("attempted");
      h.event("model/text-delta", { delta: "Partial answer retained" });
      h.event(type, { error: "Ordinary model failure" });
      gate.reject(new h.TuiRpcError(code, raw));
      await sending;
      await h.settle();
      assert.equal(assistantText(h), "Partial answer retained");
      assert.equal(
        h.delivered.filter(
          (x) => x.kind === (type === "turn/failed" ? "turn-failed" : "turn-interrupted"),
        ).length,
        1,
      );
      assert.equal(
        h.delivered.filter((x) => x.kind === "system" && x.text.includes("未确认")).length,
        same ? 0 : 1,
      );
      if (!same) {
        await h.submit("held follow-up");
        assert.equal(h.ports.sends.length, 1);
        assert.ok(shown(h).includes(raw));
      }
    } finally {
      await h.close();
    }
  }
});

test("DDD19 S3b: owner holds survive disconnect, idle and late replies; explicit resume/state confirmation releases only unattempted FIFO", async () => {
  const h = await clientHarness("full");
  try {
    for (let n = 0; n < 12; n++)
      h.addUser("Earlier full conversation " + n + " " + "Z".repeat(210));
    let accepted = 0;
    const gate = h.pendingSend(),
      sending = h.submit("already-attempted", undefined, () => accepted++);
    h.event("model/completed", { usage: { inputTokens: 12, outputTokens: 8 } });
    h.event("turn/completed", { reply: "Authoritative full answer" });
    gate.reject(new h.TuiRpcError(-32022, "History remains unconfirmed"));
    await sending;
    await h.settle();
    await h.submit("first-unattempted", images(), () => accepted++);
    await h.submit("second-unattempted", undefined, () => accepted++);
    const beforeMessages = plain(h.messages),
      beforeUsage = plain(h.state.usageTotals);
    h.client.ready = false;
    h.emit("stateChange", "reconnecting");
    h.client.ready = true;
    h.emit("reconnected", { previousInstanceId: "old-daemon", instanceId: "new-daemon" });
    await h.settle();
    assert.equal(h.ports.sends.length, 1);
    h.ports.resumePlans.push(() =>
      Promise.reject(new h.TuiRpcError(-32022, "Explicit confirmation failed")),
    );
    assert.equal(await h.resume(), false);
    assert.equal(h.ports.resumes.at(-1), "s3b-session");
    assert.equal(h.ports.sends.length, 1);
    h.ports.attachPlans.push(() => Promise.reject(new Error("Live state unavailable")));
    assert.equal(await h.resume(), false);
    await h.submit("third-unattempted", images(), () => accepted++);
    assert.equal(h.ports.sends.length, 1);
    h.ports.resumePlans.push(() =>
      Promise.resolve({ sessionId: "wrong-returned-id", restored: 0, preview: [] }),
    );
    assert.equal(await h.resume(), false);
    assert.equal(h.state.sessionId, "s3b-session");
    assert.equal(h.ports.sends.length, 1);
    h.ports.modes.set("s3b-session", "confirm");
    for (let n = 0; n < 3; n++)
      h.ports.sendPlans.push(() => Promise.resolve({ reply: "FIFO reply " + n }));
    h.ports.attachPlans.push(() =>
      Promise.resolve({ sessionId: "s3b-session", status: "busy", mode: "confirm" }),
    );
    assert.equal(await h.resume(), true);
    await h.settle();
    assert.equal(h.state.busy, true);
    assert.equal(h.ports.sends.length, 1);
    h.emit("sessionState", { sessionId: "s3b-session", status: "idle", mode: "confirm" });
    await h.settle();
    assert.deepEqual(
      h.ports.sends.map((x) => x.text),
      ["already-attempted", "first-unattempted", "second-unattempted", "third-unattempted"],
    );
    assert.deepEqual(h.ports.sends[1].images, images());
    assert.deepEqual(h.ports.sends[3].images, images());
    assert.equal(accepted, 4);
    assert.equal(h.state.permissionMode, "confirm");
    assert.deepEqual(plain(h.state.usageTotals), beforeUsage);
    for (const message of beforeMessages)
      assert.ok(plain(h.messages).some((x) => x.id === message.id && x.text === message.text));
    assert.ok(
      !h.delivered.some((x) => x.kind === "session-restored" || x.kind === "session-cleared"),
    );
  } finally {
    await h.close();
  }
  const active = await clientHarness("full");
  try {
    const gate = active.pendingSend(),
      sending = active.submit("active attempted");
    active.event("turn/completed", { reply: "Same active answer" });
    gate.reject(new active.TuiRpcError(-32022, "Active settlement"));
    await sending;
    active.ports.modes.set("s3b-session", "full");
    assert.equal(await active.resume(), true);
    assert.equal(active.state.permissionMode, "full");
    assert.equal(assistantText(active), "Same active answer");
    assert.equal(active.ports.sends.length, 1);
  } finally {
    await active.close();
  }
  const other = await clientHarness();
  try {
    const gate = other.pendingSend(),
      sending = other.submit("old attempted");
    other.client.ready = false;
    other.emit("stateChange", "reconnecting");
    other.client.ready = true;
    await other.newSession();
    const newBusy = other.state.busy,
      newMessages = plain(other.messages);
    gate.reject(new other.TuiRpcError(-32022, "Late old-owner reason"));
    await sending;
    await other.settle();
    assert.equal(other.state.sessionId, "new-owner");
    assert.equal(other.state.busy, newBusy);
    assert.deepEqual(plain(other.messages), newMessages);
    assert.equal(other.ports.sends.length, 1);
    const late = other.ownGate();
    other.ports.resumePlans.push(() => late.promise);
    const resuming = other.resume("s3b-session");
    other.client.ready = false;
    other.emit("stateChange", "reconnecting");
    late.resolve({ sessionId: "s3b-session", restored: 1, preview: [] });
    assert.equal(await resuming, false);
    assert.equal(other.ports.sends.length, 1);
  } finally {
    await other.close();
  }
  const latest = await clientHarness();
  try {
    assert.equal(await latest.resume(), true);
    assert.equal(latest.ports.resumes[0], undefined);
    assert.equal(latest.state.sessionId, latest.ports.latest);
  } finally {
    await latest.close();
  }
});

const withoutAnsi = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => withoutAnsi(text).replace(/\s+/gu, "");
test("DDD19 S3b: actual CLI projection renders full wide/narrow settlement feedback and ordinary failure Ink frames", async () => {
  const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
  const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
  const cli = json(new URL("packages/cli/package.json", root).href);
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
  ]) {
    assert.equal(cli.dependencies[name], version);
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  }
  const report = json(runtime + "acquisition-report.json");
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((pkg) => pkg.integrity === pkg.computedIntegrity));
  const packageRoots = report.packages.map((pkg) => runtime + "node_modules/" + pkg.name + "/");
  const inRuntime = (url) => packageRoots.some((prefix) => url.startsWith(prefix));
  const yoga = runtime + "node_modules/yoga-layout/";
  assert.equal(json(yoga + "package.json").version, "3.2.1");
  const yogaSource = readFileSync(new URL(yoga + "dist/binaries/yoga-wasm-base64-esm.js"), "utf8");
  assert.equal(
    hash(yogaSource),
    "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c",
  );
  const yogaUri = /\bH="(data:application\/octet-stream;base64,[A-Za-z0-9+/=]+)"/.exec(
    yogaSource,
  )?.[1];
  assert.ok(yogaUri);
  const yogaBytes = Buffer.from(yogaUri.slice(37), "base64");
  assert.equal(yogaBytes.length, 71736);
  assert.equal(hash(yogaBytes), "7ba9c9483c8c38a468e9aef4a95ed72fad8a43594be8e5123eb3bdb6479edf5b");
  const audit = { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 };
  const deny = (kind) => {
    audit[kind]++;
    throw new Error("Outside S3b Ink fixture: " + kind);
  };
  const key = Symbol.for("codant.ddd19.session-settlement");
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, key);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldEnv = new Map(
    ["DEV", "NODE_ENV", "NO_COLOR", "FORCE_COLOR"].map((name) => [name, process.env[name]]),
  );
  const bridge = 'const f=globalThis[Symbol.for("codant.ddd19.session-settlement")];';
  const virtual = new Map([
    [
      "codant:s3b-fs",
      bridge +
        "export function existsSync(){return f.deny('fs');}export function readFileSync(){return f.deny('fs');}export function readFile(){return f.deny('fs');}export function writeFile(){return f.deny('fs');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    ["codant:s3b-tty", "export function isatty(){return false;}export default {isatty};"],
    ["codant:s3b-terminal", bridge + "export default function(){return f.deny('terminal');}"],
  ]);
  const externals = new Map([
    ["react", runtime + "node_modules/react/index.js"],
    ["react/jsx-runtime", runtime + "node_modules/react/jsx-runtime.js"],
    ["ink", runtime + "node_modules/ink/build/index.js"],
    ["string-width", runtime + "node_modules/string-width/index.js"],
  ]);
  const pureBuiltins = new Set([
    "process",
    "os",
    "assert",
    "events",
    "module",
    "util",
    "path",
    "buffer",
    "stream",
  ]);

  const wasmOperations = [],
    frames = [],
    owned = [];
  let hook,
    bodyFailure,
    wasmFetches = 0;
  const cleanupFailures = [];
  try {
    const held = await clientHarness();
    owned.push(held);
    held.addUser("Keep the completed answer");
    const gate = held.pendingSend(),
      sending = held.submit("attempted");
    held.event("model/text-delta", {
      delta: "Complete answer remains visible: alpha beta gamma delta.",
    });
    held.event("turn/completed", {
      reply: "Complete answer remains visible: alpha beta gamma delta.",
    });
    const reason =
      "Storage exact failure: original accepted history remains unconfirmed; verify this session before continuing. 真实原因完整保留。";
    gate.reject(new held.TuiRpcError(-32022, reason));
    await sending;
    await held.settle();
    await held.submit("held text");
    await held.submit("held image", images());
    const failed = await clientHarness();
    owned.push(failed);
    failed.addUser("Ordinary failure");
    const failureGate = failed.pendingSend(),
      failureSending = failed.submit("attempted");
    failed.event("model/text-delta", { delta: "Partial answer remains visible." });
    failed.event("turn/failed", { error: "Ordinary exact cause" });
    failureGate.reject(new failed.TuiRpcError(-32020, "Ordinary exact cause"));
    await failureSending;
    await failed.settle();
    Object.assign(process.env, {
      DEV: "false",
      NODE_ENV: "production",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    });
    Object.defineProperty(globalThis, key, { configurable: true, value: { deny } });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: (url, options) => {
        if (
          url !== yogaUri ||
          options === null ||
          typeof options !== "object" ||
          Reflect.ownKeys(options).length !== 1 ||
          options.credentials !== "same-origin" ||
          wasmFetches !== 0
        )
          return deny("network");
        wasmFetches++;
        const track = (operation) => {
          wasmOperations.push(operation);
          operation.catch(() => {});
          return operation;
        };
        return track(
          Promise.resolve({
            ok: true,
            arrayBuffer: () => track(Promise.resolve(Uint8Array.from(yogaBytes).buffer)),
          }),
        );
      },
    });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (inRuntime(context.parentURL ?? "")) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:s3b-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:s3b-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:s3b-terminal", shortCircuit: true };
          if (pureBuiltins.has(builtin)) return nextResolve(specifier, context);
          if (
            specifier.startsWith("node:") ||
            [
              "net",
              "tls",
              "http",
              "https",
              "child_process",
              "koffi",
              "ws",
              "react-devtools-core",
            ].includes(builtin)
          )
            return deny("native");
          const resolved = nextResolve(specifier, context);
          if (!inRuntime(resolved.url)) return deny("imports");
          return resolved;
        }
        return deny("imports");
      },
      load(url, context, nextLoad) {
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (inRuntime(url) || url.startsWith("node:")) return nextLoad(url, context);
        return deny("imports");
      },
    });
    const React = await import("react"),
      jsx = await import("react/jsx-runtime"),
      Ink = await import("ink"),
      stringWidth = await import("string-width");
    assert.equal(typeof Ink.renderToString, "function");

    const context = createContext(
      {
        Date: FixtureDate,
        Buffer: Object.freeze({ byteLength: Buffer.byteLength }),
        process: new Proxy(
          {},
          {
            get(_target, name) {
              if (name !== "env") return deny("env");
              return new Proxy(
                {},
                {
                  get(_env, key) {
                    return key === "NO_COLOR" ? "1" : deny("env");
                  },
                },
              );
            },
          },
        ),
        fetch: () => deny("network"),
        setTimeout: () => deny("native"),
        setInterval: () => deny("native"),
      },
      { codeGeneration: { strings: false, wasm: false } },
    );
    const loader = sealed(
      context,
      new Map([
        ["react/jsx-runtime", jsx],
        ["ink", { Box: Ink.Box, Text: Ink.Text }],
        ["string-width", stringWidth],
      ]),
      () => deny("imports"),
    );
    const view = loader.module(new URL("view.tsx", tui).href),
      layout = loader.module(new URL("layout.ts", tui).href);
    for (const module of [view, layout]) {
      if (module.status === "unlinked") await module.link(loader.link);
      if (module.status === "linked") await module.evaluate();
    }
    for (const [columns, rows, rendered, name] of [
      [100, 48, held, "settlement-wide.txt"],
      [40, 64, held, "settlement-narrow.txt"],
      [100, 48, failed, "ordinary-failure.txt"],
    ]) {
      const computed = layout.namespace.computeLayout({ columns, rows, hasMessages: true });
      const screen = view.namespace.fitScreenModel({
        layout: computed,
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: "memory-only-s3b",
        version: "fixture",
        probe: { status: "ok" },
        daemon: rendered.state,
        approval: undefined,
        messages: rendered.messages,
        messageScroll: 0,
        draftLines: [{ text: "" }],
        cursorVisual: { row: 0, column: 0 },
        pasteMode: false,
        mentionPanel: undefined,
        helpOpen: false,
        helpScroll: 0,
        statusOpen: false,
        contextOpen: false,
        compactCount: undefined,
        contextData: undefined,
        memoryOpen: false,
        sessionsOpen: false,
        sessionList: [],
        sessionCursor: 0,
        swarm: undefined,
        exitConfirm: false,
        screenReader: false,
      });
      const frame = withoutAnsi(
        Ink.renderToString(
          React.createElement(view.namespace.TuiView, { model: screen, accent: undefined }),
          { columns },
        ),
      );
      const expected = screen.lines.map((line) => line.map((seg) => seg.text).join("")).join("\n");
      assert.equal(compact(frame), compact(expected));
      assert.ok(
        screen.transcript && screen.transcript.start === 0,
        "Complete source transcript must fit this bounded frame",
      );
      assert.ok(frame.split("\n").length <= rows);
      assert.ok(frame.split("\n").every((line) => stringWidth.default(line) <= columns));
      assert.ok(Buffer.byteLength(frame) <= 16 * 1024);
      if (rendered === held) {
        assert.ok(
          compact(frame).includes(
            compact("Complete answer remains visible: alpha beta gamma delta."),
          ),
        );
        assert.ok(compact(frame).includes(compact(reason)));
        assert.match(compact(frame), /未确认/);
        assert.match(compact(frame), /保留.*2/);
        assert.ok(compact(frame).includes("/resume"));
      } else {
        assert.ok(frame.includes("Partial answer remains visible."));
        assert.ok(frame.includes("Ordinary exact cause"));
        assert.ok(!frame.includes("请求收尾未确认"));
      }
      frames.push({ name, frame });
    }
    assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
  } catch (error) {
    bodyFailure = error;
  } finally {
    const attempt = (fn) => {
      try {
        fn();
      } catch (error) {
        cleanupFailures.push(error);
      }
    };
    const settled = await Promise.allSettled(wasmOperations);
    if (settled.some((x) => x.status !== "fulfilled"))
      cleanupFailures.push(new Error("Owned WASM settlement failed"));
    for (const h of owned) {
      try {
        await h.close();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    attempt(() => hook?.deregister());
    attempt(() => {
      if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    });
    attempt(() => {
      if (oldSymbol) Object.defineProperty(globalThis, key, oldSymbol);
      else Reflect.deleteProperty(globalThis, key);
    });
    for (const [name, value] of oldEnv)
      attempt(() => {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
  }
  if (bodyFailure || cleanupFailures.length)
    throw new AggregateError(
      [...(bodyFailure ? [bodyFailure] : []), ...cleanupFailures],
      "S3b render or owned resource settlement failed",
    );
  assert.equal(frames.length, 3);
  // Exactly these new fixed artifacts; never overwrite or clean up existing files.
  for (const item of frames) {
    assert.ok(
      ["settlement-wide.txt", "settlement-narrow.txt", "ordinary-failure.txt"].includes(item.name),
    );
    writeFileSync(new URL(item.name, fixture), item.frame, { encoding: "utf8", flag: "wx" });
  }
});
