import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import { filesystemPathKey } from "../platform.js";
import { assertGitReadOptions } from "./git-read-error.js";
import { contains } from "./read-boundary.js";
import type { GitReadOperation, GitReadOutput } from "./git-read.js";

/** Git protocol metadata only; never hide a child failure inside a non-repository result. */
export function gitSucceeded(result: GitReadOutput): string {
  if (result.exitCode !== 0) {
    assertGitReadOptions(result.exitCode, result.stderr);
    if (/not a git repository/.test(result.stderr)) throw new Error("当前目录不在Git工作仓库内");
    throw new Error("Git命令未成功完成，退出码" + String(result.exitCode));
  }
  return result.stdout;
}

export async function gitRepositoryRoot(op: GitReadOperation): Promise<string> {
  op.assertCurrent();
  const root = gitSucceeded(await op.read({ kind: "root" }));
  const prefix = gitSucceeded(await op.read({ kind: "prefix" }));
  if (!root.endsWith("\n") || !prefix.endsWith("\n")) throw new Error("Git仓库路径元数据不完整");
  const repository = root.slice(0, -1),
    inside = prefix.slice(0, -1);
  if (
    !isAbsolute(repository) ||
    isAbsolute(inside) ||
    repository.includes("\0") ||
    inside.includes("\0")
  )
    throw new Error("Git仓库路径元数据无效");
  const realRepository = await realpath(repository);
  op.assertCurrent();
  const selected = await realpath(resolve(realRepository, inside));
  op.assertCurrent();
  if (
    !contains(realRepository, op.boundary.realRoot, true) ||
    filesystemPathKey(selected) !== filesystemPathKey(op.boundary.realRoot)
  )
    throw new Error("Git仓库与原选定工作区不匹配");
  return realRepository;
}

export function gitWorkspacePath(op: GitReadOperation, repository: string, path: string): string {
  if (
    path === "" ||
    isAbsolute(path) ||
    path.includes("\0") ||
    !contains(repository, resolve(repository, path), false)
  )
    throw new Error("Git仓库文件路径无效");
  return relative(op.boundary.realRoot, resolve(repository, path));
}

/** Deleted paths require a real existing ancestor; a broken link never grants permission. */
export async function gitPathAllowed(op: GitReadOperation, path: string): Promise<boolean> {
  op.assertCurrent();
  if (path === "" || path.includes("\0") || Buffer.byteLength(path) > 4096 || isAbsolute(path))
    return false;
  const absolute = resolve(op.boundary.logicalRoot, path);
  if (!contains(op.boundary.logicalRoot, absolute, false)) return false;
  let probe = absolute;
  while (contains(op.boundary.logicalRoot, probe, true)) {
    op.assertCurrent();
    try {
      const stat = await lstat(probe);
      op.assertCurrent();
      if (probe !== absolute && !stat.isDirectory()) return false;
      // If an existing link cannot be resolved, do not treat it as a deleted file.
      const real = await realpath(probe);
      op.assertCurrent();
      return contains(op.boundary.realRoot, real, true);
    } catch (error) {
      op.assertCurrent();
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EACCES" || code === "EPERM") return false;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      // Resolve failures of existing objects do not authorize an ancestor fallback.
      try {
        await lstat(probe);
        op.assertCurrent();
        return false;
      } catch (missing) {
        op.assertCurrent();
        const missingCode = (missing as NodeJS.ErrnoException | undefined)?.code;
        if (missingCode !== "ENOENT" && missingCode !== "ENOTDIR") throw missing;
      }
      if (probe === op.boundary.logicalRoot) return false;
      probe = dirname(probe);
    }
  }
  return false;
}
