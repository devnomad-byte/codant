import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ram = vi.hoisted(() => ({ socket: undefined as RamIpc | undefined }));
interface RamIpc extends EventEmitter {
  paused: boolean;
  destroy(): void;
}
vi.mock("node:net", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Socket: class extends EventEmitter implements RamIpc {
      paused = false;
      constructor() {
        super();
        ram.socket = this;
      }
      connect(options: unknown) {
        expect(options).toEqual({ path: "/RAM/daemon" });
        this.emit("connect");
      }
      pause() {
        this.paused = true;
      }
      resume() {
        this.paused = false;
      }
      write(): never {
        throw new Error("Unexpected RAM WS-to-IPC write");
      }
      destroy() {} // Physical close is explicitly confirmed separately by the fixture.
    },
  };
});
import { IdeRelay } from "../src/ide-relay.js";

class RamWs extends EventEmitter {
  readonly sent: string[] = [];
  readonly writes: { callback: (cause?: Error | null) => void; done: boolean }[] = [];
  terminations = 0;
  constructor(readonly synchronous: boolean) {
    super();
  }
  pause() {}
  resume() {}
  terminate() {
    this.terminations++;
  }
  pong(): never {
    throw new Error("Unexpected RAM pong");
  }
  send(body: Buffer, options: unknown, callback: (cause?: Error | null) => void) {
    expect(options).toEqual({ binary: false, compress: false });
    expect(this.sent.length).toBeLessThan(32);
    this.sent.push(body.toString("utf8"));
    const write = { callback, done: false };
    this.writes.push(write);
    if (this.synchronous) {
      write.done = true;
      callback(null);
    }
  }
  acknowledge() {
    const write = this.writes.find((value) => !value.done);
    if (write === undefined) throw new Error("No original RAM callback pending");
    write.done = true;
    write.callback(null);
  }
}
const owners: ReturnType<typeof fixture>[] = [];
function fixture(synchronous = false) {
  const ws = new RamWs(synchronous),
    budget = { bytes: 0, peak: 0 };
  const relay = new IdeRelay(
    ws as unknown as WebSocket,
    "/RAM/daemon",
    {
      reserve(bytes) {
        if (budget.bytes + bytes > 32 * 1024 * 1024) return false;
        budget.bytes += bytes;
        budget.peak = Math.max(budget.peak, budget.bytes);
        return true;
      },
      release(bytes) {
        expect(bytes).toBeLessThanOrEqual(budget.bytes);
        budget.bytes -= bytes;
      },
    },
    () => undefined,
  );
  const ipc = ram.socket;
  if (ipc === undefined) throw new Error("Original RAM IPC missing");
  const result = { ws, ipc, budget, relay };
  owners.push(result);
  relay.start();
  return result;
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  try {
    for (const f of owners) {
      f.relay.close();
      for (let count = 0; count < 32 && f.ws.writes.some((write) => !write.done); count++)
        f.ws.acknowledge();
      f.ipc.emit("close");
      f.ws.emit("close");
    }
    for (const f of owners) {
      expect(f.relay.physicallyClosed).toBe(true);
      expect(f.budget.bytes).toBe(0);
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    owners.length = 0;
    ram.socket = undefined;
    vi.useRealTimers();
  }
});

it("relays the same seventeen coalesced or stepped IPC frames with original callbacks, EOF and bounded ownership", () => {
  const lines = Array.from({ length: 17 }, (_, ordinal) =>
    Buffer.from(JSON.stringify({ ordinal, text: "中文原文" }) + "\n"),
  );
  const merged = Buffer.concat(lines),
    expected = lines.map((line) => line.subarray(0, -1).toString());
  const first = lines[0];
  if (first === undefined) throw new Error("First RAM frame missing");
  for (const mode of ["merged", "stepped", "synchronous"] as const) {
    const f = fixture(mode === "synchronous");
    if (mode === "stepped")
      for (const line of lines) {
        f.ipc.emit("data", line);
        f.ws.acknowledge();
      }
    else f.ipc.emit("data", merged);
    expect(f.relay.failure).toBeUndefined();
    expect(f.ws.terminations).toBe(0);
    if (mode === "merged") {
      expect(f.ws.sent).toHaveLength(1);
      expect(f.ipc.paused).toBe(true);
      expect(f.budget.bytes).toBe(merged.length);
      f.ws.acknowledge();
      expect(f.ws.sent).toHaveLength(2);
      expect(f.budget.bytes).toBe(merged.length - first.length);
      const original = f.ws.writes[0];
      if (original === undefined) throw new Error("First RAM callback missing");
      const charged = f.budget.bytes;
      original.callback(null);
      expect(f.budget.bytes).toBe(charged);
    }
    f.ipc.emit("end");
    if (mode === "merged") expect(f.ws.terminations).toBe(0);
    for (let count = 0; count < 17 && f.ws.writes.some((write) => !write.done); count++)
      f.ws.acknowledge();
    expect(f.ws.sent).toEqual(expected);
    expect(f.relay.failure).toBeUndefined();
    expect(f.budget.bytes).toBe(0);
    expect(f.ws.terminations).toBe(1);
    expect(f.relay.physicallyClosed).toBe(false);
    f.ipc.emit("close");
    f.ws.emit("close");
    expect(f.relay.physicallyClosed).toBe(true);
  }
  const truncated = fixture();
  truncated.ipc.emit("data", Buffer.concat([merged, Buffer.from("{")]));
  truncated.ipc.emit("end");
  expect(truncated.relay.failure).toBeUndefined();
  truncated.ws.acknowledge();
  expect(truncated.relay.failure).toBeUndefined();
  truncated.ws.acknowledge();
  expect(truncated.relay.failure?.message).toMatch(/incomplete JSONL/);
  expect(truncated.ws.terminations).toBe(1);
  expect(truncated.budget.bytes).toBe(0);

  const overflow = fixture();
  overflow.ipc.emit("data", merged);
  overflow.ipc.emit("data", Buffer.alloc(1024 * 1024, 32));
  expect(overflow.relay.failure?.message).toMatch(/byte budget/);
  expect(overflow.ws.terminations).toBe(1);
  expect(overflow.budget.bytes).toBe(first.length);
  expect(overflow.relay.physicallyClosed).toBe(false);
  overflow.ipc.emit("close");
  overflow.ws.emit("close");
  expect(overflow.relay.physicallyClosed).toBe(false);
  overflow.ws.acknowledge();
  expect(overflow.budget.bytes).toBe(0);
  expect(overflow.relay.physicallyClosed).toBe(true);

  const stalled = fixture();
  stalled.ipc.emit("data", Buffer.from("{"));
  vi.advanceTimersByTime(29999);
  stalled.ipc.emit("data", Buffer.from('"ok":true}\n'));
  expect(stalled.relay.failure).toBeUndefined();
  vi.advanceTimersByTime(1);
  expect(stalled.relay.failure?.message).toMatch(/stalled for 30 seconds/);
  expect(stalled.budget.bytes).toBeGreaterThan(0);
  stalled.ws.acknowledge();
  expect(stalled.budget.bytes).toBe(0);

  for (const invalid of [
    Buffer.from([0xff, 10]),
    Buffer.from("\uFEFF{}\n"),
    Buffer.from("{bad}\n"),
    Buffer.from('{"p":"' + "a".repeat(65536) + '"}\n'),
  ]) {
    const rejected = fixture();
    rejected.ipc.emit("data", invalid);
    expect(rejected.relay.failure).toBeInstanceOf(Error);
    expect(rejected.ws.sent).toEqual([]);
    expect(rejected.budget.bytes).toBe(0);
  }
});
