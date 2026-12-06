import { Duplex, PassThrough, Writable } from "node:stream";
import type { DuplexOptions } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const net = vi.hoisted(() => ({ socket: undefined as Duplex | undefined }));
vi.mock("node:net", () => ({
  createConnection: () => {
    const socket = net.socket;
    if (socket === undefined) throw new Error("Missing in-memory socket");
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  },
}));

import { runBridge } from "../src/bridge.js";

const streams: (Duplex | Writable)[] = [];
afterEach(() => {
  for (const stream of streams.splice(0)) stream.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(
  output: Writable,
  write?: DuplexOptions["write"],
): { input: PassThrough; socket: Duplex } {
  const input = new PassThrough();
  const socket = new Duplex({
    allowHalfOpen: true,
    ...(write !== undefined ? { highWaterMark: 1 } : {}),
    read() {},
    write:
      write ??
      ((_chunk, _encoding, callback) => {
        callback();
      }),
  });
  net.socket = socket;
  streams.push(input, socket, output);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return { input, socket };
}

async function turn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("bridge transport lifecycle", () => {
  it("fails promptly if the borrowed output closes without an error", async () => {
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const { input, socket } = setup(output);
    let code: number | undefined;
    const result = runBridge({ stdin: input, stdout: output }).then((value) => {
      code = value;
      return value;
    });
    await turn();
    output.destroy();
    await turn();
    expect(code).toBe(1);
    expect(socket.destroyed).toBe(true);
    expect(await result).toBe(1);
  });

  it("fails promptly when stdout fails while stdin is still open", async () => {
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error("EPIPE fixture"));
      },
    });
    const { input, socket } = setup(output);
    let code: number | undefined;
    const result = runBridge({ stdin: input, stdout: output }).then((value) => {
      code = value;
      return value;
    });
    await turn();
    socket.push("response\n");
    await turn();
    expect(code).toBe(1);
    expect(socket.destroyed).toBe(true);
    expect(input.destroyed).toBe(false);
    expect(input.listenerCount("close")).toBe(0);
    expect(await result).toBe(1);
  });

  it("waits for the final stdout write callback instead of treating socket close as flush", async () => {
    let acknowledge: (() => void) | undefined;
    let written = "";
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        written += chunk.toString("utf8");
        acknowledge = callback;
      },
    });
    const { input, socket } = setup(output);
    let settled = false;
    const result = runBridge({ stdin: input, stdout: output }).then((code) => {
      settled = true;
      return code;
    });
    await turn();
    socket.push("last-response\n");
    socket.push(null);
    input.end();
    await turn();
    expect(acknowledge).toBeTypeOf("function");
    expect(settled).toBe(false);
    acknowledge?.();
    expect(await result).toBe(0);
    expect(written).toBe("last-response\n");
    expect(output.writableEnded).toBe(false);
    expect(output.destroyed).toBe(false);
  });

  it("releases open stdin when the daemon cleanly ends its output", async () => {
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const { input, socket } = setup(output);
    let code: number | undefined;
    const result = runBridge({ stdin: input, stdout: output }).then((value) => {
      code = value;
      return value;
    });
    await turn();
    socket.push(null);
    await turn();
    expect(code).toBe(0);
    expect(input.destroyed).toBe(false);
    expect(output.writableEnded).toBe(false);
    expect(await result).toBe(0);
  });

  it("bounds an output write that never calls back after EOF, without limiting normal interaction", async () => {
    vi.useFakeTimers();
    const output = new Writable({ write() {} });
    const { input, socket } = setup(output);
    let code: number | undefined;
    const result = runBridge({ stdin: input, stdout: output, drainTimeoutMs: 30_000 }).then(
      (value) => {
        code = value;
        return value;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(code).toBeUndefined();
    socket.push("waiting\n");
    socket.push(null);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(code).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(code).toBe(1);
    expect(await result).toBe(1);
    expect(input.destroyed).toBe(false);
    expect(output.destroyed).toBe(false);
  });

  it("bounds stalled output even when backpressure hides daemon EOF and stdin remains open", async () => {
    vi.useFakeTimers();
    const output = new Writable({ highWaterMark: 1, write() {} });
    const { input, socket } = setup(output);
    let code: number | undefined;
    const result = runBridge({ stdin: input, stdout: output, drainTimeoutMs: 30_000 }).then(
      (value) => {
        code = value;
        return value;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    socket.push("backpressured\n");
    socket.push(null);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(code).toBe(1);
    expect(socket.destroyed).toBe(true);
    expect(input.destroyed).toBe(false);
    expect(await result).toBe(1);
  });

  it("bounds stalled socket writes when backpressure hides stdin EOF", async () => {
    vi.useFakeTimers();
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const { input, socket } = setup(output, () => undefined);
    let code: number | undefined;
    const result = runBridge({ stdin: input, stdout: output, drainTimeoutMs: 30_000 }).then(
      (value) => {
        code = value;
        return value;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    input.end("request\n");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(code).toBe(1);
    expect(socket.destroyed).toBe(true);
    expect(input.destroyed).toBe(false);
    expect(await result).toBe(1);
  });
});
