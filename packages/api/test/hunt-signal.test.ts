import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./fixtures/offline.js";
import { runRealHunt } from "../src/chat.js";
import { HUNT_PLAN_FIELDS } from "../src/hunt-protocol.js";
import { HUNT_CAPABILITIES, HUNT_PROTOCOL_VERSION } from "../src/protocol.js";

const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));
let socket: Socket;
let interrupt: (() => void) | undefined;
let held: ((error?: Error) => void) | undefined;
let hold: boolean;
let outputEvents: EventEmitter;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  socket = new Socket({ allowHalfOpen: true });
  vi.spyOn(socket, "write").mockReturnValue(true);
  transport.connect.mockReset().mockReturnValue(socket);
  interrupt = undefined;
  held = undefined;
  hold = false;
  const on = process.on.bind(process);
  const off = process.off.bind(process);
  vi.spyOn(process, "on").mockImplementation((name, listener) => {
    if (name === "SIGINT") interrupt = listener;
    else on(name, listener);
    return process;
  });
  vi.spyOn(process, "off").mockImplementation((name, listener) => {
    if (name === "SIGINT" && listener === interrupt) interrupt = undefined;
    else off(name, listener);
    return process;
  });
  outputEvents = new EventEmitter();
  for (const method of ["once", "off"] as const)
    vi.spyOn(process.stdout, method).mockImplementation(
      (name: string | symbol, listener: (...args: unknown[]) => void) => {
        outputEvents[method](name, listener);
        return process.stdout;
      },
    );
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    const complete = typeof encoding === "function" ? encoding : callback;
    if (hold && String(chunk).startsWith("[1] task/statusChanged ")) {
      held = (error) => complete?.(error);
      hold = false;
    } else complete?.();
    return true;
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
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
function initialize(): void {
  socket.emit("connect");
  receive({
    jsonrpc: "2.0",
    id: "init",
    result: {
      protocolVersion: HUNT_PROTOCOL_VERSION,
      serverVersion: "fixture",
      instanceId: "daemon",
      capabilities: [...HUNT_CAPABILITIES],
      huntPlan: HUNT_PLAN_FIELDS,
    },
  });
  receive({ jsonrpc: "2.0", id: "approval-sub", result: { subscribed: true } });
  receive({ jsonrpc: "2.0", id: "sub", result: { lastSeq: 0 } });
}
function accepted(): void {
  receive({
    jsonrpc: "2.0",
    id: "submit",
    result: { taskId: "complete-task-id", rootTaskId: "complete-task-id" },
  });
}
function completed(): void {
  receive({
    jsonrpc: "2.0",
    method: "bus/event",
    params: {
      seq: 1,
      emittedAt: 0,
      kind: "task/statusChanged",
      taskId: "complete-task-id",
      rootTaskId: "complete-task-id",
      status: "completed",
    },
  });
}
function requests(method: string): unknown[] {
  return vi.mocked(socket.write).mock.calls.filter(([frame]) => String(frame).includes(method));
}

it("SIGINT before submission exits 130 and removes only its signal listener", async () => {
  const outcome = runRealHunt("task");
  expect(interrupt).toBeTypeOf("function");
  interrupt?.();
  expect(await outcome).toBe(130);
  expect(requests("task/submit")).toHaveLength(0);
  expect(interrupt).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("remembers submission-time SIGINT, sends one cancel, then prints the real terminal", async () => {
  const outcome = runRealHunt("task");
  initialize();
  expect(requests("task/submit")).toHaveLength(1);
  expect(interrupt).toBeTypeOf("function");
  interrupt?.();
  interrupt?.();
  accepted();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(requests("task/cancel")).toHaveLength(1);
  receive({ jsonrpc: "2.0", id: "cancel", result: { ok: true } });
  completed();
  expect(await outcome).toBe(130);
  expect(process.stdout.write).toHaveBeenCalledWith(
    "hunt complete-task-id completed\n",
    expect.any(Function),
  );
  expect(interrupt).toBeUndefined();
});

it.each([false, true])(
  "does not cancel a rendering terminal and preserves IO failure priority (%s)",
  async (outputFails) => {
    hold = true;
    const outcome = runRealHunt("task");
    initialize();
    expect(requests("task/submit")).toHaveLength(1);
    accepted();
    completed();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(held).toBeTypeOf("function");
    expect(outputEvents.listenerCount("error")).toBe(1);
    expect(interrupt).toBeTypeOf("function");
    interrupt?.();
    expect(requests("task/cancel")).toHaveLength(0);
    if (outputFails) {
      const error = new Error("broken stdout");
      held?.(error);
      outputEvents.emit("error", error);
    } else held?.();
    expect(await outcome).toBe(outputFails ? 1 : 130);
    expect(interrupt).toBeUndefined();
    expect(outputEvents.eventNames()).toHaveLength(0);
  },
);
