import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import type { ScoutRuntime } from "../src/scout.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";

import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";
import { acceptConnection } from "../src/connection.js";

const streams: Duplex[] = [];
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
afterEach(() => {
  for (const stream of streams.splice(0)) stream.destroy();
  vi.restoreAllMocks();
});

describe("owned task storage failures", () => {
  it("latches the original storage fault, stops synchronously and closes once despite callback failure", async () => {
    const report = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const callbackError = new Error("owner callback failed");
    const callback = vi.fn(() => {
      throw callbackError;
    });
    const stopError = new Error("stop failed");
    const owner = new DefaultSwarmOwner(callback);
    const stop = vi.fn().mockImplementationOnce(() => {
      throw stopError;
    });
    owner.scoutRuntime = { stop } as unknown as ScoutRuntime;
    const fault = new BusStorageError(new Error("journal failed"));
    owner.handleFatal(fault);
    owner.handleFatal(new BusStorageError(new Error("later")));
    expect(stop).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledExactlyOnceWith(fault);
    const closing = owner.close();
    expect(owner.close()).toBe(closing);
    await expect(closing).rejects.toMatchObject({
      cause: fault,
      errors: [fault, stopError, callbackError],
    });
    expect(report).toHaveBeenCalled();
  });

  it("does not turn a recoverable business failure into shutdown", () => {
    const callback = vi.fn();
    const owner = new DefaultSwarmOwner(callback);
    owner.handleFatal(new Error("ordinary request failure"));
    expect(owner.closing).toBe(false);
    expect(callback).not.toHaveBeenCalled();
  });

  it("continues cleanup and notification when stderr cannot report the failure", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => {
      throw new Error("stderr failed");
    });
    const notify = vi.fn();
    const owner = new DefaultSwarmOwner(notify);
    owner.scoutRuntime = {
      stop: () => {
        throw new Error("stop failed");
      },
    } as unknown as ScoutRuntime;
    const failure = new BusStorageError(new Error("storage failed"));
    expect(() => owner.handleFatal(failure)).not.toThrow();
    expect(notify).toHaveBeenCalledExactlyOnceWith(failure);
    await expect(owner.close()).rejects.toMatchObject({ cause: failure });
    await flush();
  });

  it.each(["task/get", "task/cancel"] as const)(
    "routes %s storage failures to its actual owner and preserves an RPC error",
    async (method) => {
      const bus = new PheromoneBus(new FakeClock());
      const fault = new BusStorageError(new Error("read failed"));
      vi.spyOn(process.stderr, "write").mockImplementation(() => {
        throw new Error("stderr failed");
      });
      const onFatal = vi.fn(() => {
        throw new Error("notification failed");
      });
      const frames: { id?: string; error?: unknown }[] = [];
      const stream = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, done) {
          frames.push(JSON.parse(chunk.toString("utf8")));
          done();
        },
      });
      streams.push(stream);
      vi.spyOn(bus, "taskGet").mockImplementation(() => {
        throw fault;
      });
      acceptConnection(stream as Socket, "mock-daemon", {
        bus,
        modelClient: {} as ModelClient,
        onFatal,
        scoutRuntime: {
          cancelHunt: async () => {
            throw fault;
          },
        } as unknown as ScoutRuntimeLike,
      });
      for (const [id, name, params] of [
        ["init", "daemon/initialize", { protocolVersion: "0.1" }],
        ["failed", method, { taskId: "task" }],
      ] as const) {
        stream.push(
          Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method: name, params }) + "\n"),
        );
      }
      await flush();
      expect(onFatal).toHaveBeenCalledExactlyOnceWith(fault);
      expect(frames.find((frame) => frame.id === "failed")?.error).toEqual({
        code: method === "task/cancel" ? -32000 : -32603,
        message: `${method === "task/cancel" ? "cancel failed" : "Internal error"}: ${fault.message}`,
      });
    },
  );
});
