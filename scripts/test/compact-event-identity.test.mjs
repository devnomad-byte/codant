// DDD17 S3 only: actual CompactEmitter -> SessionEventRouter -> useDaemon -> messages -> Ink.
// SessionCompaction/default-swarm callers are reviewed statically, never imported or executed.
// Fixed RPC bootstrap only; no submit, manual compact, history, model, reconnect or native TTY.
// Trusted setup reads reviewed sources/pinned dependencies; only new dedicated wx TXT frames persist.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SOURCE_KEY = "codant.ddd17.compact-identity-fixture";
const KEY = Symbol.for(SOURCE_KEY);
const NOW = Date.UTC(2026, 9, 3, 0, 0, 0);
const SESSION = "fixture-compact-session";
const realTimeout = setTimeout,
  realClearTimeout = clearTimeout,
  realImmediate = setImmediate;
const tick = () => new Promise((resolve) => realImmediate(resolve));
const plain = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => plain(text).replace(/\s+/gu, "");
async function bounded(operation, own) {
  let deadline, cancelDeadline;
  const timeout = own(
    new Promise((resolve) => {
      cancelDeadline = resolve;
      deadline = realTimeout(() => resolve({ expired: true }), 3000);
    }),
    "original observation deadline",
  );
  const observed = own(
    operation.then(
      (value) => ({ ok: true, value }),
      (reason) => ({ ok: false, reason }),
    ),
    "original operation outcome",
  );
  const result = await own(Promise.race([observed, timeout]), "original observation race");
  if (result.expired === true) throw new Error("Compact identity fixture deadline exceeded");
  realClearTimeout(deadline);
  cancelDeadline({ expired: false });
  await timeout;
  if (!result.ok) throw result.reason;
  return result.value;
}

test("DDD17 S3 actual compact event identity and visibility with isolated IO", async (t) => {
  const repo = new URL("../../", import.meta.url);
  const tui = new URL("packages/cli/src/tui/", repo).href;
  const api = new URL("packages/api/src/", repo).href;
  const events = new URL("packages/core/src/ant/events.ts", repo).href;
  const routerSource = api + "session-events.ts";
  const protocol = api + "protocol.ts";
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
  const zod = packageRoots.find((root) => root.endsWith("/zod/"));
  assert.ok(zod);
  const yoga = packageRoots.find((root) => root.endsWith("/yoga-layout/"));
  assert.ok(yoga);
  const yogaModule = yoga + "dist/binaries/yoga-wasm-base64-esm.js";
  const yogaLoads = [],
    runtimeLoaded = new Set();
  const yogaSource = readFileSync(new URL(yogaModule), "utf8");
  assert.equal(
    createHash("sha256").update(yogaSource).digest("hex"),
    "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c",
  );
  const yogaPayload = /\bH="(data:application\/octet-stream;base64,[A-Za-z0-9+/=]+)"/.exec(
    yogaSource,
  );
  assert.ok(yogaPayload, "Only pinned Yoga's reviewed embedded binary is permitted");
  const yogaUri = yogaPayload[1];
  const yogaBytes = Buffer.from(yogaUri.slice(37), "base64");
  assert.equal(yogaBytes.length, 71736);
  assert.equal(yogaBytes.subarray(0, 8).toString("hex"), "0061736d01000000");
  assert.equal(
    createHash("sha256").update(yogaBytes).digest("hex"),
    "7ba9c9483c8c38a468e9aef4a95ed72fad8a43594be8e5123eb3bdb6479edf5b",
  );
  const tsMethods = new Map(
    ["deleteFile", "writeFile", "createDirectory"].map((name) => [name, ts.sys[name]]),
  );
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
    "packages/core/src/ant/events.ts",
    "packages/api/src/session-events.ts",
    "packages/api/src/event-redaction.ts",
    "packages/cli/src/tui/daemon-messages.ts",
    "packages/cli/src/tui/messages.ts",
  ];
  const files = new Map(
    sourcePaths.map((source) => [
      source.replace(/^packages\/(cli|api|core)\/src\/(.*)\.tsx?$/, "$1/$2"),
      new URL(source, repo).href,
    ]),
  );
  const allowed = new Set(files.values());
  const jsTargets = new Map([...allowed].map((url) => [url.replace(/\.tsx?$/, ".js"), url]));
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
  const loaded = new Set();
  const externals = new Map([
    ["zod", new URL("index.js", zod).href],
    ["react", pathToFileURL(cliRequire.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(cliRequire.resolve("react/jsx-runtime")).href],
    ["ink", pathToFileURL(cliRequire.resolve("ink")).href],
    ["string-width", pathToFileURL(cliRequire.resolve("string-width")).href],
  ]);
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, KEY);
  const oldNow = Object.getOwnPropertyDescriptor(Date, "now");
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldTimers = new Map(
    ["setTimeout", "clearTimeout", "setInterval", "clearInterval"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  const envKeys = ["DEV", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"];
  const oldEnv = new Map(envKeys.map((name) => [name, process.env[name]]));
  const zero = {
    fs: 0,
    native: 0,
    imports: 0,
    compiler: 0,
    rpc: 0,
    terminal: 0,
    rawInput: 0,
    network: 0,
  };
  const audit = { ...zero };
  const timers = new Map(),
    ownedWriters = new Map();
  const setup = { jobs: new Map(), expected: new Map() };
  const retained = new Set(),
    contexts = new Set();
  const framePaths = new Set();
  const hostPorts = ["kill", "exit"].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(process, name),
  ]);
  let active, hook, frameRoot, failure;
  const own = (original, label, ctx = active ?? setup, lifecycle = false) => {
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
    throw new Error("Forbidden compact identity fixture " + kind + ": " + detail);
  };
  class RpcError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  class Client {
    constructor(endpoint) {
      assert.equal(failure, undefined, "Retained original failure blocks allocation");
      assert.ok(active && !active.closed && endpoint === "fixture-compact-only");
      this.context = active;
      this.connected = false;
      this.disconnected = false;
      this.reconnectAttempt = 0;
      this.instanceId = "fixture-compact-instance";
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
      this.modelSelection = undefined;
      this.modelSetup = undefined;
      this.desktop = undefined;
      this.capacity = undefined;
      this.workspaceDiff = undefined;
      this.fileSuggestions = undefined;
      this.mcp = undefined;
      this.listeners = new Map();
      this.closed = own(
        new Promise((resolve) => {
          this.confirmClosed = resolve;
        }),
        "RAM client first close",
        active,
        true,
      );
      this.plans = {
        supportsSessionPlan: false,
        supportsTaskPlan: false,
        supportsTaskObservation: false,
        session: (params) => {
          assert.equal(client.connected, true);
          assert.deepEqual(params, { sessionId: SESSION, limit: 64 });
          return client.call("plans.session", params, {
            status: "unsupported",
            reason: "当前RAM peer未提供计划查询",
          });
        },
      };
      const client = new Proxy(this, {
        get(target, name, receiver) {
          if (Reflect.has(target, name)) return Reflect.get(target, name, receiver);
          return deny("rpc", "unreviewed client member: " + String(name));
        },
      });
      active.clients.push(client);
      return client;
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
      assert.equal(typeof listener, "function");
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
      assert.ok(!this.context.closed && !this.disconnected, "No event after transport closure");
      for (const listener of this.listeners.get(name) ?? []) listener(value);
    }
    call(method, params, value) {
      const ctx = this.context;
      if (ctx.closed || this.disconnected)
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
          "plans.session",
        ].includes(method),
      );
      assert.ok(ctx.calls.length < 9, "Bootstrap and exact plan reads are bounded");
      const call = { client: this, method, params, settled: false };
      ctx.calls.push(call);
      const original = own(Promise.resolve(value), "RPC " + method, ctx);
      call.original = original;
      own(
        original.then(
          () => {
            call.settled = true;
          },
          (reason) => {
            call.settled = true;
            call.failure = { reason };
          },
        ),
        "RPC completion " + method,
        ctx,
      );
      return original;
    }
    connect() {
      return this.call("connect", {});
    }
    initialize() {
      return this.call("initialize", {});
    }
    busSubscribe() {
      return own(
        this.call("bus/subscribe", {}).then(() => {
          this.connected = true;
          this.emit("stateChange", "connected");
        }),
        "original busSubscribe",
        this.context,
      );
    }
    modelList() {
      return this.call("model/list", {}, { models: [{ alias: "fixture-model", isDefault: true }] });
    }
    sessionStart(cwd) {
      return this.call("session/start", { cwd }, { sessionId: SESSION });
    }
    swarmSnapshot() {
      return this.call("swarm/snapshot", {}, { seq: 0, ants: [], tasks: [], pheromones: [] });
    }
    swarmSubscribe(fromSeq) {
      return this.call("swarm/subscribe", { fromSeq }, { subscribed: true, fromSeq, replay: [] });
    }
    disconnect() {
      assert.equal(this.disconnected, false, "Original disconnect occurs once");
      assert.ok(
        this.context.calls.filter((call) => call.client === this).every((call) => call.settled),
      );
      this.disconnected = true;
      this.connected = false;
      this.listeners.clear();
      this.confirmClosed();
    }
  }
  const bridge = "const f=globalThis[Symbol.for(" + JSON.stringify(SOURCE_KEY) + ")];";
  const virtual = new Map([
    [
      "codant:ddd17-s3-client",
      bridge + "export const TuiDaemonClient=f.Client;export const TuiRpcError=f.RpcError;",
    ],
    // This precise facade re-exports the actual builtin function; UUID generation is not mocked.
    ["codant:ddd17-s3-event-crypto", 'export {randomUUID} from "node:crypto";'],
    [
      "codant:ddd17-s3-other-crypto",
      bridge + "export function randomUUID(){return f.deny('native','non-event product crypto');}",
    ],
    [
      "codant:ddd17-s3-fs",
      bridge +
        "export function existsSync(){return f.deny('fs','existsSync');}" +
        "export function readFileSync(){return f.deny('fs','readFileSync');}" +
        "export function readFile(){return f.deny('fs','readFile');}" +
        "export function writeFile(){return f.deny('fs','writeFile');}" +
        "export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    [
      "codant:ddd17-s3-terminal",
      bridge + "export default function(){return f.deny('terminal','terminal-size');}",
    ],
    [
      "codant:ddd17-s3-tty",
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
    "dgram",
    "child_process",
    "worker_threads",
    "cluster",
    "sqlite",
    "koffi",
    "ws",
    "react-devtools-core",
  ]);
  const bindWriter = (router, writer) => {
    assert.ok(!ownedWriters.has(writer));
    router.bind(SESSION, writer);
    ownedWriters.set(writer, router);
  };
  const unbindWriter = (writer) => {
    const router = ownedWriters.get(writer);
    if (router) {
      router.unbind(writer);
      ownedWriters.delete(writer);
    }
  };

  try {
    Object.assign(process.env, {
      DEV: "false",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      NODE_ENV: "production",
    });
    Object.defineProperty(globalThis, KEY, {
      configurable: true,
      value: { Client, RpcError, deny, own, retained, contexts, setup },
    });
    Object.defineProperty(Date, "now", { ...oldNow, value: () => NOW });
    // Real Yoga uses its own embedded Base64 WASM branch when fetch is absent.
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    for (const [name, descriptor] of hostPorts)
      Object.defineProperty(process, name, { ...descriptor, value: () => deny("native", name) });
    for (const name of tsMethods.keys()) ts.sys[name] = () => deny("compiler", name);
    const schedule = (kind, fn, delay = 0, ...args) => {
      assert.equal(typeof fn, "function");
      assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 30000 && timers.size < 8);
      const timer = {
        kind,
        fn,
        delay,
        args,
        owner: active ?? setup,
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
        if (parent === "codant:ddd17-s3-event-crypto" && specifier === "node:crypto")
          return nextResolve(specifier, context);
        if (allowed.has(parent)) {
          if (externals.has(specifier))
            return { url: externals.get(specifier), shortCircuit: true };
          if (parent.startsWith(tui) && specifier === "./connection.js")
            return { url: "codant:ddd17-s3-client", shortCircuit: true };
          if (publicSources.has(specifier))
            return { url: files.get(publicSources.get(specifier)), shortCircuit: true };
          if (
            specifier === "node:path" &&
            parent === files.get("core/context/session-model-selection-schema")
          )
            return nextResolve(specifier, context);
          if (parent === routerSource && specifier === "@codant/core/ant")
            return { url: events, shortCircuit: true };
          if (specifier === "@codant/api/protocol" && parent.startsWith(tui))
            return { url: protocol, shortCircuit: true };
          if (parent === protocol && specifier === "zod")
            return { url: zod + "index.js", shortCircuit: true };
          if (specifier === "node:crypto")
            return {
              url:
                parent === events ? "codant:ddd17-s3-event-crypto" : "codant:ddd17-s3-other-crypto",
              shortCircuit: true,
            };
          if (specifier.startsWith(".") && specifier.endsWith(".js")) {
            const target = jsTargets.get(new URL(specifier, parent).href);
            if (target) return { url: target, shortCircuit: true };
          }
          return deny("imports", "product: " + specifier);
        }
        if (inRuntime(parent)) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:ddd17-s3-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:ddd17-s3-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:ddd17-s3-terminal", shortCircuit: true };
          if (forbidden.has(builtin)) return deny("native", "runtime import: " + specifier);
          if (pureBuiltins.has(builtin)) return nextResolve(specifier, context);
          const resolved = nextResolve(specifier, context);
          if (!inRuntime(resolved.url)) return deny("imports", "runtime escape: " + resolved.url);
          return resolved;
        }
        if (parent === import.meta.url) {
          if (externals.has(specifier))
            return { url: externals.get(specifier), shortCircuit: true };
          const resolved = nextResolve(specifier, context);
          if (allowed.has(resolved.url)) return resolved;
        }
        return deny("imports", "unreviewed importer/specifier: " + parent + " -> " + specifier);
      },
      load(url, context, nextLoad) {
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (allowed.has(url)) {
          loaded.add(url);
          let source = readFileSync(new URL(url), "utf8");
          if (url === files.get("cli/tui/daemon-bootstrap")) {
            assert.ok(source.includes("export async function bootstrapDaemon("));
            source = source.replace(
              "export async function bootstrapDaemon(",
              "async function actualBootstrapDaemon(",
            );
            source +=
              "\nexport function bootstrapDaemon(...args) { const original = actualBootstrapDaemon(...args); return globalThis[Symbol.for(" +
              JSON.stringify(SOURCE_KEY) +
              ")].own(original, 'actual bootstrapDaemon'); }";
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
          return { format: "module", source: result.outputText, shortCircuit: true };
        }
        if (inRuntime(url)) {
          runtimeLoaded.add(url);
          if (url === yogaModule) {
            yogaLoads.push(url);
            assert.equal(yogaLoads.length, 1, "Only the original canonical Yoga module loads");
          }
          return nextLoad(url, context);
        }
        if (url.startsWith("node:")) return nextLoad(url, context);
        return deny("imports", "unreviewed source: " + url);
      },
    });
    const { CompactEmitter } = await own(
      import("../../packages/core/src/ant/events.ts"),
      "module ../../packages/core/src/ant/events.ts",
      setup,
    );
    const { SessionEventRouter } = await own(
      import("../../packages/api/src/session-events.ts"),
      "module ../../packages/api/src/session-events.ts",
      setup,
    );
    const { createElement } = await own(import("react"), "module react", setup);
    const { render } = await own(import("ink"), "module ink", setup);
    const { default: stringWidth } = await own(
      import("string-width"),
      "module string-width",
      setup,
    );
    const { useDaemon } = await own(
      import("../../packages/cli/src/tui/useDaemon.ts"),
      "module ../../packages/cli/src/tui/useDaemon.ts",
      setup,
    );
    const { useDaemonMessages } = await own(
      import("../../packages/cli/src/tui/daemon-messages.ts"),
      "module ../../packages/cli/src/tui/daemon-messages.ts",
      setup,
    );
    const { TuiView, fitScreenModel, draftTextWidth } = await own(
      import("../../packages/cli/src/tui/view.tsx"),
      "module ../../packages/cli/src/tui/view.tsx",
      setup,
    );
    const { computeLayout } = await own(
      import("../../packages/cli/src/tui/layout.ts"),
      "module ../../packages/cli/src/tui/layout.ts",
      setup,
    );
    const { Composer } = await own(
      import("../../packages/cli/src/tui/composer.ts"),
      "module ../../packages/cli/src/tui/composer.ts",
      setup,
    );
    frameRoot = await own(
      mkdtemp(
        join(
          process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(),
          "codant-ddd17-compact-identity-frames-",
        ),
      ),
      "new frame directory",
      setup,
    );
    frameRoot = await own(realpath(frameRoot), "canonical frame directory", setup);
    t.diagnostic("Preserved dedicated mounted Ink frames: " + frameRoot);

    const planNotice = {
      kind: "plan-update",
      key: JSON.stringify(["session", SESSION, "notice"]),
      text: "🗒 计划来源尚未确认\n当前RAM peer未提供计划查询",
    };
    const startupEvents = [{ kind: "session-cleared", preserveDraft: true }, planNotice];
    async function mounted(router, body) {
      const ctx = {
        clients: [],
        calls: [],
        jobs: new Map(),
        expected: new Map(),
        streams: [],
        streamFailures: [],
        events: [],
        wires: [],
        chunks: [],
        errors: [],
        closed: false,
      };
      assert.equal(failure, undefined, "A retained original graph blocks later mounting");
      contexts.add(ctx);
      ctx.track = (original) => own(original, "original mounted work", ctx);
      active = ctx;
      const input = Object.assign(new PassThrough(), {
        isTTY: false,
        setRawMode() {
          return deny("rawInput", "setRawMode");
        },
      });
      const memoryStream = (chunks, output) =>
        Object.assign(
          new Writable({
            write(chunk, _encoding, done) {
              const text = String(chunk);
              assert.ok(chunks.length < 256 && text.length < 16384, "Owned output is bounded");
              chunks.push(text);
              // Pinned Ink debug onRender emits an entire frame in one write.
              if (output && text.trim()) ctx.lastFrame = text;
              done();
            },
          }),
          { columns: 120, rows: 40, isTTY: false },
        );
      const output = memoryStream(ctx.chunks, true),
        stderr = memoryStream(ctx.errors, false);
      for (const stream of [input, output, stderr]) {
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
        stream.on("error", (reason) => ctx.streamFailures.push({ reason }));
        ctx.streams.push(record);
      }
      const composer = new Composer("");
      function Harness() {
        const projection = useDaemonMessages();
        ctx.messages = projection.messages;
        ctx.controller = useDaemon((event) => {
          assert.ok(!ctx.closed, "No late message projection");
          ctx.events.push(event);
          projection.onDaemonEvent(event);
        }, "fixture-compact-only");
        const layout = computeLayout({ columns: 120, rows: 40, hasMessages: true });
        const width = draftTextWidth(layout.usableColumns);
        ctx.model = fitScreenModel({
          layout,
          ascii: true,
          accent: undefined,
          brandFrame: 0,
          cwd: "fixture",
          version: "fixture",
          probe: { status: "ok", instanceId: "fixture-compact-instance" },
          daemon: ctx.controller.state,
          messages: [
            { id: -1, kind: "user", text: "压缩事件身份验证", at: new Date(NOW) },
            ...projection.messages,
          ],
          messageScroll: 0,
          messageAnchor: projection.messageAnchor,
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
          swarmOpen: false,
          swarm: ctx.controller.swarm,
          swarmView: "main",
          swarmGroup: "caste",
          exitConfirm: false,
          screenReader: false,
        });
        return createElement(TuiView, { model: ctx.model, accent: undefined });
      }
      let app, writer, exited, closing;
      ctx.flush = async () => {
        const original = own(app.waitUntilRenderFlush(), "Ink render flush", ctx);
        await own(bounded(original, own), "bounded render", ctx);
        await own(tick(), "render tick", ctx);
      };
      ctx.settle = async () => {
        for (let step = 0; step < 3; step++) await ctx.flush();
      };
      ctx.until = async (predicate, label) => {
        for (let step = 0; step < 32; step++) {
          if (predicate()) return;
          await ctx.flush();
        }
        throw new Error("Unreached compact identity state: " + label, {
          cause: new AggregateError(
            [...ctx.jobs.values()]
              .filter((job) => job.failure !== undefined)
              .map((job) => job.failure.reason),
            JSON.stringify({
              state: ctx.controller?.state,
              swarm: ctx.controller?.swarm,
              events: ctx.events,
              calls: ctx.calls.map(({ method, params, settled }) => ({ method, params, settled })),
              errors: ctx.errors,
              frame: ctx.lastFrame,
            }),
          ),
        });
      };
      ctx.text = () => plain(ctx.lastFrame ?? "");
      ctx.frame = async (name, expected, absent = []) => {
        await ctx.settle();
        const frame = ctx.text();
        assert.ok(frame.trim(), "Actual mounted Ink must emit a complete frame");
        for (const text of [
          ...expected,
          "已开新会话",
          "计划来源尚未确认",
          "当前RAM peer未提供计划查询",
        ])
          assert.ok(compact(frame).includes(compact(text)), "Frame missing: " + text);
        for (const text of absent)
          assert.ok(!compact(frame).includes(compact(text)), "Unexpected frame content: " + text);
        assert.ok(frame.split("\n").length <= 39, "Frame height bound");
        assert.ok(
          frame.split("\n").every((line) => stringWidth(line) <= 119),
          "Frame width bound",
        );
        assert.match(name, /^[a-z0-9-]+$/);
        const path = join(frameRoot, name + ".txt"),
          rel = relative(frameRoot, path);
        assert.ok(rel && !rel.startsWith("..") && !rel.includes(":"));
        assert.equal(framePaths.has(path), false);
        assert.ok(framePaths.size < 4);
        assert.ok(Buffer.byteLength(ctx.lastFrame, "utf8") <= 65536);
        await own(writeFile(path, ctx.lastFrame, { flag: "wx" }), "frame wx", ctx);
        framePaths.add(path);
        return frame;
      };
      const checkWork = (beforeClose = false) => {
        assert.equal(ctx.streamFailures.length, 0);
        for (const job of ctx.jobs.values()) {
          if (beforeClose && job.lifecycle && !job.settled) continue;
          assert.equal(job.settled, true, "Unconfirmed original " + job.label);
          if (job.failure !== undefined) {
            assert.equal(ctx.expected.has(job.original), true, job.label);
            assert.equal(ctx.expected.get(job.original), job.failure.reason);
          }
        }
        if (beforeClose) {
          assert.equal(timers.size, ctx.controller.state.busy ? 1 : 0);
          for (const timer of timers.values()) {
            assert.equal(timer.owner, ctx);
            assert.equal(timer.kind, "Interval");
            assert.equal(timer.delay, 1000);
          }
        } else assert.equal(timers.size, 0);
        assert.deepEqual(audit, zero);
      };
      ctx.close = () => {
        assert.equal(closing, undefined, "Normal close is requested once");
        closing = own(
          (async () => {
            await undefined;
            assert.equal(
              ctx.businessConfirmed,
              true,
              "Body failure must retain the original graph",
            );
            checkWork(true);
            for (const original of [
              exited,
              ...ctx.clients.map((client) => client.closed),
              ...ctx.streams.map((record) => record.original),
            ])
              assert.equal(ctx.jobs.get(original).settled, false, "No premature physical close");
            const before = ctx.calls.length;
            app.unmount();
            await own(
              Promise.all(ctx.clients.map((client) => client.closed)),
              "client closes",
              ctx,
            );
            await own(bounded(exited, own), "Ink exit wait", ctx);
            if (writer) unbindWriter(writer);
            assert.equal(ctx.calls.length, before, "No request after unmount");
            assert.ok(ctx.calls.every((call) => call.settled));
            assert.ok(
              ctx.clients.every(
                (client) => client.disconnected && !client.connected && client.listeners.size === 0,
              ),
            );
            assert.equal(ownedWriters.size, 0);
            assert.equal(timers.size, 0, "Original unmount retires its UI timer");
            assert.equal(ctx.errors.join(""), "");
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
          "normal fixture close",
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
          () =>
            ctx.controller?.state.sessionId === SESSION &&
            ctx.controller.state.status === "connected" &&
            ctx.controller.swarm.loaded &&
            ctx.controller.swarm.phase === undefined &&
            ctx.events.length === 2 &&
            ctx.calls.filter((call) => call.method === "plans.session").length === 1 &&
            ctx.calls.every((call) => call.settled),
          "fixed bootstrap ready",
        );
        await ctx.settle();
        assert.deepEqual(ctx.events, startupEvents);
        assert.deepEqual(
          ctx.messages.map(({ at, ...message }) => {
            assert.ok(at instanceof Date && Number.isFinite(at.getTime()));
            return message;
          }),
          [
            { id: 0, text: "已开新会话" },
            {
              id: 1,
              text: planNotice.text,
              copySource: { text: planNotice.text, completeness: "summary" },
              planKey: planNotice.key,
            },
          ],
        );
        ctx.startupMessages = [...ctx.messages];
        assert.deepEqual(
          ctx.calls.map((call) => call.method).sort(),
          [
            "connect",
            "initialize",
            "bus/subscribe",
            "session/start",
            "swarm/snapshot",
            "swarm/subscribe",
            "plans.session",
          ].sort(),
        );
        assert.equal(ctx.clients.length, 1);
        assert.equal(ctx.clients[0].listeners.get("sessionEvent").length, 1);
        writer = {
          get alive() {
            return !ctx.closed;
          },
          backlogged: () => false,
          writeNotification(wire) {
            assert.ok(!ctx.closed);
            ctx.wires.push(wire);
            ctx.clients[0].emit("sessionEvent", wire);
          },
        };
        bindWriter(router, writer);
        await own(body(ctx), "original mounted body", ctx);
        await undefined;
        ctx.businessConfirmed = true;
        await ctx.close();
        await undefined;
        checkWork();
        contexts.delete(ctx);
        active = undefined;
      } catch (cause) {
        failure ??= { cause };
        retained.add({ ctx, app, writer, exited, closing, cause, timers: new Map(timers) });
        throw cause;
      }
    }

    await t.test(
      "same-millisecond actual emitters retain independent IDs, local sequences and complete routed fields",
      () => {
        if (failure !== undefined) throw failure.cause;
        const router = new SessionEventRouter(),
          raw = [],
          wires = [];
        const writer = {
          alive: true,
          backlogged: () => false,
          writeNotification: (event) => wires.push(event),
        };
        bindWriter(router, writer);
        try {
          const destination = router.sinkFor(SESSION);
          const sink = {
            emit(event) {
              raw.push(event);
              destination.emit(event);
            },
          };
          const micro = new CompactEmitter(SESSION, sink),
            success = new CompactEmitter(SESSION, sink),
            failed = new CompactEmitter(SESSION, sink);
          const steps = [
            [
              micro,
              "microcompact/completed",
              { reason: "auto", clearedRounds: 3, savedTokensEst: 7200 },
            ],
            [
              success,
              "compact/started",
              {
                reason: "manual",
                antId: "fixture-worker",
                beforeMessages: 34,
                beforeTokens: 108000,
                contextWindow: 128000,
              },
            ],
            [
              failed,
              "compact/started",
              { reason: "auto", beforeMessages: 21, beforeTokens: 99000, contextWindow: 128000 },
            ],
            [
              micro,
              "microcompact/completed",
              { reason: "auto", clearedRounds: 1, savedTokensEst: 1200 },
            ],
            [
              success,
              "compact/completed",
              {
                reason: "manual",
                antId: "fixture-worker",
                beforeMessages: 34,
                beforeTokens: 108000,
                contextWindow: 128000,
                keptMessages: 8,
                summaryPreview: "保留当前目标和工具结果来源",
                durationMs: 12300,
                pressureAfter: 0.17,
              },
            ],
            [
              failed,
              "compact/failed",
              {
                reason: "auto",
                beforeMessages: 21,
                beforeTokens: 99000,
                contextWindow: 128000,
                error: "摘要生成失败",
                durationMs: 850,
                consecutiveFailures: 3,
                circuitOpen: true,
              },
            ],
          ];
          for (const [emitter, type, fields] of steps) emitter.emit(type, fields);
          assert.equal(Date.now(), NOW);
          assert.equal(raw.length, 6);
          assert.equal(wires.length, 6);
          const ids = raw.slice(0, 3).map((event) => event.turnId);
          assert.equal(
            new Set(ids).size,
            3,
            "Distinct instances created at the same millisecond must have distinct identities",
          );
          for (const id of ids) {
            assert.equal(typeof id, "string");
            assert.match(id, /^compact-.+/);
          }
          for (let index = 0; index < steps.length; index++) {
            const [, type, fields] = steps[index];
            const expected = {
              sessionId: SESSION,
              turnId: ids[index % 3],
              seq: index < 3 ? 1 : 2,
              type,
              at: NOW,
              ...fields,
            };
            assert.deepEqual(raw[index], expected);
            assert.deepEqual(
              wires[index],
              expected,
              "Actual toWire projection must retain every existing compact field",
            );
            assert.deepEqual(
              wires[index],
              raw[index],
              "Actual router does not renumber sequences or rewrite identities",
            );
          }
          assert.deepEqual(
            wires.map((event) => event.seq),
            [1, 1, 1, 2, 2, 2],
          );
          unbindWriter(writer);
        } catch (cause) {
          failure ??= { cause };
          retained.add({ router, writer, raw, wires, cause });
          throw cause;
        }
      },
    );

    await t.test(
      "actual routed micro-to-compact events show pause and success/failure in Ink and still deduplicate each emitter",
      async () => {
        const router = new SessionEventRouter();
        for (const outcome of ["completed", "failed"])
          await mounted(router, async (ctx) => {
            const raw = [],
              destination = router.sinkFor(SESSION);
            const sink = {
              emit(event) {
                raw.push(event);
                destination.emit(event);
              },
            };
            // Both real instances are constructed before either emits, while Date.now stays fixed.
            const micro = new CompactEmitter(SESSION, sink),
              emitter = new CompactEmitter(SESSION, sink);
            const success = outcome === "completed",
              beforeMessages = success ? 34 : 21;
            micro.emit("microcompact/completed", {
              reason: "auto",
              clearedRounds: 3,
              savedTokensEst: 7200,
            });
            await ctx.until(
              () => ctx.controller.state.phase === "正在思考…",
              "micro event consumed",
            );
            assert.deepEqual(ctx.events, startupEvents);
            emitter.emit("compact/started", {
              reason: success ? "manual" : "auto",
              beforeMessages,
              beforeTokens: 99000,
              contextWindow: 128000,
            });
            const phase = `正在压缩上下文… ${beforeMessages} 条 → 摘要${success ? "（手动）" : ""}`;
            await ctx.until(
              () => ctx.controller.state.phase === phase,
              "distinct compact seq1 is accepted after micro seq1",
            );
            assert.equal(ctx.controller.state.busy, true);
            assert.notEqual(raw[0].turnId, raw[1].turnId);
            assert.deepEqual(
              raw.map((event) => event.seq),
              [1, 1],
            );
            const paused = await ctx.frame(
              success ? "01-compact-success-paused" : "03-compact-failure-paused",
              ["▶▶", phase, "压缩事件身份验证"],
              ["上下文已压缩", "上下文压缩失败"],
            );
            // Replays use the original actual emitter events through the same actual router.
            destination.emit(raw[0]);
            destination.emit(raw[1]);
            await ctx.settle();
            assert.equal(ctx.controller.state.phase, phase);
            assert.deepEqual(ctx.events, startupEvents);
            assert.equal(
              ctx.text(),
              paused,
              "Duplicate micro/start seq1 cannot replace the visible pause",
            );
            const callsBeforeTerminal = ctx.calls.length;
            if (success) {
              emitter.emit("compact/completed", {
                reason: "manual",
                beforeMessages: 34,
                keptMessages: 8,
                durationMs: 12300,
                summaryPreview: "保留当前目标和来源",
                pressureAfter: 0.17,
              });
              await ctx.until(
                () => ctx.events.length === 3 && ctx.controller.state.phase === "已压缩 34→8 条",
                "completed event consumed",
              );
              assert.deepEqual(ctx.events, [
                ...startupEvents,
                {
                  kind: "compact-done",
                  beforeMessages: 34,
                  keptMessages: 8,
                  durationMs: 12300,
                  summaryPreview: "保留当前目标和来源",
                },
              ]);
              // Existing completed phase remains busy; event visibility is not an owning RPC drain.
              assert.equal(ctx.controller.state.busy, true);
              assert.equal(ctx.messages.length, 3);
              assert.deepEqual(ctx.messages.slice(0, 2), ctx.startupMessages);
              assert.equal(ctx.messages[2].text, "── 上下文已压缩 34→8 条 · 12.3s ──");
              await ctx.frame(
                "02-compact-completed",
                ["◐ 已压缩 34→8 条", "上下文已压缩 34→8 条 · 12.3s"],
                ["▶▶", "正在压缩上下文", "上下文压缩失败"],
              );
            } else {
              emitter.emit("compact/failed", {
                reason: "auto",
                error: "摘要生成失败",
                durationMs: 850,
                consecutiveFailures: 3,
                circuitOpen: true,
              });
              await ctx.until(
                () =>
                  ctx.events.length === 4 &&
                  !ctx.controller.state.busy &&
                  ctx.calls.filter((call) => call.method === "plans.session").length === 2 &&
                  ctx.calls.every((call) => call.settled),
                "failed event consumed",
              );
              const text =
                "上下文压缩失败（第 3 次）：摘要生成失败；自动压缩已禁用，建议 /new 开新会话";
              assert.deepEqual(ctx.events, [
                ...startupEvents,
                { kind: "system", text },
                planNotice,
              ]);
              assert.equal(ctx.controller.state.phase, undefined);
              assert.equal(ctx.messages.length, 3);
              assert.deepEqual(ctx.messages.slice(0, 2), ctx.startupMessages);
              assert.equal(ctx.messages[2].text, text);
              await ctx.frame(
                "04-compact-failed",
                [text, "压缩事件身份验证"],
                ["▶▶", "正在压缩上下文", "上下文已压缩"],
              );
            }
            assert.equal(
              ctx.calls.filter((call) => call.method === "plans.session").length,
              success ? 1 : 2,
            );
            assert.deepEqual(
              ctx.calls
                .filter((call) => call.method !== "plans.session")
                .map((call) => call.method)
                .sort(),
              [
                "connect",
                "initialize",
                "bus/subscribe",
                "session/start",
                "swarm/snapshot",
                "swarm/subscribe",
              ].sort(),
            );
            const terminalMessage = ctx.messages[2];
            assert.ok(
              terminalMessage.at instanceof Date && Number.isFinite(terminalMessage.at.getTime()),
            );
            assert.deepEqual(terminalMessage, {
              id: 2,
              text: terminalMessage.text,
              copySource: { text: terminalMessage.text, completeness: "summary" },
              at: terminalMessage.at,
            });
            assert.deepEqual(
              raw.map((event) => event.seq),
              [1, 1, 2],
            );
            const terminalFrame = ctx.text(),
              terminalPhase = ctx.controller.state.phase,
              terminalEvents = [...ctx.events];
            destination.emit(raw[1]);
            destination.emit(raw[2]);
            await ctx.settle();
            assert.equal(ctx.controller.state.phase, terminalPhase);
            assert.deepEqual(ctx.events, terminalEvents);
            assert.equal(ctx.messages.length, 3);
            assert.deepEqual(ctx.messages.slice(0, 2), ctx.startupMessages);
            assert.equal(
              ctx.text(),
              terminalFrame,
              "Duplicate start/terminal cannot reopen pause or append another terminal message",
            );
            assert.equal(
              ctx.calls.length,
              callsBeforeTerminal + (success ? 0 : 1),
              "Only the exact failed-to-idle plan read is added; no input/compact/queue RPC",
            );
            assert.equal(Date.now(), NOW);
          });
      },
    );
    assert.deepEqual([...loaded].sort(), [...allowed].sort(), "Exact reviewed S3 source closure");
    assert.deepEqual(yogaLoads, [yogaModule], "One actual canonical embedded Yoga module load");
    if (failure !== undefined) throw failure.cause;
    assert.equal(framePaths.size, 4);
    assert.equal(contexts.size, 0);
    assert.equal(retained.size, 0);
    assert.equal(ownedWriters.size, 0);
    assert.equal(timers.size, 0);
    assert.deepEqual(audit, zero);
    for (const job of setup.jobs.values()) {
      assert.equal(job.settled, true, job.label);
      if (job.failure !== undefined) {
        assert.equal(setup.expected.has(job.original), true, job.label);
        assert.equal(setup.expected.get(job.original), job.failure.reason);
      }
    }
    hook.deregister();
    for (const [name, value] of tsMethods) ts.sys[name] = value;
    for (const [name, descriptor] of oldTimers) Object.defineProperty(globalThis, name, descriptor);
    Object.defineProperty(Date, "now", oldNow);
    if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
    else Reflect.deleteProperty(globalThis, "fetch");
    for (const [name, descriptor] of hostPorts) Object.defineProperty(process, name, descriptor);
    if (oldSymbol) Object.defineProperty(globalThis, KEY, oldSymbol);
    else Reflect.deleteProperty(globalThis, KEY);
    for (const [name, value] of oldEnv) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  } catch (cause) {
    failure ??= { cause };
    retained.add({ cause, active, setup, contexts, timers, ownedWriters, hook, framePaths });
    throw failure.cause;
  }
});
