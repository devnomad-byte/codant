import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import {
  assertPrivateRuntimePath,
  assertPrivateSqliteFileWithinPrivateDirectory,
  filesystemPathKey,
} from "../platform.js";

export type PrivateMemoryDatabase = Readonly<{ root: BigIntStats; database: BigIntStats }>;

/** Check the named original and SQLite coordination objects without changing permissions. */
export async function inspectPrivateMemoryDatabase(root: string): Promise<PrivateMemoryDatabase> {
  const path = join(root, "memory.db");
  const directory = await checkPrivateObject(root, "directory", false);
  const database = await checkPrivateObject(path, "file", false);
  if (directory === undefined || database === undefined) throw new Error("记忆数据库路径缺失");
  for (const suffix of ["-wal", "-shm", "-journal"])
    await checkPrivateObject(path + suffix, "file", true);
  return { root: directory, database };
}

export function samePrivateMemoryDatabase(
  before: PrivateMemoryDatabase,
  after: PrivateMemoryDatabase,
): boolean {
  return sameObject(before.root, after.root) && sameObject(before.database, after.database);
}

async function checkPrivateObject(
  path: string,
  kind: "directory" | "file",
  optional: boolean,
): Promise<BigIntStats | undefined> {
  let facts;
  try {
    facts = await lstat(path, { bigint: true });
  } catch (error) {
    if (optional && error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
  if (
    (kind === "directory" ? !facts.isDirectory() : !facts.isFile()) ||
    facts.isSymbolicLink() ||
    filesystemPathKey(await realpath(path)) !== filesystemPathKey(path)
  )
    throw new Error("本地记忆账目不是原私有路径");
  if (kind === "directory") await assertPrivateRuntimePath(path, facts);
  else await assertPrivateSqliteFileWithinPrivateDirectory(path, facts);
  const after = await lstat(path, { bigint: true });
  if (!sameObject(facts, after)) throw new Error("本地记忆账目原对象已变化");
  return after;
}

function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.nlink === right.nlink
  );
}
