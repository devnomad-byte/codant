import { beforeEach, expect, it, vi } from "vitest";
import { executeBash } from "../src/ant/exec-tools.js";
import type { SandboxManager } from "../src/sandbox/manager.js";
import { BusStorageError } from "../src/bus/command-draft.js";

const calls = vi.hoisted(() => ({
  exec: vi.fn(
    (_command: unknown, _options: unknown, callback: (error: null, output: unknown) => void) =>
      callback(null, { stdout: "fixture", stderr: "" }),
  ),
}));
vi.mock("node:child_process", () => calls); // The legacy fallback cannot start a real process.
beforeEach(() => {
  calls.exec.mockClear();
});

it("fails closed without a sandbox instead of taking the legacy host exec path", async () => {
  const result = await executeBash({ command: "echo fixture" }, "fixture");
  expect(calls.exec).not.toHaveBeenCalled();
  expect(result).toMatchObject({ isError: true, outcome: "failed" });
  expect(result.output).toContain("沙箱");
});

it.each([null, undefined, [], {}, { command: "" }].map((args) => ({ args })))(
  "rejects invalid input without launching a process: $args",
  async ({ args }) => {
    expect(await executeBash(args, "fixture")).toMatchObject({ isError: true, outcome: "failed" });
    expect(calls.exec).not.toHaveBeenCalled();
  },
);

it.each(["succeeded", "failed", "unknown"] as const)(
  "preserves sandbox outcome %s and the actual cancellation/guard options",
  async (outcome) => {
    const controller = new AbortController(),
      beforeSpawn = vi.fn();
    const execute = vi.fn(async () => ({
      output: "fixture output",
      isError: outcome !== "succeeded",
      outcome,
    }));
    const sandbox = { execute } as unknown as SandboxManager;
    const result = await executeBash({ command: "echo fixture" }, "fixture", {
      sandbox,
      signal: controller.signal,
      beforeSpawn,
    });
    expect(result).toMatchObject({
      output: "fixture output",
      isError: outcome !== "succeeded",
      outcome,
    });
    expect(execute).toHaveBeenCalledWith(
      "echo fixture",
      expect.objectContaining({
        cwd: "fixture",
        mode: "workspace-write",
        signal: controller.signal,
        beforeSpawn,
      }),
    );
  },
);

it("preserves the exact guard storage failure and never dispatches pre-aborted work", async () => {
  const cause = new BusStorageError(new Error("fixture storage"));
  const execute = vi.fn(async () => {
    throw cause;
  });
  const sandbox = { execute } as unknown as SandboxManager;
  await expect(executeBash({ command: "echo fixture" }, "fixture", { sandbox })).rejects.toBe(
    cause,
  );
  execute.mockClear();
  const controller = new AbortController();
  controller.abort(cause);
  await expect(
    executeBash({ command: "echo fixture" }, "fixture", { sandbox, signal: controller.signal }),
  ).rejects.toBe(cause);
  expect(execute).not.toHaveBeenCalled();
});
