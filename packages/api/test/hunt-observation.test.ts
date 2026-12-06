import { EventEmitter } from "node:events";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { runHunt } from "../src/hunt.js";
import type { HuntObservationOrigin } from "../src/hunt.js";
import { runRealHunt } from "../src/chat.js";
import { HUNT_CAPABILITIES, HUNT_PROTOCOL_VERSION } from "../src/protocol.js";
import { HUNT_PLAN_FIELDS } from "../src/hunt-protocol.js";

// Only an in-memory socket; this fixture never opens a pipe, file, or network.
const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));

class RamSocket extends EventEmitter {
  destroyed = false;
  readonly frames: { id: string; method: string; params: unknown }[] = [];

  write(frame: string): boolean {
    this.frames.push(JSON.parse(frame) as { id: string; method: string; params: unknown });
    return true;
  }
  pause(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close");
    }
    return this;
  }
}

let sockets: RamSocket[];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  sockets = [];
  transport.connect.mockReset().mockImplementation(() => {
    const socket = new RamSocket();
    sockets.push(socket);
    return socket;
  });
});
afterEach(() => {
  // These are local EventEmitters and virtual timers, not OS handles or files.
  for (const socket of sockets) socket.destroy();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function reply(socket: RamSocket, id: string, result: unknown): void {
  socket.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"));
}
function initialize(socket: RamSocket, instanceId: string): void {
  socket.emit("connect");
  reply(socket, "init", {
    protocolVersion: HUNT_PROTOCOL_VERSION,
    serverVersion: "ram",
    instanceId,
    capabilities: [...HUNT_CAPABILITIES],
    huntPlan: HUNT_PLAN_FIELDS,
  });
  reply(socket, "approval-sub", { subscribed: true });
  reply(socket, "sub", { lastSeq: 0 });
}
function accepted(socket: RamSocket): void {
  reply(socket, "submit", { taskId: "task", rootTaskId: "task" });
}
function terminal(socket: RamSocket): void {
  socket.emit(
    "data",
    Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "bus/event",
        params: {
          seq: 1,
          emittedAt: 0,
          kind: "task/statusChanged",
          taskId: "task",
          rootTaskId: "task",
          status: "completed",
        },
      }) + "\n",
    ),
  );
}
function current(): RamSocket {
  const socket = sockets.at(-1);
  if (!socket) throw new Error("Missing in-memory connection");
  return socket;
}

it("binds observation to the displayed receipt, retires the old socket and reobserves the same daemon", async () => {
  const display = Promise.withResolvers<undefined>();
  const origins: HuntObservationOrigin[] = [];
  const outcome = runHunt({
    title: "ram task",
    onAccepted: () => display.promise,
    onObservation: (origin) => origins.push(origin),
  });
  const first = current();
  initialize(first, "daemon-a");
  accepted(first);
  expect(origins).toHaveLength(0);
  display.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(origins).toHaveLength(1);
  expect(origins[0]).toMatchObject({ instanceId: "daemon-a", taskId: "task", rootTaskId: "task" });

  first.destroy();
  expect(origins[0]?.signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(250);
  const second = current();
  expect(second).not.toBe(first);
  initialize(second, "daemon-a");
  expect(origins).toHaveLength(2);
  expect(origins[1]?.signal.aborted).toBe(false);
  expect(second.frames.filter((frame) => frame.method === "task/submit")).toHaveLength(0);

  terminal(second);
  expect(await outcome).toEqual({ taskId: "task", status: "completed" });
  expect(origins[1]?.signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not attach the old receipt to a different daemon after reconnect", async () => {
  const origins: HuntObservationOrigin[] = [];
  const outcome = runHunt({ title: "ram task", onObservation: (origin) => origins.push(origin) });
  const first = current();
  initialize(first, "daemon-a");
  accepted(first);
  expect(origins).toHaveLength(1);
  first.destroy();
  expect(origins[0]?.signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(250);
  const second = current();
  initialize(second, "daemon-b");
  expect(origins).toHaveLength(1);
  expect(second.frames.filter((frame) => frame.method === "task/submit")).toHaveLength(0);
  terminal(second);
  expect(await outcome).toEqual({ taskId: "task", status: "completed" });
  expect(vi.getTimerCount()).toBe(0);
});

function approval(socket: RamSocket, approvalId: string): void {
  socket.emit(
    "data",
    Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "approval/request",
        params: { approvalId, tool: "edit", path: "fixture.txt" },
      }) + "\n",
    ),
  );
}

it("keeps both approval prompts behind their original progress barriers", async () => {
  vi.spyOn(process.stdout, "write").mockImplementation((_chunk, encoding, callback) => {
    (typeof encoding === "function" ? encoding : callback)?.();
    return true;
  });
  const first = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<boolean>();
  const onApproval = vi.fn().mockResolvedValue("denied");
  const progress = {
    observe: vi.fn(),
    event: vi.fn(),
    pause: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise),
    resume: vi.fn(),
    close: vi.fn(),
  };
  const outcome = runRealHunt("ram task", onApproval, {}, progress);
  const socket = current();
  initialize(socket, "daemon-a");
  accepted(socket);
  await vi.advanceTimersByTimeAsync(0);
  approval(socket, "approval-a");
  approval(socket, "approval-b");
  expect(progress.pause).toHaveBeenCalledTimes(2);
  expect(onApproval).not.toHaveBeenCalled();
  first.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(onApproval).toHaveBeenCalledTimes(1);
  expect(onApproval.mock.calls[0]?.[0]).toMatchObject({ approvalId: "approval-a" });
  second.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(onApproval).toHaveBeenCalledTimes(2);
  expect(progress.resume).toHaveBeenCalledTimes(2);
  const replies = socket.frames.filter((frame) => frame.method === "approval/respond");
  expect(replies.map((item) => item.params)).toEqual([
    { approvalId: "approval-a", decision: "denied" },
    { approvalId: "approval-b", decision: "denied" },
  ]);
  for (const item of replies) reply(socket, item.id, { ok: true });
  terminal(socket);
  expect(await outcome).toBe(0);
  expect(progress.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("expires the original approval while a progress write remains unconfirmed", async () => {
  vi.spyOn(process.stdout, "write").mockImplementation((_chunk, encoding, callback) => {
    (typeof encoding === "function" ? encoding : callback)?.();
    return true;
  });
  const pending = Promise.withResolvers<boolean>();
  const onApproval = vi.fn().mockResolvedValue("approved");
  const progress = {
    observe: vi.fn(),
    event: vi.fn(),
    pause: vi.fn().mockReturnValue(pending.promise),
    resume: vi.fn(),
    close: vi.fn(),
  };
  const outcome = runRealHunt("ram task", onApproval, {}, progress);
  const socket = current();
  initialize(socket, "daemon-a");
  accepted(socket);
  await vi.advanceTimersByTimeAsync(0);
  approval(socket, "approval-a");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(onApproval).not.toHaveBeenCalled();
  const replies = socket.frames.filter((frame) => frame.method === "approval/respond");
  expect(replies).toHaveLength(1);
  expect(replies[0]?.params).toEqual({ approvalId: "approval-a", decision: "abort" });
  pending.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(onApproval).not.toHaveBeenCalled();
  reply(socket, replies[0]?.id ?? "missing", { ok: true });
  terminal(socket);
  expect(await outcome).toBe(0);
  expect(progress.resume).toHaveBeenCalledOnce();
  expect(progress.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
