import { Socket } from "node:net";
import type * as Net from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { requestTaskQuery } from "../src/task-query-client.js";

const transport = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: transport.connect,
}));

afterEach(() => {
  transport.connect.mockReset();
  vi.restoreAllMocks();
});

it("does not open a task-query socket when already interrupted", async () => {
  const controller = new AbortController();
  controller.abort(new Error("interrupted"));
  await expect(
    requestTaskQuery("task/evidence", { taskId: "task" }, undefined, { signal: controller.signal }),
  ).rejects.toThrow("interrupted");
  expect(transport.connect).not.toHaveBeenCalled();
});

it("destroys the original pending query socket on interruption", async () => {
  const socket = new Socket();
  const destroy = vi.spyOn(socket, "destroy");
  transport.connect.mockReturnValue(socket);
  const controller = new AbortController();
  const result = requestTaskQuery("task/evidence", { taskId: "task" }, undefined, {
    signal: controller.signal,
  });
  controller.abort(new Error("interrupted"));
  await expect(result).rejects.toThrow("interrupted");
  expect(destroy).toHaveBeenCalledOnce();
  expect(socket.destroyed).toBe(true);
});

it("bounds the whole pending query with its caller's deadline", async () => {
  const socket = new Socket();
  transport.connect.mockReturnValue(socket);
  const result = requestTaskQuery("task/evidence", { taskId: "task" }, undefined, {
    timeoutMs: 20,
  });
  await expect(result).rejects.toThrow("任务查询超时");
  expect(socket.destroyed).toBe(true);
});
