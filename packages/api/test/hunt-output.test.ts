import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./fixtures/offline.js";
import { runHunt } from "../src/hunt.js";
import { runRealHunt } from "../src/chat.js";
import { CAPABILITIES, PROTOCOL_VERSION } from "../src/protocol.js";

const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));
let socket: Socket;
let outputEvents: EventEmitter;
let writes: { text: string; complete: (error?: Error) => void }[];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  transport.connect.mockReset().mockImplementation(() => {
    socket = new Socket({ allowHalfOpen: true });
    vi.spyOn(socket, "write").mockReturnValue(true);
    return socket;
  });
  outputEvents = new EventEmitter();
  writes = [];
  for (const method of ["once", "on", "off"] as const)
    vi.spyOn(process.stdout, method).mockImplementation(
      (name: string | symbol, listener: (...args: unknown[]) => void) => {
        outputEvents[method](name, listener);
        return process.stdout;
      },
    );
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    const done = typeof encoding === "function" ? encoding : callback;
    writes.push({ text: String(chunk), complete: (error) => done?.(error) });
    return false;
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(async () => {
  socket.destroy();
  await flush();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
function receive(...values: unknown[]): void {
  socket.emit("data", Buffer.from(values.map((value) => JSON.stringify(value) + "\n").join("")));
}
function accepted(): void {
  socket.emit("connect");
  receive({
    jsonrpc: "2.0",
    id: "init",
    result: {
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: "fixture",
      instanceId: "daemon",
      capabilities: [...CAPABILITIES],
    },
  });
  receive({ jsonrpc: "2.0", id: "sub", result: { lastSeq: 0 } });
  receive({
    jsonrpc: "2.0",
    id: "submit",
    result: { taskId: "full-task-id", rootTaskId: "full-task-id" },
  });
}
function event(seq: number, status = "running") {
  return {
    jsonrpc: "2.0",
    method: "bus/event",
    params: {
      seq,
      emittedAt: 0,
      kind: "task/statusChanged",
      taskId: "full-task-id",
      rootTaskId: "full-task-id",
      status,
    },
  };
}
function cancellations(): unknown[] {
  return vi
    .mocked(socket.write)
    .mock.calls.filter(([frame]) => String(frame).includes("task/cancel"));
}

it("serializes same-chunk events and preserves a queued terminal across peer close", async () => {
  const first = Promise.withResolvers<undefined>();
  const onEvent = vi.fn().mockReturnValueOnce(first.promise);
  const outcome = runHunt({ title: "task", onEvent }).catch((error: unknown) => error);
  accepted();
  receive(event(1), event(2, "completed"));
  expect(onEvent).toHaveBeenCalledTimes(1);
  expect(socket.isPaused()).toBe(true);
  socket.destroy();
  await flush();
  first.resolve(undefined);
  await flush();
  expect(await outcome).toEqual({ taskId: "full-task-id", status: "completed" });
  expect(onEvent).toHaveBeenCalledTimes(2);
  expect(transport.connect).toHaveBeenCalledOnce();
});

it("knows a terminal before awaiting its output so abort cannot send cancellation", async () => {
  const rendered = Promise.withResolvers<undefined>();
  const controller = new AbortController();
  let done = false;
  const outcome = runHunt({
    title: "task",
    abort: controller.signal,
    onEvent: () => rendered.promise,
  }).then((result) => {
    done = true;
    return result;
  });
  accepted();
  receive(event(1, "completed"));
  await flush();
  expect(done).toBe(false);
  controller.abort();
  expect(cancellations()).toHaveLength(0);
  rendered.resolve(undefined);
  expect((await outcome).status).toBe("completed");
});

it("sends cancellation while only a nonterminal output is waiting", async () => {
  const rendered = Promise.withResolvers<undefined>();
  const controller = new AbortController();
  const onEvent = vi.fn().mockReturnValueOnce(rendered.promise);
  const outcome = runHunt({ title: "task", abort: controller.signal, onEvent });
  accepted();
  receive(event(1));
  controller.abort();
  expect(cancellations()).toHaveLength(1);
  receive({ jsonrpc: "2.0", id: "cancel", result: { ok: true } });
  receive(event(2, "completed"));
  expect(onEvent).toHaveBeenCalledTimes(1);
  rendered.resolve(undefined);
  expect((await outcome).status).toBe("completed");
  expect(cancellations()).toHaveLength(1);
});

it.each([false, true])(
  "waits for stdout callback and drain in either order (callback first=%s)",
  async (callbackFirst) => {
    const outcome = runRealHunt("task");
    let done = false;
    void outcome.then(() => {
      done = true;
    });
    accepted();
    receive(event(1), event(2, "completed"));
    expect(writes).toHaveLength(1);
    if (callbackFirst) writes[0]?.complete();
    else outputEvents.emit("drain");
    await flush();
    expect(writes).toHaveLength(1);
    if (callbackFirst) outputEvents.emit("drain");
    else writes[0]?.complete();
    await flush();
    expect(writes).toHaveLength(2);
    writes[1]?.complete();
    outputEvents.emit("drain");
    await flush();
    expect(writes[2]?.text).toBe("hunt full-task-id completed\n");
    expect(done).toBe(false);
    writes[2]?.complete();
    outputEvents.emit("drain");
    expect(await outcome).toBe(0);
    expect(outputEvents.eventNames()).toHaveLength(0);
  },
);

it.each(["error", "close", "timeout"])(
  "settles output %s without cancelling the accepted task",
  async (kind) => {
    const outcome = runRealHunt("task");
    accepted();
    receive(event(1));
    if (kind === "error") {
      const error = new Error("output unavailable");
      writes[0]?.complete(error);
      await flush();
      expect(() => outputEvents.emit("error", error)).not.toThrow();
    } else if (kind === "close") outputEvents.emit("close");
    else await vi.advanceTimersByTimeAsync(300_000);
    expect(await outcome).toBe(1);
    if (kind === "timeout") {
      const error = new Error("late output failure");
      writes[0]?.complete(error);
      expect(() => outputEvents.emit("error", error)).not.toThrow();
    }
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining("codant task show full-task-id"),
    );
    expect(cancellations()).toHaveLength(0);
    expect(outputEvents.eventNames()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("bounds only the backlog held behind a pending consumer and never cancels on overflow", async () => {
  const rendered = Promise.withResolvers<undefined>();
  const outcome = runHunt({ title: "task", onEvent: () => rendered.promise }).catch(
    (error: unknown) => error,
  );
  accepted();
  receive(event(1));
  receive(...Array.from({ length: 257 }, (_, index) => event(index + 2)));
  expect(String(await outcome)).toMatch(/backlog.*codant task show full-task-id/);
  expect(cancellations()).toHaveLength(0);
  rendered.resolve(undefined);
  await flush();
});

it("awaits a recovered terminal snapshot before finishing observation", async () => {
  const rendered = Promise.withResolvers<undefined>();
  let done = false;
  const outcome = runHunt({ title: "task", onEvent: () => rendered.promise }).then((result) => {
    done = true;
    return result;
  });
  accepted();
  socket.destroy();
  await flush();
  await vi.advanceTimersByTimeAsync(250);
  socket.emit("connect");
  receive({
    jsonrpc: "2.0",
    id: "init",
    result: {
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: "fixture",
      instanceId: "daemon",
      capabilities: [...CAPABILITIES],
    },
  });
  receive({ jsonrpc: "2.0", id: "sub", error: { code: -32013, message: "cursor expired" } });
  receive({
    jsonrpc: "2.0",
    id: "state",
    result: {
      tasks: [
        {
          id: "full-task-id",
          rootTaskId: "full-task-id",
          title: "task",
          acceptance: "",
          status: "completed",
          dependencies: [],
          acceptanceMet: true,
          createdAt: 0,
          updatedAt: 1,
        },
      ],
      signals: [],
      agents: [],
      lastSeq: 1,
    },
  });
  await flush();
  expect(done).toBe(false);
  rendered.resolve(undefined);
  expect((await outcome).status).toBe("completed");
  expect(cancellations()).toHaveLength(0);
});
