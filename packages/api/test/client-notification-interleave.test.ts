import { Socket } from "node:net";
import type * as Net from "node:net";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { pingDaemon, requestDaemonShutdown, requestMemory, requestTask } from "../src/client.js";
import { PROTOCOL_VERSION, requestSchema, SHUTDOWN_PROTOCOL_VERSION } from "../src/protocol.js";

// Only connect/write are replaced. No server receives cancel/forget/shutdown: all bytes stay in
// RAM. The real clients, decoder, schemas, Socket destroy/close and original deadlines run.
const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));
const directory = "D:/codant-test-fixtures/client-notification-ram";
const cases = [
  { kind: "shutdown", method: "daemon/shutdown", result: { accepted: true, instanceId: "owner" } },
  { kind: "task", method: "task/cancel", result: { ok: true } },
  { kind: "memory", method: "memory/forget", result: { ok: true } },
  { kind: "ping", method: "daemon/ping", result: { instanceId: "owner" } },
] as const;
type Case = (typeof cases)[number];
const owners: { socket: Socket; closed: Promise<void> }[] = [];
const frame = (value: unknown): string => JSON.stringify(value) + "\n";
const notification = frame({
  jsonrpc: "2.0",
  method: "hook/diagnostic",
  params: { phase: "ready" },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  transport.connect.mockReset();
});
afterEach(async () => {
  try {
    for (const owner of owners) {
      if (!owner.socket.destroyed) owner.socket.destroy();
      await owner.closed;
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    owners.length = 0;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

function start(test: Case) {
  const socket = new Socket({ allowHalfOpen: true });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  owners.push({ socket, closed });
  const write = vi.spyOn(socket, "write").mockReturnValue(true);
  const once = vi.spyOn(socket, "once");
  transport.connect.mockReturnValueOnce(socket);
  const count = transport.connect.mock.calls.length;
  const request =
    test.kind === "shutdown"
      ? requestDaemonShutdown("owner", directory)
      : test.kind === "task"
        ? requestTask("task/cancel", { taskId: "ram-task" }, directory)
        : test.kind === "memory"
          ? requestMemory("memory/forget", { id: "ram-memory" }, directory)
          : pingDaemon(directory);
  const outcome = request.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  expect(transport.connect.mock.calls.length).toBe(count + 1);
  const originalConnect = once.mock.calls.find(([event]) => event === "connect")?.[1];
  expect(typeof originalConnect).toBe("function");
  const initId = test.kind === "ping" ? "initialize" : "init";
  const initialize = frame({
    jsonrpc: "2.0",
    id: initId,
    result: {
      protocolVersion: test.kind === "shutdown" ? SHUTDOWN_PROTOCOL_VERSION : PROTOCOL_VERSION,
      serverVersion: "ram-notification-fixture",
      instanceId: "owner",
      capabilities: [test.method],
    },
  });
  const acknowledge = frame({ jsonrpc: "2.0", id: test.kind, result: test.result });
  const deliver = (text: string): void => {
    socket.emit("data", Buffer.from(text));
  };
  async function assertClosed(expectedMethods: string[]): Promise<void> {
    expect(socket.destroyed).toBe(true);
    await closed;
    expect(socket.closed).toBe(true);
    // Check this client's original callback; an unconnected Node Socket can keep internal ones.
    expect(socket.listeners("connect")).not.toContain(originalConnect);
    expect(socket.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    // These clients never register a write callback; no mocked callback is silently dropped.
    expect(write.mock.calls.every((args) => args.length === 1)).toBe(true);
    expect(
      write.mock.calls.map(([value]) => requestSchema.parse(JSON.parse(String(value))).method),
    ).toEqual(expectedMethods);
    expect(transport.connect.mock.calls.length).toBe(count + 1);
  }
  socket.emit("connect");
  return { outcome, deliver, initialize, acknowledge, assertClosed };
}

it("accepts interleaved notification fragments around both replies in all four one-shot clients", async () => {
  for (const test of cases) {
    const run = start(test);
    run.deliver(notification.slice(0, 7));
    // One chunk contains the remainder, initialization, another notification, and the business ACK.
    run.deliver(
      notification.slice(7) + run.initialize + notification + run.acknowledge + notification,
    );
    expect(await run.outcome).toEqual({
      ok: true,
      value: test.kind === "shutdown" ? undefined : test.result,
    });
    await run.assertClosed(["daemon/initialize", test.method]);
  }
});

it("rejects null/wrong IDs and malformed no-ID frames without replay or extending deadlines", async () => {
  const invalid = [
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "unmatched" } },
    { jsonrpc: "2.0", id: "wrong-request", result: {} },
    { jsonrpc: "2.0", method: "hook/diagnostic", params: {}, unexpected: true },
  ];
  for (const [index, test] of cases.entries()) {
    const run = start(test);
    run.deliver(notification + run.initialize);
    run.deliver(frame(invalid[index % invalid.length]) + run.acknowledge);
    const result = await run.outcome;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("invalid response was accepted");
    expect(result.error).toBeInstanceOf(Error);
    if (test.kind === "shutdown") expect(String(result.error)).toContain("停止结果未知");
    if (test.kind === "task") expect(String(result.error)).toContain("request outcome unknown");
    if (test.kind === "memory") expect(String(result.error)).toContain("删除结果未确认");
    await run.assertClosed(["daemon/initialize", test.method]);
  }
  // The same original five-second business deadline must expire despite a valid late notice.
  const run = start(cases[0]);
  run.deliver(run.initialize);
  await vi.advanceTimersByTimeAsync(4_000);
  run.deliver(notification);
  await vi.advanceTimersByTimeAsync(1_000);
  const timedOut = await run.outcome;
  expect(timedOut.ok).toBe(false);
  if (timedOut.ok) throw new Error("notification extended the shutdown deadline");
  expect(String(timedOut.error)).toContain("超时（5秒）");
  expect(String(timedOut.error)).toContain("停止结果未知");
  await run.assertClosed(["daemon/initialize", "daemon/shutdown"]);
});
