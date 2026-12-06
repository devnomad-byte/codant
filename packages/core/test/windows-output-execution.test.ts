import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";

import { runSandboxExecution } from "../src/sandbox/sandbox-execution.js";
import type {
  SandboxExecutionClose,
  SandboxRuntimeExecution,
} from "../src/sandbox/sandbox-runtime.js";
import type { SandboxNativeLaunch } from "../src/sandbox/native-launch.js";

const ports = vi.hoisted(() => ({
  spawn: vi.fn(),
  launch: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("Unselected external port");
  }),
}));
vi.mock("node:child_process", () => ({ spawn: ports.spawn }));
vi.mock("../src/sandbox/win32-native.js", () => ({ prepareWindowsNativeLaunch: ports.launch }));
vi.mock("../src/sandbox/windows-git-launch.js", () => ({ prepareWindowsGitLaunch: ports.denied }));
vi.mock("../src/sandbox/linux-native-launch.js", () => ({
  prepareLinuxNativeLaunch: ports.denied,
}));
vi.mock("../src/sandbox/macos-git-launch.js", () => ({ prepareMacosGitLaunch: ports.denied }));
vi.mock("../src/sandbox/macos-tree-launch.js", () => ({ prepareMacosTreeLaunch: ports.denied }));
vi.mock("../src/native-koffi.js", () => ({
  loadKoffi: () => ({
    load: () => ({
      func:
        () =>
        (_page: number, _flags: number, input: Buffer, bytes: number, output: Buffer | null) => {
          const text = new TextDecoder("gbk", { fatal: true }).decode(input.subarray(0, bytes));
          if (output) output.set(Buffer.from(text, "utf16le"));
          return text.length;
        },
    }),
  }),
}));

// Real executor and decoder; only external launch, peer output and private streams are RAM.
const retained: unknown[] = [];
it("ordinary Windows executor restores Chinese and preserves process, byte caps and first close", async () => {
  expect(retained).toHaveLength(0);
  const rows = [
    { out: Buffer.from([0xc5, 0xe4, 0xd6, 0xc3]), err: Buffer.alloc(0), exit: 0, max: 65536 },
    { out: Buffer.alloc(0), err: Buffer.from("bedcbef8b7c3ceca", "hex"), exit: 1, max: 65536 },
    { out: Buffer.from([0xc5, 0xe4, 0xd6, 0xc3]), err: Buffer.alloc(0), exit: 0, max: 5 },
  ];
  for (const [index, row] of rows.entries()) {
    const streams = [new PassThrough(), new PassThrough(), new PassThrough()];
    const [input, stdout, stderr] = streams;
    if (!input || !stdout || !stderr) throw new Error("Missing private pipe");
    const errors: unknown[] = [],
      records: string[] = [];
    const jobs: Promise<unknown>[] = [];
    const observations: { settled: boolean; failed: boolean; cause?: unknown }[] = [];
    function own<T>(original: Promise<T>): Promise<T> {
      jobs.push(original);
      const view = { settled: false, failed: false, cause: undefined as unknown };
      observations.push(view);
      jobs.push(
        original.then(
          () => {
            view.settled = true;
          },
          (cause: unknown) => {
            view.settled = true;
            view.failed = true;
            view.cause = cause;
          },
        ),
      );
      return original;
    }
    const closes = streams.map((stream) => {
      stream.on("error", (cause) => errors.push(cause));
      return own(new Promise<void>((done) => stream.once("close", done)));
    });
    const child = Object.assign(new EventEmitter(), {
      pid: 73,
      stdin: input,
      stdout,
      stderr,
      stdio: streams,
      kill: ports.denied,
    });
    const childClosed = own(new Promise<void>((done) => child.once("close", () => done())));
    let closure: SandboxExecutionClose | undefined;
    let delivery: Promise<void> | undefined;
    const resource = {
      ownerId: "encoding-owner",
      executionId: "encoding-execution",
      directory: "D:/ram/temp",
      dataDirectory: "D:/ram/data",
      assertCurrent() {},
      bind(value: SandboxExecutionClose) {
        expect(closure).toBeUndefined();
        closure = value;
      },
      record(phase: string) {
        records.push(phase);
        return own(Promise.resolve());
      },
      async drain() {
        if (!closure) throw new Error("Missing original closure");
        await closure.drain();
      },
      retain: ports.denied,
    };
    let artifactCloses = 0;
    ports.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    ports.launch.mockImplementation(
      () =>
        ({
          file: "D:/ram/broker.exe",
          args: [],
          env: {},
          stdio: "pipe",
          output: "framed",
          closeArtifact() {
            artifactCloses++;
          },
          start(actual, hooks) {
            expect(actual).toBe(child);
            delivery = own(
              Promise.resolve().then(async () => {
                await own(hooks.authorize());
                hooks.state("spawned");
                hooks.output("stdout", row.out);
                hooks.output("stderr", row.err);
                hooks.inputComplete();
                hooks.state("target-exit", row.exit);
                for (const stream of streams) {
                  stream.resume();
                  stream.end();
                }
                await own(Promise.all(closes));
                child.emit("exit", 0, null);
                child.emit("close", 0, null);
              }),
            );
            return {
              requestStop: ports.denied,
              async drain() {
                await delivery;
              },
              assertTreeSettled() {
                expect(streams.every((stream) => stream.closed)).toBe(true);
              },
            };
          },
        }) satisfies SandboxNativeLaunch,
    );
    const before = [Buffer.from(row.out), Buffer.from(row.err)];
    let running: Promise<unknown> | undefined;
    try {
      const original = runSandboxExecution(
        {
          command: "already approved command",
          workspaceRoot: "D:/ram/workspace",
          mode: "read-only",
          tempRoot: "D:/ram/temp",
          maxOutputBytes: row.max,
        },
        resource as unknown as SandboxRuntimeExecution,
        { kind: "ready", native: "win32", file: "D:/ram/broker.exe", args: [] },
      );
      running = own(original);
      const result = await original;
      await childClosed;
      await delivery;
      await Promise.all(closes);
      await Promise.resolve();
      expect(result.exitCode).toBe(row.exit);
      expect(result.outcome).toBe(row.exit === 0 ? "succeeded" : "failed");
      expect(result.assemblyFailure).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(row.max);
      if (index === 0)
        expect([result.stdout, result.output, result.denied]).toEqual(["配置", "配置", false]);
      if (index === 1) expect([result.stderr, result.denied]).toEqual(["拒绝访问", true]);
      if (index === 2) expect(result.stdout).toBe("配");
      expect([row.out, row.err]).toEqual(before);
      expect(records).toEqual(["dispatch", "target-exit"]);
      expect(artifactCloses).toBe(2); // Original spawn and physical-drain calls; mock owns no artifact.
      expect(errors).toEqual([]);
      expect(streams.every((stream) => stream.closed)).toBe(true);
      expect(observations.every((view) => view.settled && !view.failed)).toBe(true);
      expect(ports.denied).not.toHaveBeenCalled();
    } catch (cause) {
      retained.push({
        child,
        streams,
        jobs,
        observations,
        errors,
        records,
        closure,
        delivery,
        running,
        cause,
      });
      throw cause;
    }
  }
});
