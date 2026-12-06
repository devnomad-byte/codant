import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import "./fixtures/offline.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";
import { acceptConnection } from "../src/connection.js";
import { ConnectionDrain } from "../src/connection-drain.js";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sockets: MemorySocket[] = [];

/** No native socket, default runtime, filesystem or process cleanup is involved. */
class MemorySocket extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  readonly writableLength = 0;
  readonly writableNeedDrain = false;
  readonly frames: unknown[] = [];
  endCalls = 0;

  constructor() {
    super();
    sockets.push(this);
  }

  get socket(): Socket {
    return this as unknown as Socket;
  }

  write(frame: string, callback?: (error?: Error | null) => void): boolean {
    this.frames.push(JSON.parse(frame) as unknown);
    callback?.();
    return true;
  }

  end(): this {
    this.writableEnded = true;
    this.endCalls++;
    return this;
  }

  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close");
    }
    return this;
  }

  request(id: string, method: string, params: unknown = {}): void {
    this.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
  }
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await flush();
});

describe("WIKI-045 connection resource disposal", () => {
  it("uses constant listeners for 20 resources, invalidates in reverse order and drains before EOF", async () => {
    const socket = new MemorySocket();
    const drain = new ConnectionDrain(socket.socket);
    const pending = Promise.withResolvers<undefined>();
    const calls: number[] = [];
    const failed = vi.fn();
    const thresholds = [socket.getMaxListeners(), EventEmitter.defaultMaxListeners];
    for (let index = 0; index < 20; index++) {
      drain.attachDisposal(
        {
          dispose: () => {
            calls.push(index);
            return index === 10 ? pending.promise : undefined;
          },
        },
        failed,
      );
      expect(socket.listenerCount("end")).toBe(2);
      expect(socket.listenerCount("close")).toBe(2);
    }
    try {
      socket.emit("end");
      const reverse = Array.from({ length: 20 }, (_, index) => 19 - index);
      expect(calls).toEqual(reverse);
      expect(drain.accepting).toBe(false);
      await flush();
      expect(socket.endCalls).toBe(0);
      pending.resolve(undefined);
      await flush();
      expect(socket.endCalls).toBe(1);
      socket.destroy();
      await flush();
      expect(calls).toEqual([...reverse, ...reverse]);
      expect(socket.listenerCount("end")).toBe(0);
      expect(socket.listenerCount("close")).toBe(0);
      expect(failed).not.toHaveBeenCalled();
      expect([socket.getMaxListeners(), EventEmitter.defaultMaxListeners]).toEqual(thresholds);
    } finally {
      pending.resolve(undefined);
    }
  });

  it("releases retained EOF hooks after physical close without a preceding EOF", async () => {
    const socket = new MemorySocket();
    const drain = new ConnectionDrain(socket.socket);
    const disposed = vi.fn();
    drain.attachDisposal({ dispose: disposed }, vi.fn());
    socket.destroy();
    await flush();
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount("end")).toBe(0);
    expect(socket.listenerCount("close")).toBe(0);
    socket.emit("end");
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(socket.endCalls).toBe(0);
    expect(drain.alive).toBe(false);
  });

  it("reports sync and async failures without skipping other disposals, including close retry", async () => {
    const socket = new MemorySocket();
    const drain = new ConnectionDrain(socket.socket);
    const calls: string[] = [];
    const errors: unknown[] = [];
    const failed = (error: unknown): void => {
      errors.push(error);
    };
    const syncError = new Error("sync release failed");
    const asyncError = new Error("async release failed");
    drain.attachDisposal(
      {
        dispose: () => {
          calls.push("ok");
        },
      },
      failed,
    );
    drain.attachDisposal(
      {
        dispose: () => {
          calls.push("sync");
          throw syncError;
        },
      },
      failed,
    );
    drain.attachDisposal(
      {
        dispose: () => {
          calls.push("async");
          return Promise.reject(asyncError);
        },
      },
      failed,
    );
    expect(() => socket.emit("end")).not.toThrow();
    expect(calls).toEqual(["async", "sync", "ok"]);
    await flush();
    expect(errors).toEqual([syncError, asyncError]);
    expect(socket.endCalls).toBe(1);
    expect(() => socket.destroy()).not.toThrow();
    await flush();
    expect(calls).toEqual(["async", "sync", "ok", "async", "sync", "ok"]);
    expect(errors).toEqual([syncError, asyncError, syncError, asyncError]);
    expect(socket.listenerCount("end")).toBe(0);
  });

  it("keeps real acceptConnection assembly below the warning threshold across repeated pings", async () => {
    const socket = new MemorySocket();
    const swarm = createTestSwarm();
    acceptConnection(socket.socket, "offline-daemon", swarm);
    const counts = (): number[] => [socket.listenerCount("end"), socket.listenerCount("close")];
    const assembled = counts();
    expect(assembled.every((count) => count <= 10)).toBe(true);
    socket.request("initialize", "daemon/initialize", { protocolVersion: "0.1" });
    await flush();
    expect(socket.frames[0]).toMatchObject({
      id: "initialize",
      result: { instanceId: "offline-daemon" },
    });
    expect(counts()).toEqual(assembled);
    for (let index = 0; index < 25; index++) socket.request(`ping-${index}`, "daemon/ping");
    await flush();
    expect(socket.frames).toHaveLength(26);
    for (let index = 0; index < 25; index++)
      expect(socket.frames[index + 1]).toEqual({
        jsonrpc: "2.0",
        id: `ping-${index}`,
        result: { instanceId: "offline-daemon" },
      });
    expect(counts()).toEqual(assembled);
    expect(swarm.modelClient.hasActiveWork).toBe(false);
    expect(swarm.runtime.antCount).toBe(0);
    socket.emit("end");
    await flush();
    expect(socket.writableEnded).toBe(true);
    socket.destroy();
    await flush();
    expect(socket.listenerCount("close")).toBe(0);
  });
});
