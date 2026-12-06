import { EventEmitter } from "node:events";

import { expect, it, vi } from "vitest";

import { runHuntGitProcess } from "../src/ant/hunt-git-process.js";
import type { ProcessOwner } from "../src/ant/hunt-git-process.js";

const native = vi.hoisted(() => ({ spawn: vi.fn() }));
// The actual process owner runs; only spawn and its four event sources are RAM.
// No filesystem, real child, model, network or cleanup is used by this source graph.
vi.mock("node:child_process", () => ({ spawn: native.spawn }));

it("空config输入只作spawn前cwd检查，快速退出仍等待三pipe与原end回调", async () => {
  const closedBatch = Promise.withResolvers<undefined>();
  const stdin = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter();
  const kill = vi.fn();
  let endCallback: ((error?: Error | null) => void) | undefined;
  const end = vi.fn((callback: (error?: Error | null) => void) => {
    endCallback = callback;
  });
  const releaseEnd = (): void => {
    const callback = endCallback;
    endCallback = undefined;
    callback?.();
  };
  Object.assign(stdin, { end });
  Object.assign(child, { stdin, stdout, stderr, kill });
  native.spawn.mockImplementationOnce(() => {
    queueMicrotask(() => {
      stdout.emit("data", Buffer.from("sha1\n"));
      child.emit("close", 0);
      stdin.emit("close");
      stdout.emit("close");
      closedBatch.resolve(undefined);
    });
    return child;
  });
  const checkCwd = vi.fn(() => Promise.resolve());
  const guard = vi.fn();
  const progress = vi.fn();
  const progressFailure = vi.fn();
  let owner: ProcessOwner | undefined;
  let settled = false;
  const result = runHuntGitProcess({
    executable: "RAM-git",
    root: "RAM-workspace",
    args: ["rev-parse", "--show-object-format"],
    prefix: [],
    env: {},
    signal: new AbortController().signal,
    guard,
    progress,
    register: (original) => {
      owner = original;
    },
    getRemaining: () => 4096,
    consumeBytes: vi.fn(),
    getDeadline: () => Date.now() + 5000,
    recordProgressFailure: progressFailure,
    configInput: { bytes: Buffer.alloc(0), checkCwd },
  });
  void result.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    await closedBatch.promise;
    expect(checkCwd).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(owner?.settled).toBe(false);
    expect(settled).toBe(false);
    stderr.emit("close");
    await Promise.resolve();
    expect(owner?.settled).toBe(false);
    expect(settled).toBe(false);
    expect(endCallback).toBeTypeOf("function");
    releaseEnd();
    await expect(result).resolves.toMatchObject({ code: 0, stdout: "sha1\n", stderr: "" });
    expect(owner?.settled).toBe(true);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progressFailure).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(native.spawn).toHaveBeenCalledWith("RAM-git", ["rev-parse", "--show-object-format"], {
      cwd: "RAM-workspace",
      env: {},
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } finally {
    // Release only RAM obligations even if an assertion fails; no native cleanup.
    stderr.emit("close");
    releaseEnd();
    await result.catch(() => {});
    native.spawn.mockReset();
  }
});
