import { z } from "zod";
import type { TaskCard } from "@codant/core/bus";
import { redactEventText } from "./event-redaction.js";
import { assertQueryFrame, queryFrameFits } from "./task-query-pages.js";
import { queryDigest, TaskQueryError, type TaskQuerySource } from "./task-query-source.js";
import {
  taskCatalogParamsSchema,
  taskCatalogResponseSchema,
  type TaskCatalogParams,
  type TaskCatalogResponse,
  type TaskCatalogEntry,
} from "./task-history-protocol.js";

const cursorSchema = z.strictObject({
  version: z.literal(1),
  scope: z.literal("task-catalog"),
  throughSeq: z.int().nonnegative(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  filter: z.string().regex(/^[a-f0-9]{64}$/u),
  journalSeq: z.int().positive(),
  factIndex: z.int().nonnegative(),
  taskId: z.string().min(1).max(256),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
});
type Cursor = z.infer<typeof cursorSchema>;
interface Candidate {
  task: Pick<
    TaskCard,
    | "id"
    | "rootTaskId"
    | "parentTaskId"
    | "status"
    | "title"
    | "createdAt"
    | "updatedAt"
    | "retryAttempt"
  >;
  journalSeq: number;
  factIndex: number;
  digest: string;
}
function decode(value: string): Cursor {
  try {
    return cursorSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown,
    );
  } catch {
    throw new TaskQueryError(-32602, "任务目录游标无效。");
  }
}
function sameBranch(task: TaskCard, params: TaskCatalogParams): boolean {
  const parent = params.parentTaskId ?? params.rootTaskId;
  return parent === undefined ? task.parentTaskId === undefined : task.parentTaskId === parent;
}
function compactTask(task: TaskCard): Candidate["task"] {
  return {
    id: task.id,
    rootTaskId: task.rootTaskId,
    status: task.status,
    title: task.title,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.parentTaskId === undefined ? {} : { parentTaskId: task.parentTaskId }),
    ...(task.retryAttempt === undefined ? {} : { retryAttempt: task.retryAttempt }),
  };
}

/** Bounded metadata projection over the verified journal, never a copy of the whole colony tree. */
export async function queryTaskCatalog(
  source: TaskQuerySource,
  input: TaskCatalogParams,
  id: string,
  signal?: AbortSignal,
): Promise<TaskCatalogResponse> {
  const params = taskCatalogParamsSchema.parse(input);
  assertQueryFrame(id, {});
  if (source.deps.store === undefined)
    return {
      status: "unsupported",
      reason: "宿主没有原 TaskStore，不能将当前在线列表冒充持久目录。",
    };
  const filter = queryDigest({
    rootTaskId: params.rootTaskId,
    parentTaskId: params.parentTaskId,
    status: params.status,
    query: params.query,
  });
  const after = params.cursor === undefined ? undefined : decode(params.cursor);
  if (after !== undefined && after.filter !== filter)
    throw new TaskQueryError(-32602, "目录游标筛选条件已变化，请重新读取第一页。");
  const prefix = source.prefix(after?.throughSeq, after?.fingerprint);
  const branch = params.parentTaskId ?? params.rootTaskId;
  let branchRoot: string | undefined;
  if (branch !== undefined) {
    let found = false;
    for await (const entry of source.entries(prefix, signal))
      for (const fact of entry.facts) {
        if (fact.kind !== "task.create" || fact.task.id !== branch) continue;
        if (found) throw new TaskQueryError(-32044, "目录父任务原创建记录重复。");
        found = true;
        branchRoot = fact.task.rootTaskId;
        if (params.rootTaskId !== undefined && branchRoot !== params.rootTaskId)
          throw new TaskQueryError(-32602, "父任务不属于所选原根。");
      }
    if (!found) throw new TaskQueryError(-32602, "原目录中不存在所选根或父任务。");
    if (branchRoot !== undefined) {
      let rootFound = false;
      for await (const entry of source.entries(prefix, signal))
        for (const fact of entry.facts) {
          if (fact.kind !== "task.create" || fact.task.id !== branchRoot) continue;
          if (
            rootFound ||
            fact.task.rootTaskId !== fact.task.id ||
            fact.task.parentTaskId !== undefined
          )
            throw new TaskQueryError(-32044, "原根的创建谱系无效。");
          rootFound = true;
        }
      if (!rootFound) throw new TaskQueryError(-32044, "原谱系缺少根任务。");
    }
  }
  if (after !== undefined) {
    let valid = false;
    for await (const entry of source.entries(prefix, signal)) {
      if (entry.journalSeq !== after.journalSeq) continue;
      const fact = entry.facts[after.factIndex];
      valid =
        fact?.kind === "task.create" &&
        fact.task.id === after.taskId &&
        queryDigest(fact) === after.digest &&
        sameBranch(fact.task, params);
      break;
    }
    if (!valid) throw new TaskQueryError(-32602, "目录游标原创建记录不一致。");
  }
  const data: TaskCatalogEntry[] = [];
  const base = { status: "found" as const, ...prefix, data };
  const limit = params.limit ?? 20;
  const encode = (item: Candidate): string =>
    Buffer.from(
      JSON.stringify({
        version: 1,
        scope: "task-catalog",
        throughSeq: prefix.throughSeq,
        fingerprint: prefix.fingerprint,
        filter,
        journalSeq: item.journalSeq,
        factIndex: item.factIndex,
        taskId: item.task.id,
        digest: item.digest,
      }),
    ).toString("base64url");
  let last: Candidate | undefined;
  for (;;) {
    const candidates: Candidate[] = [];
    let hasMore = false;
    for await (const entry of source.entries(prefix, signal)) {
      for (const [factIndex, fact] of entry.facts.entries()) {
        if (
          fact.kind !== "task.create" ||
          !sameBranch(fact.task, params) ||
          (after !== undefined &&
            (entry.journalSeq < after.journalSeq ||
              (entry.journalSeq === after.journalSeq && factIndex <= after.factIndex)))
        )
          continue;
        if (branchRoot !== undefined && fact.task.rootTaskId !== branchRoot)
          throw new TaskQueryError(-32044, "原子任务与父任务的根谱系不一致。");
        if (branch === undefined && fact.task.rootTaskId !== fact.task.id)
          throw new TaskQueryError(-32044, "原根任务身份不一致。");
        if (candidates.length === 50) {
          hasMore = true;
          break;
        }
        candidates.push({
          task: compactTask(fact.task),
          journalSeq: entry.journalSeq,
          factIndex,
          digest: queryDigest(fact),
        });
      }
      if (hasMore) break;
    }
    if (candidates.length === 0) break;
    const selected = new Map(candidates.map((value) => [value.task.id, value.task]));
    // These fields come from already committed original patches; unrelated dependencies never enter RAM.
    for await (const entry of source.entries(prefix, signal))
      for (const fact of entry.facts) {
        if (fact.kind !== "task.patch") continue;
        const task = selected.get(fact.id);
        if (task === undefined) continue;
        if (fact.set.status !== undefined) task.status = fact.set.status;
        if (fact.set.title !== undefined) task.title = fact.set.title;
        if (fact.set.updatedAt !== undefined) task.updatedAt = fact.set.updatedAt;
      }
    for (const candidate of candidates) {
      const task = candidate.task;
      if (
        (params.status === undefined || task.status === params.status) &&
        (params.query === undefined ||
          task.title.toLocaleLowerCase().includes(params.query.toLocaleLowerCase()))
      ) {
        if (data.length === limit) {
          if (last === undefined) throw new TaskQueryError(-32044, "目录分页缺少原创建位置。");
          const result = taskCatalogResponseSchema.parse({
            ...base,
            nextCursor: encode(last),
            complete: false,
          });
          assertQueryFrame(id, result);
          return result;
        }
        const live = source.deps.live(task.id);
        data.push({
          id: task.id,
          rootTaskId: task.rootTaskId,
          ...(task.parentTaskId === undefined ? {} : { parentTaskId: task.parentTaskId }),
          status: task.status,
          titlePreview: redactEventText(task.title).slice(0, 1024),
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          logicalTaskId: task.retryAttempt?.logicalTaskId ?? task.id,
          attempt: task.retryAttempt?.ordinal ?? 0,
          live: {
            source: live.source,
            observedAt: live.observedAt,
            owned: live.owned,
            ...(live.returned === undefined ? {} : { returned: live.returned }),
            ...(live.cancelRequested === undefined
              ? {}
              : { cancelRequested: live.cancelRequested }),
          },
        });
        if (!queryFrameFits(id, { ...base, nextCursor: encode(candidate), complete: false })) {
          data.pop();
          if (last === undefined) throw new TaskQueryError(-32602, "目录单条元数据超过帧预算。");
          return taskCatalogResponseSchema.parse({
            ...base,
            nextCursor: encode(last),
            complete: false,
          });
        }
      }
      last = candidate;
    }
    if (!hasMore) break;
    if (last === undefined) throw new TaskQueryError(-32044, "目录分页缺少原创建位置。");
    const result = taskCatalogResponseSchema.parse({
      ...base,
      nextCursor: encode(last),
      complete: false,
    });
    assertQueryFrame(id, result);
    return result;
  }
  const result = taskCatalogResponseSchema.parse({ ...base, complete: true });
  assertQueryFrame(id, result);
  return result;
}
