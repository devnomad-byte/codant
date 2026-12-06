import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  respond: true,
  sockets: [] as unknown[],
  execNotice: undefined as unknown,
}));
vi.mock("@codant/core/platform", () => ({ runtimePaths: () => ({ endpoint: "ram-only" }) }));
vi.mock("node:net", () => ({
  createConnection: () => {
    const socket = new MemorySocket();
    io.sockets.push(socket);
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  },
}));

import { connectMcpClient } from "../src/mcp-ipc.js";
import { connectExecClient } from "../src/exec-ipc.js";
import { EXEC_METHODS } from "../src/exec-protocol.js";

const notice = {
  jsonrpc: "2.0",
  method: "model/capacityChanged",
  params: { instanceId: "daemon", seq: "1", activity: null },
};
class MemorySocket extends EventEmitter {
  writableLength = 0;
  destroyed = false;
  frames: { id: string; method: string; params: Record<string, unknown> }[] = [];
  write(frame: string, callback: (error?: Error) => void): void {
    const value = JSON.parse(frame) as (typeof this.frames)[number];
    this.frames.push(value);
    queueMicrotask(() => {
      callback();
      if (!io.respond || this.destroyed) return;
      if (value.method === "daemon/initialize" && value.params.protocolVersion === "0.9") {
        const result = {
          protocolVersion: "0.9",
          serverVersion: "0.0.1",
          instanceId: "daemon",
          capabilities: EXEC_METHODS,
          searchStatusEvents: 1,
        };
        this.emit(
          "data",
          Buffer.from(
            [io.execNotice, { jsonrpc: "2.0", id: value.id, result }]
              .map((row) => JSON.stringify(row) + "\n")
              .join(""),
          ),
        );
        return;
      }
      const result =
        value.method === "daemon/initialize"
          ? {
              protocolVersion: "0.14",
              serverVersion: "0.0.1",
              instanceId: "daemon",
              capabilities: [
                "model/capacity",
                "model/capacityProbe",
                "model/capacityProbeStatus",
                "model/capacityChanged",
              ],
              permissionCeiling: { version: 1 },
            }
          : {
              instanceId: "daemon",
              snapshotId: "10000000-0000-4000-8000-000000000001",
              seq: "1",
              configRevision: 1,
              observedAt: 1,
              startupUntilAt: null,
              status: "ready",
              totals: { groups: 0, requests: 0 },
              bodies: { count: 0, bytes: 0 },
              data: [],
              nextCursor: null,
            };
      const response = JSON.stringify({ jsonrpc: "2.0", id: value.id, result }) + "\n";
      this.emit(
        "data",
        Buffer.from(
          response + (value.method === "daemon/initialize" ? JSON.stringify(notice) + "\n" : ""),
        ),
      );
    });
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    queueMicrotask(() => this.emit("close"));
  }
}

beforeEach(() => {
  io.respond = true;
  io.sockets = [];
  io.execNotice = undefined;
});

it("negotiates only the capacity feature and isolates an observer failure", async () => {
  const onCapacityChanged = vi.fn(() => {
    throw new Error("display only");
  });
  const controller = new AbortController();
  const connection = await connectMcpClient(undefined, {
    capacityOnly: true,
    signal: controller.signal,
    onCapacityChanged,
  });
  const socket = io.sockets[0] as MemorySocket;
  expect(connection.instanceId).toBe("daemon");
  expect(socket.frames[0]).toMatchObject({
    method: "daemon/initialize",
    params: {
      protocolVersion: "0.14",
      requestPermissionCeiling: true,
      requestModelCapacity: true,
      nonInteractive: true,
    },
  });
  expect(Object.keys(socket.frames[0]?.params ?? {}).sort()).toEqual([
    "nonInteractive",
    "protocolVersion",
    "requestModelCapacity",
    "requestPermissionCeiling",
  ]);
  expect(onCapacityChanged).toHaveBeenCalledWith(notice);
  expect((await connection.capacity.read()).data).toEqual([]);
  controller.abort();
  await Promise.resolve();
  expect(socket.destroyed).toBe(true);
});

it("aborts an unfinished handshake and releases its original socket", async () => {
  io.respond = false;
  const controller = new AbortController();
  const opening = connectMcpClient(undefined, { capacityOnly: true, signal: controller.signal });
  const rejected = expect(opening).rejects.toThrow();
  await Promise.resolve();
  controller.abort();
  await rejected;
  expect((io.sockets[0] as MemorySocket).destroyed).toBe(true);
});

it.each(["configured", "malformed", "unknown"])(
  "keeps exec hook diagnostics separate from RPC results (%s)",
  async (kind) => {
    io.execNotice = {
      jsonrpc: "2.0",
      method: kind === "unknown" ? "hook/other" : "hook/diagnostic",
      params: {
        seq: 1,
        at: 1,
        phase: "configured",
        message: kind === "malformed" ? "" : "hook configured",
      },
    };
    const onApproval = vi.fn();
    const opening = connectExecClient({ onApproval });
    if (kind === "configured") {
      const connection = await opening;
      expect(connection.instanceId).toBe("daemon");
      await connection.close();
    } else {
      await expect(opening).rejects.toThrow();
    }
    const socket = io.sockets[0] as MemorySocket;
    expect(socket.destroyed).toBe(true);
    expect(socket.frames.map((frame) => frame.method)).toEqual(["daemon/initialize"]);
    expect(onApproval).not.toHaveBeenCalled();
  },
);
