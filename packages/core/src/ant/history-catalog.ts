import { HistorySource, historyLogicalInfo } from "./history-source.js";
import type { HistorySourceFiles } from "./history-source.js";
import { opendir } from "node:fs/promises";
import { basename, join } from "node:path";

import { ConfigError } from "../model/types.js";

export type SavedHistoryKind = "sessions" | "archives";

export interface HistoryCatalogCursor {
  readonly source: SavedHistoryKind;
  readonly id: string;
  readonly mtimeMs: number;
}

export interface HistoryCatalogOptions {
  readonly files?: HistorySourceFiles;
  readonly source?: SavedHistoryKind;
  readonly limit?: number;
  readonly direction?: "older" | "newer";
  readonly cursor?: HistoryCatalogCursor;
  readonly signal?: AbortSignal;
  /** Host-only snapshot: resident IDs that must not be selected as cold history. */
  readonly excludeIds?: ReadonlySet<string>;
  /** Host keeps this original handle until a later close is physically confirmed. */
  readonly onUnconfirmedClose?: (close: () => Promise<void>, failure: unknown) => void;
}

export interface SavedHistoryFile {
  readonly id: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface HistoryFileSelection {
  readonly files: SavedHistoryFile[];
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
}

export interface SavedHistoryRow {
  readonly id: string;
  readonly messages: number;
  readonly size: number;
  /** Legacy session/list uses integer milliseconds; API catalog converts to seconds. */
  readonly updatedAt: number;
  readonly firstUserMessage?: string;
}

export interface HistoryCatalogPage {
  readonly data: SavedHistoryRow[];
  /** Internal per-row boundaries for API byte-budget projection; never send this array on wire. */
  readonly rowCursors: readonly HistoryCatalogCursor[];
  readonly nextCursor?: HistoryCatalogCursor;
  readonly previousCursor?: HistoryCatalogCursor;
}

const HEAD_BYTES = 16 * 1024;
type Boundary = Pick<SavedHistoryFile, "id" | "mtimeMs">;

function codeOf(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "未知错误";
}

function ioError(action: string, error: unknown): ConfigError {
  return error instanceof ConfigError
    ? error
    : new ConfigError(`${action}（${codeOf(error)}），历史未改动。`, { cause: error });
}

function retainUnconfirmedClose(
  options: HistoryCatalogOptions,
  close: () => Promise<void>,
  error: unknown,
): unknown {
  try {
    options.onUnconfirmedClose?.(close, error);
    return error;
  } catch (captureFailure) {
    return new AggregateError([error, captureFailure], "保留原历史关闭句柄失败。");
  }
}
function matchesKind(id: string, source: SavedHistoryKind): boolean {
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id === "." ||
    id === ".." ||
    /[\0/\\:]/u.test(id) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(id) ||
    basename(id) !== id
  )
    return false;
  return source === "sessions" ? !id.includes(".arc-") : /^.+\.arc-\d+$/u.test(id);
}

function newestFirst(a: Boundary, b: Boundary): number {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs > b.mtimeMs ? -1 : 1;
  return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
}

async function inspectFile(
  dir: string,
  id: string,
  signal?: AbortSignal,
  onUnconfirmedClose?: HistoryCatalogOptions["onUnconfirmedClose"],
  files?: HistorySourceFiles,
): Promise<SavedHistoryFile | undefined> {
  signal?.throwIfAborted();
  try {
    const info = await historyLogicalInfo(
      join(dir, `${id}.jsonl`),
      signal,
      onUnconfirmedClose,
      files,
    );
    signal?.throwIfAborted();
    if (!info.isFile()) return undefined;
    const size = Number(info.size);
    if (!Number.isSafeInteger(size) || size < 0)
      throw new ConfigError(`历史文件大小超出安全读取范围：${id}`);
    return {
      id,
      size,
      dev: info.dev,
      ino: info.ino,
      mtimeMs: Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000,
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (codeOf(error) === "ENOENT") return undefined;
    throw ioError(`读取历史文件信息失败：${id}`, error);
  }
}

/** O(N) metadata scan with at most limit+1 candidates; no whole-directory array. */
export async function selectHistoryFiles(
  dir: string,
  options: HistoryCatalogOptions = {},
): Promise<HistoryFileSelection> {
  const { source = "sessions", limit = 20, direction = "older", cursor, signal } = options;
  signal?.throwIfAborted();
  if (
    (source !== "sessions" && source !== "archives") ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20 ||
    (direction !== "older" && direction !== "newer") ||
    (cursor !== undefined &&
      (cursor === null ||
        cursor.source !== source ||
        !matchesKind(cursor.id, source) ||
        !Number.isFinite(cursor.mtimeMs)))
  )
    throw new ConfigError("历史列表参数无效或游标来源不一致。");

  const nearerNewer = cursor !== undefined && direction === "newer";
  const order = (a: Boundary, b: Boundary): number =>
    nearerNewer ? -newestFirst(a, b) : newestFirst(a, b);
  const files: SavedHistoryFile[] = [];
  let newest: Boundary | undefined, oldest: Boundary | undefined;
  let directory: Awaited<ReturnType<typeof opendir>> | undefined;
  let failed = false,
    failure: unknown;
  try {
    directory = await opendir(dir);
    signal?.throwIfAborted();
    for (;;) {
      const entry = await directory.read();
      signal?.throwIfAborted();
      if (entry === null) break;
      if (entry.isDirectory()) continue;
      if (!entry.name.endsWith(".jsonl")) continue;
      const id = entry.name.slice(0, -6);
      if (!matchesKind(id, source)) continue;
      if (options.excludeIds?.has(id)) continue;
      const file = await inspectFile(dir, id, signal, options.onUnconfirmedClose, options.files);
      signal?.throwIfAborted();
      if (file === undefined) continue;
      const boundary = { id: file.id, mtimeMs: file.mtimeMs };
      if (newest === undefined || newestFirst(boundary, newest) < 0) newest = boundary;
      if (oldest === undefined || newestFirst(boundary, oldest) > 0) oldest = boundary;
      if (cursor !== undefined) {
        const compared = newestFirst(file, cursor);
        if (nearerNewer ? compared >= 0 : compared <= 0) continue;
      }
      if (files.length < limit + 1) files.push(file);
      else {
        const worst = files[files.length - 1];
        if (worst === undefined || order(file, worst) >= 0) continue;
        files[files.length - 1] = file;
      }
      files.sort(order);
    }
  } catch (error) {
    if (signal?.aborted) {
      failed = true;
      failure = signal.reason;
    } else if (directory !== undefined || codeOf(error) !== "ENOENT") {
      failed = true;
      failure = ioError("读取历史目录失败", error);
    }
  } finally {
    if (directory !== undefined) {
      try {
        await directory.close();
      } catch (error) {
        const original = directory;
        const closeFailure = retainUnconfirmedClose(options, () => original.close(), error);
        const previousCause =
          failure instanceof ConfigError && failure.cause !== undefined ? failure.cause : failure;
        const cause =
          closeFailure === error
            ? previousCause
            : new AggregateError([previousCause, closeFailure], "读取与保留原历史目录失败。");
        failure = failed
          ? new ConfigError(`${String(failure)}；关闭历史目录失败（${codeOf(error)}）。`, { cause })
          : ioError("关闭历史目录失败", closeFailure);
        failed = true;
      }
    }
  }
  if (failed) throw failure;
  signal?.throwIfAborted();
  if (files.length > limit) files.pop();
  files.sort(newestFirst);
  const first = files[0] ?? cursor,
    last = files[files.length - 1] ?? cursor;
  return {
    files,
    hasNewer: first !== undefined && newest !== undefined && newestFirst(newest, first) < 0,
    hasOlder: last !== undefined && oldest !== undefined && newestFirst(oldest, last) > 0,
  };
}

async function readSummary(
  dir: string,
  file: SavedHistoryFile,
  options: HistoryCatalogOptions,
): Promise<SavedHistoryRow | undefined> {
  const { signal } = options;
  signal?.throwIfAborted();
  const path = join(dir, `${file.id}.jsonl`);
  const head = Buffer.alloc(Math.min(HEAD_BYTES, file.size));
  let handle: HistorySource | undefined;
  let used = 0,
    failed = false,
    closeFailed = false,
    failure: unknown;
  try {
    const link = await historyLogicalInfo(path, signal, options.onUnconfirmedClose);
    signal?.throwIfAborted();
    if (
      !link.isFile() ||
      link.dev !== file.dev ||
      link.ino !== file.ino ||
      link.size < BigInt(file.size)
    )
      throw new ConfigError(`历史来源已变化：${file.id}`);
    handle = await HistorySource.open(path, undefined, signal, options.onUnconfirmedClose);
    signal?.throwIfAborted();
    const before = await handle.stat({ bigint: true });
    signal?.throwIfAborted();
    if (
      !before.isFile() ||
      before.dev !== link.dev ||
      before.ino !== link.ino ||
      before.size < BigInt(file.size)
    )
      throw new ConfigError(`历史来源已变化：${file.id}`);
    while (used < head.length) {
      const { bytesRead } = await handle.read(head, used, head.length - used, used);
      signal?.throwIfAborted();
      if (bytesRead === 0) throw new ConfigError(`历史来源已缩短：${file.id}`);
      used += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    signal?.throwIfAborted();
    if (
      !after.isFile() ||
      after.dev !== file.dev ||
      after.ino !== file.ino ||
      after.size < BigInt(file.size)
    )
      throw new ConfigError(`历史来源已变化：${file.id}`);
    const current = await historyLogicalInfo(path, signal, options.onUnconfirmedClose);
    signal?.throwIfAborted();
    if (
      !current.isFile() ||
      current.dev !== file.dev ||
      current.ino !== file.ino ||
      current.size < BigInt(file.size)
    )
      throw new ConfigError(`历史来源已变化：${file.id}`);
  } catch (error) {
    failed = true;
    failure = signal?.aborted ? signal.reason : ioError(`读取历史摘要失败：${file.id}`, error);
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (error) {
        closeFailed = true;
        const original = handle;
        const closeFailure = retainUnconfirmedClose(options, () => original.close(), error);
        const previousCause =
          failure instanceof ConfigError && failure.cause !== undefined ? failure.cause : failure;
        const cause =
          closeFailure === error
            ? previousCause
            : new AggregateError([previousCause, closeFailure], "读取与保留原历史文件失败。");
        failure = failed
          ? new ConfigError(`${String(failure)}；关闭历史文件失败（${codeOf(error)}）。`, { cause })
          : ioError(`关闭历史文件失败：${file.id}`, closeFailure);
        failed = true;
      }
    }
  }
  if (failed) {
    if (
      !closeFailed &&
      !signal?.aborted &&
      failure instanceof ConfigError &&
      codeOf(failure.cause) === "ENOENT"
    )
      return undefined;
    throw failure;
  }
  signal?.throwIfAborted();

  const complete = file.size <= HEAD_BYTES;
  let messages = 0,
    firstUserMessage: string | undefined,
    start = 0;
  while (start < used) {
    const lf = head.indexOf(10, start);
    if (lf < 0 && !complete) break;
    const end = lf < 0 ? used : lf;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        head.subarray(start, end),
      );
      const record = JSON.parse(text) as { role?: unknown; content?: unknown } | null;
      if (
        record !== null &&
        typeof record === "object" &&
        typeof record.role === "string" &&
        ["user", "assistant", "tool", "system"].includes(record.role) &&
        (record.content === undefined || typeof record.content === "string")
      ) {
        messages += 1;
        if (
          firstUserMessage === undefined &&
          record.role === "user" &&
          typeof record.content === "string" &&
          record.content.trim().length > 0
        ) {
          const single = record.content.trim().split("\n", 1)[0] ?? "";
          firstUserMessage = Array.from(single).slice(0, 60).join("");
        }
      }
    } catch {
      // Bad JSON/UTF8 and unsupported rows do not hide the file from the catalog.
    }
    if (lf < 0) break;
    start = lf + 1;
  }
  return {
    id: file.id,
    size: file.size,
    updatedAt: Math.trunc(file.mtimeMs),
    messages: complete ? messages : -1,
    ...(firstUserMessage !== undefined ? { firstUserMessage } : {}),
  };
}

export async function readHistoryCatalog(
  dir: string,
  options: HistoryCatalogOptions = {},
): Promise<HistoryCatalogPage> {
  const selection = await selectHistoryFiles(dir, options);
  options.signal?.throwIfAborted();
  const data: SavedHistoryRow[] = [];
  const source = options.source ?? "sessions";
  const rowCursors: HistoryCatalogCursor[] = [];
  let first: SavedHistoryFile | undefined, last: SavedHistoryFile | undefined;
  for (const file of selection.files) {
    const row = await readSummary(dir, file, options);
    options.signal?.throwIfAborted();
    if (row === undefined) continue;
    data.push(row);
    rowCursors.push({ source, id: file.id, mtimeMs: file.mtimeMs });
    first ??= file;
    last = file;
  }
  const newer = first ?? selection.files[0] ?? options.cursor;
  const older = last ?? selection.files[selection.files.length - 1] ?? options.cursor;
  return {
    data,
    rowCursors,
    ...(selection.hasOlder && older !== undefined
      ? {
          nextCursor: { source, id: older.id, mtimeMs: older.mtimeMs },
        }
      : {}),
    ...(selection.hasNewer && newer !== undefined
      ? {
          previousCursor: { source, id: newer.id, mtimeMs: newer.mtimeMs },
        }
      : {}),
  };
}

/** Exact safe basename only: do not enumerate the directory to find one ordinary ID. */
export async function findSavedSessionFile(
  dir: string,
  id: string,
  signal?: AbortSignal,
  files?: HistorySourceFiles,
): Promise<SavedHistoryFile | undefined> {
  signal?.throwIfAborted();
  if (!matchesKind(id, "sessions")) throw new ConfigError("会话ID无效，历史未改动。");
  return inspectFile(dir, id, signal, undefined, files);
}

export async function latestSavedSessionFile(
  dir: string,
  signal?: AbortSignal,
  files?: HistorySourceFiles,
  excludeIds?: ReadonlySet<string>,
): Promise<SavedHistoryFile | undefined> {
  const selection = await selectHistoryFiles(dir, {
    limit: 1,
    ...(signal ? { signal } : {}),
    ...(files === undefined ? {} : { files }),
    ...(excludeIds === undefined ? {} : { excludeIds }),
  });
  signal?.throwIfAborted();
  return selection.files[0];
}
