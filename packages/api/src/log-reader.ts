import { createHash } from "node:crypto";
import { lstat, open, opendir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { Dir } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  logFileIdSchema,
  logListParamsSchema,
  logReadParamsSchema,
  logRecordSchema,
} from "./log-protocol.js";
import type {
  LogListParams,
  LogListResponse,
  LogReadParams,
  LogReadResponse,
  LogRecord,
  LogStatusResponse,
} from "./log-protocol.js";

const PAGE_BYTES = 12_000;
const LIST_SCAN_BYTES = 256 * 1024;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const capturedSchema = z
  .object({
    fileId: logFileIdSchema,
    dev: z.string().regex(/^\d+$/u),
    ino: z.string().regex(/^\d+$/u),
    bytes: integer.max(9 * 1024 * 1024),
    hash: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
type Captured = z.infer<typeof capturedSchema>;
const cursorSchema = z
  .object({
    version: z.literal(1),
    mode: z.enum(["list", "read"]),
    key: z.string().max(512),
    after: z.string().max(128),
    source: capturedSchema.nullable(),
    offset: integer,
  })
  .strict();
type Cursor = z.infer<typeof cursorSchema>;
const encode = (value: Cursor): string => Buffer.from(JSON.stringify(value)).toString("base64url");
function decode(value: string): Cursor {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw new Error("无效日志游标；请使用原查询返回的游标。");
  }
}
const missing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** Read-only host owner, shared by daemon RPC and explicit offline CLI. Never opens arbitrary paths. */
export class LogReader {
  readonly #root: string;
  readonly #handles = new Set<FileHandle>();
  readonly #directories = new Set<Dir>();
  #closed = false;
  constructor(root: string) {
    this.#root = root;
  }
  status(): LogStatusResponse {
    return {
      mode: "offline",
      runtimeId: null,
      directory: join(this.#root, "logs"),
      legacyFile: join(this.#root, "run", "daemon.log"),
      legacyFormat: "original-stderr-preserved",
      state: "unknown",
      observerFailures: null,
      confirmed: null,
      dropped: null,
      pending: null,
      unconfirmed: null,
      reason: "offline",
    };
  }
  async #directory(path: string): Promise<boolean> {
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("日志目录来源已变化。");
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }
  async #entries(
    path: string,
    visit: (name: string, directory: boolean) => Promise<void>,
  ): Promise<void> {
    const dir = await opendir(path);
    this.#directories.add(dir);
    try {
      for (;;) {
        const entry = await dir.read();
        if (!entry) break;
        if (entry.isSymbolicLink()) continue;
        await visit(entry.name, entry.isDirectory());
      }
    } finally {
      try {
        await dir.close();
        this.#directories.delete(dir);
      } catch (error) {
        this.#closed = true;
        throw error;
      }
    }
  }
  async #nextFile(after: string, kind?: string, date?: string): Promise<string | undefined> {
    const logs = join(this.#root, "logs");
    if (!(await this.#directory(logs))) return undefined;
    let next: string | undefined;
    // Retain only the next lexical name, irrespective of years/files on disk.
    await this.#entries(logs, async (day, directory) => {
      if (
        !directory ||
        !/^\d{4}-\d{2}-\d{2}$/u.test(day) ||
        (date !== undefined && day !== date) ||
        day < after.slice(0, 10)
      )
        return;
      if (next && day > next.slice(0, 10)) return;
      const path = join(logs, day);
      if (!(await this.#directory(path))) return;
      await this.#entries(path, async (name, isDirectory) => {
        const id = `${day}/${name}`;
        if (
          !isDirectory &&
          logFileIdSchema.safeParse(id).success &&
          id > after &&
          (kind === undefined || name.startsWith(`${kind}-`)) &&
          (next === undefined || id < next)
        )
          next = id;
      });
    });
    return next;
  }
  async #sourcePath(fileId: string): Promise<string> {
    logFileIdSchema.parse(fileId);
    const [day] = fileId.split("/");
    if (
      !day ||
      !(await this.#directory(join(this.#root, "logs"))) ||
      !(await this.#directory(join(this.#root, "logs", day)))
    )
      throw new Error("日志来源已变化（source-changed）。");
    return join(this.#root, "logs", fileId);
  }
  async #open(fileId: string): Promise<FileHandle> {
    if (this.#closed) throw new Error("日志读取已关闭。");
    const path = await this.#sourcePath(fileId);
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink())
      throw new Error("日志来源已变化（source-changed）。");
    const handle = await open(path, "r");
    this.#handles.add(handle);
    try {
      const actual = await handle.stat({ bigint: true }),
        after = await lstat(path, { bigint: true });
      if (
        !actual.isFile() ||
        after.isSymbolicLink() ||
        actual.dev !== before.dev ||
        actual.ino !== before.ino ||
        actual.dev !== after.dev ||
        actual.ino !== after.ino
      )
        throw new Error("日志来源已变化（source-changed）。");
      return handle;
    } catch (error) {
      await this.#close(handle);
      throw error;
    }
  }
  async #close(handle: FileHandle): Promise<void> {
    try {
      await handle.close();
      this.#handles.delete(handle);
    } catch (error) {
      this.#closed = true;
      throw error;
    }
  }
  async #bytes(handle: FileHandle, start: number, length: number): Promise<Buffer> {
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const result = await handle.read(buffer, read, length - read, start + read);
      if (result.bytesRead <= 0) throw new Error("日志来源已变化（source-changed）。");
      read += result.bytesRead;
    }
    return buffer;
  }
  async #hash(
    handle: FileHandle,
    bytes: number,
    slice?: { start: number; target: Buffer },
  ): Promise<string> {
    const hash = createHash("sha256");
    for (let offset = 0; offset < bytes; offset += 65536) {
      const chunk = await this.#bytes(handle, offset, Math.min(65536, bytes - offset));
      hash.update(chunk);
      if (slice !== undefined) {
        const from = Math.max(offset, slice.start);
        const to = Math.min(offset + chunk.length, slice.start + slice.target.length);
        if (from < to) chunk.copy(slice.target, from - slice.start, from - offset, to - offset);
      }
    }
    return hash.digest("hex");
  }
  async #capture(fileId: string): Promise<Captured> {
    const handle = await this.#open(fileId);
    try {
      const stat = await handle.stat({ bigint: true });
      if (stat.size > BigInt(9 * 1024 * 1024)) throw new Error("日志分段超过允许大小。");
      let bytes = Number(stat.size);
      if (bytes > 0) {
        const start = Math.max(0, bytes - 8192),
          tail = await this.#bytes(handle, start, bytes - start);
        const end = tail.lastIndexOf(10);
        if (end < 0 && start !== 0) throw new Error("日志末行无效。");
        bytes = end < 0 ? 0 : start + end + 1;
      }
      return {
        fileId,
        bytes,
        dev: String(stat.dev),
        ino: String(stat.ino),
        hash: await this.#hash(handle, bytes),
      };
    } finally {
      await this.#close(handle);
    }
  }
  /** Parse the very bytes used to verify the prefix, keeping only this query's scan window. */
  async #window(source: Captured, offset: number, limit: number): Promise<Buffer> {
    if (offset > source.bytes) throw new Error("日志游标越界。");
    const start = offset === 0 ? 0 : offset - 1;
    const preceding = offset - start;
    const target = Buffer.alloc(Math.min(source.bytes - start, limit + preceding));
    const handle = await this.#open(source.fileId);
    try {
      const stat = await handle.stat({ bigint: true });
      if (
        String(stat.dev) !== source.dev ||
        String(stat.ino) !== source.ino ||
        stat.size < BigInt(source.bytes) ||
        (await this.#hash(handle, source.bytes, { start, target })) !== source.hash
      )
        throw new Error("日志来源已变化（source-changed）。");
      if (preceding && target[0] !== 10) throw new Error("日志游标不在记录边界。");
      if ((await this.#hash(handle, source.bytes)) !== source.hash)
        throw new Error("日志来源已变化（source-changed）。");
      const after = await lstat(await this.#sourcePath(source.fileId), { bigint: true });
      if (
        !after.isFile() ||
        after.isSymbolicLink() ||
        String(after.dev) !== source.dev ||
        String(after.ino) !== source.ino ||
        after.size < BigInt(source.bytes)
      )
        throw new Error("日志来源已变化（source-changed）。");
      return target.subarray(preceding);
    } finally {
      await this.#close(handle);
    }
  }
  #page(
    buffer: Buffer,
    offset: number,
  ): {
    lines: { offset: number; bytes: number; content: string; record: LogRecord }[];
    end: number;
  } {
    const end = buffer.lastIndexOf(10) + 1;
    if (end === 0 && buffer.length > 0) throw new Error("日志记录超过预算或已损坏。");
    const lines: { offset: number; bytes: number; content: string; record: LogRecord }[] = [];
    let position = 0;
    while (position < end) {
      const next = buffer.indexOf(10, position) + 1;
      if (next - position > 8192) throw new Error("日志记录超过预算。");
      const content = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(position, next - 1),
      );
      // Reject unknown/raw formats; offline viewing must not expose arbitrary stderr as a safe record.
      const record = logRecordSchema.parse(JSON.parse(content));
      if (JSON.stringify(record) !== content) throw new Error("日志记录不是原白名单格式或已损坏。");
      lines.push({ offset: offset + position, bytes: next - position, content, record });
      position = next;
    }
    return { lines, end: offset + end };
  }
  async read(input: LogReadParams): Promise<LogReadResponse> {
    const params = logReadParamsSchema.parse(input);
    const state: Cursor = params.cursor
      ? decode(params.cursor)
      : {
          version: 1,
          mode: "read",
          key: params.fileId,
          after: "",
          source: await this.#capture(params.fileId),
          offset: 0,
        };
    if (
      state.mode !== "read" ||
      state.key !== params.fileId ||
      state.source?.fileId !== params.fileId
    )
      throw new Error("日志游标与文件不符。");
    const window = await this.#window(state.source, state.offset, PAGE_BYTES);
    const page = this.#page(window, state.offset);
    return {
      fileId: params.fileId,
      content: page.lines.map((line) => line.content + "\n").join(""),
      fromByte: state.offset,
      toByte: page.end,
      capturedBytes: state.source.bytes,
      nextCursor: page.end < state.source.bytes ? encode({ ...state, offset: page.end }) : null,
    };
  }
  async list(input: LogListParams): Promise<LogListResponse> {
    const params = logListParamsSchema.parse(input);
    const key = createHash("sha256")
      .update(JSON.stringify([params.kind, params.date, params.taskId, params.requestId]))
      .digest("hex");
    const state: Cursor = params.cursor
      ? decode(params.cursor)
      : { version: 1, mode: "list", key, after: "", source: null, offset: 0 };
    if (state.mode !== "list" || state.key !== key) throw new Error("日志游标与筛选条件不符。");
    const data: LogListResponse["data"] = [];
    let scannedBytes = 0,
      files = 0,
      outputBytes = 0;
    while (scannedBytes < LIST_SCAN_BYTES && files < 16) {
      if (!state.source) {
        const fileId = await this.#nextFile(state.after, params.kind, params.date);
        if (!fileId) return { data, nextCursor: null, scannedBytes };
        state.source = await this.#capture(fileId);
        state.offset = 0;
        files++;
      }
      const windowStart = state.offset;
      const window = await this.#window(
        state.source,
        windowStart,
        LIST_SCAN_BYTES - scannedBytes + PAGE_BYTES,
      );
      while (state.offset < state.source.bytes && scannedBytes < LIST_SCAN_BYTES) {
        const start = state.offset - windowStart;
        const page = this.#page(window.subarray(start, start + PAGE_BYTES), state.offset);
        for (const line of page.lines) {
          const { record } = line;
          const match =
            (params.taskId === undefined ||
              ("taskId" in record && record.taskId === params.taskId)) &&
            (params.requestId === undefined ||
              ("requestId" in record && record.requestId === params.requestId));
          if (match && (data.length >= params.limit || outputBytes + line.bytes > 24 * 1024))
            return { data, scannedBytes, nextCursor: encode(state) };
          if (match) {
            data.push({ fileId: state.source.fileId, offset: line.offset, record });
            outputBytes += line.bytes;
          }
          state.offset = line.offset + line.bytes;
          scannedBytes += line.bytes;
        }
        if (data.length >= params.limit) break;
      }
      if (state.offset === state.source.bytes) {
        state.after = state.source.fileId;
        state.source = null;
        state.offset = 0;
      }
      if (data.length >= params.limit) break;
    }
    return { data, scannedBytes, nextCursor: encode(state) };
  }
  async close(): Promise<void> {
    this.#closed = true;
    const failures: unknown[] = [];
    for (const handle of this.#handles) {
      try {
        await this.#close(handle);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const directory of this.#directories) {
      try {
        await directory.close();
        this.#directories.delete(directory);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "日志读取资源关闭未确认。");
  }
}
