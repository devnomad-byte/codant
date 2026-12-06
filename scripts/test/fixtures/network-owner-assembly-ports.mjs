// Only non-network startup dependencies are finite replacements. No host FS, daemon or timers.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function withNetworkOwnerAssemblyPorts(base) {
  const { state, deny, native } = base;
  const root = "/finite/ddd27-owner";
  const locks = new Map(),
    intervals = new Map(),
    daemonServers = [],
    scouts = [],
    stores = [];
  const calls = [];
  let intervalId = 0,
    currentPaths,
    configuration = { configSource: "user_config", sandboxNetwork: { mode: "off" } };
  const record = (name) => {
    // The two startups each retain an original close attempt and one confirmation attempt.
    if (calls.length >= 192) return deny("S4 assembly call budget");
    calls.push(name);
  };
  const checkRoot = (value) => {
    if (
      typeof value !== "string" ||
      !/^\/finite\/ddd27-owner(?:\/(?:success|rollback))?$/u.test(value)
    )
      return deny("unknown S4 assembly root");
    return value;
  };
  const directoryInfo = Object.freeze({
    mode: 0o700,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  });
  const runtimePaths = (directory) => {
    checkRoot(directory);
    currentPaths = Object.freeze({
      directory,
      lock: directory + "/daemon.lock",
      endpoint: directory + "/memory-pipe",
      unixSocket: false,
    });
    return currentPaths;
  };
  const fs = {
    async mkdir(directory, options) {
      checkRoot(directory);
      assert.equal(options.recursive, true);
      assert.ok(Object.keys(options).every((name) => ["recursive", "mode"].includes(name)));
      if (options.mode !== undefined) assert.equal(options.mode, 0o700);
      record("finite mkdir " + directory);
    },
    async open(filename, flags, mode) {
      if (
        !currentPaths ||
        filename !== currentPaths.lock ||
        flags !== "wx" ||
        mode !== 0o600 ||
        locks.has(filename) ||
        locks.size >= 2
      )
        return deny("unknown or repeated S4 original lock open");
      const identity = Object.freeze({ dev: 7, ino: locks.size + 1, isSymbolicLink: () => false });
      const lock = { filename, identity, content: undefined, closed: false, releases: 0 };
      locks.set(filename, lock);
      return Object.freeze({
        async stat() {
          return identity;
        },
        async writeFile(value, encoding) {
          assert.equal(encoding, "utf8");
          assert.equal(lock.content, undefined);
          const parsed = JSON.parse(value);
          assert.equal(parsed.pid, 4242);
          assert.match(parsed.instanceId, /^[a-f0-9-]{36}$/u);
          lock.content = value;
        },
        async close() {
          lock.closed = true;
          record("finite original lock handle close " + filename);
        },
        async sync() {
          assert.ok(lock.content && !lock.closed);
          record("finite original lock sync");
        },
      });
    },
    async lstat(filename) {
      if (filename === root || filename === currentPaths?.directory) return directoryInfo;
      const lock = locks.get(filename);
      if (!lock) return deny("unknown S4 assembly lstat");
      return lock.identity;
    },
    async readFile(filename, encoding) {
      const lock = locks.get(filename);
      if (!lock || encoding !== "utf8" || typeof lock.content !== "string")
        return deny("unknown S4 original lock read");
      return lock.content;
    },
    // A pure record of the actual closure calling its original path; retain all Map data.
    async unlink(filename) {
      const lock = locks.get(filename);
      if (
        !lock ||
        filename !== currentPaths?.lock ||
        !lock.closed ||
        lock.releases !== 0 ||
        lock.identity.dev !== 7 ||
        lock.identity.ino < 1 ||
        typeof lock.content !== "string"
      )
        return deny("unknown identity or repeated S4 original lock release");
      assert.match(JSON.parse(lock.content).instanceId, /^[a-f0-9-]{36}$/u);
      lock.releases++;
      record("finite original lock release " + filename);
    },
    chmod: () => deny("S4 host chmod forbidden"),
  };
  class MemoryDaemonServer extends EventEmitter {
    constructor(options, accept) {
      super();
      assert.deepEqual(Object.keys(options), ["allowHalfOpen"]);
      assert.equal(options.allowHalfOpen, true);
      assert.equal(typeof accept, "function");
      if (daemonServers.length >= 2) return deny("S4 daemon server budget");
      this.original = { endpoint: currentPaths.endpoint, close: undefined, closed: false };
      daemonServers.push(this);
    }
    listen(endpoint, callback) {
      assert.equal(endpoint, this.original.endpoint);
      assert.equal(typeof callback, "function");
      queueMicrotask(callback);
      return this;
    }
    close(callback) {
      assert.equal(typeof callback, "function");
      assert.equal(this.original.close, undefined);
      this.original.close = callback;
      return this;
    }
  }
  const quiet = (name) => () => record(name);
  const quietDrain = (name) => async () => record(name);
  const blocked = (name) => () => deny("unselected S4 " + name);
  const { BusStorageError } = base.native["@codant/core/bus"];
  class TaskStore {
    constructor(filename) {
      assert.equal(filename, currentPaths.directory + "/task-state.sqlite");
      if (stores.length >= 2) return deny("S4 task store budget");
      stores.push(this);
    }
    close() {
      base.disposed("finite original task store");
    }
  }
  class PheromoneBus {
    constructor(_clock, options) {
      assert.ok(options.store instanceof TaskStore);
    }
    submit(input) {
      assert.deepEqual(Object.keys(input).sort(), ["acceptance", "title"]);
      assert.equal(input.title, "nest-调度");
      assert.equal(input.acceptance, "常驻");
      return { id: "finite-nest" };
    }
    claim(id, owner) {
      assert.equal(id, "finite-nest");
      assert.equal(owner, "queen");
      return { generation: 1 };
    }
    hasActiveWork() {
      return false;
    }
    sweep() {
      return deny("S4 business sweep forbidden");
    }
  }
  class MemoryStore {
    constructor(value) {
      assert.equal(value, currentPaths.directory);
      this.root = value + "/memory";
    }
    restoreSettings() {
      record("finite memory settings");
    }
    drain = quietDrain("finite memory drain");
    close = quiet("finite memory close");
  }
  const database = (name) => ({
    open(value) {
      assert.equal(value, currentPaths.directory);
      return { close: quiet(name) };
    },
  });
  class QueenAnt {
    constructor(options) {
      this.taskId = options.taskId;
    }
    hasActiveWork = false;
    startReaperCycle = quiet("finite reaper registration");
    close = quiet("finite queen close");
    drain = quietDrain("finite queen drain");
  }
  class ScoutRuntime {
    constructor(input) {
      if (scouts.length >= 2) return deny("S4 scout assembly budget");
      scouts.push(input);
      this.dataDirectory = checkRoot(input.dataDir);
      ports.onScoutConstruct?.(input);
      this.sessions = {
        activeTurns: 0,
        setMcpManager: quiet("finite same MCP injection"),
        setDelegateBridge: () => deny("unexpected S4 delegate bridge"),
        recoverHeadlessHistory: quietDrain("finite history recovery"),
      };
    }
    delegateBridge() {
      return undefined;
    }
    stop = quiet("finite scout stop");
    drain = quietDrain("finite scout drain");
    hasActiveWork() {
      return false;
    }
    async sweepMemories(directory, deleteUsage) {
      assert.equal(directory, this.dataDirectory + "/sessions");
      assert.equal(deleteUsage, false);
      record("finite startup memory discovery");
    }
  }
  class ExecRuntime {
    hasActiveWork = false;
    stop = quiet("finite exec stop");
    drain = quietDrain("finite exec drain");
  }
  function EmptyClass(...args) {
    assert.ok(args.length <= 1);
    if (args.length === 1) assert.ok(typeof args[0] === "object" && args[0] !== null);
    record("finite unrelated startup construction " + args.length);
  }
  class RuntimeLogs {
    runtimeId = native["node:crypto"].randomUUID();
    physicallyClosed = false;
    constructor(directory) {
      checkRoot(directory);
    }
    daemon(event) {
      record("finite daemon log " + event);
    }
    observeFailures(callback) {
      assert.equal(typeof callback, "function");
    }
    network(value) {
      assert.ok(state.diagnostics.length < 16);
      state.diagnostics.push(JSON.stringify(value));
    }
    shutdownDiagnostic = quiet("finite daemon shutdown diagnostic");
    async close() {
      this.physicallyClosed = true;
    }
  }
  class ModelClient {
    ready = quietDrain("finite model startup");
    async waitForStartup(signal) {
      signal.throwIfAborted();
    }
    async discover() {
      return [];
    }
    drain = quietDrain("finite model drain");
  }
  class CommandRuleStore {
    static async open(filename, onCreation, assertCurrent) {
      assert.equal(filename, currentPaths.directory + "/permissions/command-rules.sqlite");
      assert.equal(typeof onCreation, "function");
      assertCurrent();
      return new CommandRuleStore();
    }
    close = quiet("finite rule store close");
  }
  class SessionQueueRuntime {
    open = quietDrain("finite queue open");
    stop = quiet("finite queue stop");
    assertLegacySessionInput = blocked("legacy queue admission");
    physicallyClosed = false;
    async close() {
      this.physicallyClosed = true;
    }
  }
  class HuntArtifactInventory {
    resourcesConfirmed = false;
    startup = quietDrain("finite inventory startup");
    stop = quiet("finite inventory stop");
    async drain() {
      this.resourcesConfirmed = true;
    }
  }
  class SessionQueueGuidanceRegistry {
    create = blocked("guidance registry");
    stop = quiet("finite guidance stop");
    drain = quietDrain("finite guidance drain");
  }
  class SessionQueueCoordinator {
    constructor(options) {
      this.guidance = options.guidance;
    }
    stop() {
      this.guidance.stop();
    }
    drain() {
      return this.guidance.drain();
    }
  }
  class ScoutTaskHistory {
    hasActiveWork = false;
    recoverPending = quietDrain("finite pending history recovery");
    drain = quietDrain("finite task history drain");
  }
  const relative = Object.freeze({
    "packages/api/src/runtime-logs.ts": { RuntimeLogs },
    "packages/api/src/startup-diagnostic.ts": {
      describeStartupDiagnostic: blocked("Windows startup diagnostic"),
    },
    "packages/api/src/sqlite-outbox-privacy.ts": {
      inspectSqliteOutbox: blocked("Windows task outbox"),
    },
    "packages/api/src/sandbox-diagnostics.ts": {
      SandboxDiagnostics: class {
        stop = quiet("finite sandbox diagnostics stop");
        drain = quietDrain("finite sandbox diagnostics drain");
      },
    },
    "packages/api/src/model-setup-owner.ts": {
      ModelSetupOwner: class {
        stop = quiet("finite model setup stop");
        drain = quietDrain("finite model setup drain");
      },
    },
    "packages/api/src/model-capacity-operations.ts": { ModelCapacityOperations: EmptyClass },
    "packages/api/src/hunt-artifact-inventory.ts": { HuntArtifactInventory },
    "packages/api/src/session-queue-runtime.ts": { SessionQueueRuntime },
    "packages/api/src/session-queue-coordinator.ts": { SessionQueueCoordinator },
    "packages/api/src/session-queue-guidance-registry.ts": { SessionQueueGuidanceRegistry },
    "packages/api/src/session-usage-context.ts": {
      captureSessionUsageContext: blocked("session usage collector"),
    },
    "packages/api/src/scout.ts": { ScoutRuntime },
    "packages/api/src/session-events.ts": { SessionEventRouter: EmptyClass },
    "packages/api/src/swarm-hub.ts": {
      SwarmHub: class {
        dispose = quiet("finite swarm hub dispose");
      },
    },
    "packages/api/src/scout-task-history.ts": { ScoutTaskHistory },
    "packages/api/src/scout-task-executor.ts": { ScoutTaskExecutor: EmptyClass },
    "packages/api/src/task-query.ts": { TaskQuery: EmptyClass },
    "packages/api/src/task-query-source.ts": { TaskQuerySource: EmptyClass },
    "packages/api/src/exec-runtime.ts": { ExecRuntime },
    "packages/api/src/exec-transfer.ts": {
      ExecTransferPool: class {
        close = quiet("finite exec transfers close");
      },
    },
    "packages/api/src/session-input-transfer.ts": {
      SessionInputTransferPool: class {
        close() {
          const original = scouts.at(-1)?.network;
          assert.ok(original && ["closing", "close_failed", "closed"].includes(original.state));
          record("finite session input close");
        }
      },
    },
    "packages/api/src/connection.ts": {
      acceptConnection: () => deny("S4 unrelated RPC dispatch forbidden"),
    },
  });
  const ports = {
    ...base,
    state: Object.assign(state, { locks, daemonServers, scouts, stores, assemblyCalls: calls }),
    relative,
    native: {
      ...base.native,
      "node:fs/promises": fs,
      "node:net": {
        ...base.native["node:net"],
        createServer: (options, accept) => new MemoryDaemonServer(options, accept),
        createConnection: blocked("daemon lock liveness probe"),
      },
      "@codant/core/platform": {
        dataRoot: (directory = root) => checkRoot(directory),
        runtimePaths,
        prepareWindowsDataRootForWrite: async (directory) => {
          checkRoot(directory);
        },
        isClosedWindowsRuntimePrivacyRejection: blocked("Windows privacy classifier"),
        WindowsDaemonLockRecoveryRequired: class extends Error {},
        acquireWindowsDaemonLock: blocked("Windows daemon lock"),
      },
      "@codant/core/bus": {
        BusStorageError,
        BusError: class extends Error {},
        TaskStoreRuntimeError: class extends Error {},
        WindowsTaskStoreRecoveryRequired: class extends Error {},
        WindowsTaskStoreRecoveryCloseError: class extends Error {},
        inspectWindowsStartupDirectory: blocked("Windows directory inspection"),
        hasPendingWindowsTaskStoreRecovery: blocked("Windows pending recovery"),
        prepareWindowsTaskStoreRecovery: blocked("Windows recovery"),
        TaskStore,
        PheromoneBus,
        systemClock: () => Object.freeze({}),
      },
      "@codant/core/model": {
        loadUserConfig: async () => configuration,
        discoverIntoConfig: quietDrain("finite provider discovery"),
        ModelClient,
        ModelDiscoveryFailure: class extends Error {},
        ModelBudgetOwner: class {
          close = quiet("finite budget close");
        },
      },
      "@codant/core/ant": {
        QueenAnt,
        AntRegistry: EmptyClass,
        Mailbox: EmptyClass,
        TaskChangeStore: class {
          stop = quiet("finite task changes stop");
          drain = quietDrain("finite task changes drain");
        },
      },
      "@codant/core/command-rules": {
        CommandRuleStore,
        CommandRuleStorageError: class extends Error {},
        commandRuleStartupFailureDepth: () => undefined,
      },
      "@codant/core/sandbox": {
        GitMetadataPolicy: function GitMetadataPolicy(paths, source, assertCurrent) {
          assert.equal(paths.length, 0);
          assert.equal(source, "user_config");
          assertCurrent();
        },
        SandboxRuntime: class {
          stop = quiet("finite sandbox stop");
          drain = quietDrain("finite sandbox drain");
        },
      },
      "@codant/core/memory": {
        MemoryStore,
        CompactionAudit: database("finite audit close"),
        JobQueue: database("finite jobs close"),
      },
      "@codant/core/hooks": {
        initHooks: () => ({
          close: quiet("finite hooks close"),
          drain: quietDrain("finite hooks drain"),
        }),
      },
      "@codant/core/mcp": {
        McpManager: class {
          close = quiet("finite MCP close");
          drain = quietDrain("finite MCP drain");
          connect() {
            return deny("S4 unrelated MCP connect forbidden");
          }
        },
      },
    },
    globals: {
      ...base.globals,
      AbortController,
      process: Object.freeze({ ...base.globals.process, pid: 4242 }),
      setInterval(callback, delay) {
        if (
          typeof callback !== "function" ||
          ![100, 1800000].includes(delay) ||
          intervals.size >= 2
        )
          return deny("unknown S4 interval");
        const handle = Object.freeze({
          id: ++intervalId,
          unref() {
            return this;
          },
        });
        intervals.set(handle, { callback, closed: false });
        return handle;
      },
      clearInterval(handle) {
        if (handle === undefined) return;
        const original = intervals.get(handle);
        if (!original) return deny("unknown S4 original interval");
        original.closed = true;
      },
    },
    configure(value) {
      assert.equal(configuration.sandboxNetwork.mode, "off");
      configuration = value;
    },
    completeDaemonClose(server) {
      assert.ok(
        daemonServers.includes(server) &&
          !server.original.closed &&
          typeof server.original.close === "function",
      );
      server.original.closed = true;
      server.emit("close");
      server.original.close();
    },
    finish() {
      assert.ok(
        [...intervals.values()].every((original) => original.closed),
        "original factory intervals remain owned",
      );
      assert.ok(
        daemonServers.every((server) => server.original.closed),
        "original daemon transport remains owned",
      );
      assert.ok(
        [...locks.values()].every((lock) => lock.releases === 1),
        "original lock confirmation remains owned",
      );
      base.finish();
    },
  };
  return ports;
}
