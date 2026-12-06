import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";
import type * as Fs from "node:fs/promises";
import type * as Net from "node:net";
import type * as Http from "node:http";
import type * as Https from "node:https";
import type * as Tls from "node:tls";
import type * as Platform from "@codant/core/platform";

import { QueenAnt } from "@codant/core/ant";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import type * as Bus from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";
import { McpManager } from "@codant/core/mcp";
import type { HookEngine } from "@codant/core/hooks";
import type * as Hooks from "@codant/core/hooks";
import { HttpConnectProxy } from "@codant/core/sandbox";
import type { NetworkAccess } from "@codant/core/sandbox";
import type * as SqlitePrivacy from "../src/sqlite-outbox-privacy.js";
import { createDefaultSwarm } from "../src/default-swarm.js";
import { classifyDaemonStartupFailure, startDaemon } from "../src/daemon.js";
import { ScoutRuntime } from "../src/scout.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";

const lifecycle = vi.hoisted(() => ({
  closed: [] as string[],
  taskConstructions: 0,
  privacyFailure: undefined as Error | undefined,
  privacyConfirmed: false,
  privacyPaths: [] as Array<{ root: string; directory: string; database: string }>,
  ioFailures: [] as Error[],
  hooks: undefined as HookEngine | undefined,
  scoutHooks: undefined as HookEngine | undefined,
  scoutNetwork: undefined as NetworkAccess | undefined,
  failAt: "",
  startupFailure: new Error("startup failure"),
  closeFailures: new Map<string, Error>(),
  listeningFailure: false,
  lockOwner: "",
  proxyEnvWrites: 0,
  onFatal: undefined as ((error: Error) => void) | undefined,
  scoutFatal: undefined as ((error: Error) => void) | undefined,
  configWait: undefined as Promise<void> | undefined,
  serverReady: undefined as (() => void) | undefined,
  serverFailed: undefined as ((error: Error) => void) | undefined,
  delayServer: false,
  accept: undefined as ((socket: Net.Socket) => void) | undefined,
  mcpDrain: undefined as Promise<void> | undefined,
  drainStarted: false,
  drainFailure: undefined as Error | undefined,
  proxyDrain: undefined as Promise<void> | undefined,
  proxyDraining: false,
  scoutDrain: undefined as Promise<void> | undefined,
  scoutDraining: false,
  scoutHasWork: false,
  onClose: undefined as ((name: string) => void) | undefined,
  listenDeferred: undefined as
    { promise: Promise<number>; resolve: (port: number) => void } | undefined,
  close(name: string): void {
    this.closed.push(name);
    this.onClose?.(name);
    const error = this.closeFailures.get(name);
    if (error) throw error;
  },
  open(name: string): void {
    if (this.failAt === name) throw this.startupFailure;
  },
}));
function denyNetwork(message: string): never {
  const failure = new Error(message);
  lifecycle.ioFailures.push(failure);
  throw failure;
}
vi.mock("@codant/core/bus", async (original) => {
  const actual = await original<typeof Bus>();
  return {
    ...actual,
    inspectWindowsStartupDirectory: () => undefined,
    TaskStore: class {
      constructor() {
        lifecycle.taskConstructions += 1;
      }
      close(): void {
        lifecycle.close("tasks");
      }
    },
    PheromoneBus: class extends actual.PheromoneBus {
      constructor(
        clock: Bus.Clock,
        options: ConstructorParameters<typeof actual.PheromoneBus>[1] = {},
      ) {
        const inMemory = { ...options };
        delete inMemory.store;
        super(clock, inMemory);
      }
    },
  };
});
vi.mock("@codant/core/platform", async (original) => {
  const actual = await original<typeof Platform>();
  return {
    ...actual,
    isClosedWindowsRuntimePrivacyRejection: async (error: unknown) =>
      error === lifecycle.privacyFailure && lifecycle.privacyConfirmed,
  };
});
vi.mock("../src/sqlite-outbox-privacy.js", async (original) => {
  const actual = await original<typeof SqlitePrivacy>();
  return {
    ...actual,
    inspectSqliteOutbox: async (
      paths: { root: string; directory: string; database: string },
      allowMissing: boolean,
    ) => {
      if (paths.directory !== paths.root) return actual.inspectSqliteOutbox(paths, allowMissing);
      expect(allowMissing).toBe(true);
      lifecycle.privacyPaths.push(paths);
      if (lifecycle.privacyFailure !== undefined) throw lifecycle.privacyFailure;
      return undefined;
    },
  };
});
vi.mock("@codant/core/model", () => ({
  ModelClient: class {
    bind = vi.fn();
  },
  loadUserConfig: async () => {
    await lifecycle.configWait;
    return {
      mcpServers: { memory: { url: "memory" } },
      sandboxNetwork: { mode: "proxy", allowed_domains: [], denied_domains: [] },
      configSource: "default-swarm-owner-fixture",
    };
  },
  discoverIntoConfig: async () => undefined,
}));
vi.mock("@codant/core/hooks", async (original) => ({
  ...(await original<typeof Hooks>()),
  initHooks: () => lifecycle.hooks,
}));
vi.mock("@codant/core/memory", () => ({
  MemoryStore: class {
    root = "unused-memory";
    restoreSettings(): void {
      lifecycle.open("settings");
    }
    close(): void {
      lifecycle.close("memory");
    }
  },
  CompactionAudit: {
    open(): { close(): void } {
      lifecycle.open("audit");
      return { close: () => lifecycle.close("audit") };
    },
  },
  JobQueue: {
    open(): { close(): void } {
      lifecycle.open("queue");
      return { close: () => lifecycle.close("queue") };
    },
  },
}));
vi.mock("@codant/core/mcp", () => ({
  McpManager: class {
    async connect(): Promise<void> {}
    async drain(): Promise<void> {
      lifecycle.drainStarted = true;
      await lifecycle.mcpDrain;
      if (lifecycle.drainFailure) throw lifecycle.drainFailure;
    }
    close(): void {
      lifecycle.close("mcp");
    }
  },
}));
// Keep the actual NetworkAccess/HttpConnectProxy owners; only their physical IO is finite.
vi.mock("node:http", async (original) => ({
  ...(await original<typeof Http>()),
  request: (): never => {
    denyNetwork("No fixture HTTP requests");
  },
  createServer: (options: { maxHeaderSize: number }, listener: Http.RequestListener) => {
    if (options.maxHeaderSize !== 16384 || typeof listener !== "function")
      denyNetwork("Unknown fixture proxy server");
    const server = new (class extends EventEmitter {
      listening = false;
      listen(port: number, host: string, ready: () => void): this {
        if (port !== 0 || host !== "127.0.0.1") denyNetwork("Unknown proxy listener");
        const originalReady = lifecycle.listenDeferred?.promise ?? Promise.resolve(1234);
        void originalReady.then(
          () => {
            this.listening = true;
            ready();
          },
          (cause: unknown) => this.emit("error", cause),
        );
        return this;
      }
      address() {
        return this.listening ? { port: 1234, address: "127.0.0.1", family: "IPv4" } : null;
      }
      close(done?: (error?: Error) => void): this {
        lifecycle.close("proxy");
        lifecycle.proxyDraining = true;
        if (!this.listening) {
          queueMicrotask(() =>
            done?.(Object.assign(new Error("Not listening"), { code: "ERR_SERVER_NOT_RUNNING" })),
          );
        } else {
          const originalDrain = lifecycle.proxyDrain;
          const confirm = () => {
            this.listening = false;
            done?.();
            this.emit("close");
          };
          if (originalDrain === undefined) confirm();
          else void originalDrain.then(confirm, (cause: unknown) => this.emit("error", cause));
        }
        return this;
      }
    })();
    server.on("request", listener);
    return server;
  },
}));
vi.mock("node:https", async (original) => ({
  ...(await original<typeof Https>()),
  request: (): never => {
    denyNetwork("No fixture HTTPS requests");
  },
}));
vi.mock("node:tls", async (original) => ({
  ...(await original<typeof Tls>()),
  connect: (): never => {
    denyNetwork("No fixture TLS");
  },
}));
vi.mock("node:dns/promises", () => ({
  lookup: (): never => {
    denyNetwork("No fixture DNS");
  },
}));
vi.mock("../src/swarm-hub.js", () => ({
  SwarmHub: class {
    constructor(options: { onFatal: (error: Error) => void }) {
      lifecycle.onFatal = options.onFatal;
    }
    dispose(): void {
      lifecycle.close("hub");
    }
  },
}));
vi.mock("../src/task-facts.js", () => ({ recoverInterruptedRoots: () => [] }));
vi.mock("../src/scout.js", () => ({
  ScoutRuntime: class {
    constructor(deps: {
      onFatal: (error: Error) => void;
      hooks?: HookEngine;
      network?: NetworkAccess;
    }) {
      lifecycle.scoutHooks = deps.hooks;
      lifecycle.scoutNetwork = deps.network;
      lifecycle.open("scout");
      lifecycle.scoutFatal = deps.onFatal;
    }
    stop(): void {
      lifecycle.close("scout");
    }
    async drain(): Promise<void> {
      lifecycle.scoutDraining = true;
      await lifecycle.scoutDrain;
    }
    hasActiveWork(): boolean {
      return lifecycle.scoutHasWork;
    }
    sessions = {
      setMcpManager(): void {},
      async sweepExpired(): Promise<number> {
        return 0;
      },
    };
    setProxyEnv(): void {
      lifecycle.proxyEnvWrites += 1;
    }
    setApprovalNotifier(): void {}
    delegateBridge(): undefined {
      return undefined;
    }
    async sweepMemories(): Promise<void> {}
  },
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof Fs>()),
  mkdir: async () => undefined,
  lstat: async () => ({
    dev: 1,
    ino: 1,
    mode: 0o700,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  }),
  open: async () => ({
    stat: async () => ({ dev: 1, ino: 1 }),
    writeFile: async (owner: string) => {
      lifecycle.lockOwner = owner;
    },
    close: async () => {
      lifecycle.close("lock-handle");
    },
  }),
  readFile: async () => lifecycle.lockOwner,
  unlink: async () => {
    lifecycle.close("lock");
  }, // In-memory observation only; no filesystem deletion.
  chmod: async () => undefined,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  connect: (): never => {
    denyNetwork("No fixture upstream connection");
  },
  createConnection: (): never => {
    denyNetwork("No fixture upstream connection");
  },
  createServer: (_options: unknown, accept: (socket: Net.Socket) => void) => {
    lifecycle.accept = accept;
    return new (class extends EventEmitter {
      listening = false;
      listen(_endpoint: string, ready: () => void): this {
        if (lifecycle.delayServer) {
          lifecycle.serverReady = () => {
            this.listening = true;
            ready();
          };
          lifecycle.serverFailed = (error) => {
            this.emit("error", error);
          };
          return this;
        }
        if (lifecycle.listeningFailure) this.emit("error", lifecycle.startupFailure);
        else {
          this.listening = true;
          ready();
        }
        return this;
      }
      close(done: (error?: Error) => void): void {
        this.listening = false;
        lifecycle.closed.push("server");
        done(lifecycle.closeFailures.get("server"));
      }
    })();
  },
}));

beforeEach(() => {
  lifecycle.closed = [];
  lifecycle.taskConstructions = 0;
  lifecycle.privacyFailure = undefined;
  lifecycle.privacyConfirmed = false;
  lifecycle.privacyPaths = [];
  lifecycle.hooks = undefined;
  lifecycle.scoutHooks = undefined;
  lifecycle.scoutNetwork = undefined;
  lifecycle.failAt = "";
  lifecycle.closeFailures.clear();
  lifecycle.listeningFailure = false;
  lifecycle.proxyEnvWrites = 0;
  lifecycle.listenDeferred = undefined;
  lifecycle.onFatal = undefined;
  lifecycle.scoutFatal = undefined;
  lifecycle.configWait = undefined;
  lifecycle.serverReady = undefined;
  lifecycle.serverFailed = undefined;
  lifecycle.delayServer = false;
  lifecycle.accept = undefined;
  lifecycle.mcpDrain = undefined;
  lifecycle.drainStarted = false;
  lifecycle.drainFailure = undefined;
  lifecycle.proxyDrain = undefined;
  lifecycle.proxyDraining = false;
  lifecycle.scoutDrain = undefined;
  lifecycle.scoutDraining = false;
  lifecycle.scoutHasWork = false;
  lifecycle.onClose = undefined;
  vi.useFakeTimers();
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.spyOn(QueenAnt.prototype, "stopReaper").mockImplementation(() => lifecycle.close("queen"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (lifecycle.ioFailures.length > 0)
    throw new AggregateError(lifecycle.ioFailures.splice(0), "Unknown finite network port");
});

async function listeningProxy(): Promise<HttpConnectProxy> {
  const proxy = new HttpConnectProxy({ policy: {} });
  await proxy.listen();
  return proxy;
}

describe("default swarm resource ownership", () => {
  it.runIf(process.platform === "win32")(
    "rejects a confirmed task storage privacy failure before opening the database or lock",
    async () => {
      lifecycle.privacyFailure = new Error("original private rejection");
      lifecycle.privacyConfirmed = true;
      const error = await startDaemon({
        dataDirectory: "unused-owner-fixture",
        idleExitMs: 0,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).cause).toBe(lifecycle.privacyFailure);
      expect(classifyDaemonStartupFailure(error)).toEqual({
        version: 1,
        kind: "runtime_directory",
      });
      expect(lifecycle.taskConstructions).toBe(0);
      expect(lifecycle.closed).not.toContain("lock");
      expect(lifecycle.privacyPaths).toHaveLength(1);
      expect(lifecycle.privacyPaths[0]?.root).toBe(lifecycle.privacyPaths[0]?.directory);
      expect(lifecycle.privacyPaths[0]?.database).toMatch(/task-state\.sqlite$/u);
    },
  );

  it.runIf(process.platform === "win32")(
    "retains an unconfirmed task storage failure without publishing a directory diagnostic",
    async () => {
      lifecycle.privacyFailure = new Error("native release unconfirmed");
      const error = await startDaemon({
        dataDirectory: "unused-owner-fixture",
        idleExitMs: 0,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).cause).toBe(lifecycle.privacyFailure);
      expect(classifyDaemonStartupFailure(error)).toBeUndefined();
      expect(lifecycle.taskConstructions).toBe(0);
      expect(lifecycle.closed).not.toContain("lock");
    },
  );
  it.each(["scout", "mcp"])(
    "shutdown RPC owner drains pending %s before releasing storage",
    async (unit) => {
      let release!: () => void;
      const pending = new Promise<void>((done) => {
        release = done;
      });
      if (unit === "scout") lifecycle.scoutDrain = pending;
      else lifecycle.mcpDrain = pending;
      const daemon = await startDaemon({ dataDirectory: "unused-owner-fixture", idleExitMs: 0 });
      let completed = false;
      void daemon.closed.then(() => {
        completed = true;
      });
      const frames: { id: string; result?: { accepted?: boolean }; error?: { code: number } }[] =
        [];
      const socket = new Duplex({
        read() {},
        write(bytes: Buffer, _encoding, done) {
          frames.push(JSON.parse(bytes.toString()) as (typeof frames)[number]);
          done();
        },
      });
      lifecycle.accept?.(socket as Net.Socket);
      const send = (id: string, method: string, params: unknown) =>
        socket.push(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      try {
        send("init", "daemon/initialize", { protocolVersion: "0.3" });
        await vi.advanceTimersByTimeAsync(0);
        expect(frames.find((frame) => frame.id === "init")?.error).toBeUndefined();
        send("stop", "daemon/shutdown", { instanceId: daemon.instanceId });
        send("again", "daemon/shutdown", { instanceId: daemon.instanceId });
        await vi.advanceTimersByTimeAsync(0);
        expect(frames.find((frame) => frame.id === "stop")?.result?.accepted).toBe(true);
        expect(lifecycle.closed).toContain("scout");
        expect(lifecycle.closed).not.toContain("tasks");
        expect(lifecycle.closed).not.toContain("lock");
        expect(completed).toBe(false);
        send("new", "task/submit", { real: true, title: "must not run" });
        await vi.advanceTimersByTimeAsync(0);
        expect(frames.find((frame) => frame.id === "new")?.error?.code).toBe(-32004);
        release();
        const closing = daemon.close();
        expect(daemon.close()).toBe(closing);
        await closing;
        await daemon.closed;
        expect(completed).toBe(true);
        expect(lifecycle.closed.filter((name) => name === "scout")).toHaveLength(1);
        expect(lifecycle.closed.filter((name) => name === "tasks")).toHaveLength(1);
        expect(lifecycle.closed.at(-1)).toBe("lock");
      } finally {
        release();
        socket.destroy();
        await daemon.close();
      }
    },
  );
  it("does not idle-exit while an owned review or merge is physically pending", async () => {
    const bus = new PheromoneBus(new FakeClock()),
      modelClient = new ModelClient();
    const daemon = await startDaemon({
      dataDirectory: "unused-owner-fixture",
      idleExitMs: 10,
      swarm: { bus, modelClient, scoutRuntime: new ScoutRuntime({ bus, modelClient }) },
    });
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, done) {
        done();
      },
    });
    lifecycle.scoutHasWork = true;
    lifecycle.accept?.(socket as Net.Socket);
    socket.destroy();
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(lifecycle.closed).not.toContain("server");
      lifecycle.scoutHasWork = false;
      await vi.advanceTimersByTimeAsync(10);
      expect(lifecycle.closed).toContain("server");
      expect(daemon.closed).toBeInstanceOf(Promise);
      await daemon.closed;
    } finally {
      await daemon.close();
    }
  });
  it.each([false, true])(
    "awaits actual Scout/session work before database/lock (injected=%s)",
    async (injected) => {
      let release!: () => void;
      lifecycle.scoutDrain = new Promise<void>((resolve) => {
        release = resolve;
      });
      const bus = new PheromoneBus(new FakeClock()),
        modelClient = new ModelClient();
      const daemon = await startDaemon({
        dataDirectory: "unused-owner-fixture",
        idleExitMs: 0,
        ...(injected
          ? { swarm: { bus, modelClient, scoutRuntime: new ScoutRuntime({ bus, modelClient }) } }
          : {}),
      });
      const closing = daemon.close();
      try {
        await vi.waitFor(() => expect(lifecycle.scoutDraining).toBe(true));
        expect(lifecycle.closed).toContain("scout");
        expect(lifecycle.closed).not.toContain("tasks");
        expect(lifecycle.closed).not.toContain("lock");
      } finally {
        release();
        await closing;
      }
      expect(lifecycle.closed.at(-1)).toBe("lock");
    },
  );
  it.each([false, true])(
    "stops resources synchronously before returning the reentrant daemon close (injected=%s)",
    async (injected) => {
      const unexpected = (): Promise<never> => Promise.reject(new Error("Unexpected session call"));
      const scout = {
        stop: () => lifecycle.close("scout"),
        memory: undefined,
        runHunt: () => {
          throw new Error("Unexpected hunt");
        },
        sessions: {
          start: unexpected,
          send: unexpected,
          resume: unexpected,
          exit: unexpected,
          refresh: unexpected,
          listSaved: unexpected,
          compact: unexpected,
        },
      } satisfies ScoutRuntimeLike;
      const daemon = await startDaemon({
        dataDirectory: "unused-owner-fixture",
        idleExitMs: 0,
        ...(injected
          ? {
              swarm: {
                bus: new PheromoneBus(new FakeClock()),
                modelClient: new ModelClient(),
                scoutRuntime: scout,
                mcpManager: new McpManager(),
                httpProxy: await listeningProxy(),
              },
            }
          : {}),
      });
      let reentered: Promise<void> | undefined;
      lifecycle.onClose = (name) => {
        if (name === "scout") reentered = daemon.close();
      };
      const closing = daemon.close();
      try {
        expect(lifecycle.closed).toEqual(expect.arrayContaining(["scout", "mcp", "proxy"]));
        expect(reentered).toBe(closing);
      } finally {
        await closing;
      }
    },
  );
  it.each([false, true])(
    "waits for actual proxy drain before database/lock (injected=%s)",
    async (injected) => {
      let release!: () => void;
      lifecycle.proxyDrain = new Promise<void>((resolve) => {
        release = resolve;
      });
      const daemon = await startDaemon({
        dataDirectory: "unused-owner-fixture",
        idleExitMs: 0,
        ...(injected
          ? {
              swarm: {
                bus: new PheromoneBus(new FakeClock()),
                modelClient: new ModelClient(),
                httpProxy: await listeningProxy(),
              },
            }
          : {}),
      });
      const closing = daemon.close();
      try {
        await vi.waitFor(() => expect(lifecycle.proxyDraining).toBe(true));
        expect(lifecycle.closed).toContain("proxy");
        expect(lifecycle.closed).not.toContain("tasks");
        expect(lifecycle.closed).not.toContain("lock");
      } finally {
        release();
        await closing;
      }
      expect(lifecycle.closed.at(-1)).toBe("lock");
    },
  );
  it("owns the exact engine passed to Scout and waits for its real drain before databases", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.fn(),
      drain = vi.fn(() => gate);
    const hooks = { close, drain } as unknown as HookEngine;
    lifecycle.hooks = hooks;
    const created = await createDefaultSwarm("unused-owner-fixture");
    expect(lifecycle.scoutHooks).toBe(hooks);
    lifecycle.hooks = undefined;
    const closing = created.close();
    expect(lifecycle.closed).toContain("scout");
    expect(lifecycle.closed).toContain("mcp");
    try {
      await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
      expect(close).toHaveBeenCalledOnce();
      expect(lifecycle.closed).not.toContain("tasks");
    } finally {
      release();
      await closing;
    }
    expect(lifecycle.closed.at(-1)).toBe("tasks");
  });
  it.each([false, true])(
    "stops all dispatch owners then waits for MCP drain before databases or lock (injected=%s)",
    async (injected) => {
      let release = (): void => undefined;
      lifecycle.mcpDrain = new Promise<void>((resolve) => {
        release = resolve;
      });
      const daemon = await startDaemon({
        dataDirectory: "unused-owner-fixture",
        idleExitMs: 0,
        ...(injected
          ? {
              swarm: {
                bus: new PheromoneBus(new FakeClock()),
                modelClient: new ModelClient(),
                mcpManager: new McpManager(),
              },
            }
          : {}),
      });
      const closing = daemon.close();
      await vi.waitFor(() => expect(lifecycle.drainStarted).toBe(true));
      expect(lifecycle.closed).toContain("mcp");
      if (!injected) expect(lifecycle.closed).toContain("proxy");
      expect(lifecycle.closed).not.toContain("memory");
      expect(lifecycle.closed).not.toContain("tasks");
      expect(lifecycle.closed).not.toContain("lock");
      release();
      await closing;
      expect(lifecycle.closed.at(-1)).toBe("lock");
    },
  );

  it("attempts drain even if close fails and retains both errors before closing the store", async () => {
    const created = await createDefaultSwarm("unused-owner-fixture");
    const closeError = new Error("close failed"),
      drainError = new Error("drain failed");
    lifecycle.closeFailures.set("mcp", closeError);
    lifecycle.drainFailure = drainError;
    await expect(created.close()).rejects.toMatchObject({ errors: [closeError, drainError] });
    expect(lifecycle.drainStarted).toBe(true);
    expect(lifecycle.closed.at(-1)).toBe("tasks");
  });
  it("keeps real session cards and queued turns alive while excluding only the resident queen", async () => {
    const bus = new PheromoneBus(new FakeClock());
    const taskId = bus.submit({ title: "active session turn" }).id;
    const queenTask = bus.submit({ title: "resident queen" }).id;
    bus.claim(taskId, "session-ant");
    bus.claim(queenTask, "queen");
    const sessions = { activeTurns: 0, list: () => [{ taskId }] };
    const daemon = await startDaemon({
      dataDirectory: "unused-owner-fixture",
      idleExitMs: 10,
      swarm: {
        bus,
        modelClient: new ModelClient(),
        queen: { taskId: queenTask, stopReaper() {} } as QueenAnt,
        scoutRuntime: { sessions } as unknown as ScoutRuntimeLike,
      },
    });
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, done) {
        done();
      },
    });
    lifecycle.accept?.(socket as Net.Socket);
    socket.destroy();
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(lifecycle.closed).not.toContain("server");
      bus.cancel(taskId, "fixture completes turn");
      sessions.activeTurns = 1;
      await vi.advanceTimersByTimeAsync(10);
      expect(lifecycle.closed).not.toContain("server");
      sessions.activeTurns = 0;
      await vi.advanceTimersByTimeAsync(10);
      expect(lifecycle.closed).toContain("server");
    } finally {
      await daemon.close();
    }
  });

  it("does not construct later resources after fatal storage failure during config loading", async () => {
    let resume = (): void => undefined;
    lifecycle.configWait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const creating = createDefaultSwarm("unused-owner-fixture");
    await vi.waitFor(() => expect(lifecycle.onFatal).toBeDefined());
    const failure = new BusStorageError(new Error("early storage fault"));
    lifecycle.onFatal?.(failure);
    resume();
    await expect(creating).rejects.toBe(failure);
    expect(lifecycle.closed).toEqual(["hub", "memory", "tasks"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ready", "error"] as const)(
    "keeps the first storage cause and lock until pending listen settles with %s",
    async (result) => {
      lifecycle.delayServer = true;
      const starting = startDaemon({ dataDirectory: "unused-owner-fixture", idleExitMs: 0 });
      const failure = new BusStorageError(new Error("listen storage fault"));
      await vi.waitFor(() => expect(lifecycle.serverReady).toBeDefined());
      lifecycle.onFatal?.(failure);
      await Promise.resolve();
      expect(lifecycle.closed).not.toContain("lock");
      if (result === "ready") lifecycle.serverReady?.();
      else lifecycle.serverFailed?.(new Error("late listen failure"));
      await expect(starting).rejects.toBe(failure);
      expect(lifecycle.closed.slice(-2)).toEqual(["lock-handle", "lock"]);
      expect(lifecycle.closed.includes("server")).toBe(result === "ready");
    },
  );

  it("closes the running daemon on sweep failure even when an owned disposer fails", async () => {
    const daemon = await startDaemon({ dataDirectory: "unused-owner-fixture", idleExitMs: 0 });
    const failure = new BusStorageError(new Error("sweep storage fault"));
    vi.spyOn(PheromoneBus.prototype, "sweep").mockImplementation(() => {
      throw failure;
    });
    lifecycle.closeFailures.set("mcp", new Error("close failure"));
    vi.spyOn(process.stderr, "write").mockImplementation(() => {
      throw new Error("stderr failed");
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(lifecycle.closed).toContain("lock");
    await expect(daemon.close()).rejects.toBeInstanceOf(AggregateError);
    expect(lifecycle.closed.slice(-3)).toEqual(["server", "lock-handle", "lock"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("routes idle work-query failure through shutdown without an uncaught timer error", async () => {
    const daemon = await startDaemon({ dataDirectory: "unused-owner-fixture", idleExitMs: 10 });
    const failure = new BusStorageError(new Error("idle storage fault"));
    vi.spyOn(PheromoneBus.prototype, "hasActiveWork").mockImplementation(() => {
      throw failure;
    });
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, done) {
        done();
      },
    });
    lifecycle.accept?.(socket as Net.Socket);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(10);
    expect(lifecycle.closed).toContain("lock");
    await daemon.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still releases the borrowed daemon lock when idle failure notification and stderr both throw", async () => {
    const bus = new PheromoneBus(new FakeClock());
    const onFatal = vi.fn(() => {
      throw new Error("notification failed");
    });
    const daemon = await startDaemon({
      dataDirectory: "unused-owner-fixture",
      idleExitMs: 10,
      swarm: { bus, modelClient: new ModelClient(), onFatal },
    });
    vi.spyOn(bus, "hasActiveWork").mockImplementation(() => {
      throw new BusStorageError(new Error("idle read failed"));
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => {
      throw new Error("stderr failed");
    });
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, done) {
        done();
      },
    });
    lifecycle.accept?.(socket as Net.Socket);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(10);
    expect(onFatal).toHaveBeenCalledOnce();
    expect(lifecycle.closed).toEqual(["server", "lock-handle", "lock"]);
    await daemon.close();
  });

  it("owns every successfully constructed resource and shares one close promise", async () => {
    const created = await createDefaultSwarm("unused-owner-fixture");
    expect(lifecycle.scoutFatal).toBe(lifecycle.onFatal);
    expect(created.swarm.network).toBe(lifecycle.scoutNetwork);
    expect(vi.getTimerCount()).toBe(2);
    const closing = created.close();
    expect(created.close()).toBe(closing);
    await closing;
    expect(lifecycle.closed).toEqual([
      "proxy",
      "hub",
      "scout",
      "queen",
      "mcp",
      "queue",
      "audit",
      "memory",
      "tasks",
    ]);
    expect(vi.getTimerCount()).toBe(0);
    expect(created.close()).toBe(closing);
  });

  it.each([
    ["settings", ["hub", "memory", "tasks"]],
    ["audit", ["proxy", "hub", "mcp", "memory", "tasks"]],
    ["queue", ["proxy", "hub", "mcp", "audit", "memory", "tasks"]],
    ["scout", ["proxy", "hub", "queen", "mcp", "queue", "audit", "memory", "tasks"]],
  ] as const)("rolls back partial construction at %s", async (stage, closed) => {
    lifecycle.failAt = stage;
    await expect(createDefaultSwarm("unused-owner-fixture")).rejects.toBe(lifecycle.startupFailure);
    expect(lifecycle.closed).toEqual(closed);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("attempts every close after individual failures and retains the same rejected promise", async () => {
    const created = await createDefaultSwarm("unused-owner-fixture");
    const mcp = new Error("mcp close");
    const queue = new Error("queue close");
    lifecycle.closeFailures.set("mcp", mcp);
    lifecycle.closeFailures.set("queue", queue);
    const closing = created.close();
    await expect(closing).rejects.toMatchObject({ errors: [mcp, queue] });
    expect(created.close()).toBe(closing);
    expect(lifecycle.closed).toEqual([
      "proxy",
      "hub",
      "scout",
      "queen",
      "mcp",
      "queue",
      "audit",
      "memory",
      "tasks",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the startup cause when rollback also fails", async () => {
    lifecycle.failAt = "queue";
    lifecycle.closeFailures.set("mcp", new Error("cleanup failed"));
    await expect(createDefaultSwarm("unused-owner-fixture")).rejects.toMatchObject({
      cause: lifecycle.startupFailure,
      errors: [lifecycle.startupFailure, expect.any(AggregateError)],
    });
    expect(lifecycle.closed).toEqual(["proxy", "hub", "mcp", "audit", "memory", "tasks"]);
  });

  it("closes a proxy whose listen resolves late without changing a stopped runtime", async () => {
    let resolve: (port: number) => void = () => undefined;
    const promise = new Promise<number>((done) => {
      resolve = done;
    });
    lifecycle.listenDeferred = { promise, resolve };
    const created = await createDefaultSwarm("unused-owner-fixture");
    const network = created.swarm.network;
    if (network === undefined) throw new Error("Missing original factory network");
    let settled = false;
    const closing = created.close().then(() => {
      settled = true;
    });
    expect(network.state).toBe("closing");
    expect(created.resourcesConfirmed).toBe(false);
    await Promise.resolve();
    expect(settled).toBe(false);
    resolve(1234);
    await promise;
    await closing;
    await expect(network.ready).rejects.toThrow();
    expect(network.state).toBe("closed");
    expect(lifecycle.proxyEnvWrites).toBe(0);
    expect(lifecycle.closed.filter((name) => name === "proxy")).toHaveLength(1);
  });

  it("uses the owner for daemon shutdown and releases the mock lock last despite close errors", async () => {
    const daemon = await startDaemon({ dataDirectory: "unused-owner-fixture", idleExitMs: 0 });
    lifecycle.closeFailures.set("mcp", new Error("mcp close"));
    lifecycle.closeFailures.set("server", new Error("server close"));
    const closing = daemon.close();
    expect(daemon.close()).toBe(closing);
    await expect(closing).rejects.toBeInstanceOf(AggregateError);
    await expect(daemon.closed).rejects.toBeInstanceOf(AggregateError);
    expect(lifecycle.closed).toEqual([
      "proxy",
      "hub",
      "scout",
      "queen",
      "mcp",
      "queue",
      "audit",
      "memory",
      "tasks",
      "server",
      "lock-handle",
      "lock",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("daemon lifecycle closed preserves fatal failure even when drain succeeds", async () => {
    const daemon = await startDaemon({ dataDirectory: "unused-owner-fixture", idleExitMs: 0 });
    const fatal = new BusStorageError(new Error("fixture storage failure"));
    lifecycle.onFatal?.(fatal);
    await daemon.close();
    await expect(daemon.closed).rejects.toBe(fatal);
    expect(lifecycle.closed.at(-1)).toBe("lock");
  });
  it("uses the same owner cleanup after listen failure without losing the startup cause", async () => {
    lifecycle.listeningFailure = true;
    lifecycle.closeFailures.set("queue", new Error("queue close"));
    await expect(
      startDaemon({ dataDirectory: "unused-owner-fixture", idleExitMs: 0 }),
    ).rejects.toMatchObject({ cause: lifecycle.startupFailure });
    expect(lifecycle.closed).toEqual([
      "proxy",
      "hub",
      "scout",
      "queen",
      "mcp",
      "queue",
      "audit",
      "memory",
      "tasks",
      "lock-handle",
      "lock",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not construct or close owned resources for an injected swarm", async () => {
    const bus = new PheromoneBus(new FakeClock());
    const daemon = await startDaemon({
      dataDirectory: "unused-owner-fixture",
      idleExitMs: 0,
      swarm: { bus, modelClient: new ModelClient() },
    });
    await daemon.close();
    expect(lifecycle.closed).toEqual(["server", "lock-handle", "lock"]);
    expect(() => bus.submit({ title: "caller still owns bus" })).not.toThrow();
  });

  it("retains factory startup failure when the final mock lock release also fails", async () => {
    lifecycle.failAt = "settings";
    const lockFailure = new Error("lock release failed");
    lifecycle.closeFailures.set("lock", lockFailure);
    await expect(startDaemon({ dataDirectory: "unused-owner-fixture" })).rejects.toMatchObject({
      cause: lifecycle.startupFailure,
      errors: [lifecycle.startupFailure, lockFailure],
    });
    expect(lifecycle.closed).toEqual(["hub", "memory", "tasks", "lock-handle", "lock"]);
  });
});
