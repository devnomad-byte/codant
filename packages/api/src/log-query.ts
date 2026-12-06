import { dataRoot } from "@codant/core/platform";
import { LogReader } from "./log-reader.js";
import { MemoryDetailReader } from "./memory-detail-reader.js";
import { createLogClient, logMethods } from "./log-client.js";
import type { LogQueryMethod, LogQueryResult } from "./log-client.js";
import { requestLogQuery as requestOnlineLogQuery } from "./task-query-client.js";

export class LogReadCloseError extends AggregateError {
  constructor(
    errors: unknown[],
    readonly confirmClose: () => Promise<void>,
  ) {
    super(errors, "日志读取原资源关闭未确认；不能声称查询已完整结束。");
  }
}

/** Local-only diagnostic query; never connects to or starts a daemon. */
export async function requestMemoryDetail(
  runId: string,
  dataDirectory?: string,
): Promise<Awaited<ReturnType<MemoryDetailReader["read"]>>> {
  const reader = new MemoryDetailReader(dataRoot(dataDirectory));
  let failure: unknown;
  let failed = false;
  try {
    return await reader.read(runId);
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await reader.close();
    } catch (error) {
      throw new LogReadCloseError(failed ? [failure, error] : [error], () => reader.close());
    }
  }
}

export async function requestLogQuery<M extends LogQueryMethod>(
  method: M,
  params: unknown,
  options: { readonly offline?: boolean; readonly dataDirectory?: string } = {},
): Promise<LogQueryResult<M>> {
  if (!options.offline) return requestOnlineLogQuery(method, params, options.dataDirectory);
  const reader = new LogReader(dataRoot(options.dataDirectory));
  let failure: unknown;
  try {
    const client = createLogClient({
      isCurrent: () => true,
      async call(rpc, input) {
        if (rpc === "log/status") return reader.status();
        if (rpc === "log/list") return reader.list(logMethods["log/list"][0].parse(input));
        if (rpc === "log/read") return reader.read(logMethods["log/read"][0].parse(input));
        throw new Error("未知日志查询。");
      },
    });
    const input = logMethods[method][0].parse(params);
    const result =
      method === "log/status"
        ? await client.status()
        : method === "log/list"
          ? await client.list(logMethods["log/list"][0].parse(input))
          : await client.read(logMethods["log/read"][0].parse(input));
    return logMethods[method][1].parse(result) as LogQueryResult<M>;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await reader.close();
    } catch (error) {
      throw new LogReadCloseError(failure === undefined ? [error] : [failure, error], () =>
        reader.close(),
      );
    }
  }
}
