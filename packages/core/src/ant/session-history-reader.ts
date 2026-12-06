import { HistorySource, HistorySourceIdentityError, historyLogicalInfo } from "./history-source.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { imageContentSchema } from "../context/image-reference-schema.js";
import type { ImageMime } from "../model/image.js";
import { ConfigError } from "../model/types.js";
import type { SavedHistoryKind } from "./history-catalog.js";
import { assertHistoryImageDimensions } from "./history-image-dimensions.js";
import { HistoryJsonlFilter } from "./history-jsonl-filter.js";
import type { HistoryFragment } from "./history-jsonl-filter.js";
import { ImageFiles } from "./image-files.js";
import { loadImage } from "./image-session.js";

export interface HistoryReadPage {
  readonly cursor: number;
  readonly nextCursor?: number;
  readonly done: boolean;
  readonly progress: { readonly readBytes: number; readonly totalBytes: number };
  readonly fragments: readonly HistoryFragment[];
}
interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
}
const RESULT_BYTES = 14 * 1024,
  INPUT_BYTES = 8 * 1024,
  SCAN_BYTES = 128 * 1024,
  IMAGE_RECORD_BYTES = 4 * 1024 * 1024,
  IMAGE_ROW_PROOFS = 4096;

export class HistorySourceChangedError extends ConfigError {
  constructor(cause?: unknown, closeFailure?: string) {
    super(`历史来源已变化，已读内容保留，请按Home重新打开。${closeFailure ?? ""}`, { cause });
  }
}
function failureFacts(error: unknown): { code: string; sourceChanged: boolean } {
  const pending = [error],
    seen = new Set<unknown>();
  let code = "未知错误",
    sourceChanged = false;
  while (pending.length && seen.size < 32) {
    const cause = pending.shift();
    if (seen.has(cause)) continue;
    seen.add(cause);
    if (cause instanceof HistorySourceIdentityError) sourceChanged = true;
    if (typeof cause !== "object" || cause === null) continue;
    if (code === "未知错误" && "code" in cause) code = String(cause.code);
    if (cause instanceof AggregateError) {
      for (const child of cause.errors as readonly unknown[]) {
        if (seen.has(child) || pending.includes(child)) continue;
        if (pending.length + seen.size >= 32) break;
        pending.push(child);
      }
    }
    if (
      "cause" in cause &&
      pending.length + seen.size < 32 &&
      !seen.has(cause.cause) &&
      !pending.includes(cause.cause)
    )
      pending.push(cause.cause);
  }
  return { code, sourceChanged };
}
function codeOf(error: unknown): string {
  return failureFacts(error).code;
}
function readError(error: unknown): ConfigError {
  const facts = failureFacts(error);
  if (facts.sourceChanged) return new HistorySourceChangedError(error);
  if (error instanceof ConfigError) return error;
  if (facts.code === "ENOENT") return new HistorySourceChangedError(error);
  return new ConfigError(`历史读取失败（${facts.code}），已读内容保留，可重试。`, {
    cause: error,
  });
}
function validateIdentity(
  info: { isFile(): boolean; dev: bigint; ino: bigint; size: bigint },
  identity: Identity,
): void {
  if (
    !info.isFile() ||
    info.dev !== identity.dev ||
    info.ino !== identity.ino ||
    info.size < BigInt(identity.size)
  )
    throw new HistorySourceChangedError();
}

/** Read-only captured source. Successful pages leave no idle FD; failed close retains its owner. */
export class SessionHistoryReader {
  readonly handle = randomUUID();
  readonly capturedAt = Math.trunc(Date.now() / 1000);
  readonly size: number;
  #closed = false;
  #tail: Promise<void> = Promise.resolve();
  #cursor = 0;
  #includeSearchSources: boolean | undefined;
  #last: HistoryReadPage | undefined;
  #offset = 0;
  #lineOffset = 0;
  #lineBytes = 0;
  #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #filter = new HistoryJsonlFilter(0);
  #badUtf8 = false;
  #flushed = false;
  #pending: HistoryFragment[] = [];
  #page: HistoryFragment[] = [];
  #sourceFailure: HistorySourceChangedError | undefined;
  #descriptor: HistorySource | undefined;
  readonly #imageFiles = new ImageFiles();
  readonly #imageScope = {};
  readonly #imageRows = new Map<number, { bytes: number; sha256: string }>();
  #lineHash = createHash("sha256");
  #lineHasImage = false;

  private constructor(
    readonly id: string,
    readonly source: SavedHistoryKind,
    readonly path: string,
    readonly identity: Identity,
    readonly signal?: AbortSignal,
    readonly onUnconfirmedClose?: (close: () => Promise<void>, failure: unknown) => void,
  ) {
    this.size = identity.size;
  }

  static async open(
    dir: string,
    id: string,
    source: SavedHistoryKind,
    signal?: AbortSignal,
    onUnconfirmedClose?: (close: () => Promise<void>, failure: unknown) => void,
  ): Promise<SessionHistoryReader> {
    signal?.throwIfAborted();
    if (
      (source !== "sessions" && source !== "archives") ||
      typeof id !== "string" ||
      id.length === 0 ||
      id === "." ||
      id === ".." ||
      /[\0/\\:]/u.test(id) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(id) ||
      (source === "sessions" ? id.includes(".arc-") : !/^.+\.arc-\d+$/u.test(id))
    )
      throw new ConfigError("历史来源或ID无效，原始文件未改动。");
    const path = join(dir, `${id}.jsonl`);
    let descriptor: HistorySource | undefined;
    let identity: Identity | undefined,
      failed = false,
      failure: unknown,
      captureFailure: unknown;
    try {
      const entry = await historyLogicalInfo(path, signal, onUnconfirmedClose);
      signal?.throwIfAborted();
      const size = Number(entry.size);
      if (!entry.isFile() || !Number.isSafeInteger(size) || size < 0)
        throw new ConfigError("历史来源必须是大小可安全读取的普通文件。");
      const initial = { dev: entry.dev, ino: entry.ino, size };
      descriptor = await HistorySource.open(path, undefined, signal, onUnconfirmedClose);
      signal?.throwIfAborted();
      const info = await descriptor.stat({ bigint: true });
      signal?.throwIfAborted();
      validateIdentity(info, initial);
      const captured = Number(info.size);
      if (!Number.isSafeInteger(captured)) throw new ConfigError("历史文件大小超出安全读取范围。");
      identity = { dev: info.dev, ino: info.ino, size: captured };
      const current = await historyLogicalInfo(path, signal, onUnconfirmedClose);
      signal?.throwIfAborted();
      validateIdentity(current, identity);
    } catch (error) {
      failed = true;
      captureFailure = error;
      failure = signal?.aborted ? signal.reason : readError(error);
    } finally {
      if (descriptor !== undefined) {
        try {
          await descriptor.close();
        } catch (error) {
          let unconfirmed: (() => Promise<void>) | undefined;
          try {
            await descriptor.close();
          } catch (retryError) {
            error = new AggregateError([error, retryError], "历史来源关闭及释放重试失败");
            const original = descriptor;
            unconfirmed = () => original.close();
          }
          const causes = new AggregateError(
            [
              ...(failed ? [failure] : []),
              ...(failed && captureFailure !== failure ? [captureFailure] : []),
              error,
            ],
            "历史捕获及关闭失败",
          );
          failure =
            failed && failure instanceof HistorySourceChangedError
              ? new HistorySourceChangedError(causes, `关闭历史来源失败（${codeOf(error)}）。`)
              : new ConfigError(
                  `关闭历史来源失败（${codeOf(error)}）${failed ? `；${String(failure)}` : ""}`,
                  {
                    cause: causes,
                  },
                );
          if (unconfirmed !== undefined) onUnconfirmedClose?.(unconfirmed, failure);
          failed = true;
        }
      }
    }
    if (failed) throw failure;
    signal?.throwIfAborted();
    if (!identity) throw new ConfigError("历史来源未能捕获。");
    return new SessionHistoryReader(id, source, path, identity, signal, onUnconfirmedClose);
  }

  #check(): void {
    this.signal?.throwIfAborted();
    if (this.#closed) throw new ConfigError("历史读取已关闭，已读内容保留，请按Home重新打开。");
  }

  read(cursor: number, includeSearchSources = false): Promise<HistoryReadPage> {
    const operation = this.#tail.then(() => this.#read(cursor, includeSearchSources));
    // Only the queue's continuation settles failures; the caller still receives the real rejection.
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** The selected image must belong to a complete row already read from this original handle. */
  readImage(
    lineOffset: number,
    partIndex: number,
  ): Promise<{ bytes: Buffer; mime: ImageMime }> {
    const operation = this.#tail.then(() => this.#readImage(lineOffset, partIndex));
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  close(): Promise<void> {
    this.#closed = true; // Invalidate before awaiting accepted reads or actual IO.
    this.#imageRows.clear();
    return this.#tail.then(async () => {
      const failures: unknown[] = [];
      try {
        await this.#releaseDescriptor();
      } catch (error) {
        failures.push(error);
      }
      try {
        failures.push(...(await this.#imageFiles.drain()));
      } catch (error) {
        failures.push(error);
      }
      if (failures.length)
        throw new ConfigError(`关闭历史或图片来源失败（${codeOf(failures[0])}），释放未确认。`, {
          cause: new AggregateError(failures, "原历史或图片来源关闭未确认"),
        });
    });
  }

  async #readImage(lineOffset: number, partIndex: number): Promise<{ bytes: Buffer; mime: ImageMime }> {
    this.#check();
    if (this.#sourceFailure) throw this.#sourceFailure;
    if (
      !Number.isSafeInteger(lineOffset) ||
      lineOffset < 0 ||
      lineOffset >= this.#offset ||
      !Number.isSafeInteger(partIndex) ||
      partIndex < 0 ||
      partIndex >= 2048
    )
      throw new ConfigError("历史图片位置无效或尚未读取；请先读取原始记录。");
    const proof = this.#imageRows.get(lineOffset);
    if (proof === undefined)
      throw new ConfigError("原图片记录未完整读取或已超出预览缓存；请重新打开并读取该记录。");
    try {
      if (lineOffset > 0 && (await this.#readBatch(1, lineOffset - 1))[0] !== 10)
        throw new ConfigError("历史图片位置不是原记录边界。");
      const chunks: Buffer[] = [];
      let position = lineOffset,
        total = 0,
        complete = false;
      while (position < this.#offset && total <= IMAGE_RECORD_BYTES) {
        // Keep the common short row small while avoiding repeated segment rehashes on long rows.
        const count = Math.min(
          total === 0 ? INPUT_BYTES : 1024 * 1024,
          this.#offset - position,
          IMAGE_RECORD_BYTES + 1 - total,
        );
        const chunk = await this.#readBatch(count, position);
        const end = chunk.indexOf(10);
        if (end >= 0) {
          chunks.push(chunk.subarray(0, end));
          total += end;
          complete = true;
          break;
        }
        chunks.push(chunk);
        total += chunk.length;
        position += chunk.length;
      }
      if (total > IMAGE_RECORD_BYTES)
        throw new ConfigError("原历史记录超过 4 MiB 预览上限；原文和图片保留。");
      if (!complete) throw new ConfigError("原历史记录尚未完整读取或未封口；原文和图片保留。");
      const row = Buffer.concat(chunks, total);
      if (
        proof.bytes !== row.length ||
        proof.sha256 !== createHash("sha256").update(row).digest("hex")
      )
        throw new HistorySourceChangedError();
      const filter = new HistoryJsonlFilter(lineOffset, false);
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let validRecord = false,
        validAttachments = false,
        validPart = false;
      const observe = (fragments: readonly HistoryFragment[]): void => {
        for (const fragment of fragments) {
          if (fragment.kind === "record") validRecord = fragment.valid;
          else if (fragment.kind === "attachmentEnd") {
            if (fragment.group === "record") validAttachments = fragment.valid;
            if (fragment.group === "contentParts" && fragment.index === partIndex)
              validPart = fragment.valid;
          }
        }
      };
      try {
        for (let offset = 0; offset < row.length; offset += INPUT_BYTES - 4)
          observe(
            filter.push(
              decoder.decode(row.subarray(offset, offset + INPUT_BYTES - 4), { stream: true }),
            ),
          );
        observe(filter.push(decoder.decode()));
        observe(filter.finish());
      } catch (cause) {
        throw new ConfigError("原历史记录编码无效，无法安全预览图片。", { cause });
      }
      if (!validRecord || !validAttachments || !validPart)
        throw new ConfigError("原历史记录或选定图片引用不完整，无法安全预览。");
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(row));
      } catch (cause) {
        throw new ConfigError("原历史记录无法解析，无法安全预览图片。", { cause });
      }
      if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new ConfigError("原历史记录格式无效，无法安全预览图片。");
      const record = value as { role?: unknown; contentParts?: unknown };
      if (record.role !== "user" && record.role !== "tool")
        throw new ConfigError("原记录不是用户或工具图片记录，无法预览。");
      const parsed = imageContentSchema.safeParse(record.contentParts);
      const part = parsed.success ? parsed.data[partIndex] : undefined;
      const sourceSessionId =
        this.source === "archives" ? this.id.replace(/\.arc-\d+$/u, "") : this.id;
      if (
        part?.type !== "imageRef" ||
        part.image.version !== 1 ||
        part.image.sourceSessionId !== sourceSessionId
      )
        throw new ConfigError("原图片引用不完整、不是 v1 或不属于当前历史；未猜测来源。");
      const image = await loadImage(sourceSessionId, part.image, dirname(this.path), {
        files: this.#imageFiles,
        scope: this.#imageScope,
        ...(this.signal === undefined ? {} : { signal: this.signal }),
      });
      this.#check();
      // Re-read the original row, including both boundaries, after the image's FD is closed.
      const before = lineOffset > 0 ? 1 : 0;
      const again = await this.#readBatch(row.length + 1 + before, lineOffset - before);
      if (
        (before === 1 && again[0] !== 10) ||
        again[again.length - 1] !== 10 ||
        !again.subarray(before, again.length - 1).equals(row)
      )
        throw new HistorySourceChangedError();
      this.#check();
      const bytes = Buffer.from(image.dataB64, "base64");
      assertHistoryImageDimensions(bytes, image.mime);
      return { bytes, mime: image.mime };
    } catch (error) {
      if (error instanceof HistorySourceChangedError) this.#sourceFailure = error;
      throw error;
    }
  }

  async #releaseDescriptor(): Promise<void> {
    if (this.#descriptor === undefined) return;
    await this.#descriptor.close();
    this.#descriptor = undefined; // Keep the actual owner when close rejects.
  }

  async #read(cursor: number, includeSearchSources: boolean): Promise<HistoryReadPage> {
    this.#check();
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new ConfigError("历史读取游标无效。");
    if (typeof includeSearchSources !== "boolean") throw new ConfigError("历史来源读取模式无效。");
    if (
      this.#includeSearchSources !== undefined &&
      this.#includeSearchSources !== includeSearchSources
    )
      throw new ConfigError("历史读取模式已绑定，请关闭并重新打开历史。");
    if (this.#last?.cursor === cursor) return this.#last;
    if (this.#sourceFailure) throw this.#sourceFailure;
    if (cursor !== this.#cursor || this.#last?.done)
      throw new ConfigError("历史读取游标已过期或不属于当前进度。");
    if (this.#includeSearchSources === undefined) {
      this.#includeSearchSources = includeSearchSources;
      this.#filter = new HistoryJsonlFilter(this.#lineOffset, includeSearchSources);
    }
    // A previous close failure must settle before opening another FD.
    try {
      await this.#releaseDescriptor();
    } catch (error) {
      throw new ConfigError(`关闭历史来源失败（${codeOf(error)}），释放未确认，可重试。`, {
        cause: error,
      });
    }
    this.#check();
    let scanned = 0;
    for (;;) {
      this.#check();
      if (!this.#packPending()) break;
      if (this.#flushed) break;
      if (this.#offset >= this.size) {
        this.#finishSnapshot();
        continue;
      }
      if (scanned >= SCAN_BYTES) break;
      let bytes: Buffer;
      // Leave room for up to three UTF8 carry bytes decoded from the previous input.
      try {
        bytes = await this.#readBatch(
          Math.min(INPUT_BYTES - 4, SCAN_BYTES - scanned, this.size - this.#offset),
        );
      } catch (error) {
        if (error instanceof HistorySourceChangedError) this.#sourceFailure = error;
        throw error;
      }
      this.#check();
      // No parser mutation or position advance until read, identity checks and close all succeed.
      this.#offset += bytes.length;
      scanned += bytes.length;
      this.#feed(bytes);
    }
    this.#check();
    const result = this.#response(this.#flushed && this.#pending.length === 0, this.#page);
    if (
      Buffer.byteLength(
        JSON.stringify({
          ...result,
          attachments: true,
          ...(this.#includeSearchSources ? { sourceDetails: true } : {}),
        }),
      ) > RESULT_BYTES
    )
      throw new ConfigError("历史片段超出传输预算。");
    this.#last = result;
    this.#page = [];
    this.#cursor += 1;
    return result;
  }

  #response(
    done: boolean,
    fragments: readonly HistoryFragment[],
    readBytes = this.#offset,
  ): HistoryReadPage {
    return {
      cursor: this.#cursor,
      ...(done ? {} : { nextCursor: this.#cursor + 1 }),
      done,
      progress: { readBytes, totalBytes: this.size },
      fragments,
    };
  }

  #fits(fragments: readonly HistoryFragment[]): boolean {
    // Reserve the maximum digit count of progress, even if another scan advances it later.
    return (
      fragments.length <= 64 &&
      Buffer.byteLength(
        JSON.stringify({
          ...this.#response(false, fragments, this.size),
          attachments: true,
          ...(this.#includeSearchSources ? { sourceDetails: true } : {}),
        }),
      ) <= RESULT_BYTES
    );
  }

  #packPending(): boolean {
    while (this.#pending.length > 0) {
      const first = this.#pending[0];
      if (first === undefined) return true;
      if (
        !this.#includeSearchSources &&
        (first.kind === "zhipuSource" || first.kind === "zhipuSourceEnd")
      ) {
        this.#pending.shift();
        continue;
      }
      if (this.#fits([...this.#page, first])) {
        this.#page.push(first);
        this.#pending.shift();
        continue;
      }
      if (
        (first.kind === "text" || first.kind === "attachment" || first.kind === "zhipuSource") &&
        this.#page.length < 64
      ) {
        const characters = Array.from(first.text);
        let low = 0,
          high = characters.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (this.#fits([...this.#page, { ...first, text: characters.slice(0, mid).join("") }]))
            low = mid;
          else high = mid - 1;
        }
        if (low > 0) {
          const text = characters.slice(0, low).join("");
          this.#page.push({ ...first, text });
          this.#pending[0] = {
            ...first,
            text: characters.slice(low).join(""),
            textOffset: first.textOffset + text.length,
          };
        }
      }
      if (this.#page.length === 0) throw new ConfigError("历史字段元数据超出传输预算。");
      return false;
    }
    return this.#page.length < 64;
  }

  #feed(bytes: Buffer): void {
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      const end = lf < 0 ? bytes.length : lf;
      const segment = bytes.subarray(start, end);
      this.#lineBytes += segment.length;
      this.#lineHash.update(segment);
      if (!this.#badUtf8) {
        try {
          this.#recordFragments(this.#filter.push(this.#decoder.decode(segment, { stream: true })));
        } catch {
          this.#badUtf8 = true;
          this.#filter.invalidate("这条历史记录含损坏UTF8，原文保留。");
        }
      }
      if (lf < 0) break;
      this.#finishLine();
      if (this.#lineHasImage) {
        this.#imageRows.set(this.#lineOffset, {
          bytes: this.#lineBytes,
          sha256: this.#lineHash.digest("hex"),
        });
        if (this.#imageRows.size > IMAGE_ROW_PROOFS) {
          const oldest = this.#imageRows.keys().next().value;
          if (oldest !== undefined) this.#imageRows.delete(oldest);
        }
      }
      this.#lineHash = createHash("sha256");
      this.#lineHasImage = false;
      this.#lineOffset += this.#lineBytes + 1;
      this.#lineBytes = 0;
      this.#decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      this.#filter = new HistoryJsonlFilter(this.#lineOffset, this.#includeSearchSources === true);
      this.#badUtf8 = false;
      start = lf + 1;
    }
  }

  #finishLine(): void {
    if (!this.#badUtf8) {
      try {
        this.#recordFragments(this.#filter.push(this.#decoder.decode()));
      } catch {
        this.#filter.invalidate("这条历史记录含残缺UTF8，原文保留。");
      }
    }
    if (this.#lineBytes > 0) this.#recordFragments(this.#filter.finish());
  }

  #recordFragments(fragments: readonly HistoryFragment[]): void {
    for (const fragment of fragments) {
      if (
        fragment.kind === "attachment" &&
        fragment.group === "contentParts" &&
        fragment.field === "image.file"
      )
        this.#lineHasImage = true;
      this.#pending.push(fragment);
    }
  }

  #finishSnapshot(): void {
    this.#finishLine();
    this.#flushed = true;
  }

  async #readBatch(count: number, offset = this.#offset): Promise<Buffer> {
    this.#check();
    // A failed close retains the original descriptor; never replace its owner on a later read.
    try {
      await this.#releaseDescriptor();
    } catch (error) {
      throw new ConfigError(`关闭历史来源失败（${codeOf(error)}），释放未确认，可重试。`, {
        cause: error,
      });
    }
    this.#check();
    const bytes = Buffer.alloc(count);
    let descriptor: HistorySource | undefined;
    let used = 0,
      failed = false,
      failure: unknown;
    try {
      const entry = await historyLogicalInfo(this.path, this.signal, this.onUnconfirmedClose);
      this.#check();
      validateIdentity(entry, this.identity);
      descriptor = await HistorySource.open(
        this.path,
        undefined,
        this.signal,
        this.onUnconfirmedClose,
      );
      this.#descriptor = descriptor;
      this.#check();
      const initial = await descriptor.stat({ bigint: true });
      this.#check();
      validateIdentity(initial, this.identity);
      while (used < count) {
        const result = await descriptor.read(bytes, used, count - used, offset + used);
        this.#check();
        if (result.bytesRead === 0) throw new HistorySourceChangedError();
        used += result.bytesRead;
      }
      const current = await descriptor.stat({ bigint: true });
      this.#check();
      validateIdentity(current, this.identity);
      const pathInfo = await historyLogicalInfo(this.path, this.signal, this.onUnconfirmedClose);
      this.#check();
      validateIdentity(pathInfo, this.identity);
    } catch (error) {
      failed = true;
      failure = this.signal?.aborted ? this.signal.reason : readError(error);
    } finally {
      if (descriptor !== undefined) {
        try {
          await this.#releaseDescriptor();
        } catch (error) {
          const causes = failed
            ? new AggregateError([failure, error], "历史读取及关闭失败", { cause: failure })
            : error;
          failure =
            failed && failure instanceof HistorySourceChangedError
              ? new HistorySourceChangedError(causes, `关闭历史来源失败（${codeOf(error)}）。`)
              : new ConfigError(
                  `关闭历史来源失败（${codeOf(error)}）${failed ? `；${String(failure)}` : ""}`,
                  { cause: causes },
                );
          failed = true;
        }
      }
    }
    if (failed) throw failure;
    this.#check();
    return bytes;
  }
}
