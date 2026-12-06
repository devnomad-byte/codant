/** Actual executor/controller/Manager; OS, journal, child and pipes are fixed RAM ports. */
import { createSandboxLifecycleFixture } from "./fixtures/sandbox-lifecycle.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeSandboxed } from "../src/sandbox/execute.js";
import { SandboxManager } from "../src/sandbox/manager.js";
import type { SandboxRuntime } from "../src/sandbox/sandbox-runtime.js";
import * as platform from "../src/sandbox/platform-launch.js";
import { BusStorageError } from "../src/bus/command-draft.js";

type Fixture = ReturnType<typeof createSandboxLifecycleFixture>;
const originals: Fixture[] = [];
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained) throw retained;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  if (retained) throw retained;
  const errors: unknown[] = [];
  for (const original of originals)
    try {
      await original.cleanup();
    } catch (cause) {
      errors.push(cause);
    }
  if (errors.length) {
    retained = new AggregateError(errors, "Original sandbox outcome fixture unconfirmed");
    throw retained;
  }
  expect(vi.getTimerCount()).toBe(0);
  originals.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
function fixture() {
  const f = createSandboxLifecycleFixture();
  originals.push(f);
  return Object.assign(f, {
    drainSpy: vi.spyOn(f.resource, "drain"),
    retainSpy: vi.spyOn(f.resource, "retain"),
  });
}
async function release(f: Fixture): Promise<void> {
  await f.cleanup();
  const index = originals.indexOf(f);
  if (index >= 0) originals.splice(index, 1);
}
async function assertRetained(f: ReturnType<typeof fixture>): Promise<void> {
  expect(f.resource.confirmed).toBe(false);
  expect(f.retainSpy).toHaveBeenCalledWith("tree_unconfirmed");
  expect(f.drainSpy).toHaveBeenCalledTimes(1);
  const first = f.drainSpy.mock.results[0];
  if (first?.type !== "return") throw new Error("Missing original physical drain Promise");
  expect(first.value).toBe(f.firstDrain);
  await expect(first.value).rejects.toThrow();
}
async function pending(promise: Promise<unknown>): Promise<void> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(settled).toBe(false);
}

it("rejects pre-abort and the original storage guard before any process", async () => {
  const f = fixture(),
    controller = new AbortController();
  const reason = new Error("cancelled fixture");
  controller.abort(reason);
  await expect(f.own(executeSandboxed({ ...f.options, signal: controller.signal }))).rejects.toBe(
    reason,
  );
  const cause = new BusStorageError(new Error("fixture storage"));
  const guard = vi.fn(() => {
    throw cause;
  });
  const result = await f.own(executeSandboxed({ ...f.options, beforeSpawn: guard }));
  expect(result).toMatchObject({ outcome: "failed", assemblyFailure: true, isError: true });
  expect(result.output).toContain(cause.message);
  expect(guard).toHaveBeenCalledOnce();
  expect(guard.mock.results[0]).toEqual({ type: "throw", value: cause });
  expect(f.spawn).not.toHaveBeenCalled();
});

it("checks cancellation again after the final guard", async () => {
  const f = fixture(),
    controller = new AbortController();
  const reason = new Error("cancelled by original guard");
  const guard = vi.fn(() => controller.abort(reason));
  const result = await f.own(
    executeSandboxed({
      ...f.options,
      signal: controller.signal,
      beforeSpawn: guard,
    }),
  );
  expect(result).toMatchObject({ outcome: "failed", assemblyFailure: true, isError: true });
  expect(result.output).toContain(reason.message);
  expect(guard).toHaveBeenCalledOnce();
  expect(controller.signal.reason).toBe(reason);
  expect(f.spawn).not.toHaveBeenCalled();
});

it("observes abort during process construction after registering its listener", async () => {
  const f = fixture(),
    controller = new AbortController();
  f.onSpawn = () => controller.abort();
  const promise = f.own(
    executeSandboxed({ ...f.options, platform: "darwin", signal: controller.signal }),
  );
  await f.start();
  expect(f.child.kill).toHaveBeenCalledOnce();
  f.finish(0, { tree: false });
  expect(await promise).toHaveProperty("outcome", "unknown");
  await assertRetained(f);
});

it("reports an unavailable platform or synchronous launch failure without a started process", async () => {
  const unavailable = fixture();
  expect(
    await unavailable.own(executeSandboxed({ ...unavailable.options, platform: "aix" })),
  ).toMatchObject({ outcome: "failed", unavailableReason: "unknown-platform" });
  expect(unavailable.spawn).not.toHaveBeenCalled();
  await release(unavailable);
  const f = fixture(),
    cause = new Error("fixture launch failure");
  f.spawn.mockImplementation(() => {
    throw cause;
  });
  const result = await f.own(executeSandboxed(f.options));
  expect(result).toMatchObject({ outcome: "failed", isError: true, assemblyFailure: true });
  expect(result.output).toContain(cause.message);
});

it.each(["true", "false", "throw"])(
  "retains original ownership after cancellation when kill returns %s",
  async (behavior) => {
    const f = fixture(),
      controller = new AbortController();
    if (behavior === "false") f.child.kill.mockReturnValue(false);
    if (behavior === "throw")
      f.child.kill.mockImplementation(() => {
        throw new Error("kill failed");
      });
    const promise = f.own(
      executeSandboxed({ ...f.options, platform: "darwin", signal: controller.signal }),
    );
    await f.start();
    controller.abort();
    expect(f.child.kill).toHaveBeenCalledOnce();
    expect(await promise).toMatchObject({ outcome: "unknown", isError: true });
    await assertRetained(f);
    expect(f.child.stdout.closed).toBe(false);
    f.finish(0, { tree: false });
    expect(controller.signal.onabort).toBeNull();
  },
);

it("waits for actual close after a timeout and does not claim rollback", async () => {
  const f = fixture();
  const promise = f.own(executeSandboxed({ ...f.options, timeoutMs: 10 }));
  await f.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(f.controlWrites.some((row) => row.startsWith("STOP "))).toBe(true);
  expect(f.child.kill).not.toHaveBeenCalled();
  await pending(promise);
  f.finish(null, { tree: false, signal: "SIGTERM" });
  expect(await promise).toMatchObject({ outcome: "unknown", timedOut: true, isError: true });
  await assertRetained(f);
});

it.each([false, true])(
  "only an error without successful spawn is a known start failure: %s",
  async (spawned) => {
    const f = fixture();
    const promise = f.own(executeSandboxed(f.options));
    if (spawned) await f.start();
    else expect(f.spawn).toHaveBeenCalledOnce();
    f.child.emit("error", new Error("fixture process error"));
    await pending(promise);
    f.finish(null, { tree: false });
    expect(await promise).toMatchObject({ outcome: spawned ? "unknown" : "failed", isError: true });
    if (spawned) await assertRetained(f);
    else expect(f.resource.confirmed).toBe(true);
  },
);

it.each([0, 2])("uses a normal contained process close result: %s", async (code) => {
  const f = fixture(),
    promise = f.own(executeSandboxed(f.options));
  await f.start();
  f.child.stdout.write(Buffer.from([0xff]));
  f.finish(code);
  expect(await promise).toMatchObject({
    outcome: code === 0 ? "succeeded" : "failed",
    isError: code !== 0,
  });
  expect(f.resource.confirmed).toBe(true);
});

it("does not infer a stopped process tree from a signal or a Darwin outer-shell exit", async () => {
  const signalled = fixture(),
    first = signalled.own(executeSandboxed(signalled.options));
  await signalled.start();
  signalled.finish(null, { tree: false, signal: "SIGKILL" });
  expect(await first).toHaveProperty("outcome", "unknown");
  await assertRetained(signalled);
  await release(signalled);
  const darwin = fixture();
  const second = darwin.own(executeSandboxed({ ...darwin.options, platform: "darwin" }));
  await darwin.start();
  darwin.finish(0, { tree: false });
  expect(await second).toMatchObject({ outcome: "unknown", isError: true });
  await assertRetained(darwin);
});

it("does not treat a command's diagnostic text as proof of no execution", async () => {
  const f = fixture(),
    promise = f.own(executeSandboxed(f.options));
  await f.start();
  f.child.stderr.write("codant-sandbox-run: user-written diagnostic");
  f.finish(127);
  const result = await promise;
  expect(result.assemblyFailure).toBe(false);
  expect(result.output).toContain("codant-sandbox-run: user-written diagnostic");
  expect(result.output).not.toContain("命令未执行");
  expect(result).toMatchObject({ outcome: "failed", exitCode: 127 });
});

it("removes abort listeners after close and forwards the real manager's guard and signal", async () => {
  const f = fixture(),
    controller = new AbortController(),
    guard = vi.fn();
  // Only host platform selection is overridden; actual metadata/resolver remain active over RAM.
  const resolve = platform.resolvePlatformArgv;
  vi.spyOn(platform, "resolvePlatformArgv").mockImplementation((input) =>
    resolve({ ...input, platform: input.platform ?? "linux", bwrapPath: f.bwrapPath }),
  );
  const prepare = vi.fn(async (_root: string, _identity: unknown, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return f.resource;
  });
  const manager = new SandboxManager({
    workspaceRoot: f.options.workspaceRoot,
    runtime: { runtimeRoot: f.options.tempRoot, prepare } as unknown as SandboxRuntime,
  });
  try {
    const promise = f.own(
      manager.execute("echo fixture", {
        mode: "read-only",
        signal: controller.signal,
        beforeSpawn: guard,
      }),
    );
    await f.start();
    expect(prepare.mock.calls[0]?.[2]).toBe(controller.signal);
    expect(guard).toHaveBeenCalled();
    f.finish(0);
    expect(await promise).toHaveProperty("outcome", "succeeded");
    const count = f.controlWrites.length;
    controller.abort();
    expect(f.child.kill).not.toHaveBeenCalled();
    expect(f.controlWrites).toHaveLength(count);
  } finally {
    manager.dispose();
    if (!f.finished) f.finish(null, { tree: false });
    await manager.drain();
    manager.assertSettled();
  }
});
