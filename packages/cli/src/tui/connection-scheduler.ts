import {
  schedulerStatusResponseSchema,
  taskInspectParamsSchema,
  taskInspectResponseSchema,
  taskEvidenceParamsSchema,
  taskEvidenceResponseSchema,
} from "@codant/api/protocol";
import type {
  TaskInspectParams,
  TaskEvidenceParams,
  TaskInspectResponse,
  TaskEvidenceResponse,
  SchedulerStatusResponse,
} from "@codant/api/protocol";

interface QueryClient {
  call<T>(
    method: string,
    params: Record<string, unknown>,
    timeout?: number,
    read?: (value: unknown) => T,
  ): Promise<T>;
}
/** Session-independent reads still belong to the exact connection that requested the page. */
export function schedulerReader(
  client: QueryClient,
  supported: boolean,
  isCurrent: () => boolean,
): {
  status(): Promise<SchedulerStatusResponse>;
  inspect(params: TaskInspectParams): Promise<TaskInspectResponse>;
  evidence(params: TaskEvidenceParams): Promise<TaskEvidenceResponse>;
} {
  const read = async <T>(
    method: string,
    params: Record<string, unknown>,
    parse: (value: unknown) => T,
  ): Promise<T> => {
    if (!supported) throw new Error("完整任务查询需要新版daemon，请升级并重新连接。");
    if (!isCurrent()) throw new Error("任务查询连接已变化；请按原ID查询。");
    const result = await client.call(method, params, 30_000, parse);
    if (!isCurrent()) throw new Error("任务查询连接已变化，上次成功页保留。");
    return result;
  };
  return {
    status: () =>
      read("scheduler/status", {}, (value) => schedulerStatusResponseSchema.parse(value)),
    inspect: (params) =>
      read("task/inspect", taskInspectParamsSchema.parse(params), (value) =>
        taskInspectResponseSchema.parse(value),
      ),
    evidence: (params) =>
      read("task/evidence", taskEvidenceParamsSchema.parse(params), (value) =>
        taskEvidenceResponseSchema.parse(value),
      ),
  };
}
