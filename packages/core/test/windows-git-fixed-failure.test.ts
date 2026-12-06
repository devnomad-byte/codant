/** Only original frame/cause code executes. Streams and Git source are RAM ports; no OS IO. */
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  WindowsNativeFailure,
  windowsNativeFailureSchema,
  windowsNativeFailureSuffix,
} from "../src/sandbox/windows-native-failure.js";
import { prepareWindowsFramedLaunch } from "../src/sandbox/win32-native.js";
import type { SandboxNativeContext } from "../src/sandbox/native-launch.js";
import { withGitRead } from "../src/ant/git-read-operation.js";

const git = vi.hoisted(() => ({ finish: vi.fn<() => Promise<void>>() }));
vi.mock("../src/ant/git-read.js", () => ({
  openGitRead: () => ({ finish: git.finish }),
  GitReadError: class extends Error {
    constructor(
      readonly code: string,
      readonly readFailure: { kind: string; cause: unknown; confirmClose: () => Promise<void> },
    ) {
      super("Git读取未完成（" + code + "）", { cause: readFailure.cause });
    }
  },
}));
vi.mock("../src/sandbox/windows-native-artifact.js", () => ({
  inspectWindowsNativeArtifact: () => {
    throw new Error("Native artifact IO is forbidden in RAM test");
  },
  windowsNativeDirectory: () => {
    throw new Error("Native artifact IO is forbidden in RAM test");
  },
}));

describe("WIKI061 fixed preparation diagnostics RAM", () => {
  it.each([
    ["home-capture", "os-error-5"],
    ["broker-preparing", "worker-exit-3221225477"],
    ["broker-prepared", "broker_timeout"],
  ])("preserves %s/%s and never advances closure", async (stage, code) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 7,
    });
    const context: SandboxNativeContext = {
      command: ["git", "--version"],
      workspaceRoot: "RAM",
      cwd: "RAM",
      mode: "read-only",
      tempDir: "RAM",
      dataDirectory: "RAM",
      ownerId: "owner",
      executionId: "execution",
      env: {},
      readOnlyRoots: [],
      missingReadOnlyRoots: [],
      writableRoots: [],
    };
    const authorize = vi.fn(async () => {}),
      state = vi.fn(),
      fail = vi.fn();
    const launch = prepareWindowsFramedLaunch(context, {
      file: "RAM",
      args: [],
      env: {},
      request: {},
      assertCurrent: () => {},
      closeArtifact: () => {},
      preparationMs: 20000,
    });
    const control = launch.start(child as unknown as ChildProcess, {
      authorize,
      state,
      fail,
      output: vi.fn(),
      inputComplete: vi.fn(),
    });
    let closed = false;
    try {
      const body = Buffer.from(
        JSON.stringify({
          version: 1,
          ownerId: "owner",
          executionId: "execution",
          message: { type: "failure", stage, code },
        }),
      );
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      child.stdout.write(Buffer.concat([header, body]));
      child.emit("close", 1, null);
      closed = true;
      await expect(control.drain()).rejects.toThrow("原 Job/控制通道关闭未确认");
      const first: unknown = fail.mock.calls[0]?.[0];
      expect(first).toBeInstanceOf(WindowsNativeFailure);
      expect(windowsNativeFailureSuffix(new Error("original close", { cause: first }))).toBe(
        ` [${stage}/${code}]`,
      );
      expect(authorize).not.toHaveBeenCalled();
      expect(state).not.toHaveBeenCalled();
      expect(() => control.assertTreeSettled()).toThrow();
    } finally {
      if (!closed) child.emit("close", 1, null);
      await control.drain().catch(() => {
        /* This original failed RAM controller remains unconfirmed. */
      });
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });

  it("keeps old fixed messages compatible and rejects free or mismatched fields", () => {
    for (const stage of ["runner", "broker"])
      for (const code of ["native_execution_failed", "isolation_or_close_unconfirmed"])
        expect(windowsNativeFailureSchema.safeParse({ type: "failure", stage, code }).success).toBe(
          true,
        );
    for (const message of [
      { stage: "request", code: "private text" },
      { stage: "request", code: "worker-exit-1" },
      { stage: "broker-preparing", code: "os-error-5" },
      { stage: "request", code: "os-error-2147483648" },
      { stage: "request", code: "os-error--0" },
      { stage: "broker-running", code: "worker-exit-4294967296" },
      { stage: "module-open", code: "os-error-5", stderr: "private text" },
    ])
      expect(windowsNativeFailureSchema.safeParse({ type: "failure", ...message }).success).toBe(
        false,
      );
    expect(
      windowsNativeFailureSchema.safeParse({
        type: "failure",
        stage: "request",
        code: "os-error--2147483648",
      }).success,
    ).toBe(true);
  });

  it("observes only bounded own data slots and leaves arbitrary causes intact", () => {
    const fixed = new WindowsNativeFailure({
      type: "failure",
      stage: "module-open",
      code: "os-error-5",
    });
    const error = new AggregateError([new Error("private text"), fixed], "original aggregate");
    Object.defineProperty(error, "cause", {
      get: () => {
        throw new Error("getter must not run");
      },
    });
    expect(windowsNativeFailureSuffix(error)).toBe(" [module-open/os-error-5]");
    expect(
      windowsNativeFailureSuffix(
        new Proxy(
          {},
          {
            getOwnPropertyDescriptor: () => {
              throw new Error("opaque");
            },
          },
        ),
      ),
    ).toBe("");
    expect(windowsNativeFailureSuffix({ stage: "module-open", code: "os-error-5" })).toBe("");
    const cycle = new Error("private cycle");
    Object.defineProperty(cycle, "cause", { value: cycle });
    expect(windowsNativeFailureSuffix(cycle)).toBe("");
    let deep: Error = fixed;
    for (let i = 0; i < 20; i++) deep = new Error("private deep", { cause: deep });
    expect(windowsNativeFailureSuffix(deep)).toBe("");
  });

  it("keeps original business/close causes and the same confirmation callback", async () => {
    const primary = new Error("original business failure"),
      fixed = new WindowsNativeFailure({
        type: "failure",
        stage: "runtime-load",
        code: "budget_deadline",
      });
    const close = new Error("original close failure", { cause: fixed });
    git.finish.mockReset();
    git.finish.mockRejectedValue(close);
    const context = {} as Parameters<typeof withGitRead>[0]; // openGitRead is the RAM replacement; no owner/IO is constructed.
    const result = await withGitRead(context, async () => {
      throw primary;
    }).catch((cause: unknown) => cause);
    expect(result).toBeInstanceOf(Error);
    const failure = result as Error & {
      readFailure: { kind: string; cause: AggregateError; confirmClose: () => Promise<void> };
    };
    expect(failure.readFailure.kind).toBe("unconfirmed");
    expect(failure.readFailure.cause.errors).toEqual([primary, close]);
    expect(failure.readFailure.cause.cause).toBe(primary);
    expect(failure.readFailure.cause.message).toBe(
      "Git原读取及同来源关闭未确认 [runtime-load/budget_deadline]",
    );
    await expect(failure.readFailure.confirmClose()).rejects.toBe(close);
    expect(git.finish).toHaveBeenCalledTimes(2);
    git.finish.mockReset();
  });
});
