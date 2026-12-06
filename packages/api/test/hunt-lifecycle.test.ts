import { getEventListeners } from "node:events";
import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runHunt } from "../src/hunt.js";
import { CAPABILITIES, PROTOCOL_VERSION } from "../src/protocol.js";

const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));
let socket: Socket;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  socket = new Socket({ allowHalfOpen: true });
  vi.spyOn(socket, "write").mockReturnValue(true);
  transport.connect.mockReset().mockReturnValue(socket);
});
afterEach(async () => {
  socket.destroy();
  await new Promise<void>((resolve) => setImmediate(resolve));
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function receive(value: unknown): void {
  socket.emit("data", Buffer.from(JSON.stringify(value) + "\n"));
}
function reply(id: string, result: unknown): void {
  receive({ jsonrpc: "2.0", id, result });
}
function initialize(): void {
  socket.emit("connect");
  reply("init", {
    protocolVersion: PROTOCOL_VERSION,
    serverVersion: "fixture",
    instanceId: "daemon",
    capabilities: [...CAPABILITIES],
  });
  reply("sub", { lastSeq: 0 });
}
function accepted(): void {
  reply("submit", { taskId: "own-task", rootTaskId: "own-task" });
}
function event(
  seq: number,
  taskId = "own-task",
  rootTaskId = "own-task",
  status = "completed",
): void {
  receive({
    jsonrpc: "2.0",
    method: "bus/event",
    params: { seq, emittedAt: 0, kind: "task/statusChanged", taskId, rootTaskId, status },
  });
}
function requests(method: string): unknown[] {
  return vi
    .mocked(socket.write)
    .mock.calls.map(([frame]) => JSON.parse(String(frame)) as { method: string })
    .filter((frame) => frame.method === method);
}

it.each(["json", "initialize", "response-id", "event-schema"])(
  "settles invalid %s without throwing from the socket listener",
  async (kind) => {
    const outcome = runHunt({ title: "task" }).catch((error: unknown) => error);
    socket.emit("connect");
    expect(() => {
      if (kind === "json") socket.emit("data", Buffer.from("{\n"));
      else if (kind === "initialize") reply("init", {});
      else if (kind === "response-id") reply("unrequested", {});
      else event(0);
    }).not.toThrow();
    expect(socket.destroyed).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("buffers early events, shows only the accepted tree and keeps an early real terminal", async () => {
  const onEvent = vi.fn();
  const controller = new AbortController();
  const outcome = runHunt({ title: "task", onEvent, abort: controller.signal }).catch(
    (error: unknown) => error,
  );
  initialize();
  event(1, "own-child");
  event(2, "other", "other");
  event(3);
  expect(onEvent).not.toHaveBeenCalled();
  controller.abort();
  accepted();
  expect(socket.destroyed).toBe(true);
  expect(await outcome).toEqual({ taskId: "own-task", status: "completed" });
  expect(onEvent.mock.calls.map(([line]) => line)).toEqual([
    "[1] task/statusChanged own-chil -> completed",
    "[3] task/statusChanged own-task -> completed",
  ]);
  expect(requests("task/cancel")).toHaveLength(0);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  expect(() => socket.emit("error", new Error("late destruction error"))).not.toThrow();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const name of ["data", "connect", "close", "error"])
    expect(socket.listenerCount(name)).toBe(0);
});

it("does not create a socket for an already aborted request", async () => {
  const outcome = runHunt({ title: "task", abort: AbortSignal.abort() }).catch(
    (error: unknown) => error,
  );
  expect(transport.connect).not.toHaveBeenCalled();
  expect(await outcome).toBeInstanceOf(Error);
});

it("aborts before submission without allowing a late handshake to submit", async () => {
  const controller = new AbortController();
  const outcome = runHunt({ title: "task", abort: controller.signal }).catch(
    (error: unknown) => error,
  );
  socket.emit("connect");
  controller.abort();
  expect(socket.destroyed).toBe(true);
  initialize();
  expect(requests("task/submit")).toHaveLength(0);
  expect(await outcome).toBeInstanceOf(Error);
});

it.each(["rejected", "malformed", "accepted"])(
  "remembers pending-submit cancellation and handles its %s response honestly",
  async (kind) => {
    const controller = new AbortController();
    const outcome = runHunt({ title: "task", abort: controller.signal }).catch(
      (error: unknown) => error,
    );
    initialize();
    controller.abort();
    accepted();
    expect(requests("task/cancel")).toEqual([
      {
        jsonrpc: "2.0",
        id: "cancel",
        method: "task/cancel",
        params: { taskId: "own-task", reason: "client interrupt" },
      },
    ]);
    if (kind === "rejected")
      receive({ jsonrpc: "2.0", id: "cancel", error: { code: -32012, message: "cannot cancel" } });
    else reply("cancel", { ok: kind === "accepted" });
    if (kind === "accepted") {
      expect(socket.destroyed).toBe(false);
      event(1, "own-task", "own-task", "cancelled");
      expect(await outcome).toEqual({ taskId: "own-task", status: "cancelled" });
      return;
    }
    expect(socket.destroyed).toBe(true);
    expect(String(await outcome)).toContain("codant task show own-task");
  },
);

it("reports submission outcome as unknown on disconnect without inventing a task identity", async () => {
  const outcome = runHunt({ title: "task" }).catch((error: unknown) => error);
  initialize();
  socket.emit("close");
  expect(String(await outcome)).toMatch(/unknown.*codant task list/);
  expect(requests("task/submit")).toHaveLength(1);
});

it("settles an observer failure with the known task and releases its listeners", async () => {
  const controller = new AbortController();
  const outcome = runHunt({
    title: "task",
    abort: controller.signal,
    onEvent: () => {
      throw new Error("observer unavailable");
    },
  }).catch((error: unknown) => error);
  initialize();
  accepted();
  expect(() => event(1)).not.toThrow();
  expect(socket.destroyed).toBe(true);
  expect(String(await outcome)).toContain("codant task show own-task");
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("retains the full bounded early window until the task identity is known", async () => {
  const onEvent = vi.fn();
  const outcome = runHunt({ title: "task", onEvent }).catch((error: unknown) => error);
  initialize();
  for (let seq = 1; seq <= 255; seq++) event(seq, "child");
  event(256);
  accepted();
  expect(socket.destroyed).toBe(true);
  expect(await outcome).toEqual({ taskId: "own-task", status: "completed" });
  expect(onEvent).toHaveBeenCalledTimes(256);
});
