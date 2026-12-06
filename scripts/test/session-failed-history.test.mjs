// DDD19 S3a NEW: author/root FULL same-SHA gates precede FIRST; never import an old test.
// Actual Manager/Supervisor/Operations/Lease/history/writer run on owned Map bytes.
// Worker, bus storage, registry, hooks, project-doc and timers are bounded memory replacements.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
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
const core = new URL("../../packages/core/src/", import.meta.url);
const productHashes = {
  "ant/history-manager": "94adfa0bfe42a68e7f557a9da4da3abd706decd8a29d9f4687533d765c124a86",
  "ant/session-history-persistence":
    "976737b2578637ca64a8fb90ec4192c69ab6e69da70dae623756228749a92f3d",
  "ant/session-history-writer": "266dafbc5a5382b3b0a7dd696e5a5892bf16cab1dc8b18a5db35419c19a0e389",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "81b014d0e178ec606d55caeb421402298f19e90491a7179b4b9406b6029f8f54",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "73a38f036f61ddc02e4fa7cb1a1413a475769428280e85e93ad664d63a616024",
  "ant/session-turn-supervisor": "9a1a7a9540c8610448c23e4b6d4e7bc0dc388ac6acd67573fc6c114418e41caa",
  "ant/session-operations": "a8fe353ad251a895d0e8cd47ddf8e6c04d7df7f8c2cc05071df0f3e341add03a",
  "ant/execution-lease": "5e96b641807ea2dcbcfdb79ec562a8c76a526fcbd607cc340c1a05cbe7933814",
  "ant/history-record": "b8ad1dcaf65aeb28ed09fef8a9a2230ce8bc080a3ece53b1004c140e2bc9e6e6",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "bus/command-draft": "c800bebbb1146ce4777163303c0577d67d29bc44960489ac2898aa89f6c39eca",
};
const code = new Map();
for (const [name, expected] of Object.entries(productHashes)) {
  const url = new URL(`${name}.ts`, core),
    raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, name);
  const compiled = ts.transpileModule(raw, {
    fileName: url.pathname,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal(
    compiled.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error).length ??
      0,
    0,
  );
  code.set(url.href, compiled.outputText);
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
const dir = path.resolve("/.codant-virtual-ddd19-failed-history");
const workspaceRoot = path.resolve("/.codant-virtual-ddd19-workspace");
const writesDir = path.join(dir, ".writes");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function closed() {
  let sessionId, rawPath, metadataDir, Lease;
  const state = {
    files: new Map(),
    directories: new Set([dir]),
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
    throw new Error("Outside DDD19 S3a owned memory fixture");
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const put = (name, bytes, extra = {}) => {
    if (name !== rawPath) {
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
    stat: outside,
    mkdir: async (name, options) => {
      if (![dir, writesDir, metadataDir].includes(name) || options?.recursive !== true)
        return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      if (![dir, writesDir, metadataDir].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if ([dir, writesDir, metadataDir].includes(name)) throw missing();
      if (!state.allowed.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    readdir: async (name) => {
      if (![writesDir, metadataDir].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      if (name === writesDir) return state.directories.has(metadataDir) ? [sessionId] : [];
      return [...state.files.keys()]
        .filter((name) => path.dirname(name) === metadataDir)
        .map((name) => path.basename(name));
    },
    open: async (name, flags, mode) => {
      if (!state.allowed.has(name)) return outside();
      assert.equal(mode, 0o600);
      assert.ok(flags === "r" || flags === "wx+" || flags === "ax+" || flags === existingAppend);
      const which = name === rawPath ? "raw" : name.endsWith(".done") ? "done" : "intent";
      state.events.push({ op: "open", name, which, flags });
      const opening = hit(which, "open");
      if (opening) throw opening.error; // No FD or owned cell is allocated on a failed open.
      let cell = state.files.get(name);
      if (flags === "wx+" || flags === "ax+") {
        assert.equal(flags === "ax+", name === rawPath);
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
            Buffer.isBuffer(buffer) &&
              Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 64 * 1024 &&
              Number.isSafeInteger(position) &&
              position >= 0,
          );
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          const count = Math.max(0, Math.min(length, cell.bytes.length - position));
          cell.bytes.copy(buffer, offset, position, position + count);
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
      assert.ok(state.now < 200);
      return state.now++;
    }
  }
  const timer = (callback, milliseconds) => {
    assert.ok(state.timers.size < 8 && [30_000, 60_000].includes(milliseconds));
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
      assert.match(input.acceptance, /保存会话历史/);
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
      assert.equal(++state.workerConstructs, 1);
      this.id = deps.id;
      this.readFileState = { clear: outside };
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
  class MemoryCompaction {
    clear() {
      state.events.push({ op: "compaction-clear" });
    }
    manageBeforeModelStep = outside;
    compact = outside;
    autoManageBeforeTurn = outside;
  }
  const projectConfig = Object.freeze({ rootMarkers: [], fallbackFilenames: [] });
  const context = createContext(
    {
      URL,
      TextDecoder,
      AbortController,
      AbortSignal,
      Date: MemoryDate,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.alloc(size);
        },
      }),
      process: new Proxy({}, { get: outside }),
      fetch: outside,
      setTimeout: outside,
      clearTimeout: outside,
      setInterval: timer,
      clearInterval: untimer,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    [
      "node:fs",
      { constants: Object.freeze({ O_RDWR: constants.O_RDWR, O_APPEND: constants.O_APPEND }) },
    ],
    ["node:fs/promises", memoryFS],
    ["node:path", { join: path.join, resolve: path.resolve, isAbsolute: path.isAbsolute }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(state.uuids < 64);
          const id = `00000000-0000-4000-8000-${(++state.uuids).toString(16).padStart(12, "0")}`;
          if (metadataDir !== undefined)
            for (const suffix of ["json", "done"])
              state.allowed.add(path.join(metadataDir, `${id}.${suffix}`));
          return id;
        },
      },
    ],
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
    [new URL("ant/model-view.ts", core).href, { readModelView: outside }],
    [new URL("ant/worker.ts", core).href, { WorkerAnt: MemoryWorker }],
    [new URL("ant/session-compaction.ts", core).href, { SessionCompaction: MemoryCompaction }],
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
    [new URL("ant/compact-session.ts", core).href, { summaryAsMessage: outside }],
    [new URL("hooks.ts", core).href, { hookEngine: outside }],
    [new URL("ant/image-session.ts", core).href, { persistImage: outside, persistedText: outside }],
    [
      new URL("ant/history-catalog.ts", core).href,
      {
        findSavedSessionFile: outside,
        latestSavedSessionFile: outside,
        readHistoryCatalog: outside,
      },
    ],
    [
      new URL("ant/session-history-reader.ts", core).href,
      {
        SessionHistoryReader: class {
          constructor() {
            outside();
          }
          static open = outside;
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
  const manager = new managerModule.namespace.SessionManager({
    bus,
    registry,
    modelClient: { readProjectDocConfig: async () => projectConfig },
    limits: { maxTurns: 30, maxToolRounds: 10, trailAmount: 1, idleTimeoutS: 600 },
    hooks: {
      emit: async (event, data) => {
        assert.equal(data.cwd, workspaceRoot);
        state.hookEvents.push(event);
      },
    },
    onFatal: (error) => state.fatal.push(error),
    onTaskCancel: (id, reason) => {
      assert.ok(state.tasks.has(id));
      state.events.push({ op: "task-cancel", reason });
    },
  });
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
    raw: () => state.files.get(rawPath)?.bytes,
    rows: () =>
      (state.files.get(rawPath)?.bytes.toString("utf8") ?? "")
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse),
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
      assert.equal(state.runningWorkers, 0);
      assert.equal(state.handles.size, 0);
      assert.equal(state.timers.size, 0);
      assert.equal(state.outside, 0);
      assert.equal(state.danger, 0);
    },
  };
}
async function using(operation) {
  const h = await closed();
  try {
    await operation(h);
  } finally {
    await h.close();
  }
}
const written = (h, which = "raw") =>
  h.state.events
    .filter((event) => event.op === "append" && event.which === which)
    .reduce((sum, event) => sum + event.count, 0);
const native = () => ({
  version: 1,
  wire: "anthropic-messages",
  source: {
    provider: "fixture",
    endpoint: "https://a.example/v1/messages",
    model: "fixture-model",
  },
  blocks: [
    {
      type: "server_tool_use",
      id: "search-real",
      name: "web_search",
      input: { query: "甲" },
      opaque: { encrypted: "kept", nullable: null },
    },
  ],
  replayable: false,
  stopReason: "pause_turn",
  tools: [{ type: "web_search_20250305", name: "web_search" }],
  usage: { inputTokens: 0, outputTokens: 8 },
});

const outcome = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
const leaves = (error) =>
  Array.isArray(error?.errors) ? Array.from(error.errors).flatMap(leaves) : [error];
const appends = (h) =>
  h.state.events.filter((event) => event.op === "append" && event.which === "raw").length;
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function until(predicate) {
  for (let index = 0; index < 1000; index++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned memory operation did not reach its bounded observation point");
}
function facts(h, input, rich = false) {
  const items = [h.envelope({ role: "user", content: input.text }, "user")];
  if (rich)
    items.unshift(
      h.envelope({ role: "system", content: "Internal retained context" }, "retained-injection"),
    );
  items.push(
    h.envelope(
      {
        role: "assistant",
        content: "Already obtained " + input.text,
        ...(rich
          ? {
              toolCalls: [{ callId: "client-real", name: "data_only", arguments: '{"n":1}' }],
              searchCalls: [
                {
                  callId: "search-real",
                  wire: "anthropic-messages",
                  status: "in_progress",
                  action: { type: "search", query: "甲" },
                  error: "搜索尚未完成或待执行",
                  encrypted: "kept",
                },
              ],
              nativeSearch: native(),
            }
          : {}),
      },
      "assistant",
    ),
  );
  if (rich)
    items.push(
      h.envelope(
        { role: "tool", toolCallId: "client-real", name: "data_only", content: "Obtained data" },
        "tool",
      ),
    );
  input.history.push(...items.map((item) => item.message));
  return items;
}
const reply = (text = "Memory reply") => ({
  reply: text,
  usage: { inputTokens: 12, outputTokens: 8, contextWindow: 128_000 },
  usageHistoryComplete: true,
});
function witness(h) {
  const original = h.entry.historyWriter.append.bind(h.entry.historyWriter),
    observed = { calls: 0, failures: [] };
  h.entry.historyWriter.append = async (payload) => {
    observed.calls++;
    try {
      return await original(payload); // Observe the real writer; never substitute its implementation.
    } catch (error) {
      observed.failures.push(error);
      throw error;
    }
  };
  return observed;
}
function confirmed(h, items) {
  const rows = h.rows(),
    context = rows.filter((row) => row.name === "codant_session_context"),
    records = rows.filter((row) => row.name !== "codant_session_context"),
    expected = items.filter((item) => item.message.role !== "system");
  assert.equal(context.length, 1);
  assert.equal(context[0].workspaceRoot, workspaceRoot);
  assert.equal(context[0].version, 1);
  assert.deepEqual(
    records.map((row) => row.recordId),
    expected.map((item) => item.id),
  );
  assert.deepEqual(
    records.map((row) => row.ts),
    expected.map((item) => item.createdAt),
  );
  assert.equal(new Set(records.map((row) => row.recordId)).size, expected.length);
  assert.equal(h.entry.persistedMessages, h.session.history.length);
  assert.equal(h.entry.persistedContext, true);
  assert.equal(h.entry.pendingHistory, undefined);
  assert.equal(h.state.handles.size, 0);
}

test("DDD19 S3a: physical Worker failure preserves actual encoded search and tool facts", async () =>
  using(async (h) => {
    const primary = new h.ConfigError("Actual memory Worker failed");
    let obtained;
    h.state.plans.push(async (input) => {
      obtained = facts(h, input, true);
      throw primary;
    });
    const result = await outcome(h.send("User with UTF8 🙂"));
    assert.equal(result.ok, false);
    assert.equal(result.error, primary);
    confirmed(h, obtained);
    const assistant = h.rows().find((row) => row.role === "assistant");
    assert.deepEqual(assistant.toolCalls, obtained[2].message.toolCalls);
    assert.deepEqual(assistant.searchCalls, obtained[2].message.searchCalls);
    assert.deepEqual(assistant.nativeSearch, obtained[2].message.nativeSearch);
    const loaded = await h.load();
    assert.equal(h.state.rawLoads, 1);
    const expected = obtained.filter((item) => item.message.role !== "system");
    assert.deepEqual(
      Array.from(loaded.items, (item) => item.id),
      expected.map((item) => item.id),
    );
    assert.deepEqual(
      Array.from(loaded.items, (item) => item.createdAt),
      expected.map((item) => item.createdAt),
    );
    assert.deepEqual(
      plain(loaded.items.map((item) => item.message)),
      plain(expected.map((item) => item.message)),
    );
    assert.equal(h.state.submits, 1);
    assert.equal(h.state.workerRuns, 1);
    assert.equal(h.state.completes, 0);
    assert.equal(h.state.failures, 1);
    assert.equal(h.manager.activeTurns, 0);
    assert.equal(h.manager.captureTask("owned-task-1"), undefined);
    assert.equal(h.entry.execution, undefined);
    assert.equal(h.state.timers.size, 1); // Idle owner only; real lease timer was cleared.
    const before = appends(h);
    h.manager.stop();
    await h.manager.drain();
    assert.equal(appends(h), before);
    assert.equal(h.state.timers.size, 0);
    assert.equal(h.state.registry.size, 0);
  }));

test("DDD19 S3a: interrupt and stop wait for physical settled facts before owned drain", async () => {
  for (const mode of ["interrupt", "stop"])
    await using(async (h) => {
      const gate = deferred();
      let obtained,
        physical,
        draining,
        drainResult,
        result,
        reason,
        before,
        ended = false,
        drained = false;
      h.state.plans.push(async (input) => {
        obtained = facts(h, input);
        await gate.promise;
        // The bounded Worker replacement carries the actual system-marker shape as data only.
        const tail = h.envelope(
          {
            role: "system",
            content:
              "[中断标记] 用户有意中断了上一轮。正在运行的工具可能部分执行了。（worker owned-worker 被中断）",
          },
          "system",
        );
        input.history.push(tail.message);
        obtained.push(tail);
        return reply();
      });
      const sending = outcome(h.send(mode));
      try {
        await until(() => h.state.workerRuns === 1);
        physical = h.manager.captureTask("owned-task-1");
        void physical.done.then(() => {
          ended = true;
        });
        if (mode === "interrupt") await h.manager.interrupt(h.session.id);
        else {
          h.manager.stop();
          draining = outcome(h.manager.drain());
          void draining.then(() => {
            drained = true;
          });
        }
        reason = h.state.inputs[0].signal.reason;
        await Promise.resolve();
        before = {
          bytes: written(h),
          pending: h.entry.pendingHistory,
          cursor: h.entry.persistedMessages,
          active: h.manager.activeTurns,
          ended,
          drained,
        };
      } finally {
        gate.resolve(); // Own Worker gate only: proactively settle and await the accepted physical turn.
        result = await sending;
        await physical?.done;
        if (draining) drainResult = await draining;
      }
      assert.equal(before.bytes, 0);
      assert.equal(before.pending, undefined);
      assert.equal(before.cursor, 0);
      assert.equal(before.active, 1);
      assert.equal(before.ended, false);
      assert.equal(before.drained, false);
      assert.equal(result.ok, false);
      assert.equal(result.error, reason);
      if (mode === "stop") assert.deepEqual(drainResult, { ok: true, value: undefined });
      confirmed(h, obtained);
      assert.equal(
        h.rows().some((row) => row.content?.includes("[中断标记]")),
        false,
      );
      assert.equal(h.entry.persistedMessages, 3); // Both obtained facts and skipped system marker.
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.workerRuns, 1);
      assert.equal(h.manager.captureTask("owned-task-1"), undefined);
      if (mode === "interrupt") {
        h.manager.stop();
        await h.manager.drain();
      }
      assert.equal(h.state.timers.size, 0);
      assert.equal(h.state.registry.size, 0);
    });
});

test("DDD19 S3a: real execution invalidation after reply still records facts and rejects", async () =>
  using(async (h) => {
    const revoked = new h.ConfigError("Owned execution became invalid after reply");
    let obtained;
    h.state.plans.push(async (input) => {
      obtained = facts(h, input);
      h.state.executionFailure = revoked;
      return reply("Obtained reply");
    });
    const result = await outcome(h.send("Execution revoked"));
    assert.equal(result.ok, false);
    assert.equal(result.error, revoked);
    confirmed(h, obtained);
    assert.equal(h.state.completes, 0);
    assert.equal(h.state.failures, 1);
    assert.equal(h.state.workerRuns, 1);
    assert.equal(h.entry.execution, undefined);
    assert.equal(h.entry.session.lastUsage, undefined);
    h.manager.stop();
    await h.manager.drain();
    assert.equal(h.state.timers.size, 0);
  }));

test("DDD19 S3a: exact primary and storage causes survive pending and later bus fatal", async () => {
  for (const terminalFatal of [false, true])
    await using(async (h) => {
      const primary = new h.ConfigError("Owned physical operation failure"),
        io = h.fault("raw", "append", { partial: 7 }),
        fatal = new h.BusStorageError(new h.ConfigError("Owned terminal installation failure")),
        observed = witness(h);
      let obtained;
      h.state.plans.push(async (input) => {
        obtained = facts(h, input);
        throw primary;
      });
      if (terminalFatal) h.state.terminalFailure = fatal;
      const result = await outcome(h.send("Storage unconfirmed"));
      assert.equal(result.ok, false);
      assert.equal(result.error.cause, primary);
      const storage = observed.failures[0];
      assert.ok(contains(storage, io));
      assert.deepEqual(
        leaves(result.error),
        terminalFatal ? [primary, storage, fatal] : [primary, storage],
      );
      assert.equal(observed.calls, 1);
      assert.equal(appends(h), 1);
      assert.equal(h.entry.persistedMessages, 0);
      assert.equal(h.entry.pendingHistory.end, obtained.length);
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.workerRuns, 1);
      assert.deepEqual(h.state.fatal, terminalFatal ? [fatal] : []);
      h.manager.stop();
      await h.manager.drain();
      confirmed(h, obtained);
      assert.equal(h.state.workerRuns, 1);
      assert.equal(h.state.timers.size, 0);
    });

  await using(async (h) => {
    const revoked = new h.ConfigError("Real lease changed during normal history append"),
      io = h.fault("raw", "append", { partial: 7 }),
      observed = witness(h);
    let obtained;
    h.state.plans.push(async (input) => {
      obtained = facts(h, input);
      return reply();
    });
    h.state.onAppend = (which) => {
      if (which !== "raw") return;
      h.state.onAppend = undefined;
      h.state.executionFailure = revoked;
      h.renew(); // Invoke the real owned lease callback, not a synthetic failure property.
    };
    const result = await outcome(h.send("Normal append with lost execution"));
    assert.equal(result.ok, false);
    assert.equal(result.error.cause, revoked);
    assert.ok(contains(observed.failures[0], io));
    assert.deepEqual(leaves(result.error), [revoked, observed.failures[0]]);
    assert.equal(observed.calls, 1); // Existing pending must not be retried by physical-settled catch.
    assert.equal(h.entry.pendingHistory.end, obtained.length);
    h.manager.stop();
    await h.manager.drain();
    confirmed(h, obtained);
    assert.equal(h.state.completes, 0);
    assert.equal(h.state.workerRuns, 1);
  });

  await using(async (h) => {
    const primary = new h.ConfigError("Physical failure before host await"),
      fatal = new h.BusStorageError(new h.ConfigError("Real renewal failed during host await"));
    let obtained;
    h.state.plans.push(async (input) => {
      obtained = facts(h, input);
      throw primary;
    });
    h.state.onAppend = (which) => {
      if (which !== "raw") return;
      h.state.onAppend = undefined;
      h.state.renewalFailure = fatal;
      h.renew();
    };
    const result = await outcome(h.send("Late renewal fatal"));
    assert.equal(result.ok, false);
    assert.equal(result.error.cause, primary);
    assert.deepEqual(leaves(result.error), [primary, fatal]);
    assert.deepEqual(h.state.fatal, [fatal]);
    assert.equal(h.state.renewals, 1);
    assert.equal(h.state.completes, 0);
    confirmed(h, obtained);
    await h.manager.drain();
    assert.equal(h.state.workerRuns, 1);
    assert.equal(h.state.timers.size, 0);
  });
});

test("DDD19 S3a: preflight blocks new dispatch until old facts confirm then retains FIFO", async () => {
  await using(async (h) => {
    const primary = new h.ConfigError("Old operation failed");
    h.fault("raw", "append", { partial: 9 });
    const obtained = [];
    h.state.plans.push(async (input) => {
      obtained.push(...facts(h, input));
      throw primary;
    });
    const first = await outcome(h.send("Old facts"));
    assert.equal(first.ok, false);
    const pending = h.entry.pendingHistory,
      before = { submits: h.state.submits, workerRuns: h.state.workerRuns, appends: appends(h) },
      io = h.fault("raw", "open");
    const blocked = await outcome(h.send("Must not dispatch"));
    assert.equal(blocked.ok, false);
    assert.ok(contains(blocked.error, io));
    assert.equal(h.entry.pendingHistory, pending);
    assert.equal(h.state.submits, before.submits);
    assert.equal(h.state.workerRuns, before.workerRuns);
    assert.equal(appends(h), before.appends);
    const order = [];
    for (const text of ["FIFO one", "FIFO two"])
      h.state.plans.push(async (input) => {
        assert.equal(h.entry.pendingHistory, undefined);
        assert.ok(h.entry.persistedMessages >= pending.end);
        assert.equal(input.text, text);
        order.push(input.text);
        obtained.push(...facts(h, input));
        return reply(input.text);
      });
    const one = outcome(h.send("FIFO one")),
      two = outcome(h.send("FIFO two"));
    assert.deepEqual(await one, { ok: true, value: "FIFO one" });
    assert.deepEqual(await two, { ok: true, value: "FIFO two" });
    assert.deepEqual(order, ["FIFO one", "FIFO two"]);
    confirmed(h, obtained);
    assert.equal(h.state.submits, before.submits + 2);
    assert.equal(h.state.workerRuns, before.workerRuns + 2);
    assert.equal(h.state.completes, 2);
    h.manager.stop();
    await h.manager.drain();
    assert.equal(h.state.timers.size, 0);
  });

  await using(async (h) => {
    const item = h.envelope({ role: "user", content: "Already obtained before preflight" }, "user");
    h.session.history.push(item.message);
    h.state.onAppend = (which) => {
      if (which !== "raw") return;
      h.state.onAppend = undefined;
      h.manager.stop();
    };
    const result = await outcome(h.send("Unaccepted next input"));
    assert.equal(result.ok, false);
    assert.ok(result.error instanceof h.ConfigError);
    assert.equal(result.error.message, "Session manager is stopped");
    confirmed(h, [item]);
    assert.equal(h.state.submits, 0);
    assert.equal(h.state.workerRuns, 0);
    await h.manager.drain();
    assert.equal(h.state.timers.size, 0);
  });
});
