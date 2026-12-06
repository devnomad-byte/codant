import { redactEventText } from "./event-redaction.js";
import { taskQueryCursorSchema } from "./scheduler-protocol.js";
import type {
  TaskEvidenceResponse,
  TaskQueryCursor,
  TaskQueryRecord,
} from "./scheduler-protocol.js";
import { queryDigest, TaskQueryError } from "./task-query-source.js";
import type { TaskQueryPrefix } from "./task-query-source.js";

export const TASK_QUERY_RESULT_BYTES = 32 * 1024;
export interface RawQueryRecord {
  readonly journalSeq: number;
  readonly factIndex: number;
  readonly recordedAt: number;
  readonly command: string;
  readonly ownerTaskId: string;
  readonly observedGeneration?: number;
  readonly source: TaskQueryRecord["source"];
  readonly version: 0 | 1;
  readonly complete: boolean;
  readonly text: string;
}
export function decodeTaskQueryCursor(value: string): TaskQueryCursor {
  if (value.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(value))
    throw new TaskQueryError(-32602, "查询游标编码无效。");
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("Non-canonical cursor");
    return taskQueryCursorSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new TaskQueryError(-32602, "查询游标损坏或版本不支持。");
  }
}
export function encodeTaskQueryCursor(value: TaskQueryCursor): string {
  const encoded = Buffer.from(JSON.stringify(taskQueryCursorSchema.parse(value))).toString(
    "base64url",
  );
  if (encoded.length > 4096) throw new TaskQueryError(-32602, "查询身份超过游标预算。");
  return encoded;
}
export function recordCursor(
  prefix: TaskQueryPrefix,
  taskId: string,
  rootId: string,
  scope: TaskQueryCursor["scope"],
  record: RawQueryRecord,
  offset = 0,
): string {
  return encodeTaskQueryCursor({
    version: 1,
    projectionVersion: 1,
    scope,
    taskId,
    rootId,
    throughSeq: prefix.throughSeq,
    fingerprint: prefix.fingerprint,
    journalSeq: record.journalSeq,
    factIndex: record.factIndex,
    recordSource: record.source,
    recordDigest: queryDigest(record),
    offset,
  });
}
export function validBoundary(text: string, offset: number): boolean {
  if (offset < 0 || offset > text.length) return false;
  const before = text.charCodeAt(offset - 1),
    after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}
function boundary(text: string, offset: number): number {
  return validBoundary(text, offset) ? offset : offset - 1;
}
export function queryFrameFits(id: string, result: unknown): boolean {
  return (
    id.length <= 256 &&
    Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n", "utf8") <=
      TASK_QUERY_RESULT_BYTES
  );
}
export function assertQueryFrame(id: string, result: unknown): void {
  if (!queryFrameFits(id, result))
    throw new TaskQueryError(-32602, "查询结果或请求ID超过安全帧预算。");
}

/** Redact the complete original record before slicing; a credential cannot cross fragments. */
export async function evidenceRecordPage(
  records: AsyncIterable<RawQueryRecord>,
  input: {
    prefix: TaskQueryPrefix;
    taskId: string;
    rootId: string;
    cursor?: TaskQueryCursor;
    id: string;
    limit: number;
    scope: "evidence" | "projection";
  },
): Promise<TaskEvidenceResponse> {
  const { prefix, taskId, rootId, cursor, id, limit, scope } = input;
  if (
    cursor !== undefined &&
    (cursor.scope !== scope ||
      cursor.taskId !== taskId ||
      cursor.rootId !== rootId ||
      cursor.throughSeq !== prefix.throughSeq ||
      cursor.fingerprint !== prefix.fingerprint)
  )
    throw new TaskQueryError(-32602, "查询游标范围、原根或水位不一致。");
  const data: TaskQueryRecord[] = [];
  let matched = cursor === undefined;
  const make = (nextCursor?: string, pageRecords = data): TaskEvidenceResponse => ({
    status: "found",
    ...prefix,
    taskId,
    rootId,
    projectionVersion: 1,
    data: pageRecords,
    completePage: nextCursor === undefined,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
  let continuation: string | undefined;
  for await (const raw of records) {
    let start = 0;
    const text = redactEventText(raw.text);
    if (!matched && cursor !== undefined) {
      if (
        raw.journalSeq !== cursor.journalSeq ||
        raw.factIndex !== cursor.factIndex ||
        raw.source !== cursor.recordSource
      )
        continue;
      if (queryDigest(raw) !== cursor.recordDigest || !validBoundary(text, cursor.offset))
        throw new TaskQueryError(-32602, "原记录或游标文本位置已改变。");
      matched = true;
      start = cursor.offset;
      if (start === text.length) continue;
    }
    if (data.length >= limit) return make(continuation);
    const digest = queryDigest(raw);
    const candidate = (end: number): TaskQueryRecord => ({
      ...raw,
      text: text.slice(start, end),
      recordDigest: digest,
      offset: start,
      endOffset: end,
      recordLength: text.length,
      fragmentComplete: end === text.length,
    });
    let low = start,
      high = text.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const end = boundary(text, middle);
      const next = recordCursor(prefix, taskId, rootId, scope, raw, end);
      data.push(candidate(end));
      const fits = queryFrameFits(id, make(next));
      data.pop();
      if (fits) low = middle;
      else high = middle - 1;
    }
    const end = boundary(text, low);
    if (
      continuation !== undefined &&
      start === 0 &&
      end < text.length &&
      text.length <= TASK_QUERY_RESULT_BYTES
    ) {
      // Keep a complete record readable when only the preceding records crowd it out.
      const fullCursor = recordCursor(prefix, taskId, rootId, scope, raw, text.length);
      if (queryFrameFits(id, make(fullCursor, [candidate(text.length)]))) return make(continuation);
    }
    if (end === start && text.length > start) {
      if (data.length > 0) return make(continuation);
      throw new TaskQueryError(-32602, "原记录元数据超过帧预算。");
    }
    data.push(candidate(end));
    continuation = recordCursor(prefix, taskId, rootId, scope, raw, end);
    if (end < text.length) return make(continuation);
  }
  if (!matched) throw new TaskQueryError(-32602, "游标原记录不在固定前缀中。");
  const result = make();
  assertQueryFrame(id, result);
  return result;
}
