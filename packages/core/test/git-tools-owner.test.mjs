// DDD28 S2: three finite groups using pinned production consumers.
// ROOT must independently read this closure before its single FIRST execution.
// Actual-source/TypeScript reads only; product IO and audit persistence are owned memory.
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
  "platform.ts": "56eb37eba908b376a3d27e83f90a26d22d211485e791c49f3d40c8f6728103b3",
  "ant/git-parsers.ts": "92c8d0ee07f194a1b9d71183ca42338ad289270111b1043c6bd130e4b5dd45a3",
  "ant/git-scope.ts": "ce3c811dcfabb102067917af4d4f9e9843e8e936e3deb457bb22ab73b3f9bc4d",
  "ant/git-tools.ts": "93cd2e20c38350f1c011f984213a31f9df258e6a11276062c58c076c9ce9cd91",
  "ant/git-read.ts": "5b333b61d4a9398e738517b645bce808483c67ce9016a1f1b8f8eef853525483",
  "ant/worker-read-only.ts": "82dfd3d53291d9928205de57d7855889a41f1ce6ca40968fb4912b126eb7ef00",
  "ant/worker-tool-execution.ts":
    "4ba352707c5d67389794912e186f4fd6916b6fabbd1fcdb7bbdd649ecfff8397",
  "ant/tool-read.ts": "ee6dc541588de2dde809fd63d860b01346238b62dfd253079072eb73d37a5423",
  "ant/tool-step.ts": "fa362f0a9939638a6e685ff084b9e81341a7be450dabe191c2dc7f16f9515f13",
  "ant/read-boundary.ts": "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "ant/worker-role.ts": "ba871bc8d43935abb5ae14e86750e2554214a293644c6db5d7d41715d17dd4c0",
  "ant/permission.ts": "a90eff0dc6571fdcb3f334e5e56a998178af59928d61f6bb21a907ced2e22e6d",
  "ant/workspace-diff-git-budget.ts":
    "838329c301e214bd72301c1ad328949354b509d4d5a514be88bdd2900e31ce90",
  "ant/git-sandbox-read.ts": "a41899f710c652b91ca4199e5a5e76699cd4cbb4c7a33b381cfc75bafbd0054f",
  "ant/git-read-operation.ts": "2095bc2a8d64747e80a0492568db5c26095f831747e7b1be46f24c761c702d40",
  "ant/worker-tool-observations.ts":
    "f1e46d697645fc860e9842c8d9e36e5b6fb1722d34f12c50d65c34b316684bdb",
  "ant/worker-hook-payload.ts": "150649165907d5c867fca921db2860f39b51f0f528dd257715d1e59334182ebe",
  "ant/worker-hook-execution.ts":
    "4bf02666d50962c31d8ebcf97151e46a3aa71a37070851fe065f9556a2138c45",
  "sandbox/sandbox-process-owner.ts":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
  "sandbox/windows-native-failure.ts":
    "ac4e6da6a8315eb6c63af5f53102c0338962e0ea92758f9f20adb2e127ef2822",
};
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const forbiddenClass = (label) =>
  function () {
    deny(label);
  };
const projectRequire = createRequire(import.meta.url);
const compilerPath = projectRequire.resolve("typescript");
const compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length <= 10 * 1024 * 1024);
assert.equal(
  createHash("sha256").update(compilerBytes).digest("hex"),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const zodPath = projectRequire.resolve("zod");
assert.equal(projectRequire("zod/package.json").version, "4.6.5");
assert.equal(
  createHash("sha256").update(readFileSync(zodPath)).digest("hex"),
  "d93a8730d52c0fedab13619c8bc971cc99934c13d8dce7c97ee4d03a98d4096e",
);
const { z } = projectRequire(zodPath);
const ts = projectRequire(compilerPath);
assert.equal(ts.version, "5.9.3");
const originalCompiler = new Map(),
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
    if (!descriptor) continue;
    originalCompiler.set(name, descriptor);
    Object.defineProperty(ts.sys, name, {
      configurable: true,
      writable: true,
      value: () => deny("compiler sys." + name),
    });
  }
  for (const [name, pin] of Object.entries(pins)) {
    const url = new URL(name, sourceRoot),
      bytes = readFileSync(url);
    assert.ok(bytes.length > 0 && bytes.length <= 64 * 1024);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), pin, name + " changed");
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
  for (const [name, descriptor] of originalCompiler)
    Object.defineProperty(ts.sys, name, descriptor);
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
async function settled(state, phase) {
  for (let turn = 0; turn < 8 && state.phase === "pending"; turn++) await flush();
  assert.equal(state.phase, phase, "bounded microtasks did not reach expected phase");
  return phase === "resolved" ? state.value : state.error;
}
const missing = () => Object.assign(new Error("owned missing object"), { code: "ENOENT" });
function causes(error) {
  const seen = new Set(),
    pending = [error];
  for (let at = 0; at < pending.length && seen.size < 64; at++) {
    const value = pending[at];
    if (seen.has(value) || value === null || value === undefined) continue;
    seen.add(value);
    if (value.cause !== undefined) pending.push(value.cause);
    if (Array.isArray(value.errors)) pending.push(...value.errors);
  }
  return [...seen];
}
const sha40 = "a".repeat(40),
  sha64 = "b".repeat(64);
const root = "/fixture/workspace",
  realRoot = "/fixture/repository/pkg",
  repository = "/fixture/repository";
const statusScripts = (out, hold = false) => [
  { kind: "root", out: repository + "\n" },
  { kind: "prefix", out: "pkg/\n" },
  { kind: "status", out, hold },
];
const blameRecord = (sha, sourceLine, finalLine, author = "作者 雪") =>
  sha +
  " " +
  sourceLine +
  " " +
  finalLine +
  "\nauthor " +
  author +
  "\nsummary original commit\nfilename file\n\towned content\n";

async function fixture(scripts = [], options = {}) {
  assert.equal(retained.size, 0, "previous original graph is retained");
  assert.ok(scripts.length <= 32);
  const nodes = new Map([
    [root, { target: realRoot, directory: true }],
    [realRoot, { target: realRoot, directory: true }],
    [repository, { target: repository, directory: true }],
    ["/fixture/cwd", { target: "/fixture/cwd", directory: true }],
    ["/host/bin/git", { target: "/host/bin/git", directory: false }],
  ]);
  const state = {
    now: 0,
    nextTimer: 0,
    nextScript: 0,
    finalizing: false,
    trace: [],
    children: [],
    timers: new Map(),
    records: [],
    ports: [],
    closeWaits: [],
  };
  active = state;
  const own = (promise) => {
    observe(promise);
    return promise;
  };
  const trace = (value) => {
    assert.ok(state.trace.length < 2048);
    state.trace.push(value);
  };
  const canonical = (file) => {
    trace("realpath:" + file);
    const node = nodes.get(file);
    if (!node || node.broken) throw missing();
    options.onRealpath?.(file, nodes);
    return node.target;
  };
  const lstat = (file) => {
    trace("lstat:" + file);
    const node = nodes.get(file);
    if (!node) throw missing();
    return { isDirectory: () => node.directory, isFile: () => !node.directory };
  };
  const timer = (callback, delay) => {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(delay) && delay >= 0 && state.timers.size < 32);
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
        platform: "linux",
        env: Object.freeze({ PATH: "/host/bin" }),
        cwd: () => "/fixture/cwd",
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  const id = (name) => new URL(name, sourceRoot).href;
  const synthetic = (name, exports) => {
    const identifier = name.startsWith("node:") || name === "zod" ? name : id(name);
    const unit = new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context, identifier },
    );
    modules.set(identifier, unit);
  };
  const denied = (label) => () => deny(label);
  synthetic("node:path", {
    delimiter: posix.delimiter,
    sep: posix.sep,
    dirname: posix.dirname,
    isAbsolute: posix.isAbsolute,
    join: posix.join,
    resolve: posix.resolve,
    relative: posix.relative,
    win32,
  });
  synthetic("node:fs", {
    constants: Object.freeze({ X_OK: 1 }),
    realpathSync: Object.assign(canonical, { native: canonical }),
    lstatSync: (file) => {
      assert.equal(file, "/host/bin/git");
      return lstat(file);
    },
    accessSync: (file, mode) => {
      assert.equal(file, "/host/bin/git");
      assert.equal(mode, 1);
    },
  });
  synthetic("node:fs/promises", {
    realpath: async (file) => canonical(file),
    lstat: async (file) => lstat(file),
    open: denied("product ordinary file open"),
    mkdir: denied("product mkdir"),
  });
  synthetic("zod", { z });
  synthetic("node:crypto", { createHash });
  synthetic("node:os", { homedir: () => "/owned/home" });
  synthetic("node:string_decoder", { StringDecoder });
  synthetic("ant/file-version.ts", {
    fileVersion: denied("product file version"),
    sameFileMetadata: denied("product file metadata"),
    FileVersionConflict: forbiddenClass("product file conflict"),
  });
  const legacyExec = denied("legacy workspaceDiff execFile");
  synthetic("node:util", {
    promisify: (fn) => {
      assert.equal(fn, legacyExec);
      return denied("legacy promisified execFile");
    },
  });
  const spawn = (file, argv, spawnOptions) => {
    assert.equal(state.finalizing, false, "owned fixture admission is closed");
    assert.equal(file, "/host/bin/git");
    assert.equal(spawnOptions.cwd, root);
    assert.equal(spawnOptions.shell, false);
    assert.equal(spawnOptions.windowsHide, true);
    assert.deepEqual(Array.from(spawnOptions.stdio), ["ignore", "pipe", "pipe"]);
    assert.ok(state.children.length < 32);
    const args = Array.from(argv),
      index = args.findIndex((v) => ["rev-parse", "status", "diff", "log", "blame"].includes(v));
    assert.ok(index > 0);
    for (const flag of ["--literal-pathspecs", "--no-lazy-fetch", "--no-optional-locks"])
      assert.ok(args.includes(flag));
    const tail = args.slice(index),
      command = tail[0];
    const kind =
      command === "rev-parse"
        ? tail.includes("--show-toplevel")
          ? "root"
          : tail.includes("--show-prefix")
            ? "prefix"
            : tail.includes("--verify")
              ? "head"
              : "repo"
        : command;
    const spec = scripts[state.nextScript++];
    assert.ok(spec, "unexpected production spawn");
    assert.equal(kind, spec.kind);
    if (kind === "diff") {
      assert.ok(tail.includes("--no-renames") && tail.includes("--relative"));
      const part = tail.includes("--cached") ? "staged" : "worktree";
      const view = tail.includes("--name-only")
        ? "names"
        : tail.includes("--stat")
          ? "stat"
          : "patch";
      assert.equal(part, spec.part);
      assert.equal(view, spec.view);
      assert.deepEqual(tail.slice(tail.indexOf("--") + 1), spec.files ?? ["."]);
      if (view !== "names") {
        const names = state.children.filter((child) => child.view === "names");
        assert.equal(names.length, 2, "both complete path lists precede all body reads");
        assert.ok(names.every((child) => child.closed.size === 3));
      }
    }
    if (kind === "status") assert.ok(tail.includes("-z") && tail.includes("-b"));
    if (kind === "log") {
      assert.ok(tail.includes("-z") && tail.includes("--format=%H%x00%an%x00%aI%x00%s"));
      assert.equal(tail[tail.indexOf("-n") + 1], String(spec.count ?? 10));
    }
    if (kind === "blame") assert.deepEqual(tail.slice(-3), ["--line-porcelain", "--", spec.file]);
    trace("spawn:" + kind + (spec.view ? ":" + spec.part + ":" + spec.view : ""));
    const child = new EventEmitter();
    child.stdin = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    for (const stream of [child.stdout, child.stderr]) {
      stream.pause = () => stream;
      stream.resume = () => stream;
    }
    child.args = args;
    child.spec = spec;
    child.view = spec.view;
    child.closed = new Set();
    child.stops = 0;
    child.kill = () => {
      child.stops++;
      trace("owned-stop");
      return true;
    };
    child.physicalClose = (which) => {
      if (child.closed.has(which)) return;
      child.closed.add(which);
      trace("close:" + kind + ":" + which);
      if (which === "child") child.emit("close", spec.code ?? 0);
      else child[which].emit("close");
    };
    state.children.push(child);
    own(
      Promise.resolve().then(() => {
        for (const [stream, payload] of [
          ["stdout", spec.out],
          ["stderr", spec.err],
        ]) {
          if (payload === undefined) continue;
          const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
          assert.ok(bytes.length <= 4 * 1024 * 1024 + 1);
          child[stream].emit("data", bytes);
        }
        if (Object.hasOwn(spec, "error")) child.emit("error", spec.error);
        if (!spec.hold)
          for (const which of ["child", "stdout", "stderr"]) child.physicalClose(which);
      }),
    );
    return child;
  };
  synthetic("node:child_process", { execFile: legacyExec, spawn: denied("bare product spawn") });
  // S1 runner IO contracts; Repository/OS internals are not evaluated.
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
      assert.equal(argv[0], "/host/bin/git");
      return [...argv];
    }
    close() {
      this.held = false;
    }
  }
  synthetic("sandbox/linux-read-scope.ts", {
    LinuxReadScope: Scope,
    isLinuxReadScopePlatform: () => true,
  });
  synthetic("sandbox/macos-read-scope.ts", {
    MacosReadScope: forbiddenClass("macOS scope"),
    isMacosReadScopePlatform: () => false,
  });
  synthetic("sandbox/windows-git-read-scope.ts", {
    WindowsGitReadScope: forbiddenClass("Windows scope"),
    isWindowsGitReadPlatform: () => false,
  });
  synthetic("ant/windows-git-read-execution.ts", {
    WindowsGitReadExecution: forbiddenClass("Windows preparation"),
  });
  for (const [name, exported] of [
    ["sandbox/windows-private-directory.ts", "WindowsPrivateDirectory"],
    ["sandbox/windows-checker-input.ts", "WindowsCheckerInputLease"],
  ])
    synthetic(name, { [exported]: forbiddenClass(exported) });
  synthetic("ant/git-read-frozen.ts", {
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
  synthetic("ant/git-read-repository.ts", {
    GitReadRepository: class {
      constructor(deps) {
        this.deps = deps;
        this.hasActiveWork = false;
        this.environment = { GIT_DIR: repository + "/.git" };
        this.readRoots = [realRoot];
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
      close() {
        return own(
          Promise.resolve().then(() => {
            this.hasActiveWork = false;
          }),
        );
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
      const pending = jobs.find((job) => !job.closed);
      if (pending)
        state.closeWaits.push({ child: pending.child, at: state.now, deadline: state.now + 2000 });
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
      const scripted = scripts[state.nextScript];
      if (scripted?.unavailableReason || scripted?.assemblyFailure) {
        assert.equal(scripted.kind, "blame");
        state.nextScript++;
        const owner = input.ownedProcess;
        owner.notStarted(scripted.error ?? new Error("RAM sandbox unavailable before start"));
        jobs.push({ owner, closed: true, physical: own(owner.drain()) });
        return own(
          Promise.resolve({
            output: "RAM pre-start failure",
            stdout: "",
            stderr: "",
            isError: true,
            timedOut: false,
            denied: false,
            assemblyFailure: scripted.assemblyFailure === true,
            exitCode: null,
            outcome: "failed",
            ...(scripted.unavailableReason
              ? { unavailableReason: scripted.unavailableReason }
              : {}),
          }),
        );
      }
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
        isError: owner.hasFailure || child.spec.timedOut === true,
        timedOut: state.now >= deadline || child.spec.timedOut === true,
        denied: false,
        assemblyFailure: false,
        exitCode: owner.snapshot.exitCode,
        outcome: unknown
          ? "unknown"
          : owner.hasFailure || child.spec.timedOut === true
            ? "failed"
            : "succeeded",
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
  // Exact, unused non-Git dependencies. No fallback loader and no real action/approval dispatch.
  for (const [name, exports] of [
    ["bus/signals.ts", { BusError: forbiddenClass("product bus signal construction") }],
    ["search/kimi.ts", { executeKimiWebSearch: denied("product model/network") }],
    [
      "search/kimi-input.ts",
      {
        parseKimiSearchArgs: denied("other search"),
        validateKimiSearchSettings: denied("other search"),
      },
    ],
    [
      "ant/delegate.ts",
      {
        DelegateCancellationReceipt: forbiddenClass("delegate cancellation"),
        delegateToolSpecs: denied("delegate specs"),
        executeDelegateTool: denied("delegate"),
      },
    ],
    ["ant/file-action.ts", { executeFileActionResult: denied("product file mutation") }],
    ["ant/command-action.ts", { executeCommandActionResult: denied("product command") }],
    [
      "ant/mcp-action.ts",
      { executeMcpActionResult: denied("product MCP"), preflightMcpAction: denied("product MCP") },
    ],
    ["ant/hook-action.ts", { executeHookAction: denied("product hook command") }],
    ["ant/tools.ts", { executeScoutTool: denied("ordinary scout IO") }],
    ["ant/web-fetch.ts", { webFetchTarget: denied("web target") }],
    ["ant/web-fetch-action.ts", { executeWebFetchAction: denied("product web IO") }],
    [
      "ant/memory-tools.ts",
      { executeMemoryToolV2: denied("memory IO"), memoryToolSpecsV2: denied("memory specs") },
    ],
    ["ant/worker-tool-specs.ts", { workerToolSpecs: () => [] }],
    ["ant/patch-format.ts", { parsePatch: denied("patch parsing") }],
    ["ant/plan.ts", { parsePlanArgs: denied("DDD30 plan"), renderPlan: denied("DDD30 plan") }],
    ["ant/safe-command.ts", { isSafeCommand: denied("non-Git command classification") }],
    ["model/types.ts", { ModelFailure: forbiddenClass("product model failure") }],
    ["ant/caste.ts", { canUseTool: denied("non-worker role") }],
    ["model/config.ts", { loadProjectConfig: denied("project config") }],
    [
      "ant/plan-updates.ts",
      {
        PlanUpdates: function () {
          return { update: denied("plan update") };
        },
      },
    ],
    [
      "ant/session-init-owner.ts",
      {
        sessionInitialization: (execution) => {
          assert.equal(execution, undefined);
          return undefined;
        },
      },
    ],
    ["ant/model-step.ts", { appendModelStep: denied("model loop") }],
    [
      "ant/context-budget.ts",
      {
        pruneToolResult: (output) => {
          assert.ok(Buffer.byteLength(output) <= 66 * 1024);
          return output;
        },
      },
    ],
    [
      "ant/skill-package-action.ts",
      {
        executeSkillPackageAction: denied("skill package mutation"),
        preflightSkillPackageAction: denied("skill package preflight"),
      },
    ],
  ])
    synthetic(name, exports);
  const isGit = (name) => ["git_status", "git_diff", "git_log", "git_blame"].includes(name);
  const notSkill = (name) => {
    assert.ok(isGit(name));
    return false;
  };
  synthetic("ant/desktop-tools.ts", {
    isDesktopTool: notSkill,
    executeDesktopTool: denied("desktop action"),
    preflightDesktopTool: denied("desktop preflight"),
    desktopDiagnosticInput: denied("desktop input"),
    desktopDiagnosticResult: denied("desktop result"),
  });
  synthetic("ant/collaboration.ts", {
    isCollaborationTool: notSkill,
    collaborationToolSpecs: denied("collaboration specs"),
    executeCollaborationTool: denied("collaboration action"),
  });
  synthetic("skills/skill-tools.ts", { isSkillTool: notSkill });
  synthetic("skills/package-tools.ts", { isSkillPackageTool: notSkill });
  class StorageError extends Error {
    constructor(cause) {
      super("owned audit failure", { cause });
    }
  }
  synthetic("bus/command-draft.ts", { BusStorageError: StorageError });
  for (const [identifier, source] of code)
    modules.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: denied("dynamic product import"),
      }),
    );
  const unit = modules.get(id("ant/worker-tool-execution.ts"));
  await unit.link((specifier, parent) => {
    const identifier = specifier.startsWith(".")
      ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
      : specifier;
    return modules.get(identifier) ?? deny("unknown product module " + specifier);
  });
  await unit.evaluate();
  const namespace = (name) => modules.get(id(name)).namespace;
  const git = namespace("ant/git-tools.ts"),
    read = namespace("ant/tool-read.ts");
  const ctx = {
    workspaceRoot: root,
    sandbox: () => manager,
    signal: options.signal,
    assertCurrent: () => trace("original-guard"),
  };
  return {
    state,
    nodes,
    git,
    read,
    runner: namespace("ant/git-read.ts"),
    diagnostic: namespace("ant/git-read-error.ts"),
    budget: namespace("ant/workspace-diff-git-budget.ts"),
    nativeFailure: namespace("sandbox/windows-native-failure.ts"),
    ctx,
    parsers: namespace("ant/git-parsers.ts"),
    worker: unit.namespace,
    readonly: namespace("ant/worker-read-only.ts"),
    StorageError,
    step: namespace("ant/tool-step.ts"),
    trace,
    allow: (path, target = posix.join(realRoot, path), directory = false, broken = false) =>
      nodes.set(posix.resolve(root, path), { target, directory, broken }),
    tick: (milliseconds) => {
      const target = state.now + milliseconds;
      let callbacks = 0;
      while (true) {
        const next = [...state.timers]
          .filter(([, item]) => item.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        assert.ok(++callbacks <= 64);
        state.now = next[1].at;
        state.timers.delete(next[0]);
        next[1].callback();
      }
      state.now = target;
    },
    close: (child) => {
      for (const which of ["child", "stdout", "stderr"]) child.physicalClose(which);
    },
    complete: () => assert.equal(state.nextScript, scripts.length, "unused fixture response"),
    async closeCheckpoint(read, index, child) {
      for (let turn = 0; turn < 256; turn++) {
        if (state.closeWaits[index]) {
          const wait = state.closeWaits[index];
          assert.equal(state.closeWaits.length, index + 1);
          assert.equal(wait.child, child);
          assert.equal(wait.deadline - wait.at, 2000);
          assert.equal(read.phase, "pending");
          return;
        }
        if (read.phase === "rejected") throw read.error;
        await Promise.resolve();
      }
      assert.fail("original close observation did not start");
    },
    failed(cause) {
      state.failed = true;
      retained.add({ state, jobs, cause });
    },
    dispose: async () => {
      state.finalizing = true;
      if (state.failed) return; // Keep the first body cause and its exact graph.
      try {
        await flush();
        assert.ok(state.records.every((entry) => entry.phase !== "pending"));
        await Promise.all(state.records.map((entry) => entry.observer));
        manager.assertSettled();
        assert.ok(state.ports.every((port) => !(port.hasActiveWork || port.held)));
        assert.equal(state.readOwner?.hasActiveWork ?? false, false);
        for (const child of state.children)
          for (const [channel, listener] of child.rawListeners)
            assert.equal(child[channel].listeners("data").includes(listener), false);
        assert.equal(state.timers.size, 0);
      } catch (cause) {
        retained.add({ state, jobs, cause });
        throw cause;
      }
    },
  };
}

test("DDD28 S2 A: strict four-tool results, complete machine records and bounded blame", async () => {
  const xy = ["DD", "AU", "UD", "UA", "DU", "AA", "UU", "MM", "AM", "AD"];
  const special = " name\n雪 ",
    original = "old\tname",
    renamed = "new\nname";
  const status =
    "## main...origin/main [ahead 2, behind 3]\0" +
    xy.map((value) => value + " pkg/" + value + "\0").join("") +
    "?? pkg/" +
    special +
    "\0R  pkg/" +
    renamed +
    "\0pkg/" +
    original +
    "\0";
  const h = await fixture(statusScripts(status));
  try {
    for (const file of [...xy, special, original, renamed]) h.allow(file);
    const parsed = h.parsers.parseGitStatus(status);
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.ahead, 2);
    assert.equal(parsed.behind, 3);
    assert.deepEqual(
      Array.from(parsed.files.slice(0, 7), (file) => file.state),
      Array(7).fill("conflict"),
    );
    for (const value of ["MM", "AM", "AD"])
      assert.equal(parsed.files.find((file) => file.path === "pkg/" + value).state, "staged");
    assert.equal(parsed.files[7].index, "M");
    assert.equal(parsed.files[7].worktree, "M");
    assert.equal(parsed.files.at(-1).originalPath, "pkg/" + original);
    const result = await settled(
      observe(h.git.executeGitTool("git_status", "{}", h.ctx)),
      "resolved",
    );
    assert.equal(result.isError, undefined);
    assert.ok(
      result.output.includes(JSON.stringify(special)) &&
        result.output.includes(JSON.stringify(original)),
    );
    assert.ok(result.output.includes('staged index="M" worktree="M" "MM"'));
    assert.throws(() => h.parsers.parseGitStatus("## main\0R  new\0"), /重命名/);
    assert.throws(() => h.parsers.parseGitLog(sha40 + "\0author\0date\0message", 1), /结束标记/);
    assert.throws(() => h.parsers.renderGitBlame(blameRecord(sha64, 49, 1).slice(0, -1)), /不完整/);
    h.complete();
  } catch (cause) {
    h.failed(cause);
    throw cause;
  } finally {
    await h.dispose();
  }
  const scenarios = [
    {
      tool: "git_log",
      args: "{}",
      scripts: [
        { kind: "head", out: sha64 + "\n" },
        {
          kind: "log",
          out:
            [
              sha64,
              "作者\n雪",
              "2026-10-08T00:00:00+00:00",
              "subject\t雪",
              sha40,
              "B",
              "2026-10-07T00:00:00+00:00",
              "second",
            ].join("\0") + "\0",
        },
      ],
      check: (result) =>
        assert.ok(result.output.includes('"作者\\n雪"') && result.output.includes("aaaaaaaa")),
    },
    {
      tool: "git_log",
      args: '{"count":1}',
      scripts: [
        { kind: "head", out: "", code: 1 },
        { kind: "status", out: "## No commits yet on main\0" },
      ],
      check: (result) => assert.match(result.output, /尚无提交/),
    },
    {
      tool: "git_log",
      args: '{"count":1}',
      scripts: [{ kind: "head", code: 1, err: "permission denied" }],
      check: (result) => {
        assert.equal(result.isError, true);
        assert.doesNotMatch(result.output, /无提交历史/);
      },
    },
    {
      tool: "git_blame",
      args: '{"file":"file"}',
      scripts: [
        { kind: "blame", file: "file", out: blameRecord(sha64, 49, 1) + blameRecord(sha40, 98, 2) },
      ],
      check: (result) => {
        assert.ok(result.output.startsWith("1 bbbbbbbb"));
        assert.match(result.output, /\n2 aaaaaaaa/);
      },
    },
    {
      tool: "git_blame",
      args: '{"file":"file"}',
      scripts: [
        {
          kind: "blame",
          file: "file",
          out: Array.from({ length: 1000 }, (_, i) =>
            blameRecord(sha64, i + 10, i + 1, "雪".repeat(30)),
          ).join(""),
        },
      ],
      check: (result) => {
        assert.match(result.output, /完整已捕获记录.*正文已省略.*1000/);
        assert.match(result.output, /1000 行/);
      },
    },
    {
      tool: "git_blame",
      args: '{"file":"file"}',
      scripts: [{ kind: "blame", file: "file", out: Buffer.from([0xc3, 0x28]) }],
      check: (result) => {
        assert.equal(result.isError, true);
        assert.equal(result.readFailure.kind, "unavailable");
      },
    },
  ];
  for (const scenario of scenarios) {
    const f = await fixture(scenario.scripts);
    try {
      f.allow("file");
      const result = await settled(
        observe(f.git.executeGitTool(scenario.tool, scenario.args, f.ctx)),
        "resolved",
      );
      assert.ok(Buffer.byteLength(result.output) <= 65536);
      scenario.check(result);
      f.complete();
    } catch (cause) {
      f.failed(cause);
      throw cause;
    } finally {
      await f.dispose();
    }
  }
  const f = await fixture();
  try {
    for (const [name, args] of [
      ["git_status", "null"],
      ["git_status", "[]"],
      ["git_status", "{"],
      ["git_status", '{"extra":1}'],
      ["git_log", '{"count":null}'],
      ["git_log", '{"count":1.5}'],
      ["git_log", '{"count":101}'],
      ["git_blame", "{}"],
      ["git_blame", '{"file":""}'],
      ["git_diff", '{"file":"/outside"}'],
      ["git_diff", '{"file":"a\\u0000b"}'],
    ]) {
      const result = await f.git.executeGitTool(name, args, f.ctx);
      assert.equal(result.isError, true);
      assert.equal(f.state.children.length, 0);
    }
    assert.ok(f.git.gitToolSpecs().every((spec) => spec.parameters.additionalProperties === false));
  } catch (cause) {
    f.failed(cause);
    throw cause;
  } finally {
    await f.dispose();
  }
});

test("DDD28 S2 B: both complete name lists, literal paths, real ancestors and shared limits", async (t) => {
  const staged = ["old\nname", "new name"],
    worktree = ["--output=owned", "gone/file"];
  const scripts = [
    { kind: "diff", part: "staged", view: "names", out: staged.join("\0") + "\0", hold: true },
    { kind: "diff", part: "worktree", view: "names", out: worktree.join("\0") + "\0" },
    { kind: "diff", part: "staged", view: "stat", files: staged, out: "staged-stat" },
    { kind: "diff", part: "staged", view: "patch", files: staged, out: "雪".repeat(23000) },
    { kind: "diff", part: "worktree", view: "stat", files: worktree, out: "worktree-stat" },
    { kind: "diff", part: "worktree", view: "patch", files: worktree, out: "worktree-patch" },
  ];
  const h = await fixture(scripts);
  try {
    for (const file of [...staged, worktree[0]]) h.allow(file);
    h.allow("gone", posix.join(realRoot, "gone"), true);
    const pending = observe(h.git.executeGitTool("git_diff", "{}", h.ctx));
    await flush();
    assert.equal(h.state.children.length, 1);
    h.state.children[0].physicalClose("child");
    h.state.children[0].physicalClose("stdout");
    await flush();
    assert.equal(h.state.children.length, 1, "exit/two closes cannot release names");
    h.state.children[0].physicalClose("stderr");
    const result = await settled(pending, "resolved");
    assert.equal(result.isError, undefined);
    assert.ok(Buffer.byteLength(result.output) <= 65536);
    assert.match(result.output, /输出已截断至64KiB/);
    assert.ok(h.state.trace.includes("realpath:" + posix.join(root, "gone")));
    h.complete();
  } catch (cause) {
    h.failed(cause);
    throw cause;
  } finally {
    await h.dispose();
  }
  for (const mode of ["partial", "blocked", "omitted", "budget", "mutated", "selected"]) {
    const path = mode === "selected" ? " safe\n雪 " : "safe";
    const files = ["partial", "budget", "mutated", "selected"].includes(mode)
      ? [path]
      : [path, "escape/file", "broken/file"];
    const first = {
      kind: "diff",
      part: "staged",
      view: "names",
      files: mode === "selected" ? [path] : undefined,
      out: files.join("\0") + "\0",
    };
    const second = {
      kind: "diff",
      part: "worktree",
      view: "names",
      files: mode === "selected" ? [path] : undefined,
      out: mode === "partial" ? path : "",
    };
    const body = ["omitted", "budget", "mutated", "selected"].includes(mode)
      ? [
          { kind: "diff", part: "staged", view: "stat", files: [path], out: "approved-stat" },
          {
            kind: "diff",
            part: "staged",
            view: "patch",
            files: [path],
            out: mode === "budget" ? "x".repeat(2 * 1024 * 1024) : "approved-patch",
          },
        ]
      : [];
    if (mode === "budget") {
      second.out = path + "\0";
      body.push({
        kind: "diff",
        part: "worktree",
        view: "stat",
        files: [path],
        out: "x".repeat(2 * 1024 * 1024),
      });
    }
    if (mode === "mutated") body.length = 1;
    let realReads = 0;
    const f = await fixture([first, second, ...body], {
      onRealpath: (file, nodes) => {
        if (mode === "mutated" && file === posix.join(root, path) && ++realReads === 3)
          nodes.get(file).target = "/outside/safe";
      },
    });
    try {
      if (mode !== "blocked") f.allow(path);
      else f.allow(path, "/outside/safe");
      f.allow("escape", "/outside", true);
      f.allow("broken", "/missing-link", true, true);
      const result = await settled(
        observe(
          f.git.executeGitTool(
            "git_diff",
            mode === "selected" ? JSON.stringify({ file: path }) : "{}",
            f.ctx,
          ),
        ),
        "resolved",
      );
      if (["partial", "budget", "mutated"].includes(mode)) assert.equal(result.isError, true);
      if (mode === "budget") {
        assert.ok(Buffer.byteLength(result.output) <= 65536);
        t.diagnostic(
          "S2-budget-actual " + JSON.stringify({ output: result.output, isError: result.isError }),
        );
      }
      if (mode === "blocked") assert.match(result.output, /没有获准的正文路径/);
      if (mode === "omitted") {
        assert.match(result.output, /approved-patch/);
        assert.match(result.output, /结果不完整/);
        assert.ok(f.state.trace.includes("realpath:" + posix.join(root, "broken")));
      }
      f.complete();
    } catch (cause) {
      f.failed(cause);
      throw cause;
    } finally {
      await f.dispose();
    }
  }
  const f = await fixture(statusScripts("## main\0 M sibling/outside\0R  pkg/safe\0sibling/old\0"));
  try {
    f.allow("safe");
    const result = await settled(
      observe(f.git.executeGitTool("git_status", "{}", f.ctx)),
      "resolved",
    );
    assert.match(result.output, /结果不完整/);
    assert.doesNotMatch(result.output, /"safe"/);
    f.complete();
  } catch (cause) {
    f.failed(cause);
    throw cause;
  } finally {
    await f.dispose();
  }
});

test("DDD28 S2 C: real Worker owns original unknown close before fallible audit/observer", async () => {
  for (const auditMode of ["none", "capture", "persist"]) {
    const controller = new AbortController(),
      reason = new Error("original cancelled read");
    const h = await fixture(statusScripts("## main\0", true), { signal: controller.signal });
    try {
      const owner = new h.read.ToolReadOwner(),
        scope = { task: "original-task", ant: "original-ant", generation: 7 };
      const audit = [],
        history = [],
        captured = [];
      let safeActivity = 0,
        pre = 0,
        provenance = 0;
      h.state.readOwner = owner;
      const worker = new h.worker.WorkerToolExecution({
        id: scope.ant,
        workspaceRoot: root,
        signal: controller.signal,
        readResources: owner,
        readScope: scope,
        sessionApproved: new Set(),
        memory: undefined,
        bus: {
          delegationHistory: (task) => {
            assert.equal(task, scope.task);
            provenance++;
            return { task: { rootTaskId: "original-root-task" } };
          },
          assertExecution: (...args) => {
            assert.deepEqual(args, [scope.task, scope.ant, scope.generation]);
            h.trace("original-identity");
          },
        },
        authority: {
          beginToolActivity: (task, generation) => {
            assert.equal(task, scope.task);
            assert.equal(generation, 7);
            return 3;
          },
          recordSafeActivity: (task, generation, activity, kind) => {
            assert.deepEqual([task, generation, activity, kind], [scope.task, 7, 3, "read-only"]);
            safeActivity++;
          },
        },
        readFileState: { record: () => deny("ordinary file state") },
        bashPolicy: () => deny("product bash policy"),
        sandbox: h.ctx.sandbox,
        writeContext: Object.freeze({}),
      });
      let post = 0;
      const capture = {
        capture: (result) => {
          assert.equal(
            owner.hasActiveWork,
            true,
            "original cap must be owned before audit capture",
          );
          captured.push(result);
          audit.push("capture");
          if (auditMode === "capture") throw new Error("owned capture observer failed");
        },
        persist: async () => {
          assert.equal(owner.hasActiveWork, true);
          audit.push("persist");
          if (auditMode === "persist")
            throw new h.StorageError(new Error("owned audit persistence failed"));
        },
        captureHook: () => deny("post hook after unconfirmed read"),
      };
      const context = {
        taskId: scope.task,
        generation: 7,
        mode: "plan",
        sessionId: "original-session",
        engine: {
          enabled: true,
          preToolUse: async (payload, executeHook) => {
            pre++;
            assert.equal(typeof executeHook, "function");
            assert.deepEqual(JSON.parse(JSON.stringify(payload)), {
              source_task_id: scope.task,
              root_task_id: "original-root-task",
              agent_id: scope.ant,
              generation: scope.generation,
              session_id: "original-session",
              cwd: root,
              at: 0,
              tool_name: "git_status",
              hook_event_name: "pre_tool_use",
              tool_input: "{}",
              tool_input_truncated: false,
            });
            return { blocked: false };
          },
          postToolUse: async () => {
            post++;
            return undefined;
          },
        },
        taskCapture: capture,
      };
      const call = { callId: "original-call", name: "git_status", arguments: "{}" };
      const execute = () => worker.executeWithHooksResult(call.name, "{}", context);
      const pending = observe(
        h.step.runToolStep(
          call,
          history,
          execute,
          () => deny("late guard after acquired unknown"),
          {
            emit: () => {
              assert.equal(owner.hasActiveWork, true);
              throw new Error("owned completion observer failed");
            },
          },
        ),
      );
      await flush();
      assert.equal(h.state.children.length, 3);
      const child = h.state.children[2];
      controller.abort(reason);
      child.emit("exit", 0);
      await flush();
      assert.equal(pending.phase, "pending");
      assert.equal(child.stops, 1);
      await h.closeCheckpoint(pending, 0, child);
      h.tick(2000);
      await h.closeCheckpoint(pending, 1, child);
      h.tick(2000);
      const error = await settled(pending, "rejected"),
        original = captured[0].readFailure;
      assert.equal(original.kind, "unconfirmed");
      assert.ok(causes(original.cause).includes(reason));
      assert.equal(error instanceof h.StorageError, auditMode === "persist");
      const acquired = causes(error).find(
        (value) =>
          value instanceof h.read.ToolReadFailure && value.confirmClose === original.confirmClose,
      );
      assert.equal(acquired instanceof h.read.ToolReadFailure, true);
      assert.equal(acquired.confirmClose, original.confirmClose);
      assert.ok(causes(acquired).includes(original.cause));
      assert.equal(acquired.output, captured[0].output);
      assert.equal(pre, 1);
      assert.equal(provenance, 1);
      assert.equal(post, 0);
      assert.equal(owner.hasActiveWork, true);
      assert.equal(safeActivity, 1);
      assert.deepEqual(audit, auditMode === "capture" ? ["capture"] : ["capture", "persist"]);
      assert.equal(history.length, 1);
      assert.equal(history[0].toolCallId, call.callId);
      assert.match(history[0].content, /未确认/);
      const count = h.state.children.length,
        size = history.length;
      const blocked = await settled(
        observe(h.step.runToolStep({ ...call, callId: "blocked-call" }, history, execute)),
        "rejected",
      );
      assert.equal(blocked.confirmClose, original.confirmClose);
      assert.equal(history.length, size);
      assert.equal(h.state.children.length, count);
      assert.equal(pre, 1);
      assert.equal(provenance, 1);
      const draining = observe(owner.drain());
      await h.closeCheckpoint(draining, 2, child);
      h.tick(2000);
      const remaining = await settled(draining, "resolved");
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].cause, original.cause);
      assert.ok(causes(remaining[0]).includes(reason));
      assert.equal(owner.hasActiveWork, true);
      const same = observe(original.confirmClose());
      child.physicalClose("child");
      child.physicalClose("stdout");
      await flush();
      assert.equal(same.phase, "pending");
      child.physicalClose("stderr");
      await settled(same, "resolved");
      assert.equal((await settled(observe(owner.drain()), "resolved")).length, 0);
      assert.equal(owner.hasActiveWork, false);
      owner.assertSettled(scope);
      assert.equal(child.stops, 1);
      h.complete();
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
});

test("DDD28 Git diagnostics: trusted budget facts and original close ownership survive tool projection", async (t) => {
  const messages = {
    overflow: "错误：Git读取输出超过本次4MiB预算，未采用不完整结果",
    timeout: "错误：Git读取超过本次10秒预算，未完成读取",
    cancelled: "错误：Git读取已取消，未完成读取",
    unsupported: "错误：Git沙箱读取能力不可用，未降级执行",
    sandbox: "错误：Git沙箱读取失败，未完成读取",
  };
  for (const mode of [
    "budget",
    "timeout",
    "unavailable",
    "assembly",
    "native-output",
    "native-time",
    "native-cancel",
    "spoof",
    "range",
    "getters",
  ]) {
    const script = { kind: "blame", file: "file", out: "" };
    if (mode === "budget") script.out = Buffer.alloc(4 * 1024 * 1024 + 1, 97);
    if (mode === "timeout") script.timedOut = true;
    if (mode === "unavailable") script.unavailableReason = "bwrap-missing";
    if (mode === "assembly") script.assemblyFailure = true;
    const h = await fixture([script]);
    let getterCalls = 0;
    try {
      h.allow("file");
      let original;
      const nativeCodes = {
        "native-output": "budget_output_limit",
        "native-time": "budget_deadline",
        "native-cancel": "budget_cancelled",
      };
      if (Object.hasOwn(nativeCodes, mode))
        original = new h.nativeFailure.WindowsNativeFailure({
          type: "failure",
          stage: "guest-completion",
          code: nativeCodes[mode],
        });
      if (mode === "spoof")
        original = Object.assign(new Error("RAW-DIAGNOSTIC-SENTINEL"), { code: "overflow" });
      if (mode === "range")
        original = new RangeError("只读差异查询累计4MiB Git原始输出预算已耗尽，未截断。");
      if (mode === "getters") {
        original = new Error("RAW-DIAGNOSTIC-SENTINEL");
        for (const key of ["code", "message", "cause", "errors"])
          Object.defineProperty(original, key, {
            configurable: true,
            get() {
              getterCalls++;
              throw new Error("diagnostic getter executed");
            },
          });
      }
      if (original) script.error = original;
      const result = await settled(
        observe(h.git.executeGitTool("git_blame", '{"file":"file"}', h.ctx)),
        "resolved",
      );
      const code =
        mode === "budget" || mode === "native-output"
          ? "overflow"
          : mode === "timeout" || mode === "native-time"
            ? "timeout"
            : mode === "native-cancel"
              ? "cancelled"
              : mode === "unavailable"
                ? "unsupported"
                : "sandbox";
      assert.equal(result.isError, true);
      assert.equal(result.output, messages[code]);
      assert.equal(result.readFailure.kind, "unavailable");
      assert.equal(result.readFailure.confirmClose, undefined);
      assert.equal(getterCalls, 0);
      assert.doesNotMatch(result.output, /RAW-DIAGNOSTIC-SENTINEL/);
      if (mode === "getters") assert.equal(h.state.children[0].owner.failure, original);
      else if (original) assert.ok(causes(result.readFailure.cause).includes(original));
      if (mode === "unavailable" || mode === "assembly") assert.equal(h.state.children.length, 0);
      if (mode === "budget") {
        const child = h.state.children[0];
        assert.equal(child.owner.failure instanceof h.budget.GitReadBudgetError, true);
        assert.equal(child.owner.failure.category, "overflow");
        assert.ok(causes(result.readFailure.cause).includes(child.owner.failure));
        assert.equal(child.owner.snapshot.rawBytes.stdout, 4 * 1024 * 1024 + 1);
      }
      t.diagnostic("Git-diagnostic-actual " + JSON.stringify({ mode, output: result.output }));
      h.complete();
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
  for (const mode of ["cancelled", "unknown", "late-abort"]) {
    const controller = new AbortController(),
      reason = new Error("original caller cancellation");
    const primary = new Error("original nonbudget primary");
    const script = { kind: "blame", file: "file", out: "", hold: true };
    if (mode === "late-abort") script.error = primary;
    const h = await fixture([script], { signal: controller.signal });
    try {
      h.allow("file");
      const read = observe(h.git.executeGitTool("git_blame", '{"file":"file"}', h.ctx));
      await flush();
      assert.equal(h.state.children.length, 1);
      const child = h.state.children[0];
      if (mode !== "late-abort") controller.abort(reason);
      await h.closeCheckpoint(read, 0, child);
      if (mode === "late-abort") controller.abort(reason);
      if (mode === "unknown") {
        h.tick(2000);
        await h.closeCheckpoint(read, 1, child);
        h.tick(2000);
      } else h.close(child);
      const result = await settled(read, "resolved");
      assert.equal(result.isError, true);
      assert.ok(
        causes(result.readFailure.cause).includes(mode === "late-abort" ? primary : reason),
      );
      if (mode === "unknown") {
        assert.equal(result.output, "错误：Git读取未完成，原进程/输出关闭仍未确认");
        assert.equal(result.readFailure.kind, "unconfirmed");
        const cap = result.readFailure.confirmClose;
        assert.equal(typeof cap, "function");
        assert.equal(
          h.diagnostic.gitReadFailureMessage(
            new h.runner.GitReadError("overflow", result.readFailure),
          ),
          "Git读取未完成，原进程/输出关闭仍未确认",
        );
        const confirmed = observe(cap());
        await h.closeCheckpoint(confirmed, 2, child);
        child.physicalClose("child");
        child.physicalClose("stdout");
        await flush();
        assert.equal(confirmed.phase, "pending");
        child.physicalClose("stderr");
        await settled(confirmed, "resolved");
        assert.equal(result.readFailure.confirmClose, cap);
      } else {
        assert.equal(result.output, messages[mode === "cancelled" ? "cancelled" : "sandbox"]);
        assert.equal(result.readFailure.kind, "unavailable");
      }
      assert.equal(child.stops, 1);
      assert.equal(h.state.children.length, 1);
      h.complete();
    } catch (cause) {
      h.failed(cause);
      throw cause;
    } finally {
      await h.dispose();
    }
  }
  const h = await fixture();
  try {
    const original = new Error("RAW-DIAGNOSTIC-SENTINEL");
    const { GitReadError } = h.runner;
    assert.equal(GitReadError, h.diagnostic.GitReadError);
    for (const code of [
      "arguments",
      "encoding",
      "source",
      "process",
      "spawn",
      "stream",
      "terminated",
    ])
      assert.equal(
        h.diagnostic.gitReadFailureMessage(
          new GitReadError(code, { kind: "unavailable", cause: original }),
        ),
        "Git读取未完成（" + code + "）",
      );
    assert.equal(
      h.diagnostic.gitReadFailureMessage(
        new GitReadError("missing", { kind: "unavailable", cause: original }),
      ),
      "找不到可信Git；请安装Git并检查宿主PATH",
    );
    const overflow = new h.budget.GitReadBudgetError("overflow");
    const primary = new GitReadError("encoding", { kind: "unavailable", cause: original });
    assert.equal(
      h.diagnostic.gitReadFailureCode(new AggregateError([primary, overflow])),
      "encoding",
    );
    assert.equal(
      h.diagnostic.gitReadFailureCode(new AggregateError([original, overflow])),
      "sandbox",
    );
    assert.equal(
      h.diagnostic.gitReadFailureCode(
        new GitReadError("source", { kind: "unavailable", cause: overflow }),
      ),
      "overflow",
    );
    const budget = new h.budget.WorkspaceDiffGitBudget();
    budget.consume(4 * 1024 * 1024);
    assert.equal(budget.remainingBytes, 0);
    assert.throws(
      () => budget.consume(1),
      (error) => error instanceof h.budget.GitReadBudgetError && error.category === "overflow",
    );
    h.tick(10000);
    assert.throws(
      () => budget.assertCurrent(),
      (error) => error instanceof h.budget.GitReadBudgetError && error.category === "timeout",
    );
    h.complete();
  } catch (cause) {
    h.failed(cause);
    throw cause;
  } finally {
    await h.dispose();
  }
});
