import { createSandboxLifecycleFixture } from "./fixtures/sandbox-lifecycle.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeSandboxed, resolvePlatformArgv } from "../src/sandbox/execute.js";
import { buildBwrapArgs } from "../src/sandbox/linux-sandbox.js";
import { buildSeatbeltCommandArgs } from "../src/sandbox/macos-sandbox.js";
import type { SandboxLifecycleFixture } from "./fixtures/sandbox-lifecycle.js";
import type { SandboxedExecOptions } from "../src/sandbox/execute.js";

const hookInput = { stdin: '{"fixture":true}', event: "pre_tool_use", sessionId: "test" };
let f: SandboxLifecycleFixture;
let options: SandboxedExecOptions & { hookInput: typeof hookInput };
beforeEach(() => {
  f = createSandboxLifecycleFixture();
  options = { ...f.options, hookInput: { ...hookInput } };
});
afterEach(async () => {
  await f.cleanup();
  vi.useRealTimers();
});

it("refuses unsupported Windows isolation and preserves available argv boundaries", () => {
  for (const platform of ["win32", "linux", "darwin"] as const)
    expect(
      resolvePlatformArgv({ ...options, platform, workspaceRoot: f.missingWorkspace }),
    ).toMatchObject({
      kind: "unavailable",
      reason: "metadata-isolation-unavailable",
    });
  const command = options.command as readonly string[];
  const linux = buildBwrapArgs({ command, mode: "read-only", networkMode: "deny" });
  expect(linux).toContain("--unshare-net");
  expect(linux.slice(-3)).toEqual(options.command);
  const mac = buildSeatbeltCommandArgs({ policy: "(version 1)", params: [] }, command);
  expect(mac.slice(-3)).toEqual(options.command);
  const shell = buildBwrapArgs({ command: ["/bin/sh", "-c", "echo fixture"], mode: "read-only" });
  expect(shell.slice(-3)).toEqual(["/bin/sh", "-c", "echo fixture"]);
  expect(f.spawn).not.toHaveBeenCalled();
});

it("passes bounded stdin with a minimal environment and reports independent raw streams", async () => {
  vi.stubEnv("CODANT_FIXTURE_SECRET", "fixture-only-secret");
  vi.stubEnv("NODE_OPTIONS", "fixture-not-a-real-option");
  expect(
    resolvePlatformArgv({
      ...options,
      proxyEnv: {
        HTTP_PROXY: "http://127.0.0.1:1",
        NODE_OPTIONS: "untrusted",
        CODEANT_HOOK_EVENT: "wrong",
      },
    }),
  ).toMatchObject({ kind: "unavailable", reason: "network-isolation-unavailable" });
  const operation = f.own(executeSandboxed(options));
  await f.start();
  const spawnOptions = f.spawn.mock.calls[0]?.[2] as {
    env: NodeJS.ProcessEnv;
    stdio: string[];
  };
  expect(spawnOptions.stdio[0]).toBe("pipe");
  expect(spawnOptions.env["CODANT_FIXTURE_SECRET"]).toBeUndefined();
  expect(spawnOptions.env["NODE_OPTIONS"]).toBeUndefined();
  expect(spawnOptions.env["HTTP_PROXY"]).toBeUndefined();
  expect(spawnOptions.env["CODEANT_HOOK_EVENT"]).toBe("pre_tool_use");
  expect(f.input.end).toHaveBeenCalledWith(
    Buffer.from(options.hookInput.stdin),
    expect.any(Function),
  );
  f.child.stdout.write("literal [stderr] in stdout");
  f.child.stderr.write("actual diagnostic");
  f.finish(0);
  await expect(operation).resolves.toMatchObject({
    stdout: "literal [stderr] in stdout",
    stderr: "actual diagnostic",
    outcome: "succeeded",
  });
});

it.each([
  { command: [] },
  { command: ["fixture", "bad\u0000argument"] },
  { hookInput: { ...hookInput, stdin: "x".repeat(65537) } },
  { hookInput: { ...hookInput, stdin: "蚁".repeat(22000) } },
  { hookInput: { ...hookInput, stdin: "literal\u0000input" } },
])("rejects invalid execution input before dispatch", async (invalid) => {
  await expect(executeSandboxed({ ...options, ...invalid })).rejects.toThrow();
  expect(f.spawn.mock.calls.length).toBe(0);
});

it.each(["stdin", "stdout", "stderr"] as const)(
  "keeps ownership after %s errors until actual child close",
  async (stream) => {
    const operation = f.own(executeSandboxed(options));
    await f.start();
    let settled = false;
    void operation.then(() => {
      settled = true;
    });
    (stream === "stdin" ? f.input : f.child[stream]).emit(
      "error",
      new Error("fixture pipe failure"),
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(f.controlWrites).toContain(`STOP ${f.resource.executionId}\n`);
    expect(f.child.kill).not.toHaveBeenCalled();
    f.finish(0, { tree: false });
    await expect(operation).resolves.toHaveProperty("outcome", "unknown");
  },
);

it("does not report successful input when the process closes before its write completes", async () => {
  f.input.end.mockImplementation(() => f.input);
  const operation = f.own(executeSandboxed(options));
  await f.start();
  f.finish(0);
  await expect(operation).resolves.toHaveProperty("outcome", "unknown");
});

it("bounds each retained raw stream even when a single incoming chunk is large", async () => {
  const operation = f.own(executeSandboxed({ ...options, maxOutputBytes: 8 }));
  await f.start();
  f.child.stdout.write("a".repeat(10000));
  f.child.stderr.write("b".repeat(10000));
  f.finish(2);
  await expect(operation).resolves.toMatchObject({
    stdout: "a".repeat(8),
    stderr: "b".repeat(8),
    exitCode: 2,
    outcome: "failed",
  });
});

it.each(["throw", "callback", "close"])(
  "waits for real close when stdin fails by %s",
  async (failure) => {
    let callback: ((cause?: Error | null) => void) | undefined;
    if (failure === "throw") vi.useFakeTimers();
    f.input.end.mockImplementation((_input, done) => {
      if (failure === "throw") throw new Error("fixture synchronous write error");
      callback = done;
      return f.input;
    });
    const operation = f.own(executeSandboxed(options));
    await f.start(failure === "throw" ? { target: false } : {});
    if (failure === "callback") callback?.(new Error("fixture callback error"));
    if (failure === "close") f.input.destroy();
    let settled = false;
    void operation.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    f.finish(0, { tree: failure !== "throw" });
    if (failure === "throw") await vi.advanceTimersByTimeAsync(5000);
    await expect(operation).resolves.toHaveProperty("outcome", "unknown");
    expect(() => f.input.emit("error", new Error("late fixture error"))).not.toThrow();
  },
);

it("snapshots argv and input before the final guard can mutate caller-owned objects", async () => {
  const command = ["fixture.exe", ""];
  const hookInput = { ...options.hookInput };
  const operation = f.own(
    executeSandboxed({
      ...options,
      command,
      hookInput,
      beforeSpawn: () => {
        command[1] = "changed";
        hookInput.stdin = "changed";
      },
    }),
  );
  await f.start();
  expect((f.spawn.mock.calls[0]?.[1] as string[]).slice(-2)).toEqual(["fixture.exe", ""]);
  expect(f.input.end.mock.calls[0]?.[0]).toEqual(Buffer.from(options.hookInput.stdin));
  f.finish(0);
  await expect(operation).resolves.toHaveProperty("outcome", "succeeded");
});

it.each([
  { kind: "valid", bytes: Buffer.from("蚁蚁蚁"), max: 8, expected: "蚁蚁", stderr: true },
  { kind: "invalid", bytes: Buffer.alloc(20, 255), max: 8, expected: "��", stderr: true },
  {
    kind: "invalid without raw truncation",
    bytes: Buffer.from([255, 255]),
    max: 4,
    expected: "�",
    stderr: false,
  },
  { kind: "zero budget", bytes: Buffer.from("蚁"), max: 0, expected: "", stderr: true },
])(
  "bounds decoded UTF-8 streams at a byte boundary: $kind",
  async ({ bytes, max, expected, stderr }) => {
    const operation = f.own(executeSandboxed({ ...options, maxOutputBytes: max }));
    await f.start();
    f.child.stdout.write(bytes);
    if (stderr) f.child.stderr.write(bytes);
    f.finish(0);
    const result = await operation;
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(max);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(max);
    expect(result.stdout).toBe(expected);
    expect(result.stderr).toBe(stderr ? expected : "");
    expect(result.outcome).toBe("succeeded");
    expect(f.resource.confirmed).toBe(true);
    if (!stderr) expect(result.output).toBe("…");
  },
);
