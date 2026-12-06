import { beforeEach, expect, it, vi } from "vitest";
import type * as Privacy from "../src/runtime-privacy-win32.js";
import type * as GitReadScope from "../src/sandbox/windows-git-read-scope.js";

const ports = vi.hoisted(() => ({
  open: vi.fn(),
  isClosed: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("External execution is forbidden");
  }),
}));
vi.mock("../src/sandbox/windows-git-artifact.js", () => ({ openInstalledWindowsGit: ports.open }));
vi.mock("../src/runtime-privacy-win32.js", async (original) => ({
  ...(await original<typeof Privacy>()),
  isClosedWindowsPrivacyRejection: ports.isClosed,
}));
vi.mock("../src/sandbox/windows-git-read-scope.js", async (original) => ({
  ...(await original<typeof GitReadScope>()),
  isWindowsGitReadPlatform: () => true,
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

import { collectGitInfo } from "../src/ant/git-info.js";
import { GitReadError, openGitRead } from "../src/ant/git-read.js";
import { executeGitTool } from "../src/ant/git-tools.js";
import { WorkerExecutionRoot } from "../src/ant/worker-execution-root.js";
import { ToolReadFailure, ToolReadOwner } from "../src/ant/tool-read.js";
import { WindowsGitReadExecution } from "../src/ant/windows-git-read-execution.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import { LinuxNativeCloseError } from "../src/sandbox/linux-network-artifact.js";
import { WindowsGitArtifactUnavailable } from "../src/sandbox/windows-git-availability.js";

const context = {
  workspaceRoot: process.cwd(),
  sandbox: ports.denied,
  assertCurrent: () => undefined,
};
beforeEach(() => {
  ports.open.mockReset();
  ports.isClosed.mockReset();
  ports.denied.mockClear();
});

it("omits optional Git information only after a confirmed helper rejection", async () => {
  const rejection = new Error("original installation rejection");
  ports.open.mockImplementation(() => {
    throw rejection;
  });
  ports.isClosed.mockImplementation((value: unknown) => value === rejection);
  const notice = vi.fn();
  await expect(collectGitInfo(context, notice)).resolves.toBeUndefined();
  expect(notice).toHaveBeenCalledOnce();
  let explicit: unknown;
  try {
    openGitRead(context);
  } catch (error) {
    explicit = error;
  }
  expect(explicit).toBeInstanceOf(GitReadError);
  expect(explicit).toMatchObject({
    code: "sandbox",
    readFailure: { kind: "unavailable", cause: rejection },
  });
  const result = await executeGitTool("git_status", {}, context);
  expect(result).toMatchObject({
    isError: true,
    readFailure: { kind: "unavailable", cause: rejection },
  });
  expect(result.output).not.toContain("工作区干净");
  expect(ports.denied).not.toHaveBeenCalled();
});

it("preserves the original close confirmation and propagates unknown failures", async () => {
  const confirm = vi.fn();
  const close = new LinuxNativeCloseError([new Error("original close failed")], confirm);
  ports.isClosed.mockReturnValue(false);
  ports.open.mockImplementationOnce(() => {
    throw close;
  });
  let original: unknown;
  try {
    await collectGitInfo(context);
  } catch (error) {
    original = error;
  }
  expect(original).toBeInstanceOf(GitReadError);
  if (!(original instanceof GitReadError)) throw new Error("original read owner missing");
  expect(original.readFailure).toMatchObject({ kind: "unconfirmed", cause: close });
  await original.readFailure.confirmClose?.();
  expect(confirm).toHaveBeenCalledOnce();
  const unknown = new Error("unknown installation failure");
  ports.open.mockImplementationOnce(() => {
    throw unknown;
  });
  await expect(collectGitInfo(context)).rejects.toBe(unknown);
  expect(ports.denied).not.toHaveBeenCalled();
});

it("never reclassifies a guard failure as a helper installation rejection", () => {
  const guardError = new Error("original guard");
  ports.isClosed.mockReturnValue(true);
  expect(
    () =>
      new WindowsGitReadExecution({
        manager: ports.denied,
        workspaceRoot: context.workspaceRoot,
        budget: new WorkspaceDiffGitBudget(),
        guard: () => {
          throw guardError;
        },
      }),
  ).toThrow(guardError);
  expect(ports.open).not.toHaveBeenCalled();
  expect(ports.isClosed).not.toHaveBeenCalled();
});

it("transfers an unconfirmed original close to the worker read owner", async () => {
  const confirm = vi.fn();
  const close = new LinuxNativeCloseError([new Error("original close failed")], confirm);
  ports.isClosed.mockReturnValue(false);
  ports.open.mockImplementation(() => {
    throw close;
  });
  const resources = new ToolReadOwner();
  const worker = new WorkerExecutionRoot({ workspaceRoot: context.workspaceRoot }, "worker");
  const scope = {};
  await expect(
    worker.gitContext(scope, resources, undefined, "worker", () => undefined, ports.denied),
  ).rejects.toBeInstanceOf(ToolReadFailure);
  expect(resources.hasActiveWork).toBe(true);
  expect(() => resources.assertSettled(scope)).toThrow(ToolReadFailure);
  expect(await resources.drain()).toEqual([]);
  expect(confirm).toHaveBeenCalledOnce();
  expect(resources.hasActiveWork).toBe(false);
  expect(ports.denied).not.toHaveBeenCalled();
});

it.each(["missing", "location", "version"] as const)(
  "continues optional context only after confirmed helper refusal: %s",
  async (reason) => {
    const refusal = new WindowsGitArtifactUnavailable(reason);
    ports.open.mockImplementation(() => {
      throw refusal;
    });
    const notice = vi.fn();
    await expect(collectGitInfo(context, notice)).resolves.toBeUndefined();
    expect(notice).toHaveBeenCalledOnce();
    const result = await executeGitTool("git_status", {}, context);
    expect(result).toMatchObject({
      isError: true,
      readFailure: { kind: "unavailable", cause: refusal },
    });
    expect(result.output).toContain("Windows Git辅助组件不可用");
    expect(ports.denied).not.toHaveBeenCalled();
  },
);

it("does not reclassify an arbitrary missing path as a confirmed helper refusal", async () => {
  const original = Object.assign(new Error("unknown missing source"), { code: "ENOENT" });
  ports.open.mockImplementation(() => {
    throw original;
  });
  const notice = vi.fn();
  await expect(collectGitInfo(context, notice)).rejects.toBe(original);
  expect(notice).not.toHaveBeenCalled();
  expect(ports.denied).not.toHaveBeenCalled();
});

it("rechecks the original guard before treating a helper refusal as optional", () => {
  const guardError = new Error("original authority changed");
  const guard = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw guardError;
    });
  ports.open.mockImplementation(() => {
    throw new WindowsGitArtifactUnavailable("missing");
  });
  expect(
    () =>
      new WindowsGitReadExecution({
        manager: ports.denied,
        workspaceRoot: context.workspaceRoot,
        budget: new WorkspaceDiffGitBudget(),
        guard,
      }),
  ).toThrow(guardError);
  expect(guard).toHaveBeenCalledTimes(2);
  expect(ports.denied).not.toHaveBeenCalled();
});
