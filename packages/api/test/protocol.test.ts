import { once } from "node:events";
import { appendFile, mkdir, mkdtemp } from "node:fs/promises";
import { createConnection, Socket } from "node:net";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimePaths } from "@codant/core/platform";

import { pingDaemon } from "../src/client.js";
import "./fixtures/offline.js";
import { acceptConnection } from "../src/connection.js";
import { startDaemon } from "../src/daemon.js";
import type { Daemon } from "../src/daemon.js";
import { MAX_FRAME_BYTES } from "../src/framing.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";

// Keep real IPC, including pingDaemon's clients, but retain every original close receipt.
const transport = vi.hoisted(() => {
  const sockets = new Map<Socket, Promise<void>>();
  const denied: string[] = [];
  const deny = (operation: string): never => {
    denied.push(operation);
    throw new Error("Protocol fixture forbids " + operation);
  };
  const own = (socket: Socket): Socket => {
    sockets.set(socket, new Promise<void>((resolve) => socket.once("close", () => resolve())));
    socket.on("error", () => socket.destroy());
    return socket;
  };
  return { sockets, own, denied, deny, endpoint: undefined as string | undefined };
});
vi.mock("node:net", async (original) => {
  const net = await original<typeof Net>();
  const connect = (...args: Parameters<typeof net.createConnection>): Socket => {
    if (typeof args[0] !== "string" || args[0] !== transport.endpoint)
      return transport.deny("non-fixture IPC endpoint");
    return transport.own(net.createConnection(...args));
  };
  return {
    ...net,
    createConnection: connect,
    connect,
    createServer: (...args: Parameters<typeof net.createServer>) => {
      const server = net.createServer(...args);
      const listen = server.listen.bind(server);
      vi.spyOn(server, "listen").mockImplementation((...values: Parameters<typeof listen>) => {
        if (typeof values[0] !== "string" || values[0] !== transport.endpoint)
          return transport.deny("non-fixture IPC listener");
        return listen(...values);
      });
      return server;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: () => transport.deny("spawn"),
  spawnSync: () => transport.deny("spawnSync"),
  exec: () => transport.deny("exec"),
  execSync: () => transport.deny("execSync"),
  execFile: () => transport.deny("execFile"),
  execFileSync: () => transport.deny("execFileSync"),
  fork: () => transport.deny("fork"),
}));

let root: string;
let daemon: Daemon | undefined;
const daemons = new Map<Daemon, { closed: Promise<void>; close?: Promise<void> }>();
const swarms = new Set<ReturnType<typeof createTestSwarm>>();
const drains = new Map<ReturnType<typeof createTestSwarm>["modelClient"], Promise<void>>();
const readers = new Map<ReturnType<typeof createInterface>, Promise<void>>();
const denied = transport.denied;
let startupFailure: unknown;
let retained: AggregateError | undefined;

function offlineSwarm(): ReturnType<typeof createTestSwarm> {
  const swarm = createTestSwarm();
  swarms.add(swarm);
  const drain = swarm.modelClient.drain.bind(swarm.modelClient);
  vi.spyOn(swarm.modelClient, "drain").mockImplementation(() => {
    const original = drain();
    drains.set(swarm.modelClient, original);
    void original.catch(() => undefined);
    return original;
  });
  swarm.modelClient.list = async () => transport.deny("model list/config");
  swarm.modelClient.bind = async () => transport.deny("model binding/network");
  swarm.taskExecutor.submit = async () => transport.deny("task execution");
  return swarm;
}

function runningDaemon(): Daemon {
  if (!daemon) throw new Error("Protocol fixture daemon did not start");
  return daemon;
}

function closed(socket: Socket): Promise<void> {
  const receipt = transport.sockets.get(socket);
  if (!receipt) throw new Error("Socket lacks its original close receipt");
  return receipt;
}

function readLines(socket: Socket): NodeJS.AsyncIterator<string> {
  const reader = createInterface({ input: socket });
  readers.set(reader, new Promise<void>((resolve) => reader.once("close", () => resolve())));
  return reader[Symbol.asyncIterator]();
}

beforeEach(async () => {
  if (retained !== undefined) throw retained;
  daemon = undefined;
  if (daemons.size || swarms.size || drains.size || readers.size || transport.sockets.size)
    throw new Error("Previous protocol fixture resources remain unconfirmed");
  expect(denied).toEqual([]);
  // Retained after the test; only the daemon may release its own lock/socket during shutdown.
  const fixture = await mkdtemp(
    join(process.env["CODANT_ACCEPTANCE_FIXTURE"] ?? tmpdir(), "codant-protocol-"),
  );
  const temp = join(fixture, "temp");
  await mkdir(temp);
  root = join(fixture, "data");
  vi.stubEnv("TEMP", temp);
  vi.stubEnv("TMP", temp);
  vi.stubEnv("TMPDIR", temp);
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(fixture, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(fixture, "auth.toml"));
  vi.stubGlobal("fetch", () => transport.deny("fetch"));
  transport.endpoint = runtimePaths(root).endpoint;
  const swarm = offlineSwarm();
  try {
    daemon = await startDaemon({ dataDirectory: root, swarm });
    daemons.set(daemon, { closed: daemon.closed });
    void daemon.closed.catch(() => undefined);
  } catch (error) {
    startupFailure = error;
    throw error;
  }
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = startupFailure === undefined ? [] : [startupFailure];
  const attempt = async (operation: () => void | Promise<void>): Promise<void> => {
    try {
      await operation();
    } catch (cause) {
      failures.push(cause);
    }
  };
  for (const [reader, receipt] of readers)
    await attempt(async () => {
      reader.close();
      await receipt;
    });
  for (const [socket, receipt] of transport.sockets)
    await attempt(async () => {
      socket.destroy();
      await receipt;
      expect(socket.destroyed).toBe(true);
    });
  for (const [original, observed] of daemons) {
    await attempt(async () => {
      observed.close ??= original.close();
      await observed.close;
    });
    await attempt(() => observed.closed);
  }
  // Daemon failures never skip the same injected owners' remaining cleanup.
  for (const swarm of swarms) {
    await attempt(() => swarm.runtime.stop());
    await attempt(async () => {
      const original = drains.get(swarm.modelClient) ?? swarm.modelClient.drain();
      await original;
      expect(drains.get(swarm.modelClient)).toBe(original);
      expect(swarm.modelClient.hasActiveWork).toBe(false);
      expect(swarm.modelClient.capacitySnapshot().status).toBe("closed");
    });
  }
  await attempt(() => expect(denied).toEqual([]));
  if (failures.length) {
    retained = new AggregateError(failures, "Protocol fixture cleanup failed at " + root, {
      cause: failures[0],
    });
    try {
      const diagnostic = inspect(retained, {
        depth: 6,
        maxArrayLength: 16,
        maxStringLength: 256,
        customInspect: false,
        getters: false,
      });
      await appendFile(
        join(dirname(root), "protocol-close-diagnostic.txt"),
        diagnostic.slice(0, 4096) + (diagnostic.length > 4096 ? "\n[truncated]\n" : "\n"),
      );
    } catch (diagnosticFailure) {
      retained = new AggregateError(
        [retained, diagnosticFailure],
        "Protocol cleanup and original diagnostic failed",
        { cause: retained },
      );
    }
    throw retained;
  }
  readers.clear();
  transport.sockets.clear();
  daemons.clear();
  swarms.clear();
  drains.clear();
  transport.endpoint = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function connect(): Promise<Socket> {
  const socket = createConnection(runningDaemon().endpoint);
  await once(socket, "connect");
  return socket;
}

describe("JSON-RPC profile over real IPC", () => {
  it("enforces handshake and error rules without replying to notifications", async () => {
    const socket = await connect();
    const lines = readLines(socket);
    async function call(method: string, params: unknown): Promise<unknown> {
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: "request", method, params }) + "\n");
      const next = await lines.next();
      if (next.done) throw new Error("Connection closed unexpectedly");
      return JSON.parse(next.value) as unknown;
    }
    socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "daemon/initialize",
        params: { protocolVersion: "0.1" },
      }) + "\n",
    );
    expect(await call("daemon/ping", {})).toMatchObject({ id: "request", error: { code: -32002 } });
    expect(await call("daemon/initialize", { protocolVersion: "999" })).toMatchObject({
      error: { code: -32001 },
    });
    const initialized = await call("daemon/initialize", { protocolVersion: "0.1" });
    expect(initialized).toMatchObject({
      result: {
        instanceId: runningDaemon().instanceId,
        capabilities: [
          "daemon/ping",
          "task/submit",
          "task/get",
          "task/list",
          "task/cancel",
          "bus/state",
          "bus/subscribe",
          "model/list",
          "model/test",
          "session/start",
          "session/send",
          "session/event",
          "session/list",
          "session/compact",
          "session/context",
          "session/refresh",
          "session/exit",
          "session/resume",
          "approval/respond",
          "mode/set",
          "memory/save",
          "memory/list",
          "memory/show",
          "memory/forget",
          "memory/set",
          "memory/rollback",
          "session/interrupt",
          "swarm/interrupt",
          "swarm/message",
          "mcp/status",
          "swarm/snapshot",
          "swarm/subscribe",
        ],
      },
    });
    expect(initialized).toHaveProperty(
      "result.capabilities",
      expect.not.arrayContaining(["skills/list"]),
    );
    expect(initialized).toHaveProperty(
      "result.capabilities",
      expect.not.arrayContaining(["skills/toggle"]),
    );
    expect(await call("daemon/initialize", { protocolVersion: "0.1" })).toMatchObject({
      error: { code: -32003 },
    });
    expect(await call("missing/method", {})).toMatchObject({ error: { code: -32601 } });
    expect(await call("daemon/ping", { unexpected: true })).toMatchObject({
      error: { code: -32602 },
    });
    expect(await call("daemon/ping", {})).toMatchObject({
      result: { instanceId: runningDaemon().instanceId },
    });
  });

  it("reports malformed JSON and invalid batch/id without reflecting input", async () => {
    const socket = await connect();
    const lines = readLines(socket);
    for (const [frame, code] of [
      ["{secret", -32700],
      ["[]", -32600],
      ['{"jsonrpc":"2.0","id":1,"method":"daemon/ping"}', -32600],
    ] as const) {
      socket.write(frame + "\n");
      const response = await lines.next();
      expect(response.done).toBe(false);
      expect(JSON.parse(response.value ?? "null")).toMatchObject({ id: null, error: { code } });
      expect(response.value).not.toContain("secret");
    }
    expect((await pingDaemon(root)).instanceId).toBe(runningDaemon().instanceId);
  });

  it("disconnects oversized and invalid UTF-8 peers while healthy clients continue", async () => {
    for (const frame of [Buffer.alloc(MAX_FRAME_BYTES + 1, 32), Buffer.from([255, 10])]) {
      const socket = await connect();
      socket.write(frame);
      await closed(socket);
      expect((await pingDaemon(root)).instanceId).toBe(runningDaemon().instanceId);
    }
  });

  it("closes a peer that never initializes within the handshake deadline", async () => {
    const socket = await connect();
    await closed(socket);
    expect((await pingDaemon(root)).instanceId).toBe(runningDaemon().instanceId);
  });

  it("refuses excess connections without evicting the 64 accepted peers", async () => {
    const accepted = await Promise.all(Array.from({ length: 64 }, () => connect()));
    const excess = createConnection(runningDaemon().endpoint);
    await closed(excess);
    expect(accepted.every((socket) => !socket.destroyed)).toBe(true);
    const first = accepted[0];
    if (!first) throw new Error("No accepted connection");
    const lines = readLines(first);
    first.write(
      '{"jsonrpc":"2.0","id":"a","method":"daemon/initialize","params":{"protocolVersion":"0.1"}}\n',
    );
    expect(JSON.parse((await lines.next()).value ?? "null")).toMatchObject({
      result: { instanceId: runningDaemon().instanceId },
    });
  });

  it("closes a stream whose outgoing queue exceeds the frame budget", () => {
    const socket = transport.own(new Socket());
    Object.defineProperty(socket, "writableLength", { value: MAX_FRAME_BYTES });
    acceptConnection(socket, "instance", offlineSwarm());
    socket.emit(
      "data",
      Buffer.from('{"jsonrpc":"2.0","id":"a","method":"daemon/ping","params":{}}\n'),
    );
    expect(socket.destroyed).toBe(true);
  });
});
