import type { Socket } from "node:net";
import type * as FileSystem from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import { Duplex } from "node:stream";
import { resolve } from "node:path";

import { AntRegistry, Mailbox, QueenAnt, SessionManager } from "@codant/core/ant";
import type * as CoreAnt from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { acceptConnection } from "../src/connection.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";
import { SessionEventRouter } from "../src/session-events.js";
import type { SessionEventWriter } from "../src/session-events.js";
import { DesktopRuntime } from "../src/desktop-runtime.js";

/** Actual compiled public core and API lifecycle; business/OS boundaries are finite RAM. */
const ram = vi.hoisted(() => ({
  denied: vi.fn((operation: string): never => {
    throw new Error(`Residency fixture forbids ${operation}`);
  }),
  drains: new Map<string, { entered: () => void; wait: Promise<void> }>(),
  sandboxes: new Map<string, { entered: () => void; wait: Promise<void> }>(),
  payloads: new Map<string, string[]>(),
}));

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof FileSystem>()),
  open: () => ram.denied("native file open"),
  readFile: () => ram.denied("native file read"),
  writeFile: () => ram.denied("native file write"),
  mkdir: () => ram.denied("native directory creation"),
  rename: () => ram.denied("native rename"),
  rm: () => ram.denied("native deletion"),
  realpath: async (path: string) => path,
  stat: async () => ({ isDirectory: () => true }),
  lstat: async () => {
    throw Object.assign(new Error("RAM missing source"), { code: "ENOENT" });
  },
  readdir: async () => [],
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: () => ram.denied("native process"),
  exec: () => ram.denied("native command"),
  execFile: () => ram.denied("native executable"),
}));
vi.mock("../../core/dist/ant/context.js", async (original) => ({
  ...(await original<typeof CoreAnt>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));
vi.mock("../../core/dist/ant/worker.js", () => ({
  WorkerAnt: class {
    readonly id: string;
    readonly readFileState = new Map();
    constructor(input: { id: string }) {
      this.id = input.id;
    }
    runMessage(): never {
      return ram.denied("model/worker turn");
    }
    stopSandbox(): void {}
    async drainSandbox(): Promise<void> {
      const gate = ram.sandboxes.get(this.id);
      gate?.entered();
      await gate?.wait;
    }
    assertSandboxSettled(): void {}
  },
}));
vi.mock("../../core/dist/ant/session-history-writer.js", () => ({
  SessionHistoryWriter: class {
    readonly dir: string;
    readonly hasUnconfirmedWork = false;
    constructor(
      dir: string,
      readonly sessionId: string,
    ) {
      this.dir = resolve(dir);
    }
    async append(payload: string): Promise<void> {
      expect(Buffer.byteLength(payload)).toBeLessThan(16_384);
      const records = ram.payloads.get(this.sessionId) ?? [];
      expect(records.length).toBeLessThan(16);
      records.push(payload);
      ram.payloads.set(this.sessionId, records);
    }
    async recover(): Promise<void> {}
    async drain(): Promise<void> {
      const gate = ram.drains.get(this.sessionId);
      gate?.entered();
      await gate?.wait;
    }
    async hasPending(): Promise<boolean> {
      return false;
    }
  },
}));
vi.mock("../../core/dist/ant/history-catalog.js", async (original) => ({
  ...(await original<typeof CoreAnt>()),
  findSavedSessionFile: async (_dir: string, id: string) =>
    ram.payloads.has(id) ? { id, size: 1, mtimeMs: 1, dev: 1n, ino: 1n } : undefined,
}));
vi.mock("../../core/dist/ant/history-manager.js", async (original) => ({
  ...(await original<typeof CoreAnt>()),
  loadModelHistory: async () => ({
    items: [
      {
        id: "RAM-record",
        createdAt: 1,
        source: "user",
        message: { role: "user", content: "RAM saved history" },
      },
    ],
    adoptions: [],
    legacyCompactCount: 0,
  }),
}));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}
const flush = () => new Promise<void>((done) => setImmediate(done));
type Frame = { id?: string; result?: { sessionId?: string }; error?: { code: number } };

function connection(
  runtime: ScoutRuntimeLike,
  bus: PheromoneBus,
  models: ModelClient,
  router: SessionEventRouter,
) {
  const frames: Frame[] = [],
    pendingWrites: (() => void)[] = [];
  let hold = false,
    next = 0;
  const socket = new Duplex({
    allowHalfOpen: true,
    read() {},
    write(chunk: Buffer, _encoding, complete) {
      expect(frames.length).toBeLessThan(64);
      frames.push(JSON.parse(chunk.toString("utf8")) as Frame);
      if (hold) pendingWrites.push(complete);
      else complete();
    },
  });
  acceptConnection(socket as Socket, "RAM-daemon", {
    bus,
    modelClient: models,
    scoutRuntime: runtime,
    sessionEvents: router,
  });
  const request = (method: string, params: unknown = {}) => {
    const id = `RAM-rpc-${++next}`;
    socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
    return id;
  };
  const rpc = async (method: string, params: unknown = {}) => {
    const id = request(method, params);
    for (let turns = 0; turns < 8; turns++) {
      await flush();
      const frame = frames.find((value) => value.id === id);
      if (frame !== undefined) {
        expect(frame.error).toBeUndefined();
        return frame.result;
      }
    }
    throw new Error(`RAM RPC did not settle: ${method}`);
  };
  return {
    socket,
    request,
    rpc,
    holdWrites: () => {
      hold = true;
    },
    releaseWrites: () => {
      hold = false;
      for (const complete of pendingWrites.splice(0)) complete();
    },
  };
}

function fixture(withQueen = true) {
  const bus = new PheromoneBus(new FakeClock()),
    registry = new AntRegistry(),
    mailbox = new Mailbox();
  const router = new SessionEventRouter(),
    models = new ModelClient();
  models.readProjectDocConfig = async () => ({ rootMarkers: [".git"], fallbackFilenames: [] });
  models.bind = async () => ram.denied("model binding/credentials");
  const nest = bus.submit({ title: "RAM nest", acceptance: "RAM lifetime" });
  const lease = bus.claim(nest.id, "queen");
  const failures: unknown[] = [];
  const queen: QueenAnt | undefined = withQueen
    ? new QueenAnt({
        bus,
        registry,
        mailbox,
        modelClient: models,
        taskId: nest.id,
        generation: lease.generation,
        onReap: (ant, current) => sessions.reapIdleAnt(ant, current),
        onError: (error) => failures.push(error),
      })
    : undefined;
  const sessions: SessionManager = new SessionManager({
    bus,
    registry,
    modelClient: models,
    ...(queen === undefined ? {} : { queen }),
    isSessionAttached: (id) => router.hasLiveSessionBinding(id),
  });
  queen?.startReaperCycle();
  const desktop = new DesktopRuntime(bus, sessions);
  const runtime = {
    sessions,
    desktop,
    runHunt: () => ram.denied("hunt/model task"),
    settlePendingApprovals: () => undefined,
  } as unknown as ScoutRuntimeLike;
  const connections: ReturnType<typeof connection>[] = [],
    releases: (() => void)[] = [];
  const f = {
    sessions,
    registry,
    router,
    runtime,
    desktop,
    failures,
    async connect() {
      const conn = connection(runtime, bus, models, router);
      connections.push(conn);
      await conn.rpc("daemon/initialize", { protocolVersion: "0.4" });
      return conn;
    },
    holdHistory(id: string) {
      const entered = gate(),
        closing = gate();
      releases.push(closing.release);
      ram.drains.set(id, { entered: entered.release, wait: closing.promise });
      return { entered: entered.promise, release: closing.release };
    },
    holdSandbox(id: string) {
      const entered = gate(),
        closing = gate();
      releases.push(closing.release);
      ram.sandboxes.set(id, { entered: entered.release, wait: closing.promise });
      return { entered: entered.promise, release: closing.release };
    },
    async cleanup() {
      for (const release of releases) release();
      ram.drains.clear();
      ram.sandboxes.clear();
      for (const conn of connections) {
        conn.releaseWrites();
        conn.socket.destroy();
      }
      await flush();
      queen?.close();
      await queen?.drain();
      await sessions.drain();
      desktop.stop();
      await desktop.drain();
      await models.drain();
      expect(registry.list()).toHaveLength(0);
      expect(sessions.hasActiveWork).toBe(false);
    },
  };
  owned.push(f);
  return f;
}
const owned: { cleanup(): Promise<void> }[] = [];
const workspace = resolve("RAM-residency-workspace");

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(new Date("2026-10-14T00:00:00Z"));
  vi.stubEnv("CODANT_DATA_DIR", "C:/codant-ram-residency");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => ram.denied("network"));
  ram.denied.mockClear();
  ram.payloads.clear();
});
afterEach(async () => {
  const outcomes = await Promise.allSettled(owned.splice(0).map((f) => f.cleanup()));
  expect(outcomes.every((result) => result.status === "fulfilled")).toBe(true);
  expect(ram.denied).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("workspace matching is read-only and belongs to the attached live session", async () => {
  const f = fixture(false);
  const conn = await f.connect();
  const started = await conn.rpc("session/start", { cwd: workspace });
  const sessionId = started?.sessionId;
  if (sessionId === undefined) throw new Error("Missing original Session");
  const proof = { sessionId, workspaceRoot: workspace };
  const original = f.sessions.get(sessionId);

  expect(await conn.rpc("session/workspaceMatch", proof)).toEqual({ matches: false });
  await conn.rpc("session/attach", { sessionId });
  expect(await conn.rpc("session/workspaceMatch", proof)).toEqual({ matches: true });
  expect(
    await conn.rpc("session/workspaceMatch", {
      ...proof,
      workspaceRoot: resolve("RAM-different-workspace"),
    }),
  ).toEqual({ matches: false });
  expect(f.sessions.get(sessionId)).toBe(original);

  await conn.rpc("session/start", { cwd: workspace });
  expect(await conn.rpc("session/workspaceMatch", proof)).toEqual({ matches: false });
});

describe("WIKI126 original selected Session residency", () => {
  it("retains an initial RPC-started Session across actual Queen idle cycles and resume/attach", async () => {
    const f = fixture(),
      conn = await f.connect();
    const started = await conn.rpc("session/start", { cwd: workspace });
    const id = started?.sessionId;
    expect(id).toBeTypeOf("string");
    if (id === undefined) throw new Error("Missing original Session");
    const original = f.sessions.get(id);
    expect(f.router.hasLiveSessionBinding(id)).toBe(true);
    await vi.advanceTimersByTimeAsync(360_001);
    expect(f.sessions.get(id)).toBe(original);
    expect(f.registry.list()).toHaveLength(1);
    await conn.rpc("session/resume", { sessionId: id, cwd: workspace });
    await conn.rpc("session/attach", { sessionId: id });
    expect(f.sessions.get(id)).toBe(original);
    expect(f.router.hasLiveSessionBinding(id)).toBe(true);
    expect(f.failures).toEqual([]);
  });

  it("keeps multiple real clients but excludes plain exec/task writers and EOF awaiting its write callback", async () => {
    const f = fixture(),
      first = await f.connect(),
      second = await f.connect();
    const id = (await first.rpc("session/start", { cwd: workspace }))?.sessionId;
    if (id === undefined) throw new Error("Missing Session");
    await second.rpc("session/attach", { sessionId: id });
    first.socket.destroy();
    await flush();
    expect(f.router.hasLiveSessionBinding(id)).toBe(true);
    const observer: SessionEventWriter = {
      alive: true,
      backlogged: () => false,
      writeNotification: () => undefined,
    };
    f.router.bind(id, observer); // ExecRuntime's event-only form.
    f.router.bindTask(id, observer);
    second.holdWrites();
    second.request("daemon/ping");
    second.socket.push(null);
    await flush();
    expect(second.socket.writableEnded).toBe(false);
    expect(f.router.hasLiveSessionBinding(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(360_001);
    expect(f.sessions.get(id)).toBeUndefined();
    f.router.unbind(observer);
    second.releaseWrites();
    expect(f.failures).toEqual([]);
  });

  it("revokes an idle close decision when a current binding appears before final history confirmation", async () => {
    const f = fixture();
    const original = await f.sessions.start(workspace);
    const entry = f.sessions.get(original.id),
      holding = f.holdHistory(original.id);
    const ant = f.registry.list()[0];
    if (entry === undefined || ant === undefined) throw new Error("Missing original residency");
    const reaping = f.sessions.reapIdleAnt(ant, () => true);
    await holding.entered;
    const writer: SessionEventWriter = {
      alive: true,
      backlogged: () => false,
      writeNotification: () => undefined,
    };
    f.router.bind(original.id, writer, () => f.sessions.get(original.id) === entry);
    holding.release();
    expect(await reaping).toBe(false);
    expect(f.sessions.get(original.id)).toBe(entry);
    expect(f.registry.list()).toHaveLength(1);
    f.router.unbind(writer);
    const failure = new Error("RAM owner state unknown");
    f.router.bind(original.id, writer, () => {
      throw failure;
    });
    expect(() => f.sessions.reapIdleAnt(ant, () => true)).toThrow(failure);
    expect(f.sessions.get(original.id)).toBe(entry);
    f.router.unbind(writer);
    const afterSeal = f.holdSandbox(entry.scout.id);
    const finalClose = f.sessions.reapIdleAnt(ant, () => true);
    await afterSeal.entered;
    f.router.bind(original.id, writer, () => f.sessions.get(original.id) === entry);
    expect(f.router.hasLiveSessionBinding(original.id)).toBe(true);
    afterSeal.release();
    expect(await finalClose).toBe(true);
    expect(f.sessions.get(original.id)).toBeUndefined();
    expect(f.router.hasLiveSessionBinding(original.id)).toBe(false);
    f.router.unbind(writer);
  });

  it("allows explicit RPC exit and excludes an old binding after cold restore, including the library fallback", async () => {
    const f = fixture(false),
      conn = await f.connect();
    const id = (await conn.rpc("session/start", { cwd: workspace }))?.sessionId;
    if (id === undefined) throw new Error("Missing Session");
    const original = f.sessions.get(id);
    if (original === undefined) throw new Error("Missing original Session");
    f.sessions.setPermissionMode(id, "auto");
    const oldAccess = f.desktop.acquire({}, id, () => undefined);
    original.session.history.push({ role: "user", content: "RAM saved history" });
    const stale: SessionEventWriter = {
      alive: true,
      backlogged: () => false,
      writeNotification: () => undefined,
    };
    f.router.bind(id, stale, () => f.sessions.get(id) === original);
    await vi.advanceTimersByTimeAsync(660_001); // Existing library limit is 600s, checked every 60s.
    expect(f.sessions.get(id)).toBe(original);
    await conn.rpc("session/exit", { sessionId: id });
    expect(f.sessions.get(id)).toBeUndefined();
    expect(f.router.hasLiveSessionBinding(id)).toBe(false);
    const restored = await f.sessions.resume(id, workspace);
    expect(restored.id).toBe(id);
    expect(f.sessions.get(id)).not.toBe(original);
    expect(f.sessions.status(id).permissionMode).toBe("confirm");
    expect(() =>
      oldAccess.targets({ sessionId: id, operation: "list", targetKind: "window" }),
    ).toThrow("宿主访问已撤销");
    expect(f.router.hasLiveSessionBinding(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(660_001);
    expect(f.sessions.get(id)).toBeUndefined();
    f.router.unbind(stale);
  });
});
