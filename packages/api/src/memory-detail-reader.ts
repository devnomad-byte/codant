import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { assertPrivateRuntimePath, filesystemPathKey } from "@codant/core/platform";

import { memoryDetailRecordSchema } from "./memory-detail-schema.js";

type MemoryDetailRecord = z.infer<typeof memoryDetailRecordSchema>;
type Directory = Readonly<{ path: string; facts: BigIntStats }>;
const MAX_BYTES = 8192;

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    (left.nlink === right.nlink || (left.isDirectory() && right.isDirectory()))
  );
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameObject(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function canonical(path: string): Promise<void> {
  if (filesystemPathKey(await realpath(path)) !== filesystemPathKey(path))
    throw new Error("记忆结束详情的原路径已变化，未采用结果。");
}

async function directory(path: string): Promise<Directory | undefined> {
  let before: BigIntStats;
  try {
    before = await lstat(path, { bigint: true });
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  if (!before.isDirectory() || before.isSymbolicLink())
    throw new Error("记忆结束详情目录不是原私有目录。");
  await canonical(path);
  await assertPrivateRuntimePath(path, before);
  const after = await lstat(path, { bigint: true });
  if (!after.isDirectory() || after.isSymbolicLink() || !sameObject(before, after))
    throw new Error("记忆结束详情目录已变化，未采用结果。");
  return { path, facts: after };
}

async function verifyDirectories(directories: readonly Directory[]): Promise<void> {
  for (const original of directories) {
    const current = await directory(original.path);
    if (current === undefined || !sameObject(original.facts, current.facts))
      throw new Error("记忆结束详情目录已变化，未采用结果。");
  }
}

/** One exact, private local record. The caller owns this reader until close confirms. */
export class MemoryDetailReader {
  readonly #root: string;
  #handle: FileHandle | undefined;
  #started = false;
  #active = false;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(root: string) {
    if (!isAbsolute(root) || root.includes("\0") || resolve(root) !== root)
      throw new Error("记忆结束详情需要本机绝对数据目录。");
    this.#root = root;
  }

  async read(input: string): Promise<MemoryDetailRecord | null> {
    if (this.#started || this.#closed) throw new Error("记忆结束详情读取器已使用或关闭。");
    this.#started = true;
    const parsed = z.uuid().safeParse(input);
    if (!parsed.success) throw new Error("run 必须为完整 UUID。");
    const runId = parsed.data.toLowerCase();
    this.#active = true;
    try {
      return await this.#read(runId);
    } finally {
      this.#active = false;
    }
  }

  async #read(runId: string): Promise<MemoryDetailRecord | null> {
    const directories: Directory[] = [];
    const paths = [
      this.#root,
      join(this.#root, "logs"),
      join(this.#root, "logs", "memory-details"),
      join(this.#root, "logs", "memory-details", runId.slice(0, 2)),
    ];
    for (const path of paths) {
      const current = await directory(path);
      if (current === undefined) {
        await verifyDirectories(directories);
        return null;
      }
      directories.push(current);
    }
    const path = join(paths[3] as string, `${runId}.jsonl`);
    let named: BigIntStats;
    try {
      named = await lstat(path, { bigint: true });
    } catch (error) {
      if (!missing(error)) throw error;
      await verifyDirectories(directories);
      return null;
    }
    if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n)
      throw new Error("记忆结束详情不是原普通单链接文件。");
    await canonical(path);
    await assertPrivateRuntimePath(path, named);
    try {
      this.#handle = await open(path, "r");
    } catch (cause) {
      throw new Error("记忆结束详情文件打开失败或来源已变化。", { cause });
    }
    const handle = this.#handle;
    const original = await handle.stat({ bigint: true });
    const afterOpen = await lstat(path, { bigint: true });
    if (!original.isFile() || !sameFile(named, original) || !sameFile(original, afterOpen))
      throw new Error("记忆结束详情原文件身份或内容已变化。");
    await assertPrivateRuntimePath(path, original, handle.fd);
    if (original.size < 1n || original.size > BigInt(MAX_BYTES))
      throw new Error("记忆结束详情尚未完整或超过大小上限，状态未确认。");
    const bytes = Buffer.alloc(Number(original.size));
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead <= 0) throw new Error("记忆结束详情读取不完整，状态未确认。");
      offset += result.bytesRead;
    }
    const finalFd = await handle.stat({ bigint: true });
    const finalName = await lstat(path, { bigint: true });
    if (!sameFile(original, finalFd) || !sameFile(finalFd, finalName))
      throw new Error("记忆结束详情读取期间来源已变化，未采用结果。");
    await canonical(path);
    await assertPrivateRuntimePath(path, finalFd, handle.fd);
    await verifyDirectories(directories);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("记忆结束详情不是完整 UTF-8，状态未确认。");
    }
    if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1)
      throw new Error("记忆结束详情尚未完整或包含多条记录，状态未确认。");
    const line = text.slice(0, -1);
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error("记忆结束详情格式损坏，状态未确认。");
    }
    const record = memoryDetailRecordSchema.safeParse(value);
    if (!record.success || record.data.runId !== runId || JSON.stringify(record.data) !== line)
      throw new Error("记忆结束详情不符合白名单或来源不匹配，状态未确认。");
    return record.data;
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    if (this.#active) return Promise.reject(new Error("记忆结束详情读取仍在执行，原资源保留。"));
    const handle = this.#handle;
    if (handle === undefined) return Promise.resolve();
    const pending = handle.close().then(() => {
      if (this.#handle === handle) this.#handle = undefined;
    });
    this.#closing = pending;
    void pending.then(
      () => {
        if (this.#closing === pending) this.#closing = undefined;
      },
      () => {
        if (this.#closing === pending) this.#closing = undefined;
      },
    );
    return pending;
  }
}
