import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./fixtures/offline.js";
import { runHunt } from "../src/hunt.js";
import type { HuntOptions } from "../src/hunt.js";
import { runRealHunt } from "../src/chat.js";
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
  vi.spyOn(process.stdout, "write").mockImplementation((_chunk, encoding, callback) => {
    (typeof encoding === "function" ? encoding : callback)?.();
    return true;
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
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
function complete(status: string): void {
  reply("submit", { taskId: "full-task-id", rootTaskId: "full-task-id" });
  receive({
    jsonrpc: "2.0",
    method: "bus/event",
    params: {
      seq: 1,
      emittedAt: 0,
      kind: "task/statusChanged",
      taskId: "full-task-id",
      rootTaskId: "full-task-id",
      status,
    },
  });
}
function submitted(): unknown {
  return vi
    .mocked(socket.write)
    .mock.calls.map(([frame]) => JSON.parse(String(frame)) as { method: string; params: unknown })
    .find((frame) => frame.method === "task/submit")?.params;
}

it("submits explicit real work with exact title and cwd through the shared client", async () => {
  const outcome = runHunt({ title: " exact title ", cwd: "literal-workspace" }).catch(
    (error: unknown) => error,
  );
  initialize();
  expect(submitted()).toEqual({ title: " exact title ", real: true, cwd: "literal-workspace" });
  complete("completed");
  expect(await outcome).toEqual({ taskId: "full-task-id", status: "completed" });
});

it.each(["scenario", "mockScenario", "mock"])(
  "refuses legacy %s intent before creating a connection",
  async (name) => {
    const outcome = runHunt({ title: "legacy", [name]: true } as HuntOptions).catch(
      (error: unknown) => error,
    );
    expect(transport.connect).not.toHaveBeenCalled();
    expect(await outcome).toBeInstanceOf(Error);
  },
);

it.each(["init", "sub", "close"])(
  "reports real-wrapper %s failure immediately and clears its deadline",
  async (phase) => {
    const outcome = runRealHunt("task");
    socket.emit("connect");
    if (phase !== "init")
      reply("init", {
        protocolVersion: PROTOCOL_VERSION,
        serverVersion: "fixture",
        instanceId: "daemon",
        capabilities: [...CAPABILITIES],
      });
    if (phase === "close") socket.emit("close");
    else
      receive({ jsonrpc: "2.0", id: phase, error: { code: -32012, message: "fixture rejection" } });
    await Promise.resolve();
    expect(socket.destroyed).toBe(true);
    expect(await outcome).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  ["completed", 0],
  ["failed", 1],
  ["cancelled", 2],
] as const)("preserves terminal %s exit code and full task identity", async (status, code) => {
  const outcome = runRealHunt("task");
  initialize();
  complete(status);
  expect(await outcome).toBe(code);
  expect(process.stdout.write).toHaveBeenCalledWith(
    `hunt full-task-id ${status}\n`,
    expect.any(Function),
  );
  expect(socket.destroyed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
