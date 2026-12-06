// DDD28 S1: two finite groups over frozen production source.
// Run only after ROOT reads this file, all imports/finally, and the same-SHA gate.
// Real compiler/source metadata reads only. Product FS/child/process/clock are owned memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const sourceRoot = new URL("../src/", import.meta.url);
const pins = {
  "ant/git-read-error.ts": "1358870cf268fb6155c0e9e8ba904ce20759ecb14d2473e763e1c224da52e91b",
  "sandbox/windows-native-failure.ts":
    "ac4e6da6a8315eb6c63af5f53102c0338962e0ea92758f9f20adb2e127ef2822",
  "ant/git-read.ts": "5b333b61d4a9398e738517b645bce808483c67ce9016a1f1b8f8eef853525483",
  "ant/read-boundary.ts": "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "platform.ts": "56eb37eba908b376a3d27e83f90a26d22d211485e791c49f3d40c8f6728103b3",
  "ant/tool-read.ts": "ee6dc541588de2dde809fd63d860b01346238b62dfd253079072eb73d37a5423",
  "ant/workspace-diff-git-budget.ts":
    "838329c301e214bd72301c1ad328949354b509d4d5a514be88bdd2900e31ce90",
  "ant/git-sandbox-read.ts": "a41899f710c652b91ca4199e5a5e76699cd4cbb4c7a33b381cfc75bafbd0054f",
  "sandbox/sandbox-process-owner.ts":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
};
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const projectRequire = createRequire(import.meta.url);
const compilerPath = projectRequire.resolve("typescript");
const compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length <= 10 * 1024 * 1024);
assert.equal(createHash("sha256").update(compilerBytes).digest("hex"), compilerPin);
const zodPath = projectRequire.resolve("zod");
const zodMetadataPath = projectRequire.resolve("zod/package.json");
assert.equal(projectRequire(zodMetadataPath).version, "4.6.5");
assert.equal(
  createHash("sha256").update(readFileSync(zodMetadataPath)).digest("hex"),
  "a046ed85fa09571dba539fee9ef236152d12dabd1f229b014ec3bd2ebaad9000",
);
assert.equal(
  createHash("sha256").update(readFileSync(zodPath)).digest("hex"),
  "d93a8730d52c0fedab13619c8bc971cc99934c13d8dce7c97ee4d03a98d4096e",
);
const { z } = projectRequire(zodPath);
const ts = projectRequire(compilerPath);
assert.equal(ts.version, "5.9.3");
const originalCompiler = new Map();
const code = new Map();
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
    if (!descriptor) continue;
    originalCompiler.set(name, descriptor);
    Object.defineProperty(ts.sys, name, {
      configurable: true,
      writable: true,
      value: () => deny("compiler sys." + name),
    });
  }
  for (const [name, pin] of Object.entries(pins)) {
    const url = new URL(name, sourceRoot);
    const bytes = readFileSync(url);
    assert.ok(bytes.length > 0 && bytes.length <= 64 * 1024);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), pin, name + " changed");
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const result = ts.transpileModule(raw, {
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
  for (const [name, descriptor] of originalCompiler) {
    Object.defineProperty(ts.sys, name, descriptor);
  }
}

const flush = async () => {
  for (let i = 0; i < 256; i++) await Promise.resolve();
};
let active;
const retained = new Set();
function observe(promise) {
  const state = { promise, phase: "pending", value: undefined, error: undefined };
  active?.records.push(state);
  state.observer = promise.then(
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
async function settled(state, expected) {
  await flush();
  assert.equal(state.phase, expected, "finite microtask observation did not settle as expected");
  return expected === "resolved" ? state.value : state.error;
}
const missing = () => Object.assign(new Error("owned missing candidate"), { code: "ENOENT" });
function hasCause(error, original) {
  if (error === original) return true;
  return (
    (error?.cause !== undefined && hasCause(error.cause, original)) ||
    (Array.isArray(error?.errors) && error.errors.some((cause) => hasCause(cause, original)))
  );
}

async function fixture(options = {}) {
  assert.equal(retained.size, 0, "previous original resource graph is retained");
  const isWindows = options.platform === "win32",
    path = isWindows ? win32 : posix;
  const root = isWindows ? "C:\\fixture\\workspace" : "/fixture/workspace";
  const realRoot = isWindows ? "C:\\fixture\\workspace-real" : "/fixture/workspace-real";
  const cwd = isWindows ? "C:\\fixture\\cwd" : "/fixture/cwd";
  const host = isWindows ? "C:\\host\\bin" : "/host/bin";
  const alias = isWindows ? "C:\\host\\alias" : "/host/alias";
  const name = isWindows ? "git.exe" : "git",
    executable = path.join(host, name);
  const paths = new Map([
    [root, realRoot],
    [cwd, cwd],
    [path.join(root, "bin", name), path.join(realRoot, "bin", name)],
    [path.join(alias, name), path.join(cwd, name)],
    [executable, executable],
    [path.join(realRoot, "allowed 雪"), path.join(realRoot, "allowed 雪")],
  ]);
  const env = {
    PATH: ["", "relative", path.join(root, "bin"), alias, host].join(path.delimiter),
    HOME: "/owned/home",
    LANG: "source-lang",
    OPENAI_API_KEY: "fixture-key",
    GIT_CONFIG_COUNT: "1",
    GIT_SSH_COMMAND: "fixture-only-ssh",
    SSH_AUTH_SOCK: "fixture-only-socket",
    ...options.env,
  };
  const state = {
    now: 0,
    checks: 0,
    trace: [],
    children: [],
    timers: new Map(),
    nextTimer: 0,
    records: [],
    operations: [],
    ports: [],
  };
  active = state;
  const own = (promise) => {
    observe(promise);
    return promise;
  };
  const bounded = (label) => {
    assert.ok(state.trace.length < 256);
    state.trace.push(label);
  };
  const realpath = (file) => {
    bounded("realpath:" + file);
    options.onRealpath?.(file);
    if (!paths.has(file)) throw missing();
    return paths.get(file);
  };
  const timer = (callback, delay) => {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(delay) && delay >= 0);
    assert.ok(state.timers.size < 32);
    const id = ++state.nextTimer;
    state.timers.set(id, { at: state.now + delay, callback });
    return id;
  };
  class OwnedDate extends Date {
    static now() {
      return state.now;
    }
  }
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      StringDecoder,
      AbortController,
      AbortSignal,
      AggregateError,
      Date: OwnedDate,
      setTimeout: timer,
      clearTimeout: (id) => state.timers.delete(id),
      setInterval: () => deny("product interval"),
      fetch: () => deny("product network"),
      console: { log: () => deny("product console"), error: () => deny("product console") },
      process: Object.freeze({
        env: Object.freeze(env),
        platform: isWindows ? "win32" : "linux",
        cwd: () => cwd,
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  const synthetic = (id, exports) => {
    const unit = new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context, identifier: id },
    );
    modules.set(id, unit);
    return unit;
  };
  const denyImport = (specifier) => deny("product import " + specifier);
  synthetic("zod", { z });
  synthetic("node:path", {
    delimiter: path.delimiter,
    sep: path.sep,
    isAbsolute: path.isAbsolute,
    join: path.join,
    resolve: path.resolve,
    relative: path.relative,
    win32,
  });
  const canonical = Object.assign((file) => realpath(file), { native: realpath });
  synthetic("node:fs", {
    constants: Object.freeze({ X_OK: 1 }),
    realpathSync: canonical,
    lstatSync: (file) => {
      bounded("lstat:" + file);
      assert.equal(file, executable);
      return { isFile: () => options.regular !== false };
    },
    accessSync: (file, mode) => {
      bounded("access:" + file);
      assert.equal(file, executable);
      assert.equal(mode, 1);
      if (options.executable === false)
        throw Object.assign(new Error("owned permission"), { code: "EACCES" });
    },
  });
  synthetic("node:fs/promises", {
    realpath: async (file) => realpath(file),
    open: () => deny("product file open"),
    mkdir: () => deny("product mkdir"),
  });
  synthetic("node:crypto", { createHash });
  synthetic("node:os", { homedir: () => "/owned/home" });
  synthetic("node:string_decoder", { StringDecoder });
  synthetic(new URL("ant/file-version.ts", sourceRoot).href, {
    fileVersion: () => deny("product file version"),
    sameFileMetadata: () => deny("product file metadata"),
    FileVersionConflict: class extends Error {
      constructor() {
        super();
        deny("product file conflict");
      }
    },
  });
  const spawn = (file, args, spawnOptions) => {
    bounded("spawn");
    assert.ok(state.children.length < 8);
    assert.equal(file, executable);
    assert.equal(spawnOptions.shell, false);
    assert.equal(spawnOptions.windowsHide, true);
    assert.deepEqual(Array.from(spawnOptions.stdio), ["ignore", "pipe", "pipe"]);
    assert.equal(spawnOptions.cwd, root);
    const child = new EventEmitter();
    child.stdin = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    for (const stream of [child.stdout, child.stderr]) {
      stream.pause = () => stream;
      stream.resume = () => stream;
    }
    child.args = Array.from(args);
    child.options = spawnOptions;
    child.stops = 0;
    child.kill = () => {
      bounded("owned-stop");
      child.stops++;
      return true;
    }; // Memory only.
    child.closed = new Set();
    child.physicalClose = (which, exitCode = 0) => {
      if (child.closed.has(which)) return;
      child.closed.add(which);
      if (which === "child") child.emit("close", exitCode);
      else child[which].emit("close");
    };
    state.children.push(child);
    return child;
  };
  synthetic("node:child_process", { spawn: () => deny("bare product spawn") });
  const port = (name, exports) => synthetic(new URL(name, sourceRoot).href, exports);
  class Scope {
    constructor(deps) {
      this.deps = deps;
      this.held = false;
      state.ports.push(this);
    }
    get hasActiveWork() {
      return this.held;
    }
    prepare() {
      this.deps.guard();
      this.held = true;
    }
    assertCurrent() {
      this.deps.guard();
      assert.equal(this.held, true);
    }
    bwrapArgs(argv, at) {
      this.assertCurrent();
      assert.equal(at, root);
      assert.equal(argv[0], executable);
      return [...argv]; // RAM scope protocol only, no native mount claim.
    }
    accountOutput(bytes) {
      assert.ok(Number.isSafeInteger(bytes) && bytes >= 0);
    }
    close() {
      this.held = false;
    }
  }
  port("sandbox/linux-read-scope.ts", {
    LinuxReadScope: Scope,
    isLinuxReadScopePlatform: () => !isWindows,
  });
  port("sandbox/macos-read-scope.ts", {
    MacosReadScope: function () {
      deny("macOS scope");
    },
    isMacosReadScopePlatform: () => false,
  });
  port("sandbox/windows-git-read-scope.ts", {
    WindowsGitReadScope: class extends Scope {},
    isWindowsGitReadPlatform: () => isWindows,
  });
  for (const [name, exported] of [
    ["sandbox/windows-private-directory.ts", "WindowsPrivateDirectory"],
    ["sandbox/windows-checker-input.ts", "WindowsCheckerInputLease"],
  ])
    port(name, {
      [exported]: function () {
        deny(exported);
      },
    });
  port("ant/git-read-frozen.ts", {
    GitReadFrozen: class {
      hasActiveWork = false;
      arguments() {
        deny("frozen arguments");
      }
      run() {
        deny("frozen dispatch");
      }
      finish() {
        return own(Promise.resolve());
      }
    },
  });
  port("ant/git-read-repository.ts", {
    GitReadRepository: class {
      constructor(deps) {
        this.deps = deps;
        this.hasActiveWork = false;
        this.environment = Object.freeze({ GIT_DIR: path.join(realRoot, ".git") });
        this.readRoots = [realRoot];
        this.windowsManifest = Object.freeze({
          version: 1,
          repositories: [],
          readRoots: [realRoot],
          aliases: [],
        });
        state.ports.push(this);
      }
      prepare() {
        return own(
          Promise.resolve().then(() => {
            this.deps.guard();
            this.hasActiveWork = true;
          }),
        );
      }
      check() {
        return own(Promise.resolve().then(() => this.deps.guard()));
      }
      prepareSubmodules() {
        return own(Promise.resolve().then(() => this.deps.guard()));
      }
      close() {
        return own(
          Promise.resolve().then(() => {
            this.hasActiveWork = false;
          }),
        );
      }
    },
  });
  port("ant/windows-git-read-execution.ts", {
    WindowsGitReadExecution: class {
      constructor(deps) {
        this.deps = deps;
        this.executable = unit.namespace.resolveHostGit(
          { logicalRoot: root, realRoot },
          deps.guard,
        );
        this.hasActiveWork = false;
        state.ports.push(this);
      }
      assertExecutable() {
        this.deps.guard();
      }
      settlePreparation() {
        return own(Promise.resolve().then(() => this.deps.guard()));
      }
      finish() {
        return own(Promise.resolve());
      }
    },
  });
  const jobs = [];
  const manager = {
    assertSettled() {
      for (const job of jobs) job.owner.assertSettled();
    },
    drain() {
      const originals = own(Promise.all(jobs.map((job) => job.physical)));
      return own(
        new Promise((resolve, reject) => {
          const id = timer(() => reject(jobs.find((job) => !job.closed)?.closeCause), 2000);
          own(
            originals.then(
              () => {
                state.timers.delete(id);
                resolve();
              },
              (cause) => {
                state.timers.delete(id);
                reject(cause);
              },
            ),
          );
        }),
      );
    },
    execute(argv, input) {
      assert.equal(input.mode, "read-only");
      assert.equal(input.cwd, root);
      input.readScope.bwrapArgs(argv, input.cwd);
      input.beforeSpawn();
      const child = spawn(argv[0], argv.slice(1), {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        cwd: input.cwd,
        env: input.readScope.deps.environment,
      });
      const owner = input.ownedProcess;
      child.owner = owner;
      const job = { owner, child, closed: false, closeCause: undefined };
      jobs.push(job);
      let deliver;
      const result = new Promise((resolve) => {
        deliver = resolve;
      });
      const outcome = (unknown) => ({
        output: "RAM presentation is not raw output",
        stdout: "",
        stderr: "",
        isError: owner.hasFailure,
        timedOut: state.now >= deadline,
        denied: false,
        assemblyFailure: false,
        exitCode: owner.snapshot.exitCode,
        outcome: unknown ? "unknown" : owner.hasFailure ? "failed" : "succeeded",
      });
      const deadline = state.now + input.timeoutMs;
      const stop = () => {
        if (child.stops === 0) child.kill();
        job.closeCause ??= new Error("RAM original tree close unconfirmed", {
          cause: owner.failure,
        });
        deliver(outcome(true));
      };
      owner.bind(child, { stdin: "ignore", stop });
      child.rawListeners = ["stdout", "stderr"].map((channel) => {
        const listener = (raw) => owner.capture(channel, child[channel], raw);
        child[channel].on("data", listener);
        return [channel, listener];
      });
      const abort = () => owner.revoke(input.signal.reason);
      input.signal?.addEventListener("abort", abort, { once: true });
      const timeout = timer(
        () => owner.revoke(new Error("RAM original read deadline")),
        input.timeoutMs,
      );
      job.physical = own(owner.drain());
      own(
        job.physical.then(() => {
          job.closed = true;
          state.timers.delete(timeout);
          input.signal?.removeEventListener("abort", abort);
          for (const [channel, listener] of child.rawListeners)
            child[channel].off("data", listener);
          deliver(outcome(false));
        }),
      );
      return own(result);
    },
  };
  for (const [identifier, source] of code) {
    modules.set(
      identifier,
      new SourceTextModule(source, { context, identifier, importModuleDynamically: denyImport }),
    );
  }
  const linker = (specifier, parent) => {
    const id = specifier.startsWith(".")
      ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
      : specifier;
    if (!modules.has(id)) return denyImport(specifier);
    return modules.get(id);
  };
  const unit = modules.get(new URL("ant/git-read.ts", sourceRoot).href);
  const owner = modules.get(new URL("ant/tool-read.ts", sourceRoot).href);
  await unit.link(linker);
  await owner.link(linker);
  await unit.evaluate();
  await owner.evaluate();
  return {
    ...state,
    state,
    root,
    realRoot,
    executable,
    path,
    paths,
    env,
    owner: owner.namespace,
    open: (signal, guard) => {
      const operation = unit.namespace.openGitRead({
        workspaceRoot: root,
        sandbox: () => manager,
        signal,
        assertCurrent: () => {
          state.checks++;
          bounded("guard");
          guard?.();
        },
      });
      state.operations.push({ operation, finished: false });
      return operation;
    },
    async spawned(read, index = 0) {
      for (let turn = 0; turn < 256; turn++) {
        if (state.children[index]) return state.children[index];
        if (read.phase === "rejected") throw read.error;
        await Promise.resolve();
      }
      assert.fail("this original read did not reach its RAM spawn checkpoint");
    },
    async finish(operation) {
      await own(operation.finish());
      state.operations.find((entry) => entry.operation === operation).finished = true;
    },
    failed(cause) {
      state.failed = true;
      retained.add({ state, jobs, cause });
    },
    tick: (milliseconds) => {
      const target = state.now + milliseconds;
      let callbacks = 0;
      while (true) {
        const next = [...state.timers]
          .filter(([, item]) => item.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        assert.ok(++callbacks <= 32);
        state.now = next[1].at;
        state.timers.delete(next[0]);
        next[1].callback();
      }
      state.now = target;
    },
    close: (child) => {
      for (const which of ["child", "stdout", "stderr"]) child.physicalClose(which);
    },
    dispose: async () => {
      if (state.failed) return; // Retain the original body cause and graph, never rescue it.
      try {
        await flush();
        assert.ok(state.records.every((entry) => entry.phase !== "pending"));
        await Promise.all(state.records.map((entry) => entry.observer));
        assert.ok(state.operations.every((entry) => entry.finished));
        manager.assertSettled();
        assert.ok(state.ports.every((entry) => !(entry.hasActiveWork || entry.held)));
        assert.equal(state.timers.size, 0);
      } catch (cause) {
        retained.add({ state, jobs, cause });
        throw cause;
      }
    },
  };
}

test("DDD28 S1 A: trusted source, fixed actions, no-key env and shared byte/time budget", async () => {
  for (const platform of ["linux", "win32"]) {
    const h = await fixture({ platform });
    try {
      const op = h.open(),
        read = observe(op.read({ kind: "remote", args: ["set-url", "origin", "fixture-only"] }));
      const child = await h.spawned(read);
      assert.equal(op.boundary.logicalRoot, h.root);
      assert.equal(op.boundary.realRoot, h.realRoot);
      assert.deepEqual(child.args.slice(child.args.indexOf("remote")), [
        "remote",
        "get-url",
        "origin",
      ]);
      assert.equal(h.state.trace[h.state.trace.indexOf("spawn") - 1], "guard");
      assert.equal(
        h.state.trace.some((v) => v.startsWith("realpath:relative")),
        false,
      );
      const actualEnv = child.options.env;
      for (const key of ["OPENAI_API_KEY", "GIT_CONFIG_COUNT", "GIT_SSH_COMMAND", "SSH_AUTH_SOCK"])
        assert.equal(actualEnv[key], undefined, "secret or injected Git setting inherited");
      for (const [key, value] of Object.entries({
        LANG: "C",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_CONFIG_GLOBAL: platform === "linux" ? "/dev/null" : "NUL",
      }))
        assert.equal(actualEnv[key], value);
      for (const fixed of [
        "--no-pager",
        "--no-optional-locks",
        "--no-lazy-fetch",
        "--literal-pathspecs",
        "core.fsmonitor=false",
        "protocol.allow=never",
        "core.untrackedCache=false",
        "log.showSignature=false",
        "submodule.recurse=false",
      ])
        assert.ok(child.args.includes(fixed), fixed);
      const bytes = Buffer.from("雪🙂\n");
      child.stdout.emit("data", bytes.subarray(0, 4));
      child.stdout.emit("data", bytes.subarray(4));
      child.stderr.emit("data", Buffer.from("诊断"));
      h.close(child);
      const result = await settled(read, "resolved");
      assert.equal(result.stdout, "雪🙂\n");
      assert.equal(result.stderr, "诊断");
      assert.equal(result.exitCode, 0);
      const files = ["--output=fixture-only", " file\n雪 ", "-c"];
      const diff = observe(op.read({ kind: "diff", part: "staged", view: "patch", files }));
      const diffChild = await h.spawned(diff, 1),
        args = diffChild.args.slice(diffChild.args.indexOf("diff"));
      for (const fixed of [
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--relative",
        "--submodule=short",
        "--cached",
      ])
        assert.ok(args.includes(fixed), fixed);
      assert.deepEqual(args.slice(args.indexOf("--") + 1), files);
      h.close(diffChild);
      await settled(diff, "resolved");
      await h.finish(op);
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
  for (const options of [
    { env: { PATH: "relative" } },
    { regular: false },
    { executable: false },
    { env: { PATH: "x".repeat(65537) } },
  ]) {
    const h = await fixture(options);
    try {
      assert.throws(
        () => h.open(),
        (error) => error.code === "missing",
      );
      assert.equal(h.state.children.length, 0);
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
  const h = await fixture();
  try {
    const op = h.open();
    for (const request of [
      { kind: "remote set-url" },
      { kind: "reset" },
      { kind: "diff", part: "worktree", view: "patch", files: [] },
      { kind: "diff", part: "invalid", view: "names", files: [] },
      { kind: "diff", part: "staged", view: "invalid", files: [] },
      { kind: "blame", file: "../escape" },
      { kind: "blame", file: "/outside" },
      { kind: "blame", file: "a\0b" },
      { kind: "blame", file: "雪".repeat(1366) },
      {
        kind: "diff",
        part: "worktree",
        view: "patch",
        files: ["a".repeat(4096), "b".repeat(4096)],
      },
      { kind: "log", count: 0 },
      { kind: "log", count: 101 },
    ]) {
      const rejected = await settled(observe(op.read(request)), "rejected");
      assert.equal(rejected.code, "arguments");
      assert.equal(h.state.children.length, 0);
    }
    const names = observe(op.read({ kind: "diff", part: "worktree", view: "names", files: [] }));
    const child = await h.spawned(names);
    assert.deepEqual(child.args.slice(-4), ["--name-only", "-z", "--", "."]);
    h.close(child);
    await settled(names, "resolved");
    await h.finish(op);
  } catch (cause) {
    h.failed(cause);
    throw cause;
  } finally {
    await h.dispose();
  }
  // Non-Buffer input was a retired direct-runner guard, outside this typed Manager seam.
  for (const mode of ["bytes", "utf8", "overflow"]) {
    const f = await fixture();
    try {
      const op = f.open();
      if (mode === "bytes") {
        for (const stream of ["stdout", "stderr"]) {
          const read = observe(op.read({ kind: "status" })),
            child = await f.spawned(read, stream === "stdout" ? 0 : 1);
          child[stream].emit("data", Buffer.alloc(2 * 1024 * 1024, 97));
          f.close(child);
          const result = await settled(read, "resolved");
          assert.equal(Buffer.byteLength(result[stream]), 2 * 1024 * 1024);
        }
        const failure = await settled(observe(op.read({ kind: "status" })), "rejected");
        assert.equal(failure.code, "overflow");
        assert.equal(f.state.children.length, 2);
      } else {
        const read = observe(op.read({ kind: "status" })),
          child = await f.spawned(read);
        const chunk =
          mode === "utf8" ? Buffer.from([0xc3, 0x28]) : Buffer.alloc(4 * 1024 * 1024 + 1);
        child.stdout.emit("data", chunk);
        f.close(child);
        const failure = await settled(read, "rejected");
        assert.equal(failure.code, mode === "overflow" ? "sandbox" : "encoding");
        assert.equal(failure.readFailure.kind, "unavailable");
        if (mode === "overflow") {
          assert.equal(child.owner.failure.name, "RangeError");
          assert.ok(hasCause(failure, child.owner.failure));
          assert.equal(child.owner.snapshot.rawBytes.stdout, 4 * 1024 * 1024 + 1);
        }
      }
      await f.finish(op);
    } catch (cause) {
      f.failed(cause);
      throw cause;
    } finally {
      await f.dispose();
    }
  }
  for (const moment of ["before-open", "candidate", "before-read", "after-close"]) {
    let allowed = moment !== "before-open";
    const expired = new Error("original execution identity expired");
    const f = await fixture({
      onRealpath: (file) => {
        if (moment === "candidate" && file === "/host/bin/git") allowed = false;
      },
    });
    const guard = () => {
      if (!allowed) throw expired;
    };
    try {
      if (moment === "before-open" || moment === "candidate") {
        assert.throws(
          () => f.open(undefined, guard),
          (error) => error === expired,
        );
      } else {
        const op = f.open(undefined, guard);
        if (moment === "before-read") allowed = false;
        const read = observe(op.read({ kind: "status" }));
        if (moment === "after-close") {
          const child = await f.spawned(read);
          allowed = false;
          f.close(child);
        }
        assert.ok(hasCause(await settled(read, "rejected"), expired));
        await f.finish(op);
      }
      assert.equal(f.state.children.length, moment === "after-close" ? 1 : 0);
    } catch (cause) {
      f.failed(cause);
      throw cause;
    } finally {
      await f.dispose();
    }
  }
});

test("DDD28 S1 B: cancel and three original close facts; unknown owner retains same capability", async () => {
  const h = await fixture(),
    controller = new AbortController(),
    reason = new Error("original cancellation");
  try {
    const op = h.open(controller.signal),
      read = observe(op.read({ kind: "status" })),
      child = await h.spawned(read);
    const concurrent = await settled(observe(op.read({ kind: "status" })), "rejected");
    assert.match(concurrent.message, /不能并发/);
    assert.equal(h.state.children.length, 1);
    controller.abort(reason);
    await flush();
    assert.equal(child.stops, 1);
    child.emit("exit", 0);
    await flush();
    assert.equal(read.phase, "pending");
    child.physicalClose("child");
    child.physicalClose("stdout");
    await flush();
    assert.equal(read.phase, "pending", "two original close facts do not close all three");
    child.physicalClose("stderr");
    const failure = await settled(read, "rejected");
    assert.equal(failure.code, "cancelled");
    assert.ok(hasCause(failure.readFailure.cause, reason));
    assert.equal(failure.readFailure.kind, "unavailable");
    assert.equal(failure.readFailure.confirmClose, undefined);
    assert.equal(h.state.timers.size, 0);
    await h.finish(op);
  } catch (cause) {
    h.failed(cause);
    throw cause;
  } finally {
    await h.dispose();
  }
  for (const event of ["process-error", "stream-error"]) {
    const f = await fixture();
    try {
      const op = f.open(),
        read = observe(op.read({ kind: "status" })),
        child = await f.spawned(read);
      const cause = new Error("original " + event);
      if (event === "process-error") child.emit("error", cause);
      else child.stdout.emit("error", cause);
      await flush();
      assert.equal(child.stops, 1);
      assert.equal(read.phase, "pending");
      f.tick(2000);
      const original = await settled(read, "rejected");
      assert.equal(original.code, "sandbox");
      assert.equal(original.readFailure.kind, "unconfirmed");
      assert.ok(hasCause(original.readFailure.cause, cause));
      const capability = original.readFailure.confirmClose;
      assert.equal(typeof capability, "function");
      assert.equal(await settled(observe(op.read({ kind: "status" })), "rejected"), original);
      assert.equal(f.state.children.length, 1);
      const owner = new f.owner.ToolReadOwner(),
        scope = { task: "fixture-task", agent: "fixture-agent", generation: 1 };
      for (let i = 0; i < 2; i++)
        assert.throws(
          () => owner.capture(scope, original.readFailure),
          (error) =>
            error instanceof f.owner.ToolReadFailure &&
            error.cause === original.readFailure.cause &&
            error.confirmClose === capability,
        );
      assert.throws(
        () => owner.assertSettled(scope),
        (error) => error.confirmClose === capability,
      );
      owner.assertSettled({ task: "another original scope" });
      const drain = owner.drain();
      assert.equal(owner.drain(), drain);
      const unknown = observe(drain);
      await flush();
      f.tick(2000);
      const errors = await settled(unknown, "resolved");
      assert.equal(errors.length, 1);
      assert.equal(errors[0].cause, original.readFailure.cause);
      assert.ok(hasCause(errors[0], cause));
      assert.equal(owner.hasActiveWork, true);
      assert.throws(
        () => owner.assertSettled(scope),
        (error) => error.confirmClose === capability,
      );
      assert.equal(await settled(observe(op.read({ kind: "status" })), "rejected"), original);
      const late = observe(capability());
      child.physicalClose("child");
      child.physicalClose("stdout");
      await flush();
      assert.equal(late.phase, "pending");
      assert.equal(f.state.children.length, 1);
      child.physicalClose("stderr");
      await settled(late, "resolved");
      assert.equal((await settled(observe(owner.drain()), "resolved")).length, 0);
      assert.equal(owner.hasActiveWork, false);
      owner.assertSettled(scope);
      assert.equal(child.stops, 1);
      for (const [channel, listener] of child.rawListeners)
        assert.equal(child[channel].listeners("data").includes(listener), false);
      await f.finish(op);
      const fresh = f.open(),
        next = observe(fresh.read({ kind: "status" }));
      await f.spawned(next, 1);
      assert.equal(f.state.children.length, 2);
      f.close(f.state.children[1]);
      await settled(next, "resolved");
      await f.finish(fresh);
    } catch (cause) {
      f.failed(cause);
      throw cause;
    } finally {
      await f.dispose();
    }
  }
  const f = await fixture();
  try {
    const op = f.open(),
      read = observe(op.read({ kind: "status" })),
      child = await f.spawned(read);
    child.emit("exit", 0);
    f.tick(10000);
    await flush();
    assert.equal(child.stops, 1);
    assert.equal(read.phase, "pending");
    f.tick(2000);
    const failure = await settled(read, "rejected");
    assert.equal(failure.code, "sandbox");
    assert.equal(failure.readFailure.kind, "unconfirmed");
    assert.ok(hasCause(failure, child.owner.failure));
    const capability = failure.readFailure.confirmClose,
      confirmation = observe(capability());
    assert.equal(await settled(observe(op.read({ kind: "status" })), "rejected"), failure);
    assert.equal(f.state.children.length, 1);
    f.close(child);
    await settled(confirmation, "resolved");
    await f.finish(op);
    const exhausted = await settled(observe(op.read({ kind: "status" })), "rejected");
    assert.equal(exhausted.code, "timeout");
    assert.equal(f.state.children.length, 1);
  } catch (cause) {
    f.failed(cause);
    throw cause;
  } finally {
    await f.dispose();
  }
});
