import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SandboxedExecOptions, SandboxedExecResult } from "../src/sandbox/execute.js";
import { SandboxManager } from "../src/sandbox/manager.js";
import { SandboxRuntime, type SandboxRuntimeExecution } from "../src/sandbox/sandbox-runtime.js";
import type { WindowsCheckerCodePreparationFailure } from "../src/sandbox/windows-checker-code.js";
import { WINDOWS_STALE_CODE_REGISTRY } from "../src/sandbox/windows-native-failure.js";

const ports = vi.hoisted(() => ({
  execute: vi.fn<(options: SandboxedExecOptions) => Promise<SandboxedExecResult>>(),
  code: vi.fn(),
  forbiddenIO: vi.fn((): never => {
    throw new Error("Only in-memory registration and execution are allowed");
  }),
}));
vi.mock("../src/sandbox/execute.js", async (load) => ({
  ...(await load<typeof import("../src/sandbox/execute.js")>()),
  executeSandboxed: ports.execute,
}));
vi.mock("../src/sandbox/windows-checker-code.js", () => ({
  WindowsCheckerCodeLease: class {
    constructor() {
      return ports.code();
    }
  },
}));
vi.mock("node:child_process", () => ({
  spawn: ports.forbiddenIO,
  spawnSync: ports.forbiddenIO,
  execFile: ports.forbiddenIO,
  execFileSync: ports.forbiddenIO,
  exec: ports.forbiddenIO,
  execSync: ports.forbiddenIO,
  fork: ports.forbiddenIO,
}));
vi.mock("node:fs/promises", () => ({
  mkdir: ports.forbiddenIO,
  lstat: ports.forbiddenIO,
  readFile: ports.forbiddenIO,
  realpath: ports.forbiddenIO,
  open: ports.forbiddenIO,
  rm: ports.forbiddenIO,
  unlink: ports.forbiddenIO,
}));

afterEach(() => {
  try {
    expect(ports.forbiddenIO).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    ports.forbiddenIO.mockClear();
    ports.execute.mockReset();
    ports.code.mockReset();
  }
});

const stale: SandboxedExecResult = {
  output: "initial retired registry failure",
  stdout: "",
  stderr: "",
  isError: true,
  timedOut: false,
  denied: false,
  assemblyFailure: true,
  exitCode: null,
  outcome: "failed",
  windowsFailure: { type: "failure", stage: "broker", code: WINDOWS_STALE_CODE_REGISTRY },
};

function fixture(preparationFailure?: WindowsCheckerCodePreparationFailure) {
  vi.stubGlobal("__CODANT_STANDALONE__", true);
  vi.stubGlobal("__CODANT_CHECKER_MANIFEST_SHA256__", "a".repeat(64));
  const runtime = new SandboxRuntime({
    dataDirectory: resolve("unused-memory-only-data-root"),
    assertCurrent: () => {},
  });
  const prepare = vi
    .spyOn(runtime, "prepare")
    .mockImplementation(
      async () => ({ confirmed: true, dispatched: false }) as SandboxRuntimeExecution,
    );
  const manager = new SandboxManager({ workspaceRoot: process.cwd(), runtime });
  const {
    promise: ready,
    resolve: confirmReady,
    reject: failReady,
  } = Promise.withResolvers<void>();
  const {
    promise: closed,
    resolve: confirmClose,
    reject: failClose,
  } = Promise.withResolvers<void>();
  const close = vi.fn(() => closed);
  ports.code.mockReturnValue({ ready, close, assertClosed: vi.fn(), preparationFailure });
  return { runtime, prepare, manager, confirmReady, failReady, confirmClose, failClose, close };
}

it.skipIf(process.platform !== "win32")(
  "waits for original registration close and never dispatches a cancelled waiter",
  async () => {
    const f = fixture();
    const first = { taskId: "first", agentId: "worker", generation: 6, assertCurrent: vi.fn() };
    const second = { ...first, taskId: "second", assertCurrent: vi.fn() };
    const cancelled = new AbortController();
    const active: Promise<unknown>[] = [];
    ports.execute.mockResolvedValueOnce(stale).mockImplementationOnce(async (options) => {
      options.beforeSpawn?.();
      return {
        output: "checked",
        stdout: "checked",
        stderr: "",
        isError: false,
        timedOut: false,
        denied: false,
        assemblyFailure: false,
        exitCode: 0,
        outcome: "succeeded",
      };
    });
    try {
      const command = f.manager.execute("echo checked", {
        mode: "workspace-write",
        executionOwner: first,
      });
      active.push(command);
      await vi.waitFor(() => expect(ports.code).toHaveBeenCalledOnce());
      expect(f.runtime.hasActiveWork).toBe(true);
      const waiting = f.manager.execute("echo other", {
        mode: "workspace-write",
        executionOwner: second,
        signal: cancelled.signal,
      });
      active.push(waiting);
      cancelled.abort();
      await expect(waiting).resolves.toMatchObject({ outcome: "failed" });
      f.confirmReady();
      await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce());
      expect(ports.execute).toHaveBeenCalledOnce();
      f.confirmClose();
      await expect(command).resolves.toMatchObject({ outcome: "succeeded", exitCode: 0 });
      expect(f.prepare.mock.calls.map(([, identity]) => identity.taskId)).toEqual([
        "first",
        "first",
      ]);
      expect(ports.execute.mock.calls[0]?.[0].resource).not.toBe(
        ports.execute.mock.calls[1]?.[0].resource,
      );
      expect(f.runtime.hasActiveWork).toBe(false);
    } finally {
      f.confirmReady();
      f.confirmClose();
      await Promise.allSettled(active);
      f.manager.dispose();
      await f.manager.drain();
      await f.runtime.drain();
    }
  },
);

it.skipIf(process.platform !== "win32")(
  "keeps an unconfirmed registration from authorizing a later command or clean shutdown",
  async () => {
    const f = fixture();
    const owner = { taskId: "request", agentId: "worker", generation: 2, assertCurrent: vi.fn() };
    const original = Error("Original checker close not confirmed");
    ports.execute.mockResolvedValueOnce(stale);
    const command = f.manager.execute("echo checked", {
      mode: "workspace-write",
      executionOwner: owner,
    });
    try {
      await vi.waitFor(() => expect(ports.code).toHaveBeenCalledOnce());
      f.confirmReady();
      await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce());
      f.failClose(original);
      await expect(command).resolves.toEqual(stale);
      await expect(
        f.manager.execute("echo later", { mode: "workspace-write", executionOwner: owner }),
      ).resolves.toMatchObject({ outcome: "failed" });
      expect(f.runtime.hasActiveWork).toBe(true);
      expect(ports.execute).toHaveBeenCalledOnce();
      expect(ports.code).toHaveBeenCalledOnce();
    } finally {
      f.confirmReady();
      f.failClose(original);
      await Promise.allSettled([command]);
      f.manager.dispose();
      await f.manager.drain();
      await expect(f.runtime.drain()).rejects.toMatchObject({ errors: [original] });
    }
  },
);

it.skipIf(process.platform !== "win32")(
  "returns the fixed registration reason only after the shared owner is confirmed closed",
  async () => {
    const f = fixture("native_execution_failed");
    const signal = new AbortController();
    const cancelled = new AbortController();
    const original = new Error("Private preparation failure");
    const result = f.runtime.recoverWindowsCodeRegistrationResult(signal.signal);
    const legacy = f.runtime.recoverWindowsCodeRegistration(signal.signal);
    const waiting = f.runtime.recoverWindowsCodeRegistrationResult(cancelled.signal);
    let finished = false;
    void result.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    try {
      cancelled.abort();
      await expect(waiting).resolves.toEqual({ state: "failed", reason: "cancelled" });
      expect(ports.code).toHaveBeenCalledOnce();
      f.failReady(original);
      await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce());
      expect(finished).toBe(false);
      expect(f.runtime.hasActiveWork).toBe(true);
      f.confirmClose();
      await expect(result).resolves.toEqual({ state: "failed", reason: "native_execution_failed" });
      await expect(legacy).resolves.toBe(false);
      expect(f.runtime.hasActiveWork).toBe(false);
    } finally {
      f.confirmReady();
      f.confirmClose();
      await Promise.allSettled([result, legacy, waiting]);
      f.manager.dispose();
      await f.manager.drain();
      await f.runtime.drain();
    }
  },
);

it.skipIf(process.platform !== "win32")(
  "retires an allocated retry when the action deadline elapses before dispatch",
  async () => {
    const f = fixture();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const drained = vi.fn(async () => {});
    const owner = { taskId: "request", agentId: "worker", generation: 1, assertCurrent: vi.fn() };
    ports.execute.mockResolvedValueOnce(stale);
    f.prepare
      .mockResolvedValueOnce({ confirmed: true, dispatched: false } as SandboxRuntimeExecution)
      .mockImplementationOnce(async () => {
        now.mockReturnValue(101);
        return { confirmed: true, dispatched: false, drain: drained } as SandboxRuntimeExecution;
      });
    const command = f.manager.execute("echo checked", {
      mode: "workspace-write",
      timeoutMs: 100,
      executionOwner: owner,
    });
    try {
      await vi.waitFor(() => expect(ports.code).toHaveBeenCalledOnce());
      f.confirmReady();
      f.confirmClose();
      await expect(command).resolves.toMatchObject({ outcome: "failed", timedOut: true });
      expect(drained).toHaveBeenCalledOnce();
      expect(ports.execute).toHaveBeenCalledOnce();
    } finally {
      f.confirmReady();
      f.confirmClose();
      await Promise.allSettled([command]);
      f.manager.dispose();
      await f.manager.drain();
      await f.runtime.drain();
    }
  },
);
