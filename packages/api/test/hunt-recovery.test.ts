/// <reference lib="es2024.promise" />

import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runRealHunt } from "../src/chat.js";
import { runHunt as actualRunHunt } from "../src/hunt.js";
import type { HuntOptions } from "../src/hunt.js";
import { HUNT_CAPABILITIES, HUNT_PROTOCOL_VERSION } from "../src/protocol.js";
import { HUNT_PLAN_FIELDS } from "../src/hunt-protocol.js";

const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));
let sockets: Socket[] = [];
const closes = new Map<Socket, { original: Promise<void>; closed: boolean }>();
const runs: { original: Promise<unknown>; settled: boolean; rejected: boolean; value?: unknown }[] =
  [];

function runHunt(options: HuntOptions): ReturnType<typeof actualRunHunt> {
  const original = actualRunHunt(options);
  const owner = { original, settled: false, rejected: false, value: undefined as unknown };
  runs.push(owner);
  void original.then(
    (value) => {
      owner.value = value;
      owner.settled = true;
    },
    (error: unknown) => {
      owner.rejected = true;
      owner.value = error;
      owner.settled = true;
    },
  );
  return original;
}
function closed(socket: Socket): Promise<void> {
  const owner = closes.get(socket);
  if (owner === undefined) throw new Error("Socket has no original close observer");
  return owner.original;
}

beforeEach(() => {
  if (runs.length || sockets.length || closes.size)
    throw new Error("Previous Hunt fixture owners were not confirmed closed");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  transport.connect.mockReset().mockImplementation(() => {
    const socket = new Socket({ allowHalfOpen: true });
    const close = Promise.withResolvers<undefined>();
    const owner = { original: close.promise, closed: false };
    socket.once("close", () => {
      owner.closed = true;
      close.resolve(undefined);
    });
    closes.set(socket, owner);
    vi.spyOn(socket, "write").mockReturnValue(true);
    sockets.push(socket);
    return socket;
  });
});
afterEach(async () => {
  if (runs.some((owner) => !owner.settled) || sockets.some((socket) => !socket.destroyed))
    throw new Error("Original Hunt operation is unsettled; fixture owners retained");
  await Promise.allSettled(runs.map((owner) => owner.original));
  await Promise.all(sockets.map(closed));
  expect([...closes.values()].every((owner) => owner.closed)).toBe(true);
  expect(sockets.every((socket) => socket.closed)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  runs.length = 0;
  sockets = [];
  closes.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function current(): Socket {
  const socket = sockets.at(-1);
  if (!socket) throw new Error("No connection");
  return socket;
}
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
function receive(value: unknown): void {
  current().emit("data", Buffer.from(JSON.stringify(value) + "\n"));
}
function reply(id: string, result: unknown): void {
  receive({ jsonrpc: "2.0", id, result });
}
function initialize(): void {
  current().emit("connect");
  reply("init", {
    protocolVersion: HUNT_PROTOCOL_VERSION,
    serverVersion: "fixture",
    instanceId: "daemon",
    capabilities: [...HUNT_CAPABILITIES],
    huntPlan: HUNT_PLAN_FIELDS,
  });
}
function accepted(): void {
  initialize();
  reply("sub", { lastSeq: 500 });
  reply("submit", { taskId: "original-task", rootTaskId: "original-task" });
}
function event(
  seq: number,
  status = "running",
  taskId = "original-task",
  rootTaskId = "original-task",
): void {
  receive({
    jsonrpc: "2.0",
    method: "bus/event",
    params: { seq, emittedAt: 0, kind: "task/statusChanged", taskId, rootTaskId, status },
  });
}
function requests(method: string, selected = sockets): { params: unknown }[] {
  return selected
    .flatMap((socket) =>
      vi
        .mocked(socket.write)
        .mock.calls.map(
          ([frame]) => JSON.parse(String(frame)) as { method: string; params: unknown },
        ),
    )
    .filter((frame) => frame.method === method);
}
async function reconnect(): Promise<void> {
  const original = current();
  original.destroy();
  await closed(original);
  await vi.advanceTimersByTimeAsync(250);
  expect(sockets).toHaveLength(2);
  initialize();
}
function snapshot(status: string, lastSeq = 70, taskId = "original-task") {
  return {
    tasks: [
      {
        id: taskId,
        rootTaskId: taskId,
        title: "task",
        acceptance: "",
        status,
        dependencies: [],
        acceptanceMet: status === "completed",
        ...(status === "cancelled" ? {} : { failure: "original failure reason" }),
        createdAt: 0,
        updatedAt: 1,
      },
    ],
    signals: [],
    agents: [],
    lastSeq,
  };
}

it("reconnects only observation from the last valid global event plus one", async () => {
  const onEvent = vi.fn();
  const outcome = runHunt({ title: "task", onEvent }).catch((error: unknown) => error);
  accepted();
  event(10);
  event(11, "running", "unrelated", "unrelated");
  const oldData = current().listeners("data")[0];
  if (!oldData) throw new Error("Missing data listener");
  await reconnect();
  oldData(
    Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "sub", result: { lastSeq: 500 } }) + "\n"),
  );
  expect(requests("bus/subscribe").at(-1)?.params).toEqual({ fromSeq: 12 });
  reply("sub", { lastSeq: 900 });
  event(12, "completed");
  expect(await outcome).toEqual({ taskId: "original-task", status: "completed" });
  expect(requests("task/submit")).toHaveLength(1);
  expect(requests("task/cancel")).toHaveLength(0);
  expect(onEvent.mock.calls.map(([line]) => line)).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("ignores dropped server watermarks when resuming the client cursor", async () => {
  const outcome = runHunt({ title: "task" }).catch((error: unknown) => error);
  accepted();
  event(1);
  receive({ jsonrpc: "2.0", method: "bus/dropped", params: { lastSeq: 999_999 } });
  await reconnect();
  expect(requests("bus/subscribe").at(-1)?.params).toEqual({ fromSeq: 2 });
  reply("sub", { lastSeq: 999_999 });
  event(2, "completed");
  expect(await outcome).toEqual({ taskId: "original-task", status: "completed" });
});

it.each(["running", "failed"])(
  "uses a task-scoped %s snapshot when the replay cursor expired",
  async (status) => {
    const onEvent = vi.fn();
    const outcome = runHunt({ title: "task", onEvent }).catch((error: unknown) => error);
    accepted();
    event(3);
    await reconnect();
    receive({ jsonrpc: "2.0", id: "sub", error: { code: -32013, message: "cursor too old" } });
    expect(requests("bus/state").at(-1)?.params).toEqual({ taskId: "original-task" });
    reply("state", snapshot(status));
    if (status === "running") {
      expect(requests("bus/subscribe").at(-1)?.params).toEqual({ fromSeq: 71 });
      reply("sub", { lastSeq: 70 });
      event(71, "completed");
    } else expect(requests("bus/subscribe", [current()])).toHaveLength(1);
    expect(await outcome).toEqual({
      taskId: "original-task",
      status: status === "running" ? "completed" : "failed",
    });
    if (status === "failed")
      expect(onEvent.mock.calls.flat().join("\n")).toContain("original failure reason");
    expect(requests("task/submit")).toHaveLength(1);
  },
);

it("recovers overflow through a new snapshot connection before acting on cancellation intent", async () => {
  const controller = new AbortController();
  const outcome = runHunt({ title: "task", abort: controller.signal }).catch(
    (error: unknown) => error,
  );
  initialize();
  reply("sub", { lastSeq: 0 });
  for (let seq = 1; seq <= 257; seq++) event(seq, "running", "child");
  controller.abort();
  reply("submit", { taskId: "original-task", rootTaskId: "original-task" });
  await flush();
  await vi.advanceTimersByTimeAsync(250);
  expect(sockets).toHaveLength(2);
  initialize();
  expect(requests("bus/state").at(-1)?.params).toEqual({ taskId: "original-task" });
  expect(requests("bus/subscribe", [current()])).toHaveLength(0);
  reply("state", snapshot("completed", 257));
  expect(await outcome).toEqual({ taskId: "original-task", status: "completed" });
  expect(requests("task/cancel")).toHaveLength(0);
  expect(requests("task/submit")).toHaveLength(1);
});

it("WIKI-048 #4917 recovers early overflow after confirming the original receipt output", async () => {
  const output = new EventEmitter();
  const writes: { text: string; complete: () => void }[] = [];
  for (const method of ["once", "off"] as const)
    vi.spyOn(process.stdout, method).mockImplementation((name, listener) => {
      output[method](name, listener);
      return process.stdout;
    });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    const done = typeof encoding === "function" ? encoding : callback;
    writes.push({ text: String(chunk), complete: () => done?.() });
    return false;
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);

  let settled = false;
  const outcome = runRealHunt("task").finally(() => {
    settled = true;
  });
  try {
    initialize();
    reply("approval-sub", { subscribed: true });
    reply("sub", { lastSeq: 0 });
    for (let seq = 1; seq <= 257; seq++) event(seq, "running", "child");

    const original = current();
    const frames = [
      {
        jsonrpc: "2.0",
        id: "submit",
        result: { taskId: "original-task", rootTaskId: "original-task" },
      },
      {
        jsonrpc: "2.0",
        method: "bus/event",
        params: {
          seq: 258,
          emittedAt: 0,
          kind: "task/statusChanged",
          taskId: "original-task",
          rootTaskId: "original-task",
          status: "failed",
        },
      },
    ];
    original.emit(
      "data",
      Buffer.from(frames.map((frame) => JSON.stringify(frame) + "\n").join("")),
    );
    const receipt = "已受理任务 original-task；查询：codant task show original-task\n";
    expect(writes.map(({ text }) => text)).toEqual([receipt]);
    expect(original.isPaused()).toBe(true);
    expect(requests("task/submit")).toHaveLength(1);

    writes[0]?.complete();
    await flush();
    expect(original.destroyed).toBe(false);
    expect(writes).toHaveLength(1);
    output.emit("drain");
    await flush();
    expect(original.destroyed).toBe(true);
    await closed(original);
    expect(settled).toBe(false);
    expect(writes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
    initialize();
    reply("approval-sub", { subscribed: true });
    expect(requests("bus/state").map(({ params }) => params)).toEqual([
      { taskId: "original-task" },
    ]);
    expect(requests("bus/subscribe", [current()])).toHaveLength(0);
    reply("state", snapshot("failed", 258));
    expect(writes[1]?.text).toBe("snapshot original-task failed: original failure reason\n");
    writes[1]?.complete();
    output.emit("drain");
    await flush();
    expect(writes[2]?.text).toBe("hunt original-task failed\n");
    writes[2]?.complete();
    output.emit("drain");
    expect(await outcome).toBe(1);
    expect(requests("task/submit")).toHaveLength(1);
    expect(requests("task/cancel")).toHaveLength(0);
    expect(output.eventNames()).toHaveLength(0);
  } finally {
    if (!settled) {
      output.emit("close");
      await vi.advanceTimersByTimeAsync(300_000);
    }
    await outcome;
  }
});

it("shows how to inspect a recovered cancellation with no failure in the snapshot", async () => {
  const taskId = "019c1000-1000-7000-8000-000000000001";
  const output = vi.spyOn(process.stdout, "write").mockImplementation((_, encoding, callback) => {
    const done = typeof encoding === "function" ? encoding : callback;
    done?.();
    return true;
  });
  const outcome = runRealHunt("task");
  try {
    initialize();
    reply("approval-sub", { subscribed: true });
    reply("sub", { lastSeq: 0 });
    reply("submit", { taskId, rootTaskId: taskId });
    await flush();
    await reconnect();
    reply("approval-sub", { subscribed: true });
    receive({ jsonrpc: "2.0", id: "sub", error: { code: -32013, message: "cursor too old" } });
    expect(requests("bus/state").at(-1)?.params).toEqual({ taskId });
    reply("state", snapshot("cancelled", 70, taskId));
    expect(await outcome).toBe(2);
    expect(output.mock.calls.map(([line]) => line)).toEqual([
      `已受理任务 ${taskId}；查询：codant task show ${taskId}\n`,
      `snapshot ${taskId} cancelled；查询任务记录：codant task evidence ${taskId}\n`,
      `hunt ${taskId} cancelled\n`,
    ]);
    expect(requests("task/submit")).toHaveLength(1);
    expect(requests("task/cancel")).toHaveLength(0);
  } finally {
    await vi.advanceTimersByTimeAsync(300_000);
    await outcome;
  }
});

it("keeps one absolute deadline across reconnect attempts and leaves no retry timer", async () => {
  const outcome = runHunt({ title: "task", timeoutMs: 600 }).catch((error: unknown) => error);
  accepted();
  await reconnect();
  const original = current();
  original.emit("error", new Error("peer unavailable"));
  await closed(original);
  await vi.advanceTimersByTimeAsync(350);
  expect(String(await outcome)).toMatch(/timed out.*codant task show original-task/);
  expect(vi.getTimerCount()).toBe(0);
  expect(sockets.every((socket) => socket.destroyed)).toBe(true);
  expect(requests("task/submit")).toHaveLength(1);
});

it.each([-1, Number.MAX_SAFE_INTEGER])(
  "rejects a snapshot cursor %s that cannot resume safely",
  async (lastSeq) => {
    const outcome = runHunt({ title: "task" }).catch((error: unknown) => error);
    accepted();
    await reconnect();
    receive({ jsonrpc: "2.0", id: "sub", error: { code: -32013, message: "cursor too old" } });
    reply("state", snapshot("running", lastSeq));
    expect(current().destroyed).toBe(true);
    expect(String(await outcome)).toContain("codant task show original-task");
    expect(requests("task/submit")).toHaveLength(1);
  },
);

it("never replays a cancellation that was already sent before a disconnect", async () => {
  const controller = new AbortController();
  const outcome = runHunt({ title: "task", abort: controller.signal }).catch(
    (error: unknown) => error,
  );
  accepted();
  controller.abort();
  reply("cancel", { ok: true });
  await reconnect();
  reply("sub", { lastSeq: 0 });
  expect(requests("task/cancel")).toHaveLength(1);
  event(1, "cancelled");
  expect(await outcome).toEqual({ taskId: "original-task", status: "cancelled" });
});

it("rejects a snapshot whose original task belongs to another root", async () => {
  const outcome = runHunt({ title: "task" }).catch((error: unknown) => error);
  accepted();
  await reconnect();
  receive({ jsonrpc: "2.0", id: "sub", error: { code: -32013, message: "cursor too old" } });
  const state = snapshot("running");
  const task = state.tasks[0];
  if (!task) throw new Error("Missing fixture task");
  task.rootTaskId = "another-root";
  reply("state", state);
  expect(current().destroyed).toBe(true);
  expect(String(await outcome)).toMatch(/Invalid task snapshot.*original-task/);
  expect(requests("task/submit")).toHaveLength(1);
});

it.each([true, false])(
  "waits for replay before pending cancellation (terminal=%s)",
  async (terminal) => {
    const controller = new AbortController();
    const outcome = runHunt({ title: "task", abort: controller.signal }).catch(
      (error: unknown) => error,
    );
    accepted();
    event(3);
    await reconnect();
    controller.abort();
    reply("sub", { lastSeq: 5 });
    expect(requests("task/cancel")).toHaveLength(0);
    event(4, "running", "other", "other");
    expect(requests("task/cancel")).toHaveLength(0);
    event(
      5,
      terminal ? "completed" : "running",
      terminal ? "original-task" : "other",
      terminal ? "original-task" : "other",
    );
    expect(requests("task/cancel")).toHaveLength(terminal ? 0 : 1);
    if (!terminal) {
      reply("cancel", { ok: true });
      event(6, "cancelled");
    }
    expect(await outcome).toEqual({
      taskId: "original-task",
      status: terminal ? "completed" : "cancelled",
    });
  },
);
