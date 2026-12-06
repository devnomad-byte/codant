// DDD19 S6a only: three finite NEW groups; author/root FULL same-SHA gates before FIRST.
// Real Manager/Worker/HookAction/HookEngine/Bus/Lease and history/view/audit consumers.
// Policy, sandbox, model, registry, project discovery and catalog ports are owned memory.
// No native command, endpoint, tool, user config, filesystem mutation or business cleanup.
// S6b and native sandbox/daemon/IPC/TTY/Node22 are outside this stage.
import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual, promisify, getSystemErrorMap, types } from "node:util";
import * as path from "node:path";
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
const core = new URL("../../packages/core/src/", import.meta.url);
const coreRequire = createRequire(new URL("../../packages/core/package.json", import.meta.url));
const packagePins = JSON.parse(
  readFileSync(new URL("./fixtures/compact-command-packages.json", import.meta.url), "utf8"),
);
for (const pinned of packagePins) {
  const entry = coreRequire.resolve(pinned.specifier);
  const root = new URL(pinned.entryDirectoryToRoot + "/", new URL("./", pathToFileURL(entry)));
  const metadata = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.equal(metadata.name, pinned.name);
  assert.equal(metadata.version, pinned.version);
  for (const [relative, expected] of Object.entries(pinned.files))
    assert.equal(
      hash(readFileSync(new URL(relative, root))),
      expected,
      pinned.name + "/" + relative,
    );
}
const productHashes = JSON.parse(
  readFileSync(new URL("./fixtures/compact-command-sources.json", import.meta.url), "utf8"),
);
const code = new Map();
for (const [name, expected] of Object.entries(productHashes)) {
  const url = new URL(name, core),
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
const zodRoot = new URL("./", pathToFileURL(coreRequire.resolve("zod/package.json"))).href;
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

const fixtures = new Set(),
  retained = new Set(),
  expectedUnknown = new Map();
async function closed(options = {}) {
  for (const graph of fixtures) if (!graph.verified && !graph.expected) retained.add(graph);
  assert.equal(retained.size, 0, "Unexpected original fixture graph retained");
  for (const proof of expectedUnknown.values()) proof.verify();
  let sessionId = options.history?.id,
    rawPath,
    metadataDir,
    Lease,
    bus,
    hooks;
  const ownedOperations = new Map(),
    expectedFailures = new Map(),
    gates = new Set(),
    drains = new Map();
  const graph = { options, jobs: ownedOperations, expectedFailures, gates, verified: false };
  fixtures.add(graph);
  const state = {
    files: new Map(options.history?.files ?? []),
    directories: new Set(options.history?.directories ?? [dir]),
    allowed: new Set(),
    handles: new Set(),
    events: [],
    faults: [],
    inode: options.history?.inode ?? 9_007_199_254_740_993n,
    clock: options.history?.clock ?? 1_000_000n,
    now: 21,
    uuids: options.history?.uuids ?? 0,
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
    runningCommands: 0,
    diffCalls: 0,
    compactEvents: [],
    onIO: undefined,
    viewWrites: 0,
    checkpointCalls: [],
    traceCalls: [],
    adoptedCallbacks: 0,
    legacyCount: 0,
    commandPlans: [],
    commands: [],
    policyReads: [],
    streamRequests: [],
    streamCalls: 0,
    telemetry: [],
    hookLogs: [],
    emittedHooks: [],
    approvals: [],
  };
  graph.state = state;
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD19 S6a owned memory fixture");
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const optionalFailures = new Set(),
    existingAppendProbes = new Map(),
    missingSegmentProbes = new Map();
  const directoryFacts = new Map(options.history?.directoryFacts ?? []);
  const uuidPattern = "00000000-0000-4000-8000-[0-9a-f]{12}";
  const ownedPath = (name) => {
    assert.equal(typeof name, "string");
    assert.equal(path.resolve(name), name);
    if (name !== workspaceRoot && name !== dir && !name.startsWith(dir + path.sep)) outside();
    return name;
  };
  const missing = (name, syscall = "lstat") => {
    const error = Object.assign(new Error("Owned entry missing"), {
      code: "ENOENT",
      path: name,
      syscall,
    });
    // Only optional original history layout probes, never arbitrary errors below the root.
    const rel = path.relative(dir, name).split(path.sep).join("/");
    const id = sessionId?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      (syscall === "lstat" || syscall === "realpath") &&
      (name === dir ||
        (id !== undefined &&
          new RegExp(
            "^(?:\\.writes(?:/" +
              id +
              ")?|\\.segments(?:/" +
              id +
              "(?:\\.arc-[1-9]\\d*)?(?:/index\\.jsonl|/\\.writes(?:/(?:index|[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2}))?)?)?)$",
          ).test(rel)))
    )
      optionalFailures.add(error);
    if (syscall === "lstat" && id !== undefined) {
      const batch = new RegExp(
        "^(?:\\.writes/" +
          id +
          "|\\.segments/" +
          id +
          "(?:\\.arc-[1-9]\\d*)?/\\.writes/(?:index|[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2}))/" +
          uuidPattern +
          "\\.(?:json|done)$",
      ).test(rel);
      const issued = /00000000-0000-4000-8000-([0-9a-f]{12})\.(?:json|done)$/u.exec(rel);
      const serial = issued === null ? 0 : parseInt(issued[1], 16);
      if (batch && serial > 0 && serial <= state.uuids) optionalFailures.add(error);
    }
    if ((syscall === "lstat" || syscall === "open") && sessionId !== undefined && name === rawPath)
      optionalFailures.add(error);
    if (
      syscall === "open" &&
      id !== undefined &&
      new RegExp("^\\.segments/" + id + "(?:\\.arc-[1-9]\\d*)?/index\\.jsonl$").test(rel)
    )
      optionalFailures.add(error);
    return error;
  };
  const checkName = (name) => {
    ownedPath(name);
    if (state.allowed.has(name)) return;
    const rel = path.relative(dir, name).split(path.sep).join("/");
    const id = sessionId;
    if (id === undefined) return outside();
    const base = id + "(?:\\.arc-[1-9]\\d*)?";
    const batch = "(?:" + uuidPattern + ")\\.(?:json|done)";
    if (
      new RegExp(
        "^(?:" +
          base +
          "\\.jsonl|views/" +
          id +
          "\\." +
          uuidPattern +
          "\\.json|\\.writes/" +
          id +
          "/" +
          batch +
          "|\\.segments/" +
          base +
          "/(?:index|[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2})\\.jsonl|\\.segments/" +
          base +
          "/\\.writes/(?:index|[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2})/" +
          batch +
          ")$",
      ).test(rel)
    ) {
      state.allowed.add(name);
      return;
    }
    return outside();
  };
  const put = (name, bytes, extra = {}) => {
    checkName(name);
    assert.ok(!state.files.has(name) && state.files.size < 256);
    const value = Buffer.from(bytes);
    assert.ok(value.length <= 512 * 1024);
    state.files.set(name, {
      bytes: value,
      dev: 1n,
      ino: ++state.inode,
      mtimeNs: ++state.clock,
      ctimeNs: state.clock,
      ...extra,
    });
  };
  const info = (cell, bigint = false, directory = false) => {
    const number = (n) => (bigint ? n : Number(n));
    return {
      dev: number(cell.dev),
      ino: number(cell.ino),
      size: number(BigInt(cell.bytes?.length ?? 0)),
      uid: number(7000n),
      gid: number(7000n),
      nlink: number(1n),
      mode: number(BigInt(directory ? 0o40700 : 0o100600)),
      mtimeNs: cell.mtimeNs,
      ctimeNs: cell.ctimeNs,
      mtimeMs: bigint ? cell.mtimeNs / 1_000_000n : Number(cell.mtimeNs) / 1_000_000,
      ctimeMs: bigint ? cell.ctimeNs / 1_000_000n : Number(cell.ctimeNs) / 1_000_000,
      isFile: () => !directory,
      isDirectory: () => directory,
      isSymbolicLink: () => false,
    };
  };
  const directory = (name) => {
    if (!directoryFacts.has(name))
      directoryFacts.set(name, {
        dev: 1n,
        ino: ++state.inode,
        mtimeNs: ++state.clock,
        ctimeNs: state.clock,
      });
    return directoryFacts.get(name);
  };
  directory(workspaceRoot);
  const facts = (name, options) => {
    ownedPath(name);
    if (name === workspaceRoot || state.directories.has(name))
      return info(directory(name), options?.bigint, true);
    const cell = state.files.get(name);
    if (!cell) throw missing(name);
    return info(cell, options?.bigint);
  };
  const fault = (which, op, options = {}) => {
    const error =
      options.error ?? Object.assign(new Error("Owned IO " + which + "." + op), { code: "EIO" });
    state.faults.push({
      which,
      op,
      remaining: options.remaining ?? 1,
      skip: options.skip ?? 0,
      ...options,
      error,
    });
    return error;
  };
  const hit = (which, op) => {
    const rule = state.faults.find(
      (item) => item.which === which && item.op === op && item.remaining > 0,
    );
    if (!rule) return undefined;
    if (rule.skip > 0) {
      rule.skip--;
      return undefined;
    }
    rule.remaining--;
    return rule;
  };
  const memoryFS = {
    stat: async (name, options) => facts(name, options),
    lstat: async (name, options) => facts(name, options),
    mkdir: async (name, options) => {
      ownedPath(name);
      assert.equal(options?.recursive, true);
      const rel = path.relative(dir, name).split(path.sep).join("/");
      if (
        name !== dir &&
        !/^(?:views|\.writes(?:\/chat-[^/]+)?|\.segments(?:\/chat-[^/]+(?:\/\.writes(?:\/(?:index|[0-9-]+))?)?)?)$/.test(
          rel,
        )
      )
        return outside();
      const parts = [];
      for (let at = name; at !== dir; at = path.dirname(at)) parts.push(at);
      for (const at of [dir, ...parts.reverse()]) {
        state.directories.add(at);
        directory(at);
      }
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      ownedPath(name);
      if (name !== workspaceRoot && !state.directories.has(name) && !state.files.has(name))
        throw missing(name, "realpath");
      return name;
    },
    readdir: async (name) => {
      ownedPath(name);
      if (!state.directories.has(name)) throw missing(name, "readdir");
      return [...new Set([...state.files.keys(), ...state.directories])]
        .filter((entry) => entry !== name && path.dirname(entry) === name)
        .map((entry) => path.basename(entry));
    },
    open: async (name, flags, mode) => {
      checkName(name);
      assert.ok(mode === 0o600 || (flags === "r" && mode === undefined));
      assert.ok(["r", "wx", "wx+", "ax+", "a", existingAppend].includes(flags));
      const which =
        path.dirname(name) === viewsDir
          ? "view"
          : name.endsWith(".done")
            ? "done"
            : name.includes(path.sep + ".writes" + path.sep)
              ? "intent"
              : "raw";
      state.events.push({ op: "open", name, which, flags });
      await state.onIO?.({ op: "open", name, which, flags });
      const opening = hit(which, "open");
      if (opening) throw opening.error;
      let cell = state.files.get(name);
      if (flags === "wx" || flags === "wx+" || flags === "ax+") {
        if (cell) {
          const reason = Object.assign(new Error("Owned entry exists"), {
            code: "EEXIST",
            path: name,
          });
          if (
            flags === "ax+" &&
            (name === rawPath || name.startsWith(path.join(dir, ".segments") + path.sep))
          )
            existingAppendProbes.set(reason, { name, cell });
          throw reason;
        }
        put(name, "");
        cell = state.files.get(name);
        if (flags === "ax+")
          for (const [reason, probe] of missingSegmentProbes)
            if (probe === name) optionalFailures.add(reason);
      } else if (flags === "a" && !cell) {
        put(name, "");
        cell = state.files.get(name);
      } else if (!cell) {
        const reason = missing(name, "open");
        const id = sessionId?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (
          flags === "r" &&
          id !== undefined &&
          new RegExp("^\\.segments/" + id + "/[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2}\\.jsonl$").test(
            path.relative(dir, name).split(path.sep).join("/"),
          )
        )
          missingSegmentProbes.set(reason, name);
        throw reason;
      }
      if (flags === existingAppend) {
        for (const [reason, probe] of existingAppendProbes)
          if (probe.name === name && probe.cell === cell) optionalFailures.add(reason);
      }
      let ended = false,
        closing,
        position =
          flags === "a" || flags === "ax+" || flags === existingAppend ? cell.bytes.length : 0;
      const live = () => {
        assert.equal(ended, false);
        assert.equal(state.files.get(name), cell);
      };
      const change = (bytes, at) => {
        assert.ok(at >= 0 && at + bytes.length <= 512 * 1024);
        const result = Buffer.alloc(Math.max(cell.bytes.length, at + bytes.length));
        cell.bytes.copy(result);
        bytes.copy(result, at);
        cell.bytes = result;
        cell.mtimeNs = cell.ctimeNs = ++state.clock;
      };
      const handle = {
        name,
        which,
        get closed() {
          return ended;
        },
        stat: async (options) => {
          live();
          return info(cell, options?.bigint);
        },
        read: async (buffer, offset, length, at) => {
          live();
          assert.ok(Buffer.isBuffer(buffer) && length <= 1024 * 1024 && at >= 0);
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          await state.onIO?.({ op: "read", which, name, position: at, length });
          const count = Math.max(0, Math.min(length, cell.bytes.length - at));
          cell.bytes.copy(buffer, offset, at, at + count);
          state.events.push({ op: "read", which, position: at, length, count });
          return { bytesRead: count, buffer };
        },
        writeFile: async (bytes, encoding) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes) || (typeof bytes === "string" && encoding === "utf8"));
          const chunk = Buffer.from(bytes),
            rule = hit(which, "write"),
            count = rule ? (rule.partial ?? 0) : chunk.length;
          change(chunk.subarray(0, count), position);
          position += count;
          if (which === "view") state.viewWrites++;
          state.events.push({ op: "write", which, name, count });
          await state.onIO?.({ op: "write", which, name });
          if (rule) throw rule.error;
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          state.onAppend?.(which);
          const rule = hit(which, "append"),
            count = rule ? (rule.partial ?? 0) : bytes.length;
          change(bytes.subarray(0, count), cell.bytes.length);
          state.events.push({ op: "append", which, name, count });
          await state.onIO?.({ op: "append", which, name, count });
          if (rule) throw rule.error;
        },
        sync: async () => {
          live();
          state.events.push({ op: "sync", which, name });
          await state.onIO?.({ op: "sync", which, name });
          const rule = hit(which, "sync");
          if (rule) throw rule.error;
        },
        close: () => {
          if (closing !== undefined) return closing;
          closing = Promise.resolve().then(async () => {
            live();
            state.events.push({ op: "close", which, name });
            await state.onIO?.({ op: "close", which, name });
            const rule = hit(which, "close");
            if (rule) throw rule.error;
            ended = true;
            state.handles.delete(handle);
          });
          return closing;
        },
      };
      watch(handle, ["stat", "read", "writeFile", "appendFile", "sync", "close"]);
      state.handles.add(handle);
      return handle;
    },
    readFile: async (name, encoding) => {
      assert.equal(name, path.join(workspaceRoot, "codant.toml"));
      assert.equal(encoding, "utf8");
      return '[castes]\nworker = "fixture"\n';
    },
    copyFile: outside,
    opendir: outside,
    readlink: outside,
    access: outside,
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
  const own = (original, label = "original operation") => {
    assert.ok(original && typeof original.then === "function");
    if (ownedOperations.has(original)) return original;
    assert.ok(ownedOperations.size < 16384);
    const row = { original, label, status: "pending", value: undefined, reason: undefined };
    const observerRow = { label: label + " observer", status: "pending" };
    ownedOperations.set(original, row);
    const observer = original.then(
      (value) => {
        row.status = "fulfilled";
        row.value = value;
        observerRow.status = "fulfilled";
      },
      (reason) => {
        row.status = "rejected";
        row.reason = reason;
        observerRow.status = "fulfilled";
      },
    );
    row.observer = observer;
    observerRow.original = observer;
    ownedOperations.set(observer, observerRow);
    return original;
  };
  const watch = (object, names) => {
    for (const name of names) {
      const actual = object[name];
      object[name] = function (...args) {
        const original = own(actual.apply(this, args), "original " + name);
        if (name === "drain") drains.set(object, original);
        return original;
      };
    }
    return object;
  };
  const acknowledge = (reason) => {
    for (const [original, row] of ownedOperations)
      if (row.status === "rejected" && contains(reason, row.reason))
        expectedFailures.set(original, row.reason);
  };
  const inspect = (physical = new Set()) => {
    const unconfirmed = [];
    for (const [original, row] of ownedOperations) {
      if (physical.has(original)) {
        assert.equal(row.status, "pending");
        continue;
      }
      assert.notEqual(row.status, "pending", row.label);
      if (row.status === "rejected") {
        if (!expectedFailures.has(original)) unconfirmed.push(row.reason);
        else assert.equal(expectedFailures.get(original), row.reason, row.label);
      }
    }
    if (unconfirmed.length > 0)
      throw new AggregateError(unconfirmed, "Unconfirmed original operations", {
        cause: unconfirmed[0],
      });
    assert.equal(gates.size, 0);
    assert.equal(state.runningModels, 0);
    assert.equal(state.runningCommands, 0);
    assert.equal(state.outside, 0);
    assert.equal(state.danger, 0);
  };
  const readiness = new Map();
  const reached = (kind) => {
    const ready = readiness.get(kind);
    if (ready !== undefined) {
      ready.reached = true;
      ready.resolve();
    }
  };
  const waitAt = (kind, originalWork) => {
    assert.equal(readiness.has(kind), false);
    let resolve;
    const ready = {
      reached: kind === "command" ? state.commands.length > 0 : state.policyReads.length > 0,
    };
    const original = own(
      new Promise((done) => {
        resolve = done;
      }),
      "actual " + kind + " readiness",
    );
    ready.resolve = resolve;
    readiness.set(kind, ready);
    if (ready.reached) resolve();
    const early = own(
      originalWork.then(
        (result) => {
          if (!ready.reached) {
            if (result?.ok === false) throw result.error;
            throw new Error("Original work returned before " + kind);
          }
        },
        (reason) => {
          if (!ready.reached) throw reason;
        },
      ),
      "original work early-return observer",
    );
    return own(Promise.race([original, early]), "actual readiness or original work");
  };
  const gate = () => {
    assert.ok(gates.size < 4);
    let resolve;
    const wait = own(
      new Promise((done) => {
        resolve = done;
      }),
      "original body gate",
    );
    const value = {
      wait,
      release() {
        assert.equal(gates.delete(value), true);
        resolve();
      },
    };
    gates.add(value);
    return value;
  };
  class MemoryPolicy {
    async loadRules(filename) {
      assert.equal(filename, path.join(dir, "execpolicy.rules"));
      state.policyReads.push(filename);
      reached("policy");
      if (options.beforePolicy) await own(options.beforePolicy(), "original beforePolicy");
    }
    checkCommand = outside; // This fixture submits only the exact safe memory argv below.
    checkArgv(command, mode) {
      assert.deepEqual([...command].slice(0, 1), ["memory-only-compact"]);
      assert.ok(["full", "confirm", "auto"].includes(mode));
      return { decision: "allowed", requiresApproval: false, reason: "owned memory policy" };
    }
  }
  class MemorySandbox {
    constructor(input) {
      assert.equal(input.workspaceRoot, workspaceRoot);
    }
    workspaceRoot = workspaceRoot;
    availability() {
      return { available: false, reason: "Finite RAM execution port" };
    }
    dispose() {
      state.events.push({ op: "sandbox-stop" });
    }
    assertSettled() {
      assert.equal(state.runningCommands, 0);
    }
    drain() {
      this.assertSettled();
      return Promise.resolve();
    }
    async execute(command, input) {
      assert.ok(state.commands.length < 16);
      assert.ok(Array.isArray(command) && command.length === 2);
      assert.equal(command[0], "memory-only-compact");
      assert.ok(["pre", "post", "later"].includes(command[1]));
      assert.equal(input.mode, "workspace-write");
      assert.equal(input.cwd, workspaceRoot);
      assert.equal(input.maxOutputBytes, 65536);
      assert.ok(input.timeoutMs > 0 && input.timeoutMs <= 120000);
      assert.equal(input.proxyEnv, undefined);
      input.beforeSpawn();
      const payload = JSON.parse(input.hookInput.stdin);
      assert.equal(payload.session_id, sessionId);
      assert.equal(payload.cwd, workspaceRoot);
      assert.equal(payload.hook_event_name, input.hookInput.event);
      assert.ok(Buffer.byteLength(input.hookInput.stdin) <= 65536);
      assert.ok(!JSON.stringify(payload).includes(bound.apiKey));
      assert.ok(
        !Object.keys(payload).some((key) => /^(history|summary|instructions|messages)$/u.test(key)),
      );
      const taskId = entry.session.taskId,
        generation = entry.session.generation;
      bus.assertExecution(taskId, entry.scout.id, generation);
      const active = bus.executionSnapshot(taskId).execution?.activeAction;
      assert.equal(active?.kind, "hook");
      assert.deepEqual(plain(active.resources), [{ kind: "global" }]);
      const captured = {
        command: [...command],
        payload: plain(payload),
        taskId,
        generation,
        action: plain(active),
      };
      state.commands.push(captured);
      reached("command");
      state.telemetry.push("command:" + command[1]);
      const plan = state.commandPlans.shift();
      assert.equal(typeof plan, "function");
      state.runningCommands++;
      let result;
      try {
        result = await own(plan(captured, input), "original RAM command plan");
      } finally {
        state.runningCommands--;
      }
      assert.ok(
        Buffer.byteLength(result.stdout ?? "") + Buffer.byteLength(result.stderr ?? "") <= 65536,
      );
      return {
        denied: false,
        assemblyFailure: false,
        timedOut: false,
        stdout: "",
        stderr: "",
        ...result,
      };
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
    readTarget: async (alias) => {
      assert.equal(alias, "fixture");
      return Object.freeze({
        version: 1,
        configSource: path.join(dir, "config.toml"),
        alias: bound.alias,
        provider: bound.provider,
        model: bound.model,
        wire: bound.wire,
        baseUrl: bound.baseUrl,
        capabilities: [],
        contextWindow: bound.contextWindow,
        maxOutputTokens: bound.maxOutputTokens,
        contextBudget: { source: "configured", serviceVerified: false },
        fingerprint: hash("owned unchanged fixture model"),
      });
    },
    resolveWebSearch: async () => ({ mode: "none" }),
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
            return await own(plan(request), "original RAM model plan");
          } finally {
            state.runningModels--;
          }
        },
        stream: async function* (actualBound, request) {
          assert.equal(actualBound, bound);
          request.signal.throwIfAborted();
          assert.deepEqual(plain(request.tools), []);
          assert.ok(state.streamCalls < 4);
          state.streamCalls++;
          state.streamRequests.push(plain({ ...request, signal: undefined }));
          yield { kind: "text-delta", text: "有限内存普通回答" };
          request.signal.throwIfAborted();
          yield { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
          yield { kind: "finish", reason: "stop" };
        },
      };
    },
  };
  watch(memoryFS, ["stat", "lstat", "mkdir", "realpath", "readdir", "open", "readFile"]);
  watch(MemoryPolicy.prototype, ["loadRules"]);
  watch(MemorySandbox.prototype, ["execute", "drain"]);
  watch(modelClient, ["bind", "readTarget", "resolveWebSearch", "readProjectDocConfig"]);
  const actualAdapter = modelClient.adapterFor;
  modelClient.adapterFor = (...args) => {
    const adapter = actualAdapter(...args);
    watch(adapter, ["complete"]);
    const stream = adapter.stream;
    adapter.stream = (...input) => {
      const iterator = stream(...input);
      watch(iterator, ["next", "return", "throw"]);
      return iterator;
    };
    return adapter;
  };
  const context = createContext(
    {
      URL,
      TextDecoder,
      AbortController,
      AbortSignal,
      structuredClone,
      queueMicrotask,
      TextEncoder,
      Date: MemoryDate,
      Buffer,
      process: new Proxy(
        {},
        {
          get(_t, key) {
            if (key === "env") return Object.freeze({ CODANT_DATA_DIR: dir });
            if (key === "platform") return process.platform;
            if (key === "arch") return process.arch;
            if (key === "versions") return Object.freeze({ node: process.versions.node });
            return outside();
          },
        },
      ),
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
        realpathSync: (name) => {
          assert.equal(name, workspaceRoot);
          return name;
        },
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
        SseReader: function () {
          outside();
        },
        streamReadFailure: outside,
      },
    ],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(state.uuids < 256);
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
        SessionHistoryReader: Object.assign(
          function () {
            outside();
          },
          { open: outside },
        ),
      },
    ],
    [
      new URL("bus/task-store-query.ts", core).href,
      { signalsFromStore: outside, taskTreeFromStore: outside, taskListFromStore: outside },
    ],
  ]);
  const replace = (name, exports) => replacements.set(new URL(name + ".ts", core).href, exports);
  replace("bus/task-bootstrap", { preparePersistentBus: outside });
  replace("model/config", {
    loadProjectConfig: async (filename) => {
      assert.equal(filename, path.join(workspaceRoot, "codant.toml"));
      return { castes: { worker: "fixture" } };
    },
  });
  replace("sandbox/policy-manager", { ExecPolicyManager: MemoryPolicy });
  replace("sandbox/manager", { SandboxManager: MemorySandbox });
  replace("skills/index", {
    buildSkillIndexSection: outside,
    buildSkillInjections: outside,
    discoverSkills: outside,
    matchSkills: outside,
  });
  replace("ant/git-info", {
    collectGitInfo: async (requested) => {
      assert.equal(requested.workspaceRoot, workspaceRoot);
      assert.equal(path.resolve(requested.workspaceRoot), requested.workspaceRoot);
      assert.equal(typeof requested.sandbox, "function");
      assert.equal(typeof requested.assertCurrent, "function");
      requested.signal?.throwIfAborted();
      requested.assertCurrent();
      await Promise.resolve();
      requested.assertCurrent();
      requested.signal?.throwIfAborted();
      return undefined;
    },
    gitContextLine: outside,
  });
  replace("ant/delegate", {
    DelegateCancellationReceipt: function () {
      outside();
    },
    delegateToolSpecs: outside,
    executeDelegateTool: outside,
  });
  replace("ant/file-action", { executeFileActionResult: outside });
  replace("ant/command-action", { executeCommandActionResult: outside });
  replace("ant/mcp-action", { executeMcpActionResult: outside, preflightMcpAction: outside });
  replace("ant/tools", { executeScoutTool: outside, scoutToolSpecs: () => [] });
  replace("ant/exec-tools", {
    executeBash: outside,
    executeWebFetch: outside,
    webFetchTarget: outside,
  });
  replace("ant/memory-tools", {
    executeMemoryToolV2: outside,
    memoryToolSpecsV2: () => [],
    memoryReadingEnabled: (memory) => memory !== undefined,
    searchWorkspaceMemory: outside,
  });
  replace("ant/git-tools", { executeGitTool: outside, gitToolSpecs: () => [] });
  replace("ant/worker-tool-specs", {
    workerToolSpecs: () => [],
    taskTools: (plan, delegate, mcp, caste, skills, collaboration, desktop) => {
      assert.equal(plan.mode, "none");
      assert.equal(delegate, undefined);
      assert.equal(mcp.length, 0);
      assert.equal(caste, "worker");
      assert.deepEqual(
        Array.from(skills, (item) => item.name),
        ["inspect_skill_package", "publish_skill"],
      );
      assert.ok(skills.every((item) => item.parameters?.type === "object"));
      assert.equal(collaboration, undefined);
      assert.equal(desktop, false);
      return [];
    },
  });
  replace("ant/patch-format", { parsePatch: outside });
  replace("ant/plan", { parsePlanArgs: outside, renderPlan: outside });
  replace("search/kimi", { executeKimiWebSearch: outside });
  replace("search/kimi-input", {
    parseKimiSearchArgs: outside,
    validateKimiSearchSettings: outside,
  });
  // Fixed unselected IO boundaries; ordinary Worker and compact execution remain actual.
  replace("model/client", {
    ModelTargetChangedError: function () {
      outside();
    },
  });
  replace("ant/worker-task", { runWorkerTask: outside });
  replace("ant/git-read", {
    GitReadError: function () {
      outside();
    },
  });
  replace("ant/session-workspace-diff-access", {
    SessionWorkspaceDiffAccess: class {
      get hasActiveWork() {
        return false;
      }
      query() {
        state.diffCalls++;
        return outside();
      }
      release = outside;
      drain() {
        assert.equal(state.diffCalls, 0);
        return Promise.resolve([]);
      }
    },
  });
  replacements.delete(new URL("model/image.ts", core).href);
  replacements.delete(new URL("ant/command-action.ts", core).href);
  replacements.set("node:util", { isDeepStrictEqual, promisify, getSystemErrorMap, types });
  replacements.set("node:string_decoder", { StringDecoder });
  const re2Entry = coreRequire.resolve("re2js");
  assert.equal(
    JSON.parse(readFileSync(new URL("../package.json", pathToFileURL(re2Entry)), "utf8")).version,
    "2.8.6",
  );
  assert.equal(
    hash(readFileSync(re2Entry)),
    "44ee1e05d24808a410f919893693b9639b717890cd92df6cbbf089007df61026",
  );
  replacements.set("re2js", coreRequire("re2js"));
  replacements.set("yaml", { parseDocument: coreRequire("yaml").parseDocument });
  replacements.set("stream-chain/defs.js", coreRequire("stream-chain/defs.js"));
  replacements.set("stream-json/core/parser.js", coreRequire("stream-json/core/parser.js"));
  replacements.set("node:child_process", { spawn: outside });
  replacements.set("node:url", { fileURLToPath });
  replacements.set("node:timers/promises", { setImmediate: outside, setTimeout: outside });
  Object.assign(replacements.get("node:crypto"), { createHmac, timingSafeEqual });
  Object.assign(replacements.get("node:path"), { posix: path.posix, win32: path.win32 });
  const callbackRealpath = Object.assign((name, callback) => {
    const original = memoryFS.realpath(name);
    void original.then(
      (value) => callback(null, value),
      (reason) => callback(reason),
    );
  }, {});
  callbackRealpath.native = callbackRealpath;
  const realpathSync = Object.assign((name) => {
    facts(name);
    return name;
  }, {});
  realpathSync.native = realpathSync;
  Object.assign(replacements.get("node:fs"), {
    constants,
    realpath: callbackRealpath,
    realpathSync,
    lstatSync: facts,
    statSync: facts,
    closeSync: outside,
    fstatSync: outside,
    openSync: outside,
    readSync: outside,
    readFileSync: outside,
  });
  graph.context = context;
  const modules = new Map();
  graph.modules = modules;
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
      importModuleDynamically: async (specifier, parent) => {
        // Sole dynamic port: Worker policy setup. Homedir is DENY, env only has the virtual data root.
        if (
          specifier !== "node:os" ||
          parent.identifier !== new URL("ant/worker-policy.ts", core).href
        )
          return outside();
        const unit = module("node:os");
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        return unit;
      },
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
  const busModule = module(new URL("bus/bus.ts", core).href);
  await busModule.link(link);
  await busModule.evaluate();
  bus = new busModule.namespace.PheromoneBus(
    { now: () => 1000 },
    {
      limits: { eventLogCapacity: 256 },
    },
  );
  const submit = bus.submit.bind(bus);
  bus.submit = (input) => {
    assert.ok(state.submits < 16);
    const task = submit(input);
    state.submits++;
    state.tasks.set(task.id, plain(input)); // Observer only; actual Bus retains all control/projection facts.
    return task;
  };
  const hookModule = module(new URL("hooks.ts", core).href);
  await hookModule.link(link);
  await hookModule.evaluate();
  hooks = new hookModule.namespace.HookEngine(options.hooks, {
    log: (message) => state.hookLogs.push(message),
  });
  const emit = hooks.emit.bind(hooks);
  hooks.emit = (...args) => {
    if (args[0] === "pre_compact" || args[0] === "post_compact")
      state.emittedHooks.push({ event: args[0], payload: plain(args[1]) });
    const original = own(emit(...args), "HookEngine.emit " + args[0]);
    (state.hookEmits ??= []).push({ event: args[0], original });
    return original;
  };
  const managerModule = module(new URL("ant/session.ts", core).href);
  if (managerModule.status === "unlinked") await managerModule.link(link);
  await managerModule.evaluate();
  const jobsModule = module(new URL("memory/jobs.ts", core).href);
  await jobsModule.link(link);
  await jobsModule.evaluate();
  const h = modules.get(new URL("ant/history-manager.ts", core).href).namespace;
  const ConfigError = modules.get(new URL("model/types.ts", core).href).namespace.ConfigError;
  const BusStorageError = modules.get(new URL("bus/command-draft.ts", core).href).namespace
    .BusStorageError;
  Lease = modules.get(new URL("ant/execution-lease.ts", core).href).namespace.ExecutionLease;
  const workerPrototype = modules.get(new URL("ant/worker.ts", core).href).namespace.WorkerAnt
    .prototype;
  const executeCompactHook = workerPrototype.executeCompactionHook;
  workerPrototype.executeCompactionHook = function (...args) {
    const original = own(executeCompactHook.apply(this, args), "Worker.executeCompactionHook");
    (state.hookCalls ??= []).push({ original, execution: args[0], generation: args[1] });
    return original;
  };
  const supervisor = modules.get(new URL("ant/session-turn-supervisor.ts", core).href).namespace
    .SessionTurnSupervisor.prototype;
  const completion = supervisor.completionFor,
    run = supervisor.run;
  const physical = new Set();
  supervisor.completionFor = function (...args) {
    const original = completion.apply(this, args);
    if (original !== undefined) {
      own(original, "original physical done");
      physical.add(original);
    }
    return original;
  };
  supervisor.run = function (...args) {
    const original = own(run.apply(this, args), "Supervisor.run");
    (state.turnRuns ??= []).push({ original, entry: args[0] });
    return original;
  };
  const db = new DatabaseSync(":memory:"); // The only native resource: an owned, fileless database.
  graph.db = db;
  let audit;
  try {
    jobsModule.namespace.runMigrations(db);
    audit = new jobsModule.namespace.CompactionAudit(db);
  } catch (error) {
    graph.cause = error;
    retained.add(graph);
    throw error;
  }
  const managerDeps = {
    bus,
    registry,
    modelClient,
    limits: { maxTurns: 30, maxToolRounds: 10, trailAmount: 1, idleTimeoutS: 600 },
    hooks,
    getMode: () => options.mode ?? "full",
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
    ...(options.approve === true
      ? {
          approvalHandler: async (request) => {
            assert.equal(request.tool, "hook:pre_compact");
            assert.equal(request.execution.signal.aborted, false);
            const { taskId, grantId, ...identity } = request.execution;
            delete identity.signal;
            assert.equal(grantId, undefined);
            const approval = {
              ...identity,
              approvalId: request.approvalId,
              ownerId: "owned-memory-controller",
            };
            bus.requestApproval(taskId, approval);
            bus.decideApproval(taskId, { ...approval, decision: "approved" });
            state.approvals.push({ taskId, approvalId: request.approvalId });
            return "approved";
          },
        }
      : {}),
    compactionHooks: [
      {
        onPreCompact: async () => {
          state.telemetry.push("telemetry:pre");
        },
        onPostCompact: async () => {
          state.telemetry.push("telemetry:post");
        },
      },
    ],
  };
  for (const hook of managerDeps.compactionHooks) watch(hook, ["onPreCompact", "onPostCompact"]);
  const managers = new Set();
  const createManager = () => {
    const value = new managerModule.namespace.SessionManager(managerDeps);
    watch(value, ["start", "resume", "send", "compact", "drain", "exit"]);
    managers.add(value);
    return value;
  };
  const manager = createManager();
  Object.assign(graph, { manager, managers, hooks, audit, physical });
  if (sessionId !== undefined) {
    rawPath = path.join(dir, sessionId + ".jsonl");
    metadataDir = path.join(writesDir, sessionId);
  }
  let session;
  try {
    session =
      options.history === undefined
        ? await manager.start(workspaceRoot)
        : await manager.resume(sessionId, workspaceRoot);
  } catch (error) {
    graph.cause = error;
    retained.add(graph);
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
  const HistorySource = modules.get(new URL("ant/history-source.ts", core).href).namespace
    .HistorySource;
  const rows = async () => {
    const source = await own(HistorySource.open(rawPath), "original logical history open");
    (graph.readers ??= []).push(source);
    watch(source, ["read", "stat", "hash", "close"]);
    const iterator = source.lines();
    watch(iterator, ["next", "return", "throw"]);
    const result = [];
    for await (const line of iterator) if (line.raw.trim()) result.push(JSON.parse(line.raw));
    await source.close();
    return result;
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
    hooks,
    own,
    acknowledge,
    gate,
    waitCommand: (work) => waitAt("command", work),
    waitPolicy: (work) => waitAt("policy", work),
    command: (result = { exitCode: 0, outcome: "succeeded" }) =>
      state.commandPlans.push(async () => result),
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
    references: () => {
      const original = own(rows(), "logical history rows");
      return own(
        original.then((value) => value.filter((row) => row.name === "codant_model_view")),
        "logical references",
      );
    },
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
    rows: () => own(rows(), "logical history rows"),
    intents: () =>
      [...state.files]
        .filter(([name]) => path.dirname(name) === metadataDir && name.endsWith(".json"))
        .map(([name, cell]) => ({ name, value: JSON.parse(cell.bytes.toString("utf8")) })),
    history: () => ({
      id: sessionId,
      files: [...state.files].map(([name, cell]) => [
        name,
        { ...cell, bytes: Buffer.from(cell.bytes) },
      ]),
      directories: [...state.directories],
      directoryFacts: [...directoryFacts],
      inode: state.inode,
      clock: state.clock,
      uuids: state.uuids,
    }),
    retainUnknown(slot) {
      assert.ok(["B2", "C1"].includes(slot));
      assert.equal(expectedUnknown.has(slot), false);
      assert.ok(expectedUnknown.size < 2);
      assert.equal(hooks.snapshot().unknown, 1);
      const taskId = session.taskId,
        execution = entry.execution,
        generation = session.generation;
      assert.ok(execution instanceof Lease);
      assert.equal(typeof taskId, "string");
      const control = bus.executionSnapshot(taskId).execution;
      assert.equal(control.receipt.outcome, "unknown");
      assert.equal(control.activeAction.kind, "hook");
      assert.equal(state.commands.length, 1);
      assert.equal(state.commands[0].taskId, taskId);
      assert.equal(state.commands[0].generation, generation);
      for (const key of ["actionId", "agentId", "generation", "fingerprint"]) {
        assert.equal(control.activeAction[key], state.commands[0].action[key]);
        assert.equal(control.receipt[key], control.activeAction[key]);
      }
      const calls = state.hookCalls.filter((row) => row.execution === execution);
      assert.equal(calls.length, 1);
      const receipt = ownedOperations.get(calls[0].original).value;
      assert.equal(receipt.outcome, "unknown");
      assert.equal(receipt.stderr, slot === "B2" ? "owned-unknown-pre" : "owned-post-unknown");
      for (const row of state.hookEmits ?? []) {
        const job = ownedOperations.get(row.original);
        if (job.status === "rejected") {
          assert.ok(contains(job.reason, receipt));
          acknowledge(job.reason);
        }
      }
      for (const row of state.turnRuns ?? []) {
        const job = ownedOperations.get(row.original);
        if (job.status === "rejected") {
          assert.equal(row.entry, entry);
          if (slot === "B2") assert.ok(contains(job.reason, receipt));
          else
            assert.ok(
              causes(
                job.reason,
                (value) =>
                  value instanceof ConfigError &&
                  value.message === "原会话执行动作尚未确认，物理资源未收束。",
              ),
            );
          acknowledge(job.reason);
        }
      }
      for (const reason of optionalFailures) acknowledge(reason);
      const pending = new Set(
        [...physical].filter((original) => ownedOperations.get(original).status === "pending"),
      );
      assert.equal(pending.size, 1);
      for (const original of [...pending]) pending.add(ownedOperations.get(original).observer);
      inspect(pending);
      assert.equal(state.handles.size, 0);
      assert.equal(db.isOpen, true);
      const snapshot = JSON.stringify({
        execution: control,
        hooks: hooks.snapshot(),
        commands: state.commands.length,
        models: state.modelCalls,
        streams: state.streamCalls,
        timerCount: state.timers.size,
        aborted: entry.turnController.signal.aborted,
      });
      const verify = () => {
        assert.equal(entry.execution, execution);
        assert.equal(session.taskId, taskId);
        assert.equal(session.generation, generation);
        assert.equal(
          JSON.stringify({
            execution: bus.executionSnapshot(taskId).execution,
            hooks: hooks.snapshot(),
            commands: state.commands.length,
            models: state.modelCalls,
            streams: state.streamCalls,
            timerCount: state.timers.size,
            aborted: entry.turnController.signal.aborted,
          }),
          snapshot,
        );
        assert.equal(db.isOpen, true);
        assert.equal(state.handles.size, 0);
        inspect(pending);
      };
      graph.expected = slot;
      expectedUnknown.set(slot, { graph, receipt, verify });
      verify();
    },
    async close() {
      for (const reason of optionalFailures) acknowledge(reason);
      inspect();
      for (const value of managers) {
        const existing = drains.get(value);
        if (existing === undefined) await own(value.drain(), "normal original Manager.drain");
        else assert.equal(ownedOperations.get(existing).status, "fulfilled");
      }
      hooks.close();
      await own(hooks.drain(), "normal original HookEngine.drain");
      for (const reason of optionalFailures) acknowledge(reason);
      inspect();
      assert.equal(state.handles.size, 0);
      assert.equal(state.timers.size, 0);
      assert.equal(hooks.hasActiveWork, false);
      assert.equal(state.registry.size, 0);
      audit.close();
      db.close();
      assert.equal(db.isOpen, false);
      graph.verified = true;
      fixtures.delete(graph);
    },
    graph,
  };
}
async function using(operation, options) {
  let h;
  try {
    h = await closed(options);
    await operation(h);
    if (!h.graph.expected) await h.close();
  } catch (cause) {
    if (h !== undefined) {
      h.graph.cause = cause;
      retained.add(h.graph);
    }
    throw cause;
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

const configured = (which, matcher) => ({
  command: ["memory-only-compact", which],
  timeout_ms: 10000,
  ...(matcher === undefined ? {} : { matcher }),
});
function causes(error, check, seen = new Set()) {
  if (seen.has(error)) return undefined;
  seen.add(error);
  if (check(error)) return error;
  if (error?.cause !== undefined) {
    const found = causes(error.cause, check, seen);
    if (found) return found;
  }
  if (Array.isArray(error?.errors))
    for (const value of error.errors) {
      const found = causes(value, check, seen);
      if (found) return found;
    }
  return undefined;
}
async function noModelOrAdoption(h) {
  assert.equal(h.state.modelCalls, 0);
  assert.equal(h.state.streamCalls, 0);
  assert.equal((await h.references()).length, 0);
  assert.equal(h.views().length, 0);
  assert.equal(h.entry.confirmedCompactCount, undefined);
  assert.equal(h.state.adoptedCallbacks, 0);
}
function autoSeed(h) {
  seed(h);
  // Actual estimator forces automatic compaction before a Worker model request; tools remain unused.
  h.session.history.push(
    ...Array.from(
      { length: 2 },
      () =>
        h.envelope({ role: "assistant", content: "既有现场".repeat(2000) }, "assistant").message,
    ),
  );
  h.session.contextWindow = h.bound.contextWindow;
  h.session.lastUsageMessageCount = -1;
}

test("DDD19 S6a: actual manual FIFO owns HookAction Bus Lease before summary", async (t) => {
  await t.test("A FIFO", async () => {
    await using(
      async (h) => {
        seed(h);
        const original = h.session.history
          .filter((message) => message.role === "user")
          .map((message) => message.content);
        const firstGate = h.gate();
        h.state.commandPlans.push(async () => {
          await firstGate.wait;
          return { exitCode: 0, outcome: "succeeded" };
        });
        h.command();
        h.modelResult();
        h.modelResult();
        const first = h.own(outcome(h.compact()));
        await h.waitCommand(first);
        assert.equal(h.state.commands.length, 1);
        const caller = h.entry.execution;
        assert.ok(caller instanceof h.Lease);
        assert.equal(caller.taskId, h.state.commands[0].taskId);
        caller.assertFor(h.bus, caller.taskId, h.entry.scout.id, h.state.commands[0].generation);
        assert.equal(h.state.modelCalls, 0);
        const second = h.own(outcome(h.compact()));
        await Promise.resolve();
        assert.equal(h.state.submits, 1);
        assert.equal(h.state.commands.length, 1);
        firstGate.release();
        const a = await first,
          b = await second;
        assert.equal(a.ok, true);
        assert.equal(a.value.compacted, true);
        assert.equal(b.ok, true);
        assert.equal(b.value.compacted, true);
        assert.equal(h.state.modelCalls, 2);
        assert.equal(h.state.streamCalls, 0); // Manual compact is an owned operation, not a fabricated model turn.
        assert.equal(h.state.commands.length, 2);
        assert.equal(h.state.approvals.length, 2);
        assert.notEqual(h.state.commands[0].taskId, h.state.commands[1].taskId);
        assert.equal(h.state.policyReads.length, 1);
        assert.deepEqual(h.state.telemetry, [
          "command:pre",
          "telemetry:pre",
          "telemetry:post",
          "command:pre",
          "telemetry:pre",
          "telemetry:post",
        ]);
        for (const command of h.state.commands) {
          assert.equal(command.payload.trigger, "user-requested");
          assert.equal(command.payload.compact_phase, "pre");
          assert.ok(Number.isSafeInteger(command.payload.message_count));
          assert.ok(Number.isFinite(command.payload.token_estimate));
          const control = h.bus.executionSnapshot(command.taskId);
          assert.equal(control.status, "completed");
          assert.equal(control.lease, undefined);
          assert.equal(control.execution.receipt.outcome, "succeeded");
          assert.equal(control.execution.activeAction, undefined);
          assert.equal(control.execution.receipt.generation, command.generation);
          assert.equal(
            h.state.tasks.get(command.taskId).acceptance,
            "确认原上下文压缩采用及后置结果",
          );
        }
        for (const content of original)
          assert.ok(
            h.session.history.some(
              (message) => message.role === "user" && message.content === content,
            ),
          );
        assert.ok(
          !h.session.history.some(
            (message) => message.role === "user" && message.content === "上下文压缩",
          ),
        );
        assert.equal(h.entry.confirmedCompactCount, 2);
        assert.equal(h.state.adoptedCallbacks, 2);
        assert.equal((await h.references()).length, 2);
        assert.equal(h.entry.execution, undefined);
      },
      {
        mode: "confirm",
        approve: true,
        hooks: { pre_compact: [configured("pre", "^user-requested$")] },
      },
    );
  });
});

test("DDD19 S6a: configured pre failure unknown cancellation never enters model or circuit bypass", async (t) => {
  await t.test("B1 known pre refusal x4", async () => {
    await using(
      async (h) => {
        autoSeed(h);
        for (let round = 0; round < 4; round++) {
          h.command({ exitCode: 2, outcome: "failed", stderr: "owned-pre-refusal-" + round });
          const failed = await h.own(outcome(h.send("继续既有现场 " + round)));
          assert.equal(failed.ok, false);
          assert.ok(
            causes(
              failed.error,
              (value) =>
                value?.outcome === "failed" && value.stderr === "owned-pre-refusal-" + round,
            ),
            new AggregateError([failed.error], "Expected original pre-hook refusal", {
              cause: failed.error,
            }),
          );
          assert.equal(h.state.commands.length, round + 1);
          assert.equal(
            h.state.emittedHooks.filter((item) => item.event === "pre_compact").length,
            round + 1,
          );
          await h.own(noModelOrAdoption(h), "original negative history assertions");
          const notice = h.state.compactEvents
            .filter((event) => event.type === "compact/failed")
            .at(-1);
          assert.equal(notice.consecutiveFailures, 0);
          assert.equal(notice.circuitOpen, false);
          assert.ok(!h.state.compactEvents.some((event) => event.type === "model/started"));
          assert.equal(h.bus.executionSnapshot(h.state.commands[round].taskId).status, "failed");
          h.acknowledge(failed.error);
        }
        assert.equal(h.entry.execution, undefined);
      },
      { window: 16_384, hooks: { pre_compact: [configured("pre", "^context-limit$")] } },
    );
  });

  await t.test("B2 unknown pre", async () => {
    await using(
      async (h) => {
        autoSeed(h);
        h.command({
          exitCode: null,
          outcome: "unknown",
          stderr: "owned-unknown-pre",
          timedOut: true,
        });
        const failed = await h.own(outcome(h.send("核查未知 pre")));
        assert.equal(failed.ok, false);
        const original = causes(
          failed.error,
          (value) => value?.outcome === "unknown" && value.stderr === "owned-unknown-pre",
        );
        assert.ok(original);
        assert.equal(original.timedOut, true);
        await h.own(noModelOrAdoption(h), "original negative history assertions");
        assert.equal(h.state.commands.length, 1);
        assert.equal(
          h.state.compactEvents.filter((event) => event.type === "compact/failed").length,
          1,
        );
        const control = h.bus.executionSnapshot(h.state.commands[0].taskId).execution;
        assert.equal(control.blocked.reason, "unknown");
        assert.equal(control.activeAction.kind, "hook");
        assert.equal(control.receipt.outcome, "unknown");
        assert.deepEqual(plain(control.activeAction.resources), [{ kind: "global" }]);
        h.acknowledge(failed.error);
        h.retainUnknown("B2");
      },
      { window: 16_384, hooks: { pre_compact: [configured("pre")] } },
    );
  });

  let cancelGate;
  await t.test("B3 policy-gated interruption", async () => {
    await using(
      async (h) => {
        seed(h);
        cancelGate = h.gate();
        const operation = h.own(outcome(h.compact()));
        await h.waitPolicy(operation);
        assert.equal(h.state.policyReads.length, 1);
        assert.notEqual(h.entry.execution, undefined);
        const execution = h.entry.execution;
        const taskId = execution.taskId;
        const interrupted = await h.manager.interrupt(h.session.id);
        assert.equal(interrupted.ok, true);
        const reason = execution.signal.reason;
        cancelGate.release();
        const failed = await operation;
        assert.equal(failed.ok, false);
        assert.ok(contains(failed.error, reason));
        assert.equal(h.state.commands.length, 0);
        await h.own(noModelOrAdoption(h), "original negative history assertions");
        assert.equal(h.bus.executionSnapshot(taskId).status, "cancelled");
        assert.equal(h.state.hookCalls.length, 1);
        const prepared = h.graph.jobs.get(h.state.hookCalls[0].original).value;
        assert.equal(prepared.outcome, "failed");
        assert.equal(prepared.code, null);
        assert.equal(prepared.timedOut, false);
        assert.equal(prepared.preparationFailure.cause, reason);
        assert.equal(h.hooks.snapshot().unknown, 0);
        assert.equal(h.hooks.snapshot().active, 0);
        h.acknowledge(failed.error);
      },
      {
        hooks: { pre_compact: [configured("pre")] },
        beforePolicy: async () => {
          assert.ok(cancelGate);
          await cancelGate.wait;
        },
      },
    );
  });

  await t.test("B4 approval refusal", async () => {
    await using(
      async (h) => {
        seed(h);
        const failed = await h.own(outcome(h.compact()));
        assert.equal(failed.ok, false);
        const denied = causes(
          failed.error,
          (value) => value?.outcome === "failed" && /审批/u.test(value.stderr),
        );
        assert.ok(denied);
        assert.equal(h.state.hookCalls.length, 1);
        assert.equal(h.graph.jobs.get(h.state.hookCalls[0].original).value, denied);
        assert.equal(denied.code, null);
        assert.equal(denied.timedOut, false);
        assert.equal(h.state.approvals.length, 0);
        assert.equal(h.state.commands.length, 0);
        await h.own(noModelOrAdoption(h), "original negative history assertions");
        h.acknowledge(failed.error);
      },
      { mode: "confirm", hooks: { pre_compact: [configured("pre")] } },
    );
  });

  await t.test("B5 missing executor", async () => {
    await using(
      async (h) => {
        seed(h);
        h.entry.scout.executeCompactionHook = undefined;
        const failed = await h.own(outcome(h.compact()));
        assert.equal(failed.ok, false);
        assert.match(String(failed.error), /没有受权压缩钩子执行器/u);
        assert.equal(h.state.policyReads.length, 0);
        assert.equal(h.state.commands.length, 0);
        await h.own(noModelOrAdoption(h), "original negative history assertions");
        h.acknowledge(failed.error);
      },
      { hooks: { pre_compact: [configured("pre")] } },
    );
  });
});

test("DDD19 S6a: adopted post once deferred idle requires a new live lease cold drain never replays", async (t) => {
  await t.test("C1 adopted post unknown / warm refusal / cold projection", async () => {
    await using(
      async (h) => {
        seed(h);
        h.command({ exitCode: null, outcome: "unknown", stderr: "owned-post-unknown" });
        h.modelResult();
        const result = await h.own(h.compact());
        assert.equal(result.compacted, true);
        assert.match(result.warning, /压缩已采用/u);
        assert.match(result.warning, /hook post_compact 结果待核查；不启动后续命令/u);
        assert.equal(result.warning.includes("owned-post-unknown"), false);
        assert.equal(h.state.hookCalls.length, 1);
        const originalPost = h.graph.jobs.get(h.state.hookCalls[0].original).value;
        assert.equal(originalPost.outcome, "unknown");
        assert.equal(originalPost.stderr, "owned-post-unknown");
        assert.equal(h.entry.confirmedCompactCount, 1);
        assert.equal((await h.references()).length, 1);
        assert.equal(h.state.modelCalls, 1);
        assert.equal(h.state.commands.length, 1);
        assert.equal(h.state.commands[0].payload.compact_phase, "post");
        assert.equal(h.state.commands[0].payload.model_used, h.bound.model);
        assert.ok(Number.isFinite(h.state.commands[0].payload.summary_tokens));
        assert.equal(h.state.adoptedCallbacks, 0);
        assert.equal(h.state.telemetry.includes("telemetry:post"), false);
        assert.equal(h.entry.pendingCompaction, undefined);
        const warm = await h.own(outcome(h.manager.resume(h.session.id, workspaceRoot)));
        assert.equal(warm.ok, false);
        assert.match(String(warm.error), /未确认|未收束/u);
        h.acknowledge(warm.error);
        assert.equal(h.state.commands.length, 1);
        const draining = await h.own(outcome(h.manager.drain())); // One real tested drain/stop, not cleanup.
        assert.equal(draining.ok, false);
        assert.ok(
          causes(
            draining.error,
            (value) =>
              value instanceof h.ConfigError && /原会话执行动作尚未确认/u.test(value.message),
          ),
        );
        h.acknowledge(draining.error);
        h.retainUnknown("C1");
        const cold = await closed({ history: h.history(), hooks: h.graph.options.hooks });
        const restored = cold.session;
        assert.equal(restored.id, h.session.id);
        assert.equal(cold.manager.contextBreakdown(restored.id).compactCount, 1);
        assert.equal(cold.entry.confirmedCompactCount, 1);
        assert.equal(cold.entry.compactionAuditWarning, undefined);
        assert.equal(cold.audit.count(restored.id), 1);
        assert.equal((await cold.references()).length, 1);
        assert.equal(cold.state.commands.length, 0);
        assert.equal(cold.state.modelCalls, 0);
        await cold.close();
        assert.equal(h.state.commands.length, 1);
        assert.equal(h.state.modelCalls, 1);
        assert.equal(h.state.adoptedCallbacks, 0);
      },
      { hooks: { post_compact: [configured("post"), configured("later")] } },
    );
  });

  await t.test("C2 intent-sync recovery / next live post", async () => {
    await using(
      async (h) => {
        seed(h);
        h.modelResult();
        let injected = false;
        const originalIO = new Error("owned-ref-unconfirmed");
        h.state.onIO = ({ op, which }) => {
          if (!injected && op === "close" && which === "view") {
            injected = true;
            h.state.faults.push({
              which: "intent",
              op: "sync",
              remaining: 1,
              skip: 0,
              error: originalIO,
            });
          }
        };
        const failed = await h.own(outcome(h.compact()));
        assert.equal(failed.ok, false);
        assert.ok(contains(failed.error, originalIO));
        assert.equal(h.state.modelCalls, 1);
        assert.equal(h.state.commands.length, 0);
        const pending = h.entry.pendingCompaction;
        assert.ok(pending && !pending.applied && !pending.postDispatched);
        const originalPayload = pending.payload;
        h.state.onIO = undefined;
        await h.own(h.manager.resume(h.session.id, workspaceRoot));
        assert.equal(h.entry.pendingCompaction, pending);
        assert.equal(pending.applied, true);
        assert.equal(pending.postDispatched, false);
        assert.equal(pending.payload, originalPayload);
        assert.match(h.entry.compactionPostWarning, /待当前执行上下文确认/u);
        await h.own(h.manager.resume(h.session.id, workspaceRoot));
        assert.equal(h.state.commands.length, 0);
        assert.equal(h.state.modelCalls, 1);
        h.command();
        const reply = await h.own(h.send("下一真实轮次"));
        assert.equal(reply, "有限内存普通回答");
        assert.equal(h.state.commands.length, 1);
        assert.equal(h.state.commands[0].payload.compact_phase, "post");
        assert.equal(h.state.commands[0].payload.trigger, "user-requested");
        assert.equal(h.state.streamCalls, 1);
        assert.equal(h.state.modelCalls, 1);
        assert.equal(h.state.adoptedCallbacks, 1);
        assert.equal(h.entry.pendingCompaction, undefined);
        assert.equal(h.entry.compactionPostWarning, undefined);
        assert.equal((await h.references()).length, 1);
        assert.equal(h.entry.confirmedCompactCount, 1);
        await h.own(h.manager.resume(h.session.id, workspaceRoot));
        assert.equal(h.state.commands.length, 1);
        await h.own(h.manager.drain());
        assert.equal(h.state.commands.length, 1);
        h.acknowledge(failed.error);
      },
      { hooks: { post_compact: [configured("post")] } },
    );
  });
});
