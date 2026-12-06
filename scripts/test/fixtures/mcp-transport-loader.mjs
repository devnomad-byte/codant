// DDD23 S2 NEW: actual transports/libraries; every business actuator is a finite port.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { types as utilTypes } from "node:util";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { createArgvPorts } from "./mcp-argv-ports.mjs";

const repo = new URL("../../../", import.meta.url);
const coreRequire = createRequire(new URL("packages/core/package.json", repo));
const compiler = coreRequire.resolve("typescript");
const shebangRequire = createRequire(coreRequire.resolve("shebang-command"));
const whichRequire = createRequire(coreRequire.resolve("which"));
const vendorRoots = {
  "shebang-command": path.dirname(coreRequire.resolve("shebang-command/package.json")),
  "shebang-regex": path.dirname(shebangRequire.resolve("shebang-regex/package.json")),
  which: path.dirname(coreRequire.resolve("which/package.json")),
  isexe: path.dirname(whichRequire.resolve("isexe/package.json")),
  "eventsource-parser": path.dirname(coreRequire.resolve("eventsource-parser/package.json")),
};
for (const [name, version] of Object.entries({
  "shebang-command": "2.0.0",
  "shebang-regex": "3.0.0",
  which: "2.0.2",
  isexe: "2.0.0",
  "eventsource-parser": "4.1.1",
}))
  assert.equal(
    JSON.parse(readFileSync(path.join(vendorRoots[name], "package.json"), "utf8")).version,
    version,
  );
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
// Populated from ROOT final frozen bytes before any execution is permitted.
export const sourcePins = Object.freeze({
  "packages/core/src/mcp/client.ts":
    "2ff1645951c899d74db0683cb22543f974671480afc81bed401f12ab937a337e",
  "packages/core/src/mcp/protocol.ts":
    "7c6de7aa789abd6fee8d97253735adc30a7e28124925b1758b34a39e6192a406",
  "packages/core/src/mcp/catalog.ts":
    "73c1fc880e8ba47485ccf9ee01cfea6169a236b8f634bea236ac1d1bceae11aa",
  "packages/core/src/mcp/notification.ts":
    "32ac0714a6f5c7224d602acee00c27a7445df56c331500c08f4288b3ae6552c8",
  "packages/core/src/mcp/request-error.ts":
    "b8c8e1688f0db396fa74e23ed3ff61268cb34cccbd00b2f0f6709a761b521c24",
  "packages/core/src/mcp/negotiation.ts":
    "5df67b1bec485c123844444595f2560e39ef4c3fd447a6ce4bb1db06b4a2c132",
  "packages/core/src/mcp/background.ts":
    "740bc55b19ac83aa95c8a25d41f3cd6ddf98e3e470ed2fde1bf7e249db3a5872",
  "packages/core/src/mcp/transport.ts":
    "8c7773dcb1c417ba3a0d973c602b5bf60797151bd91212355c8975a3086f030d",
  "packages/core/src/mcp/stdio-transport.ts":
    "04964aaad7453914e3fb54c3fcc96a466192b30dbd5b6262f4a09e61dadb0e57",
  "packages/core/src/mcp/process-spawn.ts":
    "f1be8fdbb28ea9e2bd8b2dd75f2c247d867941fed4d999b5f3d8c2ba917c07cb",
  "packages/core/src/mcp/windows-argv.ts":
    "bc116e443ee745f223876590835f8e36d156c769b6794ce461ff7baf5f73d9b4",
  "packages/core/src/mcp/http-transport.ts":
    "8e5d254d990c3e69244fb0dd445442703f3ec97f4b97d0ee29f2d4b27402970b",
  "packages/core/src/mcp/http-headers.ts":
    "84ddaa084bf4239aaea1f2c8c57d9aeb353c0a7873093087703e61762503dede",
  "packages/core/src/mcp/http-stream.ts":
    "150703926e4ebce917325ada55e9d3553b95cdbe33b54b81842b168d9f068a12",
  "packages/core/src/mcp/capacity-request.ts":
    "55db758f04e2690c99c52e0ea0da33d18bd55aa7b8f60b1cdf2b26c5fb9d27be",
  "packages/core/src/model/types.ts":
    "e64076ee26966fe7b3d76ae52b04e441c4d20130370844412f4356fa2a3cfc6d",
  "packages/core/src/model/http.ts":
    "c28a56cd695351df156fd5eb8c66def624100e105d8d50fda6147c86bb586f2c",
  "packages/core/src/model/failure.ts":
    "4b6964a03d2f136015ef07a22565fa4679c12c741751d84635d1394966a4a632",
  "packages/core/src/model/error-body.ts":
    "632aa44d4334a0bcc1dbe6605148c8c5928a5be81991c317c41b3bb2fb638b5d",
});
export const vendorPins = Object.freeze({
  "shebang-command/index.js": {
    path: path.join(vendorRoots["shebang-command"], "index.js"),
    sha256: "d98c3aa373c72016e990a723e919af495423bc4ac1daa0736c5f45fac0418d7f",
    format: "cjs",
  },
  "shebang-regex/index.js": {
    path: path.join(vendorRoots["shebang-regex"], "index.js"),
    sha256: "e91e547bad596a389841fd7938bfcbd22af82f44a01f794e86878e4ff0274250",
    format: "cjs",
  },
  "which/which.js": {
    path: path.join(vendorRoots["which"], "which.js"),
    sha256: "76845e1fe7851267fb7ee72b18f2d916996d330150e31e48f4657a79e9b46b5b",
    format: "cjs",
  },
  "isexe/index.js": {
    path: path.join(vendorRoots["isexe"], "index.js"),
    sha256: "7af7a68708317ab2b8743b44591d98ca6f5ca787e89e7c289154471fd2f67331",
    format: "cjs",
  },
  "isexe/windows.js": {
    path: path.join(vendorRoots["isexe"], "windows.js"),
    sha256: "b422b8fbb7815542dfbd1b3adaec5700249a1934c44a1d994654329c06fc1018",
    format: "cjs",
  },
  "isexe/mode.js": {
    path: path.join(vendorRoots["isexe"], "mode.js"),
    sha256: "0381513485dd6d0799b160a5c0bf7b4a79d1ece5c32182de44aa73f756a7ac54",
    format: "cjs",
  },
  "eventsource-parser/dist/index.js": {
    path: path.join(vendorRoots["eventsource-parser"], "dist/index.js"),
    sha256: "2c04c758a5f07079b20e6e972608fbe9e61ee043c984b55425eb4b290faec717",
    format: "esm",
  },
  "eventsource-parser/dist/errors.js": {
    path: path.join(vendorRoots["eventsource-parser"], "dist/errors.js"),
    sha256: "c41fbafe9095c484c8aca86509adb3a8174284f0a6df65ec5347414856546fa4",
    format: "esm",
  },
  "eventsource-parser/dist/parse.js": {
    path: path.join(vendorRoots["eventsource-parser"], "dist/parse.js"),
    sha256: "3d86a15865828d1f9baa9d1fede0636eb0709b89780bc90f4e88bcedecbfdc83",
    format: "esm",
  },
});

let currentFixture;
let retainedFailure;
const retainedFaultFixtures = new Set();
function containsCause(error, cause) {
  const pending = [error],
    seen = new Set();
  while (pending.length && seen.size < 32) {
    const value = pending.shift();
    if (value === cause) return true;
    if (!value || seen.has(value)) continue;
    seen.add(value);
    if (value.cause !== undefined) pending.push(value.cause);
    if (Array.isArray(value.errors)) pending.push(...value.errors.slice(0, 16));
  }
  return false;
}

export async function createTransportFixture({ platform = "linux" } = {}) {
  if (retainedFailure !== undefined) throw retainedFailure.cause;
  assert.ok(["linux", "win32"].includes(platform));
  const state = {
    denied: 0,
    loaded: new Set(),
    vendors: new Set(),
    owners: [],
    portFailures: [],
    deferred: new Set(),
    fetches: [],
    streams: [],
    closed: false,
    completed: false,
  };
  currentFixture = { state };
  const deny = (label) => {
    state.denied++;
    throw new Error("MCP S2 fixture denied: " + label);
  };
  let now = 1_000_000,
    nextTimer = 0,
    timerRuns = 0;
  const timers = new Map();
  currentFixture.timers = timers;
  function schedule(callback, milliseconds, ...args) {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 600_000);
    assert.ok(timers.size < 512 && nextTimer < 8192);
    const token = {
      id: ++nextTimer,
      unref() {
        return this;
      },
      ref() {
        return this;
      },
    };
    timers.set(token, { at: now + milliseconds, callback, args, signalOnly: false });
    return token;
  }
  class ManualDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [now] : args));
    }
    static now() {
      return now;
    }
  }
  class ManualAbortSignal extends AbortSignal {
    static timeout(milliseconds) {
      const controller = new AbortController();
      const token = schedule(
        () => controller.abort(new DOMException("Timeout", "TimeoutError")),
        milliseconds,
      );
      timers.get(token).signalOnly = true;
      return controller.signal;
    }
  }
  async function settle() {
    for (let index = 0; index < 20; index++) await Promise.resolve();
  }
  async function advance(milliseconds) {
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 600_000);
    const target = now + milliseconds;
    for (;;) {
      const next = [...timers]
        .filter(([, row]) => row.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (next === undefined) break;
      assert.ok(++timerRuns <= 8192);
      timers.delete(next[0]);
      now = next[1].at;
      next[1].callback(...next[1].args);
      await settle();
    }
    now = target;
    await settle();
  }
  function defer() {
    assert.ok(state.deferred.size < 128);
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    promise.catch(() => {});
    const entry = { promise, reject };
    state.deferred.add(entry);
    const finish = (fn, value) => {
      assert.ok(state.deferred.delete(entry));
      fn(value);
    };
    return {
      promise,
      resolve: (value) => finish(resolve, value),
      reject: (error) => finish(reject, error),
    };
  }
  const argv = createArgvPorts({ platform, state, deny, schedule, settle });
  currentFixture.argv = argv;
  const purePath = platform === "win32" ? path.win32 : path.posix;
  const builtins = {
    "node:child_process": argv.childProcess,
    "node:fs": argv.fs,
    "node:path": { ...purePath, win32: path.win32, posix: path.posix },
    "node:events": { EventEmitter },
    "node:string_decoder": { StringDecoder },
    "node:util": { TextDecoder },
    "node:crypto": { createHash },
    "node:timers/promises": { setTimeout: () => deny("unexpected model retry delay") },
  };
  const context = createContext(
    {
      Buffer,
      Uint8Array,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      Headers,
      Response,
      ReadableStream,
      Error,
      TypeError,
      RangeError,
      AggregateError,
      DOMException,
      Date: ManualDate,
      AbortController,
      AbortSignal: ManualAbortSignal,
      process: argv.process,
      setTimeout: schedule,
      clearTimeout: (token) => timers.delete(token),
      setInterval: () => deny("interval"),
      fetch: () => deny("native network"),
      console: {
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  context.global = context;
  const sourceCode = new Map(),
    vendorCode = new Map(),
    modules = new Map(),
    cjsCache = new Map();
  Object.assign(currentFixture, { context, sourceCode, vendorCode, modules, cjsCache });
  assert.equal(hash(readFileSync(compiler)), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  assert.ok(Object.keys(sourcePins).length > 0 && Object.keys(sourcePins).length <= 32);
  assert.ok(Object.keys(vendorPins).length > 0 && Object.keys(vendorPins).length <= 48);
  const compilerWrites = new Map();
  try {
    for (const key of ["writeFile", "deleteFile", "createDirectory"]) {
      compilerWrites.set(key, ts.sys[key]);
      ts.sys[key] = () => deny("compiler " + key);
    }
    for (const [relative, pin] of Object.entries(sourcePins)) {
      assert.match(relative, /^packages\/core\/src\/[a-z/-]+\.ts$/);
      assert.match(pin, /^[a-f0-9]{64}$/);
      const url = new URL(relative, repo),
        raw = readFileSync(url, "utf8");
      assert.ok(Buffer.byteLength(raw) <= 128 * 1024);
      assert.equal(hash(raw), pin, relative);
      const result = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      assert.equal(
        result.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error).length ??
          0,
        0,
      );
      sourceCode.set(url.href, result.outputText);
    }
  } finally {
    for (const [key, value] of compilerWrites) ts.sys[key] = value;
  }
  for (const [id, entry] of Object.entries(vendorPins)) {
    assert.match(id, /^[a-z-]+\/[a-zA-Z0-9./_-]+\.js$/);
    assert.ok(!id.includes("..") && ["cjs", "esm"].includes(entry.format));
    const raw = readFileSync(entry.path, "utf8");
    assert.ok(Buffer.byteLength(raw) < 128 * 1024);
    assert.equal(hash(raw), entry.sha256, id);
    vendorCode.set(id, raw);
  }
  const canonicalBuiltin = (name) => (name.startsWith("node:") ? name : "node:" + name);
  function requireVendor(id) {
    if (cjsCache.has(id)) return cjsCache.get(id).exports;
    const code = vendorCode.get(id);
    if (code === undefined || vendorPins[id].format !== "cjs")
      return deny("unreviewed CommonJS " + id);
    const module = { exports: {} };
    cjsCache.set(id, module);
    state.vendors.add(id);
    const require = (specifier) => {
      const builtin = canonicalBuiltin(specifier);
      if (Object.hasOwn(builtins, builtin)) return builtins[builtin];
      const resolved = specifier.startsWith(".")
        ? path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier))
        : specifier === "which"
          ? "which/which.js"
          : specifier + "/index.js";
      const exact = vendorCode.has(resolved) ? resolved : resolved + ".js";
      return requireVendor(exact);
    };
    // Only exact SHA-pinned public package source is wrapped; input data is never code.
    const factory = new Script(
      "(function(exports,require,module,__filename,__dirname){\n" + code + "\n})",
      { filename: "locked:" + id },
    ).runInContext(context, { timeout: 1000 });
    factory(module.exports, require, module, id, path.posix.dirname(id));
    return module.exports;
  }
  function synthetic(id, value) {
    if (modules.has(id)) return modules.get(id);
    const names = [...new Set(["default", ...Object.keys(value)])];
    const unit = new SyntheticModule(
      names,
      function () {
        this.setExport("default", value);
        for (const key of names) if (key !== "default") this.setExport(key, value[key]);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  }
  function unitFor(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    const vendorId = identifier.startsWith("locked:") ? identifier.slice(7) : undefined;
    const code = vendorId === undefined ? sourceCode.get(identifier) : vendorCode.get(vendorId);
    if (code === undefined) return deny("unreviewed module " + identifier);
    if (vendorId === undefined) state.loaded.add(identifier.slice(repo.href.length));
    else {
      assert.equal(vendorPins[vendorId].format, "esm");
      state.vendors.add(vendorId);
    }
    const unit = new SourceTextModule(code, {
      context,
      identifier,
      importModuleDynamically: () => deny("dynamic import"),
    });
    modules.set(identifier, unit);
    return unit;
  }
  function link(specifier, parent) {
    if (specifier === "which") return synthetic("which-public", requireVendor("which/which.js"));
    if (specifier === "shebang-command")
      return synthetic("shebang-public", requireVendor("shebang-command/index.js"));
    if (specifier === "eventsource-parser")
      return unitFor("locked:eventsource-parser/dist/index.js");
    const builtin = canonicalBuiltin(specifier);
    if (Object.hasOwn(builtins, builtin)) return synthetic(builtin, builtins[builtin]);
    if (!specifier.startsWith(".")) return deny("native or external import " + specifier);
    if (parent.identifier.startsWith("locked:")) {
      return unitFor(
        "locked:" +
          path.posix.normalize(
            path.posix.join(path.posix.dirname(parent.identifier.slice(7)), specifier),
          ),
      );
    }
    return unitFor(new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts"));
  }
  async function load(relative) {
    assert.ok(Object.hasOwn(sourcePins, relative));
    const unit = unitFor(new URL(relative, repo).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    return unit.namespace;
  }
  const transports = await load("packages/core/src/mcp/transport.ts");
  const connection = await load("packages/core/src/mcp/client.ts");
  const fetchPlans = [];
  currentFixture.fetchPlans = fetchPlans;
  let responseBytes = 0,
    responseChunks = 0;
  function fetchStep(method, run) {
    assert.ok(fetchPlans.length < 256);
    fetchPlans.push({ method, run });
  }
  async function fetchImpl(url, options = {}) {
    try {
      assert.ok(!state.completed && state.fetches.length < 512);
      assert.equal(new URL(String(url)).origin, "https://mcp.example.invalid");
      assert.ok(Buffer.byteLength(String(options.body ?? "")) <= 5 * 1024 * 1024);
      const request = { url: String(url), ...options, headers: new Headers(options.headers) };
      if (typeof options.body === "string") request.json = JSON.parse(options.body);
      const plan = fetchPlans.shift();
      assert.ok(plan, "Every finite HTTP request has an explicit plan");
      assert.equal(options.method ?? "GET", plan.method);
      options.signal?.throwIfAborted();
      state.fetches.push(request);
      return await plan.run(request);
    } catch (error) {
      if (error?.code === "ERR_ASSERTION") state.portFailures.push(error);
      throw error;
    }
  }
  function response({
    status = 200,
    type = "application/json",
    headers = {},
    chunks = [],
    open = false,
    nullBody = false,
    cancelError,
    releaseError,
    cancelGate,
  } = {}) {
    assert.ok(state.streams.length < 256);
    const row = {
      reads: 0,
      gets: 0,
      cancellations: 0,
      releases: 0,
      released: false,
      cancelled: false,
      ended: false,
      expectedUnconfirmed: false,
      cancelReason: undefined,
    };
    state.streams.push(row);
    const metadata = {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ "content-type": type, ...headers }),
    };
    if (nullBody) {
      row.ended = true;
      row.released = true;
      return { ...metadata, body: null, fixture: row };
    }
    let controller;
    const body = new ReadableStream({
      start(value) {
        controller = value;
      },
      async cancel(reason) {
        row.cancellations++;
        row.cancelReason = reason;
        if (cancelGate) await cancelGate.promise;
        if (cancelError) throw cancelError;
        row.cancelled = true;
      },
    });
    row.originalBody = body;
    const push = (chunk) => {
      assert.ok(!row.ended && !row.cancelled && responseChunks++ < 4096);
      const value = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      assert.ok(value instanceof Uint8Array && value.byteLength <= 5 * 1024 * 1024);
      responseBytes += value.byteLength;
      assert.ok(responseBytes <= 32 * 1024 * 1024);
      controller.enqueue(value);
    };
    const end = () => {
      assert.ok(!row.ended && !row.cancelled);
      row.ended = true;
      controller.close();
    };
    const fail = (error) => {
      assert.ok(error instanceof Error);
      controller.error(error);
    };
    const getReader = body.getReader.bind(body);
    Object.defineProperty(body, "getReader", {
      value() {
        assert.ok(++row.gets === 1);
        const reader = getReader();
        row.originalReader = reader;
        const read = reader.read.bind(reader),
          release = reader.releaseLock.bind(reader);
        Object.defineProperty(reader, "read", {
          value() {
            assert.ok(++row.reads <= 4096);
            return read();
          },
        });
        Object.defineProperty(reader, "releaseLock", {
          value() {
            row.releases++;
            if (releaseError) throw releaseError;
            release();
            row.released = true;
          },
        });
        return reader;
      },
    });
    for (const chunk of chunks) push(chunk);
    if (!open) end();
    return { ...metadata, body, fixture: row, push, end, fail };
  }
  const expectedDrain = new Map();
  currentFixture.expectedDrain = expectedDrain;
  return {
    state,
    transports,
    connection,
    argv,
    defer,
    advance,
    settle,
    fetchImpl,
    fetchStep,
    response,
    own(owner) {
      assert.ok(state.owners.length < 64);
      state.owners.push(owner);
      return owner;
    },
    async expectDrainFailure(owner, predicate, evidence) {
      assert.ok(state.owners.includes(owner) && !expectedDrain.has(owner));
      assert.ok(utilTypes.isPromise(evidence.operation));
      const [outcome] = await Promise.allSettled([evidence.operation]);
      assert.equal(outcome.status, "rejected");
      assert.equal(outcome.reason, evidence.cause);
      assert.equal(predicate(evidence.cause), true);
      if (evidence.kind === "reader") {
        const row = evidence.response.fixture;
        assert.ok(state.streams.includes(row) && row.originalBody === evidence.response.body);
        assert.ok(row.originalReader && evidence.response.body.locked);
        assert.equal(row.cancellations, 1);
        assert.equal(row.releases, 1);
        assert.equal(row.cancelled, false);
        assert.equal(row.released, false);
        assert.ok(utilTypes.isPromise(evidence.work));
        const [work] = await Promise.allSettled([evidence.work]);
        assert.equal(work.status, "rejected");
        assert.equal(work.reason, evidence.workCause);
        assert.ok(containsCause(evidence.cause, evidence.workCause));
        for (const cause of [evidence.primary, evidence.cancelCause, evidence.releaseCause]) {
          assert.ok(cause instanceof Error && containsCause(evidence.workCause, cause));
        }
        assert.match(evidence.primary.message, /Content-Type/);
      } else {
        assert.equal(evidence.kind, "child");
        assert.ok(argv.spawns.includes(evidence.child));
        assert.equal(evidence.child.closed, false);
        assert.equal(evidence.child.kills.length, 1);
        assert.ok(
          evidence.killCause instanceof Error && containsCause(evidence.cause, evidence.killCause),
        );
        assert.ok(evidence.child.writes.every((write) => write.acknowledged));
      }
      expectedDrain.set(owner, evidence);
    },
    timerCount() {
      return [...timers.values()].filter((row) => !row.signalOnly).length;
    },
    async close() {
      assert.equal(state.deferred.size, 0, "Original controlled gates settle in the body");
      assert.equal(fetchPlans.length, 0);
      assert.equal(state.denied, 0);
      assert.deepEqual(state.portFailures, []);
      assert.equal([...timers.values()].filter((row) => !row.signalOnly).length, 0);
      assert.deepEqual([...state.loaded].sort(), Object.keys(sourcePins).sort());
      argv.assertSettled();
      for (const row of state.streams) {
        if (row.released) continue;
        assert.ok(
          [...expectedDrain.values()].some(
            (proof) => proof.kind === "reader" && proof.response.fixture === row,
          ),
        );
      }
      for (const row of argv.spawns) {
        if (row.closed) continue;
        assert.ok(
          [...expectedDrain.values()].some(
            (proof) => proof.kind === "child" && proof.child === row,
          ),
        );
      }
      const descriptorFailures = state.descriptorFailures ?? [];
      assert.equal(descriptorFailures.length, argv.descriptors.size);
      for (const row of argv.descriptors.values()) {
        const proof = descriptorFailures.find((entry) => entry.row === row);
        assert.ok(proof && row.reads === 1 && row.closes === 1);
        assert.equal(proof.readCause, row.readError);
        assert.equal(proof.closeCause, row.closeError);
        assert.ok(
          containsCause(proof.cause, row.readError) && containsCause(proof.cause, row.closeError),
        );
      }
      for (const owner of state.owners) {
        if (expectedDrain.has(owner)) continue;
        owner.close();
        const originalDrain = owner.drain();
        await originalDrain;
      }
      assert.equal(state.deferred.size, 0);
      assert.deepEqual(state.portFailures, []);
      argv.assertSettled();
      assert.ok([...timers.values()].every((row) => row.signalOnly));
      state.remainingSignalOnlyDeadlines = [...timers];
      state.retainedFaultCount = expectedDrain.size + argv.descriptors.size;
      state.closed = state.retainedFaultCount === 0;
      state.completed = true;
    },
  };
}

export async function withTransportFixture(options, run) {
  if (retainedFailure !== undefined) throw retainedFailure.cause;
  let fixture;
  try {
    fixture = await createTransportFixture(options);
    await run(fixture);
    await fixture.close();
    if (fixture.state.retainedFaultCount > 0) retainedFaultFixtures.add(currentFixture);
    currentFixture = undefined;
  } catch (cause) {
    retainedFailure = { fixture, allocation: currentFixture, cause };
    throw cause;
  }
}
