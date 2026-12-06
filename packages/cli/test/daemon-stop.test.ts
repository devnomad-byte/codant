import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as ApiClient from "@codant/api/client";

const f = vi.hoisted(() => ({ read: vi.fn(), shutdown: vi.fn(), unlink: vi.fn() }));
vi.mock("node:fs/promises", () => ({ readFile: f.read, unlink: f.unlink }));
vi.mock("@codant/api/client", async (original) => ({
  ...(await original<typeof ApiClient>()),
  requestDaemonShutdown: f.shutdown,
}));
import { stopDaemon } from "../src/daemon-spawn.js";

const raw = JSON.stringify({ pid: 123, instanceId: "owner" });
const failure = (code: string): Error => Object.assign(new Error("fake-secret"), { code });
let kill: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  f.read.mockReset().mockResolvedValue(raw);
  f.shutdown.mockReset().mockResolvedValue(undefined);
  f.unlink.mockClear();
  kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw new Error("kill forbidden");
  });
});
afterEach(() => {
  expect(kill).not.toHaveBeenCalled();
  expect(f.unlink).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("stop reports no daemon only on ENOENT", async () => {
  f.read.mockRejectedValue(failure("ENOENT"));
  await expect(stopDaemon("D:/fake-stop")).resolves.toBe("没有运行中的 daemon");
  expect(f.shutdown).not.toHaveBeenCalled();
});
it("stop reports a missing or unreadable lock in ASCII before requesting shutdown", async () => {
  f.read.mockRejectedValueOnce(failure("ENOENT")).mockRejectedValueOnce(failure("EACCES"));
  await expect(stopDaemon(undefined, true)).resolves.toBe("No daemon is running.");
  await expect(stopDaemon(undefined, true)).rejects.toThrow("Could not read the daemon lock");
  f.read.mockResolvedValueOnce("{");
  await expect(stopDaemon(undefined, true)).rejects.toThrow("The daemon lock is invalid");
  expect(f.shutdown).not.toHaveBeenCalled();
});

it("stop escapes only the ASCII display of the acknowledged owner", async () => {
  const owner = "蚁🐜\n\u001b\\u8681";
  f.read
    .mockResolvedValueOnce(JSON.stringify({ pid: 123, instanceId: owner }))
    .mockRejectedValueOnce(failure("ENOENT"));
  await expect(stopDaemon("D:/fake-stop", true)).resolves.toBe(
    'Daemon (instance "\\u8681\\ud83d\\udc1c\\n\\u001b\\\\u8681") stopped.',
  );
  expect(f.shutdown).toHaveBeenCalledExactlyOnceWith(owner, "D:/fake-stop", true);
});

it("stop distinguishes an ASCII acknowledgment from completion", async () => {
  f.read.mockResolvedValueOnce(raw).mockResolvedValue('{"pid":456,"instanceId":"new"}');
  await expect(stopDaemon(undefined, true)).rejects.toThrow(
    "Shutdown was accepted, but the daemon instance changed. Completion is unconfirmed.",
  );
  expect(f.shutdown).toHaveBeenCalledOnce();
});
it.each(["EACCES", "EPERM", "EBUSY"])(
  "stop preserves %s lock and reports failure",
  async (code) => {
    f.read.mockRejectedValue(failure(code));
    const error = await stopDaemon().catch((value: unknown) => String(value));
    expect(error).toContain("锁");
    expect(error).not.toContain("fake-secret");
    expect(f.shutdown).not.toHaveBeenCalled();
  },
);
it.each([
  "{",
  "null",
  "[]",
  '{"pid":1}',
  '{"pid":-1,"instanceId":"owner"}',
  '{"pid":1.5,"instanceId":"owner"}',
  '{"pid":9007199254740992,"instanceId":"owner"}',
])("stop refuses damaged or unowned lock %s", async (value) => {
  f.read.mockResolvedValue(value);
  await expect(stopDaemon()).rejects.toThrow("锁");
  expect(f.shutdown).not.toHaveBeenCalled();
});
it("stop awaits ACK and actual owner lock disappearance, not 500ms", async () => {
  let acknowledge: (() => void) | undefined;
  f.shutdown.mockReturnValue(
    new Promise<void>((resolve) => {
      acknowledge = resolve;
    }),
  );
  let stopped = false;
  const result = stopDaemon("D:/fake-stop")
    .then((value) => {
      stopped = true;
      return value;
    })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.read).toHaveBeenCalledOnce();
  acknowledge?.();
  await vi.advanceTimersByTimeAsync(1000);
  expect(stopped).toBe(false);
  f.read.mockRejectedValue(failure("ENOENT"));
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toContain("已停止");
  expect(f.shutdown).toHaveBeenCalledOnce();
  expect(f.shutdown).toHaveBeenCalledWith("owner", "D:/fake-stop", false);
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["changed", "read", "timeout", "rpc"])(
  "stop truthfully reports %s without cleanup",
  async (kind) => {
    if (kind === "changed")
      f.read.mockResolvedValueOnce(raw).mockResolvedValue('{"pid":456,"instanceId":"new"}');
    if (kind === "read") f.read.mockResolvedValueOnce(raw).mockRejectedValue(failure("EACCES"));
    if (kind === "rpc") f.shutdown.mockRejectedValue(new Error("停止请求被拒绝"));
    const result = stopDaemon().catch((value: unknown) => String(value));
    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).toContain(kind === "rpc" ? "拒绝" : "未确认");
    expect(error).not.toContain("fake-secret");
    expect(f.shutdown).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("bounds stop confirmation by elapsed time if the wall clock moves forward", async () => {
  const settled = vi.fn();
  const result = stopDaemon(undefined, true)
    .catch((error: unknown) => error)
    .then(settled);
  await vi.advanceTimersByTimeAsync(250);
  const readWallClock = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => readWallClock() + 60_000);
  try {
    await vi.advanceTimersByTimeAsync(14_749);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      new Error(
        "Shutdown was accepted, but completion is unconfirmed after 15 seconds. Check daemon status.",
      ),
    );
    expect(f.shutdown).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    clock.mockRestore();
    await vi.runAllTimersAsync();
    await result;
  }
});
