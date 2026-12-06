// DDD17 S1: actual useDaemon/bootstrap/swarm hook + complete Ink view.
// RPC client is a fixed in-memory boundary. No Root keyboard, daemon, socket or model E2E.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const KEY = Symbol.for("codant.ddd17.swarm-sync-fixture");
const NOW = Date.UTC(2026, 9, 3, 0, 0, 0);
const realTimeout = setTimeout,
  realClearTimeout = clearTimeout,
  realImmediate = setImmediate;
async function bounded(operation) {
  const f = globalThis[KEY],
    ctx = f.current();
  let timer, cancel;
  const deadline = f.own(
    new Promise((resolve, reject) => {
      timer = realTimeout(() => reject(new Error("Swarm fixture deadline exceeded")), 3000);
      // This cancels only the observation clock, never the original operation.
      cancel = () => {
        realClearTimeout(timer);
        resolve();
      };
    }),
    "observation deadline",
    ctx,
  );
  const race = f.own(Promise.race([operation, deadline]), "observation race", ctx);
  try {
    return await race;
  } finally {
    cancel();
  }
}
const tick = () => new Promise((resolve) => realImmediate(resolve));

test("DDD17 S1 actual swarm snapshot synchronization with isolated IO", async (t) => {
  const tui = new URL("../../packages/cli/src/tui/", import.meta.url).href;
  const repo = new URL("../../", import.meta.url);
  const cliFile = new URL("packages/cli/package.json", repo),
    coreFile = new URL("packages/core/package.json", repo);
  const cliRequire = createRequire(cliFile),
    coreRequire = createRequire(coreFile);
  const ts = coreRequire("typescript");
  assert.equal(ts.version, "5.9.3");
  const expectedPackages = new Set([
    "@alcalzone/ansi-tokenize@0.3.1",
    "ansi-escapes@7.3.0",
    "ansi-regex@6.3.0",
    "ansi-styles@6.2.3",
    "auto-bind@5.0.1",
    "chalk@5.6.2",
    "cli-boxes@4.0.1",
    "cli-cursor@4.0.0",
    "cli-truncate@6.1.1",
    "code-excerpt@4.0.0",
    "convert-to-spaces@2.0.1",
    "environment@1.1.0",
    "es-toolkit@1.52.0",
    "escape-string-regexp@2.0.0",
    "get-east-asian-width@1.7.0",
    "indent-string@5.0.0",
    "ink@7.1.1",
    "is-fullwidth-code-point@5.1.0",
    "is-in-ci@2.0.0",
    "mimic-fn@2.1.0",
    "onetime@5.1.2",
    "patch-console@2.0.0",
    "react-reconciler@0.33.0",
    "react@19.3.0",
    "restore-cursor@4.0.0",
    "scheduler@0.27.0",
    "signal-exit@3.0.7",
    "slice-ansi@9.0.1",
    "stack-utils@2.0.6",
    "string-width@8.2.2",
    "strip-ansi@7.2.0",
    "tagged-tag@1.0.0",
    "terminal-size@4.0.1",
    "type-fest@5.10.0",
    "widest-line@6.0.0",
    "wrap-ansi@10.0.1",
    "ws@8.21.3",
    "yoga-layout@3.2.1",
    "zod@4.6.5",
  ]);
  const packageRoots = [],
    seenPackages = new Set();
  const queue = [
    ["react", cliFile],
    ["ink", cliFile],
    ["string-width", cliFile],
    ["zod", coreFile],
  ];
  while (queue.length) {
    const [name, from] = queue.shift();
    let root;
    for (const parent of createRequire(from).resolve.paths(name) ?? []) {
      if (!pathToFileURL(parent + "/").href.startsWith(repo.href)) continue;
      try {
        root = new URL("./", pathToFileURL(realpathSync(join(parent, name, "package.json")))).href;
        break;
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
    }
    assert.ok(root, "Locked installed package missing: " + name);
    if (packageRoots.includes(root)) continue;
    const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
    const identity = pkg.name + "@" + pkg.version;
    assert.ok(expectedPackages.has(identity), "Only locked rendering dependencies: " + identity);
    packageRoots.push(root);
    seenPackages.add(identity);
    for (const dependency of Object.keys(pkg.dependencies ?? {}))
      queue.push([dependency, new URL("package.json", root)]);
  }
  assert.deepEqual([...seenPackages].sort(), [...expectedPackages].sort());
  for (const identity of ["react@19.3.0", "ink@7.1.1", "string-width@8.2.2", "zod@4.6.5"])
    assert.ok(seenPackages.has(identity));
  const inRuntime = (url) => packageRoots.some((root) => url.startsWith(root));
  const tsMethods = new Map(
    ["deleteFile", "writeFile", "createDirectory"].map((name) => [name, ts.sys[name]]),
  );
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, KEY);
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const oldTimers = new Map(
    timerNames.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  const oldNow = Object.getOwnPropertyDescriptor(Date, "now");
  const envKeys = ["DEV", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"];
  const oldEnv = new Map(envKeys.map((name) => [name, process.env[name]]));
  const hostPorts = [
    [globalThis, "fetch", Object.getOwnPropertyDescriptor(globalThis, "fetch")],
    [process, "kill", Object.getOwnPropertyDescriptor(process, "kill")],
    [process, "exit", Object.getOwnPropertyDescriptor(process, "exit")],
  ];
  const audit = {
    fs: 0,
    native: 0,
    imports: 0,
    compiler: 0,
    rpc: 0,
    terminal: 0,
    rawInput: 0,
  };
  const timers = new Map();
  let hook, active, unexpected;
  const contexts = new Set(),
    retained = new Set();
  const own = (original, label, ctx = active, lifecycle = false) => {
    assert.ok(ctx, "Original async owner missing: " + label);
    ctx.jobs ??= new Map();
    const old = ctx.jobs.get(original);
    if (old) return original;
    const job = { original, label, lifecycle, settled: false, failure: undefined };
    ctx.jobs.set(original, job);
    const observer = original.then(
      () => {
        job.settled = true;
      },
      (reason) => {
        job.settled = true;
        job.failure = { reason };
      },
    );
    const view = {
      original: observer,
      label: label + " observer",
      lifecycle,
      parent: original,
      settled: false,
      failure: undefined,
    };
    ctx.jobs.set(observer, view);
    void observer.then(
      () => {
        view.settled = true;
      },
      (reason) => {
        view.settled = true;
        view.failure = { reason };
      },
    );
    return original;
  };
  const deny = (kind, detail) => {
    audit[kind]++;
    throw new Error("Forbidden fixture " + kind + ": " + detail);
  };
  class RpcError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  class Client {
    constructor(endpoint) {
      assert.ok(active && !active.closed && /^fixture-[A-Z]+$/.test(endpoint));
      this.context = active;
      this.endpoint = endpoint;
      this.connected = false;
      this.disconnected = false;
      this.reconnectAttempt = 0;
      this.connectionIdentity = Object.freeze({});
      this.supportsSessionAttachment = false;
      this.supportsSessionModel = false;
      this.supportsModelSetup = false;
      this.supportsDesktop = false;
      this.supportsMcpManagement = false;
      this.supportsSubmissions = false;
      this.supportsImageInput = false;
      this.supportsFileInput = false;
      this.supportsInit = false;
      this.inputQueue = undefined;
      this.listeners = new Map();
      this.context.controls ??= new Map();
      this.closed = own(
        new Promise((resolve) => {
          this.confirmClosed = resolve;
        }),
        "RAM client first close",
        this.context,
        true,
      );
      this.plans = {
        supportsSessionPlan: false,
        supportsTaskPlan: false,
        supportsTaskObservation: false,
        session: (params) => {
          assert.equal(this.connected, true);
          assert.equal(params.sessionId, "fixture-session");
          return own(
            Promise.resolve({ status: "unsupported", reason: "当前RAM peer未提供计划查询" }),
            "plans.session",
            this.context,
          );
        },
      };
      active.clients.push(this);
    }
    on(name, listener) {
      assert.ok(
        [
          "stateChange",
          "reconnecting",
          "reconnected",
          "sessionState",
          "sessionEvent",
          "approvalRequest",
          "swarmEvent",
          "busEvent",
          "hookDiagnostic",
          "hookDiagnosticError",
          "commandRulesChanged",
          "sessionModelChanged",
          "capacityChanged",
        ].includes(name),
      );
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
      return this;
    }
    off(name, listener) {
      const current = this.listeners.get(name) ?? [];
      const next = current.filter((value) => value !== listener);
      if (next.length) this.listeners.set(name, next);
      else this.listeners.delete(name);
      return this;
    }
    emit(name, value) {
      for (const listener of this.listeners.get(name) ?? []) listener(value);
    }
    call(method, params, deferred = false) {
      if (this.context.closed || this.disconnected)
        return deny("rpc", "request after disconnect: " + method);
      assert.ok(
        [
          "connect",
          "initialize",
          "bus/subscribe",
          "model/list",
          "session/start",
          "swarm/snapshot",
          "swarm/subscribe",
        ].includes(method),
      );
      const envelope = Object.freeze({ client: this, method, params });
      const call = {
        client: this,
        method,
        params,
        envelope,
        settled: false,
        failure: undefined,
        ignored: [],
      };
      this.context.calls.push(call);
      const original = new Promise((resolve, reject) => {
        call.resolve = (value) => {
          if (call.settled) {
            const control = this.context.controls.get(call);
            assert.ok(control?.consumed && call.failure?.reason === control.cause);
            call.ignored.push({ envelope, value });
            return;
          }
          call.settled = true;
          resolve(value);
        };
        call.reject = (reason) => {
          assert.equal(call.settled, false);
          call.settled = true;
          call.failure = { reason };
          reject(reason);
        };
        if (!deferred) call.resolve(undefined);
      });
      call.promise = own(original, "RPC " + method, this.context);
      if (deferred) this.context.requests.push(call);
      return original;
    }
    connect() {
      return own(this.call("connect", {}), "connect", this.context);
    }
    initialize() {
      return own(this.call("initialize", {}), "initialize", this.context);
    }
    busSubscribe() {
      return own(
        this.call("bus/subscribe", {}).then(() => {
          this.connected = true;
          this.emit("stateChange", "connected");
        }),
        "busSubscribe",
        this.context,
      );
    }
    modelList() {
      return own(
        this.call("model/list", {}).then(() => ({
          models: [{ alias: "fixture-model", isDefault: true }],
        })),
        "modelList",
        this.context,
      );
    }
    sessionStart(cwd) {
      return own(
        this.call("session/start", { cwd }).then(() => ({ sessionId: "fixture-session" })),
        "sessionStart",
        this.context,
      );
    }
    swarmSnapshot() {
      return this.call("swarm/snapshot", {}, true);
    }
    swarmSubscribe(fromSeq) {
      return this.call("swarm/subscribe", { fromSeq }, true);
    }
    disconnect() {
      if (this.disconnected) return;
      const pending = this.context.requests.filter((call) => call.client === this && !call.settled);
      for (const call of pending) {
        const control = this.context.controls.get(call);
        assert.ok(
          control && control.call === call && !control.consumed,
          "Only explicitly declared transport closure may reject a held call",
        );
      }
      this.disconnected = true;
      this.connected = false;
      for (const call of pending) {
        const control = this.context.controls.get(call);
        call.reject(control.cause);
        control.consumed = true;
      }
      this.listeners.clear();
      this.confirmClosed();
    }
  }
  const sourcePaths = [
    "packages/cli/src/tui/useDaemon.ts",
    "packages/cli/src/tui/view.tsx",
    "packages/cli/src/tui/draft-view.ts",
    "packages/cli/src/tui/layout.ts",
    "packages/cli/src/tui/composer.ts",
    "packages/cli/src/tui/daemon-saved-queries.ts",
    "packages/cli/src/tui/daemon-session-events.ts",
    "packages/cli/src/tui/daemon-bootstrap.ts",
    "packages/cli/src/tui/daemon-model-selection.ts",
    "packages/cli/src/tui/daemon-model-setup.ts",
    "packages/cli/src/tui/daemon-computer.ts",
    "packages/cli/src/tui/daemon-capacity.ts",
    "packages/cli/src/capacity-display.ts",
    "packages/cli/src/tui/daemon-state.ts",
    "packages/cli/src/tui/daemon-swarm.ts",
    "packages/cli/src/tui/daemon-sender.ts",
    "packages/cli/src/tui/daemon-submit.ts",
    "packages/cli/src/tui/daemon-submit-shared.ts",
    "packages/cli/src/tui/daemon-parallel-submit.ts",
    "packages/cli/src/tui/daemon-sessions.ts",
    "packages/cli/src/tui/daemon-context.ts",
    "packages/cli/src/tui/daemon-approvals.ts",
    "packages/cli/src/tui/daemon-controls.ts",
    "packages/cli/src/tui/daemon-inventory.ts",
    "packages/cli/src/tui/daemon-recovery.ts",
    "packages/cli/src/tui/daemon-history.ts",
    "packages/cli/src/tui/daemon-memory.ts",
    "packages/cli/src/tui/daemon-scheduler.ts",
    "packages/cli/src/tui/daemon-skills.ts",
    "packages/cli/src/tui/daemon-skill-submit.ts",
    "packages/cli/src/tui/daemon-network.ts",
    "packages/cli/src/tui/daemon-sandbox.ts",
    "packages/cli/src/tui/daemon-suggestions.ts",
    "packages/cli/src/tui/daemon-plans.ts",
    "packages/cli/src/tui/daemon-workspace-diff.ts",
    "packages/cli/src/tui/daemon-usage.ts",
    "packages/cli/src/tui/daemon-input-queue.ts",
    "packages/cli/src/tui/status-view.ts",
    "packages/cli/src/tui/conversation-view.ts",
    "packages/cli/src/tui/screen-text.ts",
    "packages/cli/src/tui/list-view.ts",
    "packages/cli/src/tui/swarm-view.ts",
    "packages/cli/src/tui/history-view.ts",
    "packages/cli/src/tui/memory-view.ts",
    "packages/cli/src/tui/skill-view.ts",
    "packages/cli/src/tui/workspace-diff-view.ts",
    "packages/cli/src/tui/mcp-view.ts",
    "packages/cli/src/tui/model-view.ts",
    "packages/cli/src/tui/model-setup-view.ts",
    "packages/cli/src/tui/relative-time.ts",
    "packages/cli/src/tui/image-draft-view.ts",
    "packages/cli/src/tui/mention-view.ts",
    "packages/cli/src/tui/queue-view.ts",
    "packages/cli/src/tui/copy-view.ts",
    "packages/cli/src/tui/computer-view.ts",
    "packages/cli/src/tui/brand.ts",
    "packages/api/src/session-model-client.ts",
    "packages/cli/src/tui/computer-controller.ts",
    "packages/api/src/model-capacity-protocol.ts",
    "packages/cli/src/capacity-command.ts",
    "packages/api/src/protocol.ts",
    "packages/api/src/daily-input-protocol.ts",
    "packages/api/src/session-image-client.ts",
    "packages/cli/src/tui/daemon-submission.ts",
    "packages/cli/src/tui/connection-frame.ts",
    "packages/cli/src/tui/queue-submissions.ts",
    "packages/cli/src/tui/queue-draft-recovery.ts",
    "packages/cli/src/tui/daemon-mcp.ts",
    "packages/cli/src/tui/connection-task-plans.ts",
    "packages/api/src/network-client.ts",
    "packages/cli/src/tui/plan-projection.ts",
    "packages/cli/src/tui/usage-display.ts",
    "packages/cli/src/tui/input-queue-observer.ts",
    "packages/cli/src/tui/approval.tsx",
    "packages/cli/src/tui/transcript.ts",
    "packages/cli/src/tui/task-view.ts",
    "packages/cli/src/tui/task-history-view.ts",
    "packages/cli/src/tui/task-change-view.ts",
    "packages/cli/src/tui/skill-browser.ts",
    "packages/api/src/workspace-diff-stats.ts",
    "packages/cli/src/tui/mcp-actions.ts",
    "packages/cli/src/computer-command.ts",
    "packages/api/src/session-model-protocol.ts",
    "packages/api/src/desktop-protocol.ts",
    "packages/api/src/session-history-protocol.ts",
    "packages/api/src/sandbox-protocol.ts",
    "packages/api/src/protocol-initialization.ts",
    "packages/api/src/log-protocol.ts",
    "packages/api/src/model-list-protocol.ts",
    "packages/api/src/permission-ceiling-protocol.ts",
    "packages/api/src/feature-protocol-registry.ts",
    "packages/api/src/session-event-protocol.ts",
    "packages/api/src/file-suggestion-protocol.ts",
    "packages/api/src/hunt-protocol.ts",
    "packages/api/src/image-input-protocol.ts",
    "packages/api/src/skills-protocol.ts",
    "packages/api/src/submission-protocol.ts",
    "packages/api/src/scheduler-protocol.ts",
    "packages/api/src/exec-protocol.ts",
    "packages/api/src/session-input-protocol.ts",
    "packages/api/src/network-protocol.ts",
    "packages/api/src/daily-protocol.ts",
    "packages/core/src/context/file-attachment-schema.ts",
    "packages/api/src/framing.ts",
    "packages/api/src/session-queue-protocol.ts",
    "packages/api/src/session-queue-client.ts",
    "packages/api/src/mcp-client.ts",
    "packages/core/src/context/session-model-selection-schema.ts",
    "packages/core/src/desktop/grant-schema.ts",
    "packages/api/src/memory-usage-protocol.ts",
    "packages/api/src/command-rule-protocol.ts",
    "packages/api/src/model-setup-protocol.ts",
    "packages/api/src/task-history-protocol.ts",
    "packages/api/src/task-change-protocol.ts",
    "packages/api/src/hunt-artifact-protocol.ts",
    "packages/api/src/mcp-protocol.ts",
    "packages/core/src/model/request-log.ts",
    "packages/api/src/session-usage-protocol.ts",
    "packages/api/src/history-attachment-protocol.ts",
    "packages/api/src/approval-notice-protocol.ts",
    "packages/api/src/task-plan-protocol.ts",
    "packages/api/src/session-plan-protocol.ts",
    "packages/api/src/task-observe-protocol.ts",
    "packages/api/src/hook-diagnostic-protocol.ts",
    "packages/api/src/workspace-diff-protocol.ts",
    "packages/api/src/model-discovery-protocol.ts",
    "packages/core/src/context/file-suggestion-schema.ts",
    "packages/core/src/model/types.ts",
    "packages/core/src/model/model-endpoint.ts",
    "packages/core/src/context/memory-usage-schema.ts",
    "packages/core/src/sandbox/command-rule-schema.ts",
    "packages/core/src/context/task-history-schema.ts",
    "packages/core/src/context/task-change-schema.ts",
    "packages/core/src/context/history-attachment-schema.ts",
    "packages/core/src/context/workspace-diff-schema.ts",
  ];
  const files = new Map(
    sourcePaths.map((source) => [
      source.replace(/^packages\/(cli|api|core)\/src\/(.*)\.tsx?$/, "$1/$2"),
      new URL(source, repo).href,
    ]),
  );
  const allowed = new Set(files.values());
  const publicSources = new Map([
    ["@codant/api/session-model-client", "api/session-model-client"],
    ["@codant/api/model-capacity-protocol", "api/model-capacity-protocol"],
    ["@codant/api/protocol", "api/protocol"],
    ["@codant/api/daily-input-protocol", "api/daily-input-protocol"],
    ["@codant/api/session-image-client", "api/session-image-client"],
    ["@codant/api/network-client", "api/network-client"],
    ["@codant/api/workspace-diff-stats", "api/workspace-diff-stats"],
    ["@codant/core/file-attachment", "core/context/file-attachment-schema"],
    ["@codant/api/framing", "api/framing"],
    ["@codant/api/session-input-protocol", "api/session-input-protocol"],
    ["@codant/api/session-queue-protocol", "api/session-queue-protocol"],
    ["@codant/api/session-queue-client", "api/session-queue-client"],
    ["@codant/api/mcp-client", "api/mcp-client"],
    ["@codant/core/session-model/schema", "core/context/session-model-selection-schema"],
    ["@codant/core/desktop/grant-schema", "core/desktop/grant-schema"],
    ["@codant/core/model-request-log", "core/model/request-log"],
    ["@codant/core/file-suggestion", "core/context/file-suggestion-schema"],
    ["@codant/core/memory-usage", "core/context/memory-usage-schema"],
    ["@codant/core/command-rules/schema", "core/sandbox/command-rule-schema"],
    ["@codant/core/task-history", "core/context/task-history-schema"],
    ["@codant/core/task-change", "core/context/task-change-schema"],
    ["@codant/core/history-attachment", "core/context/history-attachment-schema"],
    ["@codant/core/workspace-diff", "core/context/workspace-diff-schema"],
  ]);
  const externals = new Map([
    ["react", pathToFileURL(cliRequire.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(cliRequire.resolve("react/jsx-runtime")).href],
    ["ink", pathToFileURL(cliRequire.resolve("ink")).href],
    ["string-width", pathToFileURL(cliRequire.resolve("string-width")).href],
    [
      "zod",
      new URL(
        "index.js",
        packageRoots.find((root) => root.endsWith("/zod/")),
      ).href,
    ],
  ]);
  const sourceKey = "codant.ddd17.swarm-sync-fixture";
  const virtual = new Map([
    [
      "codant:ddd17-client",
      "const f=globalThis[Symbol.for(" +
        JSON.stringify(sourceKey) +
        ")];export const TuiDaemonClient=f.Client;export const TuiRpcError=f.RpcError;",
    ],
    [
      "codant:ddd17-fs",
      "const f=globalThis[Symbol.for(" +
        JSON.stringify(sourceKey) +
        ")];export function existsSync(){return f.deny('fs','existsSync');}export function readFileSync(){return f.deny('fs','readFileSync');}export function readFile(){return f.deny('fs','readFile');}export function writeFile(){return f.deny('fs','writeFile');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    [
      "codant:ddd17-crypto",
      "export function randomUUID(){return globalThis[Symbol.for(" +
        JSON.stringify(sourceKey) +
        ")].deny('native','product randomUUID');}export const createHash=globalThis[Symbol.for(" +
        JSON.stringify(sourceKey) +
        ")].createHash;",
    ],
    [
      "codant:ddd17-terminal",
      "export default function(){return globalThis[Symbol.for(" +
        JSON.stringify(sourceKey) +
        ")].deny('terminal','terminal-size');}",
    ],
    [
      "codant:ddd17-tty",
      "export default {isatty(){return false;}};export function isatty(){return false;}",
    ],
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
  const forbidden = new Set([
    "net",
    "tls",
    "http",
    "https",
    "child_process",
    "sqlite",
    "koffi",
    "ws",
    "react-devtools-core",
  ]);
  const rootSource = readFileSync(new URL("root.tsx", tui), "utf8");
  const screenSource = readFileSync(new URL("root-screen.ts", tui), "utf8");
  assert.match(rootSource, /\buseRootScreen\s*\(\s*\{\s*copy,\s*daemonHook,/);
  assert.match(screenSource, /swarm:\s*daemonHook\.swarm\s*,/);
  assert.doesNotMatch(screenSource, /swarm:\s*daemonHook\.swarm\.loaded\s*\?/);
  const snapshot = (seq, changes = {}) => ({
    seq,
    ants: [
      {
        id: "queen-real",
        caste: "queen",
        status: "idle",
        depth: 0,
        agentPath: "/queen",
        spawnedAt: NOW - 240000,
        lastActiveAt: NOW - 60000,
      },
    ],
    tasks: [
      {
        id: "task-real",
        title: "真实任务标题",
        status: "running",
        claimedBy: "worker-real",
      },
    ],
    pheromones: [{ taskId: "task-real", type: "trail", effective: 12.5, count: 3 }],
    ...changes,
  });
  let frameRoot;
  try {
    Object.assign(process.env, {
      DEV: "false",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      NODE_ENV: "production",
    });
    Object.defineProperty(globalThis, KEY, {
      configurable: true,
      value: { Client, RpcError, deny, createHash, own, retained, contexts, current: () => active },
    });
    Object.defineProperty(Date, "now", { ...oldNow, value: () => NOW });
    for (const [owner, name, descriptor] of hostPorts)
      Object.defineProperty(owner, name, {
        ...descriptor,
        // Yoga 3.2.1 selects its embedded Base64 WASM path when fetch is absent.
        value: name === "fetch" ? undefined : () => deny("native", name),
      });
    for (const name of tsMethods.keys()) ts.sys[name] = () => deny("compiler", name);
    const schedule = (kind, fn, delay = 0, ...args) => {
      assert.equal(typeof fn, "function");
      assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 30000 && timers.size < 8);
      const timer = {
        kind,
        fn,
        delay,
        args,
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      };
      timers.set(timer, timer);
      return timer;
    };
    for (const kind of ["Timeout", "Interval"]) {
      Object.defineProperty(globalThis, "set" + kind, {
        ...oldTimers.get("set" + kind),
        value: (...args) => schedule(kind, ...args),
      });
      Object.defineProperty(globalThis, "clear" + kind, {
        ...oldTimers.get("clear" + kind),
        value: (timer) => {
          if (timer !== undefined && timer !== null) {
            assert.ok(timers.has(timer), "Only owned timers may be cleared");
            timers.delete(timer);
          }
        },
      });
    }
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        const parent = context.parentURL ?? "";
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (externals.has(specifier) && !inRuntime(parent))
          return { url: externals.get(specifier), shortCircuit: true };
        if (allowed.has(parent)) {
          if (specifier === "./connection.js")
            return { url: "codant:ddd17-client", shortCircuit: true };
          if (specifier === "node:crypto")
            return { url: "codant:ddd17-crypto", shortCircuit: true };
          if (specifier === "node:path") return nextResolve(specifier, context);
          if (publicSources.has(specifier))
            return { url: files.get(publicSources.get(specifier)), shortCircuit: true };
          if (specifier.startsWith(".") && specifier.endsWith(".js")) {
            const base = new URL(specifier, parent).href.slice(0, -3);
            for (const suffix of [".ts", ".tsx"])
              if (allowed.has(base + suffix)) return { url: base + suffix, shortCircuit: true };
          }
          return deny("imports", "product: " + specifier);
        }
        if (inRuntime(parent)) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:ddd17-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:ddd17-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:ddd17-terminal", shortCircuit: true };
          if (forbidden.has(builtin)) return deny("native", "runtime import: " + specifier);
          if (pureBuiltins.has(builtin)) return nextResolve(specifier, context);
          const resolved = nextResolve(specifier, context);
          if (!inRuntime(resolved.url)) return deny("imports", "runtime escape: " + resolved.url);
          return resolved;
        }
        const resolved = nextResolve(specifier, context);
        if (resolved.url.startsWith(tui) && !allowed.has(resolved.url))
          return deny("imports", "unreviewed TUI source");
        return resolved;
      },
      load(url, context, nextLoad) {
        if (virtual.has(url))
          return {
            format: "module",
            source: virtual.get(url),
            shortCircuit: true,
          };
        if (allowed.has(url)) {
          let source = readFileSync(new URL(url), "utf8");
          const bridge = "globalThis[Symbol.for(" + JSON.stringify(sourceKey) + ")]";
          if (url === files.get("cli/tui/daemon-bootstrap")) {
            source = source.replace(
              "export async function bootstrapDaemon(",
              "async function actualBootstrapDaemon(",
            );
            source +=
              "\nexport function bootstrapDaemon(...args) { return " +
              bridge +
              ".own(actualBootstrapDaemon(...args), 'bootstrap', args[0].client.context); }\n";
          }
          if (url === files.get("cli/tui/useDaemon")) {
            source = source.replace("export function useDaemon(", "function actualUseDaemon(");
            source +=
              "\nexport function useDaemon(...args) { const f=" +
              bridge +
              ";const ctx=f.current();const hook=actualUseDaemon(...args);return {...hook,refreshSwarm:(...values)=>f.own(hook.refreshSwarm(...values),'refreshSwarm',ctx)}; }\n";
          }
          const result = ts.transpileModule(source, {
            fileName: fileURLToPath(url),
            reportDiagnostics: true,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          assert.ok(
            !result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error),
          );
          return {
            format: "module",
            source: result.outputText,
            shortCircuit: true,
          };
        }
        if (url.includes("/node_modules/") && !inRuntime(url))
          return deny("imports", "unlocked rendering module");
        return nextLoad(url, context);
      },
    });
    const { createElement } = await import("react");
    const { render, renderToString } = await import("ink");
    const { default: stringWidth } = await import("string-width");
    const { useDaemon } = await import("../../packages/cli/src/tui/useDaemon.ts");
    const { TuiView, fitScreenModel, draftTextWidth } =
      await import("../../packages/cli/src/tui/view.tsx");
    const { computeLayout } = await import("../../packages/cli/src/tui/layout.ts");
    const { Composer } = await import("../../packages/cli/src/tui/composer.ts");
    frameRoot = await mkdtemp(
      join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-ddd17-swarm-frames-"),
    );
    t.diagnostic("Preserved dedicated frames: " + frameRoot);
    async function mounted(body) {
      const ctx = {
        clients: [],
        calls: [],
        requests: [],
        operations: [],
        events: [],
        chunks: [],
        errors: [],
        endpoint: "fixture-A",
        columns: 120,
        closed: false,
      };
      if (unexpected !== undefined) throw unexpected;
      contexts.add(ctx);
      active = ctx;
      ctx.expected = new Map();
      ctx.controls = new Map();
      ctx.streams = [];
      ctx.streamFailures = [];
      ctx.businessConfirmed = false;
      const input = Object.assign(new PassThrough(), {
        isTTY: false,
        setRawMode() {
          return deny("rawInput", "setRawMode");
        },
      });
      const memoryStream = (chunks) =>
        Object.assign(
          new Writable({
            write(chunk, _encoding, done) {
              chunks.push(String(chunk));
              done();
            },
          }),
          { columns: 120, rows: 40, isTTY: false },
        );
      const output = memoryStream(ctx.chunks),
        stderr = memoryStream(ctx.errors);
      const composer = new Composer("");
      function Harness() {
        ctx.controller = useDaemon((event) => ctx.events.push(event), ctx.endpoint);
        const layout = computeLayout({
          columns: ctx.columns,
          rows: 40,
          hasMessages: true,
        });
        const width = draftTextWidth(layout.usableColumns);
        ctx.props = {
          layout,
          ascii: true,
          accent: undefined,
          brandFrame: 0,
          cwd: "fixture",
          version: "fixture",
          probe: { status: "ok", instanceId: "fixture" },
          daemon: ctx.controller.state,
          messages: [{ id: 1, kind: "user", text: "群体同步验证", at: new Date(NOW) }],
          messageScroll: 0,
          draftLines: composer.visualLines(width).map((line) => ({ text: line.clusters.join("") })),
          cursorVisual: composer.cursorVisual(width),
          pasteMode: false,
          mentionPanel: undefined,
          approval: undefined,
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
          swarmOpen: true,
          swarm: ctx.controller.swarm,
          swarmCursor: 0,
          swarmView: "main",
          swarmGroup: "caste",
          exitConfirm: false,
          screenReader: false,
        };
        ctx.model = fitScreenModel(ctx.props);
        return createElement(TuiView, { model: ctx.model, accent: undefined });
      }
      let app, exited, closing;
      const watchClose = (stream) => {
        const record = { stream, closed: false };
        record.original = own(
          new Promise((resolve) => {
            stream.once("close", () => {
              record.closed = true;
              resolve();
            });
          }),
          "stdio first close",
          ctx,
          true,
        );
        stream.on("error", (reason) => ctx.streamFailures.push(reason));
        ctx.streams.push(record);
      };
      for (const stream of [input, output, stderr]) watchClose(stream);
      const flush = async () => {
        const original = own(app.waitUntilRenderFlush(), "ink-render", ctx);
        await own(bounded(original), "bounded render", ctx);
        await own(tick(), "render tick", ctx);
      };
      ctx.until = async (predicate, label) => {
        for (let step = 0; step < 32; step++) {
          if (predicate()) return;
          await flush();
        }
        assert.fail("Unreached fixture state: " + label);
      };
      ctx.request = async (method, index, client = ctx.clients[0]) => {
        await ctx.until(
          () =>
            ctx.requests.filter((call) => call.client === client && call.method === method).length >
            index,
          method + " #" + index,
        );
        return ctx.requests.filter((call) => call.client === client && call.method === method)[
          index
        ];
      };
      ctx.count = (method, client = ctx.clients[0]) =>
        ctx.requests.filter((call) => call.client === client && call.method === method).length;
      ctx.track = (operation) => {
        ctx.operations.push(operation);
        return own(operation, "tracked public operation", ctx);
      };
      ctx.ready = async (seq = 10, value = snapshot(seq), client = ctx.clients[0]) => {
        (await ctx.request("swarm/snapshot", 0, client)).resolve(value);
        const subscription = await ctx.request("swarm/subscribe", 0, client);
        assert.equal(subscription.params.fromSeq, seq);
        subscription.resolve({ subscribed: true, fromSeq: seq, replay: [] });
        await ctx.until(
          () => ctx.controller.swarm.loaded && ctx.controller.swarm.phase === undefined,
          "initial ready",
        );
      };
      ctx.quiet = async () => {
        const before = ctx.requests.length;
        for (let step = 0; step < 4; step++) await flush();
        assert.equal(ctx.requests.length, before);
      };
      ctx.frame = async (name, expected, columns = ctx.columns) => {
        ctx.columns = columns;
        output.columns = columns;
        app.rerender(createElement(Harness));
        await flush();
        const frame = renderToString(
          createElement(TuiView, { model: ctx.model, accent: undefined }),
          { columns },
        );
        const visible = frame.replace(/\s+/g, "");
        assert.ok(
          frame.trim() && ctx.chunks.join("").trim(),
          "Mounted Ink must emit a complete frame",
        );
        for (const text of expected)
          assert.ok(visible.includes(text.replace(/\s+/g, "")), "Frame missing: " + text);
        assert.ok(/^[a-z0-9-]+$/.test(name));
        const path = join(frameRoot, name + ".txt"),
          rel = relative(frameRoot, path);
        assert.ok(rel && !rel.startsWith("..") && !rel.includes(":"));
        await own(writeFile(path, frame, { flag: "wx" }), "frame write", ctx);
        return frame;
      };
      ctx.allowTransportClose = (call, operation, kind) => {
        assert.ok(kind === "replacement" || kind === "unmount");
        assert.equal(call.method, "swarm/snapshot");
        assert.equal(call.settled, false);
        assert.equal(ctx.controls.has(call), false);
        assert.equal(
          [...ctx.controls.values()].some((value) => value.kind === kind),
          false,
        );
        assert.ok(ctx.jobs.has(operation));
        const cause = new Error("Controlled RAM " + kind + " transport closed");
        const control = { call, operation, kind, cause, consumed: false };
        ctx.controls.set(call, control);
        return control;
      };
      const checkWork = (beforeClose = false) => {
        assert.equal(ctx.streamFailures.length, 0);
        const unmount = [...ctx.controls.values()].find((control) => control.kind === "unmount");
        const controlled = new Set(
          [...ctx.controls.values()].flatMap((control) => [
            control.call.promise,
            control.operation,
          ]),
        );
        for (const job of ctx.jobs.values()) {
          if (beforeClose && job.lifecycle) continue;
          if (
            beforeClose &&
            unmount &&
            (controlled.has(job.original) ||
              controlled.has(job.parent) ||
              job.label === "original nested body" ||
              ctx.jobs.get(job.parent)?.label === "original nested body")
          )
            continue;
          assert.equal(job.settled, true, "Original unconfirmed " + job.label);
          if (job.failure !== undefined) {
            const call = ctx.calls.find((value) => value.promise === job.original);
            const control = call && ctx.controls.get(call);
            if (control?.consumed) assert.equal(job.failure.reason, control.cause);
            else {
              assert.equal(
                ctx.expected.has(job.original),
                true,
                "Original unacknowledged " + job.label,
              );
              assert.equal(ctx.expected.get(job.original), job.failure.reason);
            }
          }
        }
        for (const call of ctx.requests)
          if (!call.settled) {
            const control = ctx.controls.get(call);
            assert.ok(beforeClose && control?.kind === "unmount", "Unplanned pending original RPC");
          }
        assert.equal(timers.size, 0, "No business or Ink timer may be swept by cleanup");
        assert.deepEqual(audit, {
          fs: 0,
          native: 0,
          imports: 0,
          compiler: 0,
          rpc: 0,
          terminal: 0,
          rawInput: 0,
        });
      };
      const acknowledge = () => {
        assert.equal(ctx.businessConfirmed, true);
        for (const call of ctx.requests)
          if (call.failure !== undefined) {
            const job = ctx.jobs.get(call.promise),
              control = ctx.controls.get(call);
            assert.ok(job?.settled);
            assert.equal(job.failure?.reason, call.failure.reason);
            if (control) {
              assert.equal(control.consumed, true);
              assert.equal(call.failure.reason, control.cause);
            }
            ctx.expected.set(call.promise, call.failure.reason);
          }
      };
      ctx.close = () => {
        if (closing) return closing;
        closing = own(
          (async () => {
            await undefined;
            const unmount = [...ctx.controls.values()].find(
              (control) => control.kind === "unmount",
            );
            assert.ok(
              ctx.businessConfirmed || unmount,
              "Body failure cannot trigger recovery-close",
            );
            checkWork(true);
            const before = ctx.requests.length;
            app.unmount(); // Actual effect cleanup invokes only each original client's disconnect.
            await own(
              Promise.all(ctx.clients.map((client) => client.closed)),
              "RAM transport closes",
              ctx,
            );
            await own(bounded(exited), "bounded Ink exit", ctx);
            await own(tick(), "close tick", ctx);
            await undefined;
            assert.equal(ctx.requests.length, before, "No request may start after unmount");
            assert.ok(ctx.requests.every((call) => call.settled));
            assert.ok(
              ctx.clients.every(
                (client) => client.disconnected && !client.connected && client.listeners.size === 0,
              ),
            );
            assert.equal(ctx.errors.join(""), "");
            assert.equal(timers.size, 0);
            for (const record of ctx.streams) record.stream.destroy();
            await own(
              Promise.all(ctx.streams.map((record) => record.original)),
              "stdio closes",
              ctx,
            );
            assert.ok(ctx.streams.every((record) => record.closed && record.stream.closed));
            assert.equal(ctx.streamFailures.length, 0);
            ctx.closed = true;
          })(),
          "fixture close",
          ctx,
          true,
        );
        return closing;
      };
      try {
        app = render(createElement(Harness), {
          stdin: input,
          stdout: output,
          stderr,
          debug: true,
          interactive: false,
          patchConsole: false,
          exitOnCtrlC: false,
          alternateScreen: false,
          kittyKeyboard: { mode: "disabled" },
          isScreenReaderEnabled: false,
          concurrent: false,
        });
        exited = own(app.waitUntilExit(), "Ink first exit", ctx, true);
        await ctx.until(
          () => ctx.clients.length === 1 && ctx.controller && ctx.count("swarm/snapshot") === 1,
          "actual bootstrap starts swarm",
        );
        await own(body(ctx), "original nested body", ctx);
        await undefined;
        ctx.businessConfirmed = true;
        acknowledge();
        if (!ctx.closed) await ctx.close();
        await undefined;
        checkWork();
        for (const [call, control] of ctx.controls) {
          assert.equal(control.consumed, true);
          assert.equal(ctx.expected.get(call.promise), control.cause);
        }
        contexts.delete(ctx);
        active = undefined;
      } catch (cause) {
        unexpected ??= cause;
        retained.add({
          ctx,
          app,
          exited,
          closing,
          cause,
          timers: new Map(timers),
          audit: { ...audit },
        });
        throw cause;
      }
    }

    await t.test(
      "startup snapshot and replay preserve authoritative tasks/count and deduplicate activity",
      () =>
        mounted(async (ctx) => {
          const client = ctx.clients[0];
          assert.equal(ctx.count("swarm/subscribe"), 0);
          await ctx.until(
            () => ctx.controller.state.sessionId === "fixture-session",
            "bootstrap remains nonblocking",
          );
          await ctx.frame("01-loading", ["正在读取蚁群快照"]);
          (await ctx.request("swarm/snapshot", 0)).resolve(snapshot(10));
          const subscription = await ctx.request("swarm/subscribe", 0);
          assert.equal(subscription.params.fromSeq, 10);
          const spawn = {
            seq: 11,
            type: "ant/spawned",
            antId: "worker-child",
            caste: "worker",
            depth: 1,
            agentPath: "/queen/worker-child",
          };
          const completion = {
            seq: 12,
            type: "task/status",
            taskId: "task-real",
            status: "completed",
          };
          client.emit("swarmEvent", completion);
          client.emit("swarmEvent", spawn);
          client.emit("swarmEvent", spawn);
          subscription.resolve({
            subscribed: true,
            fromSeq: 10,
            replay: [completion, spawn, completion],
          });
          const completed = snapshot(12, {
            tasks: [{ id: "task-real", title: "真实任务标题", status: "completed" }],
            pheromones: [{ taskId: "task-real", type: "trail", effective: 5, count: 2 }],
          });
          (await ctx.request("swarm/snapshot", 1)).resolve(completed);
          await ctx.until(
            () => ctx.controller.swarm.seq === 12 && ctx.controller.swarm.phase === undefined,
            "replay authoritative read",
          );
          assert.deepEqual(ctx.controller.swarm, {
            ...completed,
            loaded: true,
            phase: undefined,
            error: undefined,
          });
          assert.deepEqual(ctx.events[0], { kind: "session-cleared", preserveDraft: true });
          assert.deepEqual(ctx.events[1], {
            kind: "plan-update",
            key: JSON.stringify(["session", "fixture-session", "notice"]),
            text: "🗒 计划来源尚未确认\n当前RAM peer未提供计划查询",
          });
          assert.deepEqual(
            ctx.events.slice(2).map((event) => {
              assert.equal(event.kind, "system");
              return event.text;
            }),
            [
              "已登记 worker-child（worker · 深度1；任务派发状态见 /ants）",
              "▸ 任务完成：task-real\n查看：/ants task-real",
            ],
          );
          await ctx.frame("02-ready", [
            "最近一次读取快照",
            "真实任务标题",
            "completed",
            "queen-real",
            "trail",
          ]);
          const before = ctx.events.length;
          client.emit("swarmEvent", completion);
          client.emit("swarmEvent", spawn);
          await ctx.quiet();
          assert.equal(ctx.events.length, before);
          // reason is legitimately optional for ant/removed.
          client.emit("swarmEvent", {
            seq: 13,
            type: "ant/removed",
            antId: "worker-child",
          });
          (await ctx.request("swarm/snapshot", 2)).resolve(
            snapshot(13, { tasks: completed.tasks }),
          );
          await ctx.until(
            () => ctx.controller.swarm.seq === 13 && ctx.controller.swarm.phase === undefined,
            "optional removed reason accepted",
          );
          assert.equal(ctx.controller.swarm.tasks[0].title, "真实任务标题");
          assert.equal(ctx.controller.swarm.tasks[0].claimedBy, undefined);
        }),
    );

    await t.test(
      "bus dirtiness coalesces same-seq reads and bounded replay gaps do not roll facts back",
      async () => {
        await mounted(async (ctx) => {
          await ctx.ready(20);
          const client = ctx.clients[0];
          client.emit("busEvent", { kind: "task/submitted" });
          const read = await ctx.request("swarm/snapshot", 1);
          for (const kind of [
            "lease/released",
            "signal/resolved",
            "task/statusChanged",
            "lease/claimed",
          ])
            client.emit("busEvent", { kind });
          assert.equal(ctx.count("swarm/snapshot"), 2);
          const facts = snapshot(20, {
            tasks: [{ id: "task-real", title: "同游标的新标题", status: "queued" }],
            pheromones: [{ taskId: "task-real", type: "trail", effective: 0, count: 0 }],
          });
          read.resolve(facts);
          (await ctx.request("swarm/snapshot", 2)).resolve(facts);
          await ctx.until(
            () =>
              ctx.controller.swarm.phase === undefined &&
              ctx.controller.swarm.tasks[0]?.title === "同游标的新标题",
            "same-seq facts updated",
          );
          assert.equal(ctx.controller.swarm.pheromones[0].count, 0);
          assert.equal(ctx.controller.swarm.tasks[0].claimedBy, undefined);
          await ctx.quiet();
          client.emit("busEvent", { kind: undefined });
          client.emit("busEvent", { kind: "signal/deposited" });
          await ctx.quiet();
          client.emit("swarmEvent", {
            seq: 25,
            type: "task/status",
            taskId: "task-real",
            status: "completed",
          });
          (await ctx.request("swarm/snapshot", 3)).resolve(snapshot(19));
          await ctx.until(() => ctx.controller.swarm.phase === "failed", "old snapshot refused");
          assert.equal(ctx.controller.swarm.seq, 20);
          assert.equal(ctx.controller.swarm.tasks[0].title, "同游标的新标题");
          const retry = ctx.track(ctx.controller.refreshSwarm());
          (await ctx.request("swarm/snapshot", 4)).resolve(snapshot(25));
          await retry;
          await ctx.until(
            () => ctx.controller.swarm.seq === 25 && ctx.controller.swarm.phase === undefined,
            "manual recovery",
          );
          client.connected = false;
          client.emit("stateChange", "reconnecting");
          client.connected = true;
          client.emit("reconnected", {
            previousInstanceId: "same",
            instanceId: "same",
          });
          (await ctx.request("swarm/snapshot", 5)).resolve(snapshot(30));
          const resubscribe = await ctx.request("swarm/subscribe", 1);
          assert.equal(resubscribe.params.fromSeq, 25);
          resubscribe.resolve({ subscribed: true, fromSeq: 25, replay: null });
          (await ctx.request("swarm/snapshot", 6)).resolve(snapshot(30));
          await ctx.until(
            () => ctx.controller.swarm.seq === 30 && ctx.controller.swarm.phase === undefined,
            "null replay rereads current facts",
          );
          assert.equal(
            ctx.events.filter(
              (event) => "text" in event && event.text.includes("部分蚁群活动未补回"),
            ).length,
            2,
          );
          await ctx.quiet();
        });
        await mounted(async (ctx) => {
          (await ctx.request("swarm/snapshot", 0)).resolve(snapshot(0));
          const subscription = await ctx.request("swarm/subscribe", 0);
          const client = ctx.clients[0];
          client.emit("swarmEvent", {
            seq: 1,
            type: "ant/spawned",
            antId: "overflow-dropped",
            caste: "worker",
            depth: 1,
            agentPath: "/dropped",
          });
          for (let seq = 2; seq <= 1025; seq++)
            client.emit("swarmEvent", {
              seq,
              type: "ant/status",
              antId: "queen-real",
              status: "idle",
            });
          subscription.resolve({ subscribed: true, fromSeq: 0, replay: [] });
          (await ctx.request("swarm/snapshot", 1)).resolve(snapshot(1025));
          await ctx.until(
            () => ctx.controller.swarm.seq === 1025 && ctx.controller.swarm.phase === undefined,
            "bounded live buffer current facts",
          );
          assert.equal(
            ctx.events.filter(
              (event) => "text" in event && event.text.includes("部分蚁群活动未补回"),
            ).length,
            1,
          );
          assert.ok(
            !ctx.events.some((event) => "text" in event && event.text.includes("overflow-dropped")),
          );
          assert.equal(ctx.count("swarm/snapshot"), 2);
          await ctx.quiet();
        });
      },
    );

    await t.test(
      "same-client reconnect epochs, new instance zero and old public callbacks are isolated",
      () =>
        mounted(async (ctx) => {
          await ctx.ready(70);
          const client = ctx.clients[0],
            staleRefresh = ctx.controller.refreshSwarm;
          const oldRead = ctx.track(ctx.controller.refreshSwarm());
          const pending = await ctx.request("swarm/snapshot", 1);
          client.connected = false;
          client.emit("stateChange", "reconnecting");
          await ctx.until(
            () => ctx.controller.swarm.phase === "disconnected" && !ctx.controller.swarm.loaded,
            "disconnect invalidates facts",
          );
          client.connected = true;
          client.emit("reconnected", {
            previousInstanceId: "A",
            instanceId: "A",
          });
          (await ctx.request("swarm/snapshot", 2)).resolve(snapshot(73));
          const subscription = await ctx.request("swarm/subscribe", 1);
          assert.equal(subscription.params.fromSeq, 70);
          subscription.resolve({
            subscribed: true,
            fromSeq: 70,
            replay: [
              {
                seq: 71,
                type: "ant/status",
                antId: "queen-real",
                status: "interrupted",
              },
              {
                seq: 72,
                type: "task/status",
                taskId: "task-real",
                status: "failed",
              },
              { seq: 73, type: "ant/removed", antId: "old-ant" },
            ],
          });
          (await ctx.request("swarm/snapshot", 3)).resolve(snapshot(73));
          await ctx.until(
            () => ctx.controller.swarm.phase === undefined && ctx.controller.swarm.seq === 73,
            "same-instance replay restored",
          );
          pending.resolve(
            snapshot(999, {
              tasks: [{ id: "stale", title: "旧连接污染", status: "failed" }],
            }),
          );
          await oldRead;
          await staleRefresh();
          await ctx.quiet();
          assert.equal(ctx.controller.swarm.seq, 73);
          assert.equal(ctx.count("swarm/snapshot"), 4);
          assert.ok(ctx.events.some((event) => event.text === "已中断 queen-real"));
          assert.ok(ctx.events.every((event) => !/urgent|alarm 广播/.test(event.text)));
          client.connected = false;
          client.emit("stateChange", "reconnecting");
          client.connected = true;
          client.emit("reconnected", {
            previousInstanceId: "A",
            instanceId: "B",
          });
          (await ctx.request("swarm/snapshot", 4)).resolve(snapshot(0));
          const freshSubscription = await ctx.request("swarm/subscribe", 2);
          assert.equal(freshSubscription.params.fromSeq, 0);
          freshSubscription.resolve({
            subscribed: true,
            fromSeq: 0,
            replay: [],
          });
          await ctx.until(
            () => ctx.controller.swarm.seq === 0 && ctx.controller.swarm.phase === undefined,
            "new daemon zero accepted",
          );
          const oldCallback = ctx.controller.refreshSwarm,
            oldWire = client.listeners.get("swarmEvent")[0];
          const replacedRead = ctx.track(ctx.controller.refreshSwarm());
          const replaced = await ctx.request("swarm/snapshot", 5);
          const replacementControl = ctx.allowTransportClose(replaced, replacedRead, "replacement");
          ctx.endpoint = "fixture-B";
          ctx.columns = 120;
          // Rerender via the actual mounted harness, retaining useDaemon's effect ownership.
          await ctx.frame("03-replacement-loading", ["正在读取蚁群快照"]);
          await ctx.until(() => ctx.clients.length === 2, "replacement client");
          const replacement = ctx.clients[1];
          await ctx.ready(
            0,
            snapshot(0, {
              tasks: [{ id: "current", title: "当前连接事实", status: "queued" }],
            }),
            replacement,
          );
          replaced.resolve(
            snapshot(1000, {
              tasks: [{ id: "stale", title: "旧连接污染", status: "failed" }],
            }),
          );
          await replacedRead;
          assert.equal(replaced.failure.reason, replacementControl.cause);
          assert.equal(replacementControl.consumed, true);
          assert.equal(replaced.ignored.length, 1);
          assert.equal(replaced.ignored[0].envelope, replaced.envelope);
          assert.equal(replaced.ignored[0].value.seq, 1000);
          const before = ctx.requests.length;
          await oldCallback();
          oldWire({
            seq: 1001,
            type: "ant/spawned",
            antId: "old-callback",
            caste: "worker",
            depth: 1,
            agentPath: "/old",
          });
          await ctx.quiet();
          assert.equal(ctx.requests.length, before);
          assert.equal(ctx.controller.swarm.tasks[0].title, "当前连接事实");
          assert.ok(
            !ctx.events.some((event) => "text" in event && event.text.includes("old-callback")),
          );
          const afterUnmount = ctx.controller.refreshSwarm;
          const unmountRead = ctx.track(ctx.controller.refreshSwarm());
          const unmountCall = await ctx.request("swarm/snapshot", 1, replacement);
          const unmountControl = ctx.allowTransportClose(unmountCall, unmountRead, "unmount");
          await ctx.close();
          await unmountRead;
          assert.equal(unmountCall.failure.reason, unmountControl.cause);
          assert.equal(unmountControl.consumed, true);
          unmountCall.resolve(snapshot(2000));
          assert.equal(unmountCall.ignored.length, 1);
          assert.equal(unmountCall.ignored[0].envelope, unmountCall.envelope);
          assert.equal(unmountCall.ignored[0].value.seq, 2000);
          await afterUnmount();
          assert.equal(ctx.requests.length, before + 1);
        }),
    );

    await t.test(
      "honest startup/refresh failures, invalid replies, unsupported and empty render distinctly",
      async () => {
        await mounted(async (ctx) => {
          await ctx.until(
            () => ctx.controller.state.sessionId === "fixture-session",
            "session starts while swarm pending",
          );
          (await ctx.request("swarm/snapshot", 0)).reject(new RpcError(-32000, "读取失败示例"));
          await ctx.until(() => ctx.controller.swarm.phase === "failed", "startup failure visible");
          assert.equal(ctx.controller.state.sessionId, "fixture-session");
          assert.equal(ctx.controller.swarm.loaded, false);
          assert.equal(ctx.count("swarm/subscribe"), 0);
          await ctx.quiet();
          await ctx.frame("04-startup-failed", ["读取失败", "r 重试", "读取失败示例"]);
        });
        await mounted(async (ctx) => {
          // Keep rows short here: long-row navigation is the separate S2 slice.
          await ctx.ready(7, snapshot(7, { ants: [{ ...snapshot(7).ants[0], id: "q" }] }));
          const client = ctx.clients[0];
          const retry = ctx.track(ctx.controller.refreshSwarm());
          (await ctx.request("swarm/snapshot", 1)).reject(new Error("长错误原因".repeat(300)));
          await retry;
          await ctx.until(() => ctx.controller.swarm.phase === "failed", "last snapshot retained");
          assert.equal(ctx.controller.swarm.loaded, true);
          assert.equal(ctx.controller.swarm.tasks[0].title, "真实任务标题");
          const frame = await ctx.frame(
            "05-narrow-failed",
            ["读取失败", "r 重试", "以下为上次成功快照"],
            40,
          );
          assert.ok(frame.split("\n").every((line) => stringWidth(line) <= 40));
          assert.ok(frame.split("\n").length <= 39);
          client.emit("swarmEvent", {
            seq: 8,
            type: "ant/status",
            antId: "queen-real",
            status: "idle",
          });
          client.emit("busEvent", { kind: "signal/resolved" });
          await ctx.quiet();
          assert.equal(ctx.count("swarm/snapshot"), 2);
          const recovery = ctx.track(ctx.controller.refreshSwarm());
          (await ctx.request("swarm/snapshot", 2)).resolve(snapshot(8));
          await recovery;
          await ctx.until(
            () => ctx.controller.swarm.phase === undefined,
            "r recovers failed owner",
          );
          const invalid = [
            snapshot(8, { ants: [{ ...snapshot(8).ants[0], status: {} }] }),
            snapshot(8, { tasks: [{ id: "t", title: {}, status: "queued" }] }),
            snapshot(8, {
              pheromones: [{ taskId: "task-real", type: "trail", effective: 0, count: -1 }],
            }),
          ];
          for (let index = 0; index < invalid.length; index++) {
            const read = ctx.track(ctx.controller.refreshSwarm());
            (await ctx.request("swarm/snapshot", 3 + index)).resolve(invalid[index]);
            await read;
            await ctx.until(
              () => ctx.controller.swarm.phase === "failed",
              "invalid snapshot refused",
            );
            assert.equal(ctx.controller.swarm.seq, 8);
            assert.equal(ctx.controller.swarm.tasks[0].title, "真实任务标题");
            await ctx.quiet();
          }
        });
        for (const reply of [
          { subscribed: false, fromSeq: 0, replay: [] },
          {
            subscribed: true,
            fromSeq: 0,
            replay: [{ seq: 1, type: "unknown" }],
          },
        ])
          await mounted(async (ctx) => {
            (await ctx.request("swarm/snapshot", 0)).resolve(snapshot(0));
            (await ctx.request("swarm/subscribe", 0)).resolve(reply);
            await ctx.until(
              () => ctx.controller.swarm.phase === "failed",
              "invalid subscription/replay refused",
            );
            assert.equal(ctx.count("swarm/snapshot"), 1);
            await ctx.quiet();
          });
        await mounted(async (ctx) => {
          (await ctx.request("swarm/snapshot", 0)).reject(new RpcError(-32601, "Method not found"));
          await ctx.until(
            () => ctx.controller.swarm.phase === "unsupported",
            "legacy is not empty",
          );
          assert.equal(ctx.controller.swarm.loaded, false);
          await ctx.frame("06-unsupported", ["当前 daemon 不支持蚁群面板", "r 重试"]);
          await ctx.quiet();
        });
        await mounted(async (ctx) => {
          await ctx.ready(0, snapshot(0, { ants: [], tasks: [], pheromones: [] }));
          await ctx.frame("07-empty", ["最近一次读取快照", "还没有蚁在活动", "还没有任务卡"]);
          await ctx.quiet();
        });
      },
    );
  } catch (cause) {
    unexpected ??= cause;
    retained.add({
      active,
      contexts: [...contexts],
      cause,
      timers: new Map(timers),
      audit: { ...audit },
      hook,
    });
    throw cause;
  }
  if (unexpected !== undefined || contexts.size !== 0) {
    retained.add({ active, contexts: [...contexts], unexpected, timers: new Map(timers), hook });
    throw unexpected ?? new Error("Original swarm async graph retained");
  }
  assert.equal(timers.size, 0);
  assert.deepEqual(audit, {
    fs: 0,
    native: 0,
    imports: 0,
    compiler: 0,
    rpc: 0,
    terminal: 0,
    rawInput: 0,
  });
  hook.deregister();
  for (const [name, value] of tsMethods) ts.sys[name] = value;
  for (const [name, descriptor] of oldTimers) Object.defineProperty(globalThis, name, descriptor);
  Object.defineProperty(Date, "now", oldNow);
  for (const [owner, name, descriptor] of hostPorts) Object.defineProperty(owner, name, descriptor);
  if (oldSymbol) Object.defineProperty(globalThis, KEY, oldSymbol);
  else Reflect.deleteProperty(globalThis, KEY);
  for (const [name, value] of oldEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
});
