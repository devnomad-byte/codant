/** Actual read port/controller and ignore decoder; artifact, storage, Manager and helper IO are RAM. */
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HuntGitIgnore } from "../src/ant/hunt-git-ignore.js";
import { runHuntGitProcess } from "../src/ant/hunt-git-process.js";
import type { HuntGitInvocationOwner, HuntGitReadRequest } from "../src/ant/hunt-git-process.js";
import { WindowsGitReadExecution } from "../src/ant/windows-git-read-execution.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";
import type { SandboxManager } from "../src/sandbox/manager.js";
import type { SandboxNativeContext } from "../src/sandbox/native-launch.js";
import { WindowsGitReadScope } from "../src/sandbox/windows-git-read-scope.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in read-port RAM unit");
  }),
  artifact: vi.fn(),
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
      this.hasActiveWork = false;
    }
  },
}));
const binary = resolve("C:/ram/install/git.exe"),
  workspace = resolve("C:/ram/workspace");
const fixtures: { close: () => Promise<void> }[] = [];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const flush = async () => {
  for (let n = 0; n < 6; n++) await new Promise<void>((done) => setImmediate(done));
};
beforeEach(() => {
  vi.stubGlobal("fetch", ports.denied);
  ports.artifact.mockReturnValue({ binary, assertCurrent() {}, close() {} });
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const fixture of fixtures) {
      try {
        await fixture.close();
      } catch (cause) {
        failures.push(cause);
      }
    }
    expect(ports.denied).not.toHaveBeenCalled();
    if (failures.length !== 0)
      throw new AggregateError(failures, "Original RAM owners failed to close");
  } finally {
    fixtures.length = 0;
    ports.denied.mockClear();
    vi.unstubAllGlobals();
  }
});

/** Real Scope/Session/ProcessOwner driven by one finite RAM helper, no native execution. */
function preparation() {
  const budget = new WorkspaceDiffGitBudget(),
    gate = Promise.withResolvers<undefined>();
  const entered = Promise.withResolvers<undefined>(),
    done = Promise.withResolvers<SandboxedExecResult>();
  const invocations: HuntGitInvocationOwner[] = [],
    callbacks: Buffer[] = [];
  const stdout = Buffer.alloc(70 * 1024, 97),
    stderr = Buffer.from("err");
  const operations: Promise<unknown>[] = [];
  let physicalClosed = true,
    diagnosticBytes = 64 * 1024,
    consumed = 0;
  let closeNative: (() => Promise<void>) | undefined;
  const manager: Pick<SandboxManager, keyof SandboxManager> = {
    workspaceRoot: workspace,
    tempRoot: resolve("C:/ram/temp"),
    availability: ports.denied,
    dispose: ports.denied,
    assertSettled() {
      if (!physicalClosed) throw new Error("RAM helper is still open");
    },
    async drain() {
      this.assertSettled();
    },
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
      physicalClosed = false;
      const context: SandboxNativeContext = {
        command,
        readScope: scope,
        workspaceRoot: workspace,
        cwd: workspace,
        mode: "read-only",
        tempDir: resolve("C:/ram/temp"),
        dataDirectory: resolve("C:/ram/data"),
        ownerId: "ram-owner",
        executionId: "ram-execution",
        env: {},
        readOnlyRoots: [],
        missingReadOnlyRoots: [],
        writableRoots: [],
      };
      let seq = 1,
        closing = false;
      const frame = (message: unknown) => {
        const body = Buffer.from(
          JSON.stringify({
            version: 1,
            ownerId: context.ownerId,
            executionId: context.executionId,
            seq,
            message,
          }),
        );
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        child.stdout.write(Buffer.concat([header, body]));
      };
      const child = Object.assign(new EventEmitter(), {
        pid: 17,
        stdin: new Writable({
          write(bytes: Buffer, _encoding, callback) {
            expect(bytes.readUInt32LE(0)).toBe(bytes.length - 4);
            const wire = JSON.parse(bytes.subarray(4).toString()) as {
              seq: number;
              message: { type: string };
            };
            seq = wire.seq;
            callback();
            if (wire.message.type === "prepare") queueMicrotask(() => frame({ type: "prepared" }));
            if (wire.message.type === "commit")
              queueMicrotask(() => {
                frame({ type: "spawned", pid: 19 });
                frame({ type: "input-complete" });
                for (let offset = 0; offset < stdout.length; offset += 16 * 1024)
                  frame({
                    type: "output",
                    stream: "stdout",
                    data: stdout.subarray(offset, offset + 16 * 1024).toString("base64"),
                  });
                frame({ type: "output", stream: "stderr", data: stderr.toString("base64") });
                frame({ type: "usage", bytes: stdout.length + stderr.length });
                frame({ type: "invocation-done", code: 0 });
              });
            if (wire.message.type === "finish" || wire.message.type === "stop")
              queueMicrotask(() => {
                void closeNative?.().then(() => undefined, done.reject);
              });
          },
        }),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const originalChild = child as unknown as ChildProcess;
      observer.bind(originalChild, { stdin: "pipe", framed: true, stop: () => session.stop() });
      const launch = session.launch(context, {
        file: binary,
        env: {},
        assertCurrent: () => scope.assertCurrent(),
        close() {},
      });
      const control = launch.start(originalChild, {
        authorize: async () => undefined,
        state() {},
        inputComplete() {},
        output: (channel, bytes) => observer.captureNative(channel, originalChild, bytes),
        fail: (cause) => done.reject(cause),
      });
      closeNative = async () => {
        if (closing) return done.promise.then(() => undefined);
        closing = true;
        frame({ type: "target-exit", code: 0 });
        frame({ type: "tree-settled", code: 0, active: 0, stopped: false });
        const pipes = [child.stdin, child.stdout, child.stderr],
          closes = pipes.map((pipe) => (pipe.closed ? Promise.resolve() : once(pipe, "close")));
        for (const pipe of pipes) if (!pipe.writableEnded) pipe.end();
        await Promise.all(closes);
        child.emit("close", 0, null);
        physicalClosed = true;
        await control.drain();
        await observer.drain();
        control.assertTreeSettled();
        observer.assertSettled();
        done.resolve({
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
      };
      return done.promise;
    },
  };
  const port = new WindowsGitReadExecution({
    manager: () => manager as SandboxManager,
    workspaceRoot: workspace,
    budget,
    guard: () => budget.assertCurrent(),
  });
  const request: HuntGitReadRequest = {
    executable: binary,
    root: workspace,
    args: ["ls-files", "-z"],
    prefix: [],
    env: { HOME: resolve("C:/ram/home") },
    signal: new AbortController().signal,
    guard: () => budget.assertCurrent(),
    progress() {},
    register: ports.denied,
    registerInvocation: (owner) => invocations.push(owner),
    getRemaining: () => diagnosticBytes,
    consumeBytes(bytes) {
      consumed += bytes;
      diagnosticBytes -= bytes;
      budget.consume(bytes);
    },
    getDeadline: () => budget.deadline,
    recordProgressFailure: ports.denied,
    configInput: { bytes: Buffer.alloc(0), checkCwd: async () => undefined },
    rawConfigOutput: true,
    accept: async (raw) => {
      callbacks.push(Buffer.from(raw));
      budget.consume(raw.length);
      entered.resolve(undefined);
      await gate.promise;
    },
  };
  const fixture = {
    port,
    budget,
    request,
    invocations,
    gate,
    entered: entered.promise,
    stdout,
    stderr,
    callbacks,
    consumed: () => consumed,
    send() {
      const result = runHuntGitProcess({ ...request, readExecution: port });
      operations.push(result);
      void result.catch(() => undefined);
      return result;
    },
    async close() {
      gate.resolve(undefined);
      await Promise.allSettled(operations);
      await port.finish();
      expect(physicalClosed).toBe(true);
      expect(port.hasActiveWork).toBe(false);
    },
  };
  fixtures.push(fixture);
  return fixture;
}

describe("WorkspaceDiff original readonly port", () => {
  it.skipIf(process.platform !== "win32")(
    "waits for actual accept before invocation completion and charges stdout/stderr once",
    async () => {
      const fixture = preparation(),
        result = fixture.send();
      let settled = false;
      void result.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await Promise.race([
        fixture.entered,
        result.then(() => {
          throw new Error("Original invocation ended before its stdout consumer entered");
        }),
      ]);
      await flush();
      expect(settled).toBe(false);
      expect(fixture.invocations).toHaveLength(1);
      expect(fixture.invocations[0]?.completed).toBe(false);
      fixture.gate.resolve(undefined);
      const output = await result;
      expect(fixture.invocations[0]?.completed).toBe(true);
      expect(output.stdoutBytes.length).toBe(0);
      expect(output.stderrBytes).toEqual(fixture.stderr);
      expect(Buffer.concat(fixture.callbacks)).toEqual(fixture.stdout);
      expect(fixture.consumed()).toBe(fixture.stderr.length);
      expect(fixture.budget.remainingBytes).toBe(
        4 * 1024 * 1024 - fixture.stdout.length - fixture.stderr.length,
      );
    },
  );

  it("keeps ordered four-field proof across byte-split batches and uses each batch's matched count", async () => {
    const inputs: Buffer[] = [],
      outputs: Buffer[] = [];
    const paths = Array.from({ length: 20 }, (_, index) => String(index) + "a".repeat(3990));
    const driver = new HuntGitIgnore({
      guard() {},
      checkCwd: async () => undefined,
      consumeMetadata() {},
      run: ports.denied,
      runBatch: async (input, accept) => {
        expect(input.length).toBeLessThanOrEqual(64 * 1024);
        inputs.push(Buffer.from(input));
        const tokens = input.toString().split("\0").slice(0, -1);
        expect(tokens.length).toBeLessThanOrEqual(1024);
        const matched = inputs.length === 1;
        const output = Buffer.concat(
          tokens.map((token, index) =>
            Buffer.from(
              matched
                ? ".gitignore\0" + "1\0" + (index % 2 === 0 ? "!keep\0" : "*.txt\0") + token + "\0"
                : "\0\0\0" + token + "\0",
            ),
          ),
        );
        outputs.push(output);
        for (let offset = 0; offset < output.length; offset += 3071)
          await accept(output.subarray(offset, offset + 3071));
        return { code: matched ? 0 : 1 };
      },
    });
    const proof = await driver.capture(async (query) => {
      const first = await query(paths);
      expect(first).toHaveLength(20);
      expect(first[0]?.matched).toBe(true);
      expect(first[0]?.ignored).toBe(false);
      expect(first.at(-1)?.matched).toBe(false);
      expect((await query(["extra.txt"]))[0]?.matched).toBe(false);
    });
    driver.assertClosed();
    expect(inputs.length).toBe(3);
    expect(proof.requested).toBe(21);
    expect(proof.received).toBe(21);
    expect(proof.matched).toBe(16);
    expect(proof.inputBytes).toBe(Buffer.concat(inputs).length);
    expect(proof.inputSHA256).toBe(hash(Buffer.concat(inputs)));
    expect(proof.outputBytes).toBe(Buffer.concat(outputs).length);
    expect(proof.outputSHA256).toBe(hash(Buffer.concat(outputs)));
  });

  it("rejects incomplete or contradictory readonly batch responses without waiting for unreturned answers", async () => {
    for (const incomplete of [false, true]) {
      const driver = new HuntGitIgnore({
        guard() {},
        checkCwd: async () => undefined,
        consumeMetadata() {},
        run: ports.denied,
        runBatch: async (input, accept) => {
          if (!incomplete) await accept(Buffer.concat([Buffer.from("\0\0\0"), input]));
          return { code: 0 };
        },
      });
      let original: unknown;
      try {
        await driver.capture((query) => query(["one.txt"]).then(() => undefined));
      } catch (cause) {
        original = cause;
      }
      expect(original).toBeInstanceOf(Error);
      let retained: unknown;
      try {
        driver.assertClosed();
      } catch (cause) {
        retained = cause;
      }
      expect(retained).toBe(original);
    }
  });
});
