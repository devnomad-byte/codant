import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { join, resolve } from "node:path";

import {
  assertHistorySource,
  historySourceInfo,
  readHistoryBytes,
} from "../ant/session-history-source.js";

const MAX_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 256 * 1024;
const missing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/** Store-owned handles; neither construction nor drain performs card business operations. */
export class MemoryCommitFiles {
  readonly root: string;
  readonly #handles = new Set<FileHandle>();
  #actualRoot: string | undefined;
  #rootIdentity: { dev: bigint; ino: bigint } | undefined;

  constructor(root: string) {
    this.root = resolve(root);
  }

  get hasResources(): boolean {
    return this.#handles.size !== 0;
  }

  async drain(): Promise<void> {
    const errors: unknown[] = [];
    for (const file of this.#handles) {
      try {
        await file.close();
        this.#handles.delete(file);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length !== 0)
      throw new AggregateError(errors, "记忆句柄释放未确认，原owner保留，可重试收尾");
  }

  #parts(relative: string): string[] {
    if (relative === "") return [];
    const parts = relative.split("/");
    if (
      parts.some(
        (part) =>
          part === "" ||
          part === "." ||
          part === ".." ||
          /[\0\r\n\\:]/u.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
      )
    )
      throw new Error("记忆IO逻辑路径无效，未扩大根目录授权");
    return parts;
  }

  /** Only trusted Store-relative paths enter; every child directory must keep its real path. */
  async directory(relative: string, create = false): Promise<string | undefined> {
    const parts = this.#parts(relative);
    if (create) await mkdir(this.root, { recursive: true });
    let root: string;
    try {
      root = await realpath(this.root);
    } catch (error) {
      if (!create && missing(error) && this.#actualRoot === undefined) return undefined;
      throw error;
    }
    if (this.#actualRoot !== undefined && root !== this.#actualRoot)
      throw new Error("记忆IO根目录已换源，未重新绑定");
    const rootInfo = await lstat(root, { bigint: true });
    if (
      !rootInfo.isDirectory() ||
      (this.#rootIdentity !== undefined &&
        (rootInfo.dev !== this.#rootIdentity.dev || rootInfo.ino !== this.#rootIdentity.ino))
    )
      throw new Error("记忆IO根不是原目录，未重新绑定");
    this.#actualRoot = root;
    this.#rootIdentity ??= { dev: rootInfo.dev, ino: rootInfo.ino };
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      if (create) await mkdir(current, { recursive: true });
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (!create && missing(error)) return undefined;
        throw error;
      }
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(current)) !== current)
        throw new Error("记忆IO子目录是链接或已换源，未读写");
    }
    return current;
  }

  async #read<T>(
    relative: string,
    operation: (file: FileHandle, path: string, source: BigIntStats) => Promise<T>,
  ): Promise<T | undefined> {
    const parts = this.#parts(relative);
    if (parts.length === 0) throw new Error("记忆IO缺少具体文件");
    await this.drain();
    const dir = await this.directory(parts.slice(0, -1).join("/"));
    if (dir === undefined) return undefined;
    const path = join(dir, parts.at(-1)!);
    const parent = await lstat(dir, { bigint: true });
    let file: FileHandle;
    try {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("记忆IO来源不是普通文件");
      file = await open(path, "r");
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    this.#handles.add(file);
    let failed = false,
      cause: unknown;
    try {
      const info = await historySourceInfo(file, path);
      const result = await operation(file, path, info);
      assertHistorySource(await historySourceInfo(file, path), info);
      if ((await this.directory(parts.slice(0, -1).join("/"))) !== dir)
        throw new Error("记忆IO目录在读取期间变化");
      const current = await lstat(dir, { bigint: true });
      if (current.dev !== parent.dev || current.ino !== parent.ino)
        throw new Error("记忆IO父目录在读取期间换源");
      return result;
    } catch (error) {
      failed = true;
      cause = error;
      throw error;
    } finally {
      try {
        await file.close();
        this.#handles.delete(file);
      } catch (error) {
        throw failed
          ? new AggregateError([cause, error], "记忆读取及关闭均失败", { cause })
          : error;
      }
    }
  }

  async read(relative: string, limit: number): Promise<Buffer | undefined> {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_BYTES)
      throw new Error("记忆有界读取预算无效");
    return this.#read(relative, async (file, path) => {
      const size = Number((await historySourceInfo(file, path)).size);
      if (size > limit) throw new Error("记忆元件超过完整读取预算，未分配或截断");
      return readHistoryBytes(file, 0, size);
    });
  }

  /** Check only the first byte while returning the identity of the handle actually read. */
  async readSourcePrefix(
    relative: string,
    limit: number,
    prefixBytes = 1,
  ): Promise<{ bytes: Buffer; source: BigIntStats } | undefined> {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_BYTES)
      throw new Error("记忆有界读取预算无效");
    if (!Number.isSafeInteger(prefixBytes) || prefixBytes < 1 || prefixBytes > CHUNK_BYTES)
      throw new Error("记忆预览预算无效");
    return this.#read(relative, async (file, _path, source) => {
      if (source.ino === 0n || source.nlink !== 1n)
        throw new Error("记忆来源身份或链接数无法确认，原文件保留");
      if (source.size > BigInt(limit)) throw new Error("记忆元件超过完整读取预算，未分配或截断");
      const bytes = await readHistoryBytes(file, 0, Math.min(prefixBytes, Number(source.size)));
      return { bytes, source };
    });
  }

  /** An append stream may be arbitrarily old; allocation is bounded by a single complete line. */
  async scan(
    relative: string,
    consume: (line: string, lineNumber: number) => void,
    legacyRecord = false,
  ): Promise<boolean> {
    const result = await this.#read(relative, async (file, path) => {
      const size = Number((await historySourceInfo(file, path)).size);
      let offset = 0,
        pending = Buffer.alloc(0),
        lineNumber = 0;
      while (offset < size) {
        const chunk = await readHistoryBytes(file, offset, Math.min(CHUNK_BYTES, size - offset));
        offset += chunk.length;
        const bytes = Buffer.concat([pending, chunk]);
        let start = 0,
          end: number;
        while ((end = bytes.indexOf(10, start)) >= 0) {
          if (end - start + 1 > MAX_LINE_BYTES) throw new Error("记忆审计单行超过256KiB，未截断");
          const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            bytes.subarray(start, end + 1),
          );
          lineNumber++;
          if (line.trim() === "") {
            if (!legacyRecord) throw new Error("记忆审计包含空行，未跳过未知事实");
          } else consume(line, lineNumber);
          start = end + 1;
        }
        pending = bytes.subarray(start);
        if (pending.length > MAX_LINE_BYTES || (!legacyRecord && pending.length === MAX_LINE_BYTES))
          throw new Error("记忆审计单行超过256KiB，未截断");
      }
      if (pending.length !== 0) {
        if (!legacyRecord) throw new Error("记忆审计末行未完整，原字节保留");
        const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pending);
        lineNumber++;
        if (line.trim() !== "") consume(line, lineNumber);
      }
      return true;
    });
    return result === true;
  }
}
