/** Actual daemon lifecycle; filesystem, transport and swarm leaves are finite RAM. */
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DaemonCloseError, startDaemon } from "../src/daemon.js";
import type { Daemon } from "../src/daemon.js";

const ram = vi.hoisted(() => ({
  accept: undefined as ((socket: Socket) => void) | undefined,
  lock: "",
  unlinks: 0,
  logsClosed: false,
  serverCloses: 0,
  swarmClosed: false,
  listenFailure: false,
  sessionInputsFailure: false,
  onFatal: undefined as ((error: Error) => void) | undefined,
  closeGate: undefined as Promise<void> | undefined,
  normalShutdown: [] as (() => boolean)[],
  normalShutdownAtEntry: [] as (boolean | undefined)[],
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in daemon socket RAM fixture");
  }),
}));
vi.mock("@codant/core/platform", () => ({
  dataRoot: () => "/ram/wiki129",
  runtimePaths: () => ({
    directory: "/ram/wiki129/run",
    lock: "/ram/wiki129/run/daemon.lock",
    endpoint: "ram-pipe",
    unixSocket: false,
  }),
}));
vi.mock("../src/runtime-logs.js", () => ({
  RuntimeLogs: class {
    readonly runtimeId = "wiki129-original-owner";
    get physicallyClosed(): boolean {
      return ram.logsClosed;
    }
    daemon(): void {}
    async close(): Promise<void> {
      ram.logsClosed = true;
    }
  },
}));
vi.mock("../src/daemon-diagnostics.js", () => ({ captureDaemonDiagnostics: ram.denied }));
vi.mock("../src/connection.js", () => ({ acceptConnection: vi.fn() }));
vi.mock("../src/session-input-transfer.js", () => ({
  SessionInputTransferPool: class {
    close(): void {
      if (ram.sessionInputsFailure) throw new Error("synthetic session input close failure");
    }
  },
}));
vi.mock("../src/default-swarm.js", () => ({
  createDefaultSwarm: async (_directory: string, onFatal: (error: Error) => void) => {
    ram.onFatal = onFatal;
    return {
      swarm: {},
      hasActiveWork: false,
      get resourcesConfirmed(): boolean {
        return ram.swarmClosed;
      },
      close: async (normalShutdown?: () => boolean) => {
        // This RAM swarm records qualification only; it does not run memory jobs.
        ram.normalShutdownAtEntry.push(normalShutdown?.());
        if (normalShutdown) ram.normalShutdown.push(normalShutdown);
        await ram.closeGate;
        ram.swarmClosed = true;
      },
    };
  },
}));
vi.mock("node:fs/promises", () => ({
  mkdir: async (path: string) => expect(path).toBe("/ram/wiki129/run"),
  lstat: async (path: string) => {
    expect(["/ram/wiki129/run", "/ram/wiki129/run/daemon.lock"]).toContain(path);
    return { dev: 1, ino: 2, isDirectory: () => true, isSymbolicLink: () => false };
  },
  open: async (path: string, flags: string) => {
    expect(path).toBe("/ram/wiki129/run/daemon.lock");
    expect(flags).toBe("wx");
    return {
      stat: async () => ({ dev: 1, ino: 2 }),
      writeFile: async (owner: string) => {
        ram.lock = owner;
      },
      sync: async () => undefined,
      close: async () => undefined,
    };
  },
  readFile: async (path: string) => {
    expect(path).toBe("/ram/wiki129/run/daemon.lock");
    return ram.lock;
  },
  unlink: async (path: string) => {
    expect(path).toBe("/ram/wiki129/run/daemon.lock");
    ram.unlinks++;
  },
  chmod: ram.denied,
  rm: ram.denied,
  writeFile: ram.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ram.denied,
  exec: ram.denied,
  execFile: ram.denied,
  fork: ram.denied,
}));
vi.mock("node:net", () => ({
  createServer: (_options: unknown, accept: (socket: Socket) => void) => {
    ram.accept = accept;
    return new (class extends EventEmitter {
      listen(_endpoint: string, ready: () => void): void {
        if (ram.listenFailure)
          void Promise.resolve().then(() =>
            this.emit("error", new Error("synthetic listen failure")),
          );
        else ready();
      }
      close(done: (error?: Error) => void): void {
        ram.serverCloses++;
        this.emit("close");
        done();
      }
    })();
  },
  connect: ram.denied,
  createConnection: ram.denied,
}));

class OriginalSocket extends EventEmitter {
  readonly failure = new Error("original destroy failure");
  throws = false;
  synchronous = false;
  destroyCalls = 0;
  destroy(): this {
    this.destroyCalls++;
    if (this.throws) throw this.failure;
    if (this.synchronous) this.emit("close");
    return this;
  }
}
const originalDaemons: Daemon[] = [];
const originalSockets: OriginalSocket[] = [];
async function fixtureDaemon(): Promise<Daemon> {
  const daemon = await startDaemon({ dataDirectory: "/ram/wiki129", idleExitMs: 0 });
  originalDaemons.push(daemon);
  return daemon;
}
function acceptSocket(): OriginalSocket {
  const socket = new OriginalSocket();
  originalSockets.push(socket);
  if (!ram.accept) throw new Error("RAM server was not started");
  ram.accept(socket as unknown as Socket);
  return socket;
}
beforeEach(() => {
  ram.lock = "";
  ram.unlinks = 0;
  ram.logsClosed = false;
  ram.serverCloses = 0;
  ram.swarmClosed = false;
  ram.listenFailure = false;
  ram.sessionInputsFailure = false;
  ram.onFatal = undefined;
  ram.closeGate = undefined;
  ram.normalShutdown.length = 0;
  ram.normalShutdownAtEntry.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("fetch", ram.denied);
});
afterEach(async () => {
  try {
    for (const socket of originalSockets.splice(0)) socket.emit("close");
    for (const daemon of originalDaemons.splice(0)) {
      try {
        await daemon.close();
      } catch (error) {
        if (!(error instanceof DaemonCloseError)) throw error;
        await error.confirmClose();
      }
    }
    expect(ram.denied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("waits for both original socket close events after the server has closed", async () => {
  const daemon = await fixtureDaemon();
  const first = acceptSocket();
  const second = acceptSocket();
  second.synchronous = true;
  let settled = false;
  const closing = daemon.close().then(() => {
    settled = true;
  });
  void closing.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(ram.serverCloses).toBe(1);
  expect(second.destroyCalls).toBe(1);
  expect(first.destroyCalls).toBe(1);
  expect(settled).toBe(false);
  expect(ram.unlinks).toBe(0);
  expect(ram.logsClosed).toBe(false);
  first.emit("close");
  await closing;
  await daemon.closed;
  expect(ram.unlinks).toBe(1);
  expect(ram.logsClosed).toBe(true);
  expect(first.listenerCount("close")).toBe(0);
  expect(second.listenerCount("close")).toBe(0);
});

it("retains a timed out original socket and lock until late close and explicit owner retry", async () => {
  const daemon = await fixtureDaemon();
  const socket = acceptSocket();
  const closing = daemon.close().catch((error: unknown) => error);
  expect(ram.normalShutdownAtEntry[0]).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  const error = await closing;
  expect(error).toBeInstanceOf(DaemonCloseError);
  if (!(error instanceof DaemonCloseError)) throw new Error("Missing original close capability");
  expect(error.errors).toContainEqual(
    new Error("Original daemon socket close remains unconfirmed"),
  );
  expect(ram.unlinks).toBe(0);
  expect(ram.logsClosed).toBe(false);
  expect(socket.listenerCount("close")).toBe(1);
  socket.emit("close");
  await error.confirmClose();
  expect(ram.unlinks).toBe(1);
  await expect(daemon.closed).rejects.toBe(error);
  expect(socket.listenerCount("close")).toBe(0);
});

it("preserves a synchronous destroy error and cleans only its own waiter", async () => {
  const daemon = await fixtureDaemon();
  const socket = acceptSocket();
  socket.throws = true;
  const error: unknown = await daemon.close().catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(DaemonCloseError);
  if (!(error instanceof DaemonCloseError)) throw new Error("Missing original close capability");
  expect(error.errors).toContain(socket.failure);
  expect(ram.unlinks).toBe(0);
  expect(socket.listenerCount("close")).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
  socket.emit("close");
  await error.confirmClose();
  await expect(daemon.closed).rejects.toBe(error);
  expect(ram.unlinks).toBe(1);
});

it("DDD19 revokes normal-close qualification when external storage fails during drain", async () => {
  const daemon = await fixtureDaemon();
  let resume: () => void = () => undefined;
  ram.closeGate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const closing = daemon.close();
  const failure = new Error("synthetic external storage failure");
  try {
    const qualification = ram.normalShutdown[0];
    if (!qualification || !ram.onFatal) throw new Error("missing original daemon qualification");
    expect(qualification()).toBe(true);
    ram.onFatal(failure);
    expect(qualification()).toBe(false);
  } finally {
    resume();
  }
  await closing;
  await expect(daemon.closed).rejects.toBe(failure);
});

it("DDD19 refuses settlement after a session input failure and on the close retry", async () => {
  const daemon = await fixtureDaemon();
  ram.sessionInputsFailure = true;
  const error: unknown = await daemon.close().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(DaemonCloseError);
  if (!(error instanceof DaemonCloseError)) throw new Error("missing original close capability");
  expect(ram.normalShutdown[0]?.()).toBe(false);
  ram.sessionInputsFailure = false;
  await error.confirmClose();
  expect(ram.normalShutdown[1]?.()).toBe(false);
  await expect(daemon.closed).rejects.toBe(error);
});

it("DDD19 refuses settlement during daemon startup rollback", async () => {
  ram.listenFailure = true;
  await expect(startDaemon({ dataDirectory: "/ram/wiki129", idleExitMs: 0 })).rejects.toThrow(
    "synthetic listen failure",
  );
  expect(ram.normalShutdown[0]?.()).toBe(false);
});
