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
export interface TaskChangeClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  readonly supported: boolean;
}
export interface TaskChangeClient {
  readonly supported: boolean;
  list(params: TaskChangeListParams): Promise<TaskChangeListResponse>;
  read(params: TaskChangeReadParams): Promise<TaskChangeReadResponse>;
}
/** Query identity stays on every page, including reconnection; no task is resumed by a read. */
export function createTaskChangeClient(connection: TaskChangeClientConnection): TaskChangeClient {
  const current = (): void => {
    if (!connection.isCurrent()) throw new Error("成果查询连接已变化，请保留原页后重连。");
  };
  const call = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (!connection.supported) throw new Error("后台未协商任务成果审查。");
    current();
    const result = await connection.call(method, params, 30_000);
    current();
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 32 * 1024)
      throw new Error("成果页超过32KiB。");
    return result;
  };
  return {
    get supported() {
      return connection.supported && connection.isCurrent();
    },
    async list(params) {
      const input = taskChangeListParamsSchema.parse(params);
      const result = taskChangeListResponseSchema.parse(await call("task/changeList", input));
      if (
        result.taskId !== input.taskId ||
        result.data.some(
          (row) =>
            row.identity.taskId !== input.taskId ||
            row.identity.rootTaskId !== result.rootTaskId ||
            row.source !== (input.source ?? "writes") ||
            (input.generation !== undefined && row.identity.generation !== input.generation) ||
            (input.turnId !== undefined && row.identity.turnId !== input.turnId),
        )
      )
        throw new Error("成果目录身份/筛选不一致。");
      if (input.cursor !== undefined && result.nextCursor === input.cursor)
        throw new Error("成果目录游标未前进。");
      return result;
    },
    async read(params) {
      const input = taskChangeReadParamsSchema.parse(params);
      const result = taskChangeReadResponseSchema.parse(await call("task/changeRead", input));
      if (
        result.taskId !== input.taskId ||
        result.entryId !== input.entryId ||
        result.part !== input.part ||
        (result.row !== undefined &&
          (result.row.entryId !== input.entryId ||
            result.row.identity.taskId !== input.taskId ||
            result.row.identity.rootTaskId !== result.rootTaskId))
      )
        throw new Error("成果正文身份不一致。");
      if (input.cursor !== undefined && result.nextCursor === input.cursor)
        throw new Error("成果正文游标未前进。");
      const bytes =
        result.encoding === "utf8"
          ? new TextEncoder().encode(result.body).byteLength
          : Uint8Array.from(atob(result.body), (c) => c.charCodeAt(0)).length;
      if (
        bytes !== result.bytes ||
        (result.status === "found" && result.offset + bytes > result.totalBytes)
      )
        throw new Error("成果正文分片长度不符。");
      return result;
    },
  };
}
