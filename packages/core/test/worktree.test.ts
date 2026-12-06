import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cleanupOrphanWorktrees,
  cleanupWorktree,
  mergeBack,
  prepareWorktree,
  worktreeRoot,
} from "../src/ant/worktree.js";
import type { HuntWorktree } from "../src/ant/worktree.js";

// The real compatibility module runs; every former IO route is replaced before import.
const io = vi.hoisted(() => {
  const calls: string[] = [];
  const deny = (name: string) => () => {
    calls.push(name);
    throw new Error("Legacy worktree must not dispatch IO: " + name);
  };
  const exportsFor = (names: readonly string[]) =>
    Object.fromEntries(names.map((name) => [name, deny(name)]));
  const promises = exportsFor([
    "access",
    "open",
    "readFile",
    "writeFile",
    "appendFile",
    "copyFile",
    "cp",
    "mkdir",
    "mkdtemp",
    "readdir",
    "stat",
    "lstat",
    "realpath",
    "rename",
    "rm",
    "rmdir",
    "unlink",
  ]);
  return {
    calls,
    promises,
    fs: {
      ...exportsFor([
        "accessSync",
        "existsSync",
        "openSync",
        "readFileSync",
        "writeFileSync",
        "appendFileSync",
        "copyFileSync",
        "cpSync",
        "mkdirSync",
        "mkdtempSync",
        "readdirSync",
        "statSync",
        "lstatSync",
        "realpathSync",
        "renameSync",
        "rmSync",
        "rmdirSync",
        "unlinkSync",
      ]),
      promises,
    },
    child: exportsFor([
      "exec",
      "execSync",
      "execFile",
      "execFileSync",
      "spawn",
      "spawnSync",
      "fork",
    ]),
  };
});
vi.mock("node:fs", () => io.fs);
vi.mock("node:fs/promises", () => io.promises);
vi.mock("node:child_process", () => io.child);

afterEach(() => {
  expect(io.calls).toEqual([]);
});

// These are data-only names: no repository, directory, or history is created or removed.
const dataDir = join("fixture", "data");
const artifact: HuntWorktree = Object.freeze({
  taskId: "retained-task",
  dir: join(dataDir, "worktrees", "retained-task"),
  baseSha: "a".repeat(40),
  rootWorkspace: join("fixture", "workspace"),
});

describe("DDD29 legacy worktree compatibility rejects unauthorized operations", () => {
  it("locates retained artifacts without creating or scanning a directory", () => {
    expect(worktreeRoot(dataDir)).toBe(join("fixture", "data", "worktrees"));
  });

  it("rejects preparation without the original authority and complete baseline", async () => {
    await expect(prepareWorktree(artifact.taskId, artifact.rootWorkspace, dataDir)).rejects.toThrow(
      /缺原执行权与完整基线.*围猎正式准备入口/,
    );
  });

  it("rejects merge without the issued candidate, action and approval, preserving the artifact", async () => {
    const original = { ...artifact };
    await expect(mergeBack(artifact)).rejects.toThrow(/缺原候选、动作与审批.*成果保留/);
    expect(artifact).toEqual(original);
  });

  it("rejects automatic artifact cleanup and directs the caller to retained task artifacts", async () => {
    const original = { ...artifact };
    await expect(cleanupWorktree(artifact)).rejects.toThrow(/禁止自动清理围猎成果.*原任务ID/);
    expect(artifact).toEqual(original);
  });

  it.each([artifact.rootWorkspace, undefined])(
    "rejects startup history cleanup with workspace %s",
    async (workspace) => {
      await expect(cleanupOrphanWorktrees(workspace, dataDir)).rejects.toThrow(
        /禁止启动时删除历史成果.*只读工件库存/,
      );
    },
  );
});
