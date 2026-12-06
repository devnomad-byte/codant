import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestTask } from "../src/client.js";
import { PROTOCOL_VERSION } from "../src/protocol.js";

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
function reply(id: string, result: unknown): void {
  socket.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"));
}
function initialize(): void {
  socket.emit("connect");
  reply("init", {
    protocolVersion: PROTOCOL_VERSION,
    serverVersion: "fixture",
    instanceId: "daemon",
    capabilities: ["task/list", "task/get", "task/cancel"],
  });
}
const task = {
  id: "full-task-id",
  rootTaskId: "full-task-id",
  title: "task",
  acceptance: "",
  status: "failed",
  dependencies: [],
  acceptanceMet: false,
  failure: "persisted reason",
  createdAt: 0,
  updatedAt: 1,
};

it.each([
  ["task/get", { taskId: task.id }, { task, signals: [] }],
  ["task/list", { limit: 2, cursor: "page" }, { data: [task], nextCursor: "next" }],
  ["task/cancel", { taskId: task.id }, { ok: true }],
] as const)(
  "uses one exact %s request and validates its response",
  async (method, params, result) => {
    const outcome = requestTask(method, params);
    initialize();
    reply("task", result);
    expect(await outcome).toEqual(result);
    expect(vi.mocked(socket.write).mock.calls.map(([frame]) => JSON.parse(String(frame)))).toEqual([
      {
        jsonrpc: "2.0",
        id: "init",
        method: "daemon/initialize",
        params: { protocolVersion: PROTOCOL_VERSION },
      },
      { jsonrpc: "2.0", id: "task", method, params },
    ]);
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("validates task parameters before connecting", async () => {
  await expect(requestTask("task/list", { limit: 101 })).rejects.toThrow();
  expect(transport.connect).not.toHaveBeenCalled();
});

it.each(["result", "json", "id", "close", "write", "timeout", "rejected"])(
  "settles %s failure without replaying a possibly accepted cancel",
  async (kind) => {
    const outcome = requestTask("task/cancel", { taskId: task.id }).catch(
      (error: unknown) => error,
    );
    if (kind === "write")
      vi.mocked(socket.write)
        .mockReturnValueOnce(true)
        .mockImplementation(() => {
          throw new Error("write failed");
        });
    initialize();
    expect(() => {
      if (kind === "result") reply("task", { ok: true, converged: true });
      else if (kind === "json") socket.emit("data", Buffer.from("{\n"));
      else if (kind === "id") reply("other", { ok: true });
      else if (kind === "close") socket.emit("close");
      else if (kind === "rejected")
        socket.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "task",
              error: { code: -32000, message: "request refused" },
            }) + "\n",
          ),
        );
    }).not.toThrow();
    if (kind === "timeout") await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.destroyed).toBe(true);
    const error = String(await outcome);
    expect(error).toContain("codant task show full-task-id");
    if (kind === "rejected") expect(error).toContain("task/cancel (-32000): request refused");
    else expect(error).toContain("request outcome unknown");
    expect(transport.connect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);
