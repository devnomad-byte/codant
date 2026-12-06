import { fixtureEvidenceDirectory } from "./fixtures/workspace-dependencies.mjs";
import { StringDecoder } from "node:string_decoder";
import { inspect, isDeepStrictEqual } from "node:util";
import {
  feedbackHashes,
  feedbackAliases,
  feedbackInkPackages,
} from "./fixtures/session-feedback-sources.mjs";
import {
  installFeedbackCorePorts,
  installFeedbackApiPorts,
  installFeedbackClientPorts,
} from "./fixtures/session-feedback-ports.mjs";
import { feedbackHistory } from "./fixtures/session-feedback-history.mjs";
import { createUnsupportedMcpFacade } from "./fixtures/mcp-unsupported-facade.mjs";
import { createUnsupportedSkillsPorts } from "./fixtures/skills-unsupported-ports.mjs";
// DDD19 S4c NEW. Author/root FULL same-SHA gates precede FIRST.
// Mechanical MapFS/Manager and hook/Ink closure copies; no old test imports or registration.
// Native resources: owned SQLite :memory:; group 4 creates only three fixed new wx frames.
// No native product IO, network, model, Worker, hooks, commands or dynamic product imports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  constants,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const require = createRequire(import.meta.url);
const compiler = require.resolve("typescript");
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = require(compiler);
assert.equal(ts.version, "5.9.3");
const root = new URL("../../", import.meta.url);
const core = new URL("packages/core/src/", root);
const api = new URL("packages/api/src/", root);
const tui = new URL("packages/cli/src/tui/", root);
const artifactRoot = process.env.CODANT_TEST_ARTIFACT_DIR ?? tmpdir();
assert.ok(path.isAbsolute(artifactRoot), "Test artifact root must be an absolute path");
const artifactRootInfo = lstatSync(artifactRoot);
assert.ok(artifactRootInfo.isDirectory() && !artifactRootInfo.isSymbolicLink());
let fixture;
const frameFixture = () =>
  (fixture ??= pathToFileURL(
    mkdtempSync(path.join(artifactRoot, "codant-session-compaction-feedback-")) + path.sep,
  ));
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
  assert.ok(!compiled.diagnostics?.some((x) => x.category === ts.DiagnosticCategory.Error));
  code.set(url.href, compiled.outputText);
}

const zodRoot = new URL(
  "./",
  pathToFileURL(
    createRequire(new URL("packages/core/package.json", root)).resolve("zod/package.json"),
  ),
).href;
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

const dir = path.resolve("/.codant-virtual-ddd19-compaction-feedback");
const workspaceRoot = path.resolve("/.codant-virtual-ddd19-workspace");
const writesDir = path.join(dir, ".writes");
const viewsDir = path.join(dir, "views");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

const apiOwners = new Set();

async function closed(options = {}) {
  let sessionId, rawPath, metadataDir, Lease;
  const state = {
    files: new Map(),
    directories: new Set([dir]),
    allowed: new Set(),
    handles: new Set(),
    events: [],
    evidence: [],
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
  const history = feedbackHistory(state, dir, () => sessionId);
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const put = (name, bytes, extra = {}) => {
    if (history.fileAllowed(name)) {
      state.allowed.add(name);
    } else if (path.dirname(name) === viewsDir) {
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
      if (
        (!history.directoryAllowed(name) &&
          ![dir, writesDir, metadataDir, viewsDir].includes(name)) ||
        options?.recursive !== true
      )
        return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      if (name === workspaceRoot) return name;
      if (
        !history.directoryAllowed(name) &&
        ![dir, writesDir, metadataDir, viewsDir].includes(name)
      )
        return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if (history.directoryAllowed(name) || [dir, writesDir, metadataDir, viewsDir].includes(name))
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
        path.dirname(name) === viewsDir
          ? "view"
          : name === rawPath
            ? "raw"
            : name.endsWith(".done")
              ? "done"
              : "intent",
      );
      state.events.push({ op: "open", name, which, flags });
      await state.onIO?.({ op: "open", name, which, flags });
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
              length <= 1024 * 1024 &&
              Number.isSafeInteger(position) &&
              position >= 0,
          );
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          await state.onIO?.({ op: "read", which, name, position, length });
          const count = Math.max(0, Math.min(length, cell.bytes.length - position));
          buffer.set(cell.bytes.subarray(position, position + count), offset);
          state.events.push({ op: "read", which, position, length, count });
          return { bytesRead: count, buffer };
        },
        writeFile: async (text, encoding) => {
          live();
          if (which !== "view") {
            assert.equal(flags, "wx");
            assert.ok(Buffer.isBuffer(text));
            assert.ok(name.includes(".arc-") && cell.bytes.length + text.length <= 512 * 1024);
            cell.bytes = Buffer.concat([cell.bytes, text]);
            cell.mtimeNs = cell.ctimeNs = ++state.clock;
            return;
          }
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
    assert.ok(state.timers.size < 8 && [5_000, 30_000, 60_000].includes(milliseconds));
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
    appendEvidence(id, text) {
      task(id);
      assert.equal(typeof text, "string");
      assert.ok(state.evidence.length < 16 && Buffer.byteLength(text) <= 64 * 1024);
      state.evidence.push({ id, text });
    },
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
      this.readFileState = { clear: outside, recent: () => [] };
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
      TextEncoder,
      AbortController,
      AbortSignal,
      structuredClone,
      Date: MemoryDate,
      Uint8Array,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        concat: (chunks) => {
          assert.ok(Array.isArray(chunks) && chunks.every(Buffer.isBuffer));
          assert.ok(chunks.reduce((sum, item) => sum + item.length, 0) <= 512 * 1024);
          return Buffer.concat(chunks);
        },
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.alloc(size);
        },
        allocUnsafe: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.allocUnsafe(size);
        },
      }),
      process: new Proxy(
        {},
        { get: (_target, key) => (key === "platform" ? process.platform : outside()) },
      ),
      fetch: outside,
      queueMicrotask,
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
        constants: Object.freeze({
          O_RDWR: constants.O_RDWR,
          O_APPEND: constants.O_APPEND,
          COPYFILE_EXCL: constants.COPYFILE_EXCL,
        }),
        lstatSync: (name) => {
          assert.equal(name, workspaceRoot);
          return info(undefined, true, true);
        },
        statSync: (name) => {
          assert.equal(name, workspaceRoot);
          return info(undefined, true, true);
        },
        realpathSync: (name) => {
          assert.equal(name, workspaceRoot);
          return name;
        },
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
        dirname: path.dirname,
        relative: path.relative,
        sep: path.sep,
        win32: path.win32,
      },
    ],
    ["node:os", { homedir: outside }],
    ["node:module", { createRequire: outside }],
    ["node:timers/promises", { setTimeout: outside }],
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
    [
      new URL("ant/worker.ts", core).href,
      { WorkerAnt: MemoryWorker, CompactionFileReadError: class extends Error {} },
    ],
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
    if (specifier === "@codant/api/framing") return module(new URL("framing.ts", api).href);
    if (specifier === "@codant/api/protocol") return module(new URL("protocol.ts", api).href);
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
    try {
      return outside();
    } catch (cause) {
      throw new Error(
        "Original feedback import rejected: " +
          JSON.stringify({
            specifier: specifier.slice(0, 256),
            parent: parent.identifier.slice(0, 1024),
            codeSize: code.size,
          }),
        { cause },
      );
    }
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
      entriesFor: () => [],
      matching: () => [],
      snapshot: () => ({ diagnostics: [] }),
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
    createSink: (id) => ({
      emit(event) {
        assert.ok(state.compactEvents.length < 256);
        state.compactEvents.push(event);
        state.router?.sinkFor(id).emit(event);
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
  const apiOwner = options.apiOwnedClose
    ? { manager, state, audit, db, entries: [], failures: [] }
    : undefined;
  if (apiOwner !== undefined) apiOwners.add(apiOwner);
  async function releaseMemory() {
    if (apiOwner === undefined) {
      // Legacy groups retain their original memory-only tail; they are not run in this slice.
      state.faults = [];
      state.onAppend = undefined;
      state.onIO = undefined;
      for (const handle of [...state.handles]) await handle.close();
      state.timers.clear();
    }
    if (apiOwner !== undefined) {
      for (const dispose of [
        () => audit.close(),
        () => {
          if (db.isOpen) db.close();
        },
      ]) {
        try {
          dispose();
        } catch (error) {
          apiOwner.failures.push(error);
        }
      }
      if (apiOwner.failures.length)
        throw new AggregateError(apiOwner.failures, "Original API audit/SQLite closure failed", {
          cause: apiOwner.failures[0],
        });
    } else {
      audit.close();
      if (db.isOpen) db.close();
    }
    assert.equal(db.isOpen, false);
    assert.equal(state.runningWorkers, 0);
    assert.equal(state.runningModels, 0);
    assert.equal(state.handles.size, 0);
    assert.equal(state.timers.size, 0);
    assert.equal(state.outside, 0);
    assert.equal(state.danger, 0);
  }
  function close() {
    if (apiOwner === undefined) return releaseMemory();
    // Register before dispatch; reentry/finally joins this exact close and original drain.
    return (apiOwner.close ??= Promise.resolve().then(async () => {
      for (const { id } of manager.list()) {
        const entry = manager.get(id);
        apiOwner.entries.push({ entry, writer: entry?.historyWriter });
      }
      try {
        manager.stop();
      } catch (error) {
        apiOwner.failures.push(error);
      }
      try {
        apiOwner.drain = manager.drain();
        apiOwner.observation = outcome(apiOwner.drain).then((result) => {
          apiOwner.drainResult = result;
        });
        await until(() => apiOwner.drainResult !== undefined);
        if (!apiOwner.drainResult.ok) apiOwner.failures.push(apiOwner.drainResult.error);
      } catch (error) {
        apiOwner.failures.push(error);
      }
      if (apiOwner.drainResult?.ok) {
        try {
          await until(
            () =>
              manager.activeTurns === 0 &&
              !manager.hasActiveWork &&
              manager.list().length === 0 &&
              state.registry.size === 0 &&
              state.handles.size === 0 &&
              state.timers.size === 0 &&
              state.runningWorkers === 0 &&
              state.runningModels === 0,
          );
          assert.equal(manager.activeTurns, 0);
          assert.equal(manager.hasActiveWork, false);
          assert.deepEqual(Array.from(manager.list()), []);
          assert.equal(state.registry.size, 0);
          assert.equal(state.handles.size, 0);
          assert.equal(state.timers.size, 0);
          assert.equal(state.runningWorkers, 0);
          assert.equal(state.runningModels, 0);
          for (const { writer } of apiOwner.entries)
            if (writer !== undefined) assert.equal(writer.hasUnconfirmedWork, false);
        } catch (error) {
          apiOwner.failures.push(error);
        }
      }
      if (apiOwner.failures.length)
        throw new AggregateError(apiOwner.failures, "Original API runtime closure unconfirmed", {
          cause: apiOwner.failures[0],
        });
      await releaseMemory(); // Runtime closure must precede audit/SQLite disposal.
      apiOwners.delete(apiOwner);
    }));
  }
  let session, entry;
  try {
    const starting = manager.start(workspaceRoot);
    if (apiOwner !== undefined) apiOwner.startup = starting;
    session = await starting;
    sessionId = session.id;
    rawPath = path.join(dir, sessionId + ".jsonl");
    metadataDir = path.join(writesDir, sessionId);
    state.allowed.add(rawPath);
    entry = manager.get(sessionId);
    if (apiOwner !== undefined) apiOwner.entries.push({ entry, writer: entry?.historyWriter });
    assert.equal(entry.session, session);
    assert.equal(entry.scout.id, "owned-worker");
    assert.equal(entry.historyWriter.sessionId, sessionId);
  } catch (error) {
    if (apiOwner !== undefined) {
      apiOwner.startupCause = error;
      try {
        await close();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Original API startup and cleanup failed", {
          cause: error,
        });
      }
      throw error;
    }
    state.faults = [];
    state.onIO = undefined;
    for (const handle of [...state.handles]) await handle.close();
    state.timers.clear();
    db.close();
    throw error;
  }
  return {
    manager,
    entry,
    session,
    bus,
    registry,
    Lease,
    BusStorageError,
    state,
    context,
    modules,
    replacements,
    module,
    link,
    outside,
    ConfigError,
    ModelFailure: modules.get(new URL("model/types.ts", core).href).namespace.ModelFailure,
    bound,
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
      history
        .bytes()
        .toString("utf8")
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
    raw: () => history.bytes(),
    rows: () => history.bytes().toString("utf8").split("\n").filter(Boolean).map(JSON.parse),
    intents: () =>
      [...state.files]
        .filter(
          ([name]) =>
            name.endsWith(".json") &&
            (path.dirname(name) === metadataDir || history.kind(name, "other") === "intent"),
        )
        .map(([name, cell]) => ({ name, value: JSON.parse(cell.bytes.toString("utf8")) })),
    close,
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

async function clientHarness(options = {}) {
  const initialMode = options.mode ?? "confirm";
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
    endpoint = "memory-s4c",
    closed = false;
  const deny = (detail) => {
    outside++;
    throw new Error("Outside S4c CLI memory fixture: " + detail);
  };
  const state = {
    compacts: [],
    compactPlans: [],
    sends: [],
    resumes: [],
    attaches: [],
    exits: [],
    sendPlans: [],
    resumePlans: [],
    attachPlans: [],
    modes: new Map(),
    owner: options.owner ?? "s4c-session",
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
    [
      "node:crypto",
      {
        randomUUID: () =>
          `00000000-0000-4000-8000-${(++state.constructs).toString(16).padStart(12, "0")}`,
      },
    ],
    [
      "node:net",
      {
        createConnection: (name) => {
          if (options.socket === undefined) return deny("native socket");
          assert.equal(name, endpoint);
          return options.socket;
        },
      },
    ],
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
    get supportsSubmissions() {
      return true;
    }
    get supportsImageInput() {
      return true;
    }
    disconnect() {
      if (options.socket !== undefined) super.disconnect();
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
    async sessionSendSubmission(params, onAccepted) {
      const schema = loader.module(new URL("protocol.ts", api).href).namespace;
      const input = schema.sessionSendV6ParamsSchema.parse(params);
      assert.equal(input.intent, "message");
      const taskId = `owned-cli-task-${state.sends.length + 1}`;
      const receipt = schema.sessionTaskAcceptedNotificationSchema.parse({
        version: 1,
        status: "accepted",
        sessionId: input.sessionId,
        submissionId: input.submissionId,
        taskId,
        rootTaskId: taskId,
        createdAt: 1_759_536_000,
      });
      onAccepted?.(receipt);
      const result = await this.sessionSend(
        input.sessionId,
        input.text,
        ...(input.images === undefined ? [] : [{ images: input.images }]),
      );
      return schema.sessionSendV6ResponseSchema.parse({ status: "completed", ...result, receipt });
    }
    sessionCompact(id, instructions) {
      assert.ok(state.compacts.length < 8);
      state.compacts.push({ id, instructions });
      const plan = state.compactPlans.shift();
      assert.equal(typeof plan, "function");
      return plan(id, this);
    }
    sessionContext(id) {
      assert.equal(id, state.owner);
      return Promise.resolve({ compactCount: 1 });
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
      if (options.socket !== undefined) {
        state.attaches.push(id);
        return super.sessionAttach(id, onAttached);
      }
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
    openSocket() {
      assert.ok(options.socket);
      const connecting = connection.namespace.TuiDaemonClient.prototype.connect.call(
        clients.at(-1),
      );
      options.socket.emit("connect");
      return track(connecting);
    },
    pendingCompact() {
      const gate = deferred();
      gates.push(gate);
      state.compactPlans.push(() => gate.promise);
      return gate;
    },
    compact(instructions) {
      render();
      return track(current.daemon.compactNow(instructions));
    },
    wire(event) {
      render();
      clients.at(-1).emit("sessionEvent", event);
      render();
    },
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

// Actual API parsing/attach/drain/router; the socket and non-session RPC handlers are memory ports.
async function rpc(h, manager = h.manager) {
  class UnusedHandler {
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
  install(h, "@codant/core/ant", h.modules.get(new URL("ant/events.ts", core).href).namespace);
  for (const [name, exports] of [
    ["memory-rpc", { handleMemoryRequest: h.outside }],
    ["history-rpc", { SessionHistoryRequests: UnusedHandler }],
    ["daemon-lifecycle-rpc", { DaemonLifecycleRequests: UnusedHandler }],
    [
      "bus-subscription-pump",
      {
        BusSubscriptionPump: class {
          dispose() {}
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
  const connection = h.module(new URL("connection.ts", api).href);
  if (connection.status === "unlinked") await connection.link(h.link);
  if (connection.status === "linked") await connection.evaluate();
  const events = h.modules.get(new URL("session-events.ts", api).href).namespace;
  h.state.router ??= new events.SessionEventRouter();
  const controls = { holdAcks: false, backpressure: false, acks: [], onNotification: undefined };
  const socket = new EventEmitter(),
    sent = [],
    waiters = new Map(),
    methods = new Map(),
    accepted = [];
  let nextId = 0;
  const rejectWaiters = (error) => {
    const original = error ?? new Error("Original owned feedback transport closed before response");
    const pending = [...waiters.values()];
    waiters.clear();
    methods.clear();
    for (const gate of pending) gate.reject(original);
  };
  Object.assign(socket, {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    write(frame, callback) {
      assert.ok(Buffer.byteLength(frame) <= 64 * 1024 && sent.length < 128);
      const value = JSON.parse(frame);
      sent.push(value);
      controls.onFrame?.(frame);
      if (value.id !== undefined) {
        const method = methods.get(value.id);
        waiters.get(value.id)?.resolve(value);
        waiters.delete(value.id);
        methods.delete(value.id);
        if (method === "session/attach" && value.result !== undefined) {
          if (controls.holdAcks) controls.acks.push({ callback, value });
          else callback?.();
          return !controls.backpressure;
        }
      } else if (value.method === "session/event") controls.onNotification?.(value.params);
      callback?.();
      return true;
    },
    destroy(error) {
      if (socket.destroyed) return;
      socket.destroyed = true;
      rejectWaiters(error);
      if (error !== undefined) socket.emit("error", error);
      socket.emit("close");
    },
    end() {
      socket.writableEnded = true;
      rejectWaiters();
      socket.emit("end");
    },
  });
  connection.namespace.acceptConnection(socket, "owned-s4c-daemon", {
    bus: h.bus,
    sessionEvents: h.state.router,
    modelClient: {},
    scoutRuntime: {
      sessions: manager,
      setPermissionMode: (mode, id) => h.manager.setPermissionMode(id, mode),
    },
  });
  const call = (method, params) => {
    assert.equal(socket.destroyed, false);
    assert.ok(waiters.size < 8);
    const id = "s4c-rpc-" + ++nextId,
      gate = deferred();
    waiters.set(id, gate);
    methods.set(id, method);
    accepted.push(outcome(gate.promise));
    try {
      socket.emit(
        "data",
        Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"),
      );
    } catch (error) {
      socket.destroy(error);
    }
    return gate.promise;
  };
  assert.ok((await call("daemon/initialize", { protocolVersion: "0.5" })).result);
  return {
    call,
    sent,
    controls,
    socket,
    toWire: events.toWireSessionEvent,
    completeAck(error) {
      const ack = controls.acks.shift();
      assert.ok(ack, "An owned queued attach ACK must precede completion");
      ack.callback?.(error);
    },
    async close() {
      socket.destroy(); // Transport-only release, never cancels or drains accepted runtime work.
      for (const ack of controls.acks.splice(0)) ack.callback?.();
      const results = await Promise.all(accepted);
      assert.equal(waiters.size, 0);
      assert.equal(methods.size, 0);
      const failures = results.filter((result) => !result.ok).map((result) => result.error);
      if (failures.length)
        throw new AggregateError(failures, "Original feedback RPCs did not settle successfully");
    },
  };
}

const images = () => [{ mime: "image/png", dataB64: "bWVtb3J5" }];
const reply = (text = "仅内存已发送正文") => ({ reply: text });
const shown = (h) => Array.from(h.messages, (x) => x.text).join("\n");
const systemTexts = (h) => h.delivered.filter((x) => x.kind === "system").map((x) => x.text);
const notifications = (p) => p.sent.filter((x) => x.method === "session/event");
async function viewer(operation, options) {
  const h = await clientHarness(options);
  try {
    await operation(h);
  } finally {
    await h.close();
  }
}

test("DDD19 S4c: actual CLI holds unknown compaction and deduplicates only an identical adopted warning", async () => {
  const cause = "原已受理压缩写入未确认：完整原始原因保留";
  for (const queuedBeforeFailure of [false, true])
    await viewer(async (h) => {
      h.addUser("原任务");
      h.event("model/text-delta", { delta: "压缩前已显示完整正文。" });
      h.event("turn/completed", { reply: "压缩前已显示完整正文。" });
      const gate = h.pendingCompact(),
        pending = h.compact();
      if (queuedBeforeFailure) {
        await h.submit("未尝试文本");
        await h.submit("未尝试图片", images());
      }
      h.event("compact/completed", {
        turnId: "owned-compact-event",
        seq: 1,
        error: "压缩已采用，后置阶段未确认：事件事实",
      });
      assert.equal(h.ports.sends.length, 0, "A completed event is not the RPC confirmation");
      gate.reject(new h.TuiRpcError(-32022, cause));
      await pending;
      await h.settle();
      if (!queuedBeforeFailure) {
        await h.submit("未尝试文本");
        await h.submit("未尝试图片", images());
      }
      assert.equal(h.ports.compacts.length, 1);
      assert.equal(h.ports.sends.length, 0);
      assert.ok(shown(h).includes("压缩前已显示完整正文。"));
      assert.ok(shown(h).includes(cause));
      assert.match(shown(h), queuedBeforeFailure ? /已保留 2 条/ : /消息已保留（第 2 条）/);
      assert.ok(shown(h).includes("/resume"));
      await h.compact();
      h.emit("sessionState", { sessionId: h.ports.owner, status: "idle", mode: "confirm" });
      await h.settle();
      assert.equal(h.ports.compacts.length, 1, "Held compact must not retry itself");
      assert.equal(h.ports.sends.length, 0, "Ordinary idle/attach facts cannot clear the hold");
      h.ports.attachPlans.push((id) =>
        Promise.resolve({ sessionId: id, status: "busy", mode: "confirm" }),
      );
      h.ports.sendPlans.push(
        async () => reply("文本已发送"),
        async () => reply("图片已发送"),
      );
      await h.resume();
      await h.settle();
      assert.equal(
        h.ports.resumes.at(-1),
        h.ports.owner,
        "Implicit explicit resume targets the held owner",
      );
      assert.equal(h.ports.sends.length, 0, "Confirmed but still busy retains the FIFO");
      h.emit("sessionState", { sessionId: h.ports.owner, status: "idle", mode: "confirm" });
      await h.settle();
      assert.deepEqual(
        h.ports.sends.map((x) => x.text),
        ["未尝试文本", "未尝试图片"],
      );
      assert.deepEqual(h.ports.sends[1].images, images());
      assert.equal(h.ports.compacts.length, 1);
    });
  for (const target of ["same", "different"])
    await viewer(async (h) => {
      const gate = h.pendingCompact(),
        pending = h.compact();
      h.emit("stateChange", "reconnecting"); // Actual resetContext holds even an empty FIFO.
      await h.submit("归属原现场的文本", images());
      assert.equal(h.ports.sends.length, 0);
      h.ports.sendPlans.push(async () => reply());
      await h.resume(target === "same" ? undefined : "other-session");
      await h.settle();
      assert.equal(h.ports.sends.length, target === "same" ? 1 : 0);
      gate.reject(new h.TuiRpcError(-32022, "迟到原压缩错误"));
      await pending;
      await h.settle();
      h.ports.sendPlans.push(async () => reply());
      await h.submit("确认后的新输入");
      await h.settle();
      assert.equal(h.ports.sends.length, target === "same" ? 2 : 1);
      if (target === "different") {
        // Confirming another owner did not send or consume the original owner's queued input.
        assert.equal(h.ports.sends[0].id, "other-session");
        await h.resume(h.ports.owner);
        await h.settle();
        assert.equal(h.ports.sends.at(-1).text, "归属原现场的文本");
        assert.deepEqual(h.ports.sends.at(-1).images, images());
      }
      assert.equal(h.ports.compacts.length, 1);
    });
  for (const kind of ["equal", "combined", "different", "not-adopted"])
    await viewer(async (h) => {
      const first = "压缩已采用，后置阶段未确认：完整原因甲";
      const warning =
        kind === "combined"
          ? first + "；审计投影未确认"
          : kind === "different"
            ? "完整原因乙"
            : first;
      const gate = h.pendingCompact(),
        pending = h.compact();
      h.event("compact/completed", { turnId: "owned-compact-event", seq: 1, error: first });
      gate.resolve({ compacted: kind !== "not-adopted", note: "采用回执", warning });
      await pending;
      await h.settle();
      const texts = systemTexts(h);
      assert.equal(texts.filter((x) => x === first).length, 1);
      const rpcText =
        kind === "not-adopted"
          ? "压缩未执行：" + warning
          : "采用回执" + (kind === "equal" ? "" : "（" + warning + "）");
      assert.equal(texts.at(-1), rpcText);
      const next = h.pendingCompact(),
        nextRequest = h.compact();
      next.resolve({ compacted: true, note: "下一采用", warning: first });
      await nextRequest;
      await h.settle();
      assert.equal(
        systemTexts(h).at(-1),
        "下一采用（" + first + "）",
        "New compact clears the shown-warning ref before dispatch",
      );
    });
});

test("DDD19 S4c: actual API attach delivers the original notice only after a successful owned ACK", async () => {
  let post = 0,
    failure;
  const secret = "sk-onlyfixturesecret0123456789",
    postCause = new Error("后置原原因 token=" + secret);
  const h = await closed({
    apiOwnedClose: true,
    compactionHooks: [
      {
        async onPreCompact() {},
        async onPostCompact() {
          post++;
          throw postCause;
        },
      },
    ],
  });
  const resources = [];
  try {
    seed(h);
    await h.append();
    const originalRaw = Buffer.from(h.raw()),
      originalEntry = h.entry,
      originalWriter = h.entry.historyWriter;
    h.modelResult();
    h.fault("raw", "append", {
      partial: 21,
      when: (bytes) => bytes.includes('"name":"codant_model_view"'),
    });
    assert.equal((await outcome(h.compact())).ok, false);
    assert.equal(h.entry.compactionPostNotice, undefined);
    const p = await rpc(h);
    resources.push(p);
    const ui = await clientHarness({ owner: h.session.id });
    resources.push(ui);
    ui.addUser("原任务");
    ui.event("model/text-delta", { delta: "已显示正文继续保留。" });
    ui.event("turn/completed", { reply: "已显示正文继续保留。" });
    p.controls.backpressure = true;
    p.controls.onNotification = (event) => ui.wire(event);
    ui.ports.resumePlans.push(async (id) => {
      const result = await p.call("session/resume", { sessionId: id, cwd: workspaceRoot });
      assert.ok(result.result);
      assert.equal(
        notifications(p).length,
        0,
        "Resume generated the warning before this connection was bound",
      );
      return result.result;
    });
    ui.ports.attachPlans.push(async (id) => {
      const result = await p.call("session/attach", { sessionId: id });
      assert.ok(result.result);
      return result.result;
    });
    await ui.resume(h.session.id);
    await ui.settle();
    assert.equal(h.manager.get(h.session.id), originalEntry);
    assert.equal(h.entry.historyWriter, originalWriter);
    assert.ok(h.raw().length >= originalRaw.length);
    assert.ok(h.raw().subarray(0, originalRaw.length).equals(originalRaw));
    const notice = h.entry.compactionPostNotice;
    assert.ok(notice && Object.isFrozen(notice));
    assert.ok(
      h.state.compactEvents.includes(notice),
      "Cache is the exact event already emitted by the real Manager",
    );
    assert.equal(post, 1);
    assert.equal(h.state.modelCalls, 1);
    const wire = notifications(p)[0].params;
    assert.deepEqual(wire, plain(p.toWire(notice)));
    assert.equal(wire.turnId, notice.turnId);
    assert.equal(wire.seq, notice.seq);
    assert.ok(notice.error.includes(secret));
    assert.ok(!JSON.stringify(wire).includes(secret));
    assert.ok(wire.error.includes("[REDACTED_SECRET]"));
    const ackIndex = p.sent.findIndex(
      (x) => x.result?.status === "idle" && x.result?.sessionId === h.session.id,
    );
    assert.ok(ackIndex >= 0 && p.sent.findIndex((x) => x.method === "session/event") > ackIndex);
    const shownBefore = systemTexts(ui).filter((x) => x === wire.error).length;
    assert.equal(shownBefore, 1);
    await p.call("session/attach", { sessionId: h.session.id });
    await ui.settle();
    assert.equal(
      notifications(p).length,
      2,
      "Server reuse sends the same original seq to this connection",
    );
    assert.equal(
      systemTexts(ui).filter((x) => x === wire.error).length,
      shownBefore,
      "Actual CLI seq deduplicates it",
    );
    assert.equal(h.entry.compactionPostNotice, notice);
    assert.equal(post, 1);
    assert.equal(h.references().length, 1);
    for (const kind of [
      "write-error",
      "disconnect",
      "notice-change",
      "different-selection",
      "same-id-new-entry",
      "failed-attach",
    ]) {
      let port = h.manager;
      if (kind === "different-selection") {
        // Only the other owner's status/observe ports are substituted; the tested original is real.
        port = {
          get: (id) => h.manager.get(id),
          status: (id) =>
            id === "other-owner"
              ? { sessionId: id, busy: false, permissionMode: "confirm" }
              : h.manager.status(id),
          observe: (id, fn) => (id === "other-owner" ? () => {} : h.manager.observe(id, fn)),
        };
      }
      const x = await rpc(h, port);
      resources.push(x);
      if (kind === "failed-attach") {
        assert.ok((await x.call("session/attach", { sessionId: "absent-owner" })).error);
        assert.equal(notifications(x).length, 0);
        continue;
      }
      x.controls.holdAcks = true;
      assert.ok((await x.call("session/attach", { sessionId: h.session.id })).result);
      assert.equal(notifications(x).length, 0);
      if (kind === "write-error") x.completeAck(new Error("owned ACK failure"));
      else if (kind === "disconnect") {
        x.socket.destroy();
        x.completeAck();
      } else if (kind === "notice-change") {
        h.entry.compactionPostNotice = Object.freeze({
          ...notice,
          error: "later actual owner notice",
        });
        x.completeAck();
        h.entry.compactionPostNotice = notice;
      } else if (kind === "different-selection") {
        assert.ok((await x.call("session/attach", { sessionId: "other-owner" })).result);
        x.completeAck();
        x.completeAck();
      } else {
        await h.manager.exit(h.session.id);
        await h.manager.resume(h.session.id, workspaceRoot);
        assert.notEqual(h.manager.get(h.session.id), h.entry);
        assert.equal(h.manager.get(h.session.id).compactionPostNotice, undefined);
        x.completeAck();
      }
      assert.equal(notifications(x).length, 0, kind);
    }
    assert.equal(post, 1, "ACK retries never rerun the post stage");
    assert.equal(h.state.modelCalls, 1);
    for (const kind of ["destroy", "end"]) {
      const x = await rpc(h);
      const original = new Error("Owned feedback response interrupted by " + kind);
      x.controls.onFrame = () => {
        if (kind === "destroy") x.socket.destroy(original);
        else x.socket.end();
      };
      const interrupted = await outcome(x.call("daemon/ping", {}));
      assert.equal(interrupted.ok, false, "A closed transport cannot confirm a pending RPC");
      if (kind === "destroy") assert.equal(interrupted.error, original);
      else assert.match(interrupted.error.message, /closed before response/);
      await assert.rejects(x.close(), (error) => contains(error, interrupted.error));
    }
  } catch (error) {
    failure = error;
  } finally {
    const settled = await Promise.allSettled(
      resources.reverse().map((resource) => Promise.resolve().then(() => resource.close())),
    );
    const failures = settled
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    try {
      await h.close();
      if (failure === undefined && failures.length === 0) {
        assert.equal(h.state.modelCalls, 1);
        assert.equal(post, 1);
        assert.equal(h.references().length, 1);
      }
    } catch (error) {
      failures.push(error);
    }
    if (failure || failures.length)
      throw new AggregateError(
        [...(failure ? [failure] : []), ...failures],
        "Original API feedback or cleanup failed",
      );
  }
});

test("DDD19 S4c: actual Manager notice follows adoption and post lifecycle without restart replay", async () => {
  let post = 0,
    failPost = true;
  const postError = new Error("完整 post 原因，不能混为 audit 原因");
  await using(
    async (h) => {
      seed(h);
      await h.append();
      h.modelResult();
      const first = await h.compact(),
        notice = h.entry.compactionPostNotice;
      assert.equal(first.compacted, true);
      assert.equal(notice.error, h.entry.compactionPostWarning);
      assert.ok(h.state.compactEvents.includes(notice));
      assert.ok(notice.error.includes(postError.message));
      await h.manager.resume(h.session.id, workspaceRoot);
      assert.equal(h.entry.compactionPostNotice, notice);
      assert.equal(post, 1);
      assert.equal(h.entry.confirmedCompactCount, 1);
      const modelError = new Error("尚未采用的新模型失败");
      h.state.modelPlans.push(async () => {
        throw modelError;
      });
      const failure = await outcome(h.compact());
      assert.equal(failure.ok, false);
      assert.ok(contains(failure.error, modelError));
      assert.ok(h.state.evidence.some((item) => item.text.includes(modelError.message)));
      assert.equal(h.entry.compactionPostNotice, notice);
      assert.equal(h.entry.confirmedCompactCount, 1);
      failPost = false;
      // A real fileless SQLite trigger makes only this new projection fail, with no row replacement.
      h.db.exec(
        "CREATE TRIGGER c_notice_audit_failure BEFORE INSERT ON compaction_checkpoints BEGIN SELECT RAISE(ABORT, 'owned audit projection failure'); END",
      );
      h.modelResult();
      const next = await h.compact();
      assert.equal(next.compacted, true);
      assert.match(next.warning, /审计投影尚未确认/);
      assert.equal(h.entry.compactionPostWarning, undefined);
      assert.equal(
        h.entry.compactionPostNotice,
        undefined,
        "A successful new post clears the old notice even with an audit warning",
      );
      assert.equal(h.entry.confirmedCompactCount, 2);
      assert.equal(post, 2);
      assert.equal(
        h.state.compactEvents.filter((x) => x.type === "compact/completed").at(-1).error,
        undefined,
      );
      assert.equal(h.references().length, 2);
    },
    {
      compactionHooks: [
        {
          async onPreCompact() {},
          async onPostCompact() {
            post++;
            if (failPost) throw postError;
          },
        },
      ],
    },
  );
  for (const phase of ["pending", "noticed"]) {
    let stagePosts = 0;
    await using(
      async (h) => {
        seed(h);
        await h.append();
        h.modelResult();
        if (phase === "pending")
          h.fault("raw", "append", {
            partial: 21,
            when: (bytes) => bytes.includes('"name":"codant_model_view"'),
          });
        const result = await outcome(h.compact());
        assert.equal(result.ok, phase === "noticed");
        const oldNotice = h.entry.compactionPostNotice;
        assert.equal(stagePosts, phase === "noticed" ? 1 : 0);
        h.manager.stop();
        await h.manager.drain();
        assert.equal(stagePosts, phase === "noticed" ? 1 : 0, "Stop/drain never dispatch post");
        assert.equal(h.manager.get(h.session.id), undefined);
        const next = h.createManager(),
          restored = await next.resume(h.session.id, workspaceRoot),
          fresh = next.get(restored.id);
        assert.equal(fresh.compactionPostNotice, undefined);
        assert.equal(fresh.compactionPostWarning, undefined);
        assert.equal(fresh.confirmedCompactCount, 1);
        assert.equal(h.state.modelCalls, 1);
        assert.equal(
          stagePosts,
          phase === "noticed" ? 1 : 0,
          "Cold audit restore never replays post",
        );
        if (oldNotice) assert.ok(h.state.compactEvents.includes(oldNotice));
      },
      {
        compactionHooks: [
          {
            async onPreCompact() {},
            async onPostCompact() {
              stagePosts++;
              throw postError;
            },
          },
        ],
      },
    );
  }
});

const withoutAnsi = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => withoutAnsi(text).replace(/\s+/gu, "");
test("DDD19 S4c: actual CLI renders complete compaction holds and adopted post warning Ink frames", async () => {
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
    throw new Error("Outside S4c Ink fixture: " + kind);
  };
  const key = Symbol.for("codant.ddd19.compaction-feedback");
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, key);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldEnv = new Map(
    ["DEV", "NODE_ENV", "NO_COLOR", "FORCE_COLOR"].map((name) => [name, process.env[name]]),
  );
  const bridge = 'const f=globalThis[Symbol.for("codant.ddd19.compaction-feedback")];';
  const virtual = new Map([
    [
      "codant:s4c-fs",
      bridge +
        "export function existsSync(){return f.deny('fs');}export function readFileSync(){return f.deny('fs');}export function readFile(){return f.deny('fs');}export function writeFile(){return f.deny('fs');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    ["codant:s4c-tty", "export function isatty(){return false;}export default {isatty};"],
    ["codant:s4c-terminal", bridge + "export default function(){return f.deny('terminal');}"],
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
    held.addUser("保留原任务和已显示正文");
    held.event("model/text-delta", { delta: "压缩前已显示完整正文，后续收尾失败也保留。" });
    held.event("turn/completed", { reply: "压缩前已显示完整正文，后续收尾失败也保留。" });
    const gate = held.pendingCompact(),
      compacting = held.compact();
    const reason = "压缩存储收尾未确认：原已受理引用保留，请明确恢复后继续。完整原因不裁断。";
    gate.reject(new held.TuiRpcError(-32022, reason));
    await compacting;
    await held.settle();
    await held.submit("保留文本一次");
    await held.submit("保留图片一次", images());
    const postCause = new Error("原后置原因完整保留：压缩已采用，后续通知阶段失败。"),
      backend = await closed({
        compactionHooks: [
          {
            async onPreCompact() {},
            async onPostCompact() {
              throw postCause;
            },
          },
        ],
      });
    owned.push(backend);
    seed(backend);
    await backend.append();
    backend.modelResult();
    assert.equal((await backend.compact()).compacted, true);
    const p = await rpc(backend),
      adopted = await clientHarness({ owner: backend.session.id });
    owned.push(p, adopted);
    adopted.addUser("已采用现场");
    adopted.event("model/text-delta", { delta: "采用后的完整正文继续显示。" });
    adopted.event("turn/completed", { reply: "采用后的完整正文继续显示。" });
    p.controls.onNotification = (event) => adopted.wire(event);
    assert.ok((await p.call("session/attach", { sessionId: backend.session.id })).result);
    await adopted.settle();
    const postReason = backend.entry.compactionPostNotice.error;
    assert.ok(postReason.includes(postCause.message));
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
            return { url: "codant:s4c-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:s4c-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:s4c-terminal", shortCircuit: true };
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
      [100, 64, held, "compaction-hold-wide.txt"],
      [40, 96, held, "compaction-hold-narrow.txt"],
      [100, 48, adopted, "compaction-post-warning.txt"],
    ]) {
      const computed = layout.namespace.computeLayout({ columns, rows, hasMessages: true });
      const screen = view.namespace.fitScreenModel({
        layout: computed,
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: "memory-only-s4c",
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
        assert.ok(compact(frame).includes(compact("压缩前已显示完整正文，后续收尾失败也保留。")));
        assert.ok(compact(frame).includes(compact(reason)));
        assert.match(compact(frame), /未确认/);
        assert.match(compact(frame), /保留.*2/);
        assert.ok(compact(frame).includes("/resume"));
      } else {
        assert.ok(compact(frame).includes(compact("采用后的完整正文继续显示。")));
        assert.ok(compact(frame).includes(compact(postReason)));
        assert.ok(compact(frame).includes("压缩已采用"));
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
    for (const h of [...owned].reverse()) {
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
      "S4c render or owned resource settlement failed",
    );
  assert.equal(frames.length, 3);
  // Exactly these new fixed artifacts; never overwrite or clean up existing files.
  for (const item of frames) {
    assert.ok(
      [
        "compaction-hold-wide.txt",
        "compaction-hold-narrow.txt",
        "compaction-post-warning.txt",
      ].includes(item.name),
    );
    writeFileSync(new URL(item.name, frameFixture()), item.frame, { encoding: "utf8", flag: "wx" });
  }
});

// C3 uses the exact installed D package bytes; the old green renderer remains unchanged.
async function renderPostIdleFrame(ui, expectedWarning) {
  const runtimeBytes = new Map(),
    packageRoots = new Map();
  const installed = fileURLToPath(new URL("node_modules/", root));
  assert.equal(feedbackInkPackages.length, 38);
  for (const pkg of feedbackInkPackages) {
    assert.ok(pkg.relativeRoot.startsWith("node_modules/.pnpm/"));
    const folder = new URL(pkg.relativeRoot + "/", root),
      directory = fileURLToPath(folder),
      relative = path.relative(installed, directory),
      rootInfo = lstatSync(directory);
    assert.ok(relative !== ".." && !relative.startsWith(".." + path.sep));
    assert.equal(path.isAbsolute(relative), false);
    assert.ok(rootInfo.isDirectory() && !rootInfo.isSymbolicLink());
    assert.equal(realpathSync(directory), path.resolve(directory));
    assert.equal(packageRoots.has(pkg.name), false);
    packageRoots.set(pkg.name, folder.href);
    const entries = [],
      pending = [{ directory, relative: "" }];
    let bytes = 0;
    while (pending.length) {
      const current = pending.pop(),
        info = lstatSync(current.directory);
      assert.ok(info.isDirectory() && !info.isSymbolicLink());
      for (const item of readdirSync(current.directory, { withFileTypes: true })) {
        if (item.isSymbolicLink()) continue;
        const filename = path.join(current.directory, item.name),
          relative = path.join(current.relative, item.name),
          info = lstatSync(filename);
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          if (item.name !== "node_modules") {
            assert.ok(pending.length < 4096);
            pending.push({ directory: filename, relative });
          }
          continue;
        }
        if (
          !info.isFile() ||
          ![".js", ".cjs", ".mjs", ".json"].includes(path.extname(item.name).toLowerCase())
        )
          continue;
        assert.ok(entries.length < pkg.fileCount && info.size <= pkg.bytes - bytes);
        const raw = readFileSync(filename),
          url = pathToFileURL(filename).href;
        assert.equal(raw.length, info.size);
        assert.equal(runtimeBytes.has(url), false);
        runtimeBytes.set(url, raw);
        entries.push({
          path: relative.split(path.sep).join("/"),
          bytes: raw.length,
          sha256: hash(raw),
        });
        bytes += raw.length;
      }
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    assert.equal(entries.length, pkg.fileCount);
    assert.equal(bytes, pkg.bytes);
    assert.equal(
      hash(
        entries
          .map((entry) => entry.path + "\0" + entry.bytes + "\0" + entry.sha256 + "\n")
          .join(""),
      ),
      pkg.runtimeSHA256,
    );
    const metadata = runtimeBytes.get(new URL("package.json", folder).href);
    assert.ok(metadata);
    assert.equal(hash(metadata), pkg.metadataSHA256);
    const parsed = JSON.parse(metadata.toString("utf8"));
    assert.equal(parsed.name, pkg.name);
    assert.equal(parsed.version, pkg.version);
  }
  const json = (url) => {
    const raw = runtimeBytes.get(url);
    assert.ok(raw);
    return JSON.parse(raw.toString("utf8"));
  };
  const cli = JSON.parse(readFileSync(new URL("packages/cli/package.json", root), "utf8"));
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
  ]) {
    assert.equal(cli.dependencies[name], version);
    assert.equal(json(new URL("package.json", packageRoots.get(name)).href).version, version);
  }
  const inRuntime = (url) => runtimeBytes.has(url);
  const yoga = packageRoots.get("yoga-layout");
  assert.equal(json(yoga + "package.json").version, "3.2.1");
  const yogaRaw = runtimeBytes.get(yoga + "dist/binaries/yoga-wasm-base64-esm.js");
  assert.ok(yogaRaw);
  const yogaSource = yogaRaw.toString("utf8");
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
    throw new Error("Outside S4c Ink fixture: " + kind);
  };
  const key = Symbol.for("codant.ddd19.compaction-feedback");
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, key);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldEnv = new Map(
    ["DEV", "NODE_ENV", "NO_COLOR", "FORCE_COLOR"].map((name) => [name, process.env[name]]),
  );
  const bridge = 'const f=globalThis[Symbol.for("codant.ddd19.compaction-feedback")];';
  const virtual = new Map([
    [
      "codant:s4c-fs",
      bridge +
        "export function existsSync(){return f.deny('fs');}export function readFileSync(){return f.deny('fs');}export function readFile(){return f.deny('fs');}export function writeFile(){return f.deny('fs');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    ["codant:s4c-tty", "export function isatty(){return false;}export default {isatty};"],
    ["codant:s4c-terminal", bridge + "export default function(){return f.deny('terminal');}"],
  ]);
  const externals = new Map([
    ["react", new URL("index.js", packageRoots.get("react")).href],
    ["react/jsx-runtime", new URL("jsx-runtime.js", packageRoots.get("react")).href],
    ["ink", new URL("build/index.js", packageRoots.get("ink")).href],
    ["string-width", new URL("index.js", packageRoots.get("string-width")).href],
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
            return { url: "codant:s4c-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:s4c-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:s4c-terminal", shortCircuit: true };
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
        if (inRuntime(url)) {
          const loaded = nextLoad(url, context);
          assert.ok(
            loaded.format === undefined || ["module", "commonjs", "json"].includes(loaded.format),
            `Unexpected frozen C3 module format ${String(loaded.format).slice(0, 64)}: ${url.slice(0, 512)}`,
          );
          return { ...loaded, source: runtimeBytes.get(url) };
        }
        if (url.startsWith("node:")) return nextLoad(url, context);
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
    for (const [columns, rows, rendered, name] of [[100, 48, ui, "compaction-post-idle.txt"]]) {
      const computed = layout.namespace.computeLayout({ columns, rows, hasMessages: true });
      const screen = view.namespace.fitScreenModel({
        layout: computed,
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: "memory-only-s4c",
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
      const transcript = screen.transcript,
        hiddenMessageRows = transcript?.rows
          .slice(0, transcript.start)
          .filter((row) => row.anchor.messageId !== "intro").length;
      assert.ok(
        transcript &&
          transcript.rows
            .slice(0, transcript.start)
            .every((row) => row.anchor.messageId === "intro"),
        `Only intro rows may scroll off: start=${transcript?.start ?? -1}, capacity=${transcript?.capacity ?? -1}, total=${transcript?.rows.length ?? -1}, hiddenMessageRows=${hiddenMessageRows ?? -1}`,
      );
      assert.ok(frame.split("\n").length <= rows);
      assert.ok(frame.split("\n").every((line) => stringWidth.default(line) <= columns));
      assert.ok(Buffer.byteLength(frame) <= 16 * 1024);
      assert.equal(ui.state.busy, false);
      assert.equal(ui.state.phase, undefined);
      assert.ok(compact(frame).includes(compact("确认现场后仍保留完整正文。")));
      assert.ok(compact(frame).includes(compact(expectedWarning)));
      assert.ok(compact(frame).includes("压缩已采用"));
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
    for (const h of [...owned].reverse()) {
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
      "S4c render or owned resource settlement failed",
    );
  assert.equal(frames.length, 1);
  return frames[0].frame;
}

// C3-only transport: real API bytes enter the real client's decoder; no native socket/handshake.
function ownedClientPipe(p) {
  const socket = new EventEmitter(),
    frames = [];
  let dispatched = 0,
    batches = 0,
    observer;
  p.controls.onFrame = (frame) => {
    const value = JSON.parse(frame);
    if (value.id !== undefined && !value.id.startsWith("tui-")) return;
    assert.ok(frames.length < 16 && Buffer.byteLength(frame) <= 64 * 1024);
    frames.push(frame);
    observer?.received();
  };
  Object.assign(socket, {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    write(frame, callback) {
      const value = JSON.parse(frame);
      assert.equal(value.method, "session/attach");
      assert.ok(++dispatched <= 3 && Buffer.byteLength(frame) <= 64 * 1024);
      p.socket.emit("data", Buffer.from(frame));
      callback?.();
      return true;
    },
    destroy() {
      if (socket.destroyed) return;
      socket.destroyed = true;
      socket.emit("close");
    },
  });
  return {
    socket,
    frames,
    get batches() {
      return batches;
    },
    get dispatched() {
      return dispatched;
    },
    observe(count, signal) {
      assert.equal(observer, undefined, "Only one original C3 frame observation is active");
      assert.ok(count > 0 && count <= 2 && !socket.destroyed && !p.socket.destroyed);
      const gate = deferred();
      // A synchronous failure may precede the body reaching its await; retain the same rejection.
      gate.promise.catch(() => {});
      const active = {
        promise: gate.promise,
        dispatchedBefore: dispatched,
        confirmation: undefined,
        received() {
          if (frames.length >= count) finish({ ok: true });
        },
        watch(original) {
          assert.equal(active.confirming, undefined);
          const confirming = outcome(original);
          active.confirming = confirming;
          void confirming.then((result) => {
            active.confirmation = result;
            if (!result.ok) finish(result);
            else if (result.value === false)
              finish({
                ok: false,
                error: new Error("Original C3 confirmation returned false before its frames", {
                  cause: result,
                }),
              });
          });
          return confirming;
        },
      };
      const onClientClose = () =>
        finish({
          ok: false,
          error: new Error("Original C3 client transport closed before frames"),
        });
      const onApiClose = () =>
        finish({ ok: false, error: new Error("Original C3 API transport closed before frames") });
      const onError = (error) => finish({ ok: false, error });
      const onAbort = () => finish({ ok: false, error: signal.reason });
      function finish(result) {
        if (observer !== active) return;
        observer = undefined;
        socket.off("close", onClientClose);
        socket.off("error", onError);
        p.socket.off("close", onApiClose);
        p.socket.off("error", onError);
        signal.removeEventListener("abort", onAbort);
        if (result.ok) gate.resolve();
        else gate.reject(result.error);
      }
      observer = active;
      socket.once("close", onClientClose);
      socket.prependOnceListener("error", onError);
      p.socket.once("close", onApiClose);
      p.socket.prependOnceListener("error", onError);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      else active.received();
      return active;
    },
    deliver(count = frames.length) {
      assert.ok(!socket.destroyed && count > 0 && count <= frames.length && ++batches <= 8);
      const bytes = Buffer.from(frames.splice(0, count).join(""));
      assert.ok(bytes.length <= 128 * 1024);
      socket.emit("data", bytes);
    },
    close() {
      p.controls.onFrame = undefined;
      socket.destroy();
      assert.equal(observer, undefined);
      frames.length = 0;
    },
  };
}

async function awaitOwnedFrames(ui, pipe, count, observation) {
  // Observe actual API output before dispatching it into the decoder that completes confirmation.
  try {
    await observation.promise;
  } catch (error) {
    const result = observation.confirmation;
    const phase = result === undefined ? "pending" : result.ok ? "fulfilled" : "rejected";
    throw new AggregateError(
      [error],
      `Original C3 frame observation: ${pipe.dispatched - observation.dispatchedBefore} dispatched, ${pipe.frames.length} frames, confirmation ${phase}`,
      { cause: result ?? error },
    );
  }
  await ui.settle();
  assert.equal(
    pipe.frames.length,
    count,
    "Only the real queued ACK and original notice are expected",
  );
  const packet = pipe.frames.map((frame) => JSON.parse(frame));
  assert.equal(packet[0].result.sessionId, ui.ports.owner);
  assert.equal(packet[1].method, "session/event");
  return packet;
}

test("DDD19 S4c follow-up: actual synchronous attachment keeps original notices from blocking confirmed idle", async (ctx) => {
  const continuation = process.env.CODANT_C3_CONTINUE;
  assert.ok(
    continuation === undefined || continuation === "after-finally",
    "CODANT_C3_CONTINUE must be absent or exactly after-finally",
  );
  const kinds =
    continuation === undefined
      ? ["same-batch", "split-batch", "after-finally", "busy", "unknown-hold"]
      : ["after-finally", "busy", "unknown-hold"];
  let frame;
  for (const kind of kinds) {
    let posts = 0,
      physical,
      failure;
    const ownedRPCs = [];
    const work = deferred(),
      cause = new Error("后置原原因完整保留：采用成功，通知未确认。");
    const h = await closed({
      apiOwnedClose: true,
      compactionHooks: [
        {
          async onPreCompact() {},
          async onPostCompact() {
            posts++;
            throw cause;
          },
        },
      ],
    });
    let p, pipe, ui;
    try {
      seed(h);
      await h.append();
      h.modelResult();
      assert.equal((await h.compact()).compacted, true);
      const notice = h.entry.compactionPostNotice;
      assert.ok(notice && h.state.compactEvents.includes(notice));
      if (kind === "busy") {
        h.state.plans.push(async () => {
          await work.promise;
          return { reply: "Owned worker settled" };
        });
        physical = outcome(h.send("有限在途工作"));
        for (let n = 0; n < 240 && h.state.runningWorkers === 0; n++) await Promise.resolve();
        assert.equal(h.state.runningWorkers, 1);
        assert.equal(h.manager.status(h.session.id).busy, true);
      }
      p = await rpc(h);
      pipe = ownedClientPipe(p);
      ui = await clientHarness({ owner: h.session.id, socket: pipe.socket });
      await ui.openSocket();
      ui.addUser("实际同步确认现场");
      ui.event("model/text-delta", { delta: "确认现场后仍保留完整正文。" });
      ui.event("turn/completed", { reply: "确认现场后仍保留完整正文。" });
      ui.ports.sendPlans.push(
        async () => reply("文本原FIFO确认"),
        async () => reply("图片原FIFO确认"),
      );
      const observation = pipe.observe(2, ctx.signal);
      let confirming;
      if (kind === "unknown-hold") {
        const gate = ui.pendingCompact(),
          compacting = ui.compact();
        gate.reject(new ui.TuiRpcError(-32022, "原请求收尾仍未确认"));
        await compacting;
        confirming = ui.client.sessionAttach(h.session.id, (state) =>
          assert.equal(state.status, "idle"),
        );
      } else {
        ui.ports.resumePlans.push(async (id) => {
          if (kind === "busy") return { sessionId: id }; // Other RPC port, actual attach status remains Manager-owned.
          const restored = await p.call("session/resume", { sessionId: id, cwd: workspaceRoot });
          assert.ok(restored.result);
          return restored.result;
        });
        confirming = ui.resume(h.session.id);
      }
      ownedRPCs.push(observation.watch(confirming));
      await ui.submit("同步确认后的文本");
      await ui.submit("同步确认后的图片", images());
      assert.equal(ui.ports.sends.length, 0);
      const packet = await awaitOwnedFrames(ui, pipe, 2, observation);
      assert.equal(packet[0].result.status, kind === "busy" ? "busy" : "idle");
      assert.deepEqual(packet[1].params, plain(p.toWire(notice)));
      assert.equal(packet[1].params.seq, notice.seq);
      if (kind === "same-batch" || kind === "busy" || kind === "unknown-hold") pipe.deliver(2);
      else {
        pipe.deliver(1);
        if (kind === "after-finally") {
          await confirming;
          await ui.settle();
          assert.equal(ui.state.busy, false);
          assert.equal(ui.ports.sends.length, 2);
        }
        pipe.deliver(1);
      }
      await confirming;
      await ui.settle();
      assert.equal(systemTexts(ui).filter((text) => text === packet[1].params.error).length, 1);
      if (kind === "busy" || kind === "unknown-hold") {
        assert.equal(ui.ports.sends.length, 0, "Busy or unconfirmed hold still blocks both inputs");
        if (kind === "busy") {
          assert.equal(ui.state.busy, true);
          work.resolve();
          assert.equal((await physical).ok, true);
          await ui.settle();
          assert.ok(pipe.frames.length > 0, "Actual Operations completion emits an idle state");
          pipe.deliver();
          await ui.settle();
          assert.equal(ui.ports.sends.length, 2);
        } else
          assert.equal(
            ui.ports.resumes.length,
            0,
            "Notice and attach alone never confirm the hold",
          );
      } else {
        assert.equal(ui.state.busy, false);
        assert.equal(ui.state.phase, undefined);
        assert.deepEqual(
          ui.ports.sends.map((x) => x.text),
          ["同步确认后的文本", "同步确认后的图片"],
        );
        assert.deepEqual(ui.ports.sends[1].images, images());
        const repeatedObservation = pipe.observe(2, ctx.signal);
        const repeated = ui.client.sessionAttach(h.session.id, () => {});
        ownedRPCs.push(repeatedObservation.watch(repeated));
        await awaitOwnedFrames(ui, pipe, 2, repeatedObservation);
        pipe.deliver(2);
        await repeated;
        await ui.settle();
        assert.equal(systemTexts(ui).filter((text) => text === packet[1].params.error).length, 1);
        assert.equal(ui.state.busy, false);
        if (kind === "after-finally") frame = await renderPostIdleFrame(ui, packet[1].params.error);
      }
      assert.equal(posts, 1);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.references().length, 1);
      assert.equal(h.entry.compactionPostNotice, notice);
    } catch (error) {
      failure = error;
    } finally {
      // Start every original transport/UI close before joining accepted confirmation promises.
      const cleanupFailures = [];
      work.resolve();
      const closing = [() => ui?.close(), () => pipe?.close(), () => p?.close()].map((release) => {
        try {
          return Promise.resolve(release());
        } catch (error) {
          return Promise.reject(error);
        }
      });
      for (const result of await Promise.allSettled(closing))
        if (result.status === "rejected") cleanupFailures.push(result.reason);
      if (physical) {
        const result = await physical;
        if (!result.ok) cleanupFailures.push(result.error);
      }
      for (const result of await Promise.all(ownedRPCs)) {
        if (!result.ok) cleanupFailures.push(result.error);
        else if (result.value === false)
          cleanupFailures.push(
            new Error("Original C3 confirmation completed with false", { cause: result }),
          );
      }
      try {
        await h.close(); // The same Manager stop/drain must precede audit and SQLite disposal.
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (!failure && cleanupFailures.length === 0) {
        try {
          assert.equal(posts, 1);
          assert.equal(h.state.modelCalls, 1);
          assert.equal(h.references().length, 1);
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      if (failure || cleanupFailures.length) {
        const aggregate = new AggregateError(
          [...(failure ? [failure] : []), ...cleanupFailures],
          `Owned C3 ${kind} case failed or resource settlement failed`,
        );
        try {
          const marker = "C3 original failure:\n",
            suffix = "\n[C3 diagnostic truncated]";
          let diagnostic =
            marker +
            inspect(aggregate, {
              customInspect: false,
              getters: false,
              colors: false,
              depth: 6,
              maxArrayLength: 16,
              maxStringLength: 1024,
            });
          if (Buffer.byteLength(diagnostic) > 8 * 1024) {
            const bytes = Buffer.from(diagnostic);
            let end = 8 * 1024 - Buffer.byteLength(suffix);
            while ((bytes[end] & 0xc0) === 0x80) end--;
            diagnostic = bytes.subarray(0, end).toString("utf8") + suffix;
          }
          ctx.diagnostic(diagnostic);
        } catch {
          // Diagnostic failure must never replace the original aggregate or its children.
        }
        throw aggregate;
      }
    }
  }
  assert.ok(frame && Buffer.byteLength(frame) <= 16 * 1024);
  writeFileSync(new URL("compaction-post-idle.txt", frameFixture()), frame, {
    encoding: "utf8",
    flag: "wx",
  });
});
