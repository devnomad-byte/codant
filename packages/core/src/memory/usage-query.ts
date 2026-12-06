import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { projectUsageTokens } from "../model/usage-tokens.js";
import {
  memoryUsageStartSchema,
  memoryUsageOutcomeSchema,
  memoryUsageEntrySchema,
  memoryUsageParamsSchema,
  memoryUsageResponseSchema,
} from "../context/memory-usage-schema.js";
import type {
  MemoryUsageParams,
  MemoryUsageResponse,
  MemoryUsageEntry,
} from "../context/memory-usage-schema.js";

const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cursorSchema = z
  .strictObject({
    version: z.literal(1),
    highwater: count,
    after: count,
    runId: z.uuid().nullable(),
  })
  .refine((value) => value.after <= value.highwater);
interface Row {
  seq: number;
  start: string | null;
  outcome: string | null;
  has_outcome: number;
}

/** A fixed start-sequence window; outcomes may subsequently become confirmed. */
export function queryMemoryUsage(db: DatabaseSync, input: MemoryUsageParams): MemoryUsageResponse {
  const params = memoryUsageParamsSchema.parse(input);
  const maximum = db
    .prepare("SELECT COALESCE(MAX(seq), 0) AS value FROM memory_usage_starts")
    .get() as { value: number };
  const highwater = count.parse(maximum.value);
  let cursor = { version: 1 as const, highwater, after: 0, runId: params.runId ?? null };
  if (params.cursor !== undefined) {
    if (!/^[A-Za-z0-9_-]+$/u.test(params.cursor)) throw new Error("后台用量游标格式无效");
    const raw = Buffer.from(params.cursor, "base64url");
    if (raw.toString("base64url") !== params.cursor) throw new Error("后台用量游标编码无效");
    cursor = cursorSchema.parse(JSON.parse(raw.toString("utf8")) as unknown);
    if (cursor.runId !== (params.runId ?? null) || cursor.highwater > highwater)
      throw new Error("后台用量游标不属于当前筛选或账目水位");
  }
  const limit = params.limit ?? 20;
  const rows = db
    .prepare(
      `
    SELECT s.seq,
      CASE WHEN length(s.record_json)<=8192 THEN s.record_json ELSE NULL END AS start,
      CASE WHEN length(o.record_json)<=4096 THEN o.record_json ELSE NULL END AS outcome,
      CASE WHEN o.ticket_id IS NULL THEN 0 ELSE 1 END AS has_outcome
    FROM memory_usage_starts s LEFT JOIN memory_usage_outcomes o ON o.ticket_id=s.ticket_id
    WHERE s.seq>? AND s.seq<=? AND (? IS NULL OR s.run_id=?) ORDER BY s.seq LIMIT ?
  `,
    )
    .all(cursor.after, cursor.highwater, cursor.runId, cursor.runId, limit + 1) as unknown as Row[];
  const data: MemoryUsageEntry[] = rows.slice(0, limit).map((row) => {
    if (row.start === null || (row.has_outcome === 1 && row.outcome === null))
      throw new Error("后台用量原始账目超界或损坏");
    const start = memoryUsageStartSchema.parse(JSON.parse(row.start) as unknown);
    const outcome =
      row.outcome === null
        ? undefined
        : memoryUsageOutcomeSchema.parse(JSON.parse(row.outcome) as unknown);
    if (outcome !== undefined && outcome.ticketId !== start.ticketId)
      throw new Error("后台用量结果与开始身份不一致");
    return memoryUsageEntrySchema.parse({
      ...start,
      seq: row.seq,
      ...(outcome ?? { state: "unconfirmed", tokens: projectUsageTokens(start.wire) }),
    });
  });
  for (;;) {
    const last = data.at(-1);
    const result = memoryUsageResponseSchema.parse({
      coverage: "since-enabled",
      highwater: cursor.highwater,
      data,
      ...(last !== undefined && rows.length > data.length
        ? {
            nextCursor: Buffer.from(JSON.stringify({ ...cursor, after: last.seq })).toString(
              "base64url",
            ),
          }
        : {}),
    });
    // Reserve outer JSON-RPC framing and the original bounded request ID.
    if (Buffer.byteLength(JSON.stringify(result), "utf8") <= 44 * 1024) return result;
    if (data.length <= 1) throw new Error("单条后台用量超过响应预算，未跳过原账目");
    data.pop();
  }
}
