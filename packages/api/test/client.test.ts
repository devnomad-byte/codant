import { Socket } from "node:net";
import type * as Net from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pingDaemon } from "../src/client.js";
import { PROTOCOL_VERSION } from "../src/protocol.js";

const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));

let socket: Socket;
beforeEach(() => {
  vi.useFakeTimers();
  socket = new Socket({ allowHalfOpen: true });
  vi.spyOn(socket, "write").mockReturnValue(true);
  transport.connect.mockReturnValue(socket);
});
afterEach(() => {
  socket.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function reply(id: string, result: unknown): void {
  socket.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"));
}

function initialize(): void {
  reply("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    serverVersion: "0.0.1",
    instanceId: "test-instance",
    capabilities: ["daemon/ping"],
  });
}

describe("ping client lifecycle", () => {
  it("closes the entire connection after success even if the peer does not send EOF", async () => {
    const result = pingDaemon();
    socket.emit("connect");
    initialize();
    reply("ping", { instanceId: "test-instance" });
    await expect(result).resolves.toEqual({ instanceId: "test-instance" });
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives connect, initialize and ping their own five-second budget", async () => {
    const result = pingDaemon();
    const outcome = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4000);
    socket.emit("connect");
    await vi.advanceTimersByTimeAsync(4000);
    initialize();
    await vi.advanceTimersByTimeAsync(4000);
    reply("ping", { instanceId: "test-instance" });
    expect(await outcome).toEqual({ instanceId: "test-instance" });
  });

  it.each(["connect", "initialize", "ping"])(
    "bounds the %s phase and closes on timeout",
    async (phase) => {
      const result = pingDaemon();
      const outcome = expect(result).rejects.toThrow(/timed out.*5 seconds/);
      if (phase !== "connect") socket.emit("connect");
      if (phase === "ping") initialize();
      await vi.advanceTimersByTimeAsync(5000);
      await outcome;
      expect(socket.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("rejects a changed instance and clears its deadline", async () => {
    const result = pingDaemon();
    socket.emit("connect");
    initialize();
    reply("ping", { instanceId: "different-instance" });
    await expect(result).rejects.toThrow("instance changed");
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
