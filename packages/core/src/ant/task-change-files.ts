import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { assertPrivateRuntimePath } from "../platform.js";
import type { TaskChangeContent } from "../context/task-change-schema.js";
import type { ModelViewFiles } from "./model-view.js";

export const CHANGE_FILE_BYTES = 32 * 1024 * 1024;
export interface ChangeContent {
  bytes: number;
  sha256?: string;
  mode?: string;
  kind?: "file" | "symlink" | "directory";
  pump: (accept: (raw: Uint8Array) => Promise<void>) => Promise<void>;
}
export function changeBytes(raw: string | Uint8Array, mode?: string): ChangeContent {
  const bytes = Buffer.from(raw);
  return {
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    ...(mode === undefined ? {} : { mode }),
    pump: async (accept) => {
      await accept(bytes);
    },
  };
}
export function missingChangeFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
export interface ChangePrefix {
  bytes: number;
  sha256: string;
}
export interface ChangeJournalRow {
  value: unknown;
  offset: number;
  end: number;
}

/** Path/integrity checks around the existing descriptor owner; no second FD lifecycle. */
export class TaskChangeFiles {
  readonly root: string;
  readonly #verified = new Map<string, { key: string; lines: readonly number[] }>();
  constructor(
    directory: string,
    readonly files: ModelViewFiles,
  ) {
    this.root = resolve(directory);
  }
  async directory(taskId: string, create: boolean): Promise<string> {
    z.uuid().parse(taskId);
    const root = await realpath(this.root);
    let path = root;
    for (const segment of ["changes", taskId]) {
      path = join(path, segment);
      if (create) await mkdir(path, { recursive: true, mode: 0o700 });
      const stat = await lstat(path, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(path)) !== path)
        throw new Error("成果目录来源已改变");
      await assertPrivateRuntimePath(path, stat);
    }
    return path;
  }
  async #close(file: FileHandle, primary?: unknown): Promise<void> {
    try {
      await this.files.close(file);
    } catch (error) {
      throw primary === undefined
        ? error
        : new AggregateError([primary, error], "成果IO与原关闭均未确认", { cause: primary });
    }
  }
  async #open(
    taskId: string,
    name: string,
  ): Promise<{ file: FileHandle; size: number; key: string; check: () => Promise<void> }> {
    if (!/^(?:index\.jsonl|[a-f0-9-]{36}\.(?:before|after|diff))$/u.test(name))
      throw new Error("成果只接受原命名空间文件");
    const path = join(await this.directory(taskId, false), name),
      expected = await lstat(path, { bigint: true });
    await assertPrivateRuntimePath(path, expected);
    const file = await this.files.open(path, "r", taskId);
    try {
      const info = await file.stat({ bigint: true });
      const check = async (): Promise<void> => {
        const next = await file.stat({ bigint: true }),
          current = await lstat(path, { bigint: true });
        for (const value of [next, current])
          if (
            !value.isFile() ||
            value.dev !== info.dev ||
            value.ino !== info.ino ||
            value.size < info.size ||
            value.nlink !== 1n ||
            value.mode !== info.mode ||
            value.uid !== info.uid ||
            (name !== "index.jsonl" &&
              (value.size !== info.size ||
                value.mtimeNs !== info.mtimeNs ||
                value.ctimeNs !== info.ctimeNs))
          )
            throw new Error("成果来源已改变");
      };
      if (
        info.dev !== expected.dev ||
        info.ino !== expected.ino ||
        !Number.isSafeInteger(Number(info.size))
      )
        throw new Error("成果原FD不匹配");
      await check();
      const key = [
        info.dev,
        info.ino,
        info.size,
        info.mtimeNs,
        info.ctimeNs,
        info.mode,
        info.uid,
      ].join(":");
      return { file, size: Number(info.size), key, check };
    } catch (error) {
      await this.#close(file, error);
      throw error;
    }
  }
  async write(
    taskId: string,
    name: string,
    content: ChangeContent,
    guard: () => void,
    maximum = CHANGE_FILE_BYTES,
  ): Promise<TaskChangeContent> {
    if (
      !/^[a-f0-9-]{36}\.(?:before|after|diff)$/u.test(name) ||
      !Number.isSafeInteger(content.bytes) ||
      content.bytes < 0 ||
      content.bytes > maximum
    )
      throw new Error("成果单文件超过原32MiB预算或引用无效");
    guard();
    const file = await this.files.open(
      join(await this.directory(taskId, true), name),
      "wx",
      taskId,
    );
    const hash = createHash("sha256"),
      decoder = new TextDecoder("utf-8", { fatal: true });
    let primary: unknown,
      bytes = 0,
      lines = 0,
      last = -1,
      text = true;
    try {
      await content.pump(async (raw) => {
        guard();
        const block = Buffer.from(raw);
        bytes += block.length;
        if (bytes > content.bytes) throw new Error("成果字节超过原声明");
        hash.update(block);
        for (const byte of block) {
          if (byte === 10) lines++;
          if (byte === 0) text = false;
          last = byte;
        }
        if (text)
          try {
            decoder.decode(block, { stream: true });
          } catch {
            text = false;
          }
        let at = 0;
        while (at < block.length) {
          const result = await file.write(block, at, block.length - at, null);
          if (result.bytesWritten === 0) throw new Error("成果写入无进展");
          at += result.bytesWritten;
        }
      });
      guard();
      if (text)
        try {
          decoder.decode();
        } catch {
          text = false;
        }
      const sha256 = hash.digest("hex");
      if (bytes !== content.bytes || (content.sha256 !== undefined && content.sha256 !== sha256))
        throw new Error("成果原内容长度/hash不匹配");
      await file.sync();
      return {
        file: name,
        bytes,
        sha256,
        text,
        lines: text ? lines + (last !== -1 && last !== 10 ? 1 : 0) : null,
        ...(content.kind === undefined ? {} : { kind: content.kind }),
        ...(content.mode === undefined ? {} : { mode: content.mode }),
      };
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await this.#close(file, primary);
    }
  }
  async append(taskId: string, value: unknown): Promise<void> {
    const body = Buffer.from(JSON.stringify(value) + "\n");
    if (body.length > 65536) throw new Error("成果元数据超过64KiB");
    const dir = await this.directory(taskId, true),
      path = join(dir, "index.jsonl");
    try {
      await assertPrivateRuntimePath(path, await lstat(path, { bigint: true }));
    } catch (error) {
      if (!missingChangeFile(error)) throw error;
    }
    const file = await this.files.open(path, "a", taskId);
    let primary: unknown;
    try {
      const facts = await file.stat({ bigint: true }),
        current = await lstat(path, { bigint: true });
      await assertPrivateRuntimePath(path, current, file.fd);
      if (current.dev !== facts.dev || current.ino !== facts.ino)
        throw new Error("成果审计原FD不匹配");
      if (facts.size > 0n) {
        const read = await this.#open(taskId, "index.jsonl");
        try {
          const last = Buffer.alloc(1);
          await read.file.read(last, 0, 1, read.size - 1);
          if (last[0] !== 10) throw new Error("成果原审计尾行未确认，不能追加覆盖");
        } finally {
          await this.#close(read.file);
        }
      }
      await file.writeFile(body);
      await file.sync();
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await this.#close(file, primary);
    }
  }
  async prefix(
    taskId: string,
    expected?: ChangePrefix,
    signal?: AbortSignal,
    requireComplete = false,
  ): Promise<ChangePrefix> {
    signal?.throwIfAborted();
    const own = await this.#open(taskId, "index.jsonl");
    let primary: unknown;
    try {
      const through = expected?.bytes ?? own.size;
      if (through > own.size) throw new Error("成果水位已缩短");
      const hash = createHash("sha256"),
        chunk = Buffer.alloc(8192);
      let at = 0,
        last = 0;
      // Only complete JSONL records become a catalog watermark; never repair an incomplete tail.
      let completeHash = hash.copy().digest("hex");
      while (at < through) {
        signal?.throwIfAborted();
        const { bytesRead } = await own.file.read(
          chunk,
          0,
          Math.min(chunk.length, through - at),
          at,
        );
        if (bytesRead === 0) throw new Error("成果水位读取提前结束");
        for (let i = 0; i < bytesRead; i++)
          if (chunk[i] === 10) {
            hash.update(chunk.subarray(last, i + 1));
            last = i + 1;
            completeHash = hash.copy().digest("hex");
          }
        hash.update(chunk.subarray(last, bytesRead));
        last = 0;
        at += bytesRead;
      }
      await own.check();
      if (expected !== undefined && hash.digest("hex") !== expected.sha256)
        throw new Error("成果原水位hash变化");
      if (expected !== undefined) return expected;
      // The final complete byte position is found without retaining an unbounded line.
      const tail = Buffer.alloc(Math.min(65536, through));
      signal?.throwIfAborted();
      if (tail.length > 0) await own.file.read(tail, 0, tail.length, through - tail.length);
      const newline = tail.lastIndexOf(10),
        bytes = newline < 0 ? 0 : through - tail.length + newline + 1;
      if (requireComplete && bytes !== through) throw new Error("原文件成果目录有未确认尾部。");
      return { bytes, sha256: bytes === 0 ? createHash("sha256").digest("hex") : completeHash };
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await this.#close(own.file, primary);
    }
  }
  async *journal(
    taskId: string,
    prefix: ChangePrefix,
    signal?: AbortSignal,
  ): AsyncGenerator<ChangeJournalRow> {
    const own = await this.#open(taskId, "index.jsonl");
    let primary: unknown;
    try {
      const chunk = Buffer.alloc(8192),
        hash = createHash("sha256");
      let offset = 0,
        start = 0,
        tail = Buffer.alloc(0);
      while (offset < prefix.bytes) {
        signal?.throwIfAborted();
        const { bytesRead } = await own.file.read(
          chunk,
          0,
          Math.min(chunk.length, prefix.bytes - offset),
          offset,
        );
        if (bytesRead === 0) throw new Error("成果记录提前结束");
        hash.update(chunk.subarray(0, bytesRead));
        const block = Buffer.concat([tail, chunk.subarray(0, bytesRead)]);
        let begin = 0;
        for (let at = 0; at < block.length; at++)
          if (block[at] === 10) {
            const row = block.subarray(begin, at);
            if (row.length > 65536) throw new Error("成果原行超过64KiB");
            const end = start + row.length + 1;
            yield {
              value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(row)),
              offset: start,
              end,
            };
            start = end;
            begin = at + 1;
          }
        tail = Buffer.from(block.subarray(begin));
        if (tail.length > 65536) throw new Error("成果原行超过64KiB");
        offset += bytesRead;
      }
      if (tail.length !== 0 || hash.digest("hex") !== prefix.sha256)
        throw new Error("成果原水位已改变");
      await own.check();
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await this.#close(own.file, primary);
    }
  }
  async pump(
    taskId: string,
    ref: TaskChangeContent,
    accept: (raw: Buffer) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const own = await this.#open(taskId, ref.file);
    let primary: unknown;
    try {
      if (own.size !== ref.bytes) throw new Error("成果原内容长度变化");
      const hash = createHash("sha256"),
        chunk = Buffer.alloc(8192);
      let at = 0;
      while (at < ref.bytes) {
        signal?.throwIfAborted();
        const { bytesRead } = await own.file.read(
          chunk,
          0,
          Math.min(chunk.length, ref.bytes - at),
          at,
        );
        if (bytesRead === 0) throw new Error("成果原正文提前结束");
        const block = Buffer.from(chunk.subarray(0, bytesRead));
        hash.update(block);
        await accept(block);
        at += bytesRead;
      }
      await own.check();
      if (hash.digest("hex") !== ref.sha256) throw new Error("成果原正文hash变化");
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await this.#close(own.file, primary);
    }
  }
  async piece(
    taskId: string,
    ref: TaskChangeContent,
    offset: number,
    signal?: AbortSignal,
  ): Promise<{ raw: Buffer; startLine: number | null }> {
    const own = await this.#open(taskId, ref.file);
    let primary: unknown;
    try {
      if (own.size !== ref.bytes || offset < 0 || offset > ref.bytes)
        throw new Error("成果正文范围已改变");
      const cacheKey = taskId + ":" + ref.file + ":" + ref.sha256;
      let proof = this.#verified.get(cacheKey);
      if (proof?.key !== own.key) {
        const hash = createHash("sha256"),
          block = Buffer.alloc(8192),
          lineIndex: number[] = [];
        let at = 0,
          line = 1;
        while (at < ref.bytes) {
          signal?.throwIfAborted();
          lineIndex.push(line);
          const length = Math.min(block.length, ref.bytes - at);
          let read = 0;
          while (read < length) {
            const result = await own.file.read(block, read, length - read, at + read);
            if (result.bytesRead === 0) throw new Error("成果正文提前结束");
            read += result.bytesRead;
          }
          hash.update(block.subarray(0, read));
          for (let i = 0; i < read; i++) if (block[i] === 10) line++;
          at += read;
        }
        await own.check();
        if (hash.digest("hex") !== ref.sha256) throw new Error("成果正文hash变化");
        proof = { key: own.key, lines: lineIndex };
        if (this.#verified.size >= 8) {
          const oldest = this.#verified.keys().next().value;
          if (oldest !== undefined) this.#verified.delete(oldest);
        }
        this.#verified.set(cacheKey, proof);
      }
      signal?.throwIfAborted();
      const raw = Buffer.alloc(Math.min(12288, ref.bytes - offset));
      let read = 0;
      while (read < raw.length) {
        const result = await own.file.read(raw, read, raw.length - read, offset + read);
        if (result.bytesRead === 0) throw new Error("成果正文分片提前结束");
        read += result.bytesRead;
      }
      let end = raw.length;
      if (ref.text && offset + end < ref.bytes) {
        // At most three bytes of a UTF-8 character can straddle a page.
        while (end > 0) {
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, end));
            break;
          } catch {
            end--;
            if (raw.length - end > 3) throw new Error("成果UTF-8分片边界无效");
          }
        }
      }
      let startLine: number | null = null;
      if (ref.text) {
        const block = Math.floor(offset / 8192),
          start = block * 8192;
        startLine = proof.lines[block] ?? (ref.lines ?? 0) + 1;
        const prefix = Buffer.alloc(offset - start);
        let at = 0;
        while (at < prefix.length) {
          const result = await own.file.read(prefix, at, prefix.length - at, start + at);
          if (result.bytesRead === 0) throw new Error("成果行号来源提前结束");
          at += result.bytesRead;
        }
        for (const byte of prefix) if (byte === 10) startLine++;
      }
      await own.check();
      return { raw: raw.subarray(0, end), startLine };
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await this.#close(own.file, primary);
    }
  }
}
