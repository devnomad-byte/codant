import { HistorySource } from "./history-source.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ConfigError } from "../model/types.js";
import { compactionAttemptSchema } from "../context/compaction-attempt-schema.js";
import type { CompactionAttempt } from "../context/compaction-attempt-schema.js";
import type { ModelViewFiles } from "./model-view.js";
import { historySourceInfo, readHistoryBytes } from "./session-history-source.js";
import { CompactionHistoryRecord } from "./compaction-history-record.js";

const recordSchema = compactionAttemptSchema.extend({
  ts: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  role: z.literal("system"),
  name: z.literal("codant_compaction_attempt"),
});
export interface CompactionUsageHistory {
  readonly source: "session-raw-compaction-attempts";
  readonly bytes: number;
  readonly sha256: string | null;
  readonly attempts: number;
  readonly linkedAttempts: number;
  readonly unlinkedAttempts: number;
  readonly partialLinks: number;
  readonly unclassifiedRows: number;
  readonly unavailable?: string;
  readonly latest?: { readonly recordedAt: number; readonly fact: CompactionAttempt };
}
export type CompactionTicketMatch = (
  rootTaskId: string,
  taskId: string,
  ticketId: string,
) => boolean;

/** Fixed original raw byte prefix; linked auxiliary records are never added as a second token bill. */
export async function readCompactionHistory(
  dir: string,
  sessionId: string,
  files: ModelViewFiles,
  matches: CompactionTicketMatch,
  signal?: AbortSignal,
): Promise<CompactionUsageHistory> {
  if (
    !sessionId ||
    sessionId === "." ||
    sessionId === ".." ||
    /[\0/\\:]/u.test(sessionId) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(sessionId)
  )
    throw new ConfigError("原压缩用量会话身份无效。");
  const path = join(dir, sessionId + ".jsonl");
  signal?.throwIfAborted();
  let file: HistorySource;
  try {
    file = await HistorySource.open(path, files, signal);
  } catch (cause) {
    if (cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT")
      return {
        source: "session-raw-compaction-attempts",
        bytes: 0,
        sha256: null,
        attempts: 0,
        linkedAttempts: 0,
        unlinkedAttempts: 0,
        partialLinks: 0,
        unclassifiedRows: 0,
        unavailable: "原会话轨迹尚不可用，压缩辅助用量未确认。",
      };
    throw new ConfigError("原压缩辅助用量读取未确认。", { cause });
  }
  let failure: unknown;
  try {
    const source = await historySourceInfo(file, path),
      size = Number(source.size);
    const digest = createHash("sha256"),
      seen = new Set<string>();
    let offset = 0,
      lineBytes = 0,
      attempts = 0,
      linkedAttempts = 0,
      partialLinks = 0,
      unclassifiedRows = 0;
    let filter = new CompactionHistoryRecord();
    let decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let latest: CompactionUsageHistory["latest"];
    const consume = (): void => {
      filter.push(decoder.decode());
      const parsed = filter.finish();
      if (parsed.failure !== undefined) {
        if (parsed.hasAttempt)
          throw new ConfigError("原压缩用量事实JSON损坏。", { cause: parsed.failure });
        unclassifiedRows++;
        if (!Number.isSafeInteger(unclassifiedRows))
          throw new ConfigError("未分类原轨迹行数超安全整数。", { cause: parsed.failure });
        return;
      }
      const raw = parsed.record;
      if (raw === undefined || Array.isArray(raw) || raw.name !== "codant_compaction_attempt")
        return;
      if (parsed.overflow) throw new ConfigError("原压缩用量字段超过解析预算，未采用裁切事实。");
      const record = recordSchema.parse(raw);
      if (seen.has(record.id)) throw new ConfigError("原压缩尝试身份重复，未猜测为一次计量。");
      seen.add(record.id);
      attempts++;
      if (!Number.isSafeInteger(attempts)) throw new ConfigError("压缩尝试数超安全整数。");
      const requests = record.requests;
      if (
        requests !== undefined &&
        requests.complete &&
        requests.ticketIds.length > 0 &&
        requests.ticketIds.every((id) => matches(requests.rootTaskId, requests.taskId, id))
      )
        linkedAttempts++;
      else if (requests !== undefined) partialLinks++;
      const fact: CompactionAttempt = {
        version: record.version,
        id: record.id,
        attempt: record.attempt,
        model: record.model,
        outcome: record.outcome,
        usage: record.usage,
        cache: record.cache,
        ...(record.finishReason === undefined ? {} : { finishReason: record.finishReason }),
        ...(record.requests === undefined ? {} : { requests: record.requests }),
      };
      latest = { recordedAt: record.ts, fact };
    };
    while (offset < size) {
      signal?.throwIfAborted();
      const chunk = await readHistoryBytes(file, offset, Math.min(8192, size - offset));
      digest.update(chunk);
      offset += chunk.length;
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start),
          end = lf === -1 ? chunk.length : lf;
        const segment = chunk.subarray(start, end);
        lineBytes += segment.length;
        if (lineBytes > 64 * 1024 * 1024) throw new ConfigError("原压缩轨迹单行超过64MiB。");
        filter.push(decoder.decode(segment, { stream: true }));
        if (lf === -1) break;
        if (lineBytes > 0) consume();
        filter = new CompactionHistoryRecord();
        decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        lineBytes = 0;
        start = lf + 1;
      }
    }
    if (lineBytes > 0) consume();
    const current = await historySourceInfo(file, path);
    if (
      current.dev !== source.dev ||
      current.ino !== source.ino ||
      current.size < source.size ||
      (current.size === source.size &&
        (current.mtimeNs !== source.mtimeNs || current.ctimeNs !== source.ctimeNs))
    )
      throw new ConfigError("原压缩辅助查询来源变化，未伪报固定事实。");
    signal?.throwIfAborted();
    return {
      source: "session-raw-compaction-attempts",
      bytes: size,
      sha256: digest.digest("hex"),
      attempts,
      linkedAttempts,
      unlinkedAttempts: attempts - linkedAttempts,
      partialLinks,
      unclassifiedRows,
      ...(latest === undefined ? {} : { latest }),
    };
  } catch (cause) {
    failure = cause;
    throw cause;
  } finally {
    try {
      await file.close();
    } catch (close) {
      throw new ConfigError("原压缩辅助读取关闭未确认，同owner保留。", {
        cause:
          failure === undefined
            ? close
            : new AggregateError([failure, close], "压缩读取与关闭均失败", { cause: failure }),
      });
    }
  }
}
