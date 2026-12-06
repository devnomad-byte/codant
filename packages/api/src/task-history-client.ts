import {
  taskCatalogParamsSchema,
  taskCatalogResponseSchema,
  taskHistoryParamsSchema,
  taskHistoryResponseSchema,
  taskHistorySourceParamsSchema,
  taskHistorySourceResponseSchema,
  type TaskCatalogParams,
  type TaskCatalogResponse,
  type TaskHistoryBrowseParams,
  type TaskHistoryBrowseResponse,
} from "./task-history-protocol.js";

export interface TaskHistoryClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  readonly supported: boolean;
}
export interface TaskHistoryClient {
  readonly supported: boolean;
  catalog(params: TaskCatalogParams): Promise<TaskCatalogResponse>;
  history(params: TaskHistoryBrowseParams): Promise<TaskHistoryBrowseResponse>;
}

/** A saved cursor can be restored; each individual request belongs to its negotiated connection. */
export function createTaskHistoryClient(
  connection: TaskHistoryClientConnection,
): TaskHistoryClient {
  const current = (): void => {
    if (!connection.isCurrent()) throw new Error("历史查询连接已变化，请保留原页并重新连接。");
  };
  const read = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (!connection.supported) throw new Error("后台未协商持久任务历史，请升级并重新连接。");
    current();
    const result = await connection.call(method, params, 30_000);
    current();
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 32 * 1024)
      throw new Error("任务历史查询页超过32KiB，未显示该页。");
    return result;
  };
  return {
    get supported() {
      return connection.supported && connection.isCurrent();
    },
    async catalog(params) {
      const input = taskCatalogParamsSchema.parse(params);
      const result = taskCatalogResponseSchema.parse(await read("task/catalog", input));
      if (
        result.status === "found" &&
        input.cursor !== undefined &&
        result.nextCursor === input.cursor
      )
        throw new Error("目录游标未前进，已停止继续分页。");
      return result;
    },
    async history(params) {
      const requestedSources = taskHistorySourceParamsSchema.safeParse(params);
      let input: TaskHistoryBrowseParams = requestedSources.success
        ? requestedSources.data
        : taskHistoryParamsSchema.parse(params);
      let result: TaskHistoryBrowseResponse;
      if (requestedSources.success) {
        try {
          result = taskHistorySourceResponseSchema.parse(await read("task/history", input));
        } catch (error) {
          if (
            input.cursor !== undefined ||
            typeof error !== "object" ||
            error === null ||
            !("code" in error) ||
            error.code !== -32602
          )
            throw error;
          const legacy: Record<string, unknown> = { ...requestedSources.data };
          delete legacy.includeSearchSources;
          input = taskHistoryParamsSchema.parse(legacy);
          result = taskHistoryResponseSchema.parse(await read("task/history", input));
        }
      } else result = taskHistoryResponseSchema.parse(await read("task/history", input));
      if (result.status !== "unsupported" && result.taskId !== input.taskId)
        throw new Error("历史回执任务身份不一致。");
      if (result.status === "found") {
        if (
          result.history.taskId !== input.taskId ||
          result.history.rootTaskId !== result.rootTaskId ||
          result.history.source !== (input.source ?? "raw")
        )
          throw new Error("历史正文来源不一致。");
        if (input.cursor !== undefined && result.history.nextCursor === input.cursor)
          throw new Error("历史游标未前进，已停止继续分页。");
      }
      return result;
    },
  };
}
