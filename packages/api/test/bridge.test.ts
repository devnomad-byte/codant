import { createServer } from "node:net";
import type { Socket } from "node:net";
import type { Server } from "node:net";
import type * as Net from "node:net";

import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PassThrough, Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runtimePaths } from "@codant/core/platform";

import "./fixtures/offline.js";
import { runBridge } from "../src/bridge.js";
import type { BridgeOptions } from "../src/bridge.js";
import { pingDaemon } from "../src/client.js";
import { DaemonCloseError, startDaemon } from "../src/daemon.js";
import type { Daemon } from "../src/daemon.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";

// Preserve real IPC, including runBridge/pingDaemon's original client sockets.
const transport = vi.hoisted(() => {
  const sockets = new Map<Socket, Promise<void>>();
  let stopping = false;
  const own = (socket: Socket): void => {
    sockets.set(
      socket,
      new Promise<void>((resolve) =>
        socket.once("close", () => {
          sockets.delete(socket);
          resolve();
        }),
      ),
    );
    socket.on("error", () => socket.destroy());
    if (stopping) socket.destroy();
  };
  return {
    sockets,
    own,
    start: () => {
      stopping = false;
    },
    stop: () => {
      stopping = true;
    },
  };
});
vi.mock("node:net", async (original) => {
  const net = await original<typeof Net>();
  return {
    ...net,
    createConnection: (...args: Parameters<typeof net.createConnection>) => {
      const socket = net.createConnection(...args);
      transport.own(socket);
      return socket;
    },
  };
});

const streams = new Map<PassThrough | Writable, Promise<void>>();
const servers = new Map<Server, { closed: boolean; receipt: Promise<void> }>();
const timers = new Map<NodeJS.Timeout, () => void>();
const bridges = new Map<Promise<number>, Promise<PromiseSettledResult<number>>>();
const daemons = new Set<Daemon>();
const unconfirmedDaemons = new Map<DaemonCloseError, Daemon | undefined>();
const swarms = new Set<ReturnType<typeof createTestSwarm>>();
const denied: string[] = [];
const serverFailures: unknown[] = [];
let closing = false;

const PROTOCOL_VERSION = "0.1";

function ownStream<T extends PassThrough | Writable>(stream: T): T {
  streams.set(stream, new Promise<void>((resolve) => stream.once("close", () => resolve())));
  stream.on("error", () => stream.destroy());
  return stream;
}

function fakeStdin(): PassThrough {
  return ownStream(new PassThrough());
}

function bridge(options: BridgeOptions): Promise<number> {
  const original = runBridge(options);
  // Observe immediately, even when an assertion fails before the test awaits this run.
  bridges.set(
    original,
    original.then(
      (value) => ({ status: "fulfilled", value }),
      (reason: unknown) => ({ status: "rejected", reason }),
    ),
  );
  return original;
}

function delay(callback: () => void, ms: number, cancel: () => void = () => undefined): void {
  if (closing) {
    cancel();
    return;
  }
  const timer = setTimeout(() => {
    timers.delete(timer);
    callback();
  }, ms);
  timers.set(timer, cancel);
}

async function startOfflineDaemon(dataDirectory: string): Promise<Daemon> {
  const swarm = createTestSwarm();
  swarms.add(swarm);
  const forbid = (operation: string): never => {
    denied.push(operation);
    throw new Error("Bridge fixture forbids " + operation);
  };
  swarm.modelClient.list = async () => forbid("model list/config");
  swarm.modelClient.bind = async () => forbid("model binding/network");
  swarm.taskExecutor.submit = async () => forbid("task execution");
  try {
    const daemon = await startDaemon({ dataDirectory, swarm });
    daemons.add(daemon);
    return daemon;
  } catch (error) {
    if (error instanceof DaemonCloseError) unconfirmedDaemons.set(error, undefined);
    throw error;
  }
}

async function closeDaemon(original: Daemon): Promise<void> {
  try {
    await original.close();
    daemons.delete(original);
  } catch (error) {
    if (error instanceof DaemonCloseError) unconfirmedDaemons.set(error, original);
    throw error;
  }
}

interface Collector {
  readonly stream: Writable;
  readonly text: () => string;
  readonly bytes: () => Buffer;
}

function collectStdout(): Collector {
  const chunks: Buffer[] = [];
  const stream = ownStream(
    new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        callback(null);
      },
    }),
  );
  return {
    stream,
    text: () => Buffer.concat(chunks).toString("utf8"),
    bytes: () => Buffer.concat(chunks),
  };
}

async function echoServer(endpoint: string): Promise<Server> {
  const server = createServer((socket) => socket.pipe(socket));
  return listen(server, endpoint);
}

function trackServer(server: Server): void {
  const owner = { closed: false, receipt: Promise.resolve() };
  owner.receipt = new Promise<void>((resolve) =>
    server.once("close", () => {
      owner.closed = true;
      resolve();
    }),
  );
  servers.set(server, owner);
  server.prependListener("connection", transport.own);
  server.on("error", (error) => serverFailures.push(error));
}

async function listen(server: Server, endpoint: string): Promise<Server> {
  trackServer(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

async function closeServer(server: Server): Promise<void> {
  const owner = servers.get(server);
  if (!owner) throw new Error("Fixture server lacks its original close receipt");
  if (!owner.closed) {
    await new Promise<void>((resolve, reject) =>
      server.close((error?: NodeJS.ErrnoException) => {
        if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
        else resolve();
      }),
    );
    await owner.receipt;
  }
  servers.delete(server);
}

async function waitLine(out: Collector, index: number, timeoutMs = 4000): Promise<string> {
  const started = Date.now();
  for (;;) {
    if (closing) throw new Error("Bridge fixture closed while waiting for output");
    const lines = out
      .text()
      .split("\n")
      .filter((line) => line.length > 0);
    if (lines.length > index) return lines[index] ?? "";
    if (Date.now() - started > timeoutMs) throw new Error(`waitLine timeout for line ${index}`);
    await new Promise<void>((resolve) => delay(resolve, 20, resolve));
  }
}

function rpcLine(id: string, method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

describe("runBridge (DDD 03 B01/B05–B07)", () => {
  let root: string;

  beforeEach(async () => {
    if (
      streams.size ||
      servers.size ||
      timers.size ||
      bridges.size ||
      daemons.size ||
      unconfirmedDaemons.size ||
      swarms.size ||
      transport.sockets.size
    )
      throw new Error("Previous bridge fixture resources remain unconfirmed");
    transport.start();
    closing = false;
    denied.length = 0;
    serverFailures.length = 0;
    root = await mkdtemp(join(tmpdir(), "codant-bridge-"));
    await mkdir(join(root, "data", "run"), { recursive: true, mode: 0o700 });
  });

  afterEach(async () => {
    closing = true;
    transport.stop();
    const failures: unknown[] = [];
    const settle = async (operations: (() => void | Promise<void>)[]): Promise<void> => {
      const results = await Promise.allSettled(
        operations.map((operation) => Promise.resolve().then(operation)),
      );
      for (const result of results) if (result.status === "rejected") failures.push(result.reason);
    };
    await settle(
      [...timers].map(([timer, cancel]) => () => {
        clearTimeout(timer);
        timers.delete(timer);
        cancel();
      }),
    );
    await settle([
      ...[...streams].map(([stream, receipt]) => async () => {
        stream.destroy();
        await receipt;
        streams.delete(stream);
      }),
      ...[...transport.sockets].map(([socket, receipt]) => async () => {
        socket.destroy();
        await receipt;
        transport.sockets.delete(socket);
      }),
      ...[...servers.keys()].map((server) => () => closeServer(server)),
      ...[...daemons].map((daemon) => () => closeDaemon(daemon)),
      ...[...swarms].map((swarm) => async () => {
        const results = await Promise.allSettled([
          Promise.resolve().then(() => swarm.runtime.stop()),
          Promise.resolve().then(() => swarm.modelClient.drain()),
        ]);
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (errors.length) throw new AggregateError(errors, "Original offline swarm did not close");
        swarms.delete(swarm);
      }),
    ]);
    await settle([
      ...[...bridges].map(([original, observed]) => async () => {
        const outcome = await observed;
        bridges.delete(original);
        if (outcome.status === "rejected") throw outcome.reason;
      }),
      ...[...unconfirmedDaemons].map(([error, original]) => async () => {
        await error.confirmClose();
        unconfirmedDaemons.delete(error);
        if (original) daemons.delete(original);
      }),
      () => expect(denied).toEqual([]),
    ]);
    failures.push(...serverFailures);
    if (failures.length) throw new AggregateError(failures, "Bridge fixture cleanup failed");
    // Retain this dedicated fixture; normal daemon shutdown releases only its own lock/socket.
  });

  it("exits 1 with actionable stderr and no stdout bytes when no daemon is listening (B01)", async () => {
    const stderrWrites: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((
      chunk: unknown,
      callback?: (error?: Error | null) => void,
    ) => {
      stderrWrites.push(String(chunk));
      callback?.(null);
      return true;
    }) as unknown as typeof process.stderr.write);
    try {
      const input = fakeStdin();
      const out = collectStdout();
      const code = await bridge({
        stdin: input,
        stdout: out.stream,
        dataDirectory: join(root, "absent"),
      });
      expect(code).toBe(1);
      expect(stderrWrites.join("")).toContain("codant serve");
      expect(out.bytes().length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("relays bytes transparently across chunked writes, CRLF and unicode payloads (B05)", async () => {
    const data = join(root, "data");
    const endpoint = runtimePaths(data).endpoint;
    const server = await echoServer(endpoint);
    const input = fakeStdin();
    const out = collectStdout();
    const bridging = bridge({ stdin: input, stdout: out.stream, dataDirectory: data });
    const payload = [
      rpcLine("1", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }),
      rpcLine("2", "daemon/ping", {}),
      "中文🎉载荷 with emoji 👨‍👩‍👧 and CRLF ending",
    ].join("\r\n");
    const bytes = Buffer.from(payload, "utf8");
    for (let index = 0; index < bytes.length; index += 2)
      input.write(bytes.subarray(index, index + 2));
    input.end();
    const expected = Buffer.from(payload, "utf8");
    const code = await bridging;
    expect(code).toBe(0);
    expect(out.bytes().equals(expected)).toBe(true);
    await closeServer(server);
  });

  // Windows 命名管道不支持半关闭（2026-09-21 实测：client.end() 即整管断开），
  // 晚到响应保障仅 Unix UDS；Windows 由 B05 覆盖 EOF 后干净退出。
  it.skipIf(process.platform === "win32")(
    "forwards late responses after the client half-closes stdin (B06, Unix)",
    async () => {
      const data = join(root, "data");
      const endpoint = runtimePaths(data).endpoint;
      const late = createServer({ allowHalfOpen: true }, (socket) => {
        socket.once("end", () => {
          delay(() => {
            socket.end("late-response\n");
          }, 40);
        });
      });
      const server = await listen(late, endpoint);
      const input = fakeStdin();
      const out = collectStdout();
      const bridging = bridge({ stdin: input, stdout: out.stream, dataDirectory: data });
      input.write("ping\n");
      input.end();
      const code = await bridging;
      expect(code).toBe(0);
      expect(out.text()).toBe("late-response\n");
      await closeServer(server);
    },
  );

  it("passes oversized frames through unchanged; enforcement stays daemon-side (B07)", async () => {
    const data = join(root, "data");
    const endpoint = runtimePaths(data).endpoint;
    const server = await echoServer(endpoint);
    const input = fakeStdin();
    const out = collectStdout();
    const bridging = bridge({ stdin: input, stdout: out.stream, dataDirectory: data });
    const big = `${"x".repeat(70 * 1024)}\n`;
    input.write(big);
    input.end();
    const code = await bridging;
    expect(code).toBe(0);
    expect(out.text()).toBe(big);
    await closeServer(server);
  });

  it("handshakes a real daemon through the bridge with the same instanceId as a direct client (B02/B03)", async () => {
    const data = join(root, "data");
    const daemon = await startOfflineDaemon(data);
    const input = fakeStdin();
    const out = collectStdout();
    const bridging = bridge({ stdin: input, stdout: out.stream, dataDirectory: data });
    input.write(rpcLine("1", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }) + "\n");
    const init = JSON.parse(await waitLine(out, 0));
    expect(init.result.instanceId).toBe(daemon.instanceId);
    input.write(rpcLine("2", "daemon/ping", {}) + "\n");
    const ping = JSON.parse(await waitLine(out, 1));
    expect(ping.result.instanceId).toBe(daemon.instanceId);
    const direct = await pingDaemon(data);
    expect(direct.instanceId).toBe(daemon.instanceId);
    input.end();
    expect(await bridging).toBe(0);
    await closeDaemon(daemon);
  });

  it("daemon survives an abruptly killed bridge client and accepts a new one (B04)", async () => {
    const data = join(root, "data");
    const daemon = await startOfflineDaemon(data);
    const input = fakeStdin();
    const out = collectStdout();
    const bridging = bridge({ stdin: input, stdout: out.stream, dataDirectory: data });
    input.write(rpcLine("1", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }) + "\n");
    await waitLine(out, 0);
    input.destroy();
    await bridging;
    const direct = await pingDaemon(data);
    expect(direct.instanceId).toBe(daemon.instanceId);
    const input2 = fakeStdin();
    const out2 = collectStdout();
    const bridging2 = bridge({ stdin: input2, stdout: out2.stream, dataDirectory: data });
    input2.write(rpcLine("1", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }) + "\n");
    const again = JSON.parse(await waitLine(out2, 0));
    expect(again.result.instanceId).toBe(daemon.instanceId);
    input2.end();
    await bridging2;
    await closeDaemon(daemon);
  });
});
