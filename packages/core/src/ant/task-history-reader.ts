import { join } from "node:path";
import { HistorySource } from "./history-source.js";
import { z } from "zod";
import { ConfigError } from "../model/types.js";
import { taskHistoryReadInputSchema } from "../context/task-history-schema.js";
import type {
  TaskHistoryFragment,
  TaskHistoryReadInput,
  TaskHistoryReadResult,
} from "../context/task-history-schema.js";
import type { ModelViewFiles } from "./model-view.js";
import { historySourceInfo, readHistoryBytes } from "./session-history-source.js";
import { TaskHistoryRecord } from "./task-history-record.js";
import type { TaskHistoryText } from "./task-history-record.js";
import {
  historyStamp,
  confirmTaskHistoryPrefix,
  sameTaskHistoryFile,
  taskHistoryCursorFailure,
  taskHistoryHash,
  taskHistoryIdentity,
  taskHistoryNotice,
} from "./task-history-source.js";
import type { TaskHistoryIdentity, TaskHistorySnapshot } from "./task-history-source.js";
import { readTaskContextHistory } from "./task-history-view.js";

const cursorSchema = z
  .object({
    version: z.literal(1),
    taskId: z.string(),
    rootTaskId: z.string(),
    kind: z.string(),
    source: z.string(),
    includeSearchSources: z.literal(true).optional(),
    viewId: z.string().optional(),
    sessionId: z.string().optional(),
    bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sha: z.string().regex(/^[a-f0-9]{64}$/u),
    dev: z.string().max(64),
    ino: z.string().max(64),
    line: z.number().int().nonnegative(),
    scan: z.number().int().nonnegative(),
    body: z.number().int().nonnegative(),
    consumed: z.number().int().nonnegative(),
  })
  .strict();
type Cursor = z.infer<typeof cursorSchema>;
interface Scan {
  start: number;
  pos: number;
  parser: TaskHistoryRecord;
  decoder: InstanceType<typeof TextDecoder>;
  done: boolean;
  failure?: string;
  next?: number;
}
interface State {
  scan: Scan;
  identity?: TaskHistoryIdentity;
  body?: Scan;
  queue: TaskHistoryText[];
  consumed: number;
  skip: number;
}
function scan(start: number, body = false, includeSearchSources = false): Scan {
  return {
    start,
    pos: start,
    parser: new TaskHistoryRecord(body, includeSearchSources),
    decoder: new TextDecoder("utf-8", { fatal: true }),
    done: false,
  };
}
/** At most 8KiB raw input; decoder/parser/carry belong to this bounded scan, never to an FD. */
async function step(
  file: HistorySource,
  captured: number,
  state: Scan,
  signal?: AbortSignal,
): Promise<TaskHistoryText[]> {
  signal?.throwIfAborted();
  const buffer = await readHistoryBytes(file, state.pos, Math.min(8192, captured - state.pos));
  const newline = buffer.indexOf(10);
  const end = newline < 0 ? buffer.length : newline;
  let output: TaskHistoryText[] = [];
  try {
    output = state.parser.push(state.decoder.decode(buffer.subarray(0, end), { stream: true }));
  } catch {
    state.failure = "记录不是有效 UTF-8，未公开正文";
  }
  state.pos += end + (newline < 0 ? 0 : 1);
  if (newline >= 0 || state.pos === captured) {
    state.done = true;
    state.next = state.pos;
    try {
      output.push(...state.parser.push(state.decoder.decode()));
    } catch {
      state.failure = "记录 UTF-8 截尾，未公开正文";
    }
    const finished = state.parser.finish();
    output.push(...finished.text);
    if (finished.failure !== undefined) state.failure ??= finished.failure;
    if (newline < 0) state.failure ??= "原 JSONL 最后一行未完成追加，尚未确认保存";
  }
  return output;
}
function encode(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}
function decode(input: TaskHistoryReadInput, sessionId?: string): Cursor | undefined {
  if (input.cursor === undefined) return;
  let cursor: Cursor;
  try {
    cursor = cursorSchema.parse(
      JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")),
    );
  } catch {
    return taskHistoryCursorFailure();
  }
  if (
    cursor.taskId !== input.taskId ||
    cursor.rootTaskId !== input.rootTaskId ||
    cursor.kind !== input.kind ||
    cursor.source !== input.source ||
    cursor.includeSearchSources !== input.includeSearchSources ||
    cursor.viewId !== input.viewId ||
    cursor.sessionId !== sessionId ||
    cursor.line > cursor.scan ||
    cursor.scan > cursor.bytes ||
    cursor.body < cursor.line ||
    cursor.body > cursor.scan
  )
    taskHistoryCursorFailure();
  return cursor;
}
function fragment(
  identity: TaskHistoryIdentity,
  lineOffset: number,
  text: TaskHistoryText,
): TaskHistoryFragment {
  const tool = /^toolCalls\.(\d+)\./u.exec(text.field);
  return {
    ...identity,
    kind: tool === null ? identity.kind : "tool",
    lineOffset,
    ...text,
    ...(tool === null ? {} : { toolIndex: Number(tool[1]) }),
    valid: text.valid ?? true,
  };
}
function fits(data: readonly TaskHistoryFragment[], addition: TaskHistoryFragment): boolean {
  return (
    data.length < 48 && Buffer.byteLength(JSON.stringify([...data, addition]), "utf8") <= 10 * 1024
  );
}

/** Original owner's reader. Eight bounded continuations accelerate browsing; cursors reconstruct cold. */
export class TaskHistoryReader {
  readonly #states = new Map<string, State>();
  readonly #proofs = new Map<string, { stamp: string; snapshot: TaskHistorySnapshot }>();
  constructor(private readonly files: ModelViewFiles) {}

  async read(
    dir: string,
    original: TaskHistoryReadInput,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<TaskHistoryReadResult> {
    const input = taskHistoryReadInputSchema.parse(original);
    // Session IDs are host supplied, but still pass the same path segment validation.
    if (sessionId !== undefined) taskHistoryReadInputSchema.parse({ ...input, taskId: sessionId });
    const cursor = decode(input, sessionId);
    const path = join(dir, `${sessionId ?? input.taskId}.jsonl`);
    const base = {
      taskId: input.taskId,
      rootTaskId: input.rootTaskId,
      source: input.source,
      ...(sessionId === undefined ? {} : { sessionId, scope: "task" as const }),
    };
    signal?.throwIfAborted();
    let file: HistorySource;
    try {
      file = await HistorySource.open(path, this.files, signal);
    } catch (error) {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return {
          ...base,
          state: cursor === undefined ? "missing" : "source-changed",
          capturedBytes: cursor?.bytes ?? 0,
          data: [],
          progress: { readBytes: 0, totalBytes: cursor?.bytes ?? 0 },
          complete: true,
          reason: "原历史文件不存在；未创建新记录或恢复执行。",
        };
      throw error;
    }
    let primary: unknown;
    try {
      const info = await historySourceInfo(file, path),
        stamp = historyStamp(info);
      if (
        cursor !== undefined &&
        cursor.line > 0 &&
        cursor.line <= Number(info.size) &&
        (await readHistoryBytes(file, cursor.line - 1, 1))[0] !== 10
      )
        taskHistoryCursorFailure();
      const previous = this.#proofs.get(path);
      let snapshot: TaskHistorySnapshot = cursor ?? {
        bytes: Number(info.size),
        dev: String(info.dev),
        ino: String(info.ino),
        sha: "",
      };
      const proof =
        previous?.stamp === stamp &&
        previous.snapshot.bytes === snapshot.bytes &&
        (cursor === undefined || previous.snapshot.sha === cursor.sha);
      if (!sameTaskHistoryFile(info, snapshot)) return this.#changed(base, snapshot.bytes);
      if (proof) snapshot = previous.snapshot;
      else {
        const sha = await taskHistoryHash(file, snapshot.bytes, signal);
        if (cursor !== undefined && sha !== cursor.sha) return this.#changed(base, snapshot.bytes);
        snapshot = { ...snapshot, sha };
        if (!(await confirmTaskHistoryPrefix(file, path, info, snapshot, signal)))
          return this.#changed(base, snapshot.bytes);
        this.#proofs.delete(path);
        this.#proofs.set(path, { stamp, snapshot });
        while (this.#proofs.size > 8)
          this.#proofs.delete(this.#proofs.keys().next().value as string);
      }
      if (input.source === "context-view") {
        if (sessionId !== undefined)
          return {
            ...base,
            state: "missing",
            capturedBytes: snapshot.bytes,
            sourceSHA256: snapshot.sha,
            data: [],
            progress: { readBytes: 0, totalBytes: snapshot.bytes },
            complete: true,
            reason: "此 Task 使用原会话模型视图；请从会话历史入口查看。",
          };
        const result = await readTaskContextHistory(dir, input, snapshot, file, this.files, signal);
        if (!(await confirmTaskHistoryPrefix(file, path, info, snapshot, signal)))
          return this.#changed(base, snapshot.bytes);
        return result;
      }
      const result = await this.#page(file, input, snapshot, cursor, signal, sessionId);
      if (!(await confirmTaskHistoryPrefix(file, path, info, snapshot, signal)))
        return this.#changed(base, snapshot.bytes);
      return result;
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await file.close();
      } catch (error) {
        if (primary !== undefined)
          throw new AggregateError([primary, error], "历史读取和原 FD 关闭均未确认", {
            cause: primary,
          });
        throw error;
      }
    }
  }
  #changed(
    base: Pick<TaskHistoryReadResult, "taskId" | "rootTaskId" | "source">,
    bytes: number,
  ): TaskHistoryReadResult {
    return {
      ...base,
      state: "source-changed",
      capturedBytes: bytes,
      data: [],
      progress: { readBytes: 0, totalBytes: bytes },
      complete: true,
      reason: "原文件已替换、截断或捕获前缀已改变，请刷新历史。",
    };
  }
  async #page(
    file: HistorySource,
    input: TaskHistoryReadInput,
    snapshot: TaskHistorySnapshot,
    cursor: Cursor | undefined,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<TaskHistoryReadResult> {
    let state = input.cursor === undefined ? undefined : this.#states.get(input.cursor);
    if (input.cursor !== undefined) this.#states.delete(input.cursor);
    state ??= {
      scan: scan(cursor?.line ?? 0),
      queue: [],
      consumed: cursor?.consumed ?? 0,
      skip: cursor?.consumed ?? 0,
    };
    const data: TaskHistoryFragment[] = [];
    let scanned = 0,
      sessionWide = false;
    const start = state.scan.pos;
    // Reconstruct metadata state after eviction/restart; cursor itself contains no executable state.
    while (!state.scan.done && state.scan.pos < (cursor?.scan ?? 0))
      await step(file, snapshot.bytes, state.scan, signal);
    if (cursor !== undefined && state.scan.pos !== cursor.scan) taskHistoryCursorFailure();
    while (state.scan.start < snapshot.bytes && scanned < 128 * 1024 && data.length < 48) {
      signal?.throwIfAborted();
      if (!state.scan.done) {
        const before = state.scan.pos;
        await step(file, snapshot.bytes, state.scan, signal);
        scanned += state.scan.pos - before;
        if (!state.scan.done) continue;
      }
      if (state.identity === undefined) {
        const parsed = taskHistoryIdentity(state.scan.parser, input, sessionId);
        const reason = state.scan.failure ?? parsed.reason;
        sessionWide ||= parsed.legacy === true;
        if (reason !== undefined || parsed.skip === true) {
          if (reason !== undefined) {
            const notice = taskHistoryNotice(state.scan.start, reason);
            if (!fits(data, notice)) break;
            data.push(notice);
          }
          state = { scan: scan(state.scan.next as number), queue: [], consumed: 0, skip: 0 };
          continue;
        }
        if (parsed.identity === undefined) throw new ConfigError("Missing confirmed raw identity");
        state.identity = parsed.identity;
        state.body = scan(state.scan.start, true, input.includeSearchSources === true);
        // Ordinary output stays chunked; source mode may retain one bounded observation until paged.
        while (state.body.pos < (cursor?.body ?? state.scan.start)) {
          state.queue.push(...(await step(file, snapshot.bytes, state.body, signal)));
          if (state.body.done)
            state.queue.push({ field: "record", textOffset: 0, text: "", end: true });
          this.#skip(state);
          if (
            state.body.pos > (cursor?.body ?? 0) ||
            (state.queue.length > 0 && state.body.pos !== cursor?.body)
          )
            taskHistoryCursorFailure();
        }
      }
      const body = state.body;
      if (body === undefined) throw new ConfigError("Missing confirmed body reader");
      if (state.queue.length === 0 && !body.done) {
        const before = body.pos;
        state.queue.push(...(await step(file, snapshot.bytes, body, signal)));
        scanned += body.pos - before;
        if (body.done) state.queue.push({ field: "record", textOffset: 0, text: "", end: true });
      }
      while (state.queue.length > 0) {
        const text = state.queue[0] as TaskHistoryText;
        const units = text.text.length + (text.end ? 1 : 0);
        if (state.skip >= units) {
          state.skip -= units;
          state.queue.shift();
          continue;
        }
        if (state.skip > 0) {
          state.queue[0] = {
            ...text,
            text: text.text.slice(state.skip),
            textOffset: text.textOffset + state.skip,
          };
          state.skip = 0;
          continue;
        }
        const item = fragment(state.identity, state.scan.start, text);
        const systemSource =
          input.kind === "model" &&
          item.kind === "message" &&
          item.role === "system" &&
          text.field.startsWith("zhipuSource.");
        if (input.kind !== "all" && item.kind !== input.kind && !systemSource) {
          state.consumed += units;
          state.queue.shift();
          continue;
        }
        if (fits(data, item)) {
          data.push(item);
          state.consumed += units;
          state.queue.shift();
          continue;
        }
        let end = Math.min(text.text.length, 2048);
        while (end > 0) {
          if (/[\uD800-\uDBFF]/u.test(text.text[end - 1] ?? "")) end--;
          if (end === 0) break;
          const partial = { ...item, text: text.text.slice(0, end), end: false };
          if (fits(data, partial)) {
            data.push(partial);
            state.consumed += end;
            state.queue[0] = {
              ...text,
              text: text.text.slice(end),
              textOffset: text.textOffset + end,
            };
            break;
          }
          end = Math.floor(end / 2);
        }
        return this.#result(input, snapshot, state, data, sessionId, sessionWide);
      }
      if (body.done) {
        if (state.skip !== 0) taskHistoryCursorFailure();
        state = { scan: scan(state.scan.next as number), queue: [], consumed: 0, skip: 0 };
      }
    }
    if (state.scan.pos < start) taskHistoryCursorFailure();
    return this.#result(input, snapshot, state, data, sessionId, sessionWide);
  }
  #result(
    input: TaskHistoryReadInput,
    snapshot: TaskHistorySnapshot,
    state: State,
    data: TaskHistoryFragment[],
    sessionId?: string,
    sessionWide = false,
  ): TaskHistoryReadResult {
    const complete = state.scan.start >= snapshot.bytes;
    let nextCursor: string | undefined;
    if (!complete) {
      nextCursor = encode({
        version: 1,
        ...snapshot,
        taskId: input.taskId,
        rootTaskId: input.rootTaskId,
        kind: input.kind,
        source: input.source,
        ...(input.includeSearchSources === true ? { includeSearchSources: true } : {}),
        ...(input.viewId === undefined ? {} : { viewId: input.viewId }),
        ...(sessionId === undefined ? {} : { sessionId }),
        line: state.scan.start,
        scan: state.scan.pos,
        body: state.body?.pos ?? state.scan.start,
        consumed: state.consumed,
      });
      this.#states.set(nextCursor, state);
      while (this.#states.size > 8) this.#states.delete(this.#states.keys().next().value as string);
    }
    return {
      state: snapshot.bytes === 0 ? "empty" : "readable",
      taskId: input.taskId,
      rootTaskId: input.rootTaskId,
      source: input.source,
      capturedBytes: snapshot.bytes,
      sourceSHA256: snapshot.sha,
      data,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      progress: { readBytes: state.scan.pos, totalBytes: snapshot.bytes },
      complete,
      ...(sessionId === undefined
        ? {}
        : { sessionId, scope: sessionWide ? "session-wide" : "task" }),
    };
  }

  #skip(state: State): void {
    while (state.skip > 0 && state.queue.length > 0) {
      const text = state.queue[0] as TaskHistoryText;
      const units = text.text.length + (text.end ? 1 : 0);
      if (state.skip >= units) {
        state.skip -= units;
        state.queue.shift();
      } else {
        state.queue[0] = {
          ...text,
          text: text.text.slice(state.skip),
          textOffset: text.textOffset + state.skip,
        };
        state.skip = 0;
      }
    }
  }
}
