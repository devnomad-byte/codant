import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { afterEach, expect, it } from "vitest";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { BusEvent } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import "./fixtures/offline.js";
import { acceptConnection } from "../src/connection.js";
import { busEventNotificationSchema } from "../src/protocol.js";

interface Frame {
  id?: string;
  method?: string;
  params?: BusEvent;
  result?: unknown;
  error?: { code: number };
}

class MemorySocket extends EventEmitter {
  readonly frames: Frame[] = [];
  readonly writableLength = 0;
  destroyed = false;
  writableEnded = false;
  write(frame: string, complete: () => void): boolean {
    this.frames.push(JSON.parse(frame) as Frame);
    complete();
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
  request(method: string, params: unknown = {}, id = "rpc"): void {
    this.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
  }
}

const sockets: MemorySocket[] = [];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await flush();
});
function setup(capacity = 8) {
  const socket = new MemorySocket(),
    bus = new PheromoneBus(new FakeClock());
  sockets.push(socket);
  acceptConnection(
    socket as unknown as Socket,
    "fixture",
    { bus, modelClient: {} as ModelClient },
    { eventQueueCapacity: capacity },
  );
  socket.request("daemon/initialize", { protocolVersion: "0.1" }, "init");
  return { socket, bus };
}

it("replies before inclusive replay and live events, rejecting a second subscription", async () => {
  const { socket, bus } = setup();
  bus.submit({ title: "first" });
  bus.submit({ title: "second" });
  socket.request("bus/subscribe", { fromSeq: 1 }, "sub");
  bus.submit({ title: "third" });
  socket.request("bus/subscribe", {}, "duplicate");
  for (let i = 0; i < 4; i++) await flush();
  expect(socket.frames[1]).toEqual({ jsonrpc: "2.0", id: "sub", result: { lastSeq: 2 } });
  expect(socket.frames.find((frame) => frame.id === "duplicate")?.error?.code).toBe(-32012);
  expect(
    socket.frames.filter((frame) => frame.method === "bus/event").map((frame) => frame.params?.seq),
  ).toEqual([1, 2, 3]);
  expect(socket.destroyed).toBe(false);
});

it("drops only an overflowing observer and leaves its tasks pending", async () => {
  const { socket, bus } = setup(1);
  socket.request("bus/subscribe", {}, "sub");
  const first = bus.submit({ title: "first" }),
    second = bus.submit({ title: "second" });
  expect(socket.destroyed).toBe(true);
  expect(socket.frames.at(-1)?.method).toBe("bus/dropped");
  const count = socket.frames.length;
  bus.submit({ title: "after close" });
  await flush();
  expect(socket.frames).toHaveLength(count);
  expect(bus.taskGet(first.id).task.status).toBe("pending");
  expect(bus.taskGet(second.id).task.status).toBe("pending");
});

it.each([0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, 1])(
  "adapts rejected amount %s identically in replay and live without changing audit",
  async (amount) => {
    for (const live of [false, true]) {
      const { socket, bus } = setup();
      const task = bus.submit({ title: "rejected deposit" });
      if (live) socket.request("bus/subscribe");
      expect(() => bus.deposit(task.id, "stale", 1, "alarm", amount)).toThrow();
      const audit = bus.subscribe(1, () => {});
      audit.unsubscribe();
      const original = audit.replay.at(-1);
      if (!live) socket.request("bus/subscribe", { fromSeq: 1 });
      for (let i = 0; i < 4; i++) await flush();
      const wire = socket.frames.find((frame) => frame.params?.kind === "signal/rejected")?.params;
      expect(busEventNotificationSchema.safeParse(wire).success).toBe(true);
      expect(wire).toMatchObject({
        seq: original?.seq,
        taskId: task.id,
        rootTaskId: task.id,
        reason: "staleLease",
      });
      if (Number.isFinite(amount) && !Number.isSafeInteger(amount)) {
        expect(wire?.amount).toBeUndefined();
        expect(wire?.message).toBe(`attempted amount: ${amount}`);
      } else expect(wire).toEqual(original);
      expect(original?.amount).toBe(Number.isFinite(amount) ? amount : undefined);
      const after = bus.subscribe(1, () => {});
      after.unsubscribe();
      expect(after.replay.at(-1)).toBe(original);
    }
  },
);

it("leaves successful deposit events unchanged on the same wire outlet", async () => {
  const { socket, bus } = setup();
  const task = bus.submit({ title: "accepted deposit" });
  socket.request("bus/subscribe");
  bus.depositExternal(task.id, "observer", "trail", 2, "retained note");
  const audit = bus.subscribe(1, () => {});
  audit.unsubscribe();
  for (let i = 0; i < 3; i++) await flush();
  const event = socket.frames.find((frame) => frame.params?.kind === "signal/deposited")?.params;
  expect(busEventNotificationSchema.safeParse(event).success).toBe(true);
  expect(event).toEqual(audit.replay.at(-1));
  expect(event?.amount).toBe(2);
});
