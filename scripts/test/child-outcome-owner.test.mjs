// DDD20 S2c1 only: two finite NEW groups; author/root same-SHA FULL gates before FIRST.
// Actual Runtime/Subtasks/Cancellation, original Worker/Session/TaskOwner and Lease consumers.
// Fixed model/mailbox/policy/catalog/service ports; owned Map FS and fileless SQLite.
// No native filesystem business, network, process, sandbox, worktree or external tool execution.
// Parent dependency closure, physical action producers, default verifier and UI remain outside this slice.
// Original controllers/promises remain held; only confirmed idle owners enter normal close.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { getSystemErrorMap, isDeepStrictEqual, promisify, types } from "node:util";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { posix as path, win32 } from "node:path";
import { pathToFileURL, domainToASCII } from "node:url";
import { BlockList, isIP } from "node:net";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createChildOutcomeFiles } from "./fixtures/child-outcome-files.mjs";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const repo = new URL("../../", import.meta.url);
const compiler = createRequire(import.meta.url).resolve("typescript");
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const core = new URL("packages/core/src/", repo);
const api = new URL("packages/api/src/", repo);
const productHashes = JSON.parse(
  readFileSync(new URL("./fixtures/child-outcome-sources.json", import.meta.url), "utf8"),
);
const coreAliases = JSON.parse(
  readFileSync(new URL("./fixtures/child-outcome-aliases.json", import.meta.url), "utf8"),
);
const code = new Map();
for (const [name, expected] of Object.entries(productHashes)) {
  const url = new URL(name, repo);
  const raw = readFileSync(url, "utf8");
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
const zodRoot = new URL(
  "./",
  pathToFileURL(
    createRequire(new URL("packages/core/package.json", repo)).resolve("zod/package.json"),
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
const dir = path.resolve("/owned/data");
const workspaceRoot = path.resolve("/owned/workspace");
const writesDir = path.join(dir, ".writes");
const viewsDir = path.join(dir, "views");
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

const retained = new Set();
async function closed(options = {}) {
  assert.equal(retained.size, 0, "Previous fixture still owns an unconfirmed graph");
  let sessionId, Lease, bus, hooks, readFileSpec, grepSpec;
  const storage = new Map();
  const ownedOperations = new Set(),
    gates = new Set(),
    jobs = new Map(),
    expectedFailures = new Map();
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
    registryListeners: new Set(),
    registrySubscriptions: [],
    registryEvents: [],
    registryListenerErrors: [],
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
    modelReadiness: new Map(),
    taskSetups: new Map(),
    binds: 0,
    httpRequests: [],
    runningModels: 0,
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
    projectFiles: new Set(),
    referenceStats: new Set(),
    projectReads: 0,
    streamPlans: [],
    sessionEvents: [],
    preTools: 0,
    postTools: 0,
    runtimeDone: 0,
    runtimeWorkers: [],
    runningTasks: 0,
    leases: new Set(),
    runtimeDrains: 0,
    runtimeDeps: [],
    taskResults: [],
    taskErrors: [],
    startupErrors: [],
    deposits: [],
    evidenceWrites: [],
    timeouts: new Set(),
    virtualNow: 0,
    closeTimers: new Set(),
    queueTimers: new Set(),
    queueTimerRecords: [],
    runtimes: new Set(),
    notificationOwners: new Set(),
    busNow: 1000,
    reviewChanges: new Map(),
    mergeCalls: 0,
    prepareCalls: 0,
    requestedCancels: [],
    registryFailure: undefined,
    resetAborts: 0,
  };
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD20 S2c1 owned memory fixture");
  };
  const ram = createChildOutcomeFiles(state, (...args) => own(...args), outside);
  const { memoryFS, put } = ram;
  const project = (name, text) => {
    const filename = path.join(workspaceRoot, name);
    state.projectFiles.add(filename);
    if (text !== undefined) ram.seed(filename, text);
    return filename;
  };
  const fault = outside;
  const register = (session) => {
    const value = {
      raw: path.join(dir, session.id + ".jsonl"),
      meta: path.join(writesDir, session.id),
    };
    storage.set(session.id, value);
    return value;
  };
  class MemoryDate extends Date {
    static now() {
      assert.ok(state.now < 2000);
      state.now++;
      return state.virtualNow++;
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
  const timeout = (callback, milliseconds) => {
    if (milliseconds === 1000) {
      assert.ok(state.queueTimers.size < 8 && state.queueTimerRecords.length < 32);
      const value = {
        callback,
        milliseconds,
        unrefCalls: 0,
        cleared: false,
        unref() {
          assert.equal(this, value);
          assert.equal(value.unrefCalls, 0);
          value.unrefCalls++;
          return value;
        },
      };
      state.queueTimers.add(value);
      state.queueTimerRecords.push(value);
      return value;
    }
    assert.ok([500, 2000].includes(milliseconds));
    if (milliseconds === 2000) {
      const value = { callback, milliseconds };
      state.closeTimers.add(value);
      return value;
    }
    assert.ok(state.timeouts.size < 4);
    const value = { callback, milliseconds };
    state.timeouts.add(value);
    return value;
  };
  const fireWait = (advance = 500) => {
    assert.ok(Number.isSafeInteger(advance) && advance >= 500 && advance <= 120_001);
    const value = state.timeouts.values().next().value;
    assert.ok(value, "The actual completion gate must have dispatched its 500ms wait");
    state.timeouts.delete(value);
    state.virtualNow += advance;
    value.callback();
  };
  const notifyRegistry = (change) => {
    assert.ok(state.registryEvents.length < 128);
    state.registryEvents.push(change); // Same original handle, never a cloned status projection.
    for (const listener of [...state.registryListeners]) {
      try {
        const original = listener(change);
        if (original && typeof original.then === "function")
          own(original, "registry listener result");
      } catch (cause) {
        state.registryListenerErrors.push(cause); // Actual Registry isolates observers; do not discard their causes.
      }
    }
  };
  const registry = {
    subscribe(listener) {
      assert.equal(typeof listener, "function");
      const record = { listener, active: true, unsubscribeCalls: 0 };
      state.registryListeners.add(listener);
      state.registrySubscriptions.push(record);
      return () => {
        record.unsubscribeCalls++;
        record.active = false;
        state.registryListeners.delete(listener);
      };
    },
    register(kind, parent) {
      assert.ok(["worker", "scout", "soldier"].includes(kind));
      if (state.registryFailure) throw state.registryFailure;
      assert.ok(state.registry.size < 8 && state.workerConstructs < 16);
      const handle = {
        id: "owned-" + kind + "-" + ++state.workerConstructs,
        kind,
        caste: kind,
        ...(parent === undefined ? {} : { parent }),
        depth: parent === undefined ? 0 : registry.get(parent).depth + 1,
        status: "pending-init",
        spawnedAt: state.virtualNow,
        lastActiveAt: state.virtualNow,
        abortController: new AbortController(),
      };
      handle.agentPath = "/queen/" + handle.id; // Finite registry-address port; no mailbox transport.
      state.registry.set(handle.id, handle);
      notifyRegistry({ kind: "registered", ant: handle });
      return handle;
    },
    get(id) {
      assert.match(id, /^owned-(?:worker|scout|soldier)-\d+$/);
      return state.registry.get(id);
    },
    resetAbort(id) {
      state.resetAborts++;
      const handle = registry.get(id);
      assert.ok(handle);
      handle.abortController = new AbortController();
    },
    setStatus(id, status) {
      assert.ok(registry.get(id));
      const handle = registry.get(id);
      handle.status = status;
      handle.lastActiveAt = state.virtualNow;
      state.events.push({ op: "registry-status", id, status });
      notifyRegistry({ kind: "status", ant: handle });
    },
    setDetail(id, detail) {
      const handle = registry.get(id);
      assert.ok(handle);
      handle.detail = detail; // Native setDetail is deliberately silent to registry subscribers.
      state.events.push({ op: "registry-detail", id, detail });
    },
    unregister(id, reason) {
      assert.match(id, /^owned-(?:worker|scout|soldier)-\d+$/);
      const handle = state.registry.get(id);
      if (handle === undefined) return;
      state.registry.delete(id);
      state.events.push({ op: "registry-release", id, reason });
      notifyRegistry({
        kind: "unregistered",
        ant: handle,
        ...(reason === undefined ? {} : { reason }),
      });
    },
    capacityOf(caste, parent) {
      assert.ok(["worker", "scout", "soldier"].includes(caste));
      if (parent !== undefined) assert.ok(registry.get(parent));
      return { slotsFree: true, totalFree: true, depthOk: true }; // Original finite free-capacity input port.
    },
  };
  const own = (original, label = "original") => {
    if (jobs.has(original)) return original;
    assert.ok(original && typeof original.then === "function");
    assert.ok(jobs.size < 32768);
    const job = { original, label, status: "pending", value: undefined, reason: undefined };
    jobs.set(original, job);
    ownedOperations.add(original);
    const observer = original.then(
      (value) => {
        job.status = "fulfilled";
        job.value = value;
        ownedOperations.delete(original);
      },
      (reason) => {
        job.status = "rejected";
        job.reason = reason;
        ownedOperations.delete(original);
      },
    );
    const view = {
      original: observer,
      label: label + " observer",
      status: "pending",
      reason: undefined,
    };
    jobs.set(observer, view);
    void observer.then(
      () => {
        view.status = "fulfilled";
      },
      (reason) => {
        view.status = "rejected";
        view.reason = reason;
      },
    );
    return original;
  };
  const expectedLeaves = new Set();
  const acknowledge = (...causes) => {
    for (const cause of causes) expectedLeaves.add(cause);
    const known = (reason, visited = new Set()) => {
      if (visited.has(reason)) return false;
      const next = new Set(visited).add(reason);
      const children = [
        ...(Array.isArray(reason?.errors) ? reason.errors : []),
        ...(reason?.cause === undefined ? [] : [reason.cause]),
      ];
      return children.length > 0
        ? children.every((child) => known(child, next))
        : expectedLeaves.has(reason);
    };
    for (const job of jobs.values())
      if (job.status === "rejected" && known(job.reason))
        expectedFailures.set(job.original, job.reason);
  };
  const gate = () => {
    assert.ok(gates.size < 4);
    let resolve;
    const wait = own(
      new Promise((done) => {
        resolve = done;
      }),
      "body-controlled gate",
    );
    const value = {
      wait,
      release() {
        gates.delete(value);
        resolve();
      },
    };
    gates.add(value);
    return value;
  };
  function MemoryPolicy() {
    outside();
  }
  function MemorySandbox() {
    outside();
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
  const trustedCheckConfig = Object.freeze({
    configSource: "/owned/user/checks.toml",
    huntChecks: [
      {
        id: "s2c1-fixture-check",
        project_roots: [workspaceRoot],
        input_paths: ["fixture.txt"],
        timeout_ms: 1000,
        checker: "command",
        argv: ["/owned/checker/fixture"],
        output_paths: [],
      },
    ],
  });
  ram.seed(
    trustedCheckConfig.configSource,
    [
      "[[hunt_checks]]",
      'id = "s2c1-fixture-check"',
      'checker = "command"',
      'project_roots = ["/owned/workspace"]',
      'input_paths = ["fixture.txt"]',
      "timeout_ms = 1000",
      'argv = ["/owned/checker/fixture"]',
      "output_paths = []",
      "",
    ].join("\n"),
  );
  const modelEntry = (count) => {
    assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 8);
    let entry = state.modelReadiness.get(count);
    if (entry === undefined) {
      let entered;
      const original = own(
        new Promise((resolve) => {
          entered = resolve;
        }),
        "actual model.complete entry " + count,
      );
      entry = {
        original,
        arrived: false,
        mark() {
          assert.equal(entry.arrived, false);
          entry.arrived = true;
          entered(count);
        },
      };
      state.modelReadiness.set(count, entry);
    }
    return entry;
  };
  const modelClient = {
    readHuntCheckConfig: () => own(Promise.resolve(trustedCheckConfig), "trusted check config"),
    readTarget: outside,
    scopeBound: (value) => value,
    readProjectDocConfig: () => own(Promise.resolve(projectConfig), "project doc config"),
    bind: () => {
      state.binds++;
      return own(Promise.resolve(bound), "original RAM bind");
    },
    resolveWebSearch: () => own(Promise.resolve({ mode: "none" }), "disabled search selection"),
    adapterFor: (requested) => {
      assert.equal(requested, bound);
      const adapter = {
        complete: async (actualBound, request) => {
          assert.equal(actualBound, bound);
          request.signal?.throwIfAborted();
          assert.ok(state.modelCalls < 8);
          assert.ok(
            (request.tools ?? []).every((tool) => ["read_file", "grep"].includes(tool.name)),
          );
          state.modelCalls++;
          modelEntry(state.modelCalls).mark();
          state.modelRequests.push(plain(request));
          const plan = state.modelPlans.shift();
          assert.equal(typeof plan, "function", "Only explicitly scripted owned model calls");
          state.runningModels++;
          try {
            return await own(plan(request), "original scripted model result");
          } finally {
            state.runningModels--;
          }
        },
        stream: async function* (actualBound, request) {
          assert.equal(actualBound, bound);
          request.signal?.throwIfAborted();
          assert.ok(
            (request.tools ?? []).every((tool) =>
              ["read_file", "grep", "glob", "list_dir"].includes(tool.name),
            ),
          );
          assert.ok(state.streamCalls < 8);
          state.streamCalls++;
          state.streamRequests.push(plain({ ...request, signal: undefined }));
          const plan = state.streamPlans.shift();
          assert.ok(plan && typeof plan === "object", "Only explicitly scripted owned streams");
          if (plan.wait !== undefined) await plan.wait;
          request.signal?.throwIfAborted();
          if (plan.name) {
            assert.ok(["read_file", "grep"].includes(plan.name));
            yield {
              kind: "tool-call",
              call: {
                callId: "owned-read-" + state.streamCalls,
                name: plan.name,
                arguments: JSON.stringify(plan.args),
              },
            };
            yield { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
            yield { kind: "finish", reason: "tool_use" };
          } else {
            assert.equal(plan.text, "有限内存普通回答");
            yield { kind: "text-delta", text: plan.text };
            request.signal?.throwIfAborted();
            yield { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
            yield { kind: "finish", reason: "stop" };
          }
        },
      };
      const complete = adapter.complete,
        stream = adapter.stream;
      adapter.complete = (...args) => own(complete(...args), "original RAM model.complete");
      adapter.stream = (...args) => {
        const iterator = stream(...args);
        for (const method of ["next", "return", "throw"]) {
          const original = iterator[method].bind(iterator);
          iterator[method] = (...input) => own(original(...input), "original stream " + method);
        }
        return iterator;
      };
      return adapter;
    },
  };
  const context = createContext(
    {
      URL,
      TextEncoder,
      TextDecoder,
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      AggregateError,
      Uint8Array,
      AbortController,
      AbortSignal,
      structuredClone,
      queueMicrotask,
      Date: MemoryDate,
      performance: { now: () => state.virtualNow },
      Buffer,
      process: Object.freeze({
        env: Object.freeze({ CODANT_DATA_DIR: dir, PATH: "/owned/checker" }),
        platform: "linux",
        arch: "x64",
        pid: 700,
        version: "v24.18.0",
        versions: { node: "24.18.0" },
        execPath: "/owned/runtime/node",
        cwd: () => workspaceRoot,
        getuid: () => 7000,
        geteuid: () => 7000,
        getgid: () => 7000,
        kill: outside,
        exit: outside,
        stderr: { write: outside },
      }),
      fetch: outside,
      setTimeout: timeout,
      clearTimeout: (value) => {
        if (state.queueTimers.delete(value)) value.cleared = true;
        state.timeouts.delete(value);
        state.closeTimers.delete(value);
      },
      setInterval: timer,
      clearInterval: untimer,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    ["node:fs", ram.sync],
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
        delimiter: path.delimiter,
        parse: path.parse,
        posix: path,
        win32,
      },
    ],
    ["node:os", { homedir: outside }],
    ["node:async_hooks", { AsyncLocalStorage }],
    ["node:string_decoder", { StringDecoder }],
    ["node:module", { createRequire: () => Object.assign(outside, { resolve: outside }) }],
    ["node:buffer", { Buffer, isUtf8 }],
    ["node:util", { getSystemErrorMap, isDeepStrictEqual, promisify, types }],
    ["node:net", { BlockList, isIP }],
    ["node:url", { domainToASCII, fileURLToPath: (value) => new URL(value).pathname }],
    ["node:child_process", { spawn: outside, execFile: outside }],
    [
      "node:timers/promises",
      { setTimeout: outside, setImmediate: () => own(Promise.resolve(), "RAM immediate") },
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
        createHmac,
        randomBytes,
        timingSafeEqual,
        randomUUID: () => {
          assert.ok(state.uuids < 256);
          const id = `00000000-0000-4000-8000-${(++state.uuids).toString(16).padStart(12, "0")}`;
          for (const [session, value] of storage) {
            for (const suffix of ["json", "done"])
              state.allowed.add(path.join(value.meta, `${id}.${suffix}`));
            state.allowed.add(path.join(viewsDir, `${session}.${id}.json`));
          }
          return id;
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
      new URL("bus/task-store-query.ts", core).href,
      { signalsFromStore: outside, taskTreeFromStore: outside, taskListFromStore: outside },
    ],
  ]);
  const replace = (name, exports) => replacements.set(new URL(name + ".ts", core).href, exports);
  replace("bus/task-bootstrap", { preparePersistentBus: outside });
  replace("sandbox/policy-manager", { ExecPolicyManager: MemoryPolicy });
  replace("sandbox/manager", { SandboxManager: MemorySandbox });
  replace("skills/index", {
    buildSkillIndexSection: outside,
    buildSkillInjections: outside,
    discoverSkills: outside,
    matchSkills: outside,
  });
  replace("ant/git-info", {
    collectGitInfo: (requested) =>
      own(
        Promise.resolve().then(() => {
          assert.ok(requested !== null && typeof requested === "object");
          const root = requested.workspaceRoot,
            current = requested.assertCurrent,
            signal = requested.signal;
          assert.equal(typeof current, "function");
          assert.equal(typeof requested.sandbox, "function");
          assert.equal(requested.gitMetadataPolicy, undefined);
          assert.ok(requested.dataDirectory === undefined || requested.dataDirectory === dir);
          signal?.throwIfAborted();
          current();
          assert.equal(typeof root, "string");
          assert.equal(path.resolve(root), root);
          assert.ok(root.startsWith("/owned/") && state.directories.has(root));
          assert.equal(ram.sync.realpathSync.native(root), root);
          const before = ram.sync.lstatSync(root, { bigint: true });
          assert.ok(before.isDirectory() && !before.isSymbolicLink());
          // This explicit external RAM port has no Git metadata; it never invokes sandbox().
          assert.equal(requested.workspaceRoot, root);
          assert.equal(requested.assertCurrent, current);
          assert.equal(requested.signal, signal);
          const after = ram.sync.lstatSync(root, { bigint: true });
          assert.equal(after.dev, before.dev);
          assert.equal(after.ino, before.ino);
          signal?.throwIfAborted();
          current();
          return undefined;
        }),
        "RAM optional Git context",
      ),
    gitContextLine: (info) => {
      assert.equal(info, undefined);
      return undefined;
    },
  });
  replace("ant/file-action", { executeFileActionResult: outside });
  replace("ant/command-action", {
    executeCommandActionResult: outside,
    commandScopeLocality: outside,
  });
  replace("ant/mcp-action", { executeMcpActionResult: outside, preflightMcpAction: outside });
  replace("ant/tool-pattern", {
    compileToolGlob: outside,
    compileToolRegex: (pattern) => {
      assert.equal(pattern, "needle");
      return { test: (text) => text.includes("needle") }; // Fixed literal; regex engine is outside S1.
    },
    ToolPatternError: class extends Error {},
  });
  replace("ant/exec-tools", { executeWebFetch: outside, webFetchTarget: outside });
  replace("ant/memory-tools", {
    executeMemoryToolV2: outside,
    memoryToolSpecsV2: () => [],
    memoryReadingEnabled: (memory) => memory !== undefined,
    searchWorkspaceMemory: outside,
  });
  replace("ant/git-tools", { executeGitTool: outside, gitToolSpecs: () => [] });
  replace("ant/worker-tool-specs", {
    workerToolSpecs: () => [readFileSpec, grepSpec],
    taskTools: (plan, _delegate, mcp, caste, skills) => {
      assert.equal(plan.mode, "none");
      assert.equal(mcp.length, 0);
      assert.deepEqual(
        plain(skills).map((tool) => tool.name),
        ["inspect_skill_package", "publish_skill"],
      );
      const packageSpecs = modules.get(new URL("skills/package-tools.ts", core).href).namespace;
      assert.deepEqual(plain(skills), plain(packageSpecs.skillPackageToolSpecs()));
      return caste === "scout" ? [] : [readFileSpec, grepSpec];
    },
  });
  replace("ant/patch-format", { parsePatch: outside });
  replace("ant/plan", { parsePlanArgs: outside, renderPlan: outside });
  replace("search/kimi", { executeKimiWebSearch: outside });
  const coreRequire = createRequire(new URL("packages/core/package.json", repo));
  replacements.set("which", {
    default: async (name) => {
      if (name === "/owned/checker/fixture") return name;
      const error = Object.assign(new Error("Finite executable not found"), { code: "ENOENT" });
      throw error;
    },
  });
  replacements.set("smol-toml", coreRequire("smol-toml"));
  replacements.set("stream-json/core/parser.js", coreRequire("stream-json/core/parser.js"));
  replacements.set("stream-chain/defs.js", coreRequire("stream-chain/defs.js"));
  replacements.set("eventsource-parser", { createParser: outside });
  replacements.set("re2js", { RE2JS: { compile: outside } });
  replacements.set("yaml", { parseDocument: outside });
  replacements.set("minimatch", coreRequire("minimatch"));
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
        meta.url =
          "file:///owned/runtime/" +
          (identifier.startsWith(core.href)
            ? identifier.slice(core.href.length)
            : "api/" + identifier.slice(api.href.length)
          ).replace(/\.ts$/, ".js");
      },
      importModuleDynamically: async (specifier, parent) => {
        // Sole dynamic port: Worker policy setup. Homedir is DENY, env only has the virtual data root.
        if (specifier !== "node:os" || parent.identifier !== new URL("ant/worker.ts", core).href)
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
    { now: () => state.busNow },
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
  const complete = bus.complete.bind(bus),
    fail = bus.fail.bind(bus),
    cancel = bus.cancel.bind(bus),
    deposit = bus.deposit.bind(bus),
    external = bus.depositExternal.bind(bus),
    appendEvidence = bus.appendEvidence.bind(bus),
    renew = bus.renew.bind(bus);
  bus.complete = (...args) => {
    state.completes++;
    return complete(...args);
  };
  bus.fail = (...args) => {
    state.failures++;
    return fail(...args);
  };
  bus.cancel = (...args) => {
    state.cancels++;
    return cancel(...args);
  };
  bus.deposit = (...args) => {
    state.deposits.push({
      taskId: args[0],
      agentId: args[1],
      generation: args[2],
      type: args[3],
      amount: args[4],
    });
    return deposit(...args);
  };
  bus.depositExternal = (...args) => {
    state.events.push({ op: "external-deposit", taskId: args[0], type: args[2] });
    return external(...args);
  };
  bus.appendEvidence = (...args) => {
    if (state.evidenceFailure) throw state.evidenceFailure;
    state.evidenceWrites.push({ taskId: args[0], text: args[1] });
    return appendEvidence(...args);
  };
  bus.renew = (...args) => {
    state.renewals++;
    return renew(...args);
  };
  const hookModule = module(new URL("hooks.ts", core).href);
  await hookModule.link(link);
  await hookModule.evaluate();
  const toolsModule = module(new URL("ant/tools.ts", core).href);
  if (toolsModule.status === "unlinked") await toolsModule.link(link);
  await toolsModule.evaluate();
  readFileSpec = toolsModule.namespace.read_file;
  grepSpec = toolsModule.namespace.grep;
  const engines = new Set();
  const hookConfig = options.hooksEnabled
    ? {
        post_tool_use: [
          { command: ["memory-only-unselected-post"], matcher: "^(read_file|grep)$" },
        ],
      }
    : undefined;
  hooks = new hookModule.namespace.HookEngine(hookConfig, {
    log: (message) => state.hookLogs.push(message),
  });
  engines.add(hooks);
  const preTool = hooks.preToolUse.bind(hooks),
    postTool = hooks.postToolUse.bind(hooks);
  hooks.preToolUse = (...args) => {
    state.preTools++;
    return preTool(...args);
  };
  hooks.postToolUse = (...args) => {
    state.postTools++;
    return postTool(...args);
  };
  const emit = hooks.emit.bind(hooks);
  hooks.emit = (...args) => {
    if (["pre_compact", "post_compact", "pre_tool_use", "post_tool_use"].includes(args[0]))
      state.emittedHooks.push({ event: args[0], payload: plain(args[1]) });
    return emit(...args);
  };
  const managerModule = module(new URL("ant/session.ts", core).href);
  if (managerModule.status === "unlinked") await managerModule.link(link);
  await managerModule.evaluate();
  const jobsModule = module(new URL("memory/jobs.ts", core).href);
  await jobsModule.link(link);
  await jobsModule.evaluate();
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
    retained.add({ state, jobs, gates, db, error });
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
  const managers = new Set();
  const createManager = () => {
    const value = new managerModule.namespace.SessionManager(managerDeps);
    managers.add(value);
    return value;
  };
  const manager = createManager();
  let session;
  try {
    session = await own(manager.start(workspaceRoot), "original initial Session.start");
  } catch (error) {
    retained.add({ state, jobs, gates, db, audit, manager, error });
    throw error;
  }
  sessionId = session.id;
  register(session);
  const entry = manager.get(sessionId);
  assert.equal(entry.session, session);
  assert.equal(entry.scout.id, "owned-worker-1");
  assert.equal(entry.historyWriter.sessionId, sessionId);
  const Worker = modules.get(new URL("ant/worker.ts", core).href).namespace.WorkerAnt;
  const Scout = modules.get(new URL("ant/scout.ts", core).href).namespace.ScoutAnt;
  const WorkerTools = modules.get(new URL("ant/worker-tool-execution.ts", core).href).namespace
    .WorkerToolExecution;
  const { ToolReadOwner, ToolReadFailure } = modules.get(
    new URL("ant/tool-read.ts", core).href,
  ).namespace;
  state.messageHistories = [];
  const worker = (overrides = {}) =>
    new Worker({
      bus,
      hooks,
      modelClient,
      workspaceRoot,
      getMode: () => "auto",
      limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
      ...overrides,
    });
  const scout = (overrides = {}) =>
    new Scout({
      bus,
      modelClient,
      workspaceRoot,
      id: "same-visible-id",
      limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
      ...overrides,
    });
  const active = (actor, signal) => {
    const card = bus.submit({ title: "有限只读任务", acceptance: "不执行外部工具" });
    const lease = bus.claim(card.id, actor.id);
    const execution = new Lease({
      bus,
      taskId: card.id,
      agentId: actor.id,
      generation: lease.generation,
      ...(signal ? { signal } : {}),
    });
    state.leases.add(execution);
    return { taskId: card.id, generation: lease.generation, execution };
  };
  const run = (actor, signal) => {
    const owned = active(actor, signal),
      history = [];
    state.currentLease = owned.execution;
    state.messageHistories.push(history);
    return own(
      actor
        .runMessage({
          ...owned,
          ...(signal ? { signal } : {}),
          sessionId,
          text: "读取当前文件",
          history,
          projectDoc: { content: "", files: [], truncated: false },
          sink: {
            emit: (event) => {
              assert.ok(state.sessionEvents.length < 256);
              state.sessionEvents.push(event);
            },
          },
        })
        .finally(() => {
          owned.execution.close();
          state.leases.delete(owned.execution);
        }),
    );
  };
  const toolsFor = (actor, signal) =>
    new WorkerTools({
      bus,
      id: actor.id,
      workspaceRoot,
      readFileState: actor.readFileState,
      readResources: actor.readResources,
      readScope: actor,
      sessionApproved: new Set(),
      signal,
      bashPolicy: outside,
      sandbox: outside,
      authority: { assertCurrent: outside },
      writeContext: { workspaceRoot },
    });
  const disabledHooks = () => {
    const engine = new hookModule.namespace.HookEngine(undefined, { log: outside });
    engines.add(engine);
    return engine;
  };
  const proxyEnv = Object.freeze({ HTTP_PROXY: "http://owned-memory.invalid" });
  async function runtime(runtimeOptions = {}) {
    const scopeModule = module(new URL("ant/write-scope.ts", core).href);
    if (scopeModule.status === "unlinked") await scopeModule.link(link);
    await scopeModule.evaluate();
    class ObservedScope extends scopeModule.namespace.WriteScopeRegistry {
      constructor() {
        super();
        assert.equal(state.runtimeScope, undefined);
        state.runtimeScope = this; // Observe the actual API scope; methods and stale checker stay real.
      }
    }
    const pure = {};
    for (const name of ["ant/soldier", "ant/review-diff", "ant/scheduler"]) {
      const unit = module(new URL(name + ".ts", core).href);
      if (unit.status === "unlinked") await unit.link(link);
      await unit.evaluate();
      Object.assign(pure, unit.namespace);
    }
    const install = (identifier, exports) => {
      assert.equal(modules.has(identifier), false);
      replacements.set(identifier, exports);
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
    };
    class ObservedWorker extends Worker {
      constructor(deps) {
        super(deps); // Real Worker owns tools, lease and the actual consumer-object scope.
        assert.ok(state.runtimeWorkers.length < 8);
        state.runtimeWorkers.push(this);
        state.runtimeDeps.push(deps);
      }
      runTask(...args) {
        assert.ok(args[2]?.execution, "Runtime must lend its actual original ExecutionLease");
        state.leases.add(args[2].execution);
        state.events.push({
          op: "run-task",
          taskId: args[0],
          id: this.id,
          execution: args[2].execution,
        });
        state.runningTasks++;
        const original = own(super.runTask(...args), "actual Worker.runTask");
        own(
          original.then(
            (result) => {
              state.taskResults.push({ taskId: args[0], result });
              state.runningTasks--;
            },
            (error) => {
              state.taskErrors.push({ taskId: args[0], error });
              state.runningTasks--;
            },
          ),
          "Worker outcome observer",
        );
        return original;
      }
      takeChanged() {
        if (!state.reviewChanges.size) return super.takeChanged();
        const changed = new Map(state.reviewChanges);
        state.reviewChanges.clear();
        return changed; // Explicit memory-only change-table producer; the Review consumer is actual.
      }
    }
    for (const [alias, names] of Object.entries(coreAliases)) {
      const exports = {};
      for (const [name, [relative, exported]] of Object.entries(names)) {
        const unit = module(new URL(relative, repo).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        assert.ok(Object.hasOwn(unit.namespace, exported), alias + ":" + name);
        exports[name] = unit.namespace[exported];
      }
      if (alias === "ant")
        Object.assign(exports, {
          WorkerAnt: ObservedWorker,
          SessionManager: managerModule.namespace.SessionManager,
          WriteScopeRegistry: ObservedScope,
          prepareWorktree: outside,
          mergeBack: outside,
        });
      if (alias === "hooks") exports.hookEngine = outside;
      if (alias === "model")
        exports.loadProjectConfig = async () => ({ castes: { worker: "fixture" } });
      if (alias === "platform") exports.dataRoot = (value) => value ?? dir;
      install("@codant/core/" + alias, exports);
    }
    const service = (name, exports) => install(new URL(name + ".ts", api).href, exports);
    service("scout-approvals", {
      ScoutApprovals: class {
        permissionMode = runtimeOptions.mode ?? "confirm";
        setPermissionMode(mode) {
          assert.ok(["plan", "confirm", "auto", "full"].includes(mode));
          this.permissionMode = mode;
        }
        requestApproval = outside;
        assertOwner() {}
        settlePendingApprovals() {}
        stop() {}
      },
    });
    service("scout-skills", {
      ScoutSkills: class {
        constructor(config) {
          assert.equal(config, undefined);
        }
        workerHost = {};
        hasActiveWork = false;
        stop() {}
        drain() {
          return own(Promise.resolve(), "disabled skills drain");
        }
      },
    });
    service("scout-memory", {
      ScoutMemory: class {
        memory = undefined;
        hasActiveWork = false;
        async prepareAntibodyTask(_id, root, current) {
          assert.equal(root, workspaceRoot);
          return current();
        }
        scheduleTaskMemory = () => own(Promise.resolve(), "disabled task memory");
        async recordAntibodyTask() {
          return false;
        }
        async extractAntibodyOnFailure(id, root) {
          assert.equal(root, workspaceRoot);
          state.events.push({ op: "antibody-observation", taskId: id });
        }
        stop() {}
        async drain() {
          state.runtimeDrains++;
        }
      },
    });
    const ownerModule = module(new URL("scout-task-owner.ts", api).href);
    if (ownerModule.status === "unlinked") await ownerModule.link(link);
    await ownerModule.evaluate();
    state.TaskOwner = ownerModule.namespace.ScoutTaskOwner;
    state.resourceFailures = [];
    const bindResources = state.TaskOwner.prototype.bindResources;
    state.TaskOwner.prototype.bindResources = function (id, original) {
      return bindResources.call(this, id, () => {
        try {
          return original();
        } catch (error) {
          const setup = state.taskSetups.get(id);
          state.resourceFailures.push({
            id,
            error,
            owner: this,
            resource: original,
            setup,
            setupStatus: jobs.get(setup)?.status,
          });
          throw error;
        }
      });
    };
    const originalStart = state.TaskOwner.prototype.start;
    ownerModule.namespace.ScoutTaskOwner.prototype.start = function (...args) {
      // Observe the actual owner constructed by Runtime; delegate unchanged to its real start.
      assert.ok(state.taskOwner === undefined || state.taskOwner === this);
      state.taskOwner = this;
      const setup = args[1];
      args[1] = (...input) => {
        const original = own(setup(...input), "actual TaskOwner.setup");
        state.taskSetups.set(args[0], original);
        own(
          original.then(undefined, (error) => {
            state.startupErrors.push({ taskId: args[0], error });
          }),
          "TaskOwner setup failure observer",
        );
        return original;
      };
      return own(originalStart.apply(this, args), "actual TaskOwner.start");
    };
    const runtimeModule = module(new URL("scout.ts", api).href);
    if (runtimeModule.status === "unlinked") await runtimeModule.link(link);
    await runtimeModule.evaluate();
    state.Review = modules.get(new URL("scout-review.ts", api).href).namespace.ScoutReview;
    state.Subtasks = modules.get(new URL("scout-subtasks.ts", api).href).namespace.ScoutSubtasks;
    const notificationUnit = module(new URL("scout-terminal-notifications.ts", api).href);
    if (notificationUnit.status === "unlinked") await notificationUnit.link(link);
    if (notificationUnit.status === "linked") await notificationUnit.evaluate();
    const collaborationUnit = module(new URL("scout-collaboration.ts", api).href);
    if (collaborationUnit.status === "unlinked") await collaborationUnit.link(link);
    if (collaborationUnit.status === "linked") await collaborationUnit.evaluate();
    const actualTerminal = collaborationUnit.namespace.ScoutCollaboration.prototype.terminal;
    collaborationUnit.namespace.ScoutCollaboration.prototype.terminal = function (...args) {
      state.notificationOwners.add(this.notifications);
      return actualTerminal.apply(this, args);
    };
    const originalNotificationDrain =
      notificationUnit.namespace.ScoutTerminalNotifications.prototype.drain;
    notificationUnit.namespace.ScoutTerminalNotifications.prototype.drain = function (...args) {
      state.notificationOwners.add(this);
      return own(originalNotificationDrain.apply(this, args), "actual terminal notification drain");
    };
    const value = new runtimeModule.namespace.ScoutRuntime({
      bus,
      modelClient,
      hooks,
      registry: runtimeOptions.noRegistry ? undefined : registry,
      ...(runtimeOptions.mailbox === undefined ? {} : { mailbox: runtimeOptions.mailbox }),
      onFatal: (error) => state.fatal.push(error),
      proxyEnv,
      schedulerConfig: { ...pure.DEFAULT_SCHEDULER_CONFIG, enabled: true, thresholdPersist: false },
      limits: {
        maxTurns: runtimeOptions.maxTurns ?? 1,
        maxToolRounds: 3,
        trailAmount: 1,
        idleTimeoutS: 600,
      },
      ...(runtimeOptions.worktree ? { dataDir: dir } : {}),
    });
    managers.add(value.sessions);
    state.runtimes.add(value);
    return value;
  }
  let acceptedRootPlan;
  const selectRootPlan = async () => {
    const unit = module(new URL("hunt-accepted-task-plan.ts", api).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate();
    return (acceptedRootPlan ??= unit.namespace.HuntAcceptedTaskPlan.accept(
      {
        title: "S2c1 original worker outcome",
        real: true,
        cwd: workspaceRoot,
        deliverable: "workspace",
        checkIds: ["s2c1-fixture-check"],
      },
      "full",
    ));
  };
  return {
    manager,
    entry,
    session,
    put,
    views,
    createManager,
    storageFor: (id) => storage.get(id),
    async startManaged(target) {
      assert.ok(target instanceof managerModule.namespace.SessionManager);
      managers.add(target);
      const started = await own(target.start(workspaceRoot), "original managed Session.start");
      register(started);
      return { session: started, entry: target.get(started.id) };
    },
    bus,
    state,
    bound,
    hooks,
    project,
    fault,
    gate,
    own,
    ConfigError,
    BusStorageError,
    ToolReadOwner,
    ToolReadFailure,
    worker,
    scout,
    active,
    run,
    toolsFor,
    disabledHooks,
    runtime,
    registry,
    async mailbox(messages, failure) {
      const unit = module(new URL("ant/mailbox.ts", core).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      const value = new unit.namespace.Mailbox(),
        actual = value.accept.bind(value);
      value.accept = (message) => {
        if (message.from === "/queen" && message.content.startsWith("子任务 ")) {
          assert.ok(messages.length < 4 && message.content.length < 2048);
          state.onTerminalAccept?.(message);
          messages.push(message);
          if (failure !== undefined) throw failure;
        }
        return actual(message);
      };
      return value;
    },
    proxyEnv,
    fireWait,
    modelClient,
    jobs,
    expectedFailures,
    acknowledge,
    ram,
    selectRootPlan,
    async modelReady(taskId, count) {
      const setup = state.taskSetups.get(taskId);
      assert.ok(setup, "Readiness must observe this exact task's original setup");
      const entry = modelEntry(count);
      const terminal = own(
        setup.then(
          () => {
            if (!entry.arrived)
              throw new Error("Original task setup returned before its model entry");
            return count;
          },
          (cause) => {
            if (!entry.arrived) throw cause;
            return count;
          },
        ),
        "same-task setup before model entry " + count,
      );
      await own(Promise.race([entry.original, terminal]), "model readiness race " + count);
      assert.equal(state.modelCalls, count);
    },
    outcome(original) {
      own(original, "original result");
      return own(
        original.then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        ),
        "result outcome",
      );
    },
    get notificationOwner() {
      assert.equal(state.notificationOwners.size, 1);
      return [...state.notificationOwners][0];
    },
    review: () => new state.Review(bus, modelClient, registry),
    subtasks: (cancel) => {
      state.taskOwner ??= new state.TaskOwner(
        (error) => state.fatal.push(error),
        () => {},
      );
      const value = new state.Subtasks({
        bus,
        registry,
        tasks: state.taskOwner,
        writeScope: state.runtimeScope,
        parentOwner: (id) => state.taskOwner.capture(id),
        config: { enabled: false, thresholdPersist: false },
        cancel:
          cancel ??
          (async (taskId, reason) => {
            state.requestedCancels.push({ taskId, reason });
            bus.requestCancel(taskId, reason);
          }),
        dispatch: outside,
      });
      state.componentSubtasks ??= new Set();
      state.componentSubtasks.add(value);
      return value;
    },
    accept(taskId, note = "有限宿主回执；仅验证已有同世代验收消费者") {
      const lease = bus.taskGet(taskId).lease;
      assert.ok(lease);
      bus.setAcceptance(taskId, lease.agentId, lease.generation, note);
    },
    result(text, toolCalls = []) {
      return {
        text,
        model: bound.model,
        finishReason: toolCalls.length ? "tool_use" : "stop",
        toolCalls,
        usage: { inputTokens: 12, outputTokens: 8 },
      };
    },
    send: (text) => own(manager.send(sessionId, text)),
    compact: () => own(manager.compact(sessionId, undefined, { manual: true })),
    async second() {
      const other = await manager.start(workspaceRoot);
      register(other);
      return { session: other, entry: manager.get(other.id) };
    },
    streamTool(name, args) {
      assert.ok(["read_file", "grep"].includes(name));
      state.streamPlans.push({ name, args });
    },
    streamText() {
      state.streamPlans.push({ text: "有限内存普通回答" });
    },
    completeTool(name, args) {
      assert.ok(["read_file", "grep"].includes(name));
      state.modelPlans.push(async () => ({
        text: "",
        model: bound.model,
        finishReason: "tool_use",
        usage: { inputTokens: 12, outputTokens: 8 },
        toolCalls: [
          { callId: "owned-complete-" + state.modelCalls, name, arguments: JSON.stringify(args) },
        ],
      }));
    },
    async close() {
      // Assertions do not advance gates, abort work, replay a finisher, or sweep FD owners.
      assert.equal(gates.size, 0);
      assert.equal(state.runningModels + state.runningTasks, 0);
      assert.equal(state.timeouts.size + state.closeTimers.size + state.queueTimers.size, 0);
      for (const timer of state.queueTimerRecords) {
        assert.equal(timer.unrefCalls, 1);
        assert.equal(timer.cleared, true);
      }
      assert.equal(ownedOperations.size, 0);
      for (const job of jobs.values()) {
        assert.notEqual(job.status, "pending", job.label);
        if (job.status === "rejected") {
          assert.equal(expectedFailures.has(job.original), true, job.label);
          assert.equal(expectedFailures.get(job.original), job.reason, job.label);
        }
      }
      for (const value of state.runtimes) assert.equal(value.hasActiveWork(), false);
      for (const value of managers) assert.equal(value.hasActiveWork, false);
      for (const value of engines) assert.equal(value.hasActiveWork, false);
      for (const value of state.leases) assert.equal(value.signal.aborted, true);
      assert.equal(state.outside + state.danger, 0);
      for (const value of state.runtimes) value.stop();
      for (const value of state.runtimes) await own(value.drain(), "normal Runtime close");
      for (const value of state.componentSubtasks ?? []) value.stop();
      for (const value of managers) {
        value.stop();
        await own(value.drain(), "normal SessionManager close");
      }
      for (const value of engines) {
        value.close();
        await own(value.drain(), "normal HookEngine close");
      }
      await Promise.resolve(); // Observe only already returned close views.
      // Successful normal drains can discover new exact optional history probes.
      acknowledge(...ram.optionalFailures);
      for (const job of jobs.values()) {
        assert.notEqual(job.status, "pending", job.label);
        if (job.status === "rejected") {
          assert.equal(expectedFailures.has(job.original), true, job.label);
          assert.equal(expectedFailures.get(job.original), job.reason, job.label);
        }
      }
      assert.equal(state.handles.size, 0);
      assert.equal(state.registryListeners.size, 0);
      assert.equal(state.registryListenerErrors.length, 0);
      for (const subscription of state.registrySubscriptions) {
        assert.equal(subscription.active, false);
        assert.equal(subscription.unsubscribeCalls, 1);
      }
      assert.equal(
        state.timers.size + state.timeouts.size + state.closeTimers.size + state.queueTimers.size,
        0,
      );
      audit.close();
      db.close();
      assert.equal(db.isOpen, false);
    },
    retain(cause) {
      const graph = {
        state,
        jobs,
        expectedFailures,
        gates,
        managers,
        engines,
        db,
        audit,
        bus,
        modules,
        context,
        modelClient,
        cause,
      };
      retained.add(graph);
      try {
        let reasonCount = 0;
        const reason = (value, depth = 0) => {
          if (++reasonCount > 128) return { type: "node-limit" };
          if (value === null || typeof value !== "object")
            return { type: typeof value, value: String(value).slice(0, 1000) };
          if (depth === 6) return { type: "depth-limit" };
          const fields = Object.getOwnPropertyDescriptors(value);
          const data = (key) =>
            fields[key] && "value" in fields[key] ? fields[key].value : undefined;
          return {
            type: "object",
            message:
              typeof data("message") === "string" ? data("message").slice(0, 1500) : undefined,
            stack: typeof data("stack") === "string" ? data("stack").slice(0, 2500) : undefined,
            code: typeof data("code") === "string" ? data("code") : undefined,
            cause: fields.cause === undefined ? undefined : reason(data("cause"), depth + 1),
            errors: Array.isArray(data("errors"))
              ? data("errors")
                  .slice(0, 8)
                  .map((error) => reason(error, depth + 1))
              : undefined,
          };
        };
        console.error(
          "S2C1_ORIGINAL_GRAPH " +
            JSON.stringify({
              failure: reason(cause),
              models: state.modelCalls,
              workers: state.runtimeWorkers.length,
              taskOwners: (state.taskOwner?.taskIds ?? []).map((id) => {
                const owner = state.taskOwner.capture(id);
                return { id, returned: owner.returned, identity: owner.identity };
              }),
              startupErrors: state.startupErrors
                .slice(-8)
                .map(({ taskId, error }) => ({ taskId, error: reason(error) })),
              taskErrors: state.taskErrors
                .slice(-8)
                .map(({ taskId, error }) => ({ taskId, error: reason(error) })),
              resourceFailures: state.resourceFailures
                ?.slice(-8)
                .map(({ id, error }) => ({ id, error: reason(error) })),
              fatal: state.fatal.slice(-8).map((error) => reason(error)),
              rejected: [...jobs.values()]
                .filter((job) => job.status === "rejected")
                .slice(-24)
                .map((job) => ({ label: job.label, reason: reason(job.reason) })),
              pending: [...jobs.values()]
                .filter((job) => job.status === "pending")
                .slice(-24)
                .map((job) => job.label),
              startupEvidence: state.evidenceWrites
                .filter((item) => item.text.includes('"source":"task-startup-failure"'))
                .slice(-4)
                .map((item) => ({ taskId: item.taskId, text: item.text.slice(0, 4000) })),
              handles: [...state.handles]
                .slice(-12)
                .map((handle) => ({ path: handle.path, closed: handle.closed })),
              timers: {
                interval: state.timers.size,
                deadline: state.timeouts.size,
                close: state.closeTimers.size,
                queue: state.queueTimers.size,
              },
              manifests: [...state.files]
                .filter(([name]) => name.endsWith("/manifest.jsonl"))
                .slice(-2)
                .map(([name, cell]) => ({
                  name,
                  tail: cell.bytes
                    .toString("utf8")
                    .trimEnd()
                    .split("\n")
                    .slice(-3)
                    .map((line) => line.slice(0, 1600)),
                })),
            }),
        );
      } catch (diagnosticFailure) {
        graph.diagnosticFailure = diagnosticFailure;
      }
    },
  };
}
async function using(operation, options) {
  const h = await closed(options);
  try {
    await operation(h);
    // These are exact original ENOENT objects caught by actual optional-path consumers.
    h.acknowledge(...h.ram.optionalFailures);
    await h.close();
  } catch (cause) {
    h.retain(cause);
    throw cause;
  }
}
async function until(predicate) {
  for (let round = 0; round < 2000; round++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned operation did not reach its exact gate");
}

const evidenceFacts = (h, taskId) =>
  h.bus.evidence(taskId, undefined, 64).data.flatMap((item) => {
    try {
      return [JSON.parse(item.text)];
    } catch {
      return [];
    }
  });
const metaFor = (parentTaskId, file) => ({
  parentTaskId,
  caste: "worker",
  kind: "code",
  files: [file],
  workspaceRoot,
  parentSignal: undefined,
});
const calls = (h) => ({
  models: h.state.modelCalls,
  streams: h.state.streamCalls,
  tools: h.state.preTools,
  posts: h.state.postTools,
  prepares: h.state.prepareCalls,
  merges: h.state.mergeCalls,
});

test("DDD20 S2c1: actual child observations preserve the original parent owner and deliver post failures", async (t) => {
  for (const typed of [false, true]) {
    await t.test(
      typed ? "typed original notification failure" : "ordinary original child observation",
      async () =>
        using(async (h) => {
          const messages = [],
            post = new Error("有限子信号观察失败"),
            executionError = new Error("原子执行真实失败"),
            parentTail = new Error("通知确认后的原父模型受控失败"),
            mailboxCause = new Error("原邮箱存储失败"),
            fatal = new h.BusStorageError(mailboxCause);
          const mailbox = await h.mailbox(messages, typed ? fatal : undefined);
          const runtime = await h.runtime({ mode: "full", mailbox });
          const parentGate = h.gate(),
            childGate = h.gate();
          h.state.modelPlans.push(async () => {
            await parentGate.wait;
            throw parentTail; // This ordinary parent remains live through actual terminal delivery; no success/checker branch is selected.
          });
          const parent = h.bus.submit({ title: "活动原父", acceptance: "有限消费者检查" });
          runtime.runWorkerHunt(parent.id, workspaceRoot, false, await h.selectRootPlan());
          await h.modelReady(parent.id, 1);
          const parentOwner = h.state.taskOwner.capture(parent.id);
          assert.ok(parentOwner?.identity);
          h.state.modelPlans.push(async () => {
            await childGate.wait;
            throw executionError;
          });
          const child = await runtime.spawnSubtask({
            task: "有限失败子任务",
            ...metaFor(parent.id, "child.js"),
            turns: 1,
            parentSignal: parentOwner.controller.signal,
          });
          assert.equal(child.decision, "dispatch");
          await h.modelReady(child.taskId, 2);
          const childOwner = h.state.taskOwner.capture(child.taskId);
          assert.ok(childOwner);
          h.state.onTerminalAccept = () => {
            assert.equal(h.state.taskOwner.capture(parent.id), parentOwner);
            assert.equal(parentOwner.controller.signal.aborted, false);
            assert.equal(h.jobs.get(parentGate.wait).status, "pending");
            assert.equal(h.jobs.get(childOwner.done).status, "fulfilled");
            assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
          };
          const external = h.bus.depositExternal.bind(h.bus);
          let observed = 0;
          h.bus.depositExternal = (...args) => {
            if (args[0] === child.taskId && args[2] === "doubt") {
              observed++;
              throw post;
            }
            return external(...args);
          };
          childGate.release();
          await h.own(childOwner.done, "original child done");
          await until(() => messages.length === 1);
          assert.equal(h.bus.taskGet(child.taskId).task.status, "failed");
          assert.equal(observed, 1);
          const parentFact = evidenceFacts(h, parent.id).find(
            (item) => item.source === "subtask-result",
          );
          assert.equal(parentFact.taskId, child.taskId);
          assert.equal(parentFact.status, "failed");
          assert.match(parentFact.failure, /原子执行真实失败/u);
          const deposit = h.state.deposits.filter(
            (item) => item.taskId === parent.id && item.type === "doubt",
          );
          assert.equal(deposit.length, 1);
          assert.equal(deposit[0].agentId, parentOwner.identity.agentId);
          assert.equal(deposit[0].generation, parentOwner.identity.generation);
          assert.equal(deposit[0].amount, 4);
          assert.equal(messages.length, 1);
          assert.equal(messages[0].from, "/queen");
          assert.match(messages[0].to, /^\/queen\/owned-worker-\d+$/);
          assert.equal(messages[0].to, "/queen/" + parentOwner.antId);
          assert.equal(messages[0].deliveryMode, "queue");
          assert.match(messages[0].content, /子任务 .* 失败：/u);
          assert.match(messages[0].content, /完整结果和通知：codant task evidence/u);
          assert.match(messages[0].content, /不授予权限；后续行动仍需原任务授权/u);
          const terminal = evidenceFacts(h, parent.id).find(
            (item) => item.source === "host-collaboration" && item.fact?.category === "terminal",
          );
          assert.equal(terminal.fact.senderTaskId, child.taskId);
          assert.equal(terminal.fact.message.id, messages[0].id);
          const fact = evidenceFacts(h, child.taskId).find(
            (item) => item.source === "subtask-observation-failures",
          );
          assert.equal(fact.resultStatus, "failed");
          assert.deepEqual(
            fact.failures.map((item) => item.source),
            ["child-signal"],
          );
          assert.match(fact.failures[0].error, /有限子信号观察失败/u);
          const draining = h.outcome(h.own(runtime.drain()));
          parentGate.release();
          const rejected = await draining;
          assert.equal(rejected.ok, false);
          assert.ok(contains(rejected.error, executionError));
          assert.ok(contains(rejected.error, post));
          assert.equal(
            h.state.taskErrors.find((item) => item.taskId === parent.id).error,
            parentTail,
          );
          assert.ok(
            [...h.jobs.values()].some(
              (job) => job.label === "original scripted model result" && job.reason === parentTail,
            ),
          );
          assert.ok(
            h.bus.evidence(parent.id).data.some((item) => item.text.includes(String(parentTail))),
          );
          if (!typed) assert.equal(h.bus.taskGet(parent.id).task.status, "failed");
          // Execution/post observations precede the original notification phase, which consumes its own typed cause once.
          const notice = await h.outcome(
            h.own(runtime.drain(), "original Runtime notification phase"),
          );
          assert.equal(notice.ok, !typed);
          if (typed) {
            assert.ok(notice.error instanceof h.BusStorageError);
            assert.ok(contains(notice.error, fatal));
            assert.ok(contains(notice.error, mailboxCause));
            assert.equal(h.state.fatal.length, 1);
          } else assert.equal(h.state.fatal.length, 0);
          const before = { observed, messages: messages.length, ...calls(h) };
          await h.own(runtime.drain());
          assert.deepEqual({ observed, messages: messages.length, ...calls(h) }, before);
          assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
          assert.equal(h.state.taskOwner.capture(parent.id), undefined);
          assert.equal(h.state.modelCalls, 2);
          assert.equal(h.state.postTools, 0);
          assert.equal(h.state.prepareCalls + h.state.mergeCalls, 0);
          assert.ok(
            h.state.events.some((item) => item.op === "open" && item.name.includes("artifacts")),
          );
          if (typed) {
            const failures = h.state.startupErrors.filter((item) => item.taskId === parent.id);
            assert.equal(failures.length, 1);
            const failure = failures[0].error;
            assert.ok(failure instanceof AggregateError);
            assert.equal(failure.cause, parentTail);
            assert.equal(failure.errors.length, 2);
            assert.equal(failure.errors[0], parentTail);
            const stopped = failure.errors[1];
            assert.ok(stopped instanceof Error && stopped !== parentTail);
            assert.equal(stopped.message, "Scout runtime is stopped");
            assert.equal(h.jobs.get(h.state.taskSetups.get(parent.id)).reason, failure);
            assert.equal(parentOwner.controller.signal.aborted, true);
            const observation = runtime.schedulerObservation();
            assert.equal(observation.stopped, true);
            assert.equal(observation.failed, true);
            assert.equal(h.state.fatal[0], fatal);
            h.acknowledge(stopped); // Only this original stopped parent's exact secondary object.
          }
          h.acknowledge(executionError, post, parentTail, ...(typed ? [mailboxCause] : []));
        }),
    );
  }

  await t.test("bounded siblings, timeout and revoked parent", async () =>
    using(async (h) => {
      await h.runtime(); // Load the real Subtasks class through the actual Runtime closure.
      const owner = h.active({ id: "bounded-parent" });
      const children = h.bus.decompose(owner.taskId, "bounded-parent", owner.generation, [
        { title: "真实失败子卡", acceptance: "有限观察" },
        { title: "首个 pending 兄弟", acceptance: "有限观察" },
        { title: "另一个 pending 兄弟", acceptance: "有限观察" },
      ]);
      const siblingEvidence = new Error("首兄弟证据未确认"),
        siblingRequest = new Error("首兄弟取消请求未确认"),
        requests = [];
      const subtasks = h.subtasks(async (id, reason) => {
        requests.push(id);
        if (id === children[1].id) throw siblingRequest;
        h.bus.requestCancel(id, reason);
        return { ok: true, converged: false };
      });
      const meta = metaFor(owner.taskId, "failure.js");
      for (const child of children) subtasks.meta.set(child.id, { ...meta, files: [child.id] });
      const lease = h.bus.claim(children[0].id, "bounded-child");
      const before = h.state.evidenceWrites.length;
      await h.own(
        subtasks.finalize(children[0].id, meta, () => true),
        "claimed finalize",
      );
      assert.equal(h.state.evidenceWrites.length, before, "Claimed is not a child result");
      h.bus.fail(children[0].id, "bounded-child", lease.generation, "已发生的有限失败");
      h.bus.deposit(owner.taskId, "bounded-parent", owner.generation, "alarm", 6, "有限熔断对照");
      h.bus.deposit(owner.taskId, "bounded-parent", owner.generation, "alarm", 6, "有限熔断对照");
      const append = h.bus.appendEvidence.bind(h.bus);
      h.bus.appendEvidence = (...args) => {
        if (args[0] === children[1].id && args[1].startsWith("调度：兄弟任务失败"))
          throw siblingEvidence;
        return append(...args);
      };
      const rejected = await h.outcome(
        h.own(
          subtasks.finalize(children[0].id, meta, () => true),
          "failed child finalize",
        ),
      );
      assert.equal(rejected.ok, false);
      assert.ok(contains(rejected.error, siblingEvidence));
      assert.ok(contains(rejected.error, siblingRequest));
      assert.deepEqual(requests, [children[1].id, children[2].id]);
      assert.ok(h.bus.executionSnapshot(children[2].id).execution.cancel);
      assert.ok(
        h.bus.evidence(children[2].id).data.some((item) => /兄弟任务失败/u.test(item.text)),
      );
      await until(() => h.state.notificationOwners.size === 1);
      await h.own(h.notificationOwner.drain(), "original unavailable-recipient notice");
      const notifications = evidenceFacts(h, owner.taskId).filter(
        (item) => item.source === "host-collaboration" && item.fact?.category === "terminal",
      );
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].fact.senderTaskId, children[0].id);
      assert.ok(
        evidenceFacts(h, owner.taskId).some(
          (item) =>
            item.source === "host-collaboration" && item.fact?.state === "recipient-unavailable",
        ),
      );
      assert.equal(
        h.state.deposits.filter((item) => item.taskId === owner.taskId && item.type === "doubt")
          .length,
        0,
        "A lease without the actual parent owner is never borrowed",
      );
      assert.equal(
        evidenceFacts(h, owner.taskId).filter((item) => item.source === "subtask-result").length,
        1,
      );
      assert.equal(
        evidenceFacts(h, children[0].id).find(
          (item) => item.source === "subtask-observation-failures",
        ).resultStatus,
        "failed",
      );

      const timeoutOwner = h.active({ id: "bounded-timeout" });
      const timeoutChildren = h.bus.decompose(
        timeoutOwner.taskId,
        "bounded-timeout",
        timeoutOwner.generation,
        [
          { title: "超时首目标", acceptance: "不执行工具" },
          { title: "超时次目标", acceptance: "不执行工具" },
        ],
      );
      const timeoutError = new Error("原超时首目标请求失败"),
        timeoutRequests = [];
      const gate = h.subtasks(async (id, reason) => {
        timeoutRequests.push(id);
        if (id === timeoutChildren[0].id) throw timeoutError;
        h.bus.requestCancel(id, reason);
        return { ok: true, converged: false };
      });
      const waiting = h.outcome(
        h.own(
          gate.completionGate(timeoutOwner.taskId, () => timeoutOwner.execution.assertCurrent()),
        ),
      );
      await until(() => h.state.timeouts.size === 1);
      h.fireWait(120_000);
      const timed = await waiting;
      assert.equal(timed.ok, false);
      assert.ok(contains(timed.error, timeoutError));
      assert.deepEqual(timeoutRequests, plain(timeoutChildren.map((item) => item.id)));
      assert.ok(
        h.bus
          .evidence(timeoutOwner.taskId)
          .data.some((item) => /取消请求受理 1\/2/u.test(item.text)),
      );

      const lostOwner = h.active({ id: "bounded-loss" });
      const lostChildren = h.bus.decompose(lostOwner.taskId, "bounded-loss", lostOwner.generation, [
        { title: "失权前受理目标", acceptance: "不执行工具" },
        { title: "失权后不得派发目标", acceptance: "不执行工具" },
      ]);
      const dispatched = [];
      const lossGate = h.subtasks(async (id, reason) => {
        dispatched.push(id);
        h.bus.requestCancel(id, reason);
        h.bus.release(lostOwner.taskId, "bounded-loss", lostOwner.generation);
        return { ok: true, converged: false };
      });
      const loss = h.outcome(
        h.own(lossGate.completionGate(lostOwner.taskId, () => lostOwner.execution.assertCurrent())),
      );
      await until(() => h.state.timeouts.size === 1);
      h.fireWait(120_000);
      const failed = await loss;
      assert.equal(failed.ok, false);
      assert.deepEqual(dispatched, [lostChildren[0].id]);
      assert.equal(h.bus.executionSnapshot(lostChildren[1].id).execution?.cancel, undefined);
      assert.equal(h.state.modelCalls + h.state.streamCalls + h.state.postTools, 0);
      assert.equal(failed.error, lostOwner.execution.failure);
      h.acknowledge(siblingEvidence, siblingRequest, timeoutError, lostOwner.execution.failure);
      for (const original of [owner, timeoutOwner, lostOwner]) original.execution.close();
    }),
  );
});

test("DDD20 S2c1: cancellation retains original controllers and reports the physical tail", async (t) => {
  await t.test("original cancellation physical tail", async () =>
    using(async (h) => {
      const runtime = await h.runtime();
      const parent = await h.startManaged(runtime.sessions);
      const parentGate = h.gate(),
        firstGate = h.gate(),
        secondGate = h.gate();
      h.state.streamPlans.push({ text: "有限内存普通回答", wait: parentGate.wait });
      const sending = h.outcome(h.own(runtime.sessions.send(parent.session.id, "原父会话步骤")));
      await until(() => h.state.streamCalls === 1);
      const parentTaskId = parent.session.taskId;
      assert.ok(typeof parentTaskId === "string" && parentTaskId.length > 0);
      const parentOwner = runtime.sessions.captureTask(parentTaskId);
      assert.ok(parentOwner);
      const childOwners = [];
      for (const [index, gate] of [firstGate, secondGate].entries()) {
        h.state.modelPlans.push(async () => {
          await gate.wait;
          return h.result("原取消子步骤返回 " + index);
        });
        const child = await runtime.spawnSubtask({
          task: "待物理收束子 " + index,
          checkIds: ["s2c1-fixture-check"],
          ...metaFor(parentTaskId, "cancel-" + index + ".js"),
          turns: 1,
          parentSignal: parentOwner.controller.signal,
        });
        assert.equal(child.decision, "dispatch");
        await h.modelReady(child.taskId, index + 1);
        childOwners.push({ taskId: child.taskId, owner: h.state.taskOwner.capture(child.taskId) });
      }
      assert.ok(childOwners.every((item) => item.owner?.identity));
      const originalRegistry = childOwners.map(
        ({ owner }) => h.registry.get(owner.antId).abortController,
      );
      let parentDone = false;
      const done = [false, false];
      h.own(
        h.own(parentOwner.done, "original parent done").then(() => {
          parentDone = true;
        }),
        "parent done observer",
      );
      for (const [index, item] of childOwners.entries())
        h.own(
          h.own(item.owner.done, "original cancelled child done").then(() => {
            done[index] = true;
          }),
          "child done observer",
        );
      const lookupError = new Error("原目标快照读取失败"),
        registryError = new Error("原注册 controller 读取失败"),
        interruptError = new Error("原父 interrupt 请求失败"),
        tailError = new Error("原取消物理 finisher 尾部失败");
      const get = h.registry.get.bind(h.registry),
        snapshot = h.bus.executionSnapshot.bind(h.bus),
        interrupt = runtime.sessions.interruptTask.bind(runtime.sessions),
        state = h.bus.state.bind(h.bus);
      let registryFault = true,
        lookupFault = true,
        interruptFault = true,
        tailFault = true,
        replacement;
      h.registry.get = (id) => {
        if (registryFault && id === childOwners[0].owner.antId) {
          registryFault = false;
          throw registryError;
        }
        return get(id);
      };
      h.bus.executionSnapshot = (id) => {
        if (lookupFault && id === childOwners[1].taskId) {
          lookupFault = false;
          throw lookupError;
        }
        return snapshot(id);
      };
      runtime.sessions.interruptTask = (id, reason) => {
        if (interruptFault && id === parentTaskId) {
          interruptFault = false;
          replacement = new AbortController();
          const antId = childOwners[1].owner.antId;
          h.state.registry.set(antId, { ...get(antId), abortController: replacement });
          throw interruptError; // Controlled synchronous observer replacement, not an emitted event.
        }
        return interrupt(id, reason);
      };
      h.bus.state = (...args) => {
        if (tailFault && parentDone && done.every(Boolean) && args[0] === parentTaskId) {
          tailFault = false;
          throw tailError;
        }
        return state(...args);
      };
      const requested = await h.outcome(
        h.own(
          runtime.cancelHunt(parentTaskId, "本批原任务取消"),
          "original cancellation admission",
        ),
      );
      assert.equal(requested.ok, false);
      for (const cause of [lookupError, registryError, interruptError])
        assert.ok(contains(requested.error, cause));
      assert.equal(registryFault || lookupFault || interruptFault, false);
      assert.equal(parentOwner.controller.signal.aborted, true);
      assert.ok(childOwners.every(({ owner }) => owner.controller.signal.aborted));
      assert.equal(originalRegistry[1].signal.aborted, true);
      assert.equal(replacement.signal.aborted, false);
      assert.equal(parentDone, false);
      assert.deepEqual(done, [false, false]);
      assert.equal(h.state.cancels, 0);
      let settled = false;
      const draining = h.outcome(h.own(runtime.drain()));
      h.own(
        draining.then(() => {
          settled = true;
        }),
        "drain outcome observer",
      );
      await Promise.resolve();
      assert.equal(settled, false);
      assert.ok(runtime.hasActiveWork());
      parentGate.release();
      firstGate.release();
      secondGate.release();
      const rejected = await draining;
      const sent = await sending;
      assert.equal(sent.ok, false);
      assert.ok(contains(sent.error, parentOwner.controller.signal.reason));
      assert.equal(rejected.ok, false);
      assert.ok(contains(rejected.error, tailError));
      assert.equal(tailFault, false);
      assert.equal(parentDone, true);
      assert.deepEqual(done, [true, true]);
      assert.equal(runtime.sessions.captureTask(parentTaskId), undefined);
      assert.ok(childOwners.every(({ taskId }) => h.state.taskOwner.capture(taskId) === undefined));
      assert.equal(replacement.signal.aborted, false);
      const before = calls(h);
      await h.own(runtime.drain());
      assert.deepEqual(calls(h), before);
      assert.equal(h.state.modelCalls, 2);
      assert.equal(h.state.streamCalls, 1);
      assert.equal(
        h.state.completes + h.state.postTools + h.state.prepareCalls + h.state.mergeCalls,
        0,
      );
      h.acknowledge(
        lookupError,
        registryError,
        interruptError,
        tailError,
        parentOwner.controller.signal.reason,
        ...childOwners.map(({ owner }) => owner.controller.signal.reason),
      );
    }),
  );

  for (const condition of ["peer", "unknown"]) {
    await t.test("cancel original owner with " + condition, async () =>
      using(async (h) => {
        const runtime = await h.runtime();
        const gate = h.gate();
        h.state.modelPlans.push(async () => {
          await gate.wait;
          return h.result("原受取消回答 " + condition);
        });
        const root = h.bus.submit({ title: "原 owner 守卫 " + condition, acceptance: "有限门" });
        const beforeCalls = h.state.modelCalls;
        runtime.runWorkerHunt(root.id, workspaceRoot, false, await h.selectRootPlan());
        await h.modelReady(root.id, beforeCalls + 1);
        const owner = h.state.taskOwner.capture(root.id);
        assert.ok(owner?.identity);
        let physical = false;
        h.own(
          h.own(owner.done, "original guarded owner done").then(() => {
            physical = true;
          }),
          "guarded done observer",
        );
        let peer, identity, resourceStart;
        if (condition === "peer") {
          h.bus.release(root.id, owner.identity.agentId, owner.identity.generation);
          peer = h.bus.claim(root.id, "new-generation-peer");
        } else {
          resourceStart = h.state.resourceFailures.length;
          identity = {
            actionId: "owned-original-action",
            ...plain(owner.identity),
            fingerprint: "f".repeat(64),
          };
          h.bus.beginAction(
            root.id,
            { ...identity, kind: "file", resources: [{ kind: "global" }] },
            { kind: "policy" },
          );
          h.bus.settleAction(root.id, {
            ...identity,
            outcome: "unknown",
            message: "原动作尚未确认",
          });
        }
        const cancels = h.state.cancels;
        const acknowledged = await h.own(
          runtime.cancelHunt(root.id, "原 owner 有界取消"),
          "guarded cancellation admission",
        );
        assert.deepEqual(plain(acknowledged), { ok: true, converged: false });
        assert.equal(physical, false);
        gate.release();
        if (condition === "unknown") {
          const rejected = await h.outcome(h.own(runtime.drain()));
          assert.equal(rejected.ok, false);
          assert.equal(physical, false);
          assert.equal(h.state.taskOwner.capture(root.id), owner);
          assert.equal(h.state.cancels, cancels);
          assert.equal(h.bus.executionSnapshot(root.id).execution.receipt.outcome, "unknown");
          // Original receipt confirmation only: no physical action/producer/executor is dispatched.
          const failures = h.state.resourceFailures.slice(resourceStart);
          assert.ok(failures.length > 0);
          const setup = h.state.taskSetups.get(root.id),
            setupJob = h.jobs.get(setup),
            startup = h.state.startupErrors.filter((item) => item.taskId === root.id);
          assert.equal(setupJob.status, "rejected");
          assert.equal(startup.length, 1);
          assert.equal(startup[0].error, setupJob.reason);
          assert.ok(contains(setupJob.reason, owner.controller.signal.reason));
          assert.ok(failures.some((record) => contains(setupJob.reason, record.error)));
          assert.ok(failures.some((record) => contains(rejected.error, record.error)));
          const receipt = h.bus.executionSnapshot(root.id).execution.receipt;
          assert.equal(receipt.actionId, identity.actionId);
          assert.equal(receipt.agentId, identity.agentId);
          assert.equal(receipt.generation, identity.generation);
          assert.equal(receipt.fingerprint, identity.fingerprint);
          assert.equal(receipt.outcome, "unknown");
          for (const record of failures) {
            assert.equal(record.id, root.id);
            assert.equal(record.owner, h.state.taskOwner);
            assert.equal(record.resource, failures[0].resource);
            assert.equal(record.setup, setup);
            assert.equal(record.error.message, "原执行动作仍未确认，物理资源尚未收束");
            if (contains(setupJob.reason, record.error))
              assert.equal(record.setupStatus, "pending");
            else {
              // Original TaskOwner.finally also observes this same guard before Runtime.drain.
              assert.equal(record.setupStatus, "rejected");
            }
          }
          h.acknowledge(...failures.map((record) => record.error));
          h.bus.settleAction(root.id, { ...identity, outcome: "notDispatched" });
        }
        await h.own(runtime.drain());
        await h.own(owner.done, "original guarded physical done");
        assert.equal(physical, true);
        assert.equal(h.state.taskOwner.capture(root.id), undefined);
        if (condition === "peer") {
          const actual = h.bus.taskGet(root.id);
          assert.equal(actual.lease.agentId, "new-generation-peer");
          assert.equal(actual.lease.generation, peer.generation);
          assert.equal(h.state.cancels, cancels);
          assert.notEqual(actual.task.status, "cancelled");
        }
        assert.equal(h.state.modelCalls, beforeCalls + 1);
        assert.equal(h.state.postTools + h.state.prepareCalls + h.state.mergeCalls, 0);
        h.acknowledge(owner.controller.signal.reason);
      }),
    );
  }
});
