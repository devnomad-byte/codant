// DDD19 S4b NEW: only this file; author/root FULL same-SHA gates precede FIRST.
// Fixed MapFS/Manager closure mechanically copied from S4a 1-917, frozen fb75e7...3110b9.
// Actual adapters/HTTP use finite memory JSON; no endpoint, tools, stream or image execution.
// Map sync and fileless SQLite are controlled contracts, not native FS/power-loss validation.
// S4c client holding and S6 full configured hook wiring remain separate mandatory work.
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
  "ant/history-manager": "fac8de5bc144ecc54e1c79b774c6c6d309eea8c9defe10577df33d95365c2201",
  "ant/session-history-persistence":
    "5ffa3d735a5906ce64e22d9255c888b08d3bb2a6604ff2a69f60536d375136ae",
  "ant/session-history-writer": "266dafbc5a5382b3b0a7dd696e5a5892bf16cab1dc8b18a5db35419c19a0e389",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "78e5c1e9cca78a3969174a8b18a3f90dffef1a707dde8ed5e510bb3120fe537d",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "e33fa7e467ec498b2bd53c0d32a7abec0202022595b643dd69117737635f2def",
  "ant/session-turn-supervisor": "9a1a7a9540c8610448c23e4b6d4e7bc0dc388ac6acd67573fc6c114418e41caa",
  "ant/session-operations": "a8fe353ad251a895d0e8cd47ddf8e6c04d7df7f8c2cc05071df0f3e341add03a",
  "ant/execution-lease": "5e96b641807ea2dcbcfdb79ec562a8c76a526fcbd607cc340c1a05cbe7933814",
  "ant/history-record": "b8ad1dcaf65aeb28ed09fef8a9a2230ce8bc080a3ece53b1004c140e2bc9e6e6",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "bus/command-draft": "c800bebbb1146ce4777163303c0577d67d29bc44960489ac2898aa89f6c39eca",
  "ant/session-history-access": "1208debb1a25348237e1fcad8bd6b50c49a5c9ff778c8b40e5570fc03315496e",
  "ant/session-compaction": "7fe598fd1e0bc15b0b729f141549d4208007c1615147e5e70445a7f7b205c1ff",
  "ant/compact-session": "b08cb0fff19bb640c646478ecbe13aa8445adce63d8d062e0ee487820a97a60b",
  "ant/compact-enhanced": "f077a296f9a6197532574776fa5f2e5693199267f9e55557b7a3cbcef8740ac7",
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
  "context/compaction-attempt-schema":
    "23cf9157b5b45676035d08f8d594edc9f028c2f22054d083c961db5ce2db43b2",
  "model/chat": "01684c977373f4a3b8b4b361e8371ba53125240ec50d63dbf2c8682a067dcfec",
  "model/responses": "ea2ccb7aee8eeabe2878e5670b11dfcd9f6e8902efe18237d1b69259499b3387",
  "model/anthropic": "272d59a0526f730b56613aa9e40faea48c0fba883eb6c53b9fd8d934c1b31947",
  "ant/session-types": "3a488f4fa2d42427dc97f18abccd8a02d874aaf4cdb2b42041977835876ad59d",
  "model/http": "8db22c4e0f0742951265f21a23791323f39f797f8058ce8aa874db619df4d6a5",
  "model/tool-calls": "d7d6b7ff7abfc11c6b537bd6a7e308f6abe75363d8552a630bc8972d666792a8",
  "model/native-search": "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  "model/native-citations": "28691537000aaeabd459b747822b1df6041ceef0292f5348e268f7bf5ec72482",
  "model/responses-search": "69e45232616908b68a0fc465e77447e8e95c3a72c0aa934d15e954ed5d1a8621",
  "model/responses-native": "c221cdb128b211cb59f709c6dbc2e675ab8789228f88ba223fc1085fbba4f68d",
  "model/anthropic-search": "4fbbebf9353e23cfc619eed019e4e789fdec3d33fc3adfb4c3fa650ada48eb69",
  "model/anthropic-native": "4049137c03b96caf501143ad5eae78eb532a9176b69b83fe516053b8acdece02",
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
    binds: 0,
    httpRequests: [],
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
    wire: options.wire ?? "openai-responses",
    baseUrl: "https://memory.invalid/v1",
    apiKey: "never-emitted-fixture-secret",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: options.window ?? 128_000,
    maxOutputTokens: 2048,
  });
  const modelClient = {
    readProjectDocConfig: async () => projectConfig,
    bind: async () => {
      state.binds++;
      return bound;
    },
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
    ["node:timers/promises", { setTimeout: outside }],
    [
      new URL("model/image.ts", core).href,
      {
        guardImages: outside,
        imageDataUri: outside,
        isImagePart: (part) => part?.type === "image",
      },
    ],
    [
      new URL("model/sse.ts", core).href,
      {
        SseReader: class {
          constructor() {
            outside();
          }
        },
        streamReadFailure: outside,
      },
    ],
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
  const actualComplete = async (payload) => {
    const routes = {
      "openai-chat-completions": ["chat", "ChatCompletionsAdapter", "chat/completions"],
      "openai-responses": ["responses", "OpenAIResponsesAdapter", "responses"],
      "anthropic-messages": ["anthropic", "AnthropicMessagesAdapter", "messages"],
    };
    const [name, exportName, endpoint] = routes[bound.wire];
    const unit = module(new URL(`model/${name}.ts`, core).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate();
    const adapter = new unit.namespace[exportName](async (url, init) => {
      assert.equal(url, `${bound.baseUrl}/${endpoint}`);
      assert.equal(init.method, "POST");
      assert.equal(typeof init.body, "string");
      assert.ok(Buffer.byteLength(init.body) < 32 * 1024 && state.httpRequests.length < 8);
      const request = JSON.parse(init.body);
      assert.equal(request.model, bound.model);
      assert.ok(request.tools === undefined || request.tools.length === 0);
      state.httpRequests.push(request); // Headers/credentials never enter fixture observations.
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: null,
        json: async () => plain(payload),
        text: outside,
      };
    });
    return await adapter.complete(bound, {
      messages: [{ role: "user", content: "有限模型来源回放" }],
      tools: [],
    });
  };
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
    ModelFailure: modules.get(new URL("model/types.ts", core).href).namespace.ModelFailure,
    bound,
    actualComplete,
    createManager,
    audit,
    db,
    put,
    fault,
    envelope: h.envelope,
    envelopesOf: h.envelopesOf,
    append: (signal = new AbortController().signal) =>
      h.appendSessionHistory(dir, sessionId, entry, signal),
    load: () => h.loadModelHistory(dir, sessionId),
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
    modelResult: (overrides = {}) =>
      state.modelPlans.push(async () => ({
        text: summaryText,
        finishReason: "stop",
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 8 },
        model: bound.model,
        ...overrides,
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
function seed(h) {
  const messages = [
    { role: "user", content: "原始任务事实" },
    {
      role: "assistant",
      content: "已取得数据",
      toolCalls: [{ callId: "data-only", name: "data_only", arguments: '{"n":1}' }],
    },
    {
      role: "tool",
      toolCallId: "data-only",
      name: "data_only",
      content: "有限内存结果，不执行工具",
    },
    { role: "user", content: "继续原任务" },
    { role: "assistant", content: "既有结论" },
  ];
  h.session.history.push(...messages.map((message) => h.envelope(message, message.role).message));
  h.session.lastUsage = { inputTokens: 40, outputTokens: 8, contextWindow: h.bound.contextWindow };
  h.session.lastUsageMessageCount = h.session.history.length;
}
const attempts = (h) => h.rows().filter((row) => row.name === "codant_compaction_attempt");
function checkFact(h, fact) {
  assert.equal(fact.role, "system");
  assert.equal(fact.version, 1);
  assert.equal(fact.cache, "unknown");
  assert.match(fact.id, /^[0-9a-f-]{36}$/);
  assert.equal(fact.model.alias, h.bound.alias);
  assert.equal(fact.model.provider, h.bound.provider);
  assert.equal(fact.model.wire, h.bound.wire);
  assert.equal(fact.model.requestModel, h.bound.model);
  assert.ok(!JSON.stringify(fact).includes(h.bound.apiKey));
  assert.ok(!JSON.stringify(fact).includes(h.bound.baseUrl));
  assert.ok(!Object.hasOwn(fact, "text") && !Object.hasOwn(fact, "summary"));
  assert.deepEqual(
    Object.keys(fact.model).sort(),
    [
      "alias",
      "provider",
      "requestModel",
      "wire",
      ...(Object.hasOwn(fact.model, "responseModel") ? ["responseModel"] : []),
    ].sort(),
  );
}
function payload(wire, model, text) {
  const common = model === undefined ? {} : { model };
  if (wire === "openai-chat-completions")
    return {
      ...common,
      choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 8 },
    };
  if (wire === "openai-responses")
    return {
      ...common,
      status: "completed",
      output: [
        {
          id: "response-message",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      usage: { input_tokens: 0, output_tokens: 8 },
    };
  return {
    ...common,
    type: "message",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 0, output_tokens: 8 },
  };
}
function witness(h) {
  const original = h.entry.historyWriter.append.bind(h.entry.historyWriter),
    payloads = [];
  h.entry.historyWriter.append = async (bytes) => {
    payloads.push(bytes);
    return await original(bytes);
  };
  return payloads;
}

test("DDD19 S4b: actual complete distinguishes reported models and settles each returned attempt", async () => {
  for (const wire of ["openai-chat-completions", "openai-responses", "anthropic-messages"]) {
    await using(
      async (h) => {
        const models = [undefined, "", 17, h.bound.model, "provider-reported-model"],
          results = [];
        for (const [index, model] of models.entries()) {
          const raw = payload(wire, model, index === 0 ? "非五段摘要" : summaryText),
            before = plain(raw);
          const result = await h.actualComplete(raw);
          assert.deepEqual(raw, before);
          assert.equal(result.model, model ?? h.bound.model); // The existing fallback contract stays intact.
          assert.equal(Object.hasOwn(result, "reportedModel"), index >= 3);
          assert.equal(result.reportedModel, index >= 3 ? model : undefined);
          assert.equal(result.text, index === 0 ? "非五段摘要" : summaryText);
          assert.deepEqual(plain(result.usage), { inputTokens: 0, outputTokens: 8 });
          assert.deepEqual(plain(result.toolCalls), []);
          assert.equal(result.finishReason, "stop");
          results.push(result);
        }
        assert.equal(h.state.httpRequests.length, 5);
        seed(h);
        await h.append();
        const prefix = Buffer.from(h.raw());
        h.state.modelPlans.push(
          async () => results[0],
          async () => results[4],
        );
        assert.equal((await h.compact()).compacted, true);
        const facts = attempts(h);
        assert.equal(facts.length, 2);
        facts.forEach((fact) => checkFact(h, fact));
        assert.deepEqual(
          facts.map((fact) => fact.attempt),
          [1, 2],
        );
        assert.equal(Object.hasOwn(facts[0].model, "responseModel"), false);
        assert.equal(facts[1].model.responseModel, "provider-reported-model");
        assert.deepEqual(
          facts.map((fact) => fact.usage),
          [
            { inputTokens: 0, outputTokens: 8 },
            { inputTokens: 0, outputTokens: 8 },
          ],
        );
        assert.equal(new Set(facts.map((fact) => fact.id)).size, 2);
        assert.equal(h.references()[0].adoption.checkpoint.modelUsed, "provider-reported-model");
        assert.equal(
          h.db.prepare("SELECT model_used FROM compaction_checkpoints ORDER BY id").all()[0]
            .model_used,
          "provider-reported-model",
        );
        assert.equal(h.state.modelCalls, 2);
        h.state.modelPlans.push(async () => results[2]); // A legacy non-string model cannot become a reported identity.
        assert.equal((await h.compact()).compacted, true);
        assert.equal(h.references().at(-1).adoption.checkpoint.modelUsed, h.bound.model);
        assert.equal(Object.hasOwn(attempts(h).at(-1).model, "responseModel"), false);
        assert.equal(
          h.db.prepare("SELECT model_used FROM compaction_checkpoints ORDER BY id").all().at(-1)
            .model_used,
          h.bound.model,
        );
        assert.ok(h.raw().subarray(0, prefix.length).equals(prefix));
        assert.equal(h.state.modelCalls, 3);
        assert.equal(h.state.httpRequests.length, 5);
      },
      { wire },
    );
  }
});

test("DDD19 S4b: all rejected summaries and cancellation retain known usage without adoption", async () => {
  await using(async (h) => {
    seed(h);
    await h.append();
    const history = h.session.history,
      before = plain(history),
      prefix = Buffer.from(h.raw());
    for (const usage of [{ inputTokens: 0, outputTokens: 0 }, { inputTokens: 9 }, {}])
      h.modelResult({ text: "不合格摘要", finishReason: "length", usage });
    const failure = await outcome(h.compact());
    assert.equal(failure.ok, false);
    assert.match(String(failure.error), /已达重试上限/);
    assert.equal(h.state.modelCalls, 3);
    const facts = attempts(h);
    assert.equal(facts.length, 3);
    facts.forEach((fact) => checkFact(h, fact));
    assert.deepEqual(
      facts.map((fact) => fact.usage),
      [{ inputTokens: 0, outputTokens: 0 }, { inputTokens: 9 }, {}],
    );
    assert.ok(facts.every((fact) => fact.outcome === "returned" && fact.finishReason === "length"));
    assert.equal(h.session.history, history);
    assert.deepEqual(plain(history), before);
    assert.ok(h.raw().subarray(0, prefix.length).equals(prefix));
    assert.equal(h.entry.pendingHistory, undefined);
    assert.equal(h.references().length, 0);
    assert.equal(h.views().length, 0);
    assert.equal(h.audit.count(h.session.id), 0);
    assert.equal(h.state.adoptedCallbacks, 0);
  });
  await using(async (h) => {
    seed(h);
    await h.append();
    const history = h.session.history,
      controller = new AbortController(),
      reason = new h.ConfigError("返回后的原取消原因");
    h.entry.execution = {
      signal: controller.signal,
      assertCurrent: () => controller.signal.throwIfAborted(),
    };
    h.state.modelPlans.push(async () => {
      controller.abort(reason);
      return {
        text: summaryText,
        model: h.bound.model,
        reportedModel: "reported-before-cancel",
        finishReason: "stop",
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 0 },
      };
    });
    h.modelResult();
    const failure = await outcome(h.compact());
    assert.equal(failure.ok, false);
    assert.equal(failure.error, reason);
    const facts = attempts(h);
    assert.equal(facts.length, 1);
    checkFact(h, facts[0]);
    assert.deepEqual(facts[0].usage, { inputTokens: 12, outputTokens: 0 });
    assert.equal(facts[0].model.responseModel, "reported-before-cancel");
    assert.equal(h.entry.pendingHistory, undefined);
    assert.equal(h.session.history, history);
    assert.equal(h.references().length, 0);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.modelPlans.length, 1);
    assert.equal(h.state.adoptedCallbacks, 0);
    assert.equal(h.audit.count(h.session.id), 0);
  });
});

test("DDD19 S4b: measurement IO freezes the original batch and stops the next model", async () => {
  for (const mode of ["returned", "failed"])
    await using(async (h) => {
      seed(h);
      await h.append();
      const prefix = Buffer.from(h.raw()),
        end = h.entry.persistedMessages,
        observed = witness(h);
      const storage =
        mode === "returned"
          ? h.fault("raw", "append", {
              partial: 23,
              when: (bytes) => bytes.includes('"name":"codant_compaction_attempt"'),
            })
          : h.fault("done", "close");
      const primary = new h.ModelFailure("SERVER", "原模型调用失败身份");
      if (mode === "failed")
        h.state.modelPlans.push(async () => {
          throw primary;
        });
      else h.modelResult({ reportedModel: "returned-before-io", usage: { inputTokens: 7 } });
      h.modelResult();
      const failure = await outcome(h.compact());
      assert.equal(failure.ok, false);
      assert.ok(contains(failure.error, storage));
      if (mode === "failed") {
        assert.ok(contains(failure.error, primary));
        assert.equal(failure.error.cause, primary);
      }
      const pending = h.entry.pendingHistory,
        frozen = pending.payload,
        accepted = JSON.parse(frozen);
      assert.equal(pending.end, end);
      assert.equal(pending.context, false);
      assert.equal(accepted.outcome, mode);
      assert.deepEqual(accepted.usage, mode === "returned" ? { inputTokens: 7 } : {});
      assert.equal(Object.hasOwn(accepted.model, "responseModel"), mode === "returned");
      checkFact(h, accepted);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.state.modelPlans.length, 1);
      assert.equal(h.entry.persistedMessages, end);
      assert.equal(h.views().length, 0);
      assert.equal(h.state.adoptedCallbacks, 0);
      await h.append(); // Explicit body confirmation only; finally never retries this batch.
      assert.equal(h.entry.pendingHistory, undefined);
      assert.deepEqual(observed, [frozen, frozen]);
      assert.ok(h.raw().equals(Buffer.concat([prefix, Buffer.from(frozen)])));
      assert.equal(attempts(h).length, 1);
      assert.equal(attempts(h)[0].id, accepted.id);
      assert.equal(h.entry.persistedMessages, end);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.state.modelPlans.length, 1);
      assert.equal(h.references().length, 0);
      assert.equal(h.audit.count(h.session.id), 0);
    });
});

test("DDD19 S4b: typed pre errors and lost execution stop later hooks and the model", async () => {
  for (const mode of ["pre-error", "lost-execution"]) {
    let current, reason;
    const controller = new AbortController(),
      calls = [];
    const hooks = [
      {
        async onPreCompact(input) {
          calls.push("first");
          assert.equal(input.sessionId, current.session.id);
          assert.equal(input.trigger, "user-requested");
          assert.equal(input.phase, "pre-turn");
          assert.equal(input.messageCount, current.session.history.length);
          assert.ok(input.tokenEstimate > 0);
          if (mode === "pre-error") throw reason;
          controller.abort(reason);
        },
        async onPostCompact() {
          assert.fail("Post must not follow rejected pre");
        },
      },
      {
        async onPreCompact() {
          calls.push("second");
        },
        async onPostCompact() {
          assert.fail("Post must not follow rejected pre");
        },
      },
    ];
    await using(
      async (h) => {
        current = h;
        reason = new h.ConfigError(`原 ${mode} 原因`);
        h.entry.execution = {
          signal: controller.signal,
          assertCurrent: () => controller.signal.throwIfAborted(),
        };
        seed(h);
        await h.append();
        const history = h.session.history,
          prefix = Buffer.from(h.raw()),
          binds = h.state.binds;
        h.modelResult();
        const failure = await outcome(h.compact());
        assert.equal(failure.ok, false);
        assert.equal(failure.error, reason);
        assert.deepEqual(calls, ["first"]);
        assert.equal(h.state.binds, binds);
        assert.equal(h.state.modelCalls, 0);
        assert.equal(h.state.modelPlans.length, 1);
        assert.equal(h.state.adoptedCallbacks, 0);
        assert.equal(h.session.history, history);
        assert.ok(h.raw().equals(prefix));
        assert.equal(attempts(h).length, 0);
        assert.equal(h.views().length, 0);
        assert.equal(h.references().length, 0);
        assert.equal(h.audit.count(h.session.id), 0);
        assert.equal(h.arcs().length, 1); // The actual pipeline snapshots before typed pre.
        assert.ok(h.arcs()[0][1].bytes.equals(prefix));
      },
      { compactionHooks: hooks },
    );
  }
});

test("DDD19 S4b: real active confirmations dispatch post once after adoption and cold drain never does", async () => {
  let current;
  const calls = [];
  const normalHook = {
    async onPreCompact() {
      calls.push("pre");
    },
    async onPostCompact(input) {
      assert.equal(current.references().length, 1);
      assert.equal(current.entry.confirmedCompactCount, 1);
      assert.ok(current.session.history[0].content.startsWith("[上下文压缩]"));
      assert.equal(input.modelUsed, "actual-post-model");
      calls.push("post");
    },
  };
  await using(
    async (h) => {
      current = h;
      seed(h);
      await h.append();
      h.modelResult({ reportedModel: "actual-post-model" });
      assert.equal((await h.compact()).compacted, true);
      assert.deepEqual(calls, ["pre", "post"]);
      assert.equal(h.state.adoptedCallbacks, 1);
      await h.manager.resume(h.session.id, workspaceRoot);
      assert.deepEqual(calls, ["pre", "post"]);
      assert.equal(h.state.modelCalls, 1);
    },
    { compactionHooks: [normalHook] },
  );

  for (const route of ["resume", "send", "low-pressure", "drain-cold"]) {
    let owned;
    const stages = [],
      postError = new Error(`owned ${route} post failure`);
    const hooks = [
      {
        async onPreCompact() {
          stages.push("pre");
        },
        async onPostCompact(input) {
          assert.equal(owned.entry.confirmedCompactCount, 1);
          assert.equal(owned.references().length, 1);
          assert.ok(owned.session.history[0].content.startsWith("[上下文压缩]"));
          assert.equal(input.modelUsed, "confirmed-model");
          if (route === "send") assert.ok(owned.entry.execution instanceof owned.Lease);
          stages.push("post-first");
          throw postError;
        },
      },
      {
        async onPreCompact() {},
        async onPostCompact() {
          stages.push("post-later");
        },
      },
    ];
    await using(
      async (h) => {
        owned = h;
        seed(h);
        await h.append();
        h.modelResult({ reportedModel: "confirmed-model" });
        const storage = h.fault("raw", "append", {
          partial: 21,
          when: (bytes) => bytes.includes('"name":"codant_model_view"'),
        });
        const failure = await outcome(h.compact());
        assert.equal(failure.ok, false);
        assert.ok(contains(failure.error, storage));
        const pending = h.entry.pendingCompaction;
        assert.equal(pending.applied, false);
        assert.equal(pending.postDispatched, false);
        assert.deepEqual(stages, ["pre"]);
        assert.equal(h.state.adoptedCallbacks, 0);
        if (route === "resume") {
          assert.equal(await h.manager.resume(h.session.id, workspaceRoot), h.session);
        } else if (route === "send") {
          h.state.plans.push(async (input) => {
            assert.deepEqual(stages, ["pre", "post-first"]);
            assert.match(h.entry.compactionPostWarning, /已采用，后置阶段未确认/);
            await input.prepareContext(h.bound.contextWindow);
            input.history.push(
              { role: "user", content: input.text },
              { role: "assistant", content: "后续正文" },
            );
            return { reply: "后续正文" };
          });
          assert.equal(await h.send("原队列下一消息"), "后续正文");
          assert.equal(h.state.workerRuns, 1);
        } else if (route === "low-pressure") {
          await h.append();
          assert.equal(pending.applied, true);
          assert.equal(pending.postDispatched, false);
          const note = await h.manager.autoManageBeforeTurn(h.session.id, h.bound.contextWindow);
          assert.match(note, /已采用，后置阶段未确认/);
        } else {
          h.manager.stop();
          await h.manager.drain();
          assert.equal(pending.applied, true);
          assert.equal(pending.postDispatched, false);
          const next = h.createManager(),
            restored = await next.resume(h.session.id, workspaceRoot);
          assert.ok(restored.history[0].content.startsWith("[上下文压缩]"));
          assert.equal(next.contextBreakdown(h.session.id).compactCount, 1);
          assert.deepEqual(stages, ["pre"]);
          assert.equal(h.state.adoptedCallbacks, 0);
        }
        if (route !== "drain-cold") {
          assert.deepEqual(stages, ["pre", "post-first"]);
          assert.equal(pending.postDispatched, true);
          assert.equal(h.entry.pendingCompaction, undefined);
          assert.equal(h.state.adoptedCallbacks, 0);
          assert.match(h.entry.compactionPostWarning, /已采用，后置阶段未确认/);
          assert.ok(h.entry.compactionPostWarning.includes(postError.message));
          const completed = h.state.compactEvents.filter(
            (event) => event.type === "compact/completed",
          );
          assert.ok(completed.some((event) => String(event.error).includes("后置阶段未确认")));
          await h.manager.resume(h.session.id, workspaceRoot);
          assert.deepEqual(stages, ["pre", "post-first"]);
          assert.equal(h.entry.confirmedCompactCount, 1);
          assert.equal(h.audit.count(h.session.id), 1);
          assert.equal(
            h.state.compactEvents.filter((event) => event.type === "compact/failed").length,
            0,
          );
        }
        assert.equal(h.state.modelCalls, 1);
        assert.equal(h.references().length, 1);
      },
      { compactionHooks: hooks },
    );
  }
});
