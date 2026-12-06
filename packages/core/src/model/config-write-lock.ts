import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, readlink, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { SqliteRuntime } from "../sqlite-runtime.js";
import { dataRoot, prepareWindowsDataRootForWrite } from "../platform.js";
import { ConfigError } from "./types.js";

const WAIT_MS = 10_000;
const POLL_MS = 50;

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return left.ino > 0n && right.ino > 0n && left.dev === right.dev && left.ino === right.ino;
}

async function statOrAbsent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function regularFile(stat: BigIntStats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.ino > 0n;
}

async function ensureMarker(directory: string, marker: string): Promise<BigIntStats> {
  if ((await statOrAbsent(marker)) === undefined) {
    const entries = await readdir(directory);
    if (entries.length > 0 && (await statOrAbsent(marker)) === undefined)
      throw new ConfigError("配置锁目录包含未知内容；原配置未修改，请检查锁目录");
    try {
      // An atomic directory is the version marker: an interrupted creation is
      // either absent or complete, and does not require hard-link support.
      await mkdir(marker, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  const entry = await lstat(marker, { bigint: true });
  if (
    !entry.isDirectory() ||
    entry.isSymbolicLink() ||
    entry.ino <= 0n ||
    (await readdir(marker)).length > 0
  )
    throw new ConfigError("配置锁身份无效；原配置未修改");
  return entry;
}

function invalidWindowsName(name: string): boolean {
  return /[:. ]$|:|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

async function targetIdentity(requested: string): Promise<{
  path: string;
  stat: BigIntStats | undefined;
}> {
  let current = requested;
  const visited = new Set<string>();
  for (let count = 0; count < 40; count += 1) {
    const name = basename(current);
    if (process.platform === "win32" && invalidWindowsName(name))
      throw new ConfigError("配置路径包含不支持的 Windows 别名；原配置未修改");
    let parent: string;
    try {
      parent = await realpath(dirname(current));
    } catch {
      throw new ConfigError("配置目录无法解析；原配置未修改，请检查链接和目录");
    }
    current = join(parent, name);
    const key = process.platform === "win32" ? current.toLowerCase() : current;
    if (visited.has(key)) throw new ConfigError("配置链接循环；原配置未修改");
    visited.add(key);
    const stat = await statOrAbsent(current);
    if (stat === undefined) return { path: current, stat };
    if (stat.isSymbolicLink()) {
      current = resolve(parent, await readlink(current));
      continue;
    }
    if (!stat.isFile() || stat.ino <= 0n)
      throw new ConfigError("配置路径不是普通文件；原配置未修改");
    return { path: await realpath(current), stat };
  }
  throw new ConfigError("配置链接层数过多；原配置未修改");
}

/** Check the target before setup dispatches a credential; publication rechecks it under the lock. */
export async function preflightModelConfigWriteTarget(path: string): Promise<void> {
  const requested = resolve(path);
  await prepareWindowsDataRootForWrite(dataRoot(), dirname(requested));
  await mkdir(dirname(requested), { recursive: true });
  await targetIdentity(requested);
}

/** A failed physical close retains the exact database owner for diagnosis. */
export class ModelConfigLockError extends Error {
  constructor(
    cause: unknown,
    readonly owner: DatabaseSync,
  ) {
    super("配置写锁关闭未确认；原操作保留，请检查后再试", { cause });
  }
}

export class ModelConfigWriteLock {
  #released = false;
  constructor(
    private readonly db: DatabaseSync,
    private readonly requested: string,
    private readonly target: { path: string; stat: BigIntStats | undefined },
    private readonly directory: string,
    private readonly directoryStat: BigIntStats,
    private readonly marker: string,
    private readonly markerStat: BigIntStats,
    private readonly database: string,
    private readonly databaseStat: BigIntStats,
  ) {}

  async assertCurrent(): Promise<void> {
    const target = await targetIdentity(this.requested);
    if (
      !samePath(target.path, this.target.path) ||
      (target.stat === undefined) !== (this.target.stat === undefined) ||
      (target.stat !== undefined &&
        this.target.stat !== undefined &&
        !sameObject(target.stat, this.target.stat))
    )
      throw new ConfigError("配置文件已被替换；原配置未覆盖，请重试");
    const directory = await lstat(this.directory, { bigint: true });
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      !sameObject(directory, this.directoryStat)
    )
      throw new ConfigError("配置锁目录已变化；原配置未修改");
    const marker = await lstat(this.marker, { bigint: true });
    if (
      !marker.isDirectory() ||
      marker.isSymbolicLink() ||
      !sameObject(marker, this.markerStat) ||
      (await readdir(this.marker)).length > 0
    )
      throw new ConfigError("配置锁身份无法确认；原配置未修改");
    const database = await lstat(this.database, { bigint: true });
    if (!regularFile(database) || database.size !== 0n || !sameObject(database, this.databaseStat))
      throw new ConfigError("配置锁文件已变化；原配置未修改");
    for (const suffix of ["-journal", "-wal", "-shm"])
      if ((await statOrAbsent(this.database + suffix)) !== undefined)
        throw new ConfigError("配置锁存在未知残留；原配置未修改，请检查锁目录");
  }

  /** Writes use the resolved target so existing symbolic links remain intact. */
  get path(): string {
    return this.target.path;
  }

  release(): void {
    if (this.#released) return;
    try {
      this.db.close();
      if (this.db.isOpen !== false) throw new Error("SQLite close not confirmed");
      this.#released = true;
    } catch (error) {
      throw new ModelConfigLockError(error, this.db);
    }
  }
}

/** All participating writers use one persistent, data-free SQLite transaction lock. */
export async function acquireModelConfigWriteLock(
  path: string,
  signal?: AbortSignal,
): Promise<ModelConfigWriteLock> {
  signal?.throwIfAborted();
  const requested = resolve(path);
  const target = await targetIdentity(requested);
  const parent = dirname(target.path);
  const directory = join(parent, ".codant-config-lock-v1");
  const marker = join(directory, "identity-v1");
  const database = join(directory, "lock.sqlite");
  const deadline = performance.now() + WAIT_MS;
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const directoryStat = await lstat(directory, { bigint: true });
  if (
    !directoryStat.isDirectory() ||
    directoryStat.isSymbolicLink() ||
    directoryStat.ino <= 0n ||
    !samePath(await realpath(directory), directory)
  )
    throw new ConfigError("配置锁目录不可用或为链接；原配置未修改");
  const markerStat = await ensureMarker(directory, marker);
  for (const suffix of ["-journal", "-wal", "-shm"])
    if ((await statOrAbsent(database + suffix)) !== undefined)
      throw new ConfigError("配置锁存在未知残留；原配置未修改，请检查锁目录");
  const previous = await statOrAbsent(database);
  if (previous !== undefined && (!regularFile(previous) || previous.size !== 0n))
    throw new ConfigError("配置锁文件不是受控空文件；原配置未修改");
  const runtime = new SqliteRuntime();
  runtime.assertAvailable();
  runtime.stop();
  const Database = createRequire(import.meta.url)("node:sqlite")
    .DatabaseSync as typeof DatabaseSync;
  let db: DatabaseSync | undefined;
  try {
    db = new Database(database, { timeout: 0, allowExtension: false });
    const databaseStat = await lstat(database, { bigint: true });
    if (
      !regularFile(databaseStat) ||
      databaseStat.size !== 0n ||
      (previous !== undefined && !sameObject(previous, databaseStat))
    )
      throw new ConfigError("配置锁文件身份已变化；原配置未修改");
    while (true) {
      signal?.throwIfAborted();
      try {
        // This connection never writes database contents. MEMORY keeps a rollback
        // journal in memory even under Bun's defensive SQLite configuration.
        // Avoid prepared statements: older Bun builds can retain them after close.
        db.exec("PRAGMA journal_mode=MEMORY");
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) throw error;
        if (performance.now() >= deadline)
          throw new ConfigError("另一个 Codant 正在保存配置；请稍后重试");
        await delay(POLL_MS, undefined, signal === undefined ? {} : { signal });
      }
    }
    const lock = new ModelConfigWriteLock(
      db,
      requested,
      target,
      directory,
      directoryStat,
      marker,
      markerStat,
      database,
      databaseStat,
    );
    await lock.assertCurrent();
    return lock;
  } catch (error) {
    if (db !== undefined) {
      try {
        db.close();
        if (db.isOpen !== false) throw new Error("SQLite close not confirmed");
      } catch (closeError) {
        throw new ModelConfigLockError(new AggregateError([error, closeError]), db);
      }
    }
    throw error;
  }
}
