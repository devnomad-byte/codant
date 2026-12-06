/** RAM-only admission/snapshot check; native dispatch and platform IO are replaced. */
import { afterEach, expect, it, vi } from "vitest";
import { executeSandboxed } from "../src/sandbox/execute.js";
import type { SandboxedExecOptions, SandboxedExecResult } from "../src/sandbox/execute.js";
import { LinuxReadScope } from "../src/sandbox/linux-read-scope.js";
import { MacosReadScope } from "../src/sandbox/macos-read-scope.js";
import { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import type { SandboxRuntimeExecution } from "../src/sandbox/sandbox-runtime.js";

const boundary = vi.hoisted(() => ({ dispatch: vi.fn(), resolve: vi.fn() }));
vi.mock("../src/sandbox/platform-launch.js", () => ({
  resolvePlatformArgv: boundary.resolve,
}));
vi.mock("../src/sandbox/sandbox-execution.js", () => ({
  runSandboxExecution: boundary.dispatch,
}));

const succeeded: SandboxedExecResult = {
  output: "",
  stdout: "",
  stderr: "",
  isError: false,
  timedOut: false,
  denied: false,
  assemblyFailure: false,
  exitCode: 0,
  outcome: "succeeded",
};
function options(platform: "linux" | "darwin", bytes: Buffer): SandboxedExecOptions {
  const Scope = platform === "linux" ? LinuxReadScope : MacosReadScope;
  return {
    platform,
    command: ["/ram/git", "check-ignore", "--stdin", "-z"],
    workspaceRoot: "/ram/workspace",
    tempRoot: "/ram/temp",
    mode: "read-only",
    gitReadInput: bytes,
    readScope: new Scope({
      roots: ["/ram/workspace"],
      executable: "/ram/git",
      environment: {},
      guard() {},
      deadline: Date.now() + 10_000,
    }),
    ownedProcess: new SandboxProcessOwner({
      assertCurrent() {},
      progress() {},
      async rawSink() {
        throw new Error("RAM admission unexpectedly received output");
      },
    }),
    // Only the admission layer runs; the RAM dispatch never reads/acquires this resource.
    resource: { directory: "/ram/resource" } as SandboxRuntimeExecution,
  };
}
afterEach(() => {
  boundary.dispatch.mockReset();
  boundary.resolve.mockReset();
});

it("copies finite NUL bytes before dispatch and preserves empty-input EOF intent on both Unix scopes", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    for (const original of [Buffer.from("one\0two\0"), Buffer.alloc(0)]) {
      const expected = Buffer.from(original),
        gate = Promise.withResolvers<undefined>();
      let accepted: SandboxedExecOptions | undefined;
      boundary.resolve.mockImplementation(() => {
        original.fill(120);
        return { kind: "ready", file: "/ram/helper", args: [] };
      });
      boundary.dispatch.mockImplementation(async (input: SandboxedExecOptions) => {
        accepted = input;
        await gate.promise;
        return succeeded;
      });
      const request = options(platform, original),
        pending = executeSandboxed(request);
      try {
        expect(accepted?.gitReadInput).toEqual(expected);
        expect(accepted?.gitReadInput).not.toBe(original);
        expect(accepted?.hookInput).toBeUndefined();
        expect(request.ownedProcess?.snapshot.childRecorded).toBe(false);
        expect(request.readScope?.hasActiveWork).toBe(false);
      } finally {
        gate.resolve(undefined);
        await pending;
      }
    }
  }
});

it("rejects mismatched or expanded input capabilities before platform resolution or dispatch", async () => {
  const invalid: Partial<SandboxedExecOptions>[] = [
    { platform: "win32" },
    { readScope: undefined },
    { mode: "workspace-write" },
    { command: "/ram/git check-ignore" },
    { ownedProcess: undefined },
    { proxyEnv: {} },
    { hookInput: { stdin: "metadata", event: "pre_tool_use", sessionId: "ram" } },
    { gitReadInput: Buffer.alloc(32 * 1024 * 1024 + 1) },
    { readScope: options("darwin", Buffer.alloc(0)).readScope },
  ];
  for (const change of invalid) {
    const request = { ...options("linux", Buffer.from("one\0")), ...change };
    await expect(executeSandboxed(request)).rejects.toThrow(
      "Invalid original Unix Git input capability",
    );
    expect(request.ownedProcess?.snapshot.childRecorded).not.toBe(true);
    expect(request.readScope?.hasActiveWork).not.toBe(true);
  }
  expect(boundary.resolve).not.toHaveBeenCalled();
  expect(boundary.dispatch).not.toHaveBeenCalled();
});
