import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestDaemonShutdown } from "../src/client.js";

const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));
let socket: Socket;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  socket = new Socket();
  vi.spyOn(socket, "write").mockReturnValue(false);
  transport.connect.mockReset().mockReturnValue(socket);
});
afterEach(() => {
  socket.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function reply(id: string, result: unknown): void {
  socket.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"));
}
function initialize(instanceId = "owner", capabilities = ["daemon/shutdown"]): void {
  socket.emit("connect");
  reply("init", { protocolVersion: "0.3", serverVersion: "fixture", instanceId, capabilities });
}
it.each([
  ["unsupported", "The daemon does not support safe shutdown. Check the daemon version.", 1],
  ["rejected", "The daemon rejected the shutdown request. Check the daemon state.", 2],
  ["closed", "Shutdown outcome is unknown. Check daemon status before retrying.", 2],
] as const)("shutdown client reports ASCII %s once", async (kind, expected, writes) => {
  const result = requestDaemonShutdown("owner", undefined, true).catch((error: unknown) =>
    String(error),
  );
  initialize("owner", kind === "unsupported" ? [] : undefined);
  if (kind === "rejected")
    socket.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "shutdown",
          error: { code: -32003, message: "fake-secret" },
        }) + "\n",
      ),
    );
  if (kind === "closed") socket.emit("close");
  const error = await result;
  expect(error).toContain(expected);
  expect(error).toMatch(/^[\x20-\x7e]+$/u);
  expect(error).not.toContain("fake-secret");
  expect(socket.write).toHaveBeenCalledTimes(writes);
  expect(transport.connect).toHaveBeenCalledOnce();
  expect(socket.destroyed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it("shutdown client negotiates 0.3 and sends once despite backpressure", async () => {
  const result = requestDaemonShutdown("owner");
  initialize();
  reply("shutdown", { accepted: true, instanceId: "owner" });
  await expect(result).resolves.toBeUndefined();
  expect(vi.mocked(socket.write).mock.calls.map(([frame]) => JSON.parse(String(frame)))).toEqual([
    { jsonrpc: "2.0", id: "init", method: "daemon/initialize", params: { protocolVersion: "0.3" } },
    { jsonrpc: "2.0", id: "shutdown", method: "daemon/shutdown", params: { instanceId: "owner" } },
  ]);
  expect(socket.destroyed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["identity", "capability", "old"])(
  "shutdown client rejects %s before sending",
  async (kind) => {
    const result = requestDaemonShutdown("owner").catch((error: unknown) => String(error));
    if (kind === "old") {
      socket.emit("connect");
      socket.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "init",
            error: { code: -32001, message: "fake-secret" },
          }) + "\n",
        ),
      );
    } else
      initialize(
        kind === "identity" ? "new-owner" : "owner",
        kind === "capability" ? [] : undefined,
      );
    const error = await result;
    expect(error).not.toContain("fake-secret");
    expect(error).not.toBeUndefined();
    expect(socket.write).toHaveBeenCalledOnce();
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each(["connect", "initialize", "shutdown"])(
  "shutdown client bounds %s with no replay",
  async (phase) => {
    const result = requestDaemonShutdown("owner").catch((error: unknown) => String(error));
    if (phase === "initialize") socket.emit("connect");
    if (phase === "shutdown") initialize();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toContain(phase === "shutdown" ? "结果未知" : "超时");
    expect(transport.connect).toHaveBeenCalledOnce();
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each(["identity", "shape", "id", "json", "close", "write", "error", "rejected"])(
  "shutdown client contains %s failure and distinguishes unknown outcome",
  async (kind) => {
    const result = requestDaemonShutdown("owner").catch((error: unknown) => String(error));
    if (kind === "write")
      vi.mocked(socket.write)
        .mockReturnValueOnce(true)
        .mockImplementation(() => {
          throw new Error("fake-secret");
        });
    initialize();
    if (kind === "identity") reply("shutdown", { accepted: true, instanceId: "other" });
    if (kind === "shape") reply("shutdown", { accepted: true, instanceId: "owner", extra: true });
    if (kind === "id") reply("other", { accepted: true, instanceId: "owner" });
    if (kind === "json") socket.emit("data", Buffer.from("{\n"));
    if (kind === "close") socket.emit("close");
    if (kind === "error") socket.emit("error", new Error("fake-secret"));
    if (kind === "rejected")
      socket.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "shutdown",
            error: { code: -32003, message: "fake-secret" },
          }) + "\n",
        ),
      );
    const error = await result;
    expect(error).toContain(kind === "rejected" ? "拒绝" : "结果未知");
    expect(error).not.toContain("fake-secret");
    expect(transport.connect).toHaveBeenCalledOnce();
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("shutdown client validates before connecting and contains synchronous connect errors", async () => {
  await expect(requestDaemonShutdown("")).rejects.toThrow("实例");
  expect(transport.connect).not.toHaveBeenCalled();
  transport.connect.mockImplementation(() => {
    throw new Error("fake-secret");
  });
  const error = await requestDaemonShutdown("owner").catch((value: unknown) => String(value));
  expect(error).not.toContain("fake-secret");
  expect(vi.getTimerCount()).toBe(0);
});
