/** Actual executor/ProcessOwner/controller; OS factories, journal and child/pipes are RAM. */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type * as Fs from "node:fs";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  SandboxNativeContext,
  SandboxNativeControl,
  SandboxNativeLaunch,
} from "../src/sandbox/native-launch.js";
import { runSandboxExecution } from "../src/sandbox/sandbox-execution.js";
import { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import type {
  SandboxExecutionClose,
  SandboxRuntimeExecution,
} from "../src/sandbox/sandbox-runtime.js";
import {
  prepareWindowsFramedLaunch,
  windowsCommandFailureFact,
} from "../src/sandbox/win32-native.js";
import type * as NativeWindows from "../src/sandbox/win32-native.js";
import {
  WindowsNativeFailure,
  isWindowsBrokerCommitFailure,
  isWindowsBrokerPreparationFailure,
  windowsCommandBrokerFailureSchema,
  windowsNativeFailureSchema,
} from "../src/sandbox/windows-native-failure.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in retirement RAM test");
  }),
  spawn: vi.fn(),
  launch: vi.fn<(context: SandboxNativeContext) => Promise<SandboxNativeLaunch>>(),
}));
vi.mock("node:child_process", () => ({
  spawn: ports.spawn,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Fs>()),
  openSync: ports.denied,
  closeSync: ports.denied,
  readSync: ports.denied,
  statSync: ports.denied,
  lstatSync: ports.denied,
  realpathSync: ports.denied,
  readFileSync: ports.denied,
  writeFileSync: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  open: ports.denied,
  mkdir: ports.denied,
  lstat: ports.denied,
  stat: ports.denied,
  realpath: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  mkdtemp: ports.denied,
  opendir: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));
vi.mock("../src/sandbox/win32-native.js", async (original) => ({
  ...(await original<typeof NativeWindows>()),
  prepareWindowsNativeLaunch: ports.launch,
}));
vi.mock("../src/sandbox/windows-native-artifact.js", () => ({
  inspectWindowsNativeArtifact: ports.denied,
  windowsNativeDirectory: ports.denied,
}));
vi.mock("../src/sandbox/windows-git-launch.js", () => ({ prepareWindowsGitLaunch: ports.denied }));
vi.mock("../src/sandbox/linux-native-launch.js", () => ({
  prepareLinuxNativeLaunch: ports.denied,
}));
vi.mock("../src/sandbox/macos-git-launch.js", () => ({ prepareMacosGitLaunch: ports.denied }));
vi.mock("../src/sandbox/macos-tree-launch.js", () => ({ prepareMacosTreeLaunch: ports.denied }));

const closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  try {
    for (const close of closers.splice(0)) await close();
    expect(ports.denied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    ports.denied.mockClear();
    ports.spawn.mockReset();
    ports.launch.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
const context: SandboxNativeContext = {
  command: ["RAM/checker"],
  workspaceRoot: "RAM/workspace",
  cwd: "RAM/workspace",
  mode: "read-only",
  tempDir: "RAM/temp",
  dataDirectory: "RAM/data",
  ownerId: "retire-owner-0001",
  executionId: "retire-execution-0001",
  env: {},
  readOnlyRoots: [],
  writableRoots: [],
  missingReadOnlyRoots: [],
};
const nativeFailure = { type: "failure", stage: "broker", code: "native_execution_failed" };
const preparationFailure = { ...nativeFailure, code: "native_prepare_desktop_failed" };
const commitPolicyFailure = { ...nativeFailure, code: "native_commit_policy_failed" };
const targetInitializationFailure = {
  ...nativeFailure,
  code: "native_target_initialization_failed",
};
const retired = { type: "failure-settled", active: 0 };

it("accepts fixed Windows policy preparation substage codes only on the broker channel", () => {
  for (const code of [
    "native_prepare_policy_capture_failed",
    "native_prepare_policy_code_attach_failed",
    "native_prepare_policy_readonly_failed",
    "native_prepare_code_registry_stale",
    "native_prepare_policy_code_proof_failed",
    "native_proof_fixed_tree_failed",
    "native_proof_input_tree_failed",
    "native_proof_input_route_failed",
    "native_proof_input_route_changed",
    "native_proof_exchange_failed",
    "native_proof_deadline_expired",
    "native_proof_runner_token_failed",
    "native_proof_descriptor_failed",
    "native_proof_fixed_access_failed",
    "native_proof_input_access_failed",
  ]) {
    const frame = { type: "failure", stage: "broker", code };
    expect(isWindowsBrokerPreparationFailure(code)).toBe(true);
    expect(windowsCommandBrokerFailureSchema.safeParse(frame).success).toBe(true);
    expect(windowsNativeFailureSchema.safeParse(frame).success).toBe(false);
    expect(windowsCommandBrokerFailureSchema.safeParse({ ...frame, stage: "runner" }).success).toBe(
      false,
    );
  }
  expect(isWindowsBrokerPreparationFailure("native_prepare_policy_unknown_failed")).toBe(false);
  expect(
    windowsCommandBrokerFailureSchema.safeParse({
      type: "failure",
      stage: "broker",
      code: "native_prepare_policy_unknown_failed",
    }).success,
  ).toBe(false);
});

it("omits unverified Windows failure details from command diagnostics", () => {
  const malformed = new WindowsNativeFailure({
    type: "failure",
    stage: "broker",
    code: "native_prepare_desktop_failed",
  });
  expect(windowsCommandFailureFact(malformed, context)).toBeUndefined();
  expect(windowsCommandFailureFact(preparationFailure, context)).toBeUndefined();
  expect(
    windowsCommandFailureFact(
      new Error("native_prepare_desktop_failed", { cause: malformed }),
      context,
    ),
  ).toBeUndefined();
});

function pipes(onSend: (type: string) => void = () => {}) {
  const sent: string[] = [];
  const stdout = new PassThrough(),
    stderr = new PassThrough();
  const stdin = new Writable({
    write(raw: Buffer, _encoding, done) {
      expect(raw.readUInt32LE(0)).toBe(raw.length - 4);
      const wire = JSON.parse(raw.subarray(4).toString()) as { message: { type: string } };
      sent.push(wire.message.type);
      done();
      onSend(wire.message.type);
    },
  });
  const streams = [stdin, stdout, stderr];
  const closed = streams.map(
    (stream) => new Promise<void>((resolve) => stream.once("close", resolve)),
  );
  const child = Object.assign(new EventEmitter(), {
    pid: 19,
    stdin,
    stdout,
    stderr,
    stdio: streams,
    kill: ports.denied,
  });
  let closing: Promise<void> | undefined;
  const close = (code = 1) =>
    (closing ??= (async () => {
      for (const stream of streams) stream.destroy();
      await Promise.all(closed);
      child.emit("exit", code, null);
      child.emit("close", code, null);
    })());
  closers.push(() => close());
  return {
    child,
    sent,
    close,
    frame(message: unknown, ownerId = context.ownerId) {
      const body = Buffer.from(
        JSON.stringify({ version: 1, ownerId, executionId: context.executionId, message }),
      );
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      stdout.write(Buffer.concat([header, body]));
    },
  };
}

it.each([
  { spawned: false, message: nativeFailure, unconfirmed: false },
  { spawned: true, message: nativeFailure, unconfirmed: false },
  { spawned: false, message: preparationFailure, unconfirmed: false },
  { spawned: false, message: preparationFailure, unconfirmed: true },
  { spawned: false, message: commitPolicyFailure, unconfirmed: false },
  { spawned: false, message: targetInitializationFailure, unconfirmed: false },
  { spawned: false, message: commitPolicyFailure, unconfirmed: false, stopBeforeFailure: true },
  {
    spawned: false,
    message: { ...nativeFailure, code: "native_commit_data_journal_changed" },
    unconfirmed: false,
  },
])(
  "keeps the original settlement and fixed diagnostic; $message.code spawned=$spawned unconfirmed=$unconfirmed stopped=$stopBeforeFailure",
  async ({ spawned, message, unconfirmed, stopBeforeFailure }) => {
    const committed = spawned || isWindowsBrokerCommitFailure(message.code);
    let native: SandboxNativeControl | undefined;
    const complete = () => {
      if (spawned) original.frame({ type: "spawned", pid: 23 });
      if (stopBeforeFailure) native?.requestStop();
      original.frame(message);
      original.frame(retired);
      void original.close();
    };
    const original = pipes((type) => {
      if (type === "prepare")
        queueMicrotask(() => {
          if (committed) original.frame({ type: "prepared" });
          else complete();
        });
      if (type === "commit") queueMicrotask(complete);
    });
    ports.spawn.mockImplementation(() => {
      queueMicrotask(() => original.child.emit("spawn"));
      return original.child as unknown as ChildProcess;
    });
    ports.launch.mockImplementation(async (actual) => {
      const launch = prepareWindowsFramedLaunch(actual, {
        file: "RAM/native",
        args: [],
        env: {},
        request: {},
        assertCurrent() {},
        closeArtifact() {},
        preparationMs: 20000,
        failureRetirement: true,
      });
      return {
        ...launch,
        start(child, hooks) {
          native = launch.start(child, hooks);
          return native;
        },
      };
    });
    let closure: SandboxExecutionClose | undefined;
    const journal: string[] = [],
      retained: string[] = [];
    const resource = {
      ownerId: context.ownerId,
      executionId: context.executionId,
      directory: context.tempDir,
      dataDirectory: context.dataDirectory,
      assertCurrent() {},
      bind(value: SandboxExecutionClose) {
        expect(closure).toBeUndefined();
        closure = value;
      },
      async record(phase: string) {
        journal.push(phase);
      },
      async drain() {
        expect(closure).toBeDefined();
        await closure?.drain();
        if (unconfirmed) throw new Error("RAM: resource close receipt unavailable");
      },
      retain(reason: string) {
        retained.push(reason);
      },
    };
    const owner = new SandboxProcessOwner({
      assertCurrent() {},
      progress() {},
      rawSink: async () => ports.denied(),
    });
    const result = await runSandboxExecution(
      {
        command: context.command,
        workspaceRoot: context.workspaceRoot,
        mode: "read-only",
        tempRoot: context.tempDir,
        ownedProcess: owner,
        timeoutMs: 1000,
        hookInput: {
          stdin: "unaccepted original bytes",
          event: "test-event",
          sessionId: "11111111-1111-4111-8111-111111111111",
        },
      },
      resource as SandboxRuntimeExecution,
      { kind: "ready", file: "RAM/native", args: [], native: "win32" },
    );
    expect(result.outcome).toBe(unconfirmed ? "unknown" : "failed");
    expect(result.isError).toBe(true);
    expect(result.assemblyFailure).toBe(!spawned);
    expect(result.exitCode).toBeNull();
    expect(result.output).toContain(message.code);
    expect(result.windowsFailure).toEqual(message);
    expect(retained).toEqual(unconfirmed ? ["tree_unconfirmed"] : []);
    expect(journal).toEqual(unconfirmed ? ["unknown"] : committed ? ["dispatch"] : []);
    expect(original.sent).toEqual(
      committed ? ["prepare", "commit", ...(stopBeforeFailure ? ["stop"] : [])] : ["prepare"],
    );
    expect(native?.failedExecutionRetired).toBe(true);
    expect(owner.snapshot.inputAccepted).toBe(false);
    expect(owner.snapshot.inputCallbackSettled).toBe(false);
    expect(owner.snapshot.inputSHA256).not.toBeNull();
    expect(owner.snapshot.childClosed).toBe(true);
    expect(Object.values(owner.snapshot.pipes)).toEqual([true, true, true]);
    await owner.drain();
    expect(() => owner.assertSettled()).not.toThrow();
  },
);

it("rejects incomplete or forged retirement and never heals protocol/IO faults", async () => {
  for (const variant of [
    "missing-failure",
    "wrong-owner",
    "protocol",
    "io",
    "no-opt-in",
    "exit-zero",
    "missing-receipt",
    "duplicate",
  ] as const) {
    const original = pipes();
    const failures: Error[] = [];
    const control: SandboxNativeControl = prepareWindowsFramedLaunch(context, {
      file: "RAM/native",
      args: [],
      env: {},
      request: {},
      assertCurrent() {},
      closeArtifact() {},
      preparationMs: 20000,
      ...(variant === "no-opt-in" ? {} : { failureRetirement: true as const }),
    }).start(original.child as unknown as ChildProcess, {
      async authorize() {},
      state() {},
      output: ports.denied,
      inputComplete: ports.denied,
      fail(cause) {
        failures.push(cause);
        control.requestStop();
      },
    });
    if (variant === "protocol") original.frame({ type: "spawned", pid: 23 });
    if (variant === "io") original.child.stdout.emit("error", new Error("original RAM IO failure"));
    if (variant !== "missing-failure")
      original.frame(nativeFailure, variant === "wrong-owner" ? "other-owner" : undefined);
    if (variant !== "missing-receipt") original.frame(retired);
    if (variant === "duplicate") original.frame(retired);
    await original.close(variant === "exit-zero" ? 0 : 1);
    await expect(control.drain()).rejects.toThrow("原 Job/控制通道关闭未确认");
    expect(() => control.assertTreeSettled()).toThrow();
    expect(failures.length).toBeGreaterThan(0);
  }
});

it.each([
  "git",
  "wrong-stage",
  "wrong-owner",
  "no-receipt",
  "after-prepared",
  "unknown-code",
  "commit-before-prepared",
] as const)("rejects a phase failure sent with %s", async (variant) => {
  if (variant === "git")
    expect(windowsNativeFailureSchema.safeParse(preparationFailure).success).toBe(false);
  const original = pipes();
  const failures: Error[] = [];
  const control = prepareWindowsFramedLaunch(context, {
    file: "RAM/native",
    args: [],
    env: {},
    request: {},
    assertCurrent() {},
    closeArtifact() {},
    preparationMs: 20000,
    ...(variant === "git" ? {} : { failureRetirement: true as const }),
  }).start(original.child as unknown as ChildProcess, {
    async authorize() {},
    state() {},
    output: ports.denied,
    inputComplete: ports.denied,
    fail(cause) {
      failures.push(cause);
      control.requestStop();
    },
  });
  if (variant === "after-prepared") original.frame({ type: "prepared" });
  original.frame(
    {
      ...(variant === "commit-before-prepared" ? commitPolicyFailure : preparationFailure),
      ...(variant === "wrong-stage" ? { stage: "runner" } : {}),
      ...(variant === "unknown-code" ? { code: "native_prepare_unrecognized_failed" } : {}),
    },
    variant === "wrong-owner" ? "other-owner" : undefined,
  );
  if (variant !== "no-receipt") original.frame(retired);
  await original.close(1);
  await expect(control.drain()).rejects.toThrow("原 Job/控制通道关闭未确认");
  expect(control.failedExecutionRetired).toBe(false);
  expect(failures).not.toHaveLength(0);
  expect(original.sent).not.toContain("commit");
  if (variant === "no-receipt")
    expect(windowsCommandFailureFact(failures[0], context)).toEqual(preparationFailure);
});
