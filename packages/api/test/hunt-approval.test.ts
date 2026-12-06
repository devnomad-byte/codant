/// <reference lib="es2024.promise" />

import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./fixtures/offline.js";
import { runHunt as actualRunHunt } from "../src/hunt.js";
import type { HuntOptions } from "../src/hunt.js";
import { runRealHunt as actualRunRealHunt } from "../src/chat.js";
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
const gates: { original: Promise<unknown>; release(): void }[] = [];

function ownRun<T>(original: Promise<T>): Promise<T> {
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
function runHunt(options: HuntOptions): ReturnType<typeof actualRunHunt> {
  return ownRun(actualRunHunt(options));
}
function runRealHunt(...args: Parameters<typeof actualRunRealHunt>): Promise<number> {
  return ownRun(actualRunRealHunt(...args));
}
function held<T>(fallback: T): PromiseWithResolvers<T> {
  const gate = Promise.withResolvers<T>();
  gates.push({ original: gate.promise, release: () => gate.resolve(fallback) });
  return gate;
}
function closed(socket: Socket): Promise<void> {
  const owner = closes.get(socket);
  if (owner === undefined) throw new Error("Socket has no original close observer");
  return owner.original;
}

beforeEach(() => {
  if (runs.length || sockets.length || gates.length || closes.size)
    throw new Error("Previous Hunt fixture owners were not confirmed closed");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(process.stdout, "write").mockImplementation((_chunk, encoding, callback) => {
    (typeof encoding === "function" ? encoding : callback)?.();
    return true;
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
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
  // Framework finalization releases only this case's original RAM callbacks.
  // An unfinished owner is retained with its original cause and timers.
  for (const gate of gates) gate.release();
  await Promise.all(gates.map((gate) => gate.original));
  if (runs.some((owner) => !owner.settled) || sockets.some((socket) => !socket.destroyed))
    throw new Error("Original Hunt operation is unsettled; fixture owners retained");
  await Promise.allSettled(runs.map((owner) => owner.original));
  await Promise.all(sockets.map(closed));
  expect([...closes.values()].every((owner) => owner.closed)).toBe(true);
  expect(sockets.every((socket) => socket.closed)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  runs.length = 0;
  gates.length = 0;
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
function initialize(approvalSubscription: true | number | "invalid" = true): void {
  current().emit("connect");
  reply("init", {
    protocolVersion: HUNT_PROTOCOL_VERSION,
    serverVersion: "fixture",
    instanceId: "daemon",
    capabilities: [...HUNT_CAPABILITIES],
    huntPlan: HUNT_PLAN_FIELDS,
  });
  if (approvalSubscription === true) reply("approval-sub", { subscribed: true });
  else if (approvalSubscription === "invalid") reply("approval-sub", { subscribed: false });
  else
    receive({
      jsonrpc: "2.0",
      id: "approval-sub",
      error: { code: approvalSubscription, message: "Untrusted remote diagnostic" },
    });
  if (approvalSubscription === true || approvalSubscription === -32601)
    reply("sub", { lastSeq: 0 });
}
function accepted(approvalSubscription: true | number = true): void {
  initialize(approvalSubscription);
  reply("submit", { taskId: "owned-task-id", rootTaskId: "owned-task-id" });
}
function approval(approvalId = "approval-id"): void {
  receive({
    jsonrpc: "2.0",
    method: "approval/request",
    params: { approvalId, tool: "edit", path: "a.ts", preview: "safe preview" },
  });
}
function terminal(status = "failed", seq = 1): void {
  receive({
    jsonrpc: "2.0",
    method: "bus/event",
    params: {
      seq,
      emittedAt: 0,
      kind: "task/statusChanged",
      taskId: "owned-task-id",
      rootTaskId: "owned-task-id",
      status,
    },
  });
}
function responses(selected = sockets): { id: string; params: unknown }[] {
  return selected
    .flatMap((socket) =>
      vi
        .mocked(socket.write)
        .mock.calls.map(
          ([frame]) => JSON.parse(String(frame)) as { id: string; method: string; params: unknown },
        ),
    )
    .filter((frame) => frame.method === "approval/respond");
}

it("explicitly denies unattended approval and consumes only its existing response shape", async () => {
  const outcome = runHunt({ title: "task" });
  accepted();
  approval();
  await flush();
  expect(responses()).toEqual([
    {
      jsonrpc: "2.0",
      id: expect.any(String),
      method: "approval/respond",
      params: { approvalId: "approval-id", decision: "denied" },
    },
  ]);
  reply(responses()[0]?.id ?? "missing", { ok: true });
  terminal();
  expect((await outcome).status).toBe("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps approval waiting independent of terminal events and discards a late choice", async () => {
  const choice = held("approved" as const);
  let signal: AbortSignal | undefined;
  const onApproval = vi.fn((_request: unknown, currentSignal: AbortSignal) => {
    signal = currentSignal;
    return choice.promise;
  });
  const outcome = runHunt({ title: "task", onApproval });
  accepted();
  approval();
  expect(onApproval).toHaveBeenCalledOnce();
  terminal();
  expect((await outcome).status).toBe("failed");
  expect(signal?.aborted).toBe(true);
  choice.resolve("approved");
  await flush();
  expect(responses()).toHaveLength(0);
});

it.each(["settled", "unconfirmed"] as const)(
  "retires only the original %s approval callback before any late Hunt choice",
  async (status) => {
    const first = held("approved" as const);
    const second = held("denied" as const);
    const signals = new Map<string, AbortSignal>();
    const outcome = runHunt({
      title: "task",
      onApproval: (request, signal) => {
        signals.set(request.approvalId, signal);
        return request.approvalId === "closed" ? first.promise : second.promise;
      },
    });
    accepted();
    approval("closed");
    approval("still-pending");
    receive({
      jsonrpc: "2.0",
      method: "approval/closed",
      params:
        status === "settled"
          ? { approvalId: "unmatched", status, decision: "abort" }
          : { approvalId: "unmatched", status },
    });
    expect(signals.get("closed")?.aborted).toBe(false);
    receive({
      jsonrpc: "2.0",
      method: "approval/closed",
      params:
        status === "settled"
          ? { approvalId: "closed", status, decision: "abort" }
          : { approvalId: "closed", status },
    });
    expect(signals.get("closed")?.aborted).toBe(true);
    expect(signals.get("still-pending")?.aborted).toBe(false);
    first.resolve("approved");
    second.resolve("denied");
    await flush();
    expect(responses()).toHaveLength(1);
    expect(responses()[0]?.params).toEqual({ approvalId: "still-pending", decision: "denied" });
    reply(responses()[0]?.id ?? "missing", { ok: true });
    terminal();
    expect((await outcome).status).toBe("failed");
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("keeps legacy Hunt callbacks pending when subscription is not supported", async () => {
  const choice = held("denied" as const);
  let signal: AbortSignal | undefined;
  const outcome = runHunt({
    title: "task",
    onApproval: (_request, original) => {
      signal = original;
      return choice.promise;
    },
  });
  accepted(-32601);
  approval();
  receive({
    jsonrpc: "2.0",
    method: "approval/closed",
    params: { approvalId: "approval-id", status: "settled", decision: "abort" },
  });
  expect(signal?.aborted).toBe(false);
  const methods = vi
    .mocked(current().write)
    .mock.calls.map(([frame]) => (JSON.parse(String(frame)) as { method: string }).method);
  expect(methods.filter((method) => method === "approval/subscribe")).toHaveLength(1);
  expect(methods.indexOf("approval/subscribe")).toBeLessThan(methods.indexOf("task/submit"));
  choice.resolve("denied");
  await flush();
  expect(responses()[0]?.params).toEqual({ approvalId: "approval-id", decision: "denied" });
  reply(responses()[0]?.id ?? "missing", { ok: true });
  terminal();
  expect((await outcome).status).toBe("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it.each([-32001, "invalid"] as const)(
  "blocks Hunt submission when approval subscription fails: %s",
  async (subscription) => {
    const onApproval = vi.fn();
    const outcome = runHunt({ title: "task", onApproval });
    const rejected = outcome.catch((error: unknown) => error);
    initialize(subscription);
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("审批状态订阅未确认；请检查后台服务。");
    const methods = vi
      .mocked(current().write)
      .mock.calls.map(([frame]) => (JSON.parse(String(frame)) as { method: string }).method);
    expect(methods).toEqual(["daemon/initialize", "approval/subscribe"]);
    expect(onApproval).not.toHaveBeenCalled();
    expect(responses()).toHaveLength(0);
  },
);

it("retains the accepted Hunt identity without resubmitting after subscription failure on reconnect", async () => {
  const onAccepted = vi.fn();
  const outcome = runHunt({ title: "task", onAccepted });
  const rejected = outcome.catch((error: unknown) => error);
  accepted();
  const original = current();
  original.destroy();
  await closed(original);
  await vi.advanceTimersByTimeAsync(250);
  initialize(-32001);
  const error = await rejected;
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(
    "审批状态订阅未确认；请检查后台服务。; inspect with codant task show owned-task-id",
  );
  expect(onAccepted).toHaveBeenCalledOnce();
  expect(onAccepted.mock.calls[0]?.[0]).toEqual({
    taskId: "owned-task-id",
    rootTaskId: "owned-task-id",
  });
  const methods = sockets.flatMap((socket) =>
    vi
      .mocked(socket.write)
      .mock.calls.map(([frame]) => (JSON.parse(String(frame)) as { method: string }).method),
  );
  expect(methods.filter((method) => method === "task/submit")).toHaveLength(1);
  expect(methods.filter((method) => method === "task/cancel")).toHaveLength(0);
  expect(responses()).toHaveLength(0);
});

it("binds an approval to its original connection and never replays it after reconnect", async () => {
  const choice = held("approved" as const);
  let signal: AbortSignal | undefined;
  const onApproval = vi.fn((_request: unknown, value: AbortSignal) => {
    signal = value;
    return choice.promise;
  });
  const outcome = runHunt({ title: "task", onApproval });
  accepted();
  approval();
  const original = current();
  original.destroy();
  await closed(original);
  expect(signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(250);
  initialize();
  choice.resolve("approved");
  await flush();
  expect(onApproval).toHaveBeenCalledOnce();
  expect(responses()).toHaveLength(0);
  terminal();
  expect((await outcome).status).toBe("failed");
});

it("drops a queued approval from a closed peer before creating any prompt", async () => {
  const output = held(undefined);
  const onEvent = vi.fn().mockReturnValueOnce(output.promise);
  const onApproval = vi.fn(() => "denied" as const);
  const outcome = runHunt({ title: "task", onEvent, onApproval });
  accepted();
  terminal("running");
  approval();
  const original = current();
  original.destroy();
  await closed(original);
  output.resolve(undefined);
  await flush();
  expect(onApproval).not.toHaveBeenCalled();
  expect(responses()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(250);
  initialize();
  terminal("failed", 2);
  expect((await outcome).status).toBe("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it("does not renew an approval lifetime while it waits behind slow output", async () => {
  const output = held(undefined);
  const onEvent = vi.fn().mockReturnValueOnce(output.promise);
  const onApproval = vi.fn(() => "approved" as const);
  const outcome = runHunt({ title: "task", timeoutMs: 180_000, onEvent, onApproval });
  accepted();
  terminal("running");
  approval();
  await vi.advanceTimersByTimeAsync(120_001);
  output.resolve(undefined);
  await flush();
  expect(onApproval).not.toHaveBeenCalled();
  expect(responses()[0]?.params).toEqual({ approvalId: "approval-id", decision: "abort" });
  terminal("failed", 2);
  expect((await outcome).status).toBe("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds pending handlers and expires them from arrival time", async () => {
  const signals: AbortSignal[] = [];
  const onApproval = vi.fn((_request: unknown, signal: AbortSignal) => {
    signals.push(signal);
    return held("approved" as const).promise;
  });
  const outcome = runHunt({ title: "task", timeoutMs: 180_000, onApproval });
  accepted();
  for (let index = 0; index < 33; index++) approval(String(index));
  await flush();
  expect(onApproval).toHaveBeenCalledTimes(32);
  expect(responses()[0]?.params).toEqual({ approvalId: "32", decision: "denied" });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(
    responses().filter((frame) => (frame.params as { decision: string }).decision === "abort"),
  ).toHaveLength(32);
  terminal();
  expect((await outcome).status).toBe("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["throw", "invalid", "expired", "response"])(
  "does not report approval success for %s",
  async (kind) => {
    const onApproval = vi.fn(() => {
      if (kind === "throw") throw new Error("Approval UI failed");
      return kind === "invalid" ? "yes" : "approved";
    });
    const outcome = runHunt({
      title: "task",
      onApproval: onApproval as NonNullable<HuntOptions["onApproval"]>,
    }).catch((error: unknown) => error);
    accepted();
    approval();
    await flush();
    if (kind === "expired" || kind === "response") {
      expect(responses()).toHaveLength(1);
      if (kind === "expired")
        receive({
          jsonrpc: "2.0",
          id: responses()[0]?.id,
          error: { code: -32012, message: "Approval expired" },
        });
      else reply(responses()[0]?.id ?? "missing", { ok: true, unexpected: true });
    } else expect(responses()).toHaveLength(0);
    expect(current().destroyed).toBe(true);
    expect(String(await outcome)).toContain("codant task show owned-task-id");
  },
);

it("revokes a pending prompt on user cancellation without sending its late answer", async () => {
  const choice = held("approved" as const);
  const controller = new AbortController();
  let promptSignal: AbortSignal | undefined;
  const outcome = runHunt({
    title: "task",
    abort: controller.signal,
    onApproval: (_request, signal) => {
      promptSignal = signal;
      return choice.promise;
    },
  });
  accepted();
  approval();
  controller.abort();
  expect(promptSignal?.aborted).toBe(true);
  choice.resolve("approved");
  await flush();
  expect(responses()).toHaveLength(0);
  reply("cancel", { ok: true });
  terminal();
  expect((await outcome).status).toBe("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it("passes the actual wrapper approval handler through the shared client", async () => {
  const onApproval = vi.fn(() => "denied" as const);
  const outcome = runRealHunt("task", onApproval);
  accepted();
  approval();
  await flush();
  expect(onApproval).toHaveBeenCalledWith(
    { approvalId: "approval-id", tool: "edit", path: "a.ts", preview: "safe preview" },
    expect.any(AbortSignal),
  );
  reply(responses()[0]?.id ?? "missing", { ok: true });
  terminal();
  expect(await outcome).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});
