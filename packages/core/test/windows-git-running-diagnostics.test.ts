/** Actual diagnostic schema/serial controller; only child/stream events are RAM. No OS IO. */
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { SandboxNativeContext } from "../src/sandbox/native-launch.js";
import { WindowsGitReadScope } from "../src/sandbox/windows-git-read-scope.js";
import { WindowsGitSession } from "../src/sandbox/windows-git-session.js";
import {
  WindowsNativeFailure,
  windowsNativeFailureSchema,
  windowsNativeFailureSuffix,
} from "../src/sandbox/windows-native-failure.js";

const denied = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("External IO forbidden in running diagnostics RAM unit");
  }),
);
vi.mock("node:child_process", () => ({
  spawn: denied,
  spawnSync: denied,
  exec: denied,
  execSync: denied,
  execFile: denied,
  execFileSync: denied,
  fork: denied,
}));
vi.mock("node:fs/promises", () => ({
  open: denied,
  mkdir: denied,
  mkdtemp: denied,
  lstat: denied,
  realpath: denied,
  readFile: denied,
  writeFile: denied,
  opendir: denied,
  rmdir: denied,
  unlink: denied,
  rm: denied,
}));
afterEach(() => {
  expect(denied).not.toHaveBeenCalled();
  denied.mockClear();
  vi.unstubAllGlobals();
});

describe("WIKI061 finite running diagnostics", () => {
  it("accepts only actual finite wasm classes and canonical optional u32 offsets at completion", () => {
    const valid = [
      ["guest-start", "native_runtime_failed"],
      ["guest-stdout", "os-error-5"],
      ["guest-stderr", "budget_output_limit"],
      ["guest-completion", "native_runtime_failed"],
      ...["unreachable", "memory-out-of-bounds", "stack-overflow", "interrupt", "other"].flatMap(
        (kind) => [
          ["guest-completion", "wasm-" + kind],
          ["guest-completion", "wasm-" + kind + "-at-4294967295"],
        ],
      ),
    ];
    for (const [stage, code] of valid)
      expect(windowsNativeFailureSchema.safeParse({ type: "failure", stage, code }).success).toBe(
        true,
      );
    for (const [stage, code] of [
      ["guest-start", "wasm-unreachable"],
      ["guest-stdout", "wasm-other"],
      ["module-open", "wasm-interrupt"],
      ["broker-running", "wasm-stack-overflow"],
      ["guest-completion", "wasm-private-message"],
      ["guest-completion", "wasm-other-at-00"],
      ["guest-completion", "wasm-other-at--1"],
      ["guest-completion", "wasm-other-at-4294967296"],
      ["guest-completion", "wasm-other-at-1/path"],
      ["guest-completion", "wasm-other-at-1-at-2"],
    ])
      expect(windowsNativeFailureSchema.safeParse({ type: "failure", stage, code }).success).toBe(
        false,
      );
    expect(
      windowsNativeFailureSchema.safeParse({
        type: "failure",
        stage: "guest-completion",
        code: "wasm-unreachable",
        trace: "private",
      }).success,
    ).toBe(false);
  });

  it.skipIf(process.platform !== "win32")(
    "preserves the actual running failure and original unknown after all RAM pipes close",
    async () => {
      vi.stubGlobal("fetch", denied);
      const budget = new WorkspaceDiffGitBudget(),
        workspace = "C:/ram/workspace",
        binary = "C:/ram/install/git.exe";
      const session = new WindowsGitSession({
        deadline: budget.deadline,
        outputLimit: 64,
        drainOutput: async () => undefined,
      });
      const scope = new WindowsGitReadScope({
        executable: binary,
        cwd: workspace,
        environment: { HOME: "C:/ram/home", GIT_CONFIG_GLOBAL: "C:/ram/config/empty" },
        guard: () => budget.assertCurrent(),
        budget,
        bootstrap: {
          session,
          repositories: [
            { cwd: workspace, environment: {}, readRoots: [workspace], aliases: [], frozen: false },
          ],
          deadline: budget.deadline,
          outputLimit: 64,
        },
      });
      scope.prepare();
      const command = [binary, "diff"],
        invocation = session.invoke(
          scope,
          command,
          workspace,
          () => budget.assertCurrent(),
          budget.deadline,
        );
      const originalOutcome = invocation.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const sent: string[] = [],
        failures: Error[] = [];
      const child = Object.assign(new EventEmitter(), {
        pid: 17,
        stdin: new Writable({
          write(bytes: Buffer, _encoding, callback) {
            expect(bytes.readUInt32LE(0)).toBe(bytes.length - 4);
            const frame = JSON.parse(bytes.subarray(4).toString()) as { message: { type: string } };
            expect(sent.length).toBeLessThan(16);
            sent.push(frame.message.type);
            callback();
          },
        }),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const context: SandboxNativeContext = {
        command,
        readScope: scope,
        workspaceRoot: workspace,
        cwd: workspace,
        mode: "read-only",
        tempDir: "C:/ram/temp",
        dataDirectory: "C:/ram/data",
        ownerId: "ram-owner",
        executionId: "ram-execution",
        env: {},
        readOnlyRoots: [],
        missingReadOnlyRoots: [],
        writableRoots: [],
      };
      const launch = session.launch(context, {
        file: binary,
        env: {},
        assertCurrent: () => budget.assertCurrent(),
        close: () => undefined,
      });
      const state = vi.fn(),
        control = launch.start(child as unknown as ChildProcess, {
          authorize: async () => undefined,
          state,
          inputComplete: () => undefined,
          output: denied,
          fail: (cause) => failures.push(cause),
        });
      const frame = (message: unknown) => {
        const body = Buffer.from(
            JSON.stringify({
              version: 1,
              ownerId: context.ownerId,
              executionId: context.executionId,
              seq: 1,
              message,
            }),
          ),
          header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        child.stdout.write(Buffer.concat([header, body]));
      };
      let physicallyClosed = false;
      const close = async () => {
        if (physicallyClosed) return;
        session.stop();
        const pipes = [child.stdin, child.stdout, child.stderr],
          closes = pipes.map((pipe) => (pipe.closed ? Promise.resolve() : once(pipe, "close")));
        for (const pipe of pipes) if (!pipe.writableEnded) pipe.end();
        await Promise.all(closes);
        child.emit("close", 0, null);
        physicallyClosed = true;
      };
      try {
        frame({ type: "prepared" });
        for (let turn = 0; turn < 4; turn++) await new Promise<void>((done) => setImmediate(done));
        expect(sent).toContain("commit");
        frame({ type: "spawned", pid: 19 });
        frame({ type: "input-complete" });
        frame({ type: "failure", stage: "guest-completion", code: "wasm-unreachable-at-42" });
        const outcome = await originalOutcome;
        expect(outcome).toHaveProperty("error");
        const cause = "error" in outcome ? outcome.error : undefined;
        expect(cause).toBeInstanceOf(WindowsNativeFailure);
        expect(failures[0]).toBe(cause);
        const aggregate = new AggregateError(
          [new Error("other original RAM cause"), cause],
          "original aggregate",
        );
        expect(windowsNativeFailureSuffix(aggregate)).toBe(
          " [guest-completion/wasm-unreachable-at-42]",
        );
        await close();
        const failure: unknown = await control.drain().catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).cause).toBe(cause);
        expect(() => control.assertTreeSettled()).toThrow();
        expect(state.mock.calls.map((call) => call[0])).toEqual(["prepared", "spawned"]);
        expect(sent).toContain("stop");
      } finally {
        await close();
        await originalOutcome;
        // Original controller remains unknown; RAM physical closure never resets its cause.
        await control.drain().catch(() => undefined);
        scope.close();
      }
    },
  );
});
