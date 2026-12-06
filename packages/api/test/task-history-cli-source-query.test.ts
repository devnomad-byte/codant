import { EventEmitter } from "node:events";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { requestTaskHistorySourceQuery } from "../src/task-query-client.js";

// The only connection is an EventEmitter in RAM; no socket, server or model is started.
const network = vi.hoisted(() => ({
  connect: vi.fn(),
  forbidden: vi.fn(() => {
    throw new Error("Unexpected real networking");
  }),
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: network.connect,
  connect: network.forbidden,
  createServer: network.forbidden,
}));

class RamSocket extends EventEmitter {
  readonly frames: { id: string; method: string; params: Record<string, unknown> }[] = [];
  destroyed = false;
  write(value: string): boolean {
    this.frames.push(JSON.parse(value) as (typeof this.frames)[number]);
    return true;
  }
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close");
    }
    return this;
  }
  reply(value: unknown): void {
    this.emit("data", Buffer.from(JSON.stringify(value) + "\n"));
  }
}

const dataDirectory = "D:/codant-test-fixtures/task-source-cli-ram";
const sockets: RamSocket[] = [];
const legacy = {
  status: "found" as const,
  source: "task-store-journal" as const,
  version: 1 as const,
  throughSeq: 3,
  fingerprint: "a".repeat(64),
  taskId: "task-1",
  rootTaskId: "root-1",
  history: {
    state: "readable" as const,
    taskId: "task-1",
    rootTaskId: "root-1",
    source: "raw" as const,
    capturedBytes: 100,
    data: [],
    progress: { readBytes: 100, totalBytes: 100 },
    complete: true,
  },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  network.connect.mockReset().mockImplementation(() => {
    const socket = new RamSocket();
    sockets.push(socket);
    return socket;
  });
  network.forbidden.mockClear();
});

afterEach(() => {
  try {
    for (const socket of sockets) {
      if (!socket.destroyed) socket.destroy();
      expect(socket.listenerCount("connect")).toBe(0);
      expect(socket.listenerCount("data")).toBe(0);
      expect(socket.listenerCount("close")).toBe(0);
      expect(socket.listenerCount("error")).toBe(0);
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(network.forbidden).not.toHaveBeenCalled();
  } finally {
    sockets.length = 0;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

function start(cursor?: string): {
  socket: RamSocket;
  outcome: ReturnType<typeof requestTaskHistorySourceQuery>;
} {
  const outcome = requestTaskHistorySourceQuery(
    { taskId: "task-1", includeSearchSources: true, ...(cursor === undefined ? {} : { cursor }) },
    dataDirectory,
  );
  expect(network.connect).toHaveBeenCalledTimes(1);
  const socket = sockets[0];
  if (socket === undefined) throw new Error("Missing original RAM connection");
  socket.emit("connect");
  socket.reply({
    jsonrpc: "2.0",
    id: "init",
    result: {
      protocolVersion: "0.14",
      serverVersion: "ram",
      instanceId: "original-owner",
      capabilities: ["task/history"],
      permissionCeiling: { version: 1 },
    },
  });
  return { socket, outcome };
}

it("falls back once on the same connection when the first source page is unsupported", async () => {
  const { socket, outcome } = start();
  socket.reply({
    jsonrpc: "2.0",
    id: "task-query",
    error: { code: -32602, message: "Invalid params" },
  });
  socket.reply({ jsonrpc: "2.0", id: "task-query-legacy", result: legacy });
  expect(await outcome).toEqual(legacy);
  expect(socket.frames.map(({ id, method, params }) => ({ id, method, params }))).toEqual([
    {
      id: "init",
      method: "daemon/initialize",
      params: {
        protocolVersion: "0.14",
        requestTaskHistory: true,
        requestPermissionCeiling: true,
        nonInteractive: true,
      },
    },
    {
      id: "task-query",
      method: "task/history",
      params: { taskId: "task-1", includeSearchSources: true },
    },
    { id: "task-query-legacy", method: "task/history", params: { taskId: "task-1" } },
  ]);
  expect(socket.destroyed).toBe(true);
  expect(network.connect).toHaveBeenCalledTimes(1);
});

it("does not downgrade a rejected cursor-bound source page", async () => {
  const cursor = "source-cursor";
  const { socket, outcome } = start(cursor);
  const rejected = expect(outcome).rejects.toThrow("游标模式不匹配");
  socket.reply({
    jsonrpc: "2.0",
    id: "task-query",
    error: { code: -32602, message: "Invalid params" },
  });
  await rejected;
  expect(socket.frames.map(({ id, method, params }) => ({ id, method, params }))).toEqual([
    {
      id: "init",
      method: "daemon/initialize",
      params: {
        protocolVersion: "0.14",
        requestTaskHistory: true,
        requestPermissionCeiling: true,
        nonInteractive: true,
      },
    },
    {
      id: "task-query",
      method: "task/history",
      params: { taskId: "task-1", includeSearchSources: true, cursor },
    },
  ]);
  expect(socket.destroyed).toBe(true);
  expect(network.connect).toHaveBeenCalledTimes(1);
});
