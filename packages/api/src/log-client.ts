import {
  logStatusParamsSchema,
  logStatusResponseSchema,
  logListParamsSchema,
  logListResponseSchema,
  logReadParamsSchema,
  logReadResponseSchema,
} from "./log-protocol.js";
import type {
  LogStatusResponse,
  LogListParams,
  LogListResponse,
  LogReadParams,
  LogReadResponse,
} from "./log-protocol.js";

export const logMethods = {
  "log/status": [logStatusParamsSchema, logStatusResponseSchema],
  "log/list": [logListParamsSchema, logListResponseSchema],
  "log/read": [logReadParamsSchema, logReadResponseSchema],
} as const;
export type LogQueryMethod = keyof typeof logMethods;
export type LogQueryResult<M extends LogQueryMethod> = ReturnType<
  (typeof logMethods)[M][1]["parse"]
>;
export interface LogClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
}
export interface LogClient {
  status(): Promise<LogStatusResponse>;
  list(params: LogListParams): Promise<LogListResponse>;
  read(params: LogReadParams): Promise<LogReadResponse>;
}
/** Additive read methods: old daemons report method-not-found; never retry a failed call. */
export function createLogClient(connection: LogClientConnection): LogClient {
  const call = async <M extends LogQueryMethod>(
    method: M,
    params: unknown,
  ): Promise<LogQueryResult<M>> => {
    if (!connection.isCurrent()) throw new Error("日志查询连接已变化。");
    const input = logMethods[method][0].parse(params);
    const result = await connection.call(method, input, 30_000);
    if (!connection.isCurrent()) throw new Error("日志查询连接已变化，请重新查询。");
    if (new TextEncoder().encode(JSON.stringify(result)).length > 32768)
      throw new Error("日志页超过32KiB。");
    return logMethods[method][1].parse(result) as LogQueryResult<M>;
  };
  return {
    status: () => call("log/status", {}),
    async list(params) {
      const result = await call("log/list", params);
      if (params.cursor && result.nextCursor === params.cursor) throw new Error("日志游标未前进。");
      if (
        result.data.some(
          ({ fileId, record }) =>
            (params.date !== undefined && !fileId.startsWith(`${params.date}/`)) ||
            (params.kind !== undefined && !fileId.slice(11).startsWith(`${params.kind}-`)) ||
            (params.taskId !== undefined &&
              (!("taskId" in record) || record.taskId !== params.taskId)) ||
            (params.requestId !== undefined &&
              (!("requestId" in record) || record.requestId !== params.requestId)),
        )
      )
        throw new Error("日志页与筛选条件不符。");
      return result;
    },
    async read(params) {
      const result = await call("log/read", params);
      if (
        result.fileId !== params.fileId ||
        (params.cursor && result.nextCursor === params.cursor) ||
        result.toByte - result.fromByte !== new TextEncoder().encode(result.content).length ||
        result.toByte > result.capturedBytes
      )
        throw new Error("日志正文来源或游标不符。");
      return result;
    },
  };
}
