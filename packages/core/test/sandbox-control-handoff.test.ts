/** Real executor/ProcessOwner/framed controller. Native factory, child/pipes and resource journal are RAM. */
import type { ChildProcess } from "node:child_process";
import type * as Fs from "node:fs";
import { EventEmitter, once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SandboxNativeContext, SandboxNativeLaunch } from "../src/sandbox/native-launch.js";
import { runSandboxExecution } from "../src/sandbox/sandbox-execution.js";
import { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import type {
  SandboxExecutionClose,
  SandboxRuntimeExecution,
} from "../src/sandbox/sandbox-runtime.js";
import { prepareWindowsFramedLaunch } from "../src/sandbox/win32-native.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in control-handoff RAM test");
  }),
  spawn: vi.fn(),
  launch: vi.fn<(context: SandboxNativeContext) => SandboxNativeLaunch>(),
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
  lstatSync: ports.denied,
  statSync: ports.denied,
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
vi.mock("../src/sandbox/windows-git-launch.js", () => ({ prepareWindowsGitLaunch: ports.launch }));
vi.mock("../src/sandbox/windows-native-artifact.js", () => ({
  inspectWindowsNativeArtifact: ports.denied,
  windowsNativeDirectory: ports.denied,
}));
vi.mock("../src/sandbox/linux-native-launch.js", () => ({
  prepareLinuxNativeLaunch: ports.denied,
}));
vi.mock("../src/sandbox/macos-git-launch.js", () => ({ prepareMacosGitLaunch: ports.denied }));
vi.mock("../src/sandbox/macos-tree-launch.js", () => ({ prepareMacosTreeLaunch: ports.denied }));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  const errors: unknown[] = [];
  try {
    for (const close of cleanups)
      try {
        await close();
      } catch (cause) {
        errors.push(cause);
      }
    expect(ports.denied).not.toHaveBeenCalled();
    if (errors.length) throw new AggregateError(errors, "Original RAM closure failed");
  } finally {
    cleanups.length = 0;
    ports.denied.mockClear();
    ports.spawn.mockReset();
    ports.launch.mockReset();
    vi.unstubAllGlobals();
  }
});

function fixture(missingPipe = false) {
  vi.stubGlobal("fetch", ports.denied);
  const bindFailure = new RangeError("Original RAM lease expired inside child bind");
  const release = Promise.withResolvers<undefined>(),
    stopped = Promise.withResolvers<undefined>();
  const messages: string[] = [],
    journal: string[] = [],
    retained: string[] = [];
  const stdout = new PassThrough(),
    stderr = missingPipe ? null : new PassThrough();
  const artifactClose = vi.fn(),
    physical = Promise.withResolvers<undefined>();
  let closure: SandboxExecutionClose | undefined, closeTask: Promise<void> | undefined;
  const frame = (message: unknown) => {
    const body = Buffer.from(
      JSON.stringify({
        version: 1,
        ownerId: "ram-owner-0001",
        executionId: "ram-execution-0001",
        message,
      }),
    );
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    stdout.write(Buffer.concat([header, body]));
  };
  const input = new Writable({
    write(bytes: Buffer, _encoding, callback) {
      const wire = JSON.parse(bytes.subarray(4).toString()) as { message: { type: string } };
      expect(bytes.readUInt32LE(0)).toBe(bytes.length - 4);
      messages.push(wire.message.type);
      callback();
      if (wire.message.type === "prepare") queueMicrotask(() => frame({ type: "prepared" }));
      if (wire.message.type === "stop") {
        stopped.resolve(undefined);
        closeTask ??= release.promise.then(async () => {
          frame({ type: "input-complete" });
          frame({ type: "target-exit", code: 1 });
          frame({ type: "tree-settled", code: 1, active: 0, stopped: true });
          stdout.end();
          stderr?.end();
          await Promise.all(pipeClosed);
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
          physical.resolve(undefined);
        });
        void closeTask.catch(() => undefined);
      }
    },
  });
  const streams = [input, stdout, ...(stderr ? [stderr] : [])];
  const pipeClosed = streams.map((stream) => once(stream, "close"));
  const child = Object.assign(new EventEmitter(), {
    pid: 41,
    stdin: input,
    stdout,
    stderr,
    stdio: [input, stdout, stderr],
    kill: vi.fn(() => {
      closeTask ??= Promise.resolve().then(async () => {
        for (const stream of streams) stream.destroy();
        await Promise.all(pipeClosed);
        child.emit("exit", 1, null);
        child.emit("close", 1, null);
        physical.resolve(undefined);
      });
      void closeTask.catch(() => undefined);
      return true;
    }),
  });
  const owner = new SandboxProcessOwner({
    assertCurrent() {
      if (!missingPipe && owner.snapshot.childRecorded) throw bindFailure;
    },
    progress() {},
    rawSink: async () => ports.denied(),
  });
  const resource = {
    ownerId: "ram-owner-0001",
    executionId: "ram-execution-0001",
    directory: "C:/ram/temp",
    dataDirectory: "C:/ram/data",
    assertCurrent() {},
    bind(original: SandboxExecutionClose) {
      if (closure) return ports.denied();
      closure = original;
    },
    record: async (phase: string) => {
      journal.push(phase);
    },
    async drain() {
      if (!closure) return ports.denied();
      await closure.drain();
    },
    retain(reason: string) {
      retained.push(reason);
    },
  };
  ports.spawn.mockImplementation(() => {
    queueMicrotask(() => child.emit("spawn"));
    return child as unknown as ChildProcess;
  });
  let controlStartCalls = 0;
  ports.launch.mockImplementation((context) => {
    const original = prepareWindowsFramedLaunch(context, {
      file: "C:/ram/native.exe",
      args: [],
      env: {},
      request: {},
      assertCurrent() {},
      closeArtifact: artifactClose,
      preparationMs: 5,
      usage() {},
    });
    return {
      ...original,
      retainArtifactUntilClose: true,
      start(actual, hooks) {
        controlStartCalls++;
        return original.start(actual, hooks);
      },
    };
  });
  const running = runSandboxExecution(
    {
      command: ["git", "status"],
      workspaceRoot: "C:/ram/workspace",
      mode: "read-only",
      tempRoot: "C:/ram/temp",
      ownedProcess: owner,
      timeoutMs: 1000,
    },
    resource as SandboxRuntimeExecution,
    { kind: "ready", file: "C:/ram/native.exe", args: [], native: "windows-git" },
  );
  void running.catch(() => undefined);
  cleanups.push(async () => {
    release.resolve(undefined);
    await running;
    await physical.promise;
    await closeTask;
    if (missingPipe) await expect(owner.drain()).rejects.toThrow("首次关闭观察未登记");
    else await owner.drain();
  });
  return {
    running,
    release,
    stopped,
    messages,
    journal,
    retained,
    owner,
    child,
    streams,
    artifactClose,
    bindFailure,
    controlStartCalls: () => controlStartCalls,
  };
}

describe("original child-to-control handoff", () => {
  it("bind rejection is latched into the real controller; stopped preparation timer cannot poison original closure", async () => {
    const f = fixture();
    await f.stopped.promise;
    expect(f.messages).toEqual(["prepare", "stop"]);
    expect(f.child.kill).not.toHaveBeenCalled();
    expect(f.owner.failure).toBe(f.bindFailure);
    // Actual small timer passes while the stopped original controller still owns its pipes.
    await new Promise<undefined>((done) => setTimeout(() => done(undefined), 20));
    expect(f.messages).not.toContain("commit");
    f.release.resolve(undefined);
    const result = await f.running;
    expect(result.outcome).toBe("failed");
    expect(result.assemblyFailure).toBe(true);
    expect(result.output).toContain(f.bindFailure.message);
    expect(result.output).not.toContain("准备超时");
    expect(f.controlStartCalls()).toBe(1);
    expect(f.journal).toEqual([]);
    expect(f.retained).toEqual([]);
    expect(f.artifactClose).toHaveBeenCalledTimes(1);
    f.owner.assertSettled();
    expect(Object.values(f.owner.snapshot.pipes)).toEqual([true, true, true]);
    for (const stream of f.streams) expect(stream.closed).toBe(true);
  });

  it("real controller start rejects missing original pipe; original kill cannot manufacture a tree receipt", async () => {
    const f = fixture(true);
    const result = await f.running;
    expect(f.controlStartCalls()).toBe(1);
    expect(f.child.kill).toHaveBeenCalledTimes(1);
    expect(f.messages).toEqual([]);
    expect(result.outcome).toBe("unknown");
    expect(result.assemblyFailure).toBe(true);
    expect(f.owner.hasFailure).toBe(true);
    expect(result.output).toContain("原检查必需pipe缺失");
    expect(f.retained).toEqual(["tree_unconfirmed"]);
    expect(f.journal).toEqual(["unknown"]);
    expect(() => f.owner.assertSettled()).toThrow("首次关闭未确认");
    expect(f.owner.snapshot.childClosed).toBe(true);
    expect(Object.values(f.owner.snapshot.pipes)).toEqual([true, true]);
    for (const stream of f.streams) expect(stream.closed).toBe(true);
  });
});
