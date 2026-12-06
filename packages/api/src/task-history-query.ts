import {
  taskHistoryParamsSchema,
  taskHistoryResponseSchema,
  taskHistorySourceParamsSchema,
  taskHistorySourceResponseSchema,
  type TaskHistoryBrowseParams,
  type TaskHistoryBrowseResponse,
  type TaskHistoryResponse,
} from "./task-history-protocol.js";
import { assertQueryFrame } from "./task-query-pages.js";
import { TaskQueryError, type TaskQuerySource } from "./task-query-source.js";

/** Original creation provenance chooses the owner. No guessed session names or client paths. */
export async function queryTaskHistory(
  source: TaskQuerySource,
  input: TaskHistoryBrowseParams,
  id: string,
  signal?: AbortSignal,
): Promise<TaskHistoryBrowseResponse> {
  const requestedSources = taskHistorySourceParamsSchema.safeParse(input);
  const params = requestedSources.success
    ? requestedSources.data
    : taskHistoryParamsSchema.parse(input);
  const reply = (result: TaskHistoryResponse): TaskHistoryBrowseResponse =>
    requestedSources.success
      ? taskHistorySourceResponseSchema.parse({ ...result, sourceDetails: true })
      : result;
  assertQueryFrame(id, {});
  if (source.deps.store === undefined || source.deps.readTaskHistory === undefined)
    return reply({ status: "unsupported", reason: "宿主没有原 TaskStore 或任务历史资源owner。" });
  const prefix = source.prefix();
  let task: { rootTaskId: string; sessionId?: string } | undefined;
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      if (fact.kind !== "task.create" || fact.task.id !== params.taskId) continue;
      if (task !== undefined) throw new Error("原任务创建记录重复，不能选择历史来源");
      task = {
        rootTaskId: fact.task.rootTaskId,
        ...(fact.task.sessionSubmission === undefined
          ? {}
          : { sessionId: fact.task.sessionSubmission.sessionId }),
      };
    }
  if (task === undefined)
    return reply({
      status: "not-found",
      taskId: params.taskId,
      reason: "原 TaskStore 没有该任务；未猜测历史文件路径。",
    });
  const readInput = {
    ...params,
    rootTaskId: task.rootTaskId,
    kind: params.kind ?? "all",
    source: params.source ?? "raw",
  } as const;
  let cursorSession: unknown;
  if (params.cursor !== undefined) {
    try {
      const value: unknown = JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8"));
      if (value !== null && typeof value === "object" && !Array.isArray(value))
        cursorSession = (value as Record<string, unknown>).sessionId;
    } catch {
      throw new TaskQueryError(-32602, "任务历史游标格式无效。");
    }
  }
  if (
    cursorSession !== undefined &&
    (typeof cursorSession !== "string" || cursorSession !== task.sessionId)
  )
    throw new TaskQueryError(-32602, "历史游标不属于原任务提交会话。");
  const sessionReader = source.deps.readSessionTaskHistory;
  if (cursorSession !== undefined && sessionReader === undefined)
    return reply({
      status: "unsupported",
      reason: "原会话历史owner不可用，不能将会话游标改投任务文件。",
    });
  let history =
    typeof cursorSession === "string" && sessionReader !== undefined
      ? await sessionReader(cursorSession, readInput, signal)
      : await source.deps.readTaskHistory(readInput, signal);
  let sessionSource: Extract<TaskHistoryResponse, { status: "found" }>["sessionSource"];
  if (
    (history.state === "missing" || cursorSession !== undefined) &&
    task.sessionId !== undefined
  ) {
    sessionSource = {
      sessionId: task.sessionId,
      scope: "session",
      reason: "原任务由该会话提交；旧记录无法确证任务归属时仅标注会话范围。",
    };
    if (
      cursorSession === undefined &&
      source.deps.readSessionTaskHistory !== undefined &&
      // A scanned Task view lookup owns its missing/damaged reference result.
      (readInput.source === "raw" || history.progress.readBytes === 0)
    )
      history = await source.deps.readSessionTaskHistory(task.sessionId, readInput, signal);
  }
  const result = taskHistoryResponseSchema.parse({
    status: "found",
    ...prefix,
    taskId: params.taskId,
    rootTaskId: task.rootTaskId,
    history,
    ...(sessionSource === undefined ? {} : { sessionSource }),
  });
  const response = reply(result);
  assertQueryFrame(id, response);
  return response;
}
