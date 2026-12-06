/** Real preparation owner/Scope/Session/ProcessOwner; only storage, Manager and child IO are RAM. */
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { WindowsGitReadExecution } from "../src/ant/windows-git-read-execution.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { HuntGitReadRequest } from "../src/ant/hunt-git-process.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";
import type { SandboxManager } from "../src/sandbox/manager.js";
import type { SandboxNativeContext, SandboxNativeControl } from "../src/sandbox/native-launch.js";
import type { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import { WindowsGitReadScope } from "../src/sandbox/windows-git-read-scope.js";
import type { WindowsGitSession } from "../src/sandbox/windows-git-session.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in retirement RAM unit");
  }),
  artifact: vi.fn(),
  artifactClose: vi.fn(),
  fileCreate: vi.fn(),
  fileClose: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  open: ports.denied,
  mkdir: ports.denied,
  mkdtemp: ports.denied,
  lstat: ports.denied,
  realpath: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  opendir: ports.denied,
  rmdir: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));
vi.mock("../src/sandbox/windows-git-artifact.js", () => ({
  openInstalledWindowsGit: ports.artifact,
}));
vi.mock("../src/ant/git-read-files.js", () => ({
  GitReadFiles: class {
    hasActiveWork = false;
    constructor(private readonly guard: () => void) {}
    async create() {
      this.guard();
      ports.fileCreate();
      this.hasActiveWork = true;
      return resolve("C:/ram/config");
    }
    async write() {
      this.guard();
    }
    async check() {
      this.guard();
    }
    async close() {
      ports.fileClose();
      this.hasActiveWork = false;
    }
  },
}));
const sentSchema = z
  .object({
    seq: z.number(),
    message: z.object({ type: z.enum(["prepare", "commit", "stop", "finish"]) }).passthrough(),
  })
  .passthrough();
const workspace = resolve("C:/ram/workspace"),
  binary = resolve("C:/ram/install/codant-windows-git-wasi.exe");
const active = new Set<ReturnType<typeof fixture>>();
const flush = async () => {
  for (let n = 0; n < 8; n++) await new Promise<void>((done) => setImmediate(done));
};
function encode(value: unknown) {
  const body = Buffer.from(JSON.stringify(value)),
    header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}
type Launch = {
  session: WindowsGitSession;
  observer: SandboxProcessOwner;
  control: SandboxNativeControl;
  sent: z.infer<typeof sentSchema>[];
  closed: boolean;
  running: () => Promise<void>;
  complete: () => void;
  close: (cleanup?: boolean) => Promise<void>;
};
function fixture() {
  const budget = new WorkspaceDiffGitBudget(),
    signal = new AbortController(),
    launches: Launch[] = [];
  const runs: Promise<unknown>[] = [],
    nativeFailures: Error[] = [],
    ready: (() => void)[] = [];
  const resource = Promise.withResolvers<undefined>();
  let resourceClosed = true;
  const originalFailure = new Error("Original Manager RAM callback remains unconfirmed");
  let heldResource = false;
  const drain = vi.fn(async () => {
    if (launches.some((item) => !item.closed) || !resourceClosed) throw originalFailure;
  });
  const manager: Pick<SandboxManager, keyof SandboxManager> = {
    workspaceRoot: workspace,
    tempRoot: "C:/ram/temp",
    availability: ports.denied,
    dispose: ports.denied,
    assertSettled() {
      if (launches.some((item) => !item.closed) || !resourceClosed) throw originalFailure;
    },
    drain,
    execute(command, options) {
      const scope = options.readScope,
        observer = options.ownedProcess;
      if (
        !(scope instanceof WindowsGitReadScope) ||
        observer === undefined ||
        typeof command === "string"
      )
        return ports.denied();
      const session = scope.preparationSession;
      if (session === undefined) return ports.denied();
      const outcome = Promise.withResolvers<SandboxedExecResult>(),
        sent: z.infer<typeof sentSchema>[] = [];
      const child = Object.assign(new EventEmitter(), {
        pid: 17,
        stdin: new Writable({
          write(raw: Buffer, _encoding, callback) {
            expect(raw.readUInt32LE(0)).toBe(raw.length - 4);
            expect(sent.length).toBeLessThan(16);
            sent.push(sentSchema.parse(JSON.parse(raw.subarray(4).toString())));
            callback();
          },
        }),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const originalChild = child as unknown as ChildProcess;
      const context: SandboxNativeContext = {
        command,
        readScope: scope,
        workspaceRoot: workspace,
        cwd: workspace,
        mode: "read-only",
        tempDir: "C:/ram/temp",
        dataDirectory: "C:/ram/data",
        ownerId: "ram-owner",
        executionId: "ram-execution-" + launches.length,
        env: {},
        readOnlyRoots: [],
        missingReadOnlyRoots: [],
        writableRoots: [],
      };
      const launch = session.launch(context, {
        file: binary,
        env: {},
        assertCurrent: () => scope.assertCurrent(),
        close: () => undefined,
      });
      observer.bind(originalChild, { stdin: "pipe", framed: true, stop: () => session.stop() });
      const control = launch.start(originalChild, {
        authorize: async () => undefined,
        state: () => undefined,
        inputComplete: () => undefined,
        output: (channel, bytes) => observer.captureNative(channel, originalChild, bytes),
        fail: (cause) => nativeFailures.push(cause),
      });
      const frame = (message: unknown) =>
        child.stdout.write(
          encode({
            version: 1,
            ownerId: context.ownerId,
            executionId: context.executionId,
            seq: 1,
            message,
          }),
        );
      const value: Launch = {
        session,
        observer,
        control,
        sent,
        closed: false,
        async running() {
          frame({ type: "prepared" });
          await flush();
          expect(sent.at(-1)?.message.type).toBe("commit");
          frame({ type: "spawned", pid: 19 });
          frame({ type: "input-complete" });
        },
        complete() {
          frame({ type: "usage", bytes: 0 });
          frame({ type: "invocation-done", code: 0 });
        },
        async close(cleanup = false) {
          if (value.closed) return;
          if (
            cleanup &&
            !sent.some((item) => item.message.type === "finish" || item.message.type === "stop")
          )
            session.stop();
          expect(
            sent.some((item) => item.message.type === "finish" || item.message.type === "stop"),
          ).toBe(true);
          frame({ type: "target-exit", code: 0 });
          frame({
            type: "tree-settled",
            code: 0,
            active: 0,
            stopped: sent.some((item) => item.message.type === "stop"),
          });
          const pipes = [child.stdin, child.stdout, child.stderr];
          const closes = pipes.map((pipe) =>
            pipe.closed ? Promise.resolve() : once(pipe, "close"),
          );
          for (const pipe of pipes) if (!pipe.writableEnded) pipe.end();
          await Promise.all(closes);
          child.emit("close", 0, null);
          await control.drain();
          await observer.drain();
          control.assertTreeSettled();
          observer.assertSettled();
          value.closed = true;
          outcome.resolve({
            output: "",
            stdout: "",
            stderr: "",
            isError: false,
            timedOut: false,
            denied: false,
            assemblyFailure: false,
            exitCode: 0,
            outcome: "succeeded",
          });
        },
      };
      launches.push(value);
      for (const done of ready.splice(0)) done();
      return outcome.promise;
    },
  };
  const execution = new WindowsGitReadExecution({
    manager: () => manager as SandboxManager,
    workspaceRoot: workspace,
    dataDirectory: "C:/ram/data",
    budget,
    signal: signal.signal,
    guard: () => undefined,
  });
  const request = (): HuntGitReadRequest => ({
    executable: binary,
    root: workspace,
    args: ["--version"],
    prefix: [],
    env: { HOME: "C:/ram/home" },
    signal: signal.signal,
    guard: () => budget.assertCurrent(),
    progress: () => undefined,
    register: ports.denied,
    registerInvocation: () => undefined,
    getRemaining: () => budget.remainingBytes,
    consumeBytes: (bytes) => budget.consume(bytes),
    getDeadline: () => budget.deadline,
    recordProgressFailure: (cause) => {
      throw cause;
    },
  });
  const f = {
    execution,
    budget,
    signal,
    manager,
    launches,
    drain,
    originalFailure,
    run() {
      const pending = execution.run(request());
      runs.push(pending);
      void pending.catch(() => undefined);
      return pending;
    },
    async next(index: number) {
      while (launches.length <= index) await new Promise<void>((done) => ready.push(done));
      const value = launches[index];
      if (!value) throw new Error("Missing original RAM launch");
      return value;
    },
    holdResource() {
      heldResource = true;
      resourceClosed = false;
      void resource.promise.then(() => {
        resourceClosed = true;
      });
    },
    async releaseResource() {
      if (heldResource) {
        resource.resolve(undefined);
        await resource.promise;
      }
    },
    async cleanup() {
      await f.releaseResource();
      for (const value of launches) await value.close(true);
      await Promise.allSettled(runs);
      await execution.finish();
      expect(execution.hasActiveWork).toBe(false);
      expect(nativeFailures).toEqual([]);
      for (const value of launches) {
        expect(value.closed).toBe(true);
        value.observer.assertSettled();
        value.control.assertTreeSettled();
      }
    },
  };
  active.add(f);
  return f;
}
beforeEach(() => {
  ports.artifact.mockReturnValue({
    binary,
    assertCurrent: () => undefined,
    close: ports.artifactClose,
  });
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  vi.restoreAllMocks();
  const result = await Promise.allSettled([...active].map((f) => f.cleanup()));
  const failures = result.flatMap((item) =>
    item.status === "rejected" ? [item.reason as unknown] : [],
  );
  try {
    expect(ports.denied).not.toHaveBeenCalled();
    if (failures.length) throw new AggregateError(failures, "Original RAM handoff cleanup failed");
  } finally {
    active.clear();
    vi.unstubAllGlobals();
    for (const port of Object.values(ports)) port.mockReset();
  }
});
describe.skipIf(process.platform !== "win32")(
  "WIKI061 preparation to frozen reader handoff",
  () => {
    it("shares retirement, waits original IO, then admits a fresh session on the same budget and closes after cancellation", async () => {
      const f = fixture(),
        first = f.run(),
        a = await f.next(0);
      await a.running();
      a.complete();
      await expect(first).resolves.toMatchObject({ code: 0 });
      expect(() => f.manager.assertSettled()).toThrow(f.originalFailure);
      const retirement = f.execution.settlePreparation();
      expect(f.execution.settlePreparation()).toBe(retirement);
      expect(() => f.run()).toThrow("正在退休或退休失败");
      let retired = false;
      void retirement.then(() => {
        retired = true;
      });
      await flush();
      expect(a.sent.filter((item) => item.message.type === "finish")).toHaveLength(1);
      expect(retired).toBe(false);
      expect(ports.artifactClose).not.toHaveBeenCalled();
      expect(ports.fileClose).not.toHaveBeenCalled();
      await a.close();
      await retirement;
      expect(() => f.manager.assertSettled()).not.toThrow();
      const second = f.run(),
        b = await f.next(1);
      expect(b.session).not.toBe(a.session);
      expect(b.session.deadline).toBe(f.budget.deadline);
      expect(b.sent[0]?.seq).toBe(1);
      expect(ports.artifact).toHaveBeenCalledTimes(1);
      expect(ports.fileCreate).toHaveBeenCalledTimes(1);
      await b.running();
      b.complete();
      await second;
      const closing = f.execution.settlePreparation();
      const clock = vi.spyOn(Date, "now").mockReturnValue(f.budget.deadline);
      f.signal.abort(new Error("Original RAM owner cancelled after invocation"));
      await flush();
      await b.close();
      await closing;
      clock.mockRestore();
      expect(() => f.execution.assertCurrent()).toThrow();
      await f.execution.finish();
      expect(ports.artifactClose).toHaveBeenCalledTimes(1);
      expect(ports.fileClose).toHaveBeenCalledTimes(1);
    });
    it("retains the rejected original retirement and forbids new work, while finish joins then reobserves late resource closure", async () => {
      const f = fixture(),
        first = f.run(),
        a = await f.next(0);
      await a.running();
      a.complete();
      await first;
      f.holdResource();
      const retirement = f.execution.settlePreparation();
      void retirement.catch(() => undefined);
      await flush();
      await a.close();
      await expect(retirement).rejects.toBe(f.originalFailure);
      expect(f.execution.settlePreparation()).toBe(retirement);
      expect(() => f.run()).toThrow("正在退休或退休失败");
      expect(f.launches).toHaveLength(1);
      expect(ports.artifactClose).not.toHaveBeenCalled();
      expect(ports.fileClose).not.toHaveBeenCalled();
      await f.releaseResource();
      await f.execution.finish();
      expect(f.drain).toHaveBeenCalledTimes(2);
      expect(f.execution.hasActiveWork).toBe(false);
      expect(f.execution.settlePreparation()).toBe(retirement);
      await expect(retirement).rejects.toBe(f.originalFailure);
      expect(ports.artifactClose).toHaveBeenCalledTimes(1);
      expect(ports.fileClose).toHaveBeenCalledTimes(1);
    });
  },
);
