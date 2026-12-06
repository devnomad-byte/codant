import type { BigIntStats } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  assertPrivateRuntimePath,
  assertPrivateSqliteFileWithinPrivateDirectory,
  filesystemPathKey,
} from "@codant/core/runtime-paths";

export interface SqliteOutboxPaths {
  readonly root: string;
  readonly directory: string;
  readonly database: string;
}
export interface SqliteOutboxFacts {
  readonly root: BigIntStats;
  readonly directory: BigIntStats;
  readonly database?: BigIntStats;
}

export function sqliteOutboxPaths(root: string): SqliteOutboxPaths {
  const directory = join(root, "outbox-sqlite-v1");
  return { root, directory, database: join(directory, "outbox.sqlite") };
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function same(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    (left.isDirectory() || left.nlink === right.nlink)
  );
}

async function inspect(
  path: string,
  directory: boolean,
  optional: boolean,
): Promise<BigIntStats | undefined> {
  try {
    const before = await lstat(path, { bigint: true });
    if (
      (directory ? !before.isDirectory() : !before.isFile()) ||
      before.isSymbolicLink() ||
      (!directory && before.nlink !== 1n) ||
      filesystemPathKey(await realpath(path)) !== filesystemPathKey(path)
    )
      throw new Error("本地保稿数据库路径不是原私有普通对象。");
    if (directory) await assertPrivateRuntimePath(path, before);
    else await assertPrivateSqliteFileWithinPrivateDirectory(path, before);
    const after = await lstat(path, { bigint: true });
    if (!same(before, after)) throw new Error("本地保稿数据库路径已变化。");
    return after;
  } catch (error) {
    // Another SQLite connection may have just completed and removed its own journal.
    if (optional && missing(error)) return undefined;
    throw error;
  }
}

/** No ordinary database FD is opened or closed beside SQLite's own connection. */
export async function ensureSqliteOutboxDirectory(paths: SqliteOutboxPaths): Promise<void> {
  for (const path of [paths.root, paths.directory]) {
    let current = await inspect(path, true, true);
    if (current === undefined) {
      const parent = dirname(path);
      const before = await lstat(parent, { bigint: true });
      if (
        !before.isDirectory() ||
        before.isSymbolicLink() ||
        filesystemPathKey(await realpath(parent)) !== filesystemPathKey(parent)
      )
        throw new Error("本地保稿父目录不是原普通路径。");
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      }
      if (!same(before, await lstat(parent, { bigint: true })))
        throw new Error("本地保稿父目录已变化。");
      current = await inspect(path, true, false);
    }
    if (current === undefined) throw new Error("本地保稿目录未确认。");
  }
}

/** Existing journals are private-checked and left to SQLite; never delete or rename them. */
export async function inspectSqliteOutbox(
  paths: SqliteOutboxPaths,
  allowMissing: boolean,
): Promise<SqliteOutboxFacts> {
  const root = await inspect(paths.root, true, false);
  const directory = await inspect(paths.directory, true, false);
  const database = await inspect(paths.database, false, allowMissing);
  if (root === undefined || directory === undefined) throw new Error("本地保稿目录未确认。");
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const sidecar = await inspect(paths.database + suffix, false, true);
    if (sidecar !== undefined && database === undefined)
      throw new Error("主数据库缺失但协调文件存在；均予保留。");
    if (sidecar !== undefined && suffix !== "-journal")
      throw new Error("本地保稿库存在不兼容的 WAL 协调文件；均予保留。");
  }
  return { root, directory, ...(database === undefined ? {} : { database }) };
}

export function sameSqliteOutbox(left: SqliteOutboxFacts, right: SqliteOutboxFacts): boolean {
  return (
    same(left.root, right.root) &&
    same(left.directory, right.directory) &&
    (left.database === undefined
      ? right.database === undefined
      : right.database !== undefined && same(left.database, right.database))
  );
}
