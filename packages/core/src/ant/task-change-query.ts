import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type {
  TaskChangeContent,
  TaskChangeIdentity,
  TaskChangeListInput,
  TaskChangeListResult,
  TaskChangeReadInput,
  TaskChangeReadResult,
  TaskChangeRow,
} from "../context/task-change-schema.js";
import {
  taskChangeListResultSchema,
  taskChangeReadResultSchema,
} from "../context/task-change-schema.js";
import { CHANGE_FILE_BYTES, missingChangeFile } from "./task-change-files.js";
import type { TaskChangeFiles, ChangePrefix } from "./task-change-files.js";
import { taskChangeEntrySchema, taskChangeConfirmedSchema } from "./task-change-store.js";
import type { TaskChangeEntry } from "./task-change-store.js";
import { DIFF_MAX_LINES_PER_FILE, DIFF_MAX_TOTAL_CHARS, diffLines } from "./review-diff.js";

type WriteReviewIdentity = Pick<
  TaskChangeIdentity,
  "taskId" | "rootTaskId" | "agentId" | "generation" | "workspaceRoot"
>;
export interface TaskWriteReview {
  readonly text: string;
  readonly sourceSHA256: string;
  readonly entryIds: readonly string[];
  readonly files: readonly Readonly<{
    path: string;
    after: Readonly<Pick<TaskChangeContent, "bytes" | "sha256">> | null;
  }>[];
}

const prefixSchema = z.strictObject({
  bytes: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
const cursorSchema = z.strictObject({
  version: z.literal(1),
  filter: z.string().max(4096),
  prefix: prefixSchema,
  offset: z.int().nonnegative(),
});
type Cursor = z.infer<typeof cursorSchema>;
const encode = (cursor: Cursor): string =>
  Buffer.from(JSON.stringify(cursor)).toString("base64url");
function decode(raw: string, filter: string): Cursor {
  if (raw.length > 8192 || !/^[A-Za-z0-9_-]+$/u.test(raw)) throw new Error("成果游标无效");
  const parsed = cursorSchema.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  if (parsed.filter !== filter) throw new Error("成果游标不属于原任务/筛选/正文");
  return parsed;
}
/** Stable original catalog prefix; metadata streaming holds only the requested page. */
export class TaskChangeQuery {
  constructor(private readonly io: TaskChangeFiles) {}

  /** Review only the original file-tool bytes, without reopening the live workspace. */
  async writeReview(
    identity: WriteReviewIdentity,
    paths: ReadonlySet<string>,
    actionIds: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<TaskWriteReview> {
    const { taskId } = identity;
    const prefix = await this.io.prefix(taskId, undefined, signal, true);
    const latest = new Map<string, TaskChangeEntry>();
    const entries = new Set<string>();
    const confirmed = new Set<string>();
    const seenActions = new Set<string>();
    let turnId: string | undefined;
    for await (const record of this.io.journal(taskId, prefix, signal)) {
      const decoded = taskChangeEntrySchema.safeParse(record.value);
      if (!decoded.success) {
        const { entryId } = taskChangeConfirmedSchema.parse(record.value);
        if (entries.has(entryId)) {
          if (confirmed.has(entryId)) throw new Error("原文件成果确认记录重复。");
          confirmed.add(entryId);
        }
        continue;
      }
      const entry = decoded.data;
      const { row } = entry;
      if (row.identity.taskId !== taskId) throw new Error("原文件成果任务身份不匹配。");
      if (row.source !== "writes" || row.identity.generation !== identity.generation) continue;
      const action = row.identity.actionId;
      if (
        !paths.has(row.path) ||
        action === null ||
        !actionIds.has(action) ||
        row.identity.rootTaskId !== identity.rootTaskId ||
        row.identity.agentId !== identity.agentId ||
        row.identity.workspaceRoot !== identity.workspaceRoot ||
        row.identity.turnId === null ||
        (turnId !== undefined && turnId !== row.identity.turnId) ||
        row.state !== "prepared" ||
        entries.has(row.entryId)
      )
        throw new Error("原文件成果的会话、动作或路径未确认。");
      const previous = latest.get(row.path)?.row;
      const before = previous?.after;
      const step = entry.stepBefore;
      if (
        row.previousEntryId !== previous?.entryId ||
        row.continuity !== (previous === undefined ? "first" : "continuous") ||
        !isDeepStrictEqual(row.before, previous === undefined ? step : previous.before) ||
        (previous !== undefined &&
          (!confirmed.has(previous.entryId) ||
            before?.sha256 !== step?.sha256 ||
            before?.bytes !== step?.bytes ||
            before?.mode !== step?.mode ||
            before?.kind !== step?.kind))
      )
        throw new Error("原文件成果之间存在未确认写入或外部改动。");
      turnId = row.identity.turnId;
      entries.add(row.entryId);
      seenActions.add(action);
      latest.set(row.path, entry);
    }
    if (
      latest.size !== paths.size ||
      seenActions.size !== actionIds.size ||
      confirmed.size !== entries.size
    )
      throw new Error("原文件动作缺完整、已确认的成果归档。");

    const sections: string[] = [];
    let total = 0;
    const read = async (ref: TaskChangeContent | null): Promise<string> => {
      if (ref === null) return "";
      if (!ref.text || ref.bytes > CHANGE_FILE_BYTES) throw new Error("原文件成果不是有界文本。");
      const parts: Buffer[] = [];
      await this.io.pump(
        taskId,
        ref,
        async (raw) => {
          parts.push(raw);
        },
        signal,
      );
      return Buffer.concat(parts, ref.bytes).toString("utf8");
    };
    for (const [path, { row }] of latest) {
      signal.throwIfAborted();
      const lines = diffLines(await read(row.before), await read(row.after));
      if (row.before === null && row.after === null) continue;
      const change = row.after === null ? " (deleted)" : row.before === null ? " (created)" : "";
      if (lines.length === 0 && change === "") continue;
      if (lines.length > DIFF_MAX_LINES_PER_FILE)
        throw new Error("原文件差异超过单文件审查行数预算。");
      const section = `--- ${path}${change} ---\n${lines.join("\n")}`;
      total += section.length + (sections.length === 0 ? 0 : 2);
      if (total > DIFF_MAX_TOTAL_CHARS) throw new Error("原文件差异超过完整审查字符预算。");
      sections.push(section);
    }
    const final = await this.io.prefix(taskId, undefined, signal, true);
    if (!isDeepStrictEqual(final, prefix)) throw new Error("原文件成果在审查准备期间发生变化。");
    return Object.freeze({
      text: sections.join("\n\n"),
      sourceSHA256: prefix.sha256,
      entryIds: Object.freeze([...entries]),
      files: Object.freeze(
        [...latest].map(([path, { row }]) =>
          Object.freeze({
            path,
            after:
              row.after === null
                ? null
                : Object.freeze({ bytes: row.after.bytes, sha256: row.after.sha256 }),
          }),
        ),
      ),
    });
  }
  async #entry(
    taskId: string,
    entryId: string,
    prefix: ChangePrefix,
    signal?: AbortSignal,
  ): Promise<TaskChangeEntry | undefined> {
    let found: TaskChangeEntry | undefined;
    let successor: string | undefined;
    for await (const record of this.io.journal(taskId, prefix, signal)) {
      const entry = taskChangeEntrySchema.safeParse(record.value);
      if (entry.success) {
        if (entry.data.row.identity.taskId !== taskId) throw new Error("成果Task来源不符");
        if (entry.data.row.entryId === entryId) {
          if (found !== undefined) throw new Error("成果ID重复");
          found = entry.data;
        }
        if (
          entry.data.row.previousEntryId === entryId &&
          entry.data.row.continuity === "continuous" &&
          found !== undefined
        )
          successor = entry.data.row.entryId;
      } else {
        const fact = taskChangeConfirmedSchema.parse(record.value);
        if (found?.row.entryId === fact.entryId)
          found = { ...found, row: { ...found.row, state: "confirmed" } };
        if (found !== undefined && fact.entryId === successor)
          found = { ...found, row: { ...found.row, supersededBy: successor } };
      }
    }
    return found;
  }
  async list(input: TaskChangeListInput, signal?: AbortSignal): Promise<TaskChangeListResult> {
    z.uuid().parse(input.taskId);
    const limit = Math.max(1, Math.min(input.limit ?? 16, 16));
    const filter = JSON.stringify({
      taskId: input.taskId,
      source: input.source,
      generation: input.generation ?? null,
      turnId: input.turnId ?? null,
      limit,
    });
    const cursor = input.cursor === undefined ? undefined : decode(input.cursor, filter);
    const coverage =
      input.source === "writes"
        ? "file-tools-only"
        : input.source === "candidate"
          ? "candidate-tree"
          : "delivery-facts";
    const result: TaskChangeListResult = {
      status: "found",
      taskId: input.taskId,
      data: [],
      prefix: null,
      coverage,
      notice:
        input.source === "writes"
          ? "只覆盖真实文件工具回执；命令/MCP/hooks修改未由这些回执精确追踪。连续写入的旧项标为supersededBy，净差异保原起点；外部变化另列。"
          : input.source === "candidate"
            ? "候选并不表示已交付；完整来源与排除项沿原围猎工件。"
            : "交付以原逐操作事实为准；parent目标不表示用户工作区已发布。",
    };
    try {
      const prefix = await this.io.prefix(input.taskId, cursor?.prefix, signal);
      result.prefix = prefix;
      if (cursor !== undefined && cursor.offset > prefix.bytes)
        throw new Error("成果游标超过原水位");
      const picked = new Map<string, TaskChangeRow>();
      let next: number | undefined;
      const successors = new Map<string, string>();
      for await (const record of this.io.journal(input.taskId, prefix, signal)) {
        const entry = taskChangeEntrySchema.safeParse(record.value);
        if (entry.success) {
          const row = entry.data.row;
          if (row.identity.taskId !== input.taskId) throw new Error("成果Task来源不符");
          if (
            row.previousEntryId !== undefined &&
            row.continuity === "continuous" &&
            picked.has(row.previousEntryId)
          )
            successors.set(row.entryId, row.previousEntryId);
          if (
            record.offset < (cursor?.offset ?? 0) ||
            row.source !== input.source ||
            (input.generation !== undefined && row.identity.generation !== input.generation) ||
            (input.turnId !== undefined && row.identity.turnId !== input.turnId)
          )
            continue;
          if (
            next === undefined &&
            picked.size < limit &&
            Buffer.byteLength(JSON.stringify([...picked.values(), row])) <= 20 * 1024
          )
            picked.set(row.entryId, row);
          else next ??= record.offset;
        } else {
          const fact = taskChangeConfirmedSchema.parse(record.value),
            row = picked.get(fact.entryId);
          if (row !== undefined) picked.set(fact.entryId, { ...row, state: "confirmed" });
          const old = successors.get(fact.entryId);
          if (old !== undefined) {
            const prior = picked.get(old);
            if (prior !== undefined) picked.set(old, { ...prior, supersededBy: fact.entryId });
          }
        }
      }
      result.data = [...picked.values()];
      if (next !== undefined)
        result.nextCursor = encode({ version: 1, filter, prefix, offset: next });
      return taskChangeListResultSchema.parse(result);
    } catch (error) {
      signal?.throwIfAborted();
      return {
        ...result,
        data: [],
        status: missingChangeFile(error) ? "missing" : "source-changed",
        notice: missingChangeFile(error)
          ? "未保存可归因成果；可查看原任务步骤/工件及当前工作区。"
          : "成果原来源/水位未确认，未把部分内容当完整。",
      };
    }
  }
  async read(input: TaskChangeReadInput, signal?: AbortSignal): Promise<TaskChangeReadResult> {
    z.uuid().parse(input.taskId);
    z.uuid().parse(input.entryId);
    const filter = JSON.stringify({
      taskId: input.taskId,
      entryId: input.entryId,
      part: input.part,
    });
    const cursor = input.cursor === undefined ? undefined : decode(input.cursor, filter);
    const result: TaskChangeReadResult = {
      status: "found",
      taskId: input.taskId,
      entryId: input.entryId,
      part: input.part,
      encoding: "utf8",
      body: "",
      offset: cursor?.offset ?? 0,
      bytes: 0,
      totalBytes: 0,
      sha256: null,
      startLine: null,
      notice: "",
    };
    try {
      const prefix = await this.io.prefix(input.taskId, cursor?.prefix, signal);
      const entry = await this.#entry(input.taskId, input.entryId, prefix, signal);
      if (entry === undefined)
        return { ...result, status: "missing", notice: "原水位中没有该成果条目。" };
      result.row = entry.row;
      const ref = input.part === "diff" ? entry.diff : entry.row[input.part];
      if (ref === null)
        return {
          ...result,
          notice:
            input.part === "diff"
              ? "二进制没有文本diff；请选择before/after读取完整原字节。"
              : "该侧在原成果中不存在。",
        };
      const piece = await this.io.piece(input.taskId, ref, result.offset, signal);
      let raw = piece.raw;
      result.encoding = ref.text ? "utf8" : "base64";
      result.totalBytes = ref.bytes;
      result.sha256 = ref.sha256;
      result.startLine = piece.startLine;
      result.notice =
        entry.row.state === "prepared"
          ? "这是已保存的拟提交对照，尚无实际写入确认；禁止据此自动重放。"
          : entry.row.state === "unknown"
            ? "实际交付结果未确认。"
            : entry.row.continuity === "external-change"
              ? "前后回执间存在外部变化或未确认写入，不合并为独占成果。"
              : "不可变历史内容；当前磁盘可能已变化。";
      for (;;) {
        result.body = raw.toString(ref.text ? "utf8" : "base64");
        result.bytes = raw.length;
        if (result.offset + raw.length < ref.bytes)
          result.nextCursor = encode({
            version: 1,
            filter,
            prefix,
            offset: result.offset + raw.length,
          });
        if (Buffer.byteLength(JSON.stringify(result)) <= 30 * 1024) break;
        if (raw.length < 8) throw new Error("成果元数据超过完整帧预算");
        raw = raw.subarray(0, Math.floor(raw.length / 2));
        if (ref.text)
          for (let tail = 0; ; tail++) {
            try {
              new TextDecoder("utf-8", { fatal: true }).decode(raw);
              break;
            } catch {
              if (tail >= 3) throw new Error("成果UTF-8边界无效");
              raw = raw.subarray(0, -1);
            }
          }
      }
      return taskChangeReadResultSchema.parse(result);
    } catch (error) {
      signal?.throwIfAborted();
      return {
        ...result,
        status: missingChangeFile(error) ? "missing" : "source-changed",
        body: "",
        bytes: 0,
        notice: "原成果内容或水位已变化/不可读，未用当前磁盘替代。",
      };
    }
  }
}
