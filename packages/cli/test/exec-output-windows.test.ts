import { PassThrough } from "node:stream";
import type * as Fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Fs>()),
  write: io.write,
}));

import { assertWindowsOutputAvailable, writeWindowsOutput } from "../src/exec-output-windows.js";

type Pending = {
  buffer: Buffer;
  offset: number;
  length: number;
  callback: (error: NodeJS.ErrnoException | null, bytes: number, buffer: Buffer) => void;
};
let pending: Pending[];
const tick = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  pending = [];
  io.write
    .mockReset()
    .mockImplementation(
      (
        _fd: number,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
        callback: Pending["callback"],
      ) => {
        expect(position).toBeNull();
        pending.push({ buffer, offset, length, callback });
      },
    );
});

afterEach(async () => {
  for (const write of pending.splice(0)) {
    write.callback(new Error("test cleanup"), 0, write.buffer);
  }
  await tick();
  vi.useRealTimers();
});

it("continues confirmed short writes without changing UTF-8 bytes", async () => {
  const stream = new PassThrough();
  const bytes = Buffer.from("中文😀\n", "utf8");
  const output = writeWindowsOutput(stream, 1, [bytes], 30_000);
  const first = pending.shift();
  expect(first).toBeDefined();
  first?.callback(null, 4, bytes);
  await tick();
  const second = pending.shift();
  expect(second).toMatchObject({ offset: 4, length: bytes.length - 4 });
  expect(second?.buffer).toEqual(bytes);
  second?.callback(null, bytes.length - 4, bytes);
  await expect(output).resolves.toBeUndefined();
  expect(io.write).toHaveBeenCalledTimes(2);
});

it("reports timeout while retaining both standard streams until the original callback", async () => {
  const stream = new PassThrough();
  const bytes = Buffer.from("partial");
  const output = writeWindowsOutput(stream, 1, [bytes], 30_000);
  const failed = expect(output).rejects.toThrow("30 秒内未确认完整输出");
  vi.advanceTimersByTime(30_000);
  await failed;
  expect(() => writeWindowsOutput(stream, 2, [bytes], 30_000)).toThrow("未确认");
  if (process.platform === "win32") {
    expect(() => assertWindowsOutputAvailable(process.stdout)).toThrow("未确认");
    expect(() => assertWindowsOutputAvailable(process.stderr)).toThrow("未确认");
  }
  expect(io.write).toHaveBeenCalledTimes(1);
  const original = pending.shift();
  original?.callback(null, 2, bytes);
  await tick();
  expect(io.write).toHaveBeenCalledTimes(1);
  const next = writeWindowsOutput(stream, 2, [bytes], 30_000);
  const subsequent = pending.shift();
  subsequent?.callback(null, bytes.length, bytes);
  await expect(next).resolves.toBeUndefined();
});

it("waits for the in-flight callback after abort and does not continue a short write", async () => {
  const stream = new PassThrough();
  const controller = new AbortController();
  const reason = new Error("interrupted");
  const bytes = Buffer.from("中文😀", "utf8");
  const output = writeWindowsOutput(stream, 1, [bytes], 30_000, controller.signal);
  let settled = false;
  const observed = output.then(
    () => {
      settled = true;
      return undefined;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  controller.abort(reason);
  await tick();
  expect(settled).toBe(false);
  const original = pending.shift();
  original?.callback(null, 2, bytes);
  expect(await observed).toBe(reason);
  expect(io.write).toHaveBeenCalledTimes(1);
});

it("keeps the original callback after close and consumes its later failure", async () => {
  const stream = new PassThrough();
  const bytes = Buffer.from("content");
  const output = writeWindowsOutput(stream, 1, [bytes], 30_000);
  const failed = expect(output).rejects.toThrow("关闭");
  stream.emit("close");
  await failed;
  expect(() => writeWindowsOutput(stream, 2, [bytes], 30_000)).toThrow("未确认");
  const original = pending.shift();
  original?.callback(new Error("late original failure"), 0, bytes);
  await tick();
  expect(io.write).toHaveBeenCalledTimes(1);
});

it("rejects a zero-byte confirmation instead of retrying indefinitely", async () => {
  const stream = new PassThrough();
  const bytes = Buffer.from("one");
  const output = writeWindowsOutput(stream, 1, [bytes], 30_000);
  const original = pending.shift();
  original?.callback(null, 0, bytes);
  await expect(output).rejects.toThrow("字节确认无效");
  expect(io.write).toHaveBeenCalledTimes(1);
});

it("keeps ownership sealed when a listener cannot be removed", async () => {
  vi.resetModules();
  const isolated = await import("../src/exec-output-windows.js");
  const stream = new PassThrough();
  const remove = stream.removeListener.bind(stream);
  const cleanupError = new Error("listener cleanup failed");
  vi.spyOn(stream, "removeListener").mockImplementation((event, listener) => {
    if (event === "close") throw cleanupError;
    return remove(event, listener);
  });
  const bytes = Buffer.from("one");
  const output = isolated.writeWindowsOutput(stream, 1, [bytes], 30_000);
  const original = pending.shift();
  original?.callback(null, bytes.length, bytes);
  await expect(output).rejects.toBe(cleanupError);
  try {
    isolated.writeWindowsOutput(stream, 2, [bytes], 30_000);
    throw new Error("expected sealed output");
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).cause).toBe(cleanupError);
  }
  expect(io.write).toHaveBeenCalledTimes(1);
});
