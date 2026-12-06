import { beforeEach, expect, it, vi } from "vitest";
import { acquireDaemonLock } from "../src/daemon-lock.js";

const fixture = vi.hoisted(() => {
  const identity = { dev: 1, ino: 2 };
  const handle = {
    stat: vi.fn().mockResolvedValue(identity),
    writeFile: vi.fn().mockResolvedValue(undefined),
    sync: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  return {
    open: vi.fn().mockResolvedValue(handle),
    handle,
    lstat: vi.fn().mockResolvedValue({ ...identity, isSymbolicLink: () => false }),
    readFile: vi.fn(),
    unlink: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("node:fs/promises", () => fixture);

const paths = {
  directory: "/ram/daemon-lock",
  lock: "/ram/daemon-lock/daemon.lock",
  endpoint: "ram-pipe",
  unixSocket: false,
};
const owner = '{"pid":123,"instanceId":"original-owner"}';

beforeEach(() => {
  vi.clearAllMocks();
  fixture.handle.sync.mockReset();
  fixture.readFile.mockResolvedValue(owner);
});

it("keeps the daemon lock pending until its original owner bytes are flushed", async () => {
  let confirmFlush = () => {};
  fixture.handle.sync.mockReturnValue(
    new Promise<void>((resolve) => {
      confirmFlush = resolve;
    }),
  );
  let settled = false;
  const acquisition = acquireDaemonLock(paths, owner).then((lock) => {
    settled = true;
    return lock;
  });
  try {
    await vi.waitFor(() => expect(fixture.handle.sync).toHaveBeenCalledOnce());
    expect(fixture.handle.writeFile).toHaveBeenCalledExactlyOnceWith(owner, "utf8");
    expect(fixture.handle.writeFile).toHaveBeenCalledBefore(fixture.handle.sync);
    expect(settled).toBe(false);
    expect(fixture.handle.close).not.toHaveBeenCalled();
  } finally {
    confirmFlush();
    const lock = await acquisition;
    await lock.release();
  }
  expect(fixture.handle.close).toHaveBeenCalledOnce();
  expect(fixture.unlink).toHaveBeenCalledExactlyOnceWith(paths.lock);
});

it.each([
  ["complete", owner],
  ["partial", owner.slice(0, 12)],
])("fails unconfirmed flush and only releases a complete owner (%s)", async (kind, actual) => {
  const failure = new Error("Fixture disk flush failed");
  fixture.handle.sync.mockRejectedValue(failure);
  fixture.readFile.mockResolvedValue(actual);
  await expect(acquireDaemonLock(paths, owner)).rejects.toBe(failure);
  expect(fixture.handle.close).toHaveBeenCalledOnce();
  if (kind === "complete") expect(fixture.unlink).toHaveBeenCalledExactlyOnceWith(paths.lock);
  else expect(fixture.unlink).not.toHaveBeenCalled();
});
