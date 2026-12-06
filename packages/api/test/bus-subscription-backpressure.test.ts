import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { BusEvent } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import "./fixtures/offline.js";
import { acceptConnection } from "../src/connection.js";
import { MAX_FRAME_BYTES } from "../src/framing.js";

interface Frame {
  id?: string;
  method?: string;
  params?: BusEvent;
}
const sockets: Duplex[] = [];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await flush();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
async function setup(capacity = 2, highWaterMark = 16_384) {
  const frames: Frame[] = [],
    callbacks: Array<(error?: Error | null) => void> = [];
  let holdEvents = false,
    holdReplies = false;
  const socket = new Duplex({
    allowHalfOpen: true,
    highWaterMark,
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      const frame = JSON.parse(chunk.toString("utf8")) as Frame;
      frames.push(frame);
      if ((holdEvents && frame.method === "bus/event") || (holdReplies && frame.id))
        callbacks.push(callback);
      else callback();
    },
  });
  sockets.push(socket);
  const bus = new PheromoneBus(new FakeClock());
  acceptConnection(
    socket as Socket,
    "fixture",
    { bus, modelClient: {} as ModelClient },
    { eventQueueCapacity: capacity, drainTimeoutMs: 50 },
  );
  const request = (method: string, params: unknown = {}, id = "rpc") =>
    socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
  request("daemon/initialize", { protocolVersion: "0.1" }, "init");
  await flush();
  const writes = vi.spyOn(socket, "write");
  return {
    socket,
    bus,
    frames,
    writes,
    request,
    holdEvents: () => {
      holdEvents = true;
    },
    holdReplies: () => {
      holdReplies = true;
    },
    release: (error?: Error) => callbacks.shift()?.(error),
  };
}

it("streams bounded replay larger than the live capacity and 64 KiB without dropping seq", async () => {
  const f = await setup(1);
  for (let i = 0; i < 600; i++) f.bus.submit({ title: "retained event" });
  f.request("bus/subscribe", { fromSeq: 1 }, "sub");
  for (let i = 0; i < 605 && f.frames.length < 602 && !f.socket.destroyed; i++) await flush();
  const events = f.frames.filter((frame) => frame.method === "bus/event");
  expect(f.socket.destroyed).toBe(false);
  expect(f.frames[1]?.id).toBe("sub");
  expect(events.map((frame) => frame.params?.seq)).toEqual(
    Array.from({ length: 600 }, (_, i) => i + 1),
  );
  expect(
    Buffer.byteLength(events.map((frame) => JSON.stringify(frame)).join("\n")),
  ).toBeGreaterThan(MAX_FRAME_BYTES);
});

it("offers only one event until its real write callback completes", async () => {
  const f = await setup(8);
  for (let i = 0; i < 3; i++) f.bus.submit({ title: "event" });
  f.holdEvents();
  f.request("bus/subscribe", { fromSeq: 1 }, "sub");
  await flush();
  await flush();
  expect(f.writes).toHaveBeenCalledTimes(2);
  f.release();
  await flush();
  expect(f.writes).toHaveBeenCalledTimes(3);
});

it("does not offer replay while the subscription reply is backpressured", async () => {
  const f = await setup(8, 1);
  f.bus.submit({ title: "event" });
  f.holdReplies();
  f.request("bus/subscribe", { fromSeq: 1 }, "sub");
  await flush();
  await flush();
  expect(f.socket.writableNeedDrain).toBe(true);
  expect(f.writes).toHaveBeenCalledTimes(1);
  f.release();
  await flush();
  await flush();
  expect(f.frames.at(-1)?.params?.seq).toBe(1);
});

it.each(["callback", "drain", "synchronous"])(
  "waits for both false-write gates when %s arrives first",
  async (first) => {
    const f = await setup(8);
    f.bus.submit({ title: "first" });
    f.bus.submit({ title: "second" });
    const original = Duplex.prototype.write.bind(f.socket);
    let complete: (() => void) | undefined;
    f.writes.mockImplementation(((frame: string, callback: () => void) => {
      const value = JSON.parse(frame) as Frame;
      if (value.method !== "bus/event") return original(frame, callback);
      f.frames.push(value);
      complete = callback;
      if (first === "synchronous") callback();
      return false;
    }) as typeof f.socket.write);
    f.request("bus/subscribe", { fromSeq: 1 });
    await flush();
    await flush();
    const written = complete;
    if (written === undefined) throw new Error("Missing held write");
    if (first !== "drain") written();
    else f.socket.emit("drain");
    await flush();
    expect(f.frames.filter((frame) => frame.method === "bus/event")).toHaveLength(1);
    if (first !== "drain") f.socket.emit("drain");
    else written();
    await flush();
    expect(
      f.frames.filter((frame) => frame.method === "bus/event").map((frame) => frame.params?.seq),
    ).toEqual([1, 2]);
  },
);

it("counts accepted queues before the first scheduled write at EOF and rejects later live events", async () => {
  const f = await setup(8);
  for (let i = 0; i < 3; i++) f.bus.submit({ title: "accepted" });
  f.holdEvents();
  f.request("bus/subscribe", { fromSeq: 1 }, "sub");
  f.socket.push(null);
  await flush();
  await flush();
  expect(f.socket.writableEnded).toBe(false);
  f.bus.submit({ title: "after EOF" });
  for (let i = 0; i < 3; i++) {
    f.release();
    await flush();
  }
  await flush();
  expect(
    f.frames.filter((frame) => frame.method === "bus/event").map((frame) => frame.params?.seq),
  ).toEqual([1, 2, 3]);
  expect(f.socket.writableFinished).toBe(true);
  expect(f.bus.state().tasks.every((task) => task.status === "pending")).toBe(true);
});

it("bounds live separately during replay and keeps dropped.lastSeq as the server watermark", async () => {
  const f = await setup(2);
  for (let i = 0; i < 3; i++) f.bus.submit({ title: "replay" });
  f.holdEvents();
  f.request("bus/subscribe", { fromSeq: 1 }, "sub");
  await flush();
  await flush();
  expect(f.socket.destroyed).toBe(false);
  f.bus.submit({ title: "live one" });
  f.bus.submit({ title: "live two" });
  expect(f.socket.destroyed).toBe(false);
  f.bus.submit({ title: "overflow" });
  expect(f.socket.destroyed).toBe(true);
  const attempted = f.writes.mock.calls.map(
    ([frame]) => JSON.parse(String(frame)) as { method?: string; params?: { lastSeq: number } },
  );
  expect(attempted.find((frame) => frame.method === "bus/dropped")?.params?.lastSeq).toBe(6);
  expect(f.bus.state().tasks.every((task) => task.status === "pending")).toBe(true);
});

it("keeps the original EOF deadline even when a write stalls and diagnostics throw", async () => {
  const f = await setup();
  f.bus.submit({ title: "held" });
  f.holdEvents();
  f.request("bus/subscribe", { fromSeq: 1 });
  await flush();
  await flush();
  f.socket.push(null);
  await flush();
  vi.mocked(process.stderr.write).mockImplementation(() => {
    throw new Error("diagnostics unavailable");
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(f.socket.destroyed).toBe(true);
  const count = f.writes.mock.calls.length;
  f.release();
  await flush();
  expect(f.writes).toHaveBeenCalledTimes(count);
});

it.each(["throw", "callback"])(
  "closes without advancing or retaining listeners on write %s failure",
  async (kind) => {
    const f = await setup(8);
    f.bus.submit({ title: "first" });
    f.bus.submit({ title: "second" });
    const original = Duplex.prototype.write.bind(f.socket),
      failure = new Error("write failed");
    f.writes.mockImplementation(((frame: string, callback: (error?: Error | null) => void) => {
      if ((JSON.parse(frame) as Frame).method !== "bus/event") return original(frame, callback);
      if (kind === "throw") throw failure;
      callback(failure);
      return false;
    }) as typeof f.socket.write);
    f.request("bus/subscribe", { fromSeq: 1 });
    await flush();
    await flush();
    expect(f.socket.destroyed).toBe(true);
    expect(f.writes).toHaveBeenCalledTimes(2);
    expect(f.socket.listenerCount("drain")).toBe(0);
  },
);
