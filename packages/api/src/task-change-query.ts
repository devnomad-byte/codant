import type { TaskChangeRow } from "@codant/core/ant";
import {
  taskChangeListParamsSchema,
  taskChangeListResponseSchema,
  taskChangeReadParamsSchema,
  taskChangeReadResponseSchema,
  type TaskChangeListParams,
  type TaskChangeListResponse,
  type TaskChangeReadParams,
  type TaskChangeReadResponse,
} from "./task-change-protocol.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";
import { assertQueryFrame } from "./task-query-pages.js";

async function originalTask(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  taskId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  let root: string | null = null;
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      if (fact.kind !== "task.create" || fact.task.id !== taskId) continue;
      if (root !== null) throw new Error("原任务创建记录重复，成果来源不确定。");
      root = fact.task.rootTaskId;
    }
  return root;
}
/** At most one response page's claims are retained; ordinary evidence text cannot create a binding. */
async function bindRows(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  taskId: string,
  root: string,
  rows: readonly TaskChangeRow[],
  signal?: AbortSignal,
): Promise<void> {
  const needed = new Set(rows.map((row) => row.identity.generation + "\0" + row.identity.agentId));
  if (rows.some((row) => row.identity.taskId !== taskId || row.identity.rootTaskId !== root))
    throw new Error("成果附件不属于原任务/根任务。");
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      const lease = fact.kind === "task.patch" && fact.id === taskId ? fact.set.lease : undefined;
      if (lease !== undefined) needed.delete(lease.generation + "\0" + lease.agentId);
    }
  if (needed.size !== 0) throw new Error("成果附件缺同原任务世代/蚁身份领取来源。");
}
export async function queryTaskChangeList(
  source: TaskQuerySource,
  input: TaskChangeListParams,
  id: string,
  signal?: AbortSignal,
): Promise<TaskChangeListResponse> {
  const params = taskChangeListParamsSchema.parse(input),
    kind = params.source ?? "writes";
  assertQueryFrame(id, {});
  const empty = {
    taskId: params.taskId,
    data: [],
    prefix: null,
    rootTaskId: null,
    journal: null,
    coverage:
      kind === "writes"
        ? "file-tools-only"
        : kind === "candidate"
          ? "candidate-tree"
          : "delivery-facts",
  } as const;
  if (source.deps.store === undefined || source.deps.changes === undefined)
    return {
      ...empty,
      data: [],
      status: "unsupported",
      notice: "宿主没有任务成果存储与原 TaskStore。",
    };
  const prefix = source.prefix(),
    root = await originalTask(source, prefix, params.taskId, signal);
  if (root === null)
    return {
      ...empty,
      data: [],
      status: "missing",
      notice: "原 TaskStore 没有该任务；未猜测成果目录。",
    };
  const value = await source.deps.changes.list(
    {
      taskId: params.taskId,
      source: kind,
      ...(params.generation === undefined ? {} : { generation: params.generation }),
      ...(params.turnId === undefined ? {} : { turnId: params.turnId }),
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
      ...(params.limit === undefined ? {} : { limit: params.limit }),
    },
    signal,
  );
  await bindRows(source, prefix, params.taskId, root, value.data, signal);
  const result = taskChangeListResponseSchema.parse({
    ...value,
    rootTaskId: root,
    journal: prefix,
  });
  assertQueryFrame(id, result);
  return result;
}
export async function queryTaskChangeRead(
  source: TaskQuerySource,
  input: TaskChangeReadParams,
  id: string,
  signal?: AbortSignal,
): Promise<TaskChangeReadResponse> {
  const params = taskChangeReadParamsSchema.parse(input);
  assertQueryFrame(id, {});
  const empty = {
    taskId: params.taskId,
    entryId: params.entryId,
    part: params.part,
    rootTaskId: null,
    journal: null,
    encoding: "utf8",
    body: "",
    offset: 0,
    bytes: 0,
    totalBytes: 0,
    sha256: null,
    startLine: null,
  } as const;
  if (source.deps.store === undefined || source.deps.changes === undefined)
    return { ...empty, status: "unsupported", notice: "宿主没有任务成果存储与原 TaskStore。" };
  const prefix = source.prefix(),
    root = await originalTask(source, prefix, params.taskId, signal);
  if (root === null)
    return { ...empty, status: "missing", notice: "原 TaskStore 没有该任务；未猜测成果目录。" };
  const value = await source.deps.changes.read(
    {
      taskId: params.taskId,
      entryId: params.entryId,
      part: params.part,
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    },
    signal,
  );
  await bindRows(
    source,
    prefix,
    params.taskId,
    root,
    value.row === undefined ? [] : [value.row],
    signal,
  );
  const result = taskChangeReadResponseSchema.parse({
    ...value,
    rootTaskId: root,
    journal: prefix,
  });
  assertQueryFrame(id, result);
  return result;
}
