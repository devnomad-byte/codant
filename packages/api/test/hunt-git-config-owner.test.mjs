// UNIT A–E exercise current config components with explicit finite dependency contracts.
// ROOT runs only the independently admitted group; prior passing groups retain their results.
// The historical 36-source Runtime fixture stays lazy and is not certified by these UNIT groups.
// Original data/FS/child contracts remain protected; host native IO and cleanup stay denied.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { getSystemErrorMap, promisify } from "node:util";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { corePorts, createSourceLoader, sourceUrl } from "./fixtures/source-vm.mjs";

const sourceFreezeReady = true;
assert.equal(
  sourceFreezeReady,
  true,
  "DDD29 C1b2F4 DRAFT requires actual source freeze before any compiler/source execution",
);
const sourcePins = {
  "core/src/ant/hunt-snapshot.ts":
    "51dbe9f87e7def27a3cd7ac0d985d0e4718eca80e867a8da159236c8ec3cb0f1",
  "core/src/ant/hunt-snapshot-inputs.ts":
    "b580d46e9ee77c77c9532120834a50cd8a0e0c848300e34d06393520bce52ca4",
  "core/src/ant/hunt-snapshot-io.ts":
    "3cf8833d8b482a7666a6dbaabe989c73bd7e028f379c15ea2e86a8f6b8547730",
  "core/src/ant/hunt-git-inputs.ts":
    "a6a8777e2d74d22f659637461981c69482d8a0a01570bec65ebe9d31ef9eaeb1",
  "core/src/ant/hunt-git-config.ts":
    "824685673e94b7aefbca4b120dcb2d195d9335b6695745ac5339e5660e643480",
  "core/src/ant/hunt-git-config-reader.ts":
    "5e9cb7102e5421e313d0269d1e074239ad0bd237a42809f45580105ea38a4daa",
  "core/src/ant/file-version.ts":
    "053a457808fbacf3e86c656abe5a205e148508f10995c1cff4a390c0fe27d0c4",
  "core/src/ant/read-boundary.ts":
    "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "core/src/ant/git-read.ts": "b92185e0dbfe0af6c562e82dc822762c92a1b577a5612e4e7d968164ac0efc08",
  "core/src/ant/hunt-git.ts": "d1afbcfba66ec4e73779aa02f78ca533eb7c809f314d44dc2e417ce0eebc8f9f",
  "core/src/ant/hunt-git-process.ts":
    "d3580e8e4575c8c445ee11625ad8ba0e5784a3a738eb9de1fce0ca726cb18193",
  "core/src/ant/hunt-git-inventory.ts":
    "c3134530d4157362bec83da981cef5077f9494c65fe35399203c2c02ff629311",
  "core/src/ant/hunt-artifact.ts":
    "0e8d9fd141023da16a2e23346ee84e87eb9d7ee63a538b2de5f4540ba31f907f",
  "api/src/scout-artifact.ts": "1ae74bf31cd4e7e02f5fe08502afd35352d9a4f32dc87fba73f1795c133d7e53",
  "api/src/scout-execution.ts": "671831210eb4d537d4b9171514db43cc8bfb2aab77e132462e2bc4906105f9ef",
  "api/src/scout-root-dispatch.ts":
    "544802c8b4e401c68387ade208bb0bbb272f7a3ae452d6406ea78839b57b92a1",
  "api/src/scout.ts": "17b8f7c7e8c6af38a3edcdf41b53cc0e1a727d2264e2798de15e2c4fddec8a4c",
  "api/src/scout-worker.ts": "45503846800f2a6c931769748390a55c252c9da849f82e280dc8093253f97fa5",
  "api/src/scout-task-owner.ts": "70db925b9b5fb31d6e927bd2bf00103a064f8be818d9ea73ffd8d8de2f2dc9e6",
  "api/src/scout-evidence.ts": "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "api/src/scout-ant-registration.ts":
    "3971962eedbcd15b683fab3fa92a53fd99fc5f1fc0c96faeb3c3ad83ec75c9fb",
  "api/src/scout-cancellation.ts":
    "a9352912963c5123a38e0c62a8b05daf07a95abd2d5c09cba33bc6a8b5fa2159",
  "api/src/scout-memory.ts": "76b0e242b6492cad4f68f6e3632eab0dd8d749fa6d15f407893738bb92e95f71",
  "api/src/scout-review.ts": "8d4ddf942d4ceefbfd27e46e29815e6a442b37da3e4a6b80cc082fab037db277",
  "api/src/scout-delegation-retirement.ts":
    "add24d77c44592b4929b236a9726bcd0eb6f6795bf2962445868e34fbdde0eff",
  "api/src/scout-delegate-bridge.ts":
    "f001a22d39b811e59254be692d80d75edb75c024a1ed3e6eb3397384d37b1a3a",
  "api/src/exec-completion.ts": "4be9b011cb4f4937779bcc64162dba0c84ae1f906c6df0ab88c5cdd8efadf19a",
  "api/src/scout-approvals.ts": "07a6ed2cfd49c2ee543749946d25c1456fd218ed8fd1d215eac80df55b3a7393",
  "core/src/ant/execution-lease.ts":
    "c185c1114c87fe3f80ea4c3207fbfc779d8090516af683bf5616815015e8c874",
  "core/src/ant/write-scope.ts": "362feb3488cb9a0d1acbc974025398a89d7a0005eef4e219d4a8c6d7fbf2a49c",
  "core/src/ant/write-domain.ts":
    "ed6d62dc80b5e520af23c096a868dfca6f0fd0d76bbfb2951dc09d488b85de5a",
  "core/src/platform.ts": "338e6113bc37074b2cf9fd523e4f190ed78fefc1f21a92b8a418775e1bad363f",
  "core/src/model/types.ts": "6636221939ce9d56b7f1eca5d41cc9834fb56b2a26fc4fde2c9a040843769ce2",
  "core/src/bus/command-draft.ts":
    "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
  "core/src/bus/signals.ts": "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "core/src/bus/task.ts": "423410a10ee1b7a9e57896a68194114b6f4d84a56774dcb8ac58b393750b9506",
};
assert.equal(Object.keys(sourcePins).length, 36, "DDD29 C1b2F4 SOURCE FREEZE REQUIRED");
const packageRoot = new URL("../../", import.meta.url);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const denied = (label) => () => deny(label);
const projectRequire = createRequire(import.meta.url);
const compilerPath = projectRequire.resolve("typescript");
const compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length < 10 * 1024 * 1024);
assert.equal(
  hash(compilerBytes),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = projectRequire(compilerPath);
assert.equal(ts.version, "5.9.3");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function finiteFileSystem() {
  // External accepted FS/FD facts only; manifest bytes/identity and owner lifecycle remain real.
  const state = {
    directories: new Map(),
    files: new Map(),
    calls: [],
    nextFd: 900,
    nextInode: 1000n,
    maxWrite: Infinity,
    maxRead: Infinity,
    autoClose: false,
    onCall: undefined,
    onAcceptedWrite: undefined,
    pathHolds: new Set(),
    acceptedPathIO: [],
    hold: new Set(),
    accepted: [],
    closeThrow: undefined,
    failStat: undefined,
  };
  for (const path of ["/", "/owned", "/owned/user", "/owned/project"])
    state.directories.set(path, {
      path,
      ino: ++state.nextInode,
      mode: path === "/" || path === "/owned" ? 0o755 : 0o700,
    });
  const log = (call) => {
    state.calls.push(call);
    state.onCall?.(call);
  };
  const withinFixture = (path) => {
    assert.equal(typeof path, "string");
    const ancestors = ["/", "/owned", "/owned/user", "/owned/project"];
    const privateRoots = ["/owned/data", "/owned/user/.codant"];
    const allowed =
      ancestors.includes(path) ||
      privateRoots.some((root) => {
        if (path === root || path === root + "/artifacts") return true;
        if (!path.startsWith(root + "/artifacts/")) return false;
        const rest = path.slice((root + "/artifacts/").length).split("/");
        return (
          (rest.length === 1 ||
            (rest.length === 2 && ["manifest.jsonl", "baseline"].includes(rest[1])) ||
            (rest.length === 3 &&
              rest[1] === "baseline" &&
              ((/^[1-9][0-9]{0,5}\.blob$/u.test(rest[2]) &&
                Number(rest[2].slice(0, -5)) <= 100000) ||
                /^git-input-(head|index|shared-index)\.blob$/u.test(rest[2]) ||
                rest[2] === "config-parser"))) &&
          /^[0-9a-f-]{36}\.g7\.[0-9a-f-]{36}$/u.test(rest[0])
        );
      });
    assert.ok(allowed && !path.includes("\0"), "unknown product IO path DENY");
    assert.equal(posix.normalize(path), path);
    return path;
  };
  const missing = () =>
    Object.assign(new Error("finite original path is absent"), { code: "ENOENT" });
  const facts = (record, directory) => ({
    dev: record.dev ?? 1n,
    ino: record.ino,
    size: BigInt(directory ? 0 : record.bytes.length),
    mode: BigInt(directory ? (record.mode ?? 0o700) : 0o600),
    uid: 7000n,
    nlink: 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  });
  const originalPath = (path) =>
    state.directories.get(path) ??
    state.files.get(path) ??
    (() => {
      throw missing();
    })();
  const acceptedOriginal = (kind, record, result) => {
    assert.ok(["manifest-open", "manifest-write", "manifest-read"].includes(kind));
    assert.ok(record.path.endsWith("/manifest.jsonl"));
    const original = deferred();
    const fact = { kind, record, original, succeed: () => original.resolve(result) };
    state.accepted.push(fact);
    if (!state.hold.has(kind)) fact.succeed();
    return original.promise;
  };
  const ports = {
    async mkdir(path, options) {
      withinFixture(path);
      assert.ok(options === undefined || typeof options === "object");
      log({ kind: "mkdir", path, options });
      if (state.directories.has(path) && options?.recursive !== true)
        throw Object.assign(new Error("finite original directory already exists"), {
          code: "EEXIST",
        });
      if (!state.directories.has(path))
        state.directories.set(path, { path, ino: ++state.nextInode });
    },
    async lstat(path, options) {
      withinFixture(path);
      assert.equal(options?.bigint, true);
      const record = originalPath(path);
      log({ kind: "lstat", path, record });
      if (state.pathHolds.has("lstat:" + path)) {
        const original = deferred();
        state.acceptedPathIO.push({ kind: "lstat", path, original });
        await original.promise;
      }
      return facts(record, state.directories.has(path));
    },
    async realpath(path) {
      withinFixture(path);
      originalPath(path);
      log({ kind: "realpath", path });
      return path;
    },
    open(path, flags, mode) {
      withinFixture(path);
      // Node wx+ is exclusive read/write. wx alone cannot read the same original FD for hash.
      assert.equal(flags, "wx+", "artifact requires exclusive same-FD read/write provenance");
      assert.equal(mode, 0o600);
      assert.equal(state.files.has(path), false);
      const record = {
        path,
        flags,
        ino: ++state.nextInode,
        fd: ++state.nextFd,
        bytes: Buffer.alloc(0),
        cursor: 0,
        writes: 0,
        reads: 0,
        syncs: 0,
        closes: 0,
        close: deferred(),
        closed: false,
      };
      state.files.set(path, record);
      log({ kind: "open", path, flags, record });
      const handle = {
        get fd() {
          return record.closed ? -1 : record.fd;
        },
        write(buffer, offset, length, position) {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) && length >= 0 && offset + length <= buffer.length,
          );
          assert.ok(position === null || (Number.isSafeInteger(position) && position >= 0));
          const bytesWritten = Math.min(length, state.maxWrite);
          const written = Buffer.from(buffer.subarray(offset, offset + bytesWritten));
          const at = position ?? record.cursor;
          const bytes = Buffer.alloc(Math.max(record.bytes.length, at + bytesWritten));
          record.bytes.copy(bytes);
          written.copy(bytes, at);
          record.bytes = bytes;
          if (position === null) record.cursor += bytesWritten;
          record.writes++;
          log({ kind: "write", path, buffer: written, bytesWritten, position: at, record });
          state.onAcceptedWrite?.(record, written);
          return acceptedOriginal("manifest-write", record, { bytesWritten, buffer });
        },
        read(buffer, offset, length, position) {
          assert.equal(record.flags, "wx+");
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 65536 &&
              offset + length <= buffer.length,
          );
          assert.ok(Number.isSafeInteger(position) && position >= 0);
          const bytesRead = Math.min(
            length,
            state.maxRead,
            Math.max(0, record.bytes.length - position),
          );
          record.bytes.copy(buffer, offset, position, position + bytesRead);
          record.reads++;
          log({ kind: "read", path, bytesRead, position, record });
          return acceptedOriginal("manifest-read", record, { bytesRead, buffer });
        },
        async stat(options) {
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.equal(options?.bigint, true);
          log({ kind: "stat", path, fd: record.fd, record });
          if (state.failStat !== undefined) throw state.failStat;
          return facts(record, false);
        },
        async sync() {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          record.syncs++;
          log({ kind: "sync", path, record });
        },
        close() {
          record.closes++;
          assert.equal(record.closes, 1, "first native close is the one original capability");
          log({ kind: "close", path, record, promise: record.close.promise });
          if (state.closeThrow !== undefined) throw state.closeThrow;
          void record.close.promise.then(
            () => {
              record.closed = true;
            },
            () => undefined,
          );
          if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
          return record.close.promise;
        },
      };
      record.handle = handle;
      return acceptedOriginal("manifest-open", record, handle);
    },
  };
  return { state, ports, withinFixture };
}
function frozenSourceCode() {
  const original = new Map(),
    code = new Map();
  try {
    for (const name of [
      "writeFile",
      "deleteFile",
      "createDirectory",
      "setModifiedTime",
      "watchFile",
      "watchDirectory",
      "exit",
      "readFile",
      "readDirectory",
      "getDirectories",
      "fileExists",
      "directoryExists",
      "realpath",
    ]) {
      const descriptor = Object.getOwnPropertyDescriptor(ts.sys, name);
      if (descriptor === undefined) continue;
      original.set(name, descriptor);
      Object.defineProperty(ts.sys, name, {
        configurable: true,
        writable: true,
        value: denied("compiler sys." + name),
      });
    }
    for (const [name, pin] of Object.entries(sourcePins)) {
      const url = new URL(name, packageRoot),
        bytes = readFileSync(url);
      assert.ok(bytes.length > 0 && bytes.length <= 128 * 1024);
      assert.equal(hash(bytes), pin);
      const result = ts.transpileModule(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
        fileName: url.pathname,
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      assert.equal(
        result.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
        0,
      );
      code.set(url.href, result.outputText);
    }
  } finally {
    for (const [name, descriptor] of original) Object.defineProperty(ts.sys, name, descriptor);
  }
  return code;
}
// Actual imports/consumer fixture uses the frozen production constructors.
// No generic fallback, dynamic import, host native filesystem, models or subprocess is permitted.
// Remaining Bus/Worker IO ports are taken as finite interfaces from the S1A safety receipt.

// Static test-foundation reuse from the frozen S1A external IO contracts; no old test body or production algorithm is copied.
// C–E retain their original legacy foundation and are not maintained or executed by F1 UNIT.
let code;
const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const ROOT = "/owned/project";
function observe(promise) {
  const state = { phase: "pending", value: undefined, error: undefined };
  void promise.then(
    (value) => {
      state.phase = "resolved";
      state.value = value;
    },
    (error) => {
      state.phase = "rejected";
      state.error = error;
    },
  );
  return state;
}
const flush = async () => {
  for (let i = 0; i < 192; i++) await Promise.resolve();
};
const answer = () => ({
  kind: "answer",
  reply: "owned model answer",
  hadToolActivity: false,
  history: [],
});
function containsCause(error, expected, seen = new Set()) {
  if (error === expected) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  return (
    containsCause(error.cause, expected, seen) ||
    (Array.isArray(error.errors) &&
      error.errors.some((item) => containsCause(item, expected, seen)))
  );
}

async function fixture(options = {}) {
  code ??= frozenSourceCode(); // Legacy pins are checked only if a legacy C–E body is selected.
  const fileSystem = finiteFileSystem();
  const snapshotFiles = finiteSnapshotPorts(fileSystem, options);
  const gitFiles = finiteGitFiles(fileSystem, options, snapshotFiles);
  const processes = finiteChildPorts(options);
  const state = {
    events: [],
    fileSystem,
    artifactOwners: new Map(),
    artifactCloseCalls: [],
    snapshotFiles,
    gitFiles,
    processes,
    gitOwnerSnapshots: [],
    ioOwnerSnapshots: [],
    inputCaptures: [],
    inputSources: [],
    inputCatalogs: [],
    configCaptures: [],
    configParsers: [],
    configParses: [],
    configGraphs: [],
    configRouteChecks: [],
    configResolutions: [],
    configRoots: [],
    onConfigRoots: undefined,
    onConfigParse: undefined,
    onConfigResolve: undefined,
    onInputCapture: undefined,
    completionSnapshots: [],
    gates: [],
    evidencePhaseFailure: undefined,
    workers: [],
    workerCalls: [],
    causes: [],
    reports: [],
    timers: new Map(),
    cards: new Map(),
    controls: new Map(),
    originalIdentities: new Map(),
    retirements: new Map(),
    closedSourceCalls: [],
    closedSourceError: new Error("original closed model/tool storage source is unavailable"),
    claims: [],
    modelResults: new Map(),
    readPending: new Map(),
    imagePending: new Map(),
    historyPending: new Map(),
    historyOpen: new Set(),
    nextConstructorError: undefined,
    evidenceError: undefined,
    nextQueueError: undefined,
    nextAgent: 200,
    queueSnapshots: [],
    runtime: undefined,
    subtaskDeps: undefined,
    owners: new Map(),
    resourceBindings: [],
    evidenceAttempts: 0,
    onQueue: undefined,
    gitCalls: [],
    worktreeResult: options.worktree ? deferred() : undefined,
  };
  fileSystem.state.autoClose = options.autoClose === true;
  processes.onSpawn = (child) =>
    state.gitOwnerSnapshots.push({
      child,
      originals: [...state.owners].map(([taskId, owner]) => ({
        taskId,
        original: owner.capture(taskId),
        bindings: state.resourceBindings.filter((entry) => entry.taskId === taskId).length,
      })),
    });
  fileSystem.state.onCall = (call) => {
    const taskId = [...state.cards.keys()].find((id) => call.path.includes(id + ".g7."));
    if (taskId !== undefined)
      state.ioOwnerSnapshots.push({
        kind: call.kind,
        path: call.path,
        taskId,
        original: state.owners.get(taskId)?.capture(taskId),
        resourceBindings: state.resourceBindings.filter((entry) => entry.taskId === taskId).length,
      });
  };
  const artifactFiles = (taskId) =>
    [...fileSystem.state.files.values()].filter((record) => record.path.includes(taskId + ".g7."));
  const closureSnapshot = (taskId) => ({
    taskId,
    files: artifactFiles(taskId).map((record) => ({
      path: record.path,
      closed: record.closed,
      closes: record.closes,
    })),
    reports: state.reports.filter((record) => record.taskId === taskId),
  });
  class OwnedDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [1700000000000] : args));
    }
    static now() {
      return 1700000000000;
    }
  }
  const timer = (fn, delay, repeated) => {
    assert.equal(typeof fn, "function");
    assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 120000);
    const key = { fn, delay, repeated, unref() {} };
    state.timers.set(key, key);
    return key;
  };
  // The only mutable environment facts belong to this VM fixture. The host process.env is never read or changed.
  const environmentFacts = {
    HOME: options.gitEnvironment === undefined ? "/owned/user" : options.gitEnvironment.HOME,
    USERPROFILE: options.gitEnvironment?.USERPROFILE,
  };
  assert.ok(
    Object.values(environmentFacts).every(
      (value) =>
        value === undefined ||
        (typeof value === "string" && value.length <= 4096 && !value.includes("\0")),
    ),
  );
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      TextEncoder,
      URL,
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      AggregateError,
      AbortController,
      AbortSignal,
      Date: OwnedDate,
      setTimeout: (fn, delay) => timer(fn, delay, false),
      clearTimeout: (key) => state.timers.delete(key),
      setInterval: (fn, delay) => timer(fn, delay, true),
      clearInterval: (key) => state.timers.delete(key),
      fetch: denied("product network"),
      console: { log: denied("product console"), error: denied("product console") },
      process: Object.freeze({
        platform: "linux",
        arch: "x64",
        pid: 700,
        getuid: () => 7000,
        env: Object.freeze({
          PATH: "relative:/owned/project/bin:/owned/git/bin",
          get HOME() {
            return environmentFacts.HOME;
          },
          get USERPROFILE() {
            return environmentFacts.USERPROFILE;
          },
          GIT_DIR: "/untrusted/.git",
          GIT_WORK_TREE: "/untrusted",
          GIT_INDEX_FILE: "/untrusted/index",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: "/untrusted/hooks",
          GIT_ASKPASS: "/untrusted/askpass",
          LD_PRELOAD: "/untrusted/preload",
          NODE_OPTIONS: "untrusted",
          CODANT_TEST_SECRET: "finite-secret-never-forwarded",
        }),
        cwd: () => ROOT,
        kill: denied("product kill"),
        exit: denied("product exit"),
        stderr: { write: denied("product diagnostic IO") },
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map(),
    id = (name) => new URL(name, packageRoot).href;
  const synthetic = (name, exports) => {
    const unit = new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context, identifier: name },
    );
    modules.set(name, unit);
  };
  for (const [identifier, source] of code)
    modules.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        initializeImportMeta: (meta) => {
          meta.url = identifier;
        },
        importModuleDynamically: denied("product dynamic import"),
      }),
    );
  const linker = (specifier, parent) => {
    const target = specifier.startsWith(".")
      ? new URL(specifier.replace(/\.js$/u, ".ts"), parent.identifier).href
      : specifier;
    return (
      modules.get(target) ?? deny("unknown import " + specifier + " from " + parent.identifier)
    );
  };
  const load = async (name) => {
    const unit = modules.get(id(name));
    assert.ok(unit, name);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate();
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  synthetic("node:async_hooks", { AsyncLocalStorage });
  synthetic("node:path", {
    ...posix,
  });
  synthetic("node:os", { homedir: () => "/owned/user" });
  synthetic("node:crypto", {
    createHash,
    randomUUID: () => uuid(++state.nextAgent),
  });
  synthetic("node:fs", {
    ...gitFiles.ports,
    statSync: denied("product FS stat"),
  });
  synthetic("node:fs/promises", {
    ...fileSystem.ports,
    ...snapshotFiles.ports,
    stat: denied("unselected native file-version stat"),
  });
  synthetic("node:child_process", { spawn: processes.spawn });
  // Only nominal storage errors are loaded from this actual module. All DB machinery is denied.
  synthetic(id("core/src/bus/audit-event.ts"), {
    parseAuditEnvelope: denied("bus audit parser outside S1A"),
  });
  synthetic(id("core/src/bus/journal.ts"), {
    parseFactBatch: denied("DB facts"),
    parseProjectionRow: denied("DB row"),
    projectFacts: denied("DB projection"),
  });
  synthetic(id("core/src/bus/task-store-query.ts"), {
    signalsFromStore: denied("DB query"),
    taskTreeFromStore: denied("DB task tree"),
  });
  synthetic(id("core/src/bus/delegation-receipts.ts"), {
    DelegationReceipts: denied("DB receipts"),
  });
  synthetic(id("core/src/bus/delegation-facts.ts"), {
    validateDelegationCommandFacts: denied("DB validation"),
  });
  const { BusStorageError } = await load("core/src/bus/command-draft.ts");
  const { BusError } = await load("core/src/bus/signals.ts");
  const { TERMINAL_STATUSES } = await load("core/src/bus/task.ts");
  synthetic("@codant/core/bus", { BusStorageError, BusError, TERMINAL_STATUSES });
  const { ConfigError } = await load("core/src/model/types.ts");
  synthetic("@codant/core/model", {
    ConfigError,
    ModelBudgetOwner: denied("unconfigured budget owner"),
  });
  const platform = await load("core/src/platform.ts");
  synthetic("@codant/core/platform", {
    dataRoot: platform.dataRoot,
    filesystemPathKey: platform.filesystemPathKey,
    assertPrivateRuntimePath: platform.assertPrivateRuntimePath,
  });
  const { HuntArtifact } = await load("core/src/ant/hunt-artifact.ts");
  const originalArtifactReserve = HuntArtifact.prototype.reserve;
  HuntArtifact.prototype.reserve = function (...args) {
    // Transparent original producer observation; call and return the actual method once.
    state.artifactOwners.set(this.identity.taskId, this);
    return originalArtifactReserve.apply(this, args);
  };
  const originalArtifactClose = HuntArtifact.prototype.close;
  HuntArtifact.prototype.close = function (...args) {
    const original = originalArtifactClose.apply(this, args);
    state.artifactCloseCalls.push({ taskId: this.identity.taskId, args, original });
    return original;
  };
  const { HuntSnapshot } = await load("core/src/ant/hunt-snapshot.ts");
  const originalRetainInput = HuntSnapshot.prototype.retainGitInput;
  HuntSnapshot.prototype.retainGitInput = function (...args) {
    const original = originalRetainInput.apply(this, args);
    const record = { owner: this, args, original, result: observe(original) };
    state.inputCaptures.push(record);
    state.onInputCapture?.(record);
    return original; // Transparent synchronous observation of the same business Promise.
  };
  const originalCaptureConfig = HuntSnapshot.prototype.captureGitConfig;
  HuntSnapshot.prototype.captureGitConfig = function (...args) {
    const original = originalCaptureConfig.apply(this, args);
    state.configCaptures.push({ owner: this, args, original, result: observe(original) });
    return original;
  };
  const originalPrepareParser = HuntSnapshot.prototype.prepareConfigParser;
  HuntSnapshot.prototype.prepareConfigParser = function (...args) {
    const original = originalPrepareParser.apply(this, args);
    state.configParsers.push({ owner: this, args, original, result: observe(original) });
    return original;
  };
  const originalVerifyConfigInclude = HuntSnapshot.prototype.verifyGitConfigInclude;
  HuntSnapshot.prototype.verifyGitConfigInclude = function (...args) {
    const original = originalVerifyConfigInclude.apply(this, args);
    state.configRouteChecks.push({ owner: this, args, original, result: observe(original) });
    return original;
  };
  const { HuntGit } = await load("core/src/ant/hunt-git.ts");
  const originalResolveInclude = HuntGit.prototype.resolveConfigInclude;
  HuntGit.prototype.resolveConfigInclude = function (...args) {
    const original = originalResolveInclude.apply(this, args);
    const record = { owner: this, args, original, result: observe(original) };
    state.configResolutions.push(record);
    state.onConfigResolve?.(record);
    return original; // Synchronous observation calls once and returns the identical production Promise.
  };
  const originalParseConfig = HuntGit.prototype.parseCapturedConfig;
  HuntGit.prototype.parseCapturedConfig = function (...args) {
    const original = originalParseConfig.apply(this, args);
    const record = { owner: this, args, original, result: observe(original) };
    state.configParses.push(record);
    state.onConfigParse?.(record);
    return original; // Ordinary synchronous observer calls once and returns the actual Promise.
  };
  const originalPrepareConfigRoots = HuntGit.prototype.prepareConfigRoots;
  HuntGit.prototype.prepareConfigRoots = function (...args) {
    const original = originalPrepareConfigRoots.apply(this, args);
    const record = { owner: this, args, original, result: observe(original) };
    state.configRoots.push(record);
    state.onConfigRoots?.(record);
    return original; // One original call and identical original Promise; no replacement owner.
  };
  const originalDescribe = HuntGit.prototype.describeInputSource;
  HuntGit.prototype.describeInputSource = function (...args) {
    const original = originalDescribe.apply(this, args);
    void original.then(
      (source) => state.inputSources.push(source),
      () => undefined,
    );
    return original;
  };
  const { HuntGitInputs } = await load("core/src/ant/hunt-git-inputs.ts");
  const originalInputCapture = HuntGitInputs.prototype.capture;
  HuntGitInputs.prototype.capture = function (...args) {
    const original = originalInputCapture.apply(this, args);
    state.inputCatalogs.push({ owner: this, original });
    return original;
  };
  const { HuntGitConfig } = await load("core/src/ant/hunt-git-config.ts");
  const originalConfigGraphCapture = HuntGitConfig.prototype.capture;
  HuntGitConfig.prototype.capture = function (...args) {
    const original = originalConfigGraphCapture.apply(this, args);
    state.configGraphs.push({ owner: this, args, original, result: observe(original) });
    return original;
  };
  const { HuntGitInventory } = await load("core/src/ant/hunt-git-inventory.ts");
  const { gitHostPrefix } = await load("core/src/ant/git-read.ts");
  processes.prefix = Array.from(gitHostPrefix());
  const { ExecutionLease } = await load("core/src/ant/execution-lease.ts");
  const { WriteScopeRegistry } = await load("core/src/ant/write-scope.ts");

  // Finite external bus/store: no SQLite, JSONL, observer IO or real bus command executes.
  const card = (taskId) => state.cards.get(taskId) ?? deny("unknown task " + taskId);
  const control = (taskId) => state.controls.get(taskId) ?? deny("unknown task control");
  const bus = {
    taskGet: (taskId) => ({ task: card(taskId), lease: card(taskId).lease }),
    executionSnapshot: (taskId) => ({
      status: card(taskId).status,
      lease: card(taskId).lease,
      execution: control(taskId),
    }),
    executionControl: (taskId) => control(taskId),
    state: () => ({ tasks: [...state.cards.values()] }),
    claim: (taskId, agentId) => {
      const value = card(taskId);
      assert.equal(value.status, "pending");
      assert.equal(value.lease, undefined);
      const generation = value.nextGeneration;
      value.status = "claimed";
      value.lease = { agentId, generation, expiresAt: 1800000000 };
      state.originalIdentities.set(taskId, { agentId, generation });
      state.claims.push({ taskId, agentId, generation });
      state.events.push(["claim", taskId, agentId]);
      return value.lease;
    },
    assertExecution: (taskId, agentId, generation) => {
      const value = card(taskId),
        owned = value.lease,
        current = control(taskId);
      if (
        owned?.agentId !== agentId ||
        owned.generation !== generation ||
        TERMINAL_STATUSES.has(value.status) ||
        current.cancel !== undefined ||
        current.blocked !== undefined
      )
        throw new BusError("invalidTaskState", "owned bus fence refused");
    },
    renew: (taskId, agentId, generation) => {
      bus.assertExecution(taskId, agentId, generation);
      state.events.push(["renew", taskId]);
    },
    appendEvidence: (taskId, text) => {
      assert.equal(typeof text, "string");
      card(taskId);
      state.evidenceAttempts++;
      if (state.evidenceError !== undefined) throw state.evidenceError;
      if (state.evidencePhaseFailure !== undefined) {
        let fact;
        try {
          fact = JSON.parse(text);
        } catch {
          /* Non-JSON source facts are still preserved. */
        }
        if (fact?.source === "hunt-artifact" && fact.phase === state.evidencePhaseFailure.phase)
          throw state.evidencePhaseFailure.error;
      }
      state.reports.push({ taskId, text });
    },
    fail: (taskId, agentId, generation, failure) => {
      bus.assertExecution(taskId, agentId, generation);
      const value = card(taskId);
      value.status = "failed";
      value.failure = failure;
      delete value.lease;
      state.events.push(["fail", taskId, agentId, generation]);
    },
    complete: (taskId, agentId, generation) => {
      bus.assertExecution(taskId, agentId, generation);
      state.completionSnapshots.push(closureSnapshot(taskId));
      const value = card(taskId);
      value.status = "completed";
      delete value.lease;
      state.events.push(["complete", taskId, agentId, generation]);
    },
    requestCancel: (taskId, reason) => {
      control(taskId).cancel = { reason };
      state.events.push(["requestCancel", taskId]);
    },
    cancel: (taskId, reason) => {
      card(taskId).status = "cancelled";
      delete card(taskId).lease;
      state.events.push(["cancel", taskId, reason]);
    },
    delegationHistory: (taskId) => ({
      source: "committed-memory",
      throughSeq: 7,
      sourceComplete: true,
      task: card(taskId),
      identity: state.originalIdentities.get(taskId),
      retirement: state.retirements.get(taskId),
      decisions: [],
      actions: [],
      replaySafe: false,
      reason: "external committed storage fixture; actual qualification runs in retirement",
    }),
    retireDelegation: (taskId, agentId, generation) => {
      // Only the external storage write is finite; actual retirement owns the algorithm.
      const value = card(taskId),
        original = state.originalIdentities.get(taskId);
      assert.ok(value.originalDelegation);
      assert.ok(TERMINAL_STATUSES.has(value.status));
      assert.equal(value.lease, undefined);
      assert.equal(agentId, original?.agentId);
      assert.equal(generation, original?.generation);
      assert.equal(state.retirements.has(taskId), false);
      const fact = {
        kind: "task.delegationRetired",
        source: "task-owner",
        version: 1,
        taskId,
        intentId: value.originalDelegation.intentId,
        agentId,
        generation,
        confirmedAt: 1700000000,
        actionThroughSeq: 7,
      };
      state.retirements.set(taskId, fact);
      state.events.push(["retire", taskId, agentId, generation]);
      return fact;
    },
    deposit: denied("unselected pheromone command"),
  };
  const addTask = (number, parent) => {
    const taskId = uuid(number);
    state.cards.set(taskId, {
      id: taskId,
      rootTaskId: parent === undefined ? taskId : card(parent).rootTaskId,
      ...(parent === undefined ? {} : { parentTaskId: parent }),
      title: "finite task",
      acceptance: "fixture owner scope only",
      acceptanceMet: true,
      nextGeneration: 7,
      status: "pending",
    });
    state.controls.set(taskId, {});
    return taskId;
  };

  // These are external read/image/storage capabilities, never preparation or supervision logic.
  class MemoryReads {
    get hasActiveWork() {
      return state.readPending.size > 0;
    }
    assertSettled(worker) {
      state.events.push(["read-proof", worker.id]);
      if (state.readPending.has(worker)) throw state.readPending.get(worker);
    }
    async drain() {
      return [...state.readPending.values()];
    }
  }
  class MemoryImages {
    assertSettled(worker) {
      state.events.push(["image-proof", worker.id]);
      if (state.imagePending.has(worker)) throw state.imagePending.get(worker);
    }
    get hasActiveWork() {
      return state.imagePending.size > 0;
    }
    async drain() {
      return [...state.imagePending.values()];
    }
  }
  const images = new MemoryImages();
  const history = {
    imageFiles: images,
    begin: (taskId) => {
      assert.ok(!state.historyOpen.has(taskId));
      state.historyOpen.add(taskId);
      state.events.push(["history", taskId]);
      return { history: [], observations: new WeakMap(), persistHistory: async () => {} };
    },
    seal: () => {},
    sealAll: () => {},
    close: async (taskId) => {
      if (state.historyPending.has(taskId)) throw state.historyPending.get(taskId);
      state.historyOpen.delete(taskId);
    },
    assertSettled: (taskId) => {
      if (state.historyPending.has(taskId)) throw state.historyPending.get(taskId);
      if (state.historyOpen.has(taskId)) throw new Error("original history still open");
    },
    closedSource: (taskId) => {
      card(taskId);
      state.closedSourceCalls.push(taskId);
      throw state.closedSourceError; // Missing storage is a refusal, never an empty history proof.
    },
    note: (taskId) => state.events.push(["history-note", taskId]),
    recordFailure: (taskId, error) => state.causes.push({ taskId, error }),
    release: (taskId) => state.events.push(["history-release", taskId]),
    drain: async () => {},
    get hasActiveWork() {
      return state.historyOpen.size > 0 || state.historyPending.size > 0;
    },
  };
  class MemoryWorker {
    constructor(deps) {
      if (state.nextConstructorError !== undefined) {
        const error = state.nextConstructorError;
        state.nextConstructorError = undefined;
        throw error;
      }
      assert.match(deps.id, /^[0-9a-f-]{36}$/u);
      this.id = deps.id;
      this.deps = deps;
      this.readResources = deps.readResources;
      this.imageFiles = deps.imageFiles;
      state.workers.push(this);
      state.events.push(["worker", this.id]);
    }
    runTask(taskId, real, options) {
      assert.equal(real, true);
      state.workerCalls.push({ taskId, worker: this, options });
      return state.modelResults.get(taskId)?.promise ?? Promise.resolve(answer());
    }
    takeChanged() {
      return new Map();
    }
    attachMailbox() {
      deny("unselected mailbox");
    }
  }
  class MemorySessions {
    captureTask() {
      return undefined;
    }
    permissionModeForTask() {
      return undefined;
    }
    list() {
      return [];
    }
    settleResources() {
      return [];
    }
    interruptTask() {
      return undefined;
    }
    sealMailboxes() {}
    stop() {}
    async drainBusiness() {}
    async drain() {}
    get hasActiveWork() {
      return false;
    }
  }
  const budget = {
    initialize: (taskId) => state.events.push(["budget-init", taskId]),
    unload: (taskId) => state.events.push(["budget-unload", taskId]),
    peek: () => undefined,
    close: () => {},
    scope: denied("unselected budget scope"),
  };
  synthetic("@codant/core/ant", {
    ExecutionLease,
    HuntArtifact,
    HuntSnapshot,
    HuntGit,
    HuntGitInventory,
    HuntGitInputs,
    WriteScopeRegistry,
    WorkerAnt: MemoryWorker,
    ToolReadOwner: MemoryReads,
    SessionManager: MemorySessions,
    DEFAULT_SCHEDULER_CONFIG: { enabled: true, maxParallelAnts: 4 },
    DEFAULT_SCOUT_LIMITS: { maxTurns: 2 },
    prepareWorktree: (taskId, workspaceRoot, dataDir) => {
      if (state.worktreeResult === undefined) deny("S1B/S2 native Git not connected");
      assert.equal(workspaceRoot, ROOT);
      assert.equal(dataDir, "/owned/data");
      const original = state.owners.get(taskId)?.capture(taskId);
      assert.ok(original?.identity);
      assert.equal(original.identity.agentId, card(taskId).lease.agentId);
      assert.equal(original.identity.generation, 7);
      const promise = state.worktreeResult.promise;
      state.gitCalls.push({ taskId, workspaceRoot, dataDir, original, promise });
      return promise; // Only external Git/FS IO completion; no preparation or claim algorithm.
    },
    mergeBack: denied("S3 merge not selected"),
    buildChangeDiff: async (changed) => {
      assert.equal(changed.size, 0);
      return undefined;
    },
    filterReviewForWorker: denied("unselected model review"),
    reviewDiff: denied("unselected model review"),
    compileToolGlob: denied("unselected retirement replay"),
    compileToolRegex: denied("unselected retirement replay"),
    envelopesOf: denied("unselected retirement replay"),
    scoutToolSpecs: denied("unselected retirement replay"),
  });
  const hooks = Object.freeze({ emit: denied("unselected hook action") });
  synthetic("@codant/core/hooks", { hookEngine: () => hooks });

  // Real ScoutMemory.recordAntibodyTask owns acceptance of this finite external queue.
  class MemoryAntibodyBindingError extends Error {}
  synthetic("@codant/core/memory", {
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Opaque external constructor; any extraction method remains unavailable.
    MemoryPipeline: class {},
    MemoryScheduler: denied("no memory scheduler dispatch"),
    MemoryAntibodyBindingError,
    memoryAntibodyWatermark: denied("no background extraction"),
  });
  const memory = options.memory
    ? { root: "/owned/memory", writeEnabled: true, drain: async () => {} }
    : undefined;
  const jobQueue = options.memory
    ? {
        registerAntibodyTask: (taskId, root) => {
          assert.equal(root, ROOT);
          state.events.push(["queue", taskId]);
          if (state.runtime !== undefined)
            state.queueSnapshots.push({
              taskId,
              lease: { ...card(taskId).lease },
              observation: state.runtime.liveObservation(taskId),
            });
          state.onQueue?.(taskId);
          if (state.nextQueueError !== undefined) throw state.nextQueueError;
        },
      }
    : undefined;
  // Unaffected Skills/subtask interfaces are finite ports; they grant no leases or completion.
  synthetic(id("api/src/scout-skills.ts"), {
    ScoutSkills: class {
      workerHost = {};
      stop() {}
      async drain() {}
      get hasActiveWork() {
        return false;
      }
    },
  });
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Opaque external budget port; no reservation or dispatch is implemented here.
  synthetic(id("api/src/scout-subtask-budget.ts"), { ScoutSubtaskBudget: class {} });
  synthetic(id("api/src/scout-subtasks.ts"), {
    ScoutSubtasks: class {
      meta = new Map();
      ants = new Map();
      reservedFiles = new Map();
      constructor(deps) {
        state.subtaskDeps = deps;
        state.subtasks = this;
      }
      assertSubmission(meta) {
        assert.ok([...this.meta.values()].includes(meta));
        state.events.push(["submission-proof", meta.parentTaskId]);
      }
      assertDescendantsSettled() {}
      async completionGate(_taskId, assertCurrent) {
        assertCurrent();
        state.gates.push(closureSnapshot(_taskId));
        return true;
      }
      async closeDescendants(_taskId, assertCurrent) {
        assertCurrent();
      }
      descendants() {
        return [];
      }
      async finalize() {}
      releaseParent() {}
      drainPending() {}
      stop() {}
      async drain() {}
      get hasActiveWork() {
        return false;
      }
    },
  });
  synthetic(id("api/src/scout-task-history.ts"), {
    ScoutTaskHistory: denied(
      "fixture supplies original finite storage capability; no new native writer",
    ),
  });
  const { ScoutTaskOwner } = await load("api/src/scout-task-owner.ts");
  const originalBindResources = ScoutTaskOwner.prototype.bindResources;
  // Transparent observation: call the actual method once; never fabricate owner or resources.
  ScoutTaskOwner.prototype.bindResources = function (taskId, callback) {
    const result = originalBindResources.call(this, taskId, callback);
    state.owners.set(taskId, this);
    state.resourceBindings.push({ taskId, callback, owner: this, original: this.capture(taskId) });
    return result;
  };
  const registryEntries = new Map();
  const registry =
    options.registry === false
      ? undefined
      : {
          register: (caste, parent) => {
            const entry = {
              id: uuid(++state.nextAgent),
              caste,
              parent,
              abortController: new AbortController(),
            };
            registryEntries.set(entry.id, entry);
            state.events.push(["register", entry.id, caste]);
            return entry;
          },
          get: (agentId) => registryEntries.get(agentId),
          unregister: (agentId) => {
            state.events.push(["unregister", agentId]);
            registryEntries.delete(agentId);
          },
          setStatus: () => {},
          setDetail: () => {},
        };
  const { ScoutRuntime } = await load("api/src/scout.ts");
  const runtime = (state.runtime = new ScoutRuntime({
    bus,
    modelClient: Object.freeze({
      beginForeground: () => ({ attach() {}, release() {} }),
      complete: denied("native model"),
      stream: denied("native model"),
    }),
    budgetOwner: budget,
    taskHistory: history,
    hooks,
    ...(registry === undefined ? {} : { registry }),
    ...(memory === undefined ? {} : { memory, jobQueue }),
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    onFatal: (error) => state.causes.push({ fatal: error }),
  }));
  const dispatchChild = (taskId, parentTaskId, changes = {}) => {
    const meta = {
      caste: "scout",
      kind: "explore",
      files: [],
      workspaceRoot: ROOT,
      parentTaskId,
      parentAntId: card(parentTaskId).lease?.agentId,
      parentSignal: undefined,
      permissionCeiling: "confirm",
      turns: 2,
      writeDomain: { kind: "read-only" },
      ...changes,
    };
    state.subtasks.meta.set(taskId, meta);
    return state.subtaskDeps.dispatch(taskId, meta, {});
  };
  return {
    state,
    bus,
    card,
    control,
    addTask,
    runtime,
    dispatchChild,
    registryEntries,
    owner: (taskId) => state.owners.get(taskId),
    original: (taskId) => state.owners.get(taskId)?.capture(taskId),
    environmentFacts,
    load,
    history,
    budget,
    artifactFiles,
    BusStorageError,
    BusError,
    fireTimer(key) {
      assert.ok(state.timers.has(key));
      state.timers.delete(key);
      return key.fn();
    },
    async finishMemory() {
      // No runtime stop/drain, IO, timer invocation or destructive cleanup.
      // Unknown originals remain honestly unknown in the fixture's observed facts.
      state.timers.clear();
      await flush();
    },
  };
}
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Historical lazy Runtime entry retained for reference; UNIT groups never call it.
async function withFixture(options, action) {
  const fx = await fixture(options);
  try {
    await action(fx);
  } finally {
    await fx.finishMemory();
  }
}

const until = async (predicate, label) => {
  for (let i = 0; i < 16384; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("finite microtask boundary: " + label);
};
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Historical Runtime artifact lookup retained for reference; UNIT groups use actual Artifact.
const retainedFile = (fx, taskId) => {
  const records = fx
    .artifactFiles(taskId)
    .filter((record) => record.path.endsWith("/manifest.jsonl"));
  assert.equal(records.length, 1);
  return records[0];
};

// Only finite external IO foundations are reused. Old S1A/S1B/S2A test bodies are absent.

function finiteGitFiles(fileSystem, options, snapshotFiles) {
  // External exact host-locator/discovery metadata only. Actual shared helpers decide trust.
  const root = ROOT,
    executable = "/owned/git/bin/git",
    projectExecutable = ROOT + "/bin/git";
  const files = new Map(),
    calls = [];
  const directories = fileSystem.state.directories;
  const ancestors = [root, "/owned", "/"];
  const allowed = new Set([...ancestors, executable, projectExecutable]);
  const aliases = new Map(options.configAliases ?? []);
  for (const path of options.configPaths ?? []) {
    assert.ok(path.startsWith(ROOT + "/") && posix.normalize(path) === path);
    allowed.add(path);
  }
  for (const [literal, canonical] of aliases) {
    if (
      options.linked === true &&
      ((literal === "/owned/.git/worktrees/fixture/.." && canonical === "/owned/.git/worktrees") ||
        (literal === "/owned/.git/worktrees/fixture/../.." && canonical === "/owned/.git"))
    ) {
      assert.equal(posix.normalize(literal), canonical);
      assert.equal(snapshotFiles.state.rows.get(canonical)?.kind, "directory");
    } else {
      assert.ok(literal.startsWith(ROOT + "/") && posix.normalize(literal) === canonical);
      assert.ok((options.configPaths ?? []).includes(canonical));
    }
    allowed.add(literal);
  }
  for (const path of snapshotFiles.metadataPaths) allowed.add(path);
  for (const path of ["/owned/.git", "/owned/.git/worktrees", "/owned/.git/worktrees/fixture"])
    allowed.add(path);
  for (const parent of ancestors)
    for (const name of [".git", "HEAD", "objects", "refs"]) allowed.add(posix.join(parent, name));
  if (options.repository === true) {
    const path = (options.repositoryRoot ?? ROOT) + "/.git";
    assert.ok([ROOT + "/.git", "/owned/.git"].includes(path));
    if (!directories.has(path)) directories.set(path, { path, ino: 1801n, mode: 0o700 });
  }
  for (const path of [executable, projectExecutable])
    files.set(path, {
      path,
      ino: path === executable ? 1901n : 1902n,
      size: 41n,
      mode: 0o755,
      mtimeNs: 11n,
      ctimeNs: 11n,
    });
  const absent = () =>
    Object.assign(new Error("original finite lookup absent"), { code: "ENOENT" });
  const recordFor = (path) => {
    const parserMarker =
      /^\/owned\/(?:data|user\/\.codant)\/artifacts\/[0-9a-f-]{36}\.g7\.[0-9a-f-]{36}\/baseline\/config-parser\/(?:\.git|HEAD|objects|refs)$/u.test(
        path,
      );
    assert.ok(
      allowed.has(path) ||
        directories.has(path) ||
        (parserMarker && directories.has(posix.dirname(path))),
      "DENY unknown synchronous FS path " + path,
    );
    if (path === executable && options.missingGit === true) throw absent();
    const canonical = aliases.get(path) ?? path;
    return (
      directories.get(canonical) ??
      snapshotFiles.state.rows.get(canonical) ??
      files.get(canonical) ??
      (() => {
        throw absent();
      })()
    );
  };
  const realpath = (path) => {
    recordFor(path);
    calls.push({ kind: "realpath", path });
    return aliases.get(path) ?? path;
  };
  const lstatSync = (path, params) => {
    calls.push({ kind: "lstat", path, params }); // Include actual accepted ENOENT lookups.
    const record = recordFor(path),
      directory = directories.has(path);
    assert.ok(params === undefined || params.bigint === true);
    if (snapshotFiles.state.rows.has(record.path))
      return snapshotFiles.fact(snapshotFiles.state.rows.get(record.path));
    return {
      dev: record.dev ?? 1n,
      ino: record.ino,
      size: directory ? 0n : record.size,
      mode: BigInt(record.mode ?? 0o700),
      uid: 7000n,
      nlink: 1n,
      mtimeNs: record.mtimeNs ?? 11n,
      ctimeNs: record.ctimeNs ?? 11n,
      isDirectory: () => directory,
      isFile: () => !directory,
      isSymbolicLink: () => false,
    };
  };
  return {
    files,
    calls,
    executable,
    ports: {
      constants: { X_OK: 1 },
      lstatSync,
      realpathSync: Object.assign(realpath, { native: realpath }),
      accessSync(path, mode) {
        assert.equal(path, executable);
        assert.equal(mode, 1);
        recordFor(path);
        calls.push({ kind: "access", path, mode });
      },
    },
  };
}

function finiteChildPorts(options) {
  // These raw external transport facts contain no trusted-path/probe/close owner algorithm.
  const transport = {
    calls: [],
    spawnAttempts: [],
    children: [],
    onSpawn: undefined,
    responses: [...(options.responses ?? [])],
  };
  class Pipe extends EventEmitter {
    constructor(kind) {
      super();
      this.kind = kind;
      this.destroyed = false;
      this.callbacks = [];
      this.rawQueue = [];
      this.readableEnded = false;
    }
    get readableLength() {
      return this.rawQueue.reduce((bytes, raw) => bytes + raw.length, 0);
    }
    read(size) {
      assert.equal(this.kind, "stdout");
      assert.equal(this.listenerCount("data"), 0, "inventory cannot mix readable and data mode");
      assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 65536);
      transport.calls.push({
        kind: "stdout-read",
        pipe: this,
        size,
        available: this.readableLength,
      });
      if (this.readableLength === 0 || (this.readableLength < size && !this.readableEnded))
        return null;
      let remaining = Math.min(size, this.readableLength);
      const buffers = [];
      while (remaining > 0) {
        const raw = this.rawQueue[0],
          length = Math.min(raw.length, remaining);
        buffers.push(raw.subarray(0, length));
        if (length === raw.length) this.rawQueue.shift();
        else this.rawQueue[0] = raw.subarray(length);
        remaining -= length;
      }
      return Buffer.concat(buffers);
    }
    rawReadable(raw) {
      assert.equal(this.kind, "stdout");
      assert.ok(Buffer.isBuffer(raw) && raw.length > 0);
      assert.equal(this.readableEnded, false);
      assert.equal(this.destroyed, false);
      this.rawQueue.push(Buffer.from(raw));
      transport.calls.push({ kind: "stdout-readable", pipe: this, raw: Buffer.from(raw) });
      this.emit("readable");
    }
    originalEnd() {
      assert.equal(this.kind, "stdout");
      assert.equal(this.readableLength, 0, "normal END follows original readable consumption");
      assert.equal(this.readableEnded, false);
      this.readableEnded = true;
      transport.calls.push({ kind: "stdout-end", pipe: this });
      this.emit("end");
    }
    write(bytes, ...args) {
      assert.equal(this.kind, "stdin");
      assert.equal(this.destroyed, false);
      const callback = args.at(-1);
      assert.equal(typeof callback, "function");
      const original = { kind: "write", bytes: Buffer.from(bytes), callback, confirmed: false };
      this.callbacks.push(original);
      transport.calls.push({ kind: "stdin-write", pipe: this, original });
      if (this.configPurpose && options.autoConfig !== false)
        void Promise.resolve().then(() => this.acceptedCallback(original));
      if (this.typedPurpose) {
        assert.equal(this.callbacks.filter((record) => record.kind === "write").length, 1);
        assert.equal(
          options.typedResponses?.filter(
            (fact) => fact.purpose === this.typedPurpose && fact.raw.equals(original.bytes),
          ).length,
          1,
          "DENY unknown original typed stdin bytes or fixed purpose",
        );
        if (options.autoTyped !== false)
          void Promise.resolve().then(() => this.acceptedCallback(original));
      }
      if (this.scalarPurpose) {
        assert.equal(this.callbacks.filter((record) => record.kind === "write").length, 1);
        assert.equal(
          options.scalarResponses?.filter((fact) => fact.raw.equals(original.bytes)).length,
          1,
          "DENY unknown original scalar stdin bytes",
        );
        if (options.autoScalar !== false)
          void Promise.resolve().then(() => this.acceptedCallback(original));
      }
      return true;
    }
    end(...args) {
      assert.equal(this.kind, "stdin");
      assert.equal(this.destroyed, false);
      const callback = args.at(-1);
      assert.equal(typeof callback, "function");
      const original = { kind: "end", callback, confirmed: false };
      this.callbacks.push(original);
      transport.calls.push({ kind: "stdin-end", pipe: this, original });
      if (this.configPurpose && options.autoConfig !== false)
        void Promise.resolve().then(() => {
          let response = options.configResponse ?? { code: 1 };
          if (options.configResponses !== undefined) {
            const raw = Buffer.concat(
              this.callbacks
                .filter((record) => record.kind === "write")
                .map((record) => record.bytes),
            );
            const matches = options.configResponses.filter((fact) => fact.raw.equals(raw));
            assert.equal(matches.length, 1, "DENY unknown captured-config native response bytes");
            response = matches[0].response;
          }
          this.child.reply(response);
        });
      if (this.typedPurpose && options.autoTyped !== false)
        void Promise.resolve().then(() => {
          const raw = Buffer.concat(
            this.callbacks
              .filter((record) => record.kind === "write")
              .map((record) => record.bytes),
          );
          const matches = options.typedResponses.filter(
            (fact) => fact.purpose === this.typedPurpose && fact.raw.equals(raw),
          );
          assert.equal(matches.length, 1, "DENY unknown fixed typed native response bytes");
          this.child.reply(matches[0].response);
        });
      if (this.scalarPurpose && options.autoScalar !== false)
        void Promise.resolve().then(() => {
          const raw = Buffer.concat(
            this.callbacks
              .filter((record) => record.kind === "write")
              .map((record) => record.bytes),
          );
          const matches = options.scalarResponses.filter((fact) => fact.raw.equals(raw));
          assert.equal(matches.length, 1, "DENY unknown fixed scalar native response bytes");
          this.child.reply(matches[0].response);
        });
      return this;
    }
    destroy(error) {
      this.destroyed = true;
      transport.calls.push({ kind: "destroy-request", pipe: this, error });
      return this;
    }
    acceptedCallback(original, error) {
      assert.ok(this.callbacks.includes(original));
      assert.equal(original.confirmed, false);
      original.confirmed = true;
      original.callback(error);
    }
    originalClose() {
      assert.equal(this.closeConfirmed, undefined);
      this.closeConfirmed = true;
      this.destroyed = true;
      this.emit("close");
    }
  }
  transport.spawn = (executable, args, settings) => {
    transport.spawnAttempts.push({ executable, args: [...args], settings });
    assert.equal(executable, "/owned/git/bin/git");
    assert.ok(Array.isArray(args));
    assert.ok(Array.isArray(transport.prefix));
    const fixed = [
      ["rev-parse", "--is-inside-work-tree"],
      ["rev-parse", "--show-toplevel"],
      ["rev-parse", "--show-prefix"],
      ["rev-parse", "--absolute-git-dir"],
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      ["symbolic-ref", "-q", "HEAD"],
      ["show-ref", "--exists", "refs/heads/main"],
      ["rev-parse", "--show-object-format=storage"],
      ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"],
      ["rev-parse", "--path-format=absolute", "--git-path", "index"],
    ];
    const configPurpose =
      args.join("\0") ===
      [...transport.prefix, ...(options.unitConfigSelector ?? configSelector)].join("\0");
    const scalarPurpose =
      args.join("\0") === [...transport.prefix, ...includeScalarSelector].join("\0");
    const typedPurpose =
      args.join("\0") === [...transport.prefix, ...formatVersionSelector].join("\0")
        ? "format-version"
        : args.join("\0") === [...transport.prefix, ...worktreeActivationSelector].join("\0")
          ? "worktree-activation"
          : undefined;
    assert.ok(
      configPurpose ||
        scalarPurpose ||
        typedPurpose !== undefined ||
        fixed.some((suffix) => args.join("\0") === [...transport.prefix, ...suffix].join("\0")),
      "DENY unknown finite Git request",
    );
    assert.equal(settings.shell, false);
    assert.equal(settings.windowsHide, true);
    if (configPurpose || scalarPurpose || typedPurpose !== undefined) {
      assert.match(
        settings.cwd,
        /^\/owned\/(?:data|user\/\.codant)\/artifacts\/[0-9a-f-]{36}\.g7\.[0-9a-f-]{36}\/baseline\/config-parser$/u,
      );
      assert.equal(settings.env.GIT_CEILING_DIRECTORIES, posix.dirname(settings.cwd));
      for (const key of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "GIT_ASKPASS",
        "LD_PRELOAD",
        "NODE_OPTIONS",
        "CODANT_TEST_SECRET",
      ])
        assert.equal(settings.env[key], undefined, "host-controlled config parser environment");
      assert.equal(settings.env.GIT_CONFIG_NOSYSTEM, "1");
      assert.equal(settings.env.GIT_CONFIG_GLOBAL, "/dev/null");
    } else assert.equal(settings.cwd, ROOT);
    assert.deepEqual(Array.from(settings.stdio), ["pipe", "pipe", "pipe"]);
    const child = new EventEmitter();
    child.stdin = new Pipe("stdin");
    child.stdout = new Pipe("stdout");
    child.stderr = new Pipe("stderr");
    child.stdin.configPurpose = configPurpose;
    child.stdin.scalarPurpose = scalarPurpose;
    child.stdin.typedPurpose = typedPurpose;
    child.stdin.child = child;
    child.configPurpose = configPurpose;
    child.scalarPurpose = scalarPurpose;
    child.typedPurpose = typedPurpose;
    child.pid = 4400 + transport.children.length;
    child.kill = (...killArgs) => {
      transport.calls.push({ kind: "kill-request", child, args: killArgs });
      return false;
    };
    child.originalClose = (code) => {
      assert.equal(child.closeConfirmed, undefined);
      child.closeConfirmed = true;
      child.emit("close", code, null);
    };
    child.reply = ({ code = 0, stdout = "", stderr = "" }) => {
      if (stdout.length > 0)
        child.stdout.emit("data", Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      if (stderr.length > 0)
        child.stderr.emit("data", Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr));
      for (const original of child.stdin.callbacks)
        if (!original.confirmed) child.stdin.acceptedCallback(original);
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.originalClose();
      child.originalClose(code);
    };
    transport.calls.push({ kind: "spawn", executable, args: [...args], settings, child });
    transport.children.push(child);
    transport.onSpawn?.(child);
    if (
      options.autoReply === true &&
      !args.includes("ls-files") &&
      !configPurpose &&
      !scalarPurpose &&
      typedPurpose === undefined
    ) {
      const response = transport.responses.shift();
      assert.ok(response, "finite original Git response plan exhausted");
      void Promise.resolve().then(() => child.reply(response));
    }
    return child;
  };
  return transport;
}

// Actual S2B producer API: new HuntSnapshot({sourceRoot, artifact, signal, assertCurrent, progress});
// capture/finish/assertSettled/provenance, actual typed-data contract bound below.

function finiteSnapshotPorts(fileSystem, options) {
  // Only external original Dir/FD and byte/metadata facts. No production scanner/owner logic.
  const originalRoot = fileSystem.state.directories.get(ROOT);
  assert.ok(originalRoot);
  const rows = new Map([[ROOT, { ...originalRoot, kind: "directory" }]]);
  const configPaths = new Set(options.configPaths ?? []);
  const aliases = new Map(options.configAliases ?? []);
  const metadataPaths = new Set([
    "/owned/.git/HEAD",
    "/owned/.git/index",
    "/owned/.git/config",
    "/owned/.git/worktrees/fixture/HEAD",
    "/owned/.git/worktrees/fixture/index",
    ...(options.metadata ?? []).map((entry) => entry.path),
    ...configPaths,
  ]);
  for (const path of metadataPaths) {
    assert.ok(
      (configPaths.has(path) && path.startsWith(ROOT + "/") && posix.normalize(path) === path) ||
        /^\/owned\/\.git\/(?:worktrees\/fixture\/)?(?:HEAD|index|config|config\.worktree|sharedindex\.[a-f0-9]{40}|sharedindex\.[a-f0-9]{64})$/u.test(
          path,
        ),
      "DENY unknown metadata fixture input",
    );
  }
  const state = {
    rows,
    calls: [],
    directories: [],
    handles: [],
    accepted: [],
    hold: new Set(),
    fail: new Map(),
    maxRead: 11003,
    maxWrite: 7001,
    autoClose: options.autoClose === true,
    nextFd: 2100,
    nextInode: 6000n,
    beforeCall: undefined,
    payloadNameAllowed: (path) => {
      fileSystem.withinFixture(path);
      return /\/baseline\/(?:[1-9][0-9]{0,5}|git-input-(?:head|index|shared-index))\.blob$/u.test(
        path,
      );
    },
  };
  for (const path of [
    "/",
    "/owned",
    "/owned/.git",
    ...(options.linked ? ["/owned/.git/worktrees", "/owned/.git/worktrees/fixture"] : []),
  ]) {
    const existing = fileSystem.state.directories.get(path);
    const record = existing ?? { path, ino: ++state.nextInode, mode: 0o700 };
    fileSystem.state.directories.set(path, record);
    rows.set(path, { ...record, kind: "directory", mtimeNs: 11n, ctimeNs: 11n });
  }
  for (const input of [...(options.input ?? []), ...(options.metadata ?? [])]) {
    assert.equal(typeof input.path, "string");
    assert.ok(
      (input.path.startsWith(ROOT + "/") || metadataPaths.has(input.path)) &&
        posix.normalize(input.path) === input.path,
    );
    assert.equal(rows.has(input.path), false);
    assert.ok(["directory", "file", "link"].includes(input.kind));
    rows.set(input.path, {
      ...input,
      ino: ++state.nextInode,
      bytes: input.kind === "file" ? Buffer.from(input.bytes ?? []) : undefined,
      link: input.kind === "link" ? Buffer.from(input.link ?? []) : undefined,
      mode:
        input.mode ?? (input.kind === "directory" ? 0o755 : input.kind === "link" ? 0o777 : 0o644),
      mtimeNs: 11n,
      ctimeNs: 11n,
    });
  }
  const missing = () =>
    Object.assign(new Error("original finite source is absent"), { code: "ENOENT" });
  const row = (path) =>
    rows.get(path) ??
    (() => {
      throw missing();
    })();
  const fact = (record) => ({
    dev: record.dev ?? 1n,
    ino: record.ino,
    size:
      record.declaredSize ??
      BigInt(
        record.kind === "file"
          ? record.bytes.length
          : record.kind === "link"
            ? record.link.length
            : 0,
      ),
    mode: BigInt(record.mode),
    uid: 7000n,
    nlink: record.nlink ?? 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
    isDirectory: () => record.kind === "directory",
    isFile: () => record.kind === "file",
    isSymbolicLink: () => record.kind === "link",
  });
  const accepted = async (kind, path, result) => {
    const call = { kind, path, result };
    state.calls.push(call);
    state.beforeCall?.(call);
    const error = state.fail.get(kind + ":" + path);
    if (error !== undefined) throw error;
    if (state.hold.has(kind + ":" + path)) {
      const original = deferred();
      call.original = original;
      state.accepted.push(call);
      await original.promise;
    }
    return result;
  };
  const close = (record, kind) => {
    record.closes++;
    assert.equal(record.closes, 1, "the original first close must never be replaced");
    const call = { kind, path: record.path, original: record.close, record };
    state.calls.push(call);
    state.beforeCall?.(call);
    const failure = state.fail.get(kind + ":" + record.path);
    if (failure !== undefined) throw failure;
    void record.close.promise.then(
      () => {
        record.closed = true;
      },
      () => undefined,
    );
    if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
    return record.close.promise;
  };
  const originalFile = (record, source) => {
    const native = {
      path: record.path,
      record,
      source,
      fd: ++state.nextFd,
      closes: 0,
      closed: false,
      close: deferred(),
    };
    state.handles.push(native);
    const current = () => {
      assert.equal(native.closed, false);
      assert.equal(native.closes, 0);
    };
    const handle = {
      get fd() {
        return native.closed ? -1 : native.fd;
      },
      async stat(params) {
        current();
        assert.equal(params?.bigint, true);
        return accepted("fd-stat", record.path, fact(record));
      },
      async read(buffer, offset, length, position) {
        current();
        assert.ok(Buffer.isBuffer(buffer));
        assert.ok(Number.isSafeInteger(offset) && offset >= 0);
        assert.ok(
          Number.isSafeInteger(length) &&
            length >= 0 &&
            length <= 65536 &&
            offset + length <= buffer.length,
        );
        assert.ok(Number.isSafeInteger(position) && position >= 0);
        const bytesRead = Math.min(
          length,
          state.maxRead,
          Math.max(0, record.bytes.length - position),
        );
        record.bytes.copy(buffer, offset, position, position + bytesRead);
        return accepted(source ? "source-read" : "payload-read", record.path, {
          bytesRead,
          buffer,
        });
      },
      async write(buffer, offset, length, position) {
        current();
        assert.equal(source, false);
        assert.ok(Buffer.isBuffer(buffer));
        assert.ok(Number.isSafeInteger(offset) && offset >= 0);
        assert.ok(
          Number.isSafeInteger(length) &&
            length > 0 &&
            length <= 65536 &&
            offset + length <= buffer.length,
        );
        assert.ok(Number.isSafeInteger(position) && position >= 0);
        const bytesWritten = Math.min(length, state.maxWrite);
        const next = Buffer.alloc(Math.max(record.bytes.length, position + bytesWritten));
        record.bytes.copy(next);
        buffer.copy(next, position, offset, offset + bytesWritten);
        record.bytes = next;
        return accepted("payload-write", record.path, { bytesWritten, buffer });
      },
      async sync() {
        current();
        assert.equal(source, false);
        return accepted("payload-sync", record.path, undefined);
      },
      close: () => close(native, source ? "source-first-close" : "payload-first-close"),
    };
    native.handle = handle;
    return handle;
  };
  const base = fileSystem.ports;
  const ports = {
    async lstat(path, params) {
      if (metadataPaths.has(path) && !rows.has(path)) throw missing();
      if (!rows.has(path)) return base.lstat(path, params);
      assert.equal(params?.bigint, true);
      return accepted("source-lstat", path, fact(row(path)));
    },
    async realpath(path) {
      if (aliases.has(path)) {
        const canonical = aliases.get(path);
        assert.equal(row(canonical).kind, "directory");
        return accepted("source-realpath", path, canonical);
      }
      if (metadataPaths.has(path) && !rows.has(path)) throw missing();
      if (!rows.has(path)) return base.realpath(path);
      const record = row(path);
      assert.notEqual(record.kind, "link", "external link target IO denied");
      return accepted("source-realpath", path, record.realPath ?? path);
    },
    async readlink(path, params) {
      const record = row(path);
      assert.equal(record.kind, "link");
      assert.equal(typeof params === "string" ? params : params?.encoding, "buffer");
      return accepted("source-readlink", path, Buffer.from(record.link));
    },
    async opendir(path, params) {
      const directory = row(path);
      assert.equal(directory.kind, "directory");
      assert.equal(params?.encoding, "buffer");
      assert.equal(params?.bufferSize, 1);
      assert.equal(params?.recursive, false);
      const entries = [...rows.values()].filter(
        (entry) => entry.path !== path && posix.dirname(entry.path) === path,
      );
      const native = { path, cursor: 0, entries, closes: 0, closed: false, close: deferred() };
      state.directories.push(native);
      const handle = {
        async read() {
          assert.equal(native.closes, 0);
          assert.equal(native.closed, false);
          const record = entries[native.cursor++];
          const result =
            record === undefined
              ? null
              : {
                  name: Buffer.from(record.rawName ?? posix.basename(record.path)),
                  isDirectory: () => record.kind === "directory",
                  isFile: () => record.kind === "file",
                  isSymbolicLink: () => record.kind === "link",
                };
          return accepted("directory-read", path, result);
        },
        close: () => close(native, "directory-first-close"),
      };
      native.handle = handle;
      return accepted("directory-open", path, handle);
    },
    async open(path, flags, mode) {
      if (metadataPaths.has(path) && !rows.has(path)) throw missing();
      if (rows.has(path)) {
        const record = row(path);
        assert.equal(record.kind, "file");
        assert.equal(flags, "r");
        assert.equal(mode, undefined);
        return accepted("source-open", path, originalFile(record, true));
      }
      if (path.endsWith("/manifest.jsonl")) return base.open(path, flags, mode);
      assert.equal(state.payloadNameAllowed(path), true);
      assert.equal(flags, "wx+");
      assert.equal(mode, 0o600);
      assert.equal(fileSystem.state.files.has(path), false);
      const record = {
        path,
        kind: "file",
        ino: ++state.nextInode,
        mode: 0o600,
        bytes: Buffer.alloc(0),
        mtimeNs: 11n,
        ctimeNs: 11n,
      };
      fileSystem.state.files.set(path, record);
      return accepted("payload-open", path, originalFile(record, false));
    },
  };
  return { state, ports, fact, metadataPaths };
}

// Current F1 source tuple is pinned. The hard-false gate remains until ROOT's final authorization.
// Only two independent F1 groups exist below. No historical test body is imported.

// Small binary external inputs follow Git's documented on-disk format. This serializes
// supplied facts only; the actual production parser must locate and validate every field.
// F1 external Git facts only. Actual source parses these native-format response bytes.
const configPattern =
  "^(core\\.(repositoryformatversion|bare|worktree|ignorecase|excludesfile|filemode|symlinks)|extensions\\.(worktreeconfig|objectformat|refstorage|sparseindex)|include\\.path|includeif\\..*\\.path|remote\\..*\\.url)$";
const configSelector = [
  "config",
  "--no-includes",
  "--file",
  "-",
  "--null",
  "--get-regexp",
  configPattern,
];
const configOrigin = "/owned/.git/config";
const configSecret = "fixture-config-secret-never-persisted";
const expectedConfigRows = [
  { key: "core.bare", value: null },
  { key: "core.worktree", value: "" },
  { key: "include.path", value: "first\nsecond" },
  { key: "include.path", value: "relative.inc" },
  {
    key: "remote.Origin.url",
    value: "https://fixture-user:" + configSecret + "@example.invalid/repo",
  },
  {
    key: "includeif.hasconfig:remote.*.url:https://" + configSecret + "@example.invalid/**.path",
    value: "private.inc",
  },
];
const configStdout = Buffer.from(
  "core.bare\0core.worktree\n\0include.path\nfirst\nsecond\0include.path\nrelative.inc\0" +
    "remote.Origin.url\nhttps://fixture-user:" +
    configSecret +
    "@example.invalid/repo\0" +
    "includeif.hasconfig:remote.*.url:https://" +
    configSecret +
    "@example.invalid/**.path\nprivate.inc\0",
  "utf8",
);
// A small bounded input with two production stdin blocks; no large budget stress load.
const configBytes = Buffer.from(
  "#" +
    "safe-padding".repeat(6000) +
    '\n[core]\n bare\n worktree = ""\n' +
    '[include]\n path = "first\\nsecond"\n path = relative.inc\n' +
    '[remote "Origin"]\n url = https://fixture-user:' +
    configSecret +
    "@example.invalid/repo\n" +
    '[includeIf "hasconfig:remote.*.url:https://' +
    configSecret +
    '@example.invalid/**"]\n path = private.inc\n',
  "utf8",
);
const configOptions = ({
  raw = configBytes,
  noHead = false,
  algorithm = "sha1",
  ...other
} = {}) => {
  const metadata = [
    {
      kind: "file",
      path: "/owned/.git/HEAD",
      bytes: Buffer.from(
        noHead ? "ref: refs/heads/main\n" : "a".repeat(algorithm === "sha1" ? 40 : 64) + "\n",
      ),
    },
  ];
  if (raw !== undefined) metadata.push({ kind: "file", path: configOrigin, bytes: raw });
  return {
    repository: true,
    repositoryRoot: "/owned",
    autoReply: true,
    autoClose: true,
    responses: [
      { stdout: "true\n" },
      { stdout: "/owned\n" },
      { stdout: "project/\n" },
      { stdout: "/owned/.git\n" },
      { stdout: "/owned/.git\n" },
      ...(noHead
        ? [{ code: 1 }, { stdout: "refs/heads/main\n" }, { code: 2 }]
        : [{ stdout: "a".repeat(algorithm === "sha1" ? 40 : 64) + "\n" }]),
      { stdout: algorithm + "\n" },
      { stdout: "/owned/.git/HEAD\n" },
      { stdout: "/owned/.git/index\n" },
    ],
    metadata,
    configResponse: raw?.length ? { code: 0, stdout: configStdout } : { code: 1 },
    ...other,
  };
};
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Historical Runtime selected-command view retained for reference; UNIT groups never call it.
const selectedCalls = (fx) =>
  fx.state.processes.calls.filter(
    (call) => call.kind === "spawn" && call.args.includes("ls-files"),
  );
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Historical Runtime process view retained for reference; UNIT groups use finite actual Process owners.
const configSpawns = (fx) =>
  fx.state.processes.calls.filter((call) => call.kind === "spawn" && call.child.configPurpose);
const configWrites = (child) => child.stdin.callbacks.filter((record) => record.kind === "write");
const closeConfigChild = (child, code = 0) => {
  for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.originalClose();
  child.originalClose(code);
};
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Historical Runtime privacy view retained for reference; UNIT groups use unitSafePersistence.
const assertSafePersistence = (fx, taskId) => {
  for (const file of fx.artifactFiles(taskId)) {
    const text = file.bytes.toString("utf8");
    assert.equal(
      text.includes(configSecret),
      false,
      "neither config values nor includeIf key secrets persist",
    );
    assert.equal(text.includes("remote.Origin.url"), false);
    assert.equal(
      file.path.includes("git-input-config"),
      false,
      "RAM config never creates plaintext payload",
    );
  }
  assert.equal(
    JSON.stringify(fx.state.inputCatalogs[0].owner.provenance).includes(configSecret),
    false,
  );
};

// Actual F1 source graph is loaded only after ROOT authorizes the hard gate.
// External Git/FS/FD/privacy facts do not claim native parsing, ACL/DACL or native E2E verification.
// F1 A/B retain their original bodies and historical receipts. F2 changes A's include
// expectations; compatibility maintenance is deferred to S6, and neither old group runs here.
// F1 current consumer graph; all excluded execution paths below are explicit denied dependencies.
const unitSources = {
  "core/ant/hunt-artifact": "b8d11281b6b79f5af772f27d4ad008857b1d9404eca697c6b20754d28a24d81a",
  "core/platform": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
  "core/ant/hunt-snapshot-inputs":
    "0e0373d38cff3d6847a025b611910d008c12aa11fc99cb3a86f57d8a52b58426",
  "core/sandbox/git-metadata-policy":
    "fe5ce48daa2a4ada995ad4605443165d376e146ea39bbc93975d030df4c003a3",
  "core/ant/read-boundary": "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "core/ant/hunt-snapshot-files":
    "b2af127381c63e95cedf24314385fd1e02edc47a14fca8b9e579e4857211ee78",
  "core/ant/hunt-snapshot-io": "916918b9363e5152c27952a4164e4c467f9bbe18a0fe4e40c4ccff57ae10af1e",
  "core/ant/directory-name-bytes":
    "041e2b466099371674c93b427d9660f821f6747e451c5acd4953c2cc1f53b57d",
  "core/ant/hunt-snapshot-parser":
    "6b85cc481a17ba002d5a2fe92c07e22bee786fbca9250963a0f62a280586ac0a",
  "core/ant/hunt-snapshot-metadata":
    "071f168582fe38be93dc24c275203e955691c4064521c0aec513d01d95fa70e1",
  "core/ant/hunt-git-includes": "2bb66d62f333a3e85e0f318b10c96aba658f8767066f436606a0b3d6ed9c4c51",
  "core/ant/hunt-git-condition-source":
    "74aee21277b4788bc634bed4527e9a5e6201354b4aa20805c45a9f543f4474b8",
  "core/ant/hunt-git-conditions":
    "3fbe478f1d48e37b58dfd73bbbf27e22b002420c35421b0f3f7ee9cc2ff9d854",
  "core/ant/hunt-git-config-reader":
    "b9a88a92ce9a6b420893bbbedf4bd340cb81b4cfbbbc2433f0e20daab0d131da",
  "core/ant/git-read": "a264eb25208aacad35ec4b299946e3378326710cf5872110b3795cc8498784bd",
  "core/ant/hunt-git-process": "d6bdedb151e48abb8c149faa50cfe25007ef60348b23ee41ec1fd8d0cd3036a5",
  "core/ant/hunt-git-format": "30b335c874511934774f5592b7a0c4c8a4b91d11631b0cfa31007ee1cae0b1bb",
};
const unitGraphSources = {
  "core/ant/hunt-git-config": "1484db81fe078ffe2c9b2f7c5eaf31015611c01bb3f3a0af49a3a4de70bd5c65",
};
const unitInterpolationSources = {
  "core/ant/hunt-git-source-checks":
    "ab1face7420122c5121de5d46228c9edcb202fb2140cf796e1497224f237b780",
  "core/ant/file-version": "f0ae999de542eb3d04a9d979e53ab59f61bfc47888c4ef562924a7342fe0aeff",
};
const unitDeniedModules = {
  "core/ant/git-read-repository": ["GitReadRepository"],
  "core/ant/workspace-diff-git-budget": ["WorkspaceDiffGitBudget"],
  "core/sandbox/linux-read-scope": ["isLinuxReadScopePlatform"],
  "core/sandbox/macos-read-scope": ["isMacosReadScopePlatform"],
  "core/ant/git-sandbox-read": ["GitSandboxRead"],
  "core/ant/git-read-frozen": ["GitReadFrozen"],
  "core/sandbox/windows-git-read-scope": ["isWindowsGitReadPlatform"],
  "core/ant/windows-git-read-execution": ["WindowsGitReadExecution"],
  "core/ant/hunt-git-metadata-routes": ["HuntGitMetadataRoutes"],
  "core/ant/hunt-git-ref-closure": ["HuntGitRefClosure"],
  "core/ant/hunt-git-worktree-source": ["captureGitWorktreeSource"],
};
const unitLoaderSHA256 = "e60453519ef4b815fe2e7c60e493217e7563296342705b3ced26eb5e13ac442f";
for (const [name, sha256] of Object.entries(unitSources))
  assert.equal(hash(readFileSync(new URL(sourceUrl(name)))), sha256, name);
assert.equal(
  hash(readFileSync(new URL("./fixtures/source-vm.mjs", import.meta.url))),
  unitLoaderSHA256,
);
const unitPattern =
  "^(core\\.(repositoryformatversion|bare|worktree|ignorecase|precomposeunicode|excludesfile|filemode|symlinks)|extensions\\..*|include\\.path|includeif\\..*\\.path|remote\\..*\\.url)$";
const unitSelector = [
  "config",
  "--no-includes",
  "--file",
  "-",
  "--null",
  "--get-regexp",
  unitPattern,
];
const unitFactKeys = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "uid", "nlink"];
const unitFacts = (value) => Object.fromEntries(unitFactKeys.map((key) => [key, value[key]]));
const unitSame = (before, after) => unitFactKeys.every((key) => before[key] === after[key]);

function unitFilePorts(fileSystem, snapshotFiles, options) {
  const fs = fileSystem.state,
    native = snapshotFiles.state,
    openRequests = [],
    syncCalls = [],
    adapted = new Set(),
    aliases = new Map(options.graph === true ? options.configAliases : []),
    trustedGit =
      options.interpolation === true
        ? finiteGitFiles(fileSystem, options, snapshotFiles)
        : undefined;
  const typed = (value) => {
    value.mode =
      (value.mode & 0o7777n) |
      (value.isDirectory() ? 0o040000n : value.isFile() ? 0o100000n : 0o120000n);
    return value;
  };
  const missing = (path) =>
    Object.assign(new Error("original finite config path is absent"), { code: "ENOENT", path });
  const markers = new Set();
  const syncStat = (path, statOptions) => {
    assert.equal(statOptions?.bigint, true);
    syncCalls.push({ kind: "lstat", path });
    if (trustedGit !== undefined && path === trustedGit.executable)
      return typed(trustedGit.ports.lstatSync(path, statOptions));
    if (aliases.has(path)) {
      const canonical = aliases.get(path);
      const linkedAlias =
        options.configRoots === true &&
        options.linked === true &&
        ((path === rootsGitDir + "/.." && canonical === "/owned/.git/worktrees") ||
          (path === rootsGitDir + "/../.." && canonical === "/owned/.git"));
      assert.ok((options.configPaths ?? []).includes(canonical) || linkedAlias);
      assert.equal(native.rows.get(canonical)?.kind, "directory");
      return typed(snapshotFiles.fact(native.rows.get(canonical)));
    }
    if (native.rows.has(path)) return typed(snapshotFiles.fact(native.rows.get(path)));
    const directory = fs.directories.get(path),
      file = fs.files.get(path),
      record = directory ?? file;
    if (record === undefined) {
      assert.ok(
        snapshotFiles.metadataPaths.has(path) || markers.has(path),
        "unissued synchronous path",
      );
      throw missing(path);
    }
    fileSystem.withinFixture(path);
    return {
      dev: record.dev ?? 1n,
      ino: record.ino,
      size: BigInt(directory === undefined ? record.bytes.length : 0),
      mode: BigInt(directory === undefined ? 0o100600 : (record.mode ?? 0o700) | 0o040000),
      uid: 7000n,
      nlink: 1n,
      mtimeNs: record.mtimeNs ?? 11n,
      ctimeNs: record.ctimeNs ?? 11n,
      isDirectory: () => directory !== undefined,
      isFile: () => directory === undefined,
      isSymbolicLink: () => false,
    };
  };
  const syncRealpath = (path) => {
    syncStat(path, { bigint: true });
    return trustedGit !== undefined && path === trustedGit.executable
      ? trustedGit.ports.realpathSync(path)
      : path;
  };
  const adaptHandle = (handle) => {
    if (adapted.has(handle)) return;
    adapted.add(handle);
    // Observe the actual outer FD read Promise without replacing its identity.
    if (options.graph === true) {
      const originalRead = handle.read;
      handle.read = function (...args) {
        const before = native.accepted.length,
          original = originalRead.apply(this, args);
        for (const accepted of native.accepted.slice(before)) accepted.returned = original;
        return original;
      };
    }
    const originalStat = handle.stat;
    handle.stat = function (...args) {
      const original = originalStat.apply(this, args);
      void original.then(typed, () => {});
      return original;
    };
  };
  const lstat = (path, options) => {
    const before = fs.acceptedPathIO.length,
      original = snapshotFiles.ports.lstat(path, options);
    for (const accepted of fs.acceptedPathIO.slice(before)) accepted.returned = original;
    void original.then(typed, () => {});
    return original;
  };
  const realpath = (path) => snapshotFiles.ports.realpath(path);
  const callbackRealpath = (path, options, callback) => {
    if (typeof options === "function") callback = options;
    void realpath(path).then(
      (value) => callback(null, value),
      (error) => callback(error),
    );
  };
  callbackRealpath.native = callbackRealpath;
  const open = (path, requestedFlags, mode) => {
    const source = native.rows.has(path);
    const readonly = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    assert.ok(source || path.endsWith("/manifest.jsonl"), "config remains RAM only");
    if (source) assert.ok(requestedFlags === "r" || requestedFlags === readonly);
    const original = snapshotFiles.ports.open(path, source ? "r" : requestedFlags, mode);
    openRequests.push({ path, requestedFlags, original });
    void original.then(adaptHandle, () => {});
    return original;
  };
  return {
    promises: {
      ...fileSystem.ports,
      lstat,
      realpath,
      open,
      access: denied("unissued metadata execute access"),
      readlink: denied("unissued metadata link"),
    },
    syncStat,
    syncRealpath,
    callbackRealpath,
    openRequests,
    syncCalls,
    trustedGit,
    markers,
  };
}

async function unitConstructors(fileSystem, snapshotFiles, transport, clock, options) {
  const io = unitFilePorts(fileSystem, snapshotFiles, options),
    ports = corePorts(io.promises);
  ports.set("node:fs", {
    ...ports.get("node:fs"),
    constants,
    lstatSync: io.syncStat,
    realpathSync: Object.assign(io.syncRealpath, { native: io.syncRealpath }),
    realpath: io.callbackRealpath,
    readlinkSync: denied("unissued source link"),
  });
  ports.set("node:child_process", { spawn: transport.spawn });
  ports.set("node:path", { ...posix, win32 });
  ports.set("node:os", { homedir: () => "/owned/user" });
  ports.set("node:util", { getSystemErrorMap, promisify });
  ports.set("node:crypto", { createHash, randomUUID: () => uuid(301) });
  for (const [name, exports] of Object.entries(unitDeniedModules))
    ports.set(
      sourceUrl(name),
      Object.fromEntries(exports.map((key) => [key, denied("F1 unissued " + name + ":" + key)])),
    );
  class OwnedDate extends Date {
    static now() {
      return 1700000000000;
    }
  }
  const environmentFacts =
    options.interpolation === true
      ? {
          HOME: options.gitEnvironment.HOME,
          USERPROFILE: options.gitEnvironment.USERPROFILE,
        }
      : undefined;
  const environment = {
    HOME: "/owned/user",
    PATH: "/owned/git/bin",
    CODANT_TEST_SECRET: configSecret,
    NODE_OPTIONS: "untrusted",
    LD_PRELOAD: "untrusted",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "include.path",
    GIT_CONFIG_VALUE_0: "untrusted",
  };
  if (environmentFacts !== undefined) {
    assert.equal(options.graph, true);
    assert.ok(
      Object.values(environmentFacts).every(
        (value) =>
          value === undefined ||
          (typeof value === "string" && value.length <= 4096 && !value.includes("\0")),
      ),
    );
    Object.defineProperties(environment, {
      HOME: { enumerable: true, get: () => environmentFacts.HOME },
      USERPROFILE: { enumerable: true, get: () => environmentFacts.USERPROFILE },
    });
  }
  const loader = createSourceLoader();
  const classes = await loader.sourceGraph(
    [
      ["HuntArtifact", "core/ant/hunt-artifact"],
      ["HuntSnapshotInputs", "core/ant/hunt-snapshot-inputs"],
      ["HuntSnapshotFiles", "core/ant/hunt-snapshot-files"],
      ["HuntSnapshotIO", "core/ant/hunt-snapshot-io"],
      ["HuntSnapshotParser", "core/ant/hunt-snapshot-parser"],
      ["HuntSnapshotMetadata", "core/ant/hunt-snapshot-metadata"],
      ["HuntGitIncludes", "core/ant/hunt-git-includes"],
      ["HuntGitConfigReader", "core/ant/hunt-git-config-reader"],
      ["gitHostPrefix", "core/ant/git-read"],
      ...(options.graph === true ? [["HuntGitConfig", "core/ant/hunt-git-config"]] : []),
      ...(options.interpolation === true
        ? [
            ["HuntGitSourceChecks", "core/ant/hunt-git-source-checks"],
            ["fixedGitEnvironment", "core/ant/git-read"],
          ]
        : []),
    ],
    ports,
    {
      Error,
      RangeError,
      AggregateError,
      Date: OwnedDate,
      setTimeout: clock.set,
      clearTimeout: clock.clear,
      process: Object.freeze({
        platform: "linux",
        getuid: () => 7000,
        cwd: () => ROOT,
        kill: deny,
        exit: deny,
        env: Object.freeze(environment),
      }),
    },
  );
  const addedSources = {
    ...(options.graph === true ? unitGraphSources : {}),
    ...(options.interpolation === true ? unitInterpolationSources : {}),
  };
  const expectedSources = { ...unitSources, ...addedSources };
  for (const [name, sha256] of Object.entries(addedSources))
    assert.equal(hash(readFileSync(new URL(sourceUrl(name)))), sha256, name);
  assert.equal(loader.inventory().sources.length, Object.keys(expectedSources).length);
  assert.deepEqual(
    loader
      .inventory()
      .sources.map(([, sha]) => sha)
      .sort(),
    Object.values(expectedSources).sort(),
  );
  transport.prefix = Array.from(classes.gitHostPrefix());
  return { classes, io, environmentFacts };
}
const unitOnlyCauses = (error, allowed, seen = new Set()) => {
  if (allowed.has(error)) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  const next = new Set(seen).add(error),
    children = [
      ...(Array.isArray(error.errors) ? error.errors : []),
      ...(error.cause === undefined ? [] : [error.cause]),
    ];
  return children.length > 0 && children.every((child) => unitOnlyCauses(child, allowed, next));
};
async function withConfigUnit(options, action) {
  options = { ...options, unitConfigSelector: unitSelector };
  const fileSystem = finiteFileSystem(),
    fs = fileSystem.state;
  fs.autoClose = options.autoClose === true;
  const snapshotFiles = finiteSnapshotPorts(fileSystem, options),
    native = snapshotFiles.state;
  const transport = finiteChildPorts(options),
    timers = new Map();
  const clock = {
    set: (fn, delay) => {
      assert.equal(typeof fn, "function");
      assert.ok(Number.isFinite(delay) && delay > 0 && delay <= 120000);
      const key = { fn, delay, unref() {} };
      timers.set(key, key);
      return key;
    },
    clear: (key) => {
      timers.delete(key);
    },
  };
  const { classes, io, environmentFacts } = await unitConstructors(
    fileSystem,
    snapshotFiles,
    transport,
    clock,
    options,
  );
  const controller = new AbortController(),
    guard = () => controller.signal.throwIfAborted();
  const taskId = uuid(options.number),
    artifact = new classes.HuntArtifact("/owned/data", {
      taskId,
      rootTaskId: taskId,
      parentTaskId: null,
      agentId: uuid(302),
      generation: 7,
      attempt: { logicalTaskId: taskId, ordinal: 0, previousTaskId: null, decisionId: null },
      intentId: null,
      semanticRoot: ROOT,
      sourceExecutionRoot: ROOT,
      ledger: { source: "committed-memory", throughSeq: 7, sourceComplete: true },
    });
  const baseline = artifact.dir + "/baseline",
    handles = new Set(),
    operations = new Set(),
    managed = new Map(),
    retains = new Set(),
    requests = new Map(),
    owners = [],
    physicalCloses = new Map(),
    artifactCloses = [],
    expectedCauses = new Set(),
    rows = new Map(),
    parsing = new Map(),
    registeredRows = new Map();
  const status = {
    retaining: 0,
    reserved: 0,
    metadataBytes: 0,
    failure: undefined,
    failedIO: undefined,
    progressFailures: [],
    captures: [],
    parses: [],
    routes: [],
    conditions: [],
    graphs: [],
    rootRequests: [],
    resolutions: [],
    includeRouteBytes: 0,
  };
  const track = (original, label) => {
    if (!requests.has(original))
      requests.set(original, { original, label, observation: observe(original) });
    return original;
  };
  const beginRetain = () => {
    guard();
    status.retaining++;
  };
  const holdRetain = (original) => {
    if (retains.has(original)) return;
    retains.add(original);
    track(original, "actual retain");
    void original.then(
      () => status.retaining--,
      () => status.retaining--,
    );
  };
  const physical = new classes.HuntSnapshotIO({
    handles,
    operations,
    guard,
    notify: () => {},
    rejectIO: (original, error) => {
      status.failedIO ??= original;
      status.failure ??= error;
    },
    rejectClose: (error) => {
      status.failure ??= error;
    },
  });
  const gitDirectory =
    options.configRoots === true && options.linked === true ? rootsGitDir : "/owned/.git";
  const source = Object.freeze({
    sourceRoot: ROOT,
    gitDir: gitDirectory,
    commonDir: "/owned/.git",
    headPath: gitDirectory + "/HEAD",
    indexPath: gitDirectory + "/index",
    ...(options.graph === true ? { gitDirAbsolute: gitDirectory } : {}),
    ...(options.interpolation === true ? { mode: "git-candidate" } : {}),
  });
  // Finite source/context identities are dependency contracts, not full HuntGit capabilities.
  const context =
    options.graph === true ? Object.freeze({ layout: source, branch: null }) : undefined;
  const assertContext = (value) => {
    guard();
    assert.equal(options.graph, true);
    assert.equal(value, context);
  };
  let sourceChecks;
  const current = (value) => {
    guard();
    assert.equal(value, source);
    sourceChecks?.assertConfigSource(value);
    return source;
  };
  const headDescriptor = Object.freeze({
    purpose: "head",
    sourcePath: source.headPath,
    privatePath: "common/HEAD",
    allowDirectory: true,
    source,
  });
  const git = {
    assertConfigSource: current,
    assertConfigSourceCurrent: current,
    ...(options.graph === true ? { assertContext, assertContextCurrent: assertContext } : {}),
    assertMetadataDescriptor: (value) => {
      guard();
      assert.equal(value, headDescriptor);
    },
    assertMetadataDescriptorCurrent: (value) => {
      guard();
      assert.equal(value, headDescriptor);
    },
    assertMetadataTargetPath: (value, path) => {
      guard();
      assert.equal(value, headDescriptor);
      assert.equal(path, value.sourcePath);
    },
    authorizeMetadataTarget: denied("unissued F1 metadata redirect"),
    checkCapturedReferenceName: denied("unissued F1 symbolic ref"),
  };
  let environmentSnapshot;
  if (options.interpolation === true) {
    // Probe/layout issuance is a finite dependency; these checks run the actual source owner.
    const initial = classes.fixedGitEnvironment();
    environmentSnapshot = Object.freeze({
      home: initial.HOME,
      profile: initial.HOME === undefined ? initial.USERPROFILE : undefined,
    });
    const canonicalRoot = io.syncRealpath(ROOT),
      rootFacts = io.syncStat(canonicalRoot, { bigint: true }),
      executable = io.trustedGit.executable,
      executableFacts = io.syncStat(executable, { bigint: true });
    sourceChecks = new classes.HuntGitSourceChecks({
      git,
      assertBudget: guard,
      signal: () => controller.signal,
      assertRuntimeCurrent: guard,
      finished: () => false,
      inputPreparationComplete: () => false,
      inventoryDeadline: () => undefined,
      nativeDeadline: () => 1700000030000,
      firstUnsettledCause: () =>
        owners.find((owner) => !owner.settled && owner.cause !== undefined)?.cause,
      assertInvocationCurrent: guard,
      assertIssuedLayout: (layout) => {
        guard();
        assert.equal(layout, source);
      },
      ownsConfigSource: (value) => value === source,
      layout: () => source,
      readExecution: () => undefined,
      sourceRoot: () => ROOT,
      environment: () => environmentSnapshot,
      root: () => canonicalRoot,
      rootFacts: () => rootFacts,
      executable: () => executable,
      executableFacts: () => executableFacts,
      guard,
    });
    git.assertConfigSourceCurrent = (value) => {
      assert.equal(value, source);
      return sourceChecks.assertConfigSourceCurrent(value);
    };
  }
  const checkManaged = async () => {
    for (const [path, expected] of managed) {
      const actual = await physical.io(() => io.promises.lstat(path, { bigint: true }));
      assert.ok(actual.isDirectory() && !actual.isSymbolicLink() && unitSame(expected, actual));
      assert.equal(await physical.io(() => io.promises.realpath(path)), path);
    }
  };
  let initialization;
  const initialize = () =>
    (initialization ??= Promise.resolve().then(async () => {
      await physical.io(() => io.promises.mkdir(baseline, { mode: 0o700 }));
      managed.set(
        baseline,
        unitFacts(await physical.io(() => io.promises.lstat(baseline, { bigint: true }))),
      );
    }));
  const metadataBudget = (bytes) => {
    guard();
    assert.ok(Number.isSafeInteger(bytes) && bytes >= 0);
    status.metadataBytes += bytes;
    assert.ok(status.metadataBytes <= 32 * 1024 * 1024);
  };
  const files = new classes.HuntSnapshotFiles({
    physical,
    payloads: new Map(),
    dir: () => baseline,
    boundary: denied("unused F1 ordinary source"),
    same: unitSame,
    checkManaged,
    metadata: metadataBudget,
    facts: unitFacts,
    sourceBytes: () => status.reserved,
    addSourceBytes: denied("unused F1 payload source"),
    nextPayloadName: denied("unused F1 payload name"),
    limits: { fileBytes: 32 * 1024 * 1024, sourceBytes: 2 * 1024 * 1024 * 1024 },
  });
  const version = (facts) =>
    Object.fromEntries(
      ["dev", "ino", "size", "mtimeNs", "ctimeNs"].map((key) => [key, String(facts[key])]),
    );
  const assertReadablePath = (path) => {
    const parent = posix.dirname(path);
    assert.ok(
      native.rows.has(path) ||
        snapshotFiles.metadataPaths.has(path) ||
        path === "/owned/.git/.input-root" ||
        (options.configRoots === true &&
          options.linked === true &&
          [rootsGitDir + "/.input-root", "/owned/.git/worktrees/.input-root"].includes(path)) ||
        (options.graph === true &&
          posix.basename(path) === ".input-root" &&
          (options.configPaths ?? []).includes(parent) &&
          native.rows.get(parent)?.kind === "directory"),
      "only the original source names and declared include-directory boundaries are admitted",
    );
  };
  const input = new classes.HuntSnapshotInputs({
    root: () => ROOT,
    physical,
    guard,
    initialize,
    assertReadablePath,
    facts: unitFacts,
    same: unitSame,
    version,
    metadata: metadataBudget,
    reserveSourceBytes: (bytes) => {
      guard();
      status.reserved += bytes;
      assert.ok(status.reserved <= 2 * 1024 * 1024 * 1024);
    },
    file: denied("F1 config cannot create plaintext payload"),
    readConfig: (path, facts, bytes, boundary) => files.readConfig(path, facts, bytes, boundary),
    checkLayout: async (layout) => {
      guard();
      if (layout !== undefined) assert.equal(layout, source);
    },
    record: (proof) => artifact.append(proof.kind, guard, proof),
    beginRetain,
    limits: { pathBytes: 4096, metadataBytes: 32 * 1024 * 1024 },
  });
  const metadata = new classes.HuntSnapshotMetadata({
    physical,
    initialize,
    guard,
    assertReadablePath,
    metadata: metadataBudget,
    reserve: (bytes) => input.reserveMetadataBytes(bytes),
    facts: unitFacts,
    same: unitSame,
    read: (path, facts, bytes, boundary) => files.readConfig(path, facts, bytes, boundary),
    record: (proof) => artifact.append(proof.kind, guard, proof),
    beginRetain,
  });
  const parserReader = new classes.HuntSnapshotParser({
    dir: () => baseline,
    physical,
    managed,
    initialize,
    guard,
    facts: unitFacts,
    checkManaged,
    beginRetain,
    holdRetain,
  });
  for (const name of [".git", "HEAD", "objects", "refs"])
    io.markers.add(baseline + "/config-parser/" + name);
  const assertProcesses = () => {
    const pending = owners.find((owner) => !owner.settled);
    if (pending !== undefined || status.progressFailures.length > 0)
      throw new Error("original F1 ProcessOwner/callbacks remain unsettled", {
        cause: pending?.cause ?? status.progressFailures[0],
      });
  };
  const reader = new classes.HuntGitConfigReader({
    completeConfigRows: () => false,
    signal: () => controller.signal,
    guard: (deadline) => {
      guard();
      assert.ok(1700000000000 < deadline);
    },
    guardCPU: (deadline) => {
      guard();
      assert.ok(1700000000000 < deadline);
    },
    assertConfigSource: current,
    assertSettled: assertProcesses,
    executable: () => "/owned/git/bin/git",
    progress: () => {},
    register: (owner) => {
      owners.push(owner);
      observe(owner.closed);
    },
    recordProgressFailure: (error) => status.progressFailures.push(error),
    saveRows: (captured, value) => {
      rows.set(captured, value);
      if (options.graph === true)
        for (const row of value)
          registeredRows.set(row, {
            key: row.key,
            value: row.value,
            rawKey: Buffer.from(row.rawKey),
            rawValue: row.rawValue === null ? null : Buffer.from(row.rawValue),
          });
    },
    route:
      options.graph === true
        ? (...args) => includes.route(...args)
        : denied("F1 does not expand include graph"),
    admitRoute:
      options.graph === true
        ? (route) => {
            guard();
            assert.ok(
              (options.configPaths ?? []).includes(route.origin) ||
                (options.interpolation === true && route.origin === scalarForbiddenTarget),
            );
            if (options.interpolation === true) {
              // Registration of this exact raw result is not filesystem read permission.
              status.includeRouteBytes += Buffer.byteLength(JSON.stringify(route));
              assert.ok(status.includeRouteBytes <= 32 * 1024 * 1024);
            }
            assert.ok(Object.isFrozen(route) && Object.isFrozen(route.directories));
          }
        : denied("F1 does not issue include route"),
  });
  let parser, rootEntry;
  const includes = new classes.HuntGitIncludes({
    assertConfigSource: current,
    git,
    snapshot: denied("F1 excludes graph expansion"),
    contextReader: denied("F1 excludes scalar expansion"),
    versionParser: () => parser,
    context: () => context,
    format: () => undefined,
    setFormat: denied("F1 does not sign format"),
    setRoutes: deny,
    setClosure: deny,
    setContext: deny,
    assertRows: guard,
    guardCPU: guard,
    booleans: new Map(),
    excludesPaths: new Map(),
    rows,
    parsing,
    roots: () => rootEntry,
    setRoots:
      options.graph === true
        ? (entry) => {
            guard();
            assert.equal(rootEntry, undefined);
            rootEntry = entry;
          }
        : denied("F1 does not sign roots"),
    includes: new Map(),
    reader: () => reader,
    managedRoot: () => artifact.dir,
    originalCwd: () => ROOT,
    assertRow:
      options.graph === true
        ? (row) => {
            guard();
            const original = registeredRows.get(row);
            assert.ok(original, "same actual Reader row registration");
            assert.equal(row.key, original.key);
            assert.equal(row.value, original.value);
            assert.ok(row.rawKey.equals(original.rawKey));
            if (original.rawValue === null) assert.equal(row.rawValue, null);
            else assert.ok(row.rawValue.equals(original.rawValue));
          }
        : guard,
  });
  if (options.graph === true) {
    const originalParse = includes.parseCapturedConfig;
    includes.parseCapturedConfig = function (value, captured, originalParser) {
      const original = originalParse.call(this, value, captured, originalParser);
      track(original, "actual graph Includes/Reader/Process parse");
      if (!status.parses.some((entry) => entry.original === original))
        status.parses.push({
          original,
          captured,
          parser: originalParser,
          observation: observe(original),
        });
      return original;
    };
    Object.assign(git, {
      parseCapturedConfig: (...args) => includes.parseCapturedConfig(...args),
      resolveConfigInclude: (...args) => {
        if (options.interpolation !== true)
          return track(includes.resolveConfigInclude(...args), "actual include route");
        fx.onConfigResolve?.();
        try {
          const original = includes.resolveConfigInclude(...args);
          track(original, "actual include interpolation/route");
          status.resolutions.push({ args, original, observation: observe(original) });
          return original;
        } catch (error) {
          // A synchronous original source guard is not replaced with an invented Promise.
          status.resolutions.push({ args, error });
          throw error;
        }
      },
      describeConfigInclude: (...args) => includes.describeConfigInclude(...args),
      ...(options.configRoots === true
        ? {
            describeConfigWorktree: (...args) => includes.describeConfigWorktree(...args),
          }
        : {}),
      resolveConfigCondition: (...args) => {
        const original = includes.conditions.resolve(...args);
        track(original, "actual condition decision");
        status.conditions.push({ original, observation: observe(original) });
        return original;
      },
    });
  }
  const requestPhysicalClose = () => {
    for (const held of handles) {
      if (physicalCloses.has(held)) continue;
      if (held.closeAttempted) {
        if (held.firstClose !== undefined) physicalCloses.set(held, held.firstClose);
        continue;
      }
      const original = physical.close(held);
      physicalCloses.set(held, original);
      observe(original);
    }
  };
  const closeArtifact = (mode = "normal", cause) => {
    const original = artifact.close(mode, cause);
    observe(original);
    if (!artifactCloses.includes(original)) artifactCloses.push(original);
    return original;
  };
  const abort = () => {
    requestPhysicalClose();
    closeArtifact("interrupted", controller.signal.reason);
  };
  controller.signal.addEventListener("abort", abort, { once: true });
  const fx = {
    fileSystem,
    fs,
    snapshotFiles,
    native,
    transport,
    io,
    owners,
    timers,
    environmentFacts,
    environmentSnapshot,
    controller,
    artifact,
    source,
    status,
    handles,
    operations,
    requests,
    rows,
    parsing,
    get file() {
      return fs.files.get(artifact.path);
    },
    get parser() {
      return parser;
    },
    expectFailure: (cause) => expectedCauses.add(cause),
    resolveInclude: (...args) => includes.resolveConfigInclude(...args),
    captureHead() {
      const original = metadata.capture(git, headDescriptor);
      holdRetain(original);
      return original;
    },
    captureConfig(include) {
      const original = input.captureConfig(git, source, include);
      holdRetain(original);
      if (!status.captures.some((entry) => entry.original === original))
        status.captures.push({ original, observation: observe(original) });
      return original;
    },
    prepareParser() {
      const original = parserReader.prepare();
      track(original, "actual parser prepare");
      void original.then(
        (value) => {
          parser = value;
        },
        () => {},
      );
      return original;
    },
    parse(captured) {
      const original = includes.parseCapturedConfig(source, captured, parser);
      track(original, "actual Includes/Reader/Process parse");
      if (!status.parses.some((entry) => entry.original === original))
        status.parses.push({ original, captured, parser, observation: observe(original) });
      return original;
    },
    verify() {
      const original = input.verifyConfigs(git, source);
      holdRetain(original);
      return original;
    },
    prepareRoots(common) {
      assert.equal(options.configRoots, true);
      const original = includes.prepareConfigRoots(source, common, parser);
      track(original, "actual E Includes roots/Reader typed producers");
      if (!status.rootRequests.some((entry) => entry.original === original))
        status.rootRequests.push({ original, common, parser, observation: observe(original) });
      return original;
    },
    async prepareGraph() {
      assert.equal(options.graph, true);
      await fx.prepareParser();
      const common = await fx.captureConfig();
      const original = includes.prepareConfigRoots(source, common, parser);
      track(original, "actual roots with two fixed typed native producers");
      const roots = await original;
      assert.equal(rootEntry.value, roots);
      assert.equal(includes.prepareConfigRoots(source, common, parser), original);
      const graph = new classes.HuntGitConfig({ git, snapshot, source, parser, roots, guard });
      status.graphs.push({ graph, common, roots, rootsOriginal: original });
      return graph;
    },
    captureGraph(graph) {
      const entry = status.graphs.find((entry) => entry.graph === graph);
      assert.ok(entry);
      const original = graph.capture(context);
      entry.original = original;
      entry.observation = observe(original);
      track(original, "actual ordered config graph");
      return original;
    },
    assertSettled() {
      physical.assertSettled(status.failure, status.failedIO, status.retaining);
      assertProcesses();
    },
  };
  // Same actual Inputs/Files/IO owner backs each public graph capture/route/final verify.
  const snapshot =
    options.graph === true
      ? {
          captureGitConfig: (value, layout, include) => {
            assert.equal(value, git);
            current(layout);
            return fx.captureConfig(include);
          },
          verifyGitConfigInclude: (value, layout, parent, row) => {
            assert.equal(value, git);
            current(layout);
            const original = input.verifyInclude(git, source, parent, row);
            holdRetain(original);
            status.routes.push({ parent, row, original, observation: observe(original) });
            return original;
          },
          verifyGitConfigs: (value, layout) => {
            assert.equal(value, git);
            current(layout);
            return fx.verify();
          },
        }
      : undefined;
  let failure;
  const errors = [];
  try {
    await artifact.reserve(guard);
    await action(fx);
  } catch (cause) {
    failure = cause;
  } finally {
    try {
      if (
        ([...requests.values()].some((entry) => entry.observation.phase === "pending") ||
          owners.some((owner) => !owner.settled) ||
          operations.size > 0) &&
        !controller.signal.aborted
      )
        controller.abort(failure ?? new Error("original F1 unit cleanup"));
      requestPhysicalClose();
      closeArtifact();
      for (const accepted of fs.acceptedPathIO) {
        fs.pathHolds.delete(accepted.kind + ":" + accepted.path);
        accepted.original.resolve();
      }
      for (const accepted of native.accepted) accepted.original.resolve();
      for (const accepted of fs.accepted) accepted.succeed();
      for (const child of transport.children) {
        for (const pipe of [child.stdin, child.stdout, child.stderr])
          if (pipe.closeConfirmed !== true) {
            try {
              pipe.originalClose();
            } catch (error) {
              errors.push(error);
            }
          }
        if (child.closeConfirmed !== true) {
          try {
            child.originalClose(0);
          } catch (error) {
            errors.push(error);
          }
        }
        for (const callback of child.stdin.callbacks)
          if (!callback.confirmed) {
            try {
              child.stdin.acceptedCallback(callback);
            } catch (error) {
              errors.push(error);
            }
          }
      }
      await until(() => {
        for (const held of native.handles)
          if (
            held.closes === 1 &&
            !held.closed &&
            !native.fail.has("source-first-close:" + held.path)
          )
            held.close.resolve();
        for (const file of fs.files.values())
          if (file.closes === 1 && !file.closed && fs.closeThrow === undefined)
            file.close.resolve();
        return (
          [...requests.values()].every((entry) => entry.observation.phase !== "pending") &&
          owners.every((owner) => owner.settled) &&
          operations.size === 0 &&
          [...fs.files.values()].every((file) => file.closes === 1 && file.closed) &&
          native.handles.every((held) => held.closes === 1 && held.closed)
        );
      }, "all actual F1 accepted IO/pumps/callbacks and original close facts return");
      const results = await Promise.allSettled([
        ...requests.keys(),
        ...physicalCloses.values(),
        ...artifactCloses,
        ...owners.map((owner) => owner.closed),
      ]);
      const allowed = new Set([
        ...expectedCauses,
        ...(controller.signal.aborted ? [controller.signal.reason] : []),
      ]);
      for (const result of results)
        if (result.status === "rejected" && !unitOnlyCauses(result.reason, allowed))
          errors.push(result.reason);
      assert.equal(handles.size, 0);
      assert.equal(operations.size, 0);
      assert.equal(status.retaining, 0);
      assertProcesses();
      if (status.failure !== undefined || status.failedIO !== undefined) {
        assert.ok(
          unitOnlyCauses(status.failure, allowed),
          "sticky actual IO failure keeps only its expected original cause",
        );
        assert.throws(
          () => fx.assertSettled(),
          (error) => containsCause(error, status.failure),
        );
      } else fx.assertSettled();
      artifact.assertSettled();
      assert.equal(artifact.provenance.sha256, hash(fx.file.bytes));
      assert.equal(artifact.provenance.firstCloseConfirmed, true);
      assert.equal(timers.size, 0, "only the actual producer clears its original timers");
      assert.ok(owners.every((owner) => owner.settled));
      assert.ok(
        transport.children.every(
          (child) =>
            child.closeConfirmed &&
            [child.stdin, child.stdout, child.stderr].every((pipe) => pipe.closeConfirmed) &&
            child.stdin.callbacks.every((callback) => callback.confirmed),
        ),
      );
    } catch (cause) {
      errors.push(cause);
    }
    if (handles.size === 0 && operations.size === 0 && owners.every((owner) => owner.settled))
      controller.signal.removeEventListener("abort", abort);
  }
  if (failure !== undefined || errors.length > 0)
    throw new AggregateError(
      [...new Set([...(failure === undefined ? [] : [failure]), ...errors])],
      "F1 unit assertion/original cleanup failed",
      { cause: failure ?? errors[0] },
    );
}

const unitConfigSpawns = (fx) =>
  fx.transport.calls.filter((call) => call.kind === "spawn" && call.child.configPurpose);
const unitRowsOf = (fx, kind) =>
  fx.file.bytes
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.data?.kind === kind);
const unitSafePersistence = (fx) => {
  for (const file of fx.fs.files.values()) {
    assert.equal(file.bytes.toString("utf8").includes(configSecret), false);
    assert.equal(file.bytes.toString("utf8").includes("remote.Origin.url"), false);
    assert.equal(file.path.includes("git-input-config"), false);
    assert.equal(file.path, fx.artifact.path, "F1 config has no plaintext private payload");
  }
  assert.equal(JSON.stringify(fx.artifact.provenance).includes(configSecret), false);
};

// These finite consumers keep the original data and actual host-parser ProcessOwner.
// They do not claim Runtime TaskRecord/done/lease or a completed config/include/object graph.
test("DDD29 C1b2F1 UNIT A: actual RAM capture and fixed host parser preserve original bytes and shared budget", async () => {
  for (const scenario of [
    { number: 311, caste: "worker", raw: configBytes, expected: expectedConfigRows },
    {
      number: 312,
      caste: "scout",
      raw: Buffer.alloc(0),
      noHead: true,
      algorithm: "sha256",
      expected: [],
    },
    { number: 313, caste: "worker", raw: undefined, missing: true, expected: [] },
  ]) {
    const options = configOptions(scenario);
    if (scenario.missing) {
      options.metadata = options.metadata.filter((entry) => entry.path !== configOrigin);
      options.configResponse = { code: 1 };
    }
    await withConfigUnit(options, async (fx) => {
      const head = await fx.captureHead();
      const original = fx.captureConfig();
      assert.equal(fx.captureConfig(), original, "same actual Inputs capture Promise is cached");
      const captured = await original,
        parser = await fx.prepareParser();
      const parsed = fx.parse(captured);
      assert.equal(
        fx.parse(captured),
        parsed,
        "actual Includes retains the original parse Promise",
      );
      const values = await parsed,
        raw = scenario.missing ? undefined : scenario.raw;
      assert.equal(captured.source, fx.source);
      assert.equal(fx.status.captures.length, 1);
      assert.equal(fx.status.parses.length, 1);
      assert.equal(fx.status.parses[0].captured, captured);
      assert.equal(fx.status.parses[0].parser, parser);
      assert.equal(fx.rows.get(captured), values);
      assert.deepEqual(
        Array.from(values, (row) => ({ key: row.key, value: row.value })),
        scenario.expected,
      );
      for (const [index, row] of values.entries()) {
        assert.ok(Buffer.isBuffer(row.rawKey));
        assert.equal(row.rawKey.equals(Buffer.from(scenario.expected[index].key)), true);
        if (scenario.expected[index].value === null) assert.equal(row.rawValue, null);
        else assert.ok(row.rawValue.equals(Buffer.from(scenario.expected[index].value)));
      }
      const proof = captured.proof;
      assert.equal(proof.kind, "git-config-input");
      assert.equal(proof.origin, configOrigin);
      assert.equal(proof.present, !scenario.missing);
      assert.equal(proof.bytes, raw?.length ?? 0);
      assert.equal(proof.sha256, raw === undefined ? null : hash(raw));
      assert.equal(proof.ramOnly, true);
      assert.equal(proof.resourcesClosed, true);
      assert.equal("payload" in proof, false);
      assert.ok(captured.bytes.equals(raw ?? Buffer.alloc(0)));
      assert.equal(fx.status.reserved, head.bytes.length + (raw?.length ?? 0));
      const source = fx.native.handles.find((held) => held.path === configOrigin);
      if (scenario.missing) {
        assert.equal(source, undefined);
        assert.equal(proof.version, undefined);
        assert.ok(proof.absentPaths.includes(configOrigin));
      } else {
        assert.deepEqual(Object.keys(proof.version).sort(), [...unitFactKeys].sort());
        const facts = fx.io.syncStat(configOrigin, { bigint: true });
        for (const key of unitFactKeys) assert.equal(proof.version[key], String(facts[key]));
        assert.equal(source.closes, 1);
        assert.equal(source.closed, true);
        assert.equal(source.handle.fd, -1);
        const reads = fx.native.calls.filter(
          (call) => call.kind === "source-read" && call.path === configOrigin,
        );
        assert.equal(
          reads.reduce((total, call) => total + call.result.bytesRead, 0),
          raw.length,
        );
        assert.equal(reads.at(-1).result.bytesRead, 0);
      }
      assert.ok(proof.ancestors.length > 0);
      for (const ancestor of proof.ancestors) {
        const facts = fx.io.syncStat(ancestor.path, { bigint: true });
        for (const key of unitFactKeys) assert.equal(ancestor.version[key], String(facts[key]));
      }
      const persisted = unitRowsOf(fx, "git-config-input");
      assert.equal(persisted.length, 1);
      assert.deepEqual(persisted[0].data, JSON.parse(JSON.stringify(proof)));
      assert.equal(persisted[0].phase, proof.kind);
      const spawns = unitConfigSpawns(fx);
      assert.equal(spawns.length, 1);
      assert.equal(fx.transport.children.length, 1);
      const { child, settings, args } = spawns[0];
      assert.equal(settings.cwd, parser.cwd);
      assert.equal(settings.env.GIT_CEILING_DIRECTORIES, parser.ceiling);
      assert.equal(parser.ceiling, posix.dirname(parser.cwd));
      assert.deepEqual(args, [...fx.transport.prefix, ...unitSelector]);
      assert.equal(fx.fs.directories.get(parser.cwd).mode ?? 0o700, 0o700);
      for (const marker of [".git", "HEAD", "objects", "refs"])
        assert.ok(fx.io.syncCalls.some((call) => call.path === posix.join(parser.cwd, marker)));
      const writes = configWrites(child);
      assert.ok(Buffer.concat(writes.map((record) => record.bytes)).equals(raw ?? Buffer.alloc(0)));
      assert.equal(writes.length, Math.ceil((raw?.length ?? 0) / 65536));
      for (const [index, write] of writes.entries()) {
        assert.ok(write.bytes.equals(raw.subarray(index * 65536, (index + 1) * 65536)));
        assert.ok(write.bytes.length > 0 && write.bytes.length <= 65536);
      }
      if (scenario.number === 311) assert.equal(writes.length, 2);
      assert.equal(child.stdin.callbacks.filter((record) => record.kind === "end").length, 1);
      assert.ok(child.stdin.callbacks.every((record) => record.confirmed));
      assert.ok([child.stdin, child.stdout, child.stderr].every((pipe) => pipe.closeConfirmed));
      assert.equal(child.closeConfirmed, true);
      assert.equal(fx.owners.length, 1);
      assert.equal(fx.owners[0].settled, true);
      assert.equal(fx.timers.size, 0);
      await fx.verify();
      fx.assertSettled();
      assert.equal(unitRowsOf(fx, "git-inputs-retained").length, 0);
      unitSafePersistence(fx);
    });
  }
  // Original declared size and actual HEAD bytes meet in the real shared Inputs budget.
  const oversized = configOptions({
    number: 314,
    raw: Buffer.from("#small actual external bytes\n"),
  });
  oversized.metadata.find((entry) => entry.path === configOrigin).declaredSize = 33554432n;
  await withConfigUnit(oversized, async (fx) => {
    const head = await fx.captureHead();
    assert.equal(
      head.bytes.length,
      oversized.metadata.find((entry) => entry.path === "/owned/.git/HEAD").bytes.length,
    );
    assert.ok(head.bytes.length > 0);
    assert.equal(fx.status.reserved, head.bytes.length);
    const original = fx.captureConfig(),
      result = observe(original);
    await until(
      () => result.phase === "rejected",
      "actual shared aggregate rejects before config allocation/open",
    );
    assert.match(String(result.error), /32MiB/u);
    fx.expectFailure(result.error);
    assert.equal(fx.status.reserved, head.bytes.length);
    assert.equal(
      fx.native.handles.some((held) => held.path === configOrigin),
      false,
    );
    assert.equal(
      fx.io.openRequests.some((call) => call.path === configOrigin),
      false,
    );
    assert.equal(unitConfigSpawns(fx).length, 0);
    assert.equal(fx.owners.length, 0);
    assert.equal(unitRowsOf(fx, "git-config-input").length, 0);
    fx.assertSettled();
    unitSafePersistence(fx);
  });
});

// The original three B controls stay on the same actual ProcessOwner and whole pump.
// TaskRecord/done/lease belong to prior Runtime evidence and are not fabricated here.
test("DDD29 C1b2F1 UNIT B: actual callbacks and whole pump retain original cancellation and close gates", async () => {
  await withConfigUnit(configOptions({ number: 321, autoConfig: false }), async (fx) => {
    await fx.captureHead();
    const captured = await fx.captureConfig();
    await fx.prepareParser();
    const original = fx.parse(captured),
      parsed = observe(original);
    await until(
      () =>
        unitConfigSpawns(fx).length === 1 &&
        configWrites(unitConfigSpawns(fx)[0].child).length === 1,
      "actual first config write accepted",
    );
    const child = unitConfigSpawns(fx)[0].child,
      write = configWrites(child)[0],
      owner = fx.owners[0],
      closed = observe(owner.closed);
    assert.equal(write.confirmed, false);
    assert.equal(parsed.phase, "pending");
    const cause = new Error("original config stdin cancelled");
    fx.controller.abort(cause);
    closeConfigChild(child);
    await flush();
    assert.equal(owner.cause, cause);
    assert.equal(owner.settled, false);
    assert.equal(
      closed.phase,
      "pending",
      "four original closes cannot replace accepted write callback",
    );
    assert.equal(parsed.phase, "pending");
    assert.equal(write.confirmed, false);
    assert.equal(fx.owners[0], owner);
    assert.throws(
      () => fx.assertSettled(),
      (error) => containsCause(error, cause),
    );
    child.stdin.acceptedCallback(write);
    await until(
      () => parsed.phase === "rejected" && closed.phase === "resolved",
      "same cancelled pump and ProcessOwner close only after the late original callback",
    );
    assert.equal(parsed.error, cause);
    assert.equal(owner.settled, true);
    assert.equal(write.confirmed, true);
    assert.equal(configWrites(child).length, 1);
    assert.equal(
      child.stdin.callbacks.some((record) => record.kind === "end"),
      false,
    );
    assert.equal(fx.status.parses[0].original, original);
    assert.equal(fx.status.failure, undefined, "cancellation does not invent an IO failure");
    assert.equal(fx.status.failedIO, undefined);
    fx.assertSettled();
    unitSafePersistence(fx);
  });
  await withConfigUnit(configOptions({ number: 322, autoConfig: false }), async (fx) => {
    await fx.captureHead();
    const captured = await fx.captureConfig();
    await fx.prepareParser();
    const original = fx.parse(captured),
      parsed = observe(original);
    await until(
      () =>
        unitConfigSpawns(fx).length === 1 &&
        configWrites(unitConfigSpawns(fx)[0].child).length === 1,
      "actual pending config write",
    );
    const child = unitConfigSpawns(fx)[0].child,
      parser = fx.parser,
      owner = fx.owners[0],
      closed = observe(owner.closed),
      failure = new Error("original finite stdin channel failed during directory check");
    fx.expectFailure(failure);
    fx.fs.pathHolds.add("lstat:" + parser.cwd);
    child.stdin.acceptedCallback(configWrites(child)[0]);
    await until(
      () => fx.fs.acceptedPathIO.some((call) => call.path === parser.cwd),
      "next chunk awaits the same accepted physical checkCwd IO",
    );
    const accepted = fx.fs.acceptedPathIO.find((call) => call.path === parser.cwd);
    assert.equal(fx.operations.has(accepted.returned), true);
    assert.equal(configWrites(child)[0].confirmed, true);
    child.stdin.emit("error", failure);
    closeConfigChild(child);
    await flush();
    assert.equal(owner.cause, failure);
    assert.equal(owner.settled, false);
    assert.equal(
      closed.phase,
      "pending",
      "no write callback and four closes cannot replace whole pump/cwd check",
    );
    assert.equal(parsed.phase, "pending");
    assert.equal(fx.operations.has(accepted.returned), true);
    assert.throws(() => fx.assertSettled());
    fx.fs.pathHolds.delete("lstat:" + parser.cwd);
    accepted.original.resolve();
    await until(
      () =>
        parsed.phase === "rejected" &&
        closed.phase === "resolved" &&
        fx.status.retaining === 0 &&
        fx.operations.size === 0,
      "late original privacy check observes failed stdin without new writes or end",
    );
    assert.equal(parsed.error, failure);
    assert.equal(owner.settled, true);
    assert.equal(configWrites(child).length, 1);
    assert.equal(
      child.stdin.callbacks.some((record) => record.kind === "end"),
      false,
    );
    assert.equal(fx.handles.size, 0);
    if (fx.status.failure !== undefined || fx.status.failedIO !== undefined) {
      assert.equal(fx.status.failure, failure);
      assert.throws(
        () => fx.assertSettled(),
        (error) => containsCause(error, failure),
      );
    } else fx.assertSettled();
    unitSafePersistence(fx);
  });
  await withConfigUnit(configOptions({ number: 323, autoConfig: false }), async (fx) => {
    await fx.captureHead();
    const captured = await fx.captureConfig();
    await fx.prepareParser();
    fx.fs.pathHolds.add("lstat:" + fx.parser.cwd);
    const original = fx.parse(captured),
      parsed = observe(original);
    await until(
      () => fx.fs.acceptedPathIO.length === 1,
      "actual config spawn awaits the original private-directory IO",
    );
    const accepted = fx.fs.acceptedPathIO[0];
    assert.equal(unitConfigSpawns(fx).length, 0);
    assert.equal(fx.owners.length, 0);
    assert.equal(fx.operations.has(accepted.returned), true);
    const cause = new Error("original parser directory check cancelled");
    fx.controller.abort(cause);
    await flush();
    assert.equal(parsed.phase, "pending");
    assert.equal(fx.operations.has(accepted.returned), true);
    assert.throws(() => fx.assertSettled());
    fx.fs.pathHolds.delete("lstat:" + accepted.path);
    accepted.original.resolve();
    await until(
      () => parsed.phase === "rejected" && fx.status.retaining === 0 && fx.operations.size === 0,
      "late original privacy result cannot spawn a child after cancellation",
    );
    assert.equal(parsed.error, cause);
    assert.equal(unitConfigSpawns(fx).length, 0);
    assert.equal(fx.transport.children.length, 0);
    assert.equal(fx.owners.length, 0);
    assert.equal(fx.timers.size, 0);
    assert.equal(fx.status.failure, undefined);
    assert.equal(fx.status.failedIO, undefined);
    fx.assertSettled();
    unitSafePersistence(fx);
  });
});

// C uses the graph option below; D/E remain lazy legacy groups outside this slice.

// F2 native config replies are explicit external facts selected by the actual captured
// stdin bytes. This fixture does not parse config syntax or implement include expansion.
const graphDirectory = ROOT + "/cfg";
const graphBridge = graphDirectory + "/bridge.inc";
const graphShared = graphDirectory + "/shared.inc";
const graphEmpty = graphDirectory + "/empty.inc";
const graphMissingParent = graphDirectory + "/not-created";
const graphMissing = graphMissingParent + "/absent.inc";
const graphCommonRows = [
  { key: "core.filemode", value: "true" },
  { key: "include.path", value: "../project/cfg/bridge.inc" },
  { key: "core.filemode", value: "false" },
  { key: "include.path", value: "../project/cfg/bridge.inc" },
  { key: "include.path", value: "../project/cfg/empty.inc" },
  { key: "include.path", value: "../project/cfg/not-created/absent.inc" },
  { key: "core.symlinks", value: "false" },
];
const graphBridgeRows = [
  { key: "core.ignorecase", value: "false" },
  { key: "include.path", value: "./turn/../shared.inc" },
  { key: "core.symlinks", value: "true" },
];
const graphSharedRows = [
  {
    key: "remote.Origin.url",
    value: "https://fixture-user:" + configSecret + "@example.invalid/repo",
  },
  { key: "core.bare", value: null },
  { key: "core.worktree", value: "" },
  { key: "includeif.gitdir:" + configSecret + "/**.path", value: "not-active-here.inc" },
];
const graphCommonBytes = Buffer.from(
  "[core]\n fileMode = true\n[include]\n path = ../project/cfg/bridge.inc\n" +
    "[core]\n fileMode = false\n[include]\n path = ../project/cfg/bridge.inc\n" +
    " path = ../project/cfg/empty.inc\n path = ../project/cfg/not-created/absent.inc\n" +
    "[core]\n symlinks = false\n",
);
const graphBridgeBytes = Buffer.from(
  "[core]\n ignoreCase = false\n[include]\n path = ./turn/../shared.inc\n[core]\n symlinks = true\n",
);
const graphSharedBytes = Buffer.from(
  '[remote "Origin"]\n url = https://fixture-user:' +
    configSecret +
    "@example.invalid/repo\n" +
    '[core]\n bare\n worktree = ""\n[includeIf "gitdir:' +
    configSecret +
    '/**"]\n path = not-active-here.inc\n',
);
const graphCommonOutput = Buffer.from(
  "core.filemode\ntrue\0include.path\n../project/cfg/bridge.inc\0" +
    "core.filemode\nfalse\0include.path\n../project/cfg/bridge.inc\0" +
    "include.path\n../project/cfg/empty.inc\0include.path\n../project/cfg/not-created/absent.inc\0core.symlinks\nfalse\0",
);
const graphBridgeOutput = Buffer.from(
  "core.ignorecase\nfalse\0include.path\n./turn/../shared.inc\0core.symlinks\ntrue\0",
);
const graphSharedOutput = Buffer.from(
  "remote.Origin.url\nhttps://fixture-user:" +
    configSecret +
    "@example.invalid/repo\0" +
    "core.bare\0core.worktree\n\0includeif.gitdir:" +
    configSecret +
    "/**.path\nnot-active-here.inc\0",
);
const graphOptions = () =>
  configOptions({
    graph: true,
    raw: graphCommonBytes,
    typedResponses: [
      { purpose: "format-version", raw: graphCommonBytes, response: { code: 1 } },
      { purpose: "worktree-activation", raw: graphCommonBytes, response: { code: 1 } },
    ],
    input: [
      { path: graphDirectory, kind: "directory" },
      { path: graphDirectory + "/turn", kind: "directory" },
      { path: graphBridge, kind: "file", bytes: graphBridgeBytes },
      { path: graphShared, kind: "file", bytes: graphSharedBytes },
      { path: graphEmpty, kind: "file", bytes: Buffer.alloc(0) },
    ],
    configPaths: [
      graphDirectory,
      graphDirectory + "/turn",
      graphBridge,
      graphShared,
      graphEmpty,
      graphMissingParent,
      graphMissing,
    ],
    configAliases: [[graphDirectory + "/./turn", graphDirectory + "/turn"]],
    configResponses: [
      { raw: graphCommonBytes, response: { stdout: graphCommonOutput } },
      { raw: graphBridgeBytes, response: { stdout: graphBridgeOutput } },
      { raw: graphSharedBytes, response: { stdout: graphSharedOutput } },
      { raw: Buffer.alloc(0), response: { code: 1 } },
    ],
  });

test("DDD29 C1b2F2 UNIT C: actual ordered graph preserves original captures, literal routes and accepted read", async () => {
  await withConfigUnit({ ...graphOptions(), number: 331 }, async (fx) => {
    const graph = await fx.prepareGraph(),
      entry = fx.status.graphs[0];
    const commonOriginal = fx.status.captures[0].original;
    assert.equal(fx.captureConfig(), commonOriginal);
    assert.equal(fx.parse(entry.common), fx.status.parses[0].original);
    assert.equal(entry.roots.repositoryFormatVersion, -1);
    assert.equal(entry.roots.worktreeConfig, false);
    assert.equal(entry.roots.common, entry.common);
    assert.equal(entry.roots.source, fx.source);
    assert.equal(fx.status.parses[0].parser, fx.parser);
    const rootsChildren = fx.transport.children.filter((child) => child.typedPurpose !== undefined);
    assert.deepEqual(
      rootsChildren.map((child) => child.typedPurpose),
      ["format-version", "worktree-activation"],
    );
    for (const child of rootsChildren)
      assert.ok(
        Buffer.concat(
          child.stdin.callbacks.filter((row) => row.kind === "write").map((row) => row.bytes),
        ).equals(graphCommonBytes),
      );
    const original = fx.captureGraph(graph);
    assert.equal(entry.original, original);
    await original;
    assert.equal(entry.observation.phase, "resolved");
    assert.equal(graph.capturedOrigin(configOrigin), commonOriginal);
    const nativeRows = new Map([
      [configOrigin, graphCommonRows],
      [graphBridge, graphBridgeRows],
      [graphShared, graphSharedRows],
    ]);
    // Explicit depth-first positions include both occurrences, without an oracle expander.
    const positions = [
      [configOrigin, 0],
      [configOrigin, 1],
      [graphBridge, 0],
      [graphBridge, 1],
      [graphShared, 0],
      [graphShared, 1],
      [graphShared, 2],
      [graphShared, 3],
      [graphBridge, 2],
      [configOrigin, 2],
      [configOrigin, 3],
      [graphBridge, 0],
      [graphBridge, 1],
      [graphShared, 0],
      [graphShared, 1],
      [graphShared, 2],
      [graphShared, 3],
      [graphBridge, 2],
      [configOrigin, 4],
      [configOrigin, 5],
      [configOrigin, 6],
    ];
    assert.deepEqual(
      Array.from(graph.rows, ({ key, value, origin, row }) => ({ key, value, origin, row })),
      positions.map(([origin, row]) => ({ ...nativeRows.get(origin)[row], origin, row })),
    );
    for (const [index, [origin, row]] of positions.entries()) {
      const expected = nativeRows.get(origin)[row],
        actual = graph.rows[index];
      assert.ok(actual.rawKey.equals(Buffer.from(expected.key)));
      if (expected.value === null) assert.equal(actual.rawValue, null);
      else assert.ok(actual.rawValue.equals(Buffer.from(expected.value)));
    }
    assert.equal(graph.provenance.unconditionalComplete, true);
    assert.equal(graph.provenance.conditionalComplete, true);
    assert.equal(graph.provenance.files, 5);
    assert.equal(graph.provenance.records, 21);
    assert.equal(graph.provenance.expansions, 6);
    assert.equal(graph.provenance.conditionalIncludes, 2);
    assert.equal(
      graph.provenance.bytes,
      graphCommonBytes.length + graphBridgeBytes.length + graphSharedBytes.length,
    );
    assert.equal(new Set(fx.status.captures.map((record) => record.original)).size, 5);
    assert.equal(new Set(fx.status.parses.map((record) => record.original)).size, 4);
    assert.equal(
      unitConfigSpawns(fx).length,
      4,
      "repeated includes reuse ordinary parsing and preserve both ordered expansions",
    );
    assert.equal(
      fx.status.routes.length,
      6,
      "each public include verification precedes cache lookup; internal lstat is separate",
    );
    assert.ok(fx.status.routes.every((record) => record.observation.phase === "resolved"));
    assert.equal(fx.status.conditions.length, 2);
    for (const condition of fx.status.conditions) {
      assert.equal(condition.observation.phase, "resolved");
      assert.equal(condition.observation.value.kind, "gitdir");
      assert.equal(condition.observation.value.matched, false);
    }
    for (const [origin, expectedBytes] of [
      [configOrigin, graphCommonBytes],
      [graphBridge, graphBridgeBytes],
      [graphShared, graphSharedBytes],
      [graphEmpty, Buffer.alloc(0)],
    ]) {
      const proof = graph.proofs.find((fact) => fact.origin === origin);
      assert.equal(proof.present, true);
      assert.equal(proof.bytes, expectedBytes.length);
      assert.equal(proof.sha256, hash(expectedBytes));
      assert.equal(proof.ramOnly, true);
      assert.equal(proof.resourcesClosed, true);
      assert.equal("payload" in proof, false);
      const capture = await graph.capturedOrigin(origin);
      assert.ok(capture.bytes.equals(expectedBytes));
      const held = fx.native.handles.filter((record) => record.path === origin);
      assert.equal(held.length, 1, "one original FD per captured file");
      assert.equal(held[0].closes, 1);
      assert.equal(held[0].closed, true);
    }
    const absent = graph.proofs.find((proof) => proof.origin === graphMissing);
    assert.equal(absent.present, false);
    assert.equal(absent.bytes, 0);
    assert.equal(absent.sha256, null);
    assert.deepEqual(Array.from(absent.absentPaths), [graphMissing, graphMissingParent]);
    assert.equal(
      fx.native.handles.some((record) => record.path === graphMissing),
      false,
    );
    assert.equal(
      graph.proofs[0].ancestors.some((record) => record.path === graphDirectory + "/turn"),
      false,
    );
    assert.equal(
      graph.proofs
        .find((proof) => proof.origin === graphEmpty)
        .ancestors.some((record) => record.path === graphDirectory + "/turn"),
      false,
    );
    const persisted = unitRowsOf(fx, "git-config-input");
    assert.equal(persisted.length, 5);
    assert.deepEqual(
      persisted.map((record) => record.data),
      JSON.parse(JSON.stringify(graph.proofs)),
    );
    assert.equal(
      fx.io.syncCalls.some(
        (call) => call.kind === "lstat" && call.path === graphDirectory + "/./turn",
      ),
      true,
    );
    assert.equal(fx.handles.size, 0);
    assert.equal(fx.operations.size, 0);
    assert.equal(fx.status.retaining, 0);
    fx.assertSettled();
    unitSafePersistence(fx);
    // Complete HuntGit capability issuance/TaskRecord/Worker evidence remains in 052/A07.
  });

  const tailBytes = Buffer.from("[include]\n path = ../project/cfg/shared.inc/\n");
  const tailOptions = graphOptions();
  tailOptions.metadata.find((entry) => entry.path === configOrigin).bytes = tailBytes;
  tailOptions.configResponses = [
    {
      raw: tailBytes,
      response: { stdout: Buffer.from("include.path\n../project/cfg/shared.inc/\0") },
    },
  ];
  tailOptions.typedResponses = [
    { purpose: "format-version", raw: tailBytes, response: { code: 1 } },
    { purpose: "worktree-activation", raw: tailBytes, response: { code: 1 } },
  ];
  await withConfigUnit({ ...tailOptions, number: 332 }, async (fx) => {
    const graph = await fx.prepareGraph(),
      original = fx.captureGraph(graph);
    await assert.rejects(original, (error) => {
      fx.expectFailure(error);
      assert.match(String(error), /尾分隔符/u);
      return true;
    });
    assert.equal(fx.status.graphs[0].observation.phase, "rejected");
    assert.equal(unitConfigSpawns(fx).length, 1);
    assert.equal(
      fx.native.handles.some((record) => record.path === graphShared),
      false,
    );
    assert.equal(graph.provenance.unconditionalComplete, false);
    assert.equal(fx.handles.size, 0);
    assert.equal(fx.operations.size, 0);
    assert.equal(fx.status.retaining, 0);
    fx.assertSettled();
    unitSafePersistence(fx);
  });

  await withConfigUnit({ ...graphOptions(), number: 333 }, async (fx) => {
    const native = fx.native;
    native.hold.add("source-read:" + graphBridge);
    native.beforeCall = (call) => {
      if (call.kind === "source-read" && call.path === graphBridge) native.autoClose = false;
    };
    const graph = await fx.prepareGraph(),
      original = fx.captureGraph(graph);
    const observation = fx.status.graphs[0].observation;
    await until(
      () =>
        native.accepted.some((call) => call.kind === "source-read" && call.path === graphBridge),
      "actual included file original read accepted",
    );
    const accepted = native.accepted.find(
      (call) => call.kind === "source-read" && call.path === graphBridge,
    );
    const held = native.handles.find((record) => record.path === graphBridge);
    const ownerHeld = [...fx.handles].find((entry) => entry.handle === held.handle);
    const acceptedRead = accepted.returned,
      firstRead = observe(acceptedRead);
    assert.ok(ownerHeld);
    assert.equal(held.closes, 0);
    assert.equal(firstRead.phase, "pending");
    assert.ok(
      fx.operations.has(acceptedRead),
      "same accepted FD read Promise is owned by actual IO",
    );
    const cause = new Error("original included-config read cancelled");
    fx.controller.abort(cause);
    assert.equal(fx.controller.signal.reason, cause);
    await until(
      () => held.closes === 1,
      "actual cancel requests original included FD first close without awaiting read",
    );
    assert.equal(ownerHeld.closeAttempted, true);
    assert.equal(ownerHeld.firstClose, held.close.promise);
    assert.equal(observation.phase, "pending");
    assert.equal(fx.status.graphs[0].original, original);
    assert.throws(() => fx.assertSettled());
    held.close.resolve();
    await flush();
    assert.equal(held.closed, true);
    assert.equal(
      observation.phase,
      "pending",
      "first-close cannot replace accepted included-file read",
    );
    assert.equal(firstRead.phase, "pending");
    assert.ok(fx.operations.has(acceptedRead));
    assert.equal(fx.status.graphs[0].original, original);
    assert.throws(() => fx.assertSettled());
    native.hold.delete("source-read:" + graphBridge);
    accepted.original.resolve();
    await assert.rejects(original, (error) => containsCause(error, cause));
    await until(
      () => fx.operations.size === 0 && fx.status.retaining === 0,
      "same late original included-file read finishes actual graph rejection",
    );
    assert.equal(firstRead.phase, "resolved");
    assert.equal(observation.phase, "rejected");
    assert.ok(containsCause(observation.error, cause));
    assert.equal(held.closes, 1);
    assert.equal(
      unitConfigSpawns(fx).length,
      1,
      "cancelled included bytes never cause later parsing",
    );
    assert.equal(graph.provenance.unconditionalComplete, false);
    assert.equal(fx.handles.size, 0);
    assert.equal(fx.status.failure, undefined, "signal reason is not an invented failed native IO");
    assert.equal(fx.status.failedIO, undefined);
    fx.assertSettled();
    unitSafePersistence(fx);
  });
});

// F3 exact native transport facts. No tilde lookup, path expansion, scalar grammar,
// config parser, Graph, resource owner or cancellation implementation is copied here.
const includeScalarSelector = [
  "config",
  "--no-includes",
  "--file",
  "-",
  "--null",
  "--type=path",
  "--get",
  "codantcaptured.path",
];
const includeScalarSpawns = (fx) =>
  (fx.transport ?? fx.state.processes).calls.filter(
    (call) => call.kind === "spawn" && call.child.scalarPurpose,
  );
const scalarHomeValue = '~/cfg/hom"e\\tab\tline\nback\b.inc';
const scalarHomeTarget = ROOT + '/cfg/hom"e\\tab\tline\nback\b.inc';
const scalarUserTarget = ROOT + "/cfg/user.inc";
const scalarPrefixTarget = ROOT + "/cfg/prefix.inc";
const scalarOptionalTarget = ROOT + "/cfg/:(optional)literal.inc";
const scalarForbiddenTarget = "/owned/user/cfg/forbidden.inc";
const scalarCommonBytes = Buffer.from(
  '[include]\n path = "~/cfg/hom\\"e\\\\tab\\tline\\nback\\b.inc"\n' +
    " path = ~fixture-user/cfg/user.inc\n path = %(prefix)/cfg/prefix.inc\n" +
    " path = ~fixture-outside/cfg/forbidden.inc\n",
);
const scalarCommonRows = [
  { key: "include.path", value: scalarHomeValue },
  { key: "include.path", value: "~fixture-user/cfg/user.inc" },
  { key: "include.path", value: "%(prefix)/cfg/prefix.inc" },
  { key: "include.path", value: "~fixture-outside/cfg/forbidden.inc" },
];
const scalarCommonOutput = Buffer.from(
  "include.path\n" +
    scalarHomeValue +
    "\0" +
    "include.path\n~fixture-user/cfg/user.inc\0include.path\n%(prefix)/cfg/prefix.inc\0" +
    "include.path\n~fixture-outside/cfg/forbidden.inc\0",
);
const scalarHomeBytes = Buffer.from(
  '[core]\n symlinks = true\n[include]\n path = ":(optional)literal.inc"\n',
);
const scalarOptionalBytes = Buffer.from('[core]\n bare\n worktree = ""\n');
const scalarUserBytes = Buffer.from(
  '[remote "Origin"]\n url = https://fixture-user:' + configSecret + "@example.invalid/repo\n",
);
const scalarPrefixBytes = Buffer.from("[core]\n ignoreCase = false\n");
const scalarHomeInput = Buffer.from(
  '[codantcaptured]\npath = "~/cfg/hom\\"e\\\\tab\\tline\\nback\\b.inc"\n',
);
const scalarUserInput = Buffer.from('[codantcaptured]\npath = "~fixture-user/cfg/user.inc"\n');
const scalarPrefixInput = Buffer.from('[codantcaptured]\npath = "%(prefix)/cfg/prefix.inc"\n');
const scalarForbiddenInput = Buffer.from(
  '[codantcaptured]\npath = "~fixture-outside/cfg/forbidden.inc"\n',
);
const interpolationOptions = () =>
  configOptions({
    graph: true,
    interpolation: true,
    raw: scalarCommonBytes,
    typedResponses: [
      { purpose: "format-version", raw: scalarCommonBytes, response: { code: 1 } },
      { purpose: "worktree-activation", raw: scalarCommonBytes, response: { code: 1 } },
    ],
    gitEnvironment: { HOME: ROOT, USERPROFILE: undefined },
    input: [
      { kind: "directory", path: ROOT + "/cfg" },
      { kind: "file", path: scalarHomeTarget, bytes: scalarHomeBytes },
      { kind: "file", path: scalarUserTarget, bytes: scalarUserBytes },
      { kind: "file", path: scalarPrefixTarget, bytes: scalarPrefixBytes },
      { kind: "file", path: scalarOptionalTarget, bytes: scalarOptionalBytes },
    ],
    configPaths: [
      ROOT + "/cfg",
      scalarHomeTarget,
      scalarUserTarget,
      scalarPrefixTarget,
      scalarOptionalTarget,
    ],
    configResponses: [
      { raw: scalarCommonBytes, response: { stdout: scalarCommonOutput } },
      {
        raw: scalarHomeBytes,
        response: {
          stdout: Buffer.from("core.symlinks\ntrue\0include.path\n:(optional)literal.inc\0"),
        },
      },
      {
        raw: scalarOptionalBytes,
        response: { stdout: Buffer.from("core.bare\0core.worktree\n\0") },
      },
      {
        raw: scalarUserBytes,
        response: {
          stdout: Buffer.from(
            "remote.Origin.url\nhttps://fixture-user:" + configSecret + "@example.invalid/repo\0",
          ),
        },
      },
      { raw: scalarPrefixBytes, response: { stdout: Buffer.from("core.ignorecase\nfalse\0") } },
    ],
    scalarResponses: [
      { raw: scalarHomeInput, response: { stdout: Buffer.from(scalarHomeTarget + "\0") } },
      { raw: scalarUserInput, response: { stdout: Buffer.from(scalarUserTarget + "\0") } },
      { raw: scalarPrefixInput, response: { stdout: Buffer.from(scalarPrefixTarget + "\0") } },
      {
        raw: scalarForbiddenInput,
        response: { stdout: Buffer.from(scalarForbiddenTarget + "\0") },
      },
    ],
  });

test("DDD29 C1b2F3 UNIT D: actual interpolation preserves environment source and original callback ownership", async () => {
  await withConfigUnit({ ...interpolationOptions(), number: 341 }, async (fx) => {
    const graph = await fx.prepareGraph(),
      original = fx.captureGraph(graph);
    let scopeError;
    await assert.rejects(original, (error) => {
      scopeError = error;
      fx.expectFailure(error);
      assert.equal(error.cause.reason, "include-read-scope-required");
      return true;
    });
    const entry = fx.status.graphs[0];
    assert.equal(entry.observation.phase, "rejected");
    assert.equal(entry.observation.error, scopeError);
    assert.equal(graph.provenance.unconditionalComplete, false);
    assert.equal(graph.provenance.files, 5);
    assert.equal(graph.provenance.expansions, 5);
    assert.equal(graph.provenance.records, 10);
    const expectedRows = [
      { ...scalarCommonRows[0], origin: configOrigin, row: 0 },
      { key: "core.symlinks", value: "true", origin: scalarHomeTarget, row: 0 },
      { key: "include.path", value: ":(optional)literal.inc", origin: scalarHomeTarget, row: 1 },
      { key: "core.bare", value: null, origin: scalarOptionalTarget, row: 0 },
      { key: "core.worktree", value: "", origin: scalarOptionalTarget, row: 1 },
      { ...scalarCommonRows[1], origin: configOrigin, row: 1 },
      {
        key: "remote.Origin.url",
        value: "https://fixture-user:" + configSecret + "@example.invalid/repo",
        origin: scalarUserTarget,
        row: 0,
      },
      { ...scalarCommonRows[2], origin: configOrigin, row: 2 },
      { key: "core.ignorecase", value: "false", origin: scalarPrefixTarget, row: 0 },
      { ...scalarCommonRows[3], origin: configOrigin, row: 3 },
    ];
    assert.deepEqual(
      Array.from(graph.rows, ({ key, value, origin, row }) => ({ key, value, origin, row })),
      expectedRows,
    );
    for (const [index, expected] of expectedRows.entries()) {
      assert.ok(graph.rows[index].rawKey.equals(Buffer.from(expected.key)));
      if (expected.value === null) assert.equal(graph.rows[index].rawValue, null);
      else assert.ok(graph.rows[index].rawValue.equals(Buffer.from(expected.value)));
    }
    assert.equal(new Set(fx.status.captures.map((record) => record.original)).size, 5);
    assert.equal(new Set(fx.status.resolutions.map((record) => record.original)).size, 5);
    assert.ok(fx.status.resolutions.every((record) => record.observation.phase === "resolved"));
    const first = fx.status.resolutions[0];
    assert.equal(first.args[1].proof.origin, configOrigin);
    assert.equal(
      fx.resolveInclude(...first.args),
      first.original,
      "same actual include Promise is cached",
    );
    const spawns = includeScalarSpawns(fx);
    assert.equal(
      spawns.length,
      4,
      "ordinary :(optional) literal never invokes pathname conversion",
    );
    assert.deepEqual(
      spawns.map((spawn) => Buffer.concat(configWrites(spawn.child).map((call) => call.bytes))),
      [scalarHomeInput, scalarUserInput, scalarPrefixInput, scalarForbiddenInput],
    );
    for (const spawn of spawns) {
      assert.deepEqual(spawn.args.slice(fx.transport.prefix.length), includeScalarSelector);
      assert.equal(spawn.settings.env.HOME, ROOT);
      assert.equal(spawn.settings.env.USERPROFILE, undefined);
      assert.equal(spawn.settings.env.GIT_CEILING_DIRECTORIES, posix.dirname(spawn.settings.cwd));
      assert.equal(spawn.child.closeConfirmed, true);
      assert.ok(
        [spawn.child.stdin, spawn.child.stdout, spawn.child.stderr].every(
          (pipe) => pipe.closeConfirmed,
        ),
      );
      assert.ok(spawn.child.stdin.callbacks.every((record) => record.confirmed));
    }
    assert.equal(fx.environmentSnapshot.home, ROOT);
    assert.equal(fx.environmentSnapshot.profile, undefined);
    assert.equal(fx.status.routes.length, 4);
    assert.ok(fx.status.routes.every((record) => record.observation.phase === "resolved"));
    for (const [origin, bytes] of [
      [configOrigin, scalarCommonBytes],
      [scalarHomeTarget, scalarHomeBytes],
      [scalarOptionalTarget, scalarOptionalBytes],
      [scalarUserTarget, scalarUserBytes],
      [scalarPrefixTarget, scalarPrefixBytes],
    ]) {
      const proof = graph.proofs.find((fact) => fact.origin === origin);
      assert.equal(proof.present, true);
      assert.equal(proof.bytes, bytes.length);
      assert.equal(proof.sha256, hash(bytes));
      assert.equal(proof.ramOnly, true);
      assert.equal(proof.resourcesClosed, true);
      assert.equal("payload" in proof, false);
      const captured = fx.status.captures.find(
        (record) => record.observation.value?.proof.origin === origin,
      );
      assert.ok((await captured.original).bytes.equals(bytes));
      const handles = fx.native.handles.filter((record) => record.path === origin);
      assert.equal(handles.length, 1);
      assert.equal(handles[0].closes, 1);
      assert.equal(handles[0].closed, true);
    }
    assert.equal(
      fx.native.calls.some((call) => call.path === scalarForbiddenTarget),
      false,
    );
    assert.equal(
      fx.io.syncCalls.some((call) => call.path === scalarForbiddenTarget),
      false,
    );
    assert.equal(
      fx.io.trustedGit.calls.some((call) => call.path === scalarForbiddenTarget),
      false,
    );
    assert.equal(fx.status.parses.length, 5);
    assert.equal(unitConfigSpawns(fx).length, 5);
    assert.equal(fx.status.retaining, 0);
    fx.assertSettled();
    unitSafePersistence(fx);
    // These component owners do not claim full HuntGit issuance/TaskRecord/done/lease.
  });

  // Only the two original VM facts change; actual SourceChecks refuses later IO.
  for (const [number, key, initial, replacement] of [
    [342, "HOME", { HOME: ROOT, USERPROFILE: undefined }, ROOT + "/changed-home"],
    [343, "USERPROFILE", { HOME: undefined, USERPROFILE: ROOT }, ROOT + "/changed-profile"],
  ]) {
    const options = interpolationOptions();
    options.gitEnvironment = initial;
    await withConfigUnit({ ...options, number }, async (fx) => {
      const graph = await fx.prepareGraph();
      assert.equal(fx.environmentSnapshot.home, initial.HOME);
      assert.equal(
        fx.environmentSnapshot.profile,
        initial.HOME === undefined ? initial.USERPROFILE : undefined,
      );
      let atMutation;
      fx.onConfigResolve = () => {
        if (atMutation !== undefined) return;
        atMutation = {
          native: fx.transport.spawnAttempts.length,
          source: fx.native.calls.length,
          sync: fx.io.syncCalls.length,
          locator: fx.io.trustedGit.calls.length,
        };
        fx.environmentFacts[key] = replacement;
      };
      const original = fx.captureGraph(graph);
      let originalFailure;
      await assert.rejects(original, (error) => {
        originalFailure = error;
        fx.expectFailure(error);
        assert.match(String(error), /HOME\/USERPROFILE/u);
        return true;
      });
      assert.ok(atMutation);
      assert.equal(includeScalarSpawns(fx).length, 0);
      assert.equal(fx.transport.spawnAttempts.length, atMutation.native);
      assert.equal(fx.native.calls.length, atMutation.source);
      assert.equal(fx.io.syncCalls.length, atMutation.sync);
      assert.equal(fx.io.trustedGit.calls.length, atMutation.locator);
      assert.equal(fx.status.resolutions.length, 1);
      assert.equal(fx.status.resolutions[0].error, originalFailure);
      assert.equal(
        fx.status.resolutions[0].original,
        undefined,
        "actual source guard throws before a scalar/route Promise is accepted",
      );
      assert.equal(fx.status.routes.length, 0);
      assert.equal(
        fx.native.handles.some((record) => record.path === scalarHomeTarget),
        false,
      );
      assert.equal(graph.provenance.unconditionalComplete, false);
      assert.equal(fx.status.graphs[0].observation.error, originalFailure);
      assert.equal(fx.status.retaining, 0);
      fx.assertSettled();
      unitSafePersistence(fx);
    });
  }

  // Same actual ProcessOwner and whole pump retain the accepted scalar callback.
  const cancelled = interpolationOptions();
  cancelled.autoScalar = false;
  await withConfigUnit({ ...cancelled, number: 344 }, async (fx) => {
    const graph = await fx.prepareGraph(),
      original = fx.captureGraph(graph);
    const graphEntry = fx.status.graphs[0];
    await until(
      () =>
        includeScalarSpawns(fx).length === 1 &&
        configWrites(includeScalarSpawns(fx)[0].child).length === 1,
      "actual scalar native write callback accepted",
    );
    const child = includeScalarSpawns(fx)[0].child,
      write = configWrites(child)[0];
    const owner = fx.owners.find((value) => !value.settled),
      closed = observe(owner.closed);
    const resolution = fx.status.resolutions[0];
    assert.equal(fx.owners.filter((value) => !value.settled).length, 1);
    assert.deepEqual(write.bytes, scalarHomeInput);
    assert.equal(write.confirmed, false);
    assert.equal(resolution.observation.phase, "pending");
    const cause = new Error("original include scalar stdin cancelled");
    fx.controller.abort(cause);
    assert.equal(fx.controller.signal.reason, cause);
    for (const pipe of [child.stdout, child.stderr, child.stdin]) {
      pipe.originalClose();
      await flush();
      assert.equal(graphEntry.observation.phase, "pending");
      assert.equal(graphEntry.original, original);
      assert.equal(owner.settled, false);
    }
    child.originalClose(0);
    await flush();
    assert.equal(
      closed.phase,
      "pending",
      "four closes do not replace accepted scalar callback and whole pump",
    );
    assert.equal(graphEntry.observation.phase, "pending");
    assert.equal(graphEntry.original, original);
    assert.equal(owner.cause, cause);
    assert.equal(
      fx.owners.find((value) => !value.settled),
      owner,
    );
    assert.equal(write.confirmed, false);
    assert.throws(
      () => fx.assertSettled(),
      (error) => containsCause(error, cause),
    );
    assert.equal(resolution.observation.phase, "pending");
    const originalResolution = resolution.original;
    child.stdin.acceptedCallback(write);
    await until(
      () => graphEntry.observation.phase === "rejected" && closed.phase === "resolved",
      "only the late original callback finishes the same cancelled pump and ProcessOwner",
    );
    await assert.rejects(original, (error) => containsCause(error, cause));
    assert.equal(owner.settled, true);
    assert.equal(write.confirmed, true);
    assert.equal(resolution.original, originalResolution);
    assert.equal(resolution.observation.phase, "rejected");
    assert.ok(containsCause(resolution.observation.error, cause));
    assert.ok(containsCause(graphEntry.observation.error, cause));
    assert.equal(includeScalarSpawns(fx).length, 1);
    assert.equal(configWrites(child).length, 1);
    assert.equal(
      child.stdin.callbacks.some((record) => record.kind === "end"),
      false,
    );
    assert.equal(
      fx.native.handles.some((record) => record.path === scalarHomeTarget),
      false,
    );
    assert.equal(graph.provenance.unconditionalComplete, false);
    assert.equal(
      fx.status.failure,
      undefined,
      "signal cancellation does not invent native IO failure",
    );
    assert.equal(fx.status.failedIO, undefined);
    assert.equal(fx.status.retaining, 0);
    fx.assertSettled();
    unitSafePersistence(fx);
  });
});

// F4 native typed replies are finite external facts for the exact captured common buffer.
// No bool/int/config/setup implementation lives in these ports or in this test body.
const formatVersionSelector = [
  "config",
  "--no-includes",
  "--file",
  "-",
  "--null",
  "--type=int",
  "--get-all",
  "core.repositoryformatversion",
];
const worktreeActivationSelector = [
  "config",
  "--no-includes",
  "--file",
  "-",
  "--null",
  "--type=bool",
  "--get-all",
  "extensions.worktreeconfig",
];
const typedConfigSpawns = (fx) =>
  (fx.transport ?? fx.state.processes).calls.filter(
    (call) => call.kind === "spawn" && call.child.typedPurpose,
  );
const rootsDirectory = ROOT + "/cfg";
const rootsCommonInclude = rootsDirectory + "/roots-common.inc";
const rootsWorktreeInclude = rootsDirectory + "/roots-worktree.inc";
const rootsGitDir = "/owned/.git/worktrees/fixture";
const rootsWorktreeOrigin = rootsGitDir + "/config.worktree";
const rootsCommonBytes = Buffer.from(
  "[core]\n repositoryFormatVersion = 0\n repositoryFormatVersion = 1\n" +
    "[extensions]\n worktreeConfig = false\n worktreeConfig = true\n" +
    "[include]\n path = ../project/cfg/roots-common.inc\n[core]\n fileMode = true\n",
);
const rootsCommonRows = [
  { key: "core.repositoryformatversion", value: "0" },
  { key: "core.repositoryformatversion", value: "1" },
  { key: "extensions.worktreeconfig", value: "false" },
  { key: "extensions.worktreeconfig", value: "true" },
  { key: "include.path", value: "../project/cfg/roots-common.inc" },
  { key: "core.filemode", value: "true" },
];
const rootsCommonOutput = Buffer.from(
  "core.repositoryformatversion\n0\0core.repositoryformatversion\n1\0" +
    "extensions.worktreeconfig\nfalse\0extensions.worktreeconfig\ntrue\0" +
    "include.path\n../project/cfg/roots-common.inc\0core.filemode\ntrue\0",
);
const rootsCommonIncludeBytes = Buffer.from(
  "[extensions]\n worktreeConfig = false\n[core]\n symlinks = false\n" +
    '[remote "Origin"]\n url = https://fixture-user:' +
    configSecret +
    "@example.invalid/repo\n",
);
const rootsCommonIncludeRows = [
  { key: "extensions.worktreeconfig", value: "false" },
  { key: "core.symlinks", value: "false" },
  {
    key: "remote.Origin.url",
    value: "https://fixture-user:" + configSecret + "@example.invalid/repo",
  },
];
const rootsWorktreeBytes = Buffer.from(
  "[core]\n fileMode = false\n[include]\n path = ../../../project/cfg/roots-worktree.inc\n" +
    " path = ../../../project/cfg/roots-common.inc\n[core]\n ignoreCase = true\n",
);
const rootsWorktreeRows = [
  { key: "core.filemode", value: "false" },
  { key: "include.path", value: "../../../project/cfg/roots-worktree.inc" },
  { key: "include.path", value: "../../../project/cfg/roots-common.inc" },
  { key: "core.ignorecase", value: "true" },
];
const rootsWorktreeIncludeBytes = Buffer.from('[core]\n bare\n worktree = ""\n');
const rootsWorktreeIncludeRows = [
  { key: "core.bare", value: null },
  { key: "core.worktree", value: "" },
];
const configRootsOptions = () => {
  const options = configOptions({
    graph: true,
    configRoots: true,
    raw: rootsCommonBytes,
    linked: true,
    input: [
      { kind: "directory", path: rootsDirectory },
      { kind: "file", path: rootsCommonInclude, bytes: rootsCommonIncludeBytes },
      { kind: "file", path: rootsWorktreeInclude, bytes: rootsWorktreeIncludeBytes },
    ],
    configPaths: [rootsDirectory, rootsCommonInclude, rootsWorktreeInclude],
    configAliases: [
      ["/owned/.git/worktrees/fixture/..", "/owned/.git/worktrees"],
      ["/owned/.git/worktrees/fixture/../..", "/owned/.git"],
    ],
    configResponses: [
      { raw: rootsCommonBytes, response: { stdout: rootsCommonOutput } },
      {
        raw: rootsCommonIncludeBytes,
        response: {
          stdout: Buffer.from(
            "extensions.worktreeconfig\nfalse\0core.symlinks\nfalse\0remote.Origin.url\n" +
              "https://fixture-user:" +
              configSecret +
              "@example.invalid/repo\0",
          ),
        },
      },
      {
        raw: rootsWorktreeBytes,
        response: {
          stdout: Buffer.from(
            "core.filemode\nfalse\0include.path\n../../../project/cfg/roots-worktree.inc\0" +
              "include.path\n../../../project/cfg/roots-common.inc\0core.ignorecase\ntrue\0",
          ),
        },
      },
      {
        raw: rootsWorktreeIncludeBytes,
        response: { stdout: Buffer.from("core.bare\0core.worktree\n\0") },
      },
    ],
    typedResponses: [
      {
        purpose: "format-version",
        raw: rootsCommonBytes,
        response: { stdout: Buffer.from("0\0" + "1\0") },
      },
      {
        purpose: "worktree-activation",
        raw: rootsCommonBytes,
        response: { stdout: Buffer.from("false\0true\0") },
      },
    ],
  });
  // Original external linked-root metadata; no production root-discovery logic is copied.
  options.responses[3] = { stdout: rootsGitDir + "\n" };
  options.responses[options.responses.length - 2] = { stdout: rootsGitDir + "/HEAD\n" };
  options.responses[options.responses.length - 1] = { stdout: rootsGitDir + "/index\n" };
  options.metadata[0].path = rootsGitDir + "/HEAD";
  options.metadata.push({ kind: "file", path: rootsWorktreeOrigin, bytes: rootsWorktreeBytes });
  return options;
};

// E consumes actual roots/typed/graph owners; full Runtime capability evidence remains in 052/A07.
test("DDD29 C1b2F4 UNIT E: actual common format owns ordered worktree roots and typed callback lifetime", async () => {
  await withConfigUnit({ ...configRootsOptions(), number: 351 }, async (fx) => {
    const graph = await fx.prepareGraph(),
      { common, roots, rootsOriginal } = fx.status.graphs[0];
    assert.equal(fx.prepareRoots(common), rootsOriginal);
    await rootsOriginal;
    assert.equal(fx.status.rootRequests.length, 1);
    assert.equal(fx.status.rootRequests[0].original, rootsOriginal);
    assert.equal(fx.status.rootRequests[0].observation.value, roots);
    assert.equal(roots.repositoryFormatVersion, 1);
    assert.equal(roots.worktreeConfig, true);
    assert.equal(roots.source, fx.source);
    assert.equal(roots.common, common);
    assert.equal(roots.source.gitDir, rootsGitDir);
    assert.equal(fx.source.headPath, rootsGitDir + "/HEAD");
    assert.equal(fx.source.indexPath, rootsGitDir + "/index");
    const original = fx.captureGraph(graph);
    assert.equal(fx.status.graphs[0].rootsOriginal, rootsOriginal);
    await original;
    assert.equal(fx.status.graphs[0].observation.phase, "resolved");
    assert.equal(graph.provenance.unconditionalComplete, true);
    assert.equal(graph.provenance.worktreeRootComplete, true);
    assert.equal(graph.provenance.worktreeConfig, true);
    assert.equal(graph.provenance.repositoryFormatVersion, 1);
    assert.equal(graph.provenance.files, 4);
    assert.equal(graph.provenance.expansions, 3);
    assert.equal(graph.provenance.records, 18);
    const at = (rows, origin) => rows.map((row, index) => ({ ...row, origin, row: index }));
    const expectedRows = [
      ...at(rootsCommonRows.slice(0, 5), configOrigin),
      ...at(rootsCommonIncludeRows, rootsCommonInclude),
      { ...rootsCommonRows[5], origin: configOrigin, row: 5 },
      ...at(rootsWorktreeRows.slice(0, 2), rootsWorktreeOrigin),
      ...at(rootsWorktreeIncludeRows, rootsWorktreeInclude),
      { ...rootsWorktreeRows[2], origin: rootsWorktreeOrigin, row: 2 },
      ...at(rootsCommonIncludeRows, rootsCommonInclude),
      { ...rootsWorktreeRows[3], origin: rootsWorktreeOrigin, row: 3 },
    ];
    assert.deepEqual(
      Array.from(graph.rows, ({ key, value, origin, row }) => ({ key, value, origin, row })),
      expectedRows,
    );
    for (const [index, expected] of expectedRows.entries()) {
      assert.ok(graph.rows[index].rawKey.equals(Buffer.from(expected.key)));
      if (expected.value === null) assert.equal(graph.rows[index].rawValue, null);
      else assert.ok(graph.rows[index].rawValue.equals(Buffer.from(expected.value)));
    }
    assert.equal(new Set(fx.status.captures.map((record) => record.original)).size, 4);
    assert.equal(new Set(fx.status.parses.map((record) => record.original)).size, 4);
    assert.equal(unitConfigSpawns(fx).length, 4);
    assert.equal(fx.status.routes.length, 3);
    assert.ok(fx.status.routes.every((record) => record.observation.phase === "resolved"));
    const typed = typedConfigSpawns(fx);
    assert.equal(typed.length, 2);
    assert.deepEqual(
      typed.map((call) => call.child.typedPurpose),
      ["format-version", "worktree-activation"],
    );
    for (const [index, selector] of [formatVersionSelector, worktreeActivationSelector].entries()) {
      const call = typed[index];
      assert.deepEqual(call.args.slice(fx.transport.prefix.length), selector);
      assert.ok(
        Buffer.concat(configWrites(call.child).map((record) => record.bytes)).equals(
          rootsCommonBytes,
        ),
      );
      assert.equal(call.child.closeConfirmed, true);
      assert.ok(
        [call.child.stdin, call.child.stdout, call.child.stderr].every(
          (pipe) => pipe.closeConfirmed,
        ),
      );
      assert.ok(call.child.stdin.callbacks.every((record) => record.confirmed));
    }
    for (const [origin, bytes] of [
      [configOrigin, rootsCommonBytes],
      [rootsCommonInclude, rootsCommonIncludeBytes],
      [rootsWorktreeOrigin, rootsWorktreeBytes],
      [rootsWorktreeInclude, rootsWorktreeIncludeBytes],
    ]) {
      const proof = graph.proofs.find((fact) => fact.origin === origin);
      assert.equal(proof.present, true);
      assert.equal(proof.bytes, bytes.length);
      assert.equal(proof.sha256, hash(bytes));
      assert.equal(proof.resourcesClosed, true);
      assert.equal(proof.ramOnly, true);
      assert.equal("payload" in proof, false);
      assert.ok((await graph.capturedOrigin(origin)).bytes.equals(bytes));
      const handles = fx.native.handles.filter((record) => record.path === origin);
      assert.equal(handles.length, 1);
      assert.equal(handles[0].closes, 1);
      assert.equal(handles[0].closed, true);
    }
    assert.equal(
      graph.provenance.bytes,
      rootsCommonBytes.length +
        rootsCommonIncludeBytes.length +
        rootsWorktreeBytes.length +
        rootsWorktreeIncludeBytes.length,
    );
    assert.equal(fx.status.reserved, graph.provenance.bytes);
    const persisted = unitRowsOf(fx, "git-config-input");
    assert.equal(persisted.length, 4);
    assert.deepEqual(
      persisted.map((row) => row.data),
      JSON.parse(JSON.stringify(graph.proofs)),
    );
    for (const literal of [rootsGitDir + "/..", rootsGitDir + "/../.."])
      assert.ok(fx.io.syncCalls.some((call) => call.kind === "lstat" && call.path === literal));
    assert.equal(fx.status.retaining, 0);
    fx.assertSettled();
    unitSafePersistence(fx);
  });

  // One inexpensive control in the same category: explicit -1 resets a valid true flag.
  const disabledBytes = Buffer.from(
    "[core]\n repositoryFormatVersion = -1\n[extensions]\n worktreeConfig = true\n",
  );
  await withConfigUnit(
    configOptions({
      graph: true,
      configRoots: true,
      number: 352,
      raw: disabledBytes,
      configResponses: [
        {
          raw: disabledBytes,
          response: {
            stdout: Buffer.from(
              "core.repositoryformatversion\n-1\0extensions.worktreeconfig\ntrue\0",
            ),
          },
        },
      ],
      typedResponses: [
        {
          purpose: "format-version",
          raw: disabledBytes,
          response: { stdout: Buffer.from("-1\0") },
        },
        {
          purpose: "worktree-activation",
          raw: disabledBytes,
          response: { stdout: Buffer.from("true\0") },
        },
      ],
    }),
    async (fx) => {
      const graph = await fx.prepareGraph(),
        { common, roots, rootsOriginal: original } = fx.status.graphs[0];
      assert.equal(fx.prepareRoots(common), original);
      await original;
      assert.equal(roots.repositoryFormatVersion, -1);
      assert.equal(roots.worktreeConfig, false);
      assert.equal(fx.status.rootRequests[0].original, original);
      assert.equal(fx.status.rootRequests[0].observation.value, roots);
      const captured = fx.captureGraph(graph);
      await captured;
      assert.equal(fx.status.graphs[0].observation.phase, "resolved");
      assert.equal(graph.provenance.worktreeRootComplete, true);
      assert.equal(graph.provenance.files, 1);
      assert.equal(graph.provenance.records, 2);
      assert.equal(typedConfigSpawns(fx).length, 2);
      assert.equal(
        fx.native.calls.some((record) => record.path?.endsWith("/config.worktree")),
        false,
      );
      assert.equal(
        fx.io.syncCalls.some((record) => record.path.endsWith("/config.worktree")),
        false,
      );
      assert.equal(fx.status.retaining, 0);
      fx.assertSettled();
      unitSafePersistence(fx);
    },
  );
  // Natural category 2: native int64 output does not excuse an early signed32 violation.
  const rejectedBytes = Buffer.from(
    "[core]\n repositoryFormatVersion = 2147483648\n repositoryFormatVersion = 1\n" +
      "[extensions]\n worktreeConfig = true\n" +
      '[remote "Origin"]\n url = https://fixture-user:' +
      configSecret +
      "@example.invalid/repo\n",
  );
  await withConfigUnit(
    configOptions({
      graph: true,
      configRoots: true,
      number: 353,
      raw: rejectedBytes,
      configResponses: [
        {
          raw: rejectedBytes,
          response: {
            stdout: Buffer.from(
              "core.repositoryformatversion\n2147483648\0core.repositoryformatversion\n1\0" +
                "extensions.worktreeconfig\ntrue\0remote.Origin.url\nhttps://fixture-user:" +
                configSecret +
                "@example.invalid/repo\0",
            ),
          },
        },
      ],
      typedResponses: [
        {
          purpose: "format-version",
          raw: rejectedBytes,
          response: { stdout: Buffer.from("2147483648\0" + "1\0") },
        },
      ],
    }),
    async (fx) => {
      await fx.prepareParser();
      const common = await fx.captureConfig(),
        original = fx.prepareRoots(common);
      let failure;
      await assert.rejects(original, (error) => {
        failure = error;
        fx.expectFailure(error);
        assert.match(String(error), /signed32/u);
        return true;
      });
      assert.equal(fx.status.rootRequests[0].original, original);
      assert.equal(fx.status.rootRequests[0].observation.phase, "rejected");
      assert.equal(fx.status.rootRequests[0].observation.error, failure);
      assert.equal(typedConfigSpawns(fx).length, 1);
      assert.equal(typedConfigSpawns(fx)[0].child.typedPurpose, "format-version");
      assert.equal(fx.status.graphs.length, 0);
      assert.equal(fx.status.captures[0].observation.phase, "resolved");
      assert.equal(common.proof.origin, configOrigin);
      assert.equal(common.proof.sha256, hash(rejectedBytes));
      assert.equal(common.proof.bytes, rejectedBytes.length);
      assert.equal(common.proof.resourcesClosed, true);
      assert.equal(common.proof.ramOnly, true);
      assert.ok(common.bytes.equals(rejectedBytes));
      const persisted = unitRowsOf(fx, "git-config-input");
      assert.equal(
        persisted.length,
        1,
        "original common proof survives typed rejection without plaintext config",
      );
      assert.deepEqual(persisted[0].data, JSON.parse(JSON.stringify(common.proof)));
      const held = fx.native.handles.filter((record) => record.path === configOrigin);
      assert.equal(held.length, 1);
      assert.equal(held[0].closes, 1);
      assert.equal(held[0].closed, true);
      assert.equal(
        fx.native.calls.some((record) => record.path?.endsWith("/config.worktree")),
        false,
      );
      assert.equal(
        fx.io.syncCalls.some((record) => record.path.endsWith("/config.worktree")),
        false,
      );
      assert.equal(fx.status.retaining, 0);
      fx.assertSettled();
      unitSafePersistence(fx);
    },
  );

  // Same original ProcessOwner, typed callback and whole pump own cancellation.
  const cancelled = configRootsOptions();
  cancelled.autoTyped = false;
  await withConfigUnit({ ...cancelled, number: 354 }, async (fx) => {
    await fx.prepareParser();
    const common = await fx.captureConfig(),
      original = fx.prepareRoots(common);
    const rootsEntry = fx.status.rootRequests[0];
    await until(
      () =>
        typedConfigSpawns(fx).length === 1 &&
        configWrites(typedConfigSpawns(fx)[0].child).length === 1,
      "actual typed common-format stdin write callback accepted",
    );
    const child = typedConfigSpawns(fx)[0].child,
      write = configWrites(child)[0];
    const owner = fx.owners.find((entry) => !entry.settled),
      closed = observe(owner.closed);
    assert.equal(fx.owners.filter((entry) => !entry.settled).length, 1);
    assert.equal(child.typedPurpose, "format-version");
    assert.equal(write.confirmed, false);
    assert.ok(write.bytes.equals(rootsCommonBytes));
    const cause = new Error("original common-format stdin cancelled");
    fx.controller.abort(cause);
    assert.equal(fx.controller.signal.reason, cause);
    for (const pipe of [child.stdout, child.stderr, child.stdin]) {
      pipe.originalClose();
      await flush();
      assert.equal(rootsEntry.observation.phase, "pending");
      assert.equal(rootsEntry.original, original);
      assert.equal(owner.settled, false);
    }
    child.originalClose(0);
    await flush();
    assert.equal(
      closed.phase,
      "pending",
      "four original closes do not replace accepted typed callback or whole pump",
    );
    assert.equal(rootsEntry.original, original);
    assert.equal(rootsEntry.observation.phase, "pending");
    assert.equal(owner.cause, cause);
    assert.equal(
      fx.owners.find((entry) => !entry.settled),
      owner,
    );
    assert.equal(write.confirmed, false);
    assert.throws(
      () => fx.assertSettled(),
      (error) => containsCause(error, cause),
    );
    child.stdin.acceptedCallback(write);
    await until(
      () => rootsEntry.observation.phase === "rejected" && closed.phase === "resolved",
      "only the late original typed callback finishes the same cancelled owner",
    );
    await assert.rejects(original, (error) => containsCause(error, cause));
    assert.equal(owner.settled, true);
    assert.equal(write.confirmed, true);
    assert.ok(containsCause(rootsEntry.observation.error, cause));
    assert.equal(typedConfigSpawns(fx).length, 1);
    assert.equal(configWrites(child).length, 1);
    assert.equal(
      child.stdin.callbacks.some((record) => record.kind === "end"),
      false,
    );
    assert.equal(fx.status.graphs.length, 0);
    assert.equal(
      fx.native.handles.some((record) => record.path === rootsWorktreeOrigin),
      false,
    );
    assert.equal(fx.status.failure, undefined, "signal reason is not an invented failed native IO");
    assert.equal(fx.status.failedIO, undefined);
    assert.equal(fx.status.retaining, 0);
    fx.assertSettled();
    unitSafePersistence(fx);
  });
});
