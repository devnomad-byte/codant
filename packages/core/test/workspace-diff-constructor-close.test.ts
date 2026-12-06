/** Original Source and read owner; Snapshot and constructor failure are in-memory ports. */
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";

const ports = vi.hoisted(() => ({
  failure: undefined as unknown,
  snapshotClose: vi.fn(async () => {}),
  denied: vi.fn((): never => {
    throw new Error("External IO is forbidden in this fixture");
  }),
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
vi.mock("../src/ant/hunt-snapshot.js", () => ({
  HuntSnapshot: class {
    assertPhysicalSettled(): void {}
    finish = ports.snapshotClose;
  },
}));
vi.mock("../src/ant/workspace-diff-execution.js", () => ({
  WorkspaceDiffExecution: function WorkspaceDiffExecution(): never {
    throw ports.failure;
  },
}));

import { GitReadError } from "../src/ant/git-read-error.js";
import { ToolReadFailure, ToolReadOwner } from "../src/ant/tool-read.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import { WorkspaceDiffSource } from "../src/ant/workspace-diff-source.js";
import { LinuxNativeCloseError } from "../src/sandbox/linux-network-artifact.js";

it("retains the original unconfirmed helper close when diff execution construction fails", async () => {
  const confirm = vi.fn().mockImplementationOnce(() => {
    throw new Error("fixture original close still unknown");
  });
  const original = new LinuxNativeCloseError([new Error("fixture close failed")], confirm);
  const originalCallback = vi.fn(async () => original.confirmClose());
  const failure = new GitReadError("close", {
    kind: "unconfirmed",
    cause: original,
    confirmClose: originalCallback,
  });
  ports.failure = failure;
  ports.snapshotClose.mockClear();
  ports.denied.mockClear();
  const owner = new ToolReadOwner(),
    scope = {},
    otherScope = {};
  const source = new WorkspaceDiffSource({
    manager: {},
    dataDirectory: resolve("ram-data"),
    workspaceRoot: resolve("ram-workspace"),
    capture: { sourceSnapshotDirectory: async () => resolve("ram-capture") },
    budget: new WorkspaceDiffGitBudget(),
    readOwner: owner,
    scope,
    signal: new AbortController().signal,
    excludedRoots: [],
    assertCurrent() {},
  } as unknown as ConstructorParameters<typeof WorkspaceDiffSource>[0]);

  const preparing = source.prepare();
  expect(source.prepare()).toBe(preparing);
  let observed: unknown;
  try {
    await preparing;
  } catch (error) {
    observed = error;
  }
  expect(observed).toBeInstanceOf(ToolReadFailure);
  expect(observed).toMatchObject({ cause: original, confirmClose: originalCallback });
  expect(owner.hasActiveWork).toBe(true);
  expect(() => owner.assertSettled(scope)).toThrow(ToolReadFailure);
  expect(() => owner.assertSettled(otherScope)).not.toThrow();
  await source.close();
  expect(ports.snapshotClose).toHaveBeenCalledOnce();
  expect(owner.hasActiveWork).toBe(true);
  await expect(owner.confirm(scope, originalCallback)).rejects.toThrow("原读取关闭确认仍未完成");
  expect(owner.hasActiveWork).toBe(true);
  expect(() => owner.assertSettled(scope)).toThrow(ToolReadFailure);
  await owner.confirm(scope, originalCallback);
  expect(originalCallback).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(owner.hasActiveWork).toBe(false);
  expect(ports.denied).not.toHaveBeenCalled();
});

it("does not register a definite unavailable helper as an unknown close", async () => {
  const failure = new GitReadError("sandbox", {
    kind: "unavailable",
    cause: new Error("fixture helper unavailable"),
  });
  ports.failure = failure;
  ports.snapshotClose.mockClear();
  ports.denied.mockClear();
  const owner = new ToolReadOwner();
  const source = new WorkspaceDiffSource({
    manager: {},
    dataDirectory: resolve("ram-data"),
    workspaceRoot: resolve("ram-workspace"),
    capture: { sourceSnapshotDirectory: async () => resolve("ram-capture") },
    budget: new WorkspaceDiffGitBudget(),
    readOwner: owner,
    scope: {},
    signal: new AbortController().signal,
    excludedRoots: [],
    assertCurrent() {},
  } as unknown as ConstructorParameters<typeof WorkspaceDiffSource>[0]);
  await expect(source.prepare()).rejects.toBe(failure);
  expect(owner.hasActiveWork).toBe(false);
  await source.close();
  expect(ports.snapshotClose).toHaveBeenCalledOnce();
  expect(ports.denied).not.toHaveBeenCalled();
});
