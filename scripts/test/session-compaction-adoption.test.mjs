// DDD19 S4a NEW: author/root FULL same-SHA gates precede FIRST; never import an old test.
// Actual Manager/compaction/Supervisor/Lease/history/writer/view run on owned Map bytes.
// Worker, model replies, bus storage, registry, hooks, project-doc and timers are bounded replacements.
// Map sync is a controlled FileHandle contract, not native filesystem or power-loss validation.
// S4b attempt usage/post hooks, S4c client holding, and S6 general hooks remain separate work.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  "ant/history-manager": "f7d267f768bbc4b21aa281f5a93bb56e1a47f7ea63de460fb1aa3c5f889d08eb",
  "ant/session-history-persistence":
    "5ffa3d735a5906ce64e22d9255c888b08d3bb2a6604ff2a69f60536d375136ae",
  "ant/session-history-writer": "266dafbc5a5382b3b0a7dd696e5a5892bf16cab1dc8b18a5db35419c19a0e389",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "81b014d0e178ec606d55caeb421402298f19e90491a7179b4b9406b6029f8f54",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "ea6a6a9fd4fb2a81b69e55076b60513c98cd194dd5c43f4aa713e5e7d070f8c4",
  "ant/session-turn-supervisor": "9a1a7a9540c8610448c23e4b6d4e7bc0dc388ac6acd67573fc6c114418e41caa",
  "ant/session-operations": "a8fe353ad251a895d0e8cd47ddf8e6c04d7df7f8c2cc05071df0f3e341add03a",
  "ant/execution-lease": "5e96b641807ea2dcbcfdb79ec562a8c76a526fcbd607cc340c1a05cbe7933814",
  "ant/history-record": "b8ad1dcaf65aeb28ed09fef8a9a2230ce8bc080a3ece53b1004c140e2bc9e6e6",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "bus/command-draft": "c800bebbb1146ce4777163303c0577d67d29bc44960489ac2898aa89f6c39eca",
  "ant/session-history-access": "1208debb1a25348237e1fcad8bd6b50c49a5c9ff778c8b40e5570fc03315496e",
  "ant/session-compaction": "d2332d1bb2cf20506c3272b0fde588d82bab8806408e3f137bb383b0b6ba9387",
  "ant/compact-session": "c47a270ba99331e5a71d780b935dd7dce4d67d647c75d812c1d930e3a01e2195",
  "ant/compact-enhanced": "4972c2cd79247a02979b95fa42acd4f6f2f7b9a30f6c9e7e46df47937f7713c0",
  "ant/model-view": "0e5562baa6e8ce36371aec2a4628e8baa3a97bad292c5abc78383be9929c4884",
  "ant/microcompact": "7e036432c08d9968abe8f50cca5f80d84e69bdbeb6cf87efa4298c017a5332a4",
  "ant/events": "290f2422f507270028d1c69ab80e64b9731bba3a517210674d6cad63f9ccd371",
  "context/model-view-schema": "4132c706cdf4217156c4497b83411cce26ca1c920778242c948da9c899395b47",
  "context/compaction-adoption-schema":
    "25d46b03f779ccf9dec79eec2449f2a81a346e309416c824056f3bce485e6f3b",
  "context/compact-request": "842def5d885666db42fb21728458ca7b501d21bfb9f429c884cecc5ed9d4258a",
  "context/request-view": "8539bd3eff96d67edb12a7e39ccf355cb2057a4a912b7358256efdb42863d68f",
  "memory/compaction-trace": "d298ea8c9ca940196dc4194e47ea0893aea7d5eb3df5362337bcf871267bbfd0",
  "ant/session-compaction-persistence":
    "ed5159f7f6d44e325ade28fd3209e58d6a41cb212524860f55426c2ca5bacfe5",
  "memory/jobs": "22805fbada12f2ae8a1eaea36b29bd8275a35cd60910f25df33f3eb6c7a804c4",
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
const dir = path.resolve("/.codant-virtual-ddd19-compaction");
const workspaceRoot = path.resolve("/.codant-virtual-ddd19-workspace");
const writesDir = path.join(dir, ".writes");
const viewsDir = path.join(dir, "views");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function closed(options = {}) {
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
    modelPlans: [],
    modelRequests: [],
    modelCalls: 0,
    runningModels: 0,
    compactEvents: [],
    onIO: undefined,
    viewWrites: 0,
    checkpointCalls: [],
    traceCalls: [],
    adoptedCallbacks: 0,
    legacyCount: options.legacyCount ?? 0,
  };
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD19 S4 owned memory fixture");
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const put = (name, bytes, extra = {}) => {
    if (path.dirname(name) === viewsDir) {
      assert.match(path.basename(name), new RegExp(`^${sessionId}\\.[0-9a-f-]{36}\\.json$`));
      state.allowed.add(name);
      state.directories.add(viewsDir);
    } else if (path.dirname(name) === dir && name !== rawPath) {
      assert.match(path.basename(name), new RegExp(`^${sessionId}\\.arc-[1-9]\\d*\\.jsonl$`));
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
  const hit = (which, op, data) => {
    const rule = state.faults.find(
      (item) =>
        item.which === which && item.op === op && item.remaining && (!item.when || item.when(data)),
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
      if (name !== workspaceRoot) return outside();
      return info(undefined, false, true);
    },
    mkdir: async (name, options) => {
      if (![dir, writesDir, metadataDir, viewsDir].includes(name) || options?.recursive !== true)
        return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      if (name === workspaceRoot) return name;
      if (![dir, writesDir, metadataDir, viewsDir].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if ([dir, writesDir, metadataDir, viewsDir].includes(name)) throw missing();
      if (!state.allowed.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    readdir: async (name) => {
      if (![dir, writesDir, metadataDir].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      if (name === dir)
        return [...state.files.keys()]
          .filter((file) => path.dirname(file) === dir)
          .map((file) => path.basename(file));
      if (name === writesDir) return state.directories.has(metadataDir) ? [sessionId] : [];
      return [...state.files.keys()]
        .filter((name) => path.dirname(name) === metadataDir)
        .map((name) => path.basename(name));
    },
    open: async (name, flags, mode) => {
      if (!state.allowed.has(name)) return outside();
      assert.ok(mode === 0o600 || (flags === "r" && mode === undefined));
      assert.ok(["r", "wx", "wx+", "ax+", existingAppend].includes(flags));
      const which =
        path.dirname(name) === viewsDir
          ? "view"
          : name === rawPath
            ? "raw"
            : name.endsWith(".done")
              ? "done"
              : "intent";
      state.events.push({ op: "open", name, which, flags });
      await state.onIO?.({ op: "open", name, which, flags });
      const opening = hit(which, "open");
      if (opening) throw opening.error; // No FD or owned cell is allocated on a failed open.
      let cell = state.files.get(name);
      if (flags === "wx" || flags === "wx+" || flags === "ax+") {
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
              length <= 1024 * 1024 &&
              Number.isSafeInteger(position) &&
              position >= 0,
          );
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          await state.onIO?.({ op: "read", which, name, position, length });
          const count = Math.max(0, Math.min(length, cell.bytes.length - position));
          cell.bytes.copy(buffer, offset, position, position + count);
          state.events.push({ op: "read", which, position, length, count });
          return { bytesRead: count, buffer };
        },
        writeFile: async (text, encoding) => {
          live();
          assert.equal(which, "view");
          assert.equal(flags, "wx");
          assert.equal(encoding, "utf8");
          assert.equal(typeof text, "string");
          assert.ok(Buffer.byteLength(text) <= 512 * 1024);
          const rule = hit(which, "write"),
            count = rule ? (rule.partial ?? 0) : Buffer.byteLength(text);
          cell.bytes = Buffer.from(text).subarray(0, count);
          cell.mtimeNs = cell.ctimeNs = ++state.clock;
          state.viewWrites++;
          state.events.push({ op: "write", which, name, count });
          await state.onIO?.({ op: "write", which, name });
          if (rule) throw rule.error;
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          state.onAppend?.(which);
          const rule = hit(which, "append", bytes),
            count = rule ? (rule.partial ?? 0) : bytes.length;
          assert.ok(count >= 0 && count <= bytes.length && cell.bytes.length + count <= 512 * 1024);
          if (count) {
            cell.bytes = Buffer.concat([cell.bytes, bytes.subarray(0, count)]);
            cell.mtimeNs = cell.ctimeNs = ++state.clock;
          }
          state.events.push({ op: "append", which, count });
          await state.onIO?.({ op: "append", which, name, count });
          if (rule) throw rule.error;
        },
        sync: async () => {
          live();
          state.events.push({ op: "sync", which });
          await state.onIO?.({ op: "sync", which, name });
          const rule = hit(which, "sync");
          if (rule) throw rule.error;
        },
        close: async () => {
          if (ended) return;
          state.events.push({ op: "close", which });
          await state.onIO?.({ op: "close", which, name });
          const rule = hit(which, "close");
          if (rule) throw rule.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      state.handles.add(handle);
      return handle;
    },
    copyFile: async (source, target, flag) => {
      assert.equal(source, rawPath);
      assert.equal(flag, constants.COPYFILE_EXCL);
      assert.equal(path.dirname(target), dir);
      assert.match(path.basename(target), new RegExp(`^${sessionId}\\.arc-[1-9]\\d*\\.jsonl$`));
      if (state.files.has(target))
        throw Object.assign(new Error("Owned arc exists"), { code: "EEXIST" });
      const cell = state.files.get(rawPath);
      if (!cell) throw missing();
      put(target, cell.bytes);
      state.events.push({ op: "copy", source, target });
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
      assert.ok(++state.workerConstructs < 5);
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
  const projectConfig = Object.freeze({ rootMarkers: [], fallbackFilenames: [] });
  const bound = Object.freeze({
    alias: "fixture",
    provider: "memory-fixture",
    model: "actual-fixture-model",
    wire: "openai-responses",
    baseUrl: "https://memory.invalid/v1",
    apiKey: "never-emitted-fixture-secret",
    retry: { maxAttempts: 0 },
    contextWindow: options.window ?? 128_000,
    maxOutputTokens: 2048,
  });
  const modelClient = {
    readProjectDocConfig: async () => projectConfig,
    bind: async () => bound,
    adapterFor: (requested) => {
      assert.equal(requested, bound);
      return {
        complete: async (actualBound, request) => {
          assert.equal(actualBound, bound);
          assert.ok(state.modelCalls < 8);
          assert.deepEqual(plain(request.tools), []);
          state.modelCalls++;
          state.modelRequests.push(plain(request));
          const plan = state.modelPlans.shift();
          assert.equal(typeof plan, "function");
          state.runningModels++;
          try {
            return await plan(request);
          } finally {
            state.runningModels--;
          }
        },
        stream: outside,
      };
    },
  };
  const context = createContext(
    {
      URL,
      TextDecoder,
      AbortController,
      AbortSignal,
      structuredClone,
      Date: MemoryDate,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.alloc(size);
        },
        allocUnsafe: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.allocUnsafe(size);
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
      {
        constants: Object.freeze({
          O_RDWR: constants.O_RDWR,
          O_APPEND: constants.O_APPEND,
          COPYFILE_EXCL: constants.COPYFILE_EXCL,
        }),
        existsSync: outside,
        mkdirSync: outside,
      },
    ],
    ["node:fs/promises", memoryFS],
    [
      "node:path",
      {
        join: path.join,
        resolve: path.resolve,
        isAbsolute: path.isAbsolute,
        basename: path.basename,
      },
    ],
    ["node:os", { homedir: outside }],
    ["node:module", { createRequire: outside }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(state.uuids < 128);
          const id = `00000000-0000-4000-8000-${(++state.uuids).toString(16).padStart(12, "0")}`;
          if (metadataDir !== undefined)
            for (const suffix of ["json", "done"])
              state.allowed.add(path.join(metadataDir, `${id}.${suffix}`));
          if (sessionId !== undefined)
            state.allowed.add(path.join(viewsDir, `${sessionId}.${id}.json`));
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
    [new URL("ant/worker.ts", core).href, { WorkerAnt: MemoryWorker }],
    [
      new URL("ant/context.ts", core).href,
      {
        discoverProjectDoc: async (requested, config) => {
          assert.equal(requested, workspaceRoot);
          assert.equal(config, projectConfig);
          return { content: "", files: [], truncated: false };
        },
        estimateTokens: (text) => Math.ceil(text.length / 4),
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
    [new URL("hooks.ts", core).href, { hookEngine: outside }],
    [new URL("ant/image-session.ts", core).href, { persistImage: outside, persistedText: outside }],
    [
      new URL("ant/history-catalog.ts", core).href,
      {
        findSavedSessionFile: async (requested, id, signal) => {
          assert.equal(requested, dir);
          assert.equal(id, sessionId);
          signal.throwIfAborted();
          return state.files.has(rawPath)
            ? { id: sessionId, filename: path.basename(rawPath) }
            : undefined;
        },
        latestSavedSessionFile: async (requested, signal) => {
          assert.equal(requested, dir);
          signal.throwIfAborted();
          return state.files.has(rawPath) ? { id: sessionId } : undefined;
        },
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
  const jobsModule = module(new URL("memory/jobs.ts", core).href);
  await jobsModule.link(link);
  await jobsModule.evaluate();
  const h = modules.get(new URL("ant/history-manager.ts", core).href).namespace;
  const ConfigError = modules.get(new URL("model/types.ts", core).href).namespace.ConfigError;
  const BusStorageError = modules.get(new URL("bus/command-draft.ts", core).href).namespace
    .BusStorageError;
  Lease = modules.get(new URL("ant/execution-lease.ts", core).href).namespace.ExecutionLease;
  const views = modules.get(new URL("ant/model-view.ts", core).href).namespace;
  const db = new DatabaseSync(":memory:"); // The only native resource: an owned, fileless database.
  let audit;
  try {
    jobsModule.namespace.runMigrations(db);
    audit = new jobsModule.namespace.CompactionAudit(db);
  } catch (error) {
    db.close();
    throw error;
  }
  const managerDeps = {
    bus,
    registry,
    modelClient,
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
    createSink: () => ({
      emit(event) {
        assert.ok(state.compactEvents.length < 256);
        state.compactEvents.push(plain(event));
      },
    }),
    onCompacted: (summary, requestedRoot, source) => {
      assert.equal(requestedRoot, workspaceRoot);
      assert.equal(path.dirname(source), dir);
      state.adoptedCallbacks++;
      options.onCompacted?.(summary);
    },
    compactionAudit: audit,
    ...(options.compactionHooks !== undefined ? { compactionHooks: options.compactionHooks } : {}),
  };
  const createManager = () => new managerModule.namespace.SessionManager(managerDeps);
  const manager = createManager();
  let session;
  try {
    session = await manager.start(workspaceRoot);
  } catch (error) {
    state.faults = [];
    state.onIO = undefined;
    for (const handle of [...state.handles]) await handle.close();
    state.timers.clear();
    db.close();
    throw error;
  }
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
    bound,
    createManager,
    audit,
    db,
    put,
    seedRaw: (bytes) => put(rawPath, bytes),
    fault,
    envelope: h.envelope,
    envelopesOf: h.envelopesOf,
    append: (signal = new AbortController().signal) =>
      h.appendSessionHistory(dir, sessionId, entry, signal),
    load: () => h.loadModelHistory(dir, sessionId),
    saveView: (input, history, files) =>
      views.saveModelView(
        dir,
        sessionId,
        path.join(dir, `${sessionId}.arc-1.jsonl`),
        input,
        history,
        files,
      ),
    appendReference: (reference) =>
      h.appendModelViewReference(dir, sessionId, reference, entry.historyWriter),
    send: (text) => manager.send(sessionId, text),
    compact: () => manager.compact(sessionId, undefined, { manual: true }),
    views: () => [...state.files].filter(([name]) => path.dirname(name) === viewsDir),
    arcs: () =>
      [...state.files].filter(([name]) => path.dirname(name) === dir && name.includes(".arc-")),
    references: () =>
      (state.files.get(rawPath)?.bytes.toString("utf8") ?? "")
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse)
        .filter((row) => row.name === "codant_model_view"),
    modelResult: () =>
      state.modelPlans.push(async () => ({
        text: summaryText,
        finishReason: "stop",
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 8 },
      })),
    raw: () => state.files.get(rawPath)?.bytes,
    rows: () =>
      (state.files.get(rawPath)?.bytes.toString("utf8") ?? "")
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse),
    intents: () =>
      [...state.files]
        .filter(([name]) => path.dirname(name) === metadataDir && name.endsWith(".json"))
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
      state.onIO = undefined;
      for (const handle of [...state.handles]) await handle.close();
      state.timers.clear();
      audit.close();
      if (db.isOpen) db.close();
      assert.equal(state.runningWorkers, 0);
      assert.equal(state.runningModels, 0);
      assert.equal(state.handles.size, 0);
      assert.equal(state.timers.size, 0);
      assert.equal(state.outside, 0);
      assert.equal(state.danger, 0);
    },
  };
}
async function using(operation, options) {
  const h = await closed(options);
  try {
    await operation(h);
  } finally {
    await h.close();
  }
}

const summaryText = ["任务意图", "生效约束", "已完成", "未知与风险", "下一步计划"]
  .map((section) => `## ${section}\n有限内存事实。`)
  .join("\n");
const outcome = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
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
  assert.fail("Owned operation did not reach its bounded observation point");
}
function seed(h) {
  const items = [
    h.envelope({ role: "user", content: "保留原始输入甲" }, "user"),
    h.envelope(
      {
        role: "assistant",
        content: "已取得的正文",
        toolCalls: [{ callId: "client-data", name: "data_only", arguments: '{"n":1}' }],
        searchCalls: [
          {
            callId: "real-search",
            wire: "anthropic-messages",
            status: "in_progress",
            action: { type: "search", query: "甲" },
          },
        ],
        nativeSearch: {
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
              id: "real-search",
              name: "web_search",
              input: { query: "甲" },
              opaque: { nullable: null, encrypted: "raw-fact-retained" },
            },
          ],
          replayable: false,
          stopReason: "pause_turn",
          tools: [{ type: "web_search_20250305", name: "web_search" }],
          usage: { inputTokens: 0, outputTokens: 8 },
        },
      },
      "assistant",
    ),
    h.envelope(
      {
        role: "tool",
        toolCallId: "client-data",
        name: "data_only",
        content: "真实取得的数据；不执行工具",
      },
      "tool",
    ),
    h.envelope({ role: "user", content: "继续原任务乙" }, "user"),
    h.envelope({ role: "assistant", content: "已确认结论" }, "assistant"),
  ];
  h.session.history.push(...items.map((item) => item.message));
  h.session.lastUsage = { inputTokens: 24, outputTokens: 8, contextWindow: 128_000 };
  h.session.lastUsageMessageCount = h.session.history.length;
  return items;
}
function witness(h) {
  const original = h.entry.historyWriter.append.bind(h.entry.historyWriter),
    payloads = [];
  h.entry.historyWriter.append = async (payload) => {
    payloads.push(payload);
    return await original(payload);
  };
  return {
    payloads,
    refs: () => payloads.filter((payload) => payload.includes('"name":"codant_model_view"')),
  };
}
function adopted(h, count = 1) {
  assert.equal(h.entry.confirmedCompactCount, count);
  assert.equal(h.entry.persistedMessages, h.session.history.length);
  assert.equal(h.session.lastUsage, undefined);
  assert.equal(h.session.lastUsageMessageCount, 0);
  assert.equal(h.references().length, 1);
  assert.equal(h.references()[0].version, 2);
  assert.equal(h.references()[0].adoption.confirmedCount, count);
  assert.ok(h.session.history[0].content.startsWith("[上下文压缩]"));
}

test("DDD19 S4: stopped owners retain frozen adoption and drain waits for owned reads", async () => {
  await using(async (h) => {
    seed(h);
    await h.append();
    const before = Buffer.from(h.raw()),
      observed = witness(h);
    h.modelResult();
    const failure = h.fault("raw", "open", {
      remaining: 2,
      when: () => h.entry.pendingCompaction !== undefined,
    });
    const first = await outcome(h.compact());
    assert.equal(first.ok, false);
    assert.ok(contains(first.error, failure));
    const pending = h.entry.pendingCompaction,
      bytes = pending.payload;
    assert.equal(pending.applied, false);
    assert.equal(h.intents().length, 1); // Only the earlier history batch; the ref has no writer request yet.
    const tail = { role: "user", content: "未另行受理的后到输入" };
    h.session.history.push(tail);
    h.manager.stop();
    assert.equal(h.manager.get(h.session.id), undefined);
    const refused = await outcome(h.manager.drain());
    assert.equal(refused.ok, false);
    assert.ok(contains(refused.error, failure));
    assert.equal(pending.applied, false);
    assert.equal(h.entry.pendingCompaction, pending);
    assert.equal(h.state.modelCalls, 1);
    await h.manager.drain(); // Explicit retry of the same retained owner, in the test body.
    assert.equal(pending.applied, true);
    assert.equal(pending.payload, bytes);
    assert.equal(h.entry.confirmedCompactCount, 1);
    assert.equal(h.entry.persistedMessages, pending.messages.length);
    assert.equal(h.session.history.at(-1), tail);
    assert.equal(h.session.history.length, pending.messages.length + 1);
    assert.deepEqual(observed.refs(), [bytes, bytes, bytes]);
    assert.equal(h.references().length, 1);
    assert.equal(
      h.rows().some((row) => row.content === tail.content),
      false,
    );
    assert.ok(h.raw().subarray(0, before.length).equals(before));
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.adoptedCallbacks, 0);
    assert.equal(h.state.handles.size, 0);
    const next = h.createManager(),
      restored = await next.resume(h.session.id, workspaceRoot);
    assert.deepEqual(plain(restored.history), plain(pending.messages));
    assert.equal(next.contextBreakdown(h.session.id).compactCount, 1);
    assert.equal(h.state.adoptedCallbacks, 0);
  });
  await using(async (h) => {
    seed(h);
    await h.append();
    h.modelResult();
    await h.compact();
    await h.manager.exit(h.session.id);
    const next = h.createManager(),
      gate = deferred();
    let reading = false,
      drained = false;
    h.state.onIO = async (event) => {
      if (event.which === "view" && event.op === "read" && !reading) {
        reading = true;
        await gate.promise;
      }
    };
    const accepted = outcome(next.resume(h.session.id, workspaceRoot));
    let draining;
    try {
      await until(() => reading);
      assert.equal(h.state.handles.size, 1);
      next.stop();
      draining = outcome(next.drain()).then((value) => {
        drained = true;
        return value;
      });
      await Promise.resolve();
      assert.equal(drained, false);
      assert.equal(h.state.handles.size, 1); // Drain cannot close an in-flight read before its operation settles.
      gate.resolve();
      const result = await accepted;
      assert.equal(result.ok, false);
      assert.match(String(result.error), /stopped/);
      assert.equal((await draining).ok, true);
      assert.equal(h.state.handles.size, 0);
      assert.equal(h.state.modelCalls, 1);
    } finally {
      gate.resolve();
      await accepted;
      if (draining) await draining; // Wait only for work already accepted; never create cleanup business work.
    }
  });
});

test("DDD19 S4: actual adoption and late cancellation preserve warm and cold facts", async () => {
  await using(async (h) => {
    seed(h);
    await h.append();
    const rawBefore = Buffer.from(h.raw());
    h.modelResult();
    const result = await h.compact();
    assert.equal(result.compacted, true);
    adopted(h);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.adoptedCallbacks, 1);
    assert.ok(h.raw().subarray(0, rawBefore.length).equals(rawBefore));
    assert.equal(h.arcs().length, 1);
    assert.ok(h.arcs()[0][1].bytes.equals(rawBefore));
    const warm = plain(h.session.history);
    const loaded = await h.load();
    assert.deepEqual(plain(loaded.items.map((item) => item.message)), warm);
    assert.equal(loaded.confirmedCompactCount, 1);
    const inputNative = JSON.parse(
      rawBefore
        .toString("utf8")
        .split("\n")
        .find((line) => line.includes("raw-fact-retained")),
    ).nativeSearch;
    assert.equal(inputNative.blocks[0].opaque.encrypted, "raw-fact-retained");
    assert.ok(!h.raw().includes("never-emitted-fixture-secret"));
    await h.manager.exit(h.session.id);
    const cold = await h.manager.resume(h.session.id, workspaceRoot);
    assert.notEqual(cold, h.session);
    assert.deepEqual(plain(cold.history), warm);
    assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 1);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.adoptedCallbacks, 1);
  });
  await using(async (h) => {
    seed(h);
    await h.append();
    h.modelResult();
    const original = h.entry.historyWriter.append.bind(h.entry.historyWriter);
    let confirmed = false;
    h.entry.historyWriter.append = async (payload) => {
      await original(payload); // Actual sync and close confirmation precedes the injected stop.
      if (payload.includes('"name":"codant_model_view"')) {
        confirmed = true;
        h.manager.stop();
      }
    };
    const result = await h.compact();
    assert.equal(confirmed, true);
    assert.equal(result.compacted, true);
    assert.match(result.warning, /已采用/);
    adopted(h);
    assert.equal(h.manager.get(h.session.id), undefined);
    assert.equal(h.state.adoptedCallbacks, 0);
    await h.manager.drain();
    const coldManager = h.createManager();
    const cold = await coldManager.resume(h.session.id, workspaceRoot);
    assert.deepEqual(plain(cold.history), plain(h.session.history));
    assert.equal(coldManager.contextBreakdown(h.session.id).compactCount, 1);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.adoptedCallbacks, 0);
  });
});

test("DDD19 S4: view failures and unknown ref completion retain exact owned resources", async () => {
  for (const stage of ["write", "sync", "close"]) {
    await using(async (h) => {
      seed(h);
      await h.append();
      const old = h.session.history,
        rawBefore = Buffer.from(h.raw());
      h.modelResult();
      const failure = h.fault("view", stage, { remaining: stage === "close" ? 4 : 1 });
      const result = await outcome(h.compact());
      assert.equal(result.ok, false);
      assert.ok(contains(result.error, failure));
      assert.equal(h.session.history, old);
      assert.equal(h.entry.confirmedCompactCount, undefined);
      assert.equal(h.references().length, 0);
      assert.ok(h.raw().equals(rawBefore));
      assert.equal(h.state.modelCalls, 1);
      const viewEvents = h.state.events
        .filter((event) => event.which === "view")
        .map((event) => event.op);
      assert.equal(viewEvents.includes("sync"), stage !== "write");
      assert.equal(h.state.handles.size, stage === "close" ? 1 : 0);
      if (stage === "close") {
        for (const attempt of [
          () => h.send("关闭未确认时的新输入"),
          () => h.compact(),
          () => h.manager.resume(h.session.id, workspaceRoot),
        ]) {
          const blocked = await outcome(attempt());
          assert.equal(blocked.ok, false);
          assert.ok(contains(blocked.error, failure));
          assert.equal(h.state.modelCalls, 1);
          assert.equal(h.state.workerRuns, 0);
          assert.equal(h.state.submits, 0);
          assert.equal(h.session.history, old);
          assert.equal(h.references().length, 0);
        }
      }
      h.manager.stop();
      await h.manager.drain();
      assert.equal(h.state.handles.size, 0);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.references().length, 0);
    });
  }
  await using(async (h) => {
    seed(h);
    await h.append();
    const old = h.session.history,
      before = Buffer.from(h.raw());
    h.modelResult();
    const operation = h.fault("view", "sync"),
      close = h.fault("view", "close", { remaining: 2 });
    h.state.onIO = (event) => {
      if (event.which === "view" && event.op === "sync") h.manager.stop();
    };
    const failed = await outcome(h.compact());
    assert.equal(failed.ok, false);
    assert.ok(contains(failed.error, operation));
    assert.ok(contains(failed.error, close));
    assert.match(String(failed.error), /stopped/);
    assert.ok(failed.error.cause !== undefined);
    assert.match(String(failed.error.cause), /stopped/);
    assert.equal(h.session.history, old);
    assert.equal(h.entry.confirmedCompactCount, undefined);
    assert.equal(h.references().length, 0);
    assert.ok(h.raw().equals(before));
    assert.equal(h.state.handles.size, 1);
    assert.equal(h.state.modelCalls, 1);
    const drain = await outcome(h.manager.drain());
    assert.equal(drain.ok, false);
    assert.ok(contains(drain.error, close));
    await h.manager.drain();
    assert.equal(h.state.handles.size, 0);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.references().length, 0);
  });
  for (const stage of ["append", "close"]) {
    await using(async (h) => {
      seed(h);
      await h.append();
      const old = h.session.history,
        observed = witness(h);
      h.modelResult();
      const failure =
        stage === "append"
          ? h.fault("raw", "append", {
              partial: 41,
              when: (bytes) => bytes.toString("utf8").includes('"name":"codant_model_view"'),
            })
          : h.fault("done", "close", {
              when: () => h.raw().includes('"name":"codant_model_view"'),
            });
      const first = await outcome(h.compact());
      assert.equal(first.ok, false);
      assert.ok(contains(first.error, failure));
      const pending = h.entry.pendingCompaction;
      assert.ok(pending);
      assert.equal(pending.applied, false);
      assert.equal(pending.owner, h.entry);
      assert.equal(pending.writer, h.entry.historyWriter);
      assert.equal(pending.sourceHistory, old);
      assert.equal(h.session.history, old);
      const bytes = pending.payload,
        reference = plain(pending.reference);
      assert.equal(observed.refs().length, 1);
      assert.equal(observed.refs()[0], bytes);
      const second = await h.compact();
      assert.equal(second.compacted, true);
      assert.equal(pending.applied, true);
      assert.equal(h.entry.pendingCompaction, undefined);
      assert.deepEqual(plain(pending.reference), reference);
      assert.equal(pending.payload, bytes);
      assert.deepEqual(observed.refs(), [bytes, bytes]);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.views().length, 1);
      assert.equal(h.arcs().length, 1);
      adopted(h);
      const loaded = await h.load();
      assert.deepEqual(plain(loaded.items.map((item) => item.message)), plain(h.session.history));
    });
  }
});

test("DDD19 S4: send resume exit and automatic preparation confirm before new work", async () => {
  for (const action of ["send", "resume", "exit"]) {
    await using(async (h) => {
      seed(h);
      await h.append();
      h.manager.setPermissionMode(h.session.id, "full");
      const observed = witness(h),
        old = h.session.history;
      h.modelResult();
      const failure = h.fault("raw", "append", {
        remaining: 2,
        when: (bytes) => bytes.toString("utf8").includes('"name":"codant_model_view"'),
      });
      const first = await outcome(h.compact());
      assert.equal(first.ok, false);
      assert.ok(contains(first.error, failure));
      const pending = h.entry.pendingCompaction,
        bytes = pending.payload;
      const call = () =>
        action === "send"
          ? h.send("确认后的新输入")
          : action === "resume"
            ? h.manager.resume(h.session.id, workspaceRoot)
            : h.manager.exit(h.session.id);
      const denied = await outcome(call());
      assert.equal(denied.ok, false);
      assert.ok(contains(denied.error, failure));
      assert.equal(pending.applied, false);
      assert.equal(h.session.history, old);
      assert.equal(pending.payload, bytes);
      assert.equal(h.state.workerRuns, 0);
      assert.equal(h.state.submits, 0);
      assert.equal(h.state.modelCalls, 1);
      if (action === "send")
        h.state.plans.push(async (input) => {
          input.history.push(
            { role: "user", content: input.text },
            { role: "assistant", content: "新输入的真实受控回复" },
          );
          return { reply: "新输入的真实受控回复" };
        });
      const result = await call();
      assert.equal(pending.applied, true);
      assert.equal(pending.payload, bytes);
      assert.deepEqual(
        observed.refs(),
        action === "resume" ? [bytes, bytes] : [bytes, bytes, bytes],
      );
      assert.equal(h.references().length, 1);
      assert.equal(h.state.modelCalls, 1);
      if (action === "send") {
        assert.equal(result, "新输入的真实受控回复");
        assert.equal(h.state.workerRuns, 1);
        assert.equal(h.rows().filter((row) => row.content === "确认后的新输入").length, 1);
        assert.equal(h.session.history.at(-1).content, "新输入的真实受控回复");
      } else if (action === "resume") {
        assert.equal(result, h.session);
        assert.equal(h.manager.getPermissionMode(h.session.id), "full");
        assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 1);
      } else {
        assert.equal(h.manager.get(h.session.id), undefined);
        const cold = await h.manager.resume(h.session.id, workspaceRoot);
        assert.deepEqual(plain(cold.history), plain(h.session.history));
        assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 1);
      }
    });
  }
  await using(
    async (h) => {
      seed(h);
      h.session.history.unshift({ role: "user", content: "原始大输入" + "有界记录".repeat(1500) });
      await h.append();
      const observed = witness(h);
      h.modelResult();
      let afterPreparation = 0;
      const failure = h.fault("raw", "append", {
        when: (bytes) => bytes.toString("utf8").includes('"name":"codant_model_view"'),
      });
      h.state.plans.push(async (input) => {
        input.history.push({ role: "user", content: input.text });
        await input.prepareContext(8192); // Actual Manager -> budget -> compact -> H -> Writer.
        afterPreparation++;
        return { reply: "不可到达的后续模型步骤" };
      });
      const result = await outcome(h.send("自动治理的当前输入"));
      assert.equal(result.ok, false);
      assert.ok(contains(result.error, failure));
      assert.equal(afterPreparation, 0);
      assert.equal(h.state.workerRuns, 1);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.entry.pendingCompaction.applied, false);
      assert.equal(h.entry.pendingHistory, undefined);
      assert.equal(observed.refs().length, 1);
      assert.equal(observed.payloads.at(-1), h.entry.pendingCompaction.payload);
      assert.equal(h.state.completes, 0);
      assert.equal(
        h.session.history.some((message) => message.content === "不可到达的后续模型步骤"),
        false,
      );
    },
    { window: 8192 },
  );
});

test("DDD19 S4: legacy views use a known maximum and last-reference integrity stays closed", async () => {
  await using(async (h) => {
    const context = {
      ts: 1,
      role: "system",
      name: "codant_session_context",
      version: 1,
      workspaceRoot,
    };
    const legacy =
      [
        context,
        { ts: 2, role: "user", content: "旧交接一", compacted: true },
        { ts: 3, role: "assistant", content: "旧结论一" },
        { ts: 4, role: "user", content: "旧交接二", compacted: true },
        { ts: 5, role: "assistant", content: "旧结论二" },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n") + "\n";
    h.seedRaw(legacy); // Seed only before the writer has accepted any batch or source proof.
    for (let index = 0; index < 5; index++)
      h.audit.checkpoint({
        sessionId: h.session.id,
        trigger: "legacy",
        originalTokens: 20,
        originalMessages: 2,
        compactedTokens: 10,
        compactedMessages: 1,
        summaryTokens: 8,
        durationMs: 1,
        modelUsed: "legacy-unknown",
      });
    const loaded = await h.load();
    assert.equal(loaded.persistentView, false);
    assert.equal(loaded.legacyCompactCount, 2);
    assert.equal(loaded.confirmedCompactCount, undefined);
    assert.equal(loaded.items[0].source, "compaction-summary");
    await h.manager.exit(h.session.id);
    const cold = await h.manager.resume(h.session.id, workspaceRoot);
    assert.equal(cold.lastUsage, undefined);
    assert.equal(cold.history.length, 2);
    assert.equal(cold.history.at(-1).content, "旧结论二");
    assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 5); // max(5 SQL, 2 raw), never their sum.
    seed({ ...h, session: cold });
    h.modelResult();
    const result = await h.manager.compact(h.session.id, undefined, { manual: true });
    assert.equal(result.compacted, true);
    const entry = h.manager.get(h.session.id),
      reference = h.references().at(-1);
    assert.equal(entry.confirmedCompactCount, 6);
    assert.equal(reference.adoption.confirmedCount, 6);
    assert.equal(h.audit.count(h.session.id), 6);
    assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 6);
    assert.ok(h.raw().subarray(0, Buffer.byteLength(legacy)).equals(Buffer.from(legacy)));
    const history = plain(cold.history);
    await h.manager.exit(h.session.id);
    const again = await h.manager.resume(h.session.id, workspaceRoot);
    assert.deepEqual(plain(again.history), history);
    assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 6);
    assert.equal(h.audit.count(h.session.id), 6);
    assert.equal(h.state.modelCalls, 1);
  });
  await using(async (h) => {
    seed(h);
    await h.append();
    const before = Buffer.from(h.raw());
    h.put(path.join(dir, `${h.session.id}.arc-1.jsonl`), before);
    const replacement = [
      h.envelope({ role: "user", content: "原 v1 完整交接" }, "compaction-summary"),
      h.envelope({ role: "assistant", content: "原 v1 保留正文" }, "assistant"),
    ];
    const reference = await h.saveView(h.session.history, replacement);
    assert.equal(reference.version, 1);
    const view = JSON.parse(h.views()[0][1].bytes.toString("utf8"));
    assert.equal(view.version, 1);
    assert.deepEqual(view.history, plain(replacement));
    await h.appendReference(reference);
    const loaded = await h.load();
    assert.equal(loaded.persistentView, true);
    assert.equal(loaded.legacyCompactCount, 1);
    assert.equal(loaded.confirmedCompactCount, undefined);
    assert.deepEqual(plain(loaded.items), plain(replacement));
    await h.manager.exit(h.session.id);
    const cold = await h.manager.resume(h.session.id, workspaceRoot);
    assert.deepEqual(plain(cold.history), plain(replacement.map((item) => item.message)));
    assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 1);
    assert.ok(h.raw().subarray(0, before.length).equals(before));
    assert.ok(h.arcs()[0][1].bytes.equals(before));
    assert.equal(h.state.modelCalls, 0);
  });
  for (const defect of ["version", "hash", "missing", "budget"]) {
    await using(async (h) => {
      seed(h);
      await h.append();
      h.modelResult();
      await h.compact();
      const reference = plain(h.references()[0]);
      delete reference.ts;
      delete reference.role;
      delete reference.name;
      if (defect === "version") reference.version = 3;
      if (defect === "hash") reference.hash = "0".repeat(64);
      if (defect === "missing") {
        reference.file = `${h.session.id}.00000000-0000-4000-8000-000000000099.json`;
        h.state.allowed.add(path.join(viewsDir, reference.file)); // Exact owned, absent entry, not an outside-path probe.
      }
      if (defect === "budget") reference.bytes = 64 * 1024 * 1024 + 1;
      await h.entry.historyWriter.append(
        JSON.stringify({ ts: 99, role: "system", name: "codant_model_view", ...reference }) + "\n",
      );
      const raw = Buffer.from(h.raw()),
        arc = Buffer.from(h.arcs()[0][1].bytes),
        original = plain(h.session.history);
      const reads = h.state.events.filter(
        (event) => event.op === "read" && event.which === "view",
      ).length;
      const rejected = await outcome(h.load());
      assert.equal(rejected.ok, false);
      assert.ok(rejected.error instanceof h.ConfigError);
      assert.deepEqual(plain(h.session.history), original);
      assert.ok(h.raw().equals(raw));
      assert.ok(h.arcs()[0][1].bytes.equals(arc));
      if (defect === "budget")
        assert.equal(
          h.state.events.filter((event) => event.op === "read" && event.which === "view").length,
          reads,
        );
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.state.handles.size, 0);
    });
  }
});

test("DDD19 S4: real SQLite projection is atomic idempotent and post failures stay adopted", async () => {
  await using(async (h) => {
    seed(h);
    await h.append();
    h.db.exec(
      "CREATE TABLE fixture_control (refuse INTEGER NOT NULL); INSERT INTO fixture_control VALUES (1); CREATE TRIGGER fixture_trace_failure BEFORE INSERT ON compaction_trace WHEN (SELECT refuse FROM fixture_control)=1 BEGIN SELECT RAISE(ABORT, 'owned trace projection failure'); END",
    );
    h.modelResult();
    const result = await h.compact();
    assert.equal(result.compacted, true);
    assert.match(result.warning, /已采用.*审计投影尚未确认/);
    adopted(h);
    assert.equal(h.audit.count(h.session.id), 0);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM compaction_trace").get().n, 0);
    assert.equal(h.entry.pendingCompactionAudits.length, 1);
    assert.equal(h.state.adoptedCallbacks, 1);
    assert.equal(
      h.state.compactEvents.some((event) => event.type === "compact/failed"),
      false,
    );
    h.state.plans.push(async (input) => {
      input.history.push(
        { role: "user", content: input.text },
        { role: "assistant", content: "采用后的新回复不可被投影重置" },
      );
      return { reply: "采用后的新回复不可被投影重置" };
    });
    assert.equal(await h.send("采用后的新输入"), "采用后的新回复不可被投影重置");
    const warm = plain(h.session.history),
      reference = plain(h.references()[0]);
    delete reference.ts;
    delete reference.role;
    delete reference.name;
    h.db.exec("UPDATE fixture_control SET refuse=0");
    await h.manager.exit(h.session.id);
    const cold = await h.manager.resume(h.session.id, workspaceRoot);
    assert.deepEqual(plain(cold.history), warm);
    assert.equal(h.audit.count(h.session.id), 1);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM compaction_trace").get().n, 1);
    h.audit.adopt(reference);
    h.audit.adopt(reference);
    assert.equal(h.audit.count(h.session.id), 1);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM compaction_trace").get().n, 1);
    assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 1);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.adoptedCallbacks, 1);
    const checkpoint = plain(h.db.prepare("SELECT * FROM compaction_checkpoints").get()),
      trace = plain(h.db.prepare("SELECT * FROM compaction_trace").get());
    assert.equal(checkpoint.model_used, "unknown"); // S4b real bound-model/attempt usage is explicitly still unverified here.
    const conflict = structuredClone(reference);
    conflict.adoption.acceptedAt++;
    assert.throws(() => h.audit.adopt(conflict), /冻结内容不一致/);
    assert.deepEqual(plain(h.db.prepare("SELECT * FROM compaction_checkpoints").get()), checkpoint);
    assert.deepEqual(plain(h.db.prepare("SELECT * FROM compaction_trace").get()), trace);
  });
  await using(async (h) => {
    seed(h);
    await h.append();
    h.modelResult();
    const result = await h.compact();
    assert.equal(result.compacted, true);
    const reference = plain(h.references()[0]);
    delete reference.ts;
    delete reference.role;
    delete reference.name;
    const checkpoint = plain(h.db.prepare("SELECT * FROM compaction_checkpoints").get()),
      trace = plain(h.db.prepare("SELECT * FROM compaction_trace").get());
    h.db
      .prepare(
        "UPDATE compaction_checkpoints SET original_tokens=original_tokens+1 WHERE adoption_id=?",
      )
      .run(checkpoint.adoption_id);
    const changed = plain(h.db.prepare("SELECT * FROM compaction_checkpoints").get());
    assert.equal(changed.adoption_hash, checkpoint.adoption_hash);
    assert.throws(() => h.audit.adopt(reference), /冻结.*不一致/);
    assert.deepEqual(plain(h.db.prepare("SELECT * FROM compaction_checkpoints").get()), changed);
    assert.deepEqual(plain(h.db.prepare("SELECT * FROM compaction_trace").get()), trace);
    await h.manager.exit(h.session.id);
    const cold = await h.manager.resume(h.session.id, workspaceRoot);
    assert.deepEqual(plain(cold.history), plain(h.session.history));
    assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 1);
    const pending = h.manager.get(h.session.id).pendingCompactionAudits;
    assert.equal(pending.length, 1); // Conflict remains pending, not an implicit overwrite or false SQL confirmation.
    assert.equal(h.state.modelCalls, 1);
  });
  const callbackFailure = new Error("Owned adopted callback failure");
  await using(
    async (h) => {
      seed(h);
      await h.append();
      h.modelResult();
      const result = await h.compact();
      assert.equal(result.compacted, true);
      assert.match(result.warning, /已采用.*后置记忆处理未确认/);
      assert.ok(result.warning.includes(callbackFailure.message));
      adopted(h);
      assert.equal(h.audit.count(h.session.id), 1);
      assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM compaction_trace").get().n, 1);
      assert.equal(h.state.adoptedCallbacks, 1);
      assert.equal(h.entry.pendingCompaction, undefined);
      assert.equal(
        h.state.compactEvents.some((event) => event.type === "compact/failed"),
        false,
      );
      assert.equal(
        h.state.compactEvents.filter((event) => event.type === "compact/completed").length,
        1,
      );
      const warm = plain(h.session.history);
      const resumed = await h.manager.resume(h.session.id, workspaceRoot);
      assert.equal(resumed, h.session);
      assert.deepEqual(plain(resumed.history), warm);
      assert.equal(h.state.adoptedCallbacks, 1);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.manager.contextBreakdown(h.session.id).compactCount, 1);
    },
    {
      onCompacted: () => {
        throw callbackFailure;
      },
    },
  );
});
