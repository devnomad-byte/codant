import { createHash } from "node:crypto";
import { lstat, opendir } from "node:fs/promises";
import type { Dir } from "node:fs";
import type { BigIntStats, Dirent } from "node:fs";
import { join } from "node:path";
import { dataRoot } from "../platform.js";
import { assertHistorySource } from "../ant/session-history-source.js";
import { MemoryCommitFiles } from "./commit-files.js";
import { exactProjectScope, projectMemoryScopes } from "./project-scope.js";

const MAX_ENTRIES = 5000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const PREVIEW_BYTES = 4096;
type Scope = "project" | "user" | "all";
type Identity = readonly [string, string];
type Token = readonly [1, string, string, string, Identity, Identity, string, string];

export interface MemoryResidualItem {
  readonly bucket: string;
  readonly path: string;
  readonly status: "candidate" | "uncertain";
  readonly size?: number;
  readonly token?: string;
}

export interface MemoryResidualPage {
  readonly root: string;
  readonly scope: Scope;
  readonly data: readonly MemoryResidualItem[];
  readonly nextCursor?: string;
}

export interface MemoryResidualPreview {
  readonly root: string;
  readonly bucket: string;
  readonly path: string;
  readonly size: number;
  readonly readBytes: number;
  readonly truncated: boolean;
  readonly encoding: "utf8" | "hex";
  readonly content: string;
}

const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const id = (info: BigIntStats): Identity => [String(info.dev), String(info.ino)];
const stamp = (info: BigIntStats): string =>
  [info.dev, info.ino, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(":");
const sameId = (a: Identity, b: Identity): boolean => a[0] === b[0] && a[1] === b[1];
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

function decode(value: string): unknown {
  if (!/^[A-Za-z0-9_-]{1,4096}$/u.test(value)) throw new Error("记忆查询令牌无效，请重新列出");
  const raw = Buffer.from(value, "base64url");
  if (raw.toString("base64url") !== value) throw new Error("记忆查询令牌无效，请重新列出");
  try {
    return JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    throw new Error("记忆查询令牌无效，请重新列出");
  }
}

function segment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    value !== "." &&
    value !== ".." &&
    !/[\0\r\n/\\:]/u.test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value)
  );
}

function bucketIsValid(bucket: string): boolean {
  if (bucket === "user") return true;
  const parts = bucket.split("/");
  return parts.length === 2 && parts[0] === "projects" && segment(parts[1] ?? "");
}

function identity(value: unknown): value is Identity {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((part) => typeof part === "string" && /^\d+$/u.test(part))
  );
}

function readToken(encoded: string, rootKey: string): Token {
  const value = decode(encoded);
  if (
    !Array.isArray(value) ||
    value.length !== 8 ||
    value[0] !== 1 ||
    value[1] !== rootKey ||
    typeof value[2] !== "string" ||
    !bucketIsValid(value[2]) ||
    typeof value[3] !== "string" ||
    !segment(value[3]) ||
    !value[3].endsWith(".md") ||
    !identity(value[4]) ||
    !identity(value[5]) ||
    typeof value[6] !== "string" ||
    !/^\d+(?::\d+){5}$/u.test(value[6]) ||
    typeof value[7] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value[7])
  )
    throw new Error("记忆候选令牌与本机数据根不匹配，请重新列出");
  return value as unknown as Token;
}

async function rootInfo(root: string): Promise<BigIntStats | undefined> {
  let info: BigIntStats;
  try {
    info = await lstat(root, { bigint: true });
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink() || info.ino === 0n)
    throw new Error("记忆根目录或其文件身份无法确认，未读取");
  return info;
}

async function unchangedRoot(root: string, before: BigIntStats): Promise<void> {
  const after = await rootInfo(root);
  if (after === undefined || !sameId(id(after), id(before)))
    throw new Error("记忆根目录在读取期间变化，请重新查询");
}

class ResidualOwner {
  readonly files: MemoryCommitFiles;
  readonly directories = new Set<Dir>();

  constructor(root: string) {
    this.files = new MemoryCommitFiles(root);
  }

  get hasResources(): boolean {
    return this.files.hasResources || this.directories.size !== 0;
  }

  async drain(): Promise<void> {
    const failures: unknown[] = [];
    try {
      await this.files.drain();
    } catch (error) {
      failures.push(error);
    }
    for (const directory of this.directories) {
      try {
        await directory.close();
        this.directories.delete(directory);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "记忆只读资源关闭未确认");
  }
}

const pendingClose = new Set<ResidualOwner>();
let pendingCloseTail: Promise<void> = Promise.resolve();

function retryPendingClose(): Promise<void> {
  const result = pendingCloseTail.then(async () => {
    const failures: unknown[] = [];
    for (const owner of pendingClose) {
      try {
        await owner.drain();
        pendingClose.delete(owner);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "上次记忆只读句柄关闭仍未确认");
  });
  pendingCloseTail = result.catch(() => undefined);
  return result;
}

async function withFiles<T>(root: string, operation: (owner: ResidualOwner) => Promise<T>) {
  await retryPendingClose();
  const owner = new ResidualOwner(root);
  let failed = false;
  let failure: unknown;
  try {
    return await operation(owner);
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await owner.drain();
    } catch (error) {
      pendingClose.add(owner);
      if (failed) throw new AggregateError([failure, error], "记忆只读查询及句柄关闭均未确认");
      throw error;
    }
  }
}

async function directoryEntries(
  owner: ResidualOwner,
  relative: string,
  budget: { remaining: number },
): Promise<{ entries: Dirent[]; stamp: string } | undefined> {
  const { files } = owner;
  const path = await files.directory(relative);
  if (path === undefined) return undefined;
  const before = await lstat(path, { bigint: true });
  if (!before.isDirectory() || before.ino === 0n) throw new Error("记忆目录身份无法确认");
  const entries: Dirent[] = [];
  const directory = await opendir(path);
  owner.directories.add(directory);
  let failed = false;
  let failure: unknown;
  try {
    for (;;) {
      const entry = await directory.read();
      if (entry === null) break;
      if (--budget.remaining < 0)
        throw new Error("记忆目录超过本次 5000 项扫描预算，未报告完整结果");
      entries.push(entry);
    }
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await directory.close();
      owner.directories.delete(directory);
    } catch (error) {
      if (failed) throw new AggregateError([failure, error], "记忆目录读取及关闭均未确认");
      throw error;
    }
  }
  const after = await lstat(path, { bigint: true });
  assertHistorySource(after, before);
  if ((await files.directory(relative)) !== path) throw new Error("记忆目录在读取期间变化");
  return { entries, stamp: stamp(before) };
}

async function readEntry(
  files: MemoryCommitFiles,
  bucket: string,
  name: string,
  prefixBytes: number,
): Promise<{ bytes: Buffer; source: BigIntStats; directory: Identity }> {
  const relative = bucket + "/topics";
  const directory = await files.directory(relative);
  if (directory === undefined) throw new Error("记忆候选目录已变化");
  const before = await lstat(directory, { bigint: true });
  if (!before.isDirectory() || before.ino === 0n) throw new Error("记忆候选目录身份无法确认");
  const result = await files.readSourcePrefix(relative + "/" + name, MAX_FILE_BYTES, prefixBytes);
  if (result === undefined) throw new Error("记忆候选已变化");
  try {
    const after = await lstat(directory, { bigint: true });
    if (!sameId(id(before), id(after)) || (await files.directory(relative)) !== directory)
      throw new Error("记忆候选目录在读取期间变化");
    return { ...result, directory: id(before) };
  } catch (error) {
    result.bytes.fill(0);
    throw error;
  }
}

/** Human-only local inspection. It does not open SQLite, start a daemon, or write memory. */
export async function listMemoryResiduals(options: {
  readonly cwd: string;
  readonly scope?: Scope;
  readonly cursor?: string;
  readonly limit?: number;
  readonly dataDirectory?: string;
}): Promise<MemoryResidualPage> {
  const scope = options.scope ?? "project";
  if (!["project", "user", "all"].includes(scope)) throw new Error("记忆候选范围无效");
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)
    throw new Error("每页数量须为 1..20");
  const root = join(dataRoot(options.dataDirectory), "memory");
  const rootKey = hash(root);
  const [current, exactV2] =
    scope === "project" ? projectMemoryScopes(options.cwd) : [exactProjectScope(options.cwd)];
  const project = exactV2 === undefined ? current : JSON.stringify([current, exactV2]);
  const before = await rootInfo(root);
  if (before === undefined) {
    await retryPendingClose();
    if (options.cursor !== undefined) throw new Error("记忆目录已变化，请重新列出");
    return { root, scope, data: [] };
  }
  return withFiles(root, async (owner) => {
    const { files } = owner;
    const budget = { remaining: MAX_ENTRIES };
    const buckets: string[] = scope === "project" ? ["projects/" + current] : ["user"];
    if (scope === "project" && exactV2 !== undefined) buckets.push("projects/" + exactV2);
    const versions: string[] = [stamp(before)];
    if (scope === "all") {
      const projects = await directoryEntries(owner, "projects", budget);
      if (projects !== undefined) {
        versions.push(projects.stamp);
        for (const entry of projects.entries) {
          if (entry.isSymbolicLink()) throw new Error("项目记忆目录含链接，未报告完整结果");
          if (entry.isDirectory()) {
            if (!segment(entry.name)) throw new Error("项目记忆目录名称无法安全检查");
            buckets.push("projects/" + entry.name);
          }
        }
      }
    }
    const data: MemoryResidualItem[] = [];
    for (const bucket of buckets.sort()) {
      const listing = await directoryEntries(owner, bucket + "/topics", budget);
      if (listing === undefined) continue;
      versions.push(bucket, listing.stamp);
      for (const entry of listing.entries.sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )) {
        if (!entry.name.endsWith(".md")) continue;
        if (!segment(entry.name)) throw new Error("记忆候选文件名无法安全检查");
        const path = join(root, ...bucket.split("/"), "topics", entry.name);
        try {
          const result = await readEntry(files, bucket, entry.name, 1);
          try {
            const sourceStamp = stamp(result.source);
            versions.push(bucket, entry.name, sourceStamp);
            if (result.bytes.length === 0 || result.bytes[0] === 0) {
              const preview = await readEntry(files, bucket, entry.name, PREVIEW_BYTES);
              try {
                if (
                  stamp(preview.source) !== sourceStamp ||
                  !sameId(preview.directory, result.directory)
                )
                  throw new Error("记忆候选在读取期间变化");
                const prefixHash = hash(preview.bytes);
                versions.push(prefixHash);
                const token: Token = [
                  1,
                  rootKey,
                  bucket,
                  entry.name,
                  id(before),
                  result.directory,
                  sourceStamp,
                  prefixHash,
                ];
                data.push({
                  bucket,
                  path,
                  status: "candidate",
                  size: Number(result.source.size),
                  token: encode(token),
                });
              } finally {
                preview.bytes.fill(0);
              }
            }
          } finally {
            result.bytes.fill(0);
          }
        } catch (error) {
          if (owner.hasResources) throw new Error("记忆只读句柄关闭未确认", { cause: error });
          // Do not silently turn inaccessible, linked or changing objects into an empty result.
          versions.push(bucket, entry.name, "uncertain");
          data.push({ bucket, path, status: "uncertain" });
        }
      }
    }
    await unchangedRoot(root, before);
    const version = hash(JSON.stringify(versions));
    let offset = 0;
    if (options.cursor !== undefined) {
      const cursor = decode(options.cursor);
      if (
        !Array.isArray(cursor) ||
        cursor.length !== 6 ||
        cursor[0] !== 1 ||
        cursor[1] !== rootKey ||
        cursor[2] !== scope ||
        cursor[3] !== project ||
        cursor[4] !== version ||
        !Number.isSafeInteger(cursor[5]) ||
        cursor[5] < 0 ||
        cursor[5] > data.length
      )
        throw new Error("记忆候选列表已变化或续点不匹配，请重新列出");
      offset = cursor[5] as number;
    }
    const page = data.slice(offset, offset + limit);
    const next = offset + page.length;
    return {
      root,
      scope,
      data: page,
      ...(next < data.length
        ? { nextCursor: encode([1, rootKey, scope, project, version, next]) }
        : {}),
    };
  });
}

/** A token can address only the original bucket and original version beneath this root. */
export async function readMemoryResidual(
  token: string,
  dataDirectory?: string,
): Promise<MemoryResidualPreview> {
  const root = join(dataRoot(dataDirectory), "memory");
  const [, , bucket, name, expectedRoot, expectedDirectory, expectedStamp, expectedPrefixHash] =
    readToken(token, hash(root));
  const before = await rootInfo(root);
  if (before === undefined || !sameId(id(before), expectedRoot))
    throw new Error("记忆根目录已变化，请重新列出");
  return withFiles(root, async ({ files }) => {
    const result = await readEntry(files, bucket, name, PREVIEW_BYTES);
    try {
      if (
        !sameId(result.directory, expectedDirectory) ||
        stamp(result.source) !== expectedStamp ||
        hash(result.bytes) !== expectedPrefixHash
      )
        throw new Error("记忆候选已变化，请重新列出");
      if (result.bytes.length !== 0 && result.bytes[0] !== 0)
        throw new Error("该文件已不是空文件或 NUL 候选，请重新列出");
      await unchangedRoot(root, before);
      const size = Number(result.source.size);
      const truncated = size > result.bytes.length;
      let encoding: "utf8" | "hex" = "utf8";
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(result.bytes, {
          stream: truncated,
        });
      } catch {
        encoding = "hex";
        content = result.bytes.toString("hex");
      }
      return {
        root,
        bucket,
        path: join(root, ...bucket.split("/"), "topics", name),
        size,
        readBytes: result.bytes.length,
        truncated,
        encoding,
        content,
      };
    } finally {
      result.bytes.fill(0);
    }
  });
}
