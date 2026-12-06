import type { BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

/** Authorization keys retain POSIX case; Windows paths use one comparison spelling. */
export function filesystemPathKey(path: string): string {
  const normalized = path.replaceAll(sep, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Equate only the drive letter of a Windows absolute local path. */
export function normalizeLocalDriveLetter(path: string): string {
  return process.platform === "win32"
    ? path.replace(/^[A-Z](?=:\\)/u, (drive) => drive.toLowerCase())
    : path;
}

/** 数据根目录（DDD29 A/F：worktree+任务事实落盘处；与 runtimePaths 同解析序）。 */
export function dataRoot(dataDirectory?: string): string {
  return resolve(dataDirectory ?? process.env.CODANT_DATA_DIR ?? join(homedir(), ".codant"));
}

/** Validate captured original object facts; the API owner also checks path/FD identity around this. */
export async function assertPrivateRuntimePath(
  path: string,
  facts: BigIntStats,
  fd?: number,
): Promise<void> {
  const directory = facts.isDirectory();
  if (
    !isAbsolute(path) ||
    path.includes("\0") ||
    facts.isSymbolicLink() ||
    (!directory && !facts.isFile()) ||
    (!directory && facts.nlink !== 1n) ||
    (fd !== undefined && (!Number.isSafeInteger(fd) || fd < 0))
  )
    throw new Error("Runtime privacy: invalid original directory or file");
  if (process.platform === "win32") {
    if (/^\\\\(?!\?\\[a-z]:\\)/iu.test(path))
      throw new Error("Runtime privacy: shared discovery path");
    const { assertWindowsRuntimePrivacy } = await import("./runtime-privacy-win32.js");
    assertWindowsRuntimePrivacy(path, directory);
    return;
  }
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new Error("Runtime privacy: unsupported platform");
  }
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    facts.uid !== BigInt(uid) ||
    (facts.mode & 0o777n) !== (directory ? 0o700n : 0o600n)
  ) {
    throw new Error("Runtime privacy: discovery object is not private to the current user");
  }
  if (process.platform === "darwin") {
    const { assertDarwinRuntimePrivacy } = await import("./runtime-privacy-darwin.js");
    assertDarwinRuntimePrivacy(path, fd);
  }
}

/** The caller must independently verify the private parent before and after this check. */
export async function assertPrivateSqliteFileWithinPrivateDirectory(
  path: string,
  facts: BigIntStats,
): Promise<void> {
  if (process.platform === "win32") {
    await assertPrivateRuntimePath(path, facts);
    return;
  }
  const uid = process.getuid?.();
  if (
    (process.platform !== "linux" && process.platform !== "darwin") ||
    !isAbsolute(path) ||
    path.includes("\0") ||
    !facts.isFile() ||
    facts.isSymbolicLink() ||
    facts.nlink !== 1n ||
    uid === undefined ||
    facts.uid !== BigInt(uid) ||
    (facts.mode & 0o022n) !== 0n
  )
    throw new Error("Runtime privacy: unsafe database file within private directory");
  if (process.platform === "darwin") {
    const { assertDarwinRuntimePrivacy } = await import("./runtime-privacy-darwin.js");
    assertDarwinRuntimePrivacy(path);
  }
}
