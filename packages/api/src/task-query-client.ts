import {
  memoryUsageParamsSchema,
  memoryUsageResponseSchema,
  type MemoryUsageParams,
  type MemoryUsageResponse,
} from "./memory-usage-protocol.js";
import { initializeMemoryUsageResponseSchema } from "./protocol-initialization.js";
import { sandboxMethods } from "./sandbox-client.js";
import type { SandboxQueryMethod, SandboxQueryResult } from "./sandbox-client.js";
import { logMethods } from "./log-client.js";
import type { LogQueryMethod, LogQueryResult } from "./log-client.js";
import { initializeInputQueueResponseSchema } from "./protocol-initialization.js";
import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import {
  taskCatalogParamsSchema,
  taskCatalogResponseSchema,
  taskHistoryParamsSchema,
  taskHistoryResponseSchema,
  taskHistorySourceParamsSchema,
  taskHistorySourceResponseSchema,
  type TaskHistorySourceParams,
  type TaskHistoryBrowseResponse,
} from "./task-history-protocol.js";
import {
  initializeTaskHistoryResponseSchema,
  initializeTaskChangesResponseSchema,
} from "./protocol-initialization.js";
import {
  taskChangeListParamsSchema,
  taskChangeListResponseSchema,
  taskChangeReadParamsSchema,
  taskChangeReadResponseSchema,
} from "./task-change-protocol.js";
import { INPUT_QUEUE_PROTOCOL_VERSION } from "./session-queue-protocol.js";

import { runtimePaths } from "@codant/core/platform";

import { JsonLineDecoder, MAX_FRAME_BYTES } from "./framing.js";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { taskPlanParamsSchema, taskPlanResponseSchema } from "./task-plan-protocol.js";
import { sessionPlanParamsSchema, sessionPlanResponseSchema } from "./session-plan-protocol.js";
import {
  initializeV6ResponseSchema,
  initializeV12ResponseSchema,
  initializeV13ResponseSchema,
  HUNT_PROTOCOL_VERSION,
  taskGetParamsSchema,
  taskGetResponseSchema,
  SCHEDULER_PROTOCOL_VERSION,
  responseSchema,
} from "./protocol.js";
import {
  schedulerStatusParamsSchema,
  schedulerStatusResponseSchema,
  taskInspectParamsSchema,
  taskInspectResponseSchema,
  taskEvidenceParamsSchema,
  taskEvidenceResponseSchema,
} from "./scheduler-protocol.js";

import {
  taskArtifactListParamsSchema,
  taskArtifactListResponseSchema,
  taskArtifactReadParamsSchema,
  taskArtifactReadResponseSchema,
} from "./hunt-artifact-protocol.js";

const methods = {
  "scheduler/status": [schedulerStatusParamsSchema, schedulerStatusResponseSchema],
  "task/inspect": [taskInspectParamsSchema, taskInspectResponseSchema],
  "task/evidence": [taskEvidenceParamsSchema, taskEvidenceResponseSchema],
  "task/plan": [taskPlanParamsSchema, taskPlanResponseSchema],
  "session/plan": [sessionPlanParamsSchema, sessionPlanResponseSchema],
} as const;
export type TaskQueryMethod = keyof typeof methods;
export type TaskQueryResult<M extends TaskQueryMethod> = ReturnType<
  (typeof methods)[M][1]["parse"]
>;

const huntMethods = {
  "task/get": [taskGetParamsSchema, taskGetResponseSchema],
  "task/artifactList": [taskArtifactListParamsSchema, taskArtifactListResponseSchema],
  "task/artifactRead": [taskArtifactReadParamsSchema, taskArtifactReadResponseSchema],
} as const;
const historyMethods = {
  "task/catalog": [taskCatalogParamsSchema, taskCatalogResponseSchema],
  "task/history": [taskHistoryParamsSchema, taskHistoryResponseSchema],
} as const;
export type TaskHistoryQueryMethod = keyof typeof historyMethods;
export type TaskHistoryQueryResult<M extends TaskHistoryQueryMethod> = ReturnType<
  (typeof historyMethods)[M][1]["parse"]
>;
export function requestTaskHistoryQuery<M extends TaskHistoryQueryMethod>(
  method: M,
  params: unknown,
  dataDirectory?: string,
): Promise<TaskHistoryQueryResult<M>> {
  return requestReadQuery(method, params, dataDirectory);
}
/** Explicit CLI source reads preserve the mode encoded by their cursor. */
export function requestTaskHistorySourceQuery(
  params: TaskHistorySourceParams,
  dataDirectory?: string,
): Promise<TaskHistoryBrowseResponse> {
  return requestReadQuery("task/history", params, dataDirectory, { historySources: true }).then(
    (result) => {
      const sources = taskHistorySourceResponseSchema.safeParse(result);
      return sources.success ? sources.data : taskHistoryResponseSchema.parse(result);
    },
  );
}
const changeMethods = {
  "task/changeList": [taskChangeListParamsSchema, taskChangeListResponseSchema],
  "task/changeRead": [taskChangeReadParamsSchema, taskChangeReadResponseSchema],
} as const;
export type TaskChangeQueryMethod = keyof typeof changeMethods;
export type TaskChangeQueryResult<M extends TaskChangeQueryMethod> = ReturnType<
  (typeof changeMethods)[M][1]["parse"]
>;
export function requestTaskChangeQuery<M extends TaskChangeQueryMethod>(
  method: M,
  params: unknown,
  dataDirectory?: string,
): Promise<TaskChangeQueryResult<M>> {
  return requestReadQuery(method, params, dataDirectory);
}
export function requestMemoryUsage(
  params: MemoryUsageParams = {},
  dataDirectory?: string,
): Promise<MemoryUsageResponse> {
  return requestReadQuery("memory/usage", params, dataDirectory);
}
const queryMethods = {
  "memory/usage": [memoryUsageParamsSchema, memoryUsageResponseSchema],
  ...methods,
  ...huntMethods,
  ...historyMethods,
  ...changeMethods,
  ...logMethods,
  ...sandboxMethods,
} as const;
export type HuntQueryMethod = keyof typeof huntMethods;
export type HuntQueryResult<M extends HuntQueryMethod> = ReturnType<
  (typeof huntMethods)[M][1]["parse"]
>;
type ReadQueryMethod = keyof typeof queryMethods;
type ReadQueryResult<M extends ReadQueryMethod> = ReturnType<(typeof queryMethods)[M][1]["parse"]>;
export function requestSandboxQuery<M extends SandboxQueryMethod>(
  method: M,
  params: unknown,
  dataDirectory?: string,
): Promise<SandboxQueryResult<M>> {
  return requestReadQuery(method, params, dataDirectory);
}
export function requestLogQuery<M extends LogQueryMethod>(
  method: M,
  params: unknown,
  dataDirectory?: string,
): Promise<LogQueryResult<M>> {
  return requestReadQuery(method, params, dataDirectory);
}
export function requestTaskQuery<M extends TaskQueryMethod>(
  method: M,
  params: unknown,
  dataDirectory?: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<TaskQueryResult<M>> {
  return requestReadQuery(method, params, dataDirectory, options);
}
export function requestHuntQuery<M extends HuntQueryMethod>(
  method: M,
  params: unknown,
  dataDirectory?: string,
): Promise<HuntQueryResult<M>> {
  return requestReadQuery(method, params, dataDirectory);
}

/** One explicit read, using the daemon's original source; never replays a failed request. */
async function requestReadQuery<M extends ReadQueryMethod>(
  method: M,
  params: unknown,
  dataDirectory?: string,
  options?: { signal?: AbortSignal; timeoutMs?: number; historySources?: boolean },
): Promise<ReadQueryResult<M>> {
  const [inputSchema, initialOutputSchema] =
      method === "task/history" && options?.historySources === true
        ? [taskHistorySourceParamsSchema, taskHistorySourceResponseSchema]
        : queryMethods[method],
    input = inputSchema.parse(params);
  const sourceInput =
    method === "task/history" && options?.historySources === true
      ? taskHistorySourceParamsSchema.parse(input)
      : undefined;
  let outputSchema = initialOutputSchema;
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (
    options?.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  )
    throw new Error("任务查询期限无效。");
  const deadline =
    options?.timeoutMs === undefined ? undefined : performance.now() + options.timeoutMs;
  const memoryUsage = method === "memory/usage",
    sandbox = Object.hasOwn(sandboxMethods, method),
    logs = Object.hasOwn(logMethods, method) || sandbox,
    hunt = Object.hasOwn(huntMethods, method),
    history = Object.hasOwn(historyMethods, method),
    changes = Object.hasOwn(changeMethods, method),
    daily = method === "task/plan" || method === "session/plan";
  return new Promise((resolve, reject) => {
    let socket: ReturnType<typeof createConnection>;
    try {
      socket = createConnection(runtimePaths(dataDirectory).endpoint);
    } catch (cause) {
      reject(new Error("无法连接后台任务查询服务。", { cause }));
      return;
    }
    const decoder = new JsonLineDecoder();
    let waiting = "init",
      settled = false,
      timer: NodeJS.Timeout;
    const finish = (value: ReadQueryResult<M> | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      socket.off("connect", connected);
      socket.off("data", data);
      socket.destroy();
      if (value instanceof Error) reject(value);
      else resolve(value);
    };
    const fail = (cause: unknown): void =>
      finish(cause instanceof Error ? cause : new Error("任务查询响应无效。"));
    const aborted = (): void =>
      fail(signal?.reason instanceof Error ? signal.reason : new Error("任务查询已中止。"));
    const arm = (): void => {
      clearTimeout(timer);
      const phaseLimit = history || changes || logs || memoryUsage ? 30_000 : 5_000;
      const remaining =
        deadline === undefined ? phaseLimit : Math.min(phaseLimit, deadline - performance.now());
      timer = setTimeout(
        () => fail(new Error("任务查询超时；原任务继续由后台监督，请按原ID查询。")),
        Math.max(0, remaining),
      );
    };
    const send = (id: string, rpc: string, value: unknown): void => {
      waiting = id;
      arm();
      try {
        const frame = JSON.stringify({ jsonrpc: "2.0", id, method: rpc, params: value }) + "\n";
        if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES)
          throw new Error("任务查询请求超出帧预算。");
        socket.write(frame);
      } catch (cause) {
        fail(cause);
      }
    };
    function connected(): void {
      if (!settled)
        send("init", "daemon/initialize", {
          protocolVersion:
            history || changes || logs || memoryUsage
              ? INPUT_QUEUE_PROTOCOL_VERSION
              : daily
                ? DAILY_PROTOCOL_VERSION
                : hunt
                  ? HUNT_PROTOCOL_VERSION
                  : SCHEDULER_PROTOCOL_VERSION,
          ...(history
            ? { requestTaskHistory: true, requestPermissionCeiling: true, nonInteractive: true }
            : {}),
          ...(memoryUsage
            ? { requestMemoryUsage: true, requestPermissionCeiling: true, nonInteractive: true }
            : {}),
          ...(logs ? { requestPermissionCeiling: true, nonInteractive: true } : {}),
          ...(changes
            ? { requestTaskChanges: true, requestPermissionCeiling: true, nonInteractive: true }
            : {}),
        });
    }
    function data(chunk: Buffer): void {
      if (settled) return;
      try {
        for (const frame of decoder.push(chunk)) {
          if (settled) break;
          const reply = responseSchema.parse(JSON.parse(frame) as unknown);
          if (reply.id !== waiting) throw new Error("任务查询回执ID不符。");
          if ("error" in reply) {
            if (
              sourceInput !== undefined &&
              sourceInput.cursor === undefined &&
              waiting === "task-query" &&
              reply.error.code === -32602
            ) {
              const legacy: Record<string, unknown> = { ...sourceInput };
              delete legacy.includeSearchSources;
              outputSchema = taskHistoryResponseSchema;
              send("task-query-legacy", method, taskHistoryParamsSchema.parse(legacy));
              continue;
            }
            throw new Error(
              method === "task/history" &&
                options?.historySources === true &&
                waiting === "task-query" &&
                reply.error.code === -32602
                ? "后台不支持本来源查询或游标模式不匹配；请重新打开历史，或去掉 --sources 查看旧格式。"
                : reply.error.code === -32001 ||
                    reply.error.code === -32601 ||
                    (memoryUsage && waiting === "init" && reply.error.code === -32602)
                  ? memoryUsage
                    ? "后台不支持记忆用量查询，请升级 daemon 并重新连接。"
                    : logs
                      ? sandbox
                        ? "后台不支持沙箱诊断，请升级daemon或显式使用 --offline。"
                        : "后台不支持日志查询，请升级daemon或显式使用 --offline。"
                      : "后台不支持完整任务查询，请升级daemon后重试。"
                  : `任务查询失败（${reply.error.code}）：${reply.error.message}`,
            );
          }
          if (waiting === "init") {
            const peer = (
              memoryUsage
                ? initializeMemoryUsageResponseSchema
                : logs
                  ? initializeInputQueueResponseSchema
                  : changes
                    ? initializeTaskChangesResponseSchema
                    : history
                      ? initializeTaskHistoryResponseSchema
                      : daily
                        ? initializeV13ResponseSchema
                        : hunt
                          ? initializeV12ResponseSchema
                          : initializeV6ResponseSchema
            ).parse(reply.result);
            if (!logs && !(peer.capabilities as readonly string[]).includes(method))
              throw new Error("后台不支持该完整任务查询，请升级daemon后重试。");
            send("task-query", method, input);
          } else finish(outputSchema.parse(reply.result) as ReadQueryResult<M>);
        }
      } catch (cause) {
        fail(cause);
      }
    }
    socket.once("connect", connected);
    socket.on("data", data);
    socket.on("error", fail);
    socket.once("close", () => {
      fail(new Error("后台在任务查询回执前断开；请保留原ID。"));
      socket.off("error", fail);
    });
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) {
      aborted();
      return;
    }
    arm();
  });
}
