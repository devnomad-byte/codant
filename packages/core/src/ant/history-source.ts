import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ConfigError } from "../model/types.js";
import { historySegmentSchema, historySealSchema } from "../context/history-segment-schema.js";
import type { HistorySegment } from "../context/history-segment-schema.js";

/** A captured source was replaced, truncated or changed; retry must select a new source. */
export class HistorySourceIdentityError extends ConfigError {}

export interface HistoryByteReader {
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
}
export interface HistorySourceFiles {
  open(path: string, mode: "r" | "wx" | "a", ownerId?: string): Promise<FileHandle>;
  close(file: FileHandle): Promise<void>;
}
export const HISTORY_SEGMENT_BYTES = 8 * 1024 * 1024;
export function historySegmentsDirectory(path: string): string {
  const name = basename(path);
  if (
    !name.endsWith(".jsonl") ||
    name === ".jsonl" ||
    /[\0\\/:]/u.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)
  )
    throw new ConfigError("历史逻辑来源名称无效");
  return join(dirname(resolve(path)), ".segments", name.slice(0, -6));
}
export function historySegmentName(segment: Pick<HistorySegment, "sequence" | "day">): string {
  return `${String(segment.sequence).padStart(10, "0")}-${segment.day}`;
}
export function historySegmentPath(path: string, segment: HistorySegment): string {
  return segment.sequence === 0
    ? path
    : join(historySegmentsDirectory(path), historySegmentName(segment) + ".jsonl");
}
export async function historyPhysicalInfo(
  file: Pick<FileHandle, "stat">,
  path: string,
): Promise<BigIntStats> {
  const info = await file.stat({ bigint: true }),
    current = await lstat(path, { bigint: true });
  if (
    !info.isFile() ||
    !current.isFile() ||
    current.isSymbolicLink() ||
    info.dev !== current.dev ||
    info.ino !== current.ino ||
    current.size < info.size
  )
    throw new HistorySourceIdentityError("历史原文件来源变化");
  if (
    info.size !== current.size ||
    info.mtimeNs !== current.mtimeNs ||
    info.ctimeNs !== current.ctimeNs ||
    !Number.isSafeInteger(Number(info.size))
  )
    throw new ConfigError("历史原文件来源变化");
  return info;
}
export async function readHistoryExact(
  file: HistoryByteReader,
  position: number,
  length: number,
): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let used = 0;
  while (used < length) {
    const read = await file.read(bytes, used, Math.min(65536, length - used), position + used);
    if (read.bytesRead <= 0) throw new ConfigError("历史来源短读，原文保留");
    used += read.bytesRead;
  }
  return bytes;
}

/** One captured logical byte space; physical descriptors remain with the caller's original owner. */
export class HistorySource implements HistoryByteReader {
  readonly #owned = new Set<FileHandle>();
  #segment: HistorySegment | undefined;
  #segmentFile: FileHandle | undefined;
  #segmentInfo: BigIntStats | undefined;
  #iterator: AsyncGenerator<HistorySegment> | undefined;
  #indexBytes = 0;
  #indexHash: string | undefined;
  #indexInfo: BigIntStats | undefined;
  #size = 0;
  #stamp!: BigIntStats;
  #sourceStamp: bigint | undefined;
  #updated: bigint | undefined;
  #closed = false;
  #sealed = false;
  private constructor(
    readonly path: string,
    private readonly files?: HistorySourceFiles,
    private readonly signal?: AbortSignal,
  ) {}

  static async open(
    path: string,
    files?: HistorySourceFiles,
    signal?: AbortSignal,
    onUnconfirmedClose?: (close: () => Promise<void>, failure: unknown) => void,
  ): Promise<HistorySource> {
    const source = new HistorySource(resolve(path), files, signal);
    try {
      await source.#capture();
      return source;
    } catch (cause) {
      try {
        await source.close();
      } catch (close) {
        const failure = Object.assign(
          new AggregateError([cause, close], "历史捕获及关闭未确认", { cause }),
          { historySource: source },
        );
        onUnconfirmedClose?.(() => source.close(), failure);
        throw failure;
      }
      throw cause;
    }
  }
  async #open(path: string): Promise<FileHandle> {
    this.signal?.throwIfAborted();
    const file =
      this.files === undefined
        ? await open(path, "r")
        : await this.files.open(path, "r", basename(this.path).slice(0, -6));
    this.#owned.add(file);
    return file;
  }
  async #close(file: FileHandle): Promise<void> {
    if (this.files === undefined) await file.close();
    else await this.files.close(file);
    this.#owned.delete(file);
  }
  async #capture(): Promise<void> {
    historySegmentsDirectory(this.path);
    const raw = await this.#open(this.path);
    this.#stamp = await historyPhysicalInfo(raw, this.path);
    this.#size = Number(this.#stamp.size);
    await this.#close(raw);
    const directory = historySegmentsDirectory(this.path),
      index = join(directory, "index.jsonl");
    try {
      for (const part of [dirname(directory), directory]) {
        const info = await lstat(part);
        if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(part)) !== part)
          throw new ConfigError("历史分段目录来源无效");
      }
      const file = await this.#open(index);
      this.#indexInfo = await historyPhysicalInfo(file, index);
      this.#indexBytes = Number(this.#indexInfo.size);
      const hash = createHash("sha256");
      for (let pos = 0; pos < this.#indexBytes; pos += 8192) {
        this.signal?.throwIfAborted();
        hash.update(await readHistoryExact(file, pos, Math.min(8192, this.#indexBytes - pos)));
      }
      this.#indexHash = hash.digest("hex");
      await this.#close(file);
    } catch (error) {
      if (
        this.#indexInfo === undefined &&
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return;
      throw error;
    }
    let last: HistorySegment | undefined;
    const stamps = createHash("sha256");
    for await (const segment of this.segments()) {
      const info = await lstat(historySegmentPath(this.path, segment), { bigint: true });
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        String(info.dev) !== segment.dev ||
        String(info.ino) !== segment.ino ||
        Number(info.size) < segment.bytes
      )
        throw new HistorySourceIdentityError("原历史段缺失或身份变化");
      stamps.update([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":"));
      this.#updated =
        this.#updated === undefined || info.mtimeNs > this.#updated ? info.mtimeNs : this.#updated;
      last = segment;
    }
    this.#sourceStamp = BigInt("0x" + stamps.digest("hex"));
    if (last === undefined) throw new ConfigError("历史分段索引尚未确认，未回退旧单文件");
    this.#size = last.offset + last.bytes;
    if (!Number.isSafeInteger(this.#size)) throw new ConfigError("逻辑历史超安全整数");
    if (/\.arc-[1-9]\d*\.jsonl$/u.test(this.path) && !this.#sealed)
      throw new ConfigError("原分段快照未封口确认，未采用残缺快照");
  }
  /** Metadata is scanned with one row and one segment retained, regardless of source age. */
  async *segments(): AsyncGenerator<HistorySegment> {
    if (this.#indexInfo === undefined) {
      yield {
        version: 1,
        kind: "segment",
        sequence: 0,
        day: new Date(Number(this.#stamp.mtimeMs)).toISOString().slice(0, 10),
        offset: 0,
        bytes: Number(this.#stamp.size),
        dev: String(this.#stamp.dev),
        ino: String(this.#stamp.ino),
        sha256: "0".repeat(64),
      };
      return;
    }
    const path = join(historySegmentsDirectory(this.path), "index.jsonl"),
      file = await this.#open(path);
    let last: HistorySegment | undefined,
      text = "",
      sealed = false;
    const hash = createHash("sha256");
    let failure: { error: unknown } | undefined;
    try {
      for (let position = 0; position < this.#indexBytes; position += 8192) {
        this.signal?.throwIfAborted();
        const bytes = await readHistoryExact(
          file,
          position,
          Math.min(8192, this.#indexBytes - position),
        );
        hash.update(bytes);
        text += bytes.toString("utf8");
        let end: number;
        while ((end = text.indexOf("\n")) >= 0) {
          if (end > 2048) throw new ConfigError("历史分段元数据超过界限");
          const raw: unknown = JSON.parse(text.slice(0, end));
          text = text.slice(end + 1);
          const seal = historySealSchema.safeParse(raw);
          if (seal.success) {
            if (sealed || last === undefined || seal.data.bytes !== last.offset + last.bytes)
              throw new ConfigError("快照封口来源无效");
            sealed = true;
            this.#sealed = true;
            continue;
          }
          const row = historySegmentSchema.parse(raw);
          if (
            sealed ||
            (last === undefined && (row.sequence !== 0 || row.offset !== 0)) ||
            (last !== undefined &&
              (row.sequence < last.sequence || row.sequence > last.sequence + 1))
          )
            throw new ConfigError("历史分段序号不连续，未猜测来源");
          if (last !== undefined && row.sequence === last.sequence) {
            if (
              row.offset !== last.offset ||
              row.dev !== last.dev ||
              row.ino !== last.ino ||
              row.day !== last.day ||
              row.bytes <= last.bytes
            )
              throw new ConfigError("历史分段确认退缩或归属变化");
          } else if (last !== undefined) {
            if (row.offset !== last.offset + last.bytes)
              throw new ConfigError("历史分段字节范围不连续");
            yield last;
          }
          last = row;
        }
        if (Buffer.byteLength(text) > 2048) throw new ConfigError("历史分段元数据未完整");
      }
      if (text.length) throw new ConfigError("历史分段索引捕获前缀变化");
      if (hash.digest("hex") !== this.#indexHash)
        throw new HistorySourceIdentityError("历史分段索引捕获前缀变化");
      const info = await historyPhysicalInfo(file, path);
      if (
        info.dev !== this.#indexInfo.dev ||
        info.ino !== this.#indexInfo.ino ||
        Number(info.size) < this.#indexBytes
      )
        throw new HistorySourceIdentityError("历史分段索引被替换或截断");
      if (last !== undefined) yield last;
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      try {
        await this.#close(file);
      } catch (close) {
        if (failure === undefined) throw close;
        throw new AggregateError([failure.error, close], "历史分段读取及关闭失败", {
          cause: failure.error,
        });
      }
    }
  }
  async stat(_options: { bigint: true }): Promise<BigIntStats> {
    void _options;
    const current = await lstat(this.path, { bigint: true });
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== this.#stamp.dev ||
      current.ino !== this.#stamp.ino ||
      current.size < this.#stamp.size
    )
      throw new HistorySourceIdentityError("历史原始入口被替换或截断");
    const time = this.#indexInfo ?? this.#stamp;
    const updated =
      this.#updated !== undefined && this.#updated > time.mtimeNs ? this.#updated : time.mtimeNs;
    return Object.assign(Object.create(this.#stamp) as BigIntStats, {
      size: BigInt(this.#size),
      mtimeNs: updated,
      ctimeNs: this.#sourceStamp ?? time.ctimeNs,
      mtimeMs: updated / 1000000n,
      ctimeMs: time.ctimeMs,
    });
  }
  async read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }> {
    this.signal?.throwIfAborted();
    if (this.#closed) throw new ConfigError("逻辑历史来源已关闭");
    if (position >= this.#size || length === 0) return { bytesRead: 0 };
    if (!Number.isSafeInteger(position) || position < 0) throw new ConfigError("逻辑历史位置无效");
    if (
      this.#segment === undefined ||
      position < this.#segment.offset ||
      position >= this.#segment.offset + this.#segment.bytes
    ) {
      if (this.#segmentFile !== undefined) {
        await this.#close(this.#segmentFile);
        this.#segmentFile = undefined;
      }
      if (this.#segment === undefined || position < this.#segment.offset) {
        await this.#iterator?.return(undefined);
        this.#iterator = this.segments();
      }
      for (;;) {
        const next = await this.#iterator?.next();
        if (next === undefined || next.done) throw new ConfigError("历史分段范围缺失");
        this.#segment = next.value;
        if (position < next.value.offset + next.value.bytes) break;
      }
      const segment = this.#segment,
        path = historySegmentPath(this.path, segment),
        file = await this.#open(path);
      this.#segmentFile = file;
      const info = await historyPhysicalInfo(file, path);
      if (
        String(info.dev) !== segment.dev ||
        String(info.ino) !== segment.ino ||
        Number(info.size) < segment.bytes
      )
        throw new HistorySourceIdentityError("原历史段被替换、截断或缺失");
      if (this.#indexInfo !== undefined) {
        const digest = createHash("sha256");
        for (let pos = 0; pos < segment.bytes; pos += 65536) {
          this.signal?.throwIfAborted();
          digest.update(await readHistoryExact(file, pos, Math.min(65536, segment.bytes - pos)));
        }
        if (digest.digest("hex") !== segment.sha256)
          throw new HistorySourceIdentityError("历史段原字节 hash 不符");
      }
      this.#segmentInfo = info;
    }
    const segment = this.#segment,
      file = this.#segmentFile;
    if (segment === undefined || file === undefined || this.#segmentInfo === undefined)
      throw new ConfigError("历史段读取owner缺失");
    const info = await historyPhysicalInfo(file, historySegmentPath(this.path, segment));
    if (
      info.dev !== this.#segmentInfo.dev ||
      info.ino !== this.#segmentInfo.ino ||
      info.size < this.#segmentInfo.size ||
      (info.size === this.#segmentInfo.size &&
        (info.mtimeNs !== this.#segmentInfo.mtimeNs || info.ctimeNs !== this.#segmentInfo.ctimeNs))
    )
      throw new HistorySourceIdentityError("原历史段在读取期间变化");
    return file.read(
      buffer,
      offset,
      Math.min(length, segment.offset + segment.bytes - position),
      position - segment.offset,
    );
  }
  async hash(bytes = this.#size, signal?: AbortSignal): Promise<string> {
    if (bytes > this.#size || bytes < 0) throw new ConfigError("历史前缀水位无效");
    const hash = createHash("sha256");
    for (let position = 0; position < bytes; position += 65536) {
      signal?.throwIfAborted();
      hash.update(await readHistoryExact(this, position, Math.min(65536, bytes - position)));
    }
    return hash.digest("hex");
  }
  async *lines(signal?: AbortSignal): AsyncGenerator<{ raw: string; start: number; end: number }> {
    let start = 0,
      offset = 0,
      raw = "",
      length = 0;
    let decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    while (offset < this.#size) {
      signal?.throwIfAborted();
      const bytes = await readHistoryExact(this, offset, Math.min(65536, this.#size - offset));
      let position = 0;
      while (position < bytes.length) {
        const lf = bytes.indexOf(10, position),
          end = lf < 0 ? bytes.length : lf + 1;
        length += end - position;
        if (length > 64 * 1024 * 1024 + 1)
          throw new ConfigError("历史单条超过原受理64MiB界限，未截断恢复");
        raw += decoder.decode(bytes.subarray(position, end), { stream: true });
        if (lf >= 0) {
          raw += decoder.decode();
          yield { raw, start, end: offset + end };
          start = offset + end;
          raw = "";
          length = 0;
          decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        }
        position = end;
      }
      offset += bytes.length;
    }
    if (length) yield { raw: raw + decoder.decode(), start, end: offset };
  }
  async close(): Promise<void> {
    this.#closed = true;
    const errors: unknown[] = [];
    try {
      await this.#iterator?.return(undefined);
    } catch (error) {
      errors.push(error);
    }
    this.#iterator = undefined;
    const results = await Promise.allSettled([...this.#owned].map((file) => this.#close(file)));
    errors.push(
      ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    );
    if (errors.length) throw new AggregateError(errors, "原历史句柄关闭未确认");
  }
}

/** Catalogue captures keep failed original descriptors with the existing callback owner. */
export async function historyLogicalInfo(
  path: string,
  signal?: AbortSignal,
  onUnconfirmedClose?: (close: () => Promise<void>, failure: unknown) => void,
  files?: HistorySourceFiles,
): Promise<BigIntStats> {
  let source: HistorySource;
  try {
    source = await HistorySource.open(path, files, signal);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "historySource" in error &&
      error.historySource instanceof HistorySource
    ) {
      const original = error.historySource;
      onUnconfirmedClose?.(() => original.close(), error);
    }
    throw error;
  }
  let failure: { error: unknown } | undefined;
  try {
    return await source.stat({ bigint: true });
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      await source.close();
    } catch (error) {
      const result =
        failure === undefined
          ? error
          : new AggregateError([failure.error, error], "历史来源读取及关闭失败", {
              cause: failure.error,
            });
      onUnconfirmedClose?.(() => source.close(), result);
      throw result;
    }
  }
}
