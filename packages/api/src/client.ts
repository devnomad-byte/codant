import { createConnection } from "node:net";
export { SqliteRuntime, SqliteRuntimeError } from "@codant/core/sqlite-runtime";
export { requestOfflineMemoryUsage } from "./memory-usage-offline.js";
export { listMemoryResiduals, readMemoryResidual } from "@codant/core/memory";
export {
  requestMemoryUsage,
  requestTaskQuery,
  requestHuntQuery,
  requestTaskHistoryQuery,
  requestTaskHistorySourceQuery,
  requestTaskChangeQuery,
} from "./task-query-client.js";

import { z } from "zod";

import { runtimePaths } from "@codant/core/platform";

import { JsonLineDecoder } from "./framing.js";
import {
  initializeResponseSchema,
  initializeV3ResponseSchema,
  pingResponseSchema,
  PROTOCOL_VERSION,
  requestSchema,
  responseSchema,
  SHUTDOWN_PROTOCOL_VERSION,
  shutdownParamsSchema,
  shutdownResponseSchema,
} from "./protocol.js";
import type { PingResponse } from "./protocol.js";
import {
  memoryCardSchema,
  memoryForgetParamsSchema,
  memoryListParamsSchema,
  memoryShowParamsSchema,
  memoryCatalogParamsSchema,
  memoryCatalogResponseSchema,
  memoryReadParamsSchema,
  memoryReadResponseSchema,
  MEMORY_PROTOCOL_VERSION,
  initializeV5ResponseSchema,
  taskCancelParamsSchema,
  taskCancelResponseSchema,
  taskGetParamsSchema,
  taskGetResponseSchema,
  taskListParamsSchema,
  taskListResponseSchema,
} from "./protocol.js";

function parseDaemonReply(frame: string): z.infer<typeof responseSchema> | undefined {
  const value: unknown = JSON.parse(frame);
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !Object.hasOwn(value, "id")
  ) {
    requestSchema.parse(value);
    return undefined;
  }
  return responseSchema.parse(value);
}

const taskMethods = {
  "task/get": [taskGetParamsSchema, taskGetResponseSchema],
  "task/list": [taskListParamsSchema, taskListResponseSchema],
  "task/cancel": [taskCancelParamsSchema, taskCancelResponseSchema],
} as const;
type TaskMethod = keyof typeof taskMethods;
type TaskResult = ReturnType<(typeof taskMethods)[TaskMethod][1]["parse"]>;

// Human reads preserve existing fractional scores and additional card metadata.
const readableMemoryCard = memoryCardSchema
  .extend({
    importance: z.number().finite(),
    strength: z.number().finite(),
  })
  .passthrough();
const memoryMethods = {
  "memory/catalog": [memoryCatalogParamsSchema, memoryCatalogResponseSchema],
  "memory/read": [memoryReadParamsSchema, memoryReadResponseSchema],
  "memory/list": [
    memoryListParamsSchema,
    z.strictObject({
      cards: z.array(readableMemoryCard),
      currentScope: z.string().min(1),
    }),
  ],
  "memory/show": [memoryShowParamsSchema, readableMemoryCard.nullable()],
  "memory/forget": [memoryForgetParamsSchema, z.strictObject({ ok: z.boolean() })],
} as const;
type MemoryMethod = keyof typeof memoryMethods;
type MemoryResult = ReturnType<(typeof memoryMethods)[MemoryMethod][1]["parse"]>;

/** Acknowledges shutdown, not completion. Never retries a possibly accepted request. */
export async function requestDaemonShutdown(
  instanceId: string,
  dataDirectory?: string,
  ascii = false,
): Promise<void> {
  const input = shutdownParamsSchema.safeParse({ instanceId });
  if (!input.success)
    throw new Error(
      ascii
        ? "Invalid daemon instance ID. No shutdown request was sent."
        : "后台服务实例标识无效，未发送停止请求",
    );
  return new Promise((resolve, reject) => {
    let socket: ReturnType<typeof createConnection>;
    try {
      socket = createConnection(runtimePaths(dataDirectory).endpoint);
    } catch {
      reject(
        new Error(
          ascii
            ? "Could not connect to the daemon. No shutdown request was sent."
            : "无法连接后台服务，未发送停止请求",
        ),
      );
      return;
    }
    const decoder = new JsonLineDecoder();
    let waiting = "init",
      sent = false,
      rejected = false,
      settled = false;
    let timer: NodeJS.Timeout;
    const unsupported = ascii
      ? "The daemon does not support safe shutdown. Check the daemon version."
      : "后台服务不支持安全停止，请检查服务版本";
    const unknownOutcome = ascii
      ? " Shutdown outcome is unknown. Check daemon status before retrying."
      : "；停止结果未知，请检查服务状态，不要重复强制停止";
    function finish(error?: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("connect", connected);
      socket.off("data", data);
      socket.destroy();
      if (error !== undefined) reject(new Error(error + (sent && !rejected ? unknownOutcome : "")));
      else resolve();
    }
    function arm(): void {
      clearTimeout(timer);
      timer = setTimeout(
        () => finish(ascii ? "Shutdown request timed out (5 seconds)." : "停止请求超时（5秒）"),
        5_000,
      );
    }
    function send(id: string, method: string, params: unknown): void {
      waiting = id;
      arm();
      try {
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch {
        finish(ascii ? "Could not write the shutdown request." : "无法写入停止请求");
      }
    }
    function connected(): void {
      if (!settled)
        send("init", "daemon/initialize", { protocolVersion: SHUTDOWN_PROTOCOL_VERSION });
    }
    function data(chunk: Buffer): void {
      if (settled) return;
      try {
        for (const frame of decoder.push(chunk)) {
          if (settled) break;
          const reply = parseDaemonReply(frame);
          if (reply === undefined) continue;
          if (reply.id !== waiting) throw new Error("Unexpected reply");
          if ("error" in reply) {
            rejected = true;
            const refusal = ascii
              ? "The daemon rejected the shutdown request. Check the daemon state."
              : "后台服务拒绝停止请求，请检查实例状态";
            finish(waiting === "init" ? unsupported : refusal);
            return;
          }
          if (waiting === "init") {
            const owner = initializeV3ResponseSchema.parse(reply.result);
            if (owner.instanceId !== instanceId) {
              finish(
                ascii
                  ? "The daemon instance changed. No shutdown request was sent."
                  : "后台服务实例已变化，未发送停止请求",
              );
              return;
            }
            if (!owner.capabilities.includes("daemon/shutdown")) {
              finish(unsupported);
              return;
            }
            sent = true;
            send("shutdown", "daemon/shutdown", input.data);
          } else {
            if (shutdownResponseSchema.parse(reply.result).instanceId !== instanceId)
              throw new Error("Instance changed");
            finish();
          }
        }
      } catch {
        finish(ascii ? "Invalid daemon shutdown reply." : "后台服务停止回执无效");
      }
    }
    socket.once("connect", connected);
    socket.on("data", data);
    socket.on("error", () => finish(ascii ? "Daemon connection failed." : "后台服务连接失败"));
    socket.once("close", () =>
      finish(ascii ? "The daemon disconnected before the reply." : "后台服务在回执前断开连接"),
    );
    arm();
  });
}

/** One task query or explicit cancellation. Failed requests are never replayed. */
export async function requestTask(
  method: TaskMethod,
  params: unknown,
  dataDirectory?: string,
): Promise<TaskResult> {
  const [inputSchema, outputSchema] = taskMethods[method];
  const input = inputSchema.parse(params);
  return new Promise((resolve, reject) => {
    const socket = createConnection(runtimePaths(dataDirectory).endpoint);
    const decoder = new JsonLineDecoder();
    let waiting = "init";
    let sent = false;
    let rejected = false;
    let settled = false;
    let timer: NodeJS.Timeout;
    function finish(result: TaskResult | Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("connect", connected);
      socket.off("data", data);
      socket.destroy();
      if (result instanceof Error) {
        const id = "taskId" in input ? input.taskId : undefined;
        const detail =
          method === "task/cancel"
            ? `${sent && !rejected ? "; request outcome unknown" : ""}; inspect with codant task show ${id}`
            : "";
        reject(new Error(result.message + detail, { cause: result }));
      } else resolve(result);
    }
    function fail(error: unknown): void {
      finish(error instanceof Error ? error : new Error("Invalid daemon response"));
    }
    function arm(): void {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error("Task request timed out after 5 seconds")), 5_000);
    }
    function send(id: string, rpc: string, value: unknown): void {
      waiting = id;
      arm();
      try {
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, method: rpc, params: value }) + "\n");
      } catch (error) {
        fail(error);
      }
    }
    function connected(): void {
      send("init", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION });
    }
    function data(chunk: Buffer): void {
      if (settled) return;
      try {
        for (const frame of decoder.push(chunk)) {
          if (settled) break;
          const reply = parseDaemonReply(frame);
          if (reply === undefined) continue;
          if (reply.id !== waiting) throw new Error("Unexpected daemon response id");
          if ("error" in reply) {
            rejected = true;
            throw new Error(
              `Daemon rejected ${waiting === "init" ? "initialize" : method} (${reply.error.code}): ${reply.error.message}`,
            );
          }
          if (waiting === "init") {
            initializeResponseSchema.parse(reply.result);
            sent = true;
            send("task", method, input);
          } else finish(outputSchema.parse(reply.result));
        }
      } catch (error) {
        fail(error);
      }
    }
    socket.once("connect", connected);
    socket.once("error", fail);
    socket.once("close", () => {
      fail(new Error("Daemon disconnected before replying"));
      socket.off("error", fail);
    });
    socket.on("data", data);
    arm();
  });
}

/** One memory command. A negative reply can follow a partial deletion; never replay it. */
export async function requestMemory(
  method: MemoryMethod,
  params: unknown,
  dataDirectory?: string,
): Promise<MemoryResult> {
  const [inputSchema, outputSchema] = memoryMethods[method];
  const input = inputSchema.parse(params);
  const browsing = method === "memory/catalog" || method === "memory/read";
  return new Promise((resolve, reject) => {
    let socket: ReturnType<typeof createConnection>;
    try {
      socket = createConnection(runtimePaths(dataDirectory).endpoint);
    } catch (cause) {
      reject(new Error("无法连接后台服务，未发送记忆请求", { cause }));
      return;
    }
    const decoder = new JsonLineDecoder();
    let waiting = "init",
      sent = false,
      settled = false;
    let timer: NodeJS.Timeout;
    function finish(result: MemoryResult | Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("connect", connected);
      socket.off("data", data);
      socket.destroy();
      if (result instanceof Error) {
        const id = "id" in input ? input.id : "";
        const detail =
          method === "memory/forget" && sent
            ? `；删除结果未确认，请先运行 codant memory show ${id} 核实，再决定是否重试`
            : "";
        reject(new Error(result.message + detail, { cause: result }));
      } else resolve(result);
    }
    function fail(error: unknown): void {
      finish(error instanceof Error ? error : new Error("无效的后台记忆回执"));
    }
    function arm(): void {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error("记忆请求超时（5秒）")), 5_000);
    }
    function send(id: string, rpc: string, value: unknown): void {
      waiting = id;
      arm();
      try {
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, method: rpc, params: value }) + "\n");
      } catch (error) {
        fail(error);
      }
    }
    function connected(): void {
      send("init", "daemon/initialize", {
        protocolVersion: browsing ? MEMORY_PROTOCOL_VERSION : PROTOCOL_VERSION,
      });
    }
    function data(chunk: Buffer): void {
      if (settled) return;
      try {
        for (const frame of decoder.push(chunk)) {
          if (settled) break;
          const reply = parseDaemonReply(frame);
          if (reply === undefined) continue;
          if (reply.id !== waiting) throw new Error("后台记忆回执ID不匹配");
          if ("error" in reply)
            throw new Error(
              `后台拒绝${waiting === "init" ? "初始化" : method}（${reply.error.code}）：${reply.error.message}${browsing && waiting === "init" && reply.error.code === -32001 ? "；请升级daemon后重试" : ""}`,
            );
          if (waiting === "init") {
            const peer = (browsing ? initializeV5ResponseSchema : initializeResponseSchema).parse(
              reply.result,
            );
            if (!(peer.capabilities as readonly string[]).includes(method))
              throw new Error("后台服务不支持该记忆命令，请检查版本");
            sent = true;
            send("memory", method, input);
          } else finish(outputSchema.parse(reply.result));
        }
      } catch (error) {
        fail(error);
      }
    }
    socket.once("connect", connected);
    socket.on("error", fail);
    socket.once("close", () => {
      fail(new Error("后台在记忆回执前断开连接"));
      socket.off("error", fail);
    });
    socket.on("data", data);
    arm();
  });
}

/** daemon 命名管道/UDS 端点：CLI 层不允许直连 @codant/core，统一从这里取。 */
export function daemonEndpoint(dataDirectory?: string): string {
  return runtimePaths(dataDirectory).endpoint;
}

/** daemon 运行路径（DDD10 自动拉起/停止用）：锁文件与运行目录。 */
export function daemonPaths(dataDirectory?: string): {
  directory: string;
  lock: string;
  endpoint: string;
} {
  const paths = runtimePaths(dataDirectory);
  return { directory: paths.directory, lock: paths.lock, endpoint: paths.endpoint };
}

export async function pingDaemon(dataDirectory?: string): Promise<PingResponse> {
  const endpoint = runtimePaths(dataDirectory).endpoint;
  return new Promise<PingResponse>((resolve, reject) => {
    const socket = createConnection(endpoint);
    const decoder = new JsonLineDecoder();
    let waitingFor = "initialize";
    let instanceId: string | undefined;
    let settled = false;
    let timer: NodeJS.Timeout;

    function armDeadline(): void {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error("Daemon request timed out after 5 seconds")), 5000);
    }
    armDeadline();

    function fail(error: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    }

    socket.once("error", (error) =>
      fail(new Error(`Cannot connect to daemon; run codant serve first. ${error.message}`)),
    );
    socket.once("close", () => {
      fail(new Error("Daemon disconnected before replying"));
    });
    socket.once("connect", () => {
      if (settled) return;
      armDeadline();
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: waitingFor,
          method: "daemon/initialize",
          params: { protocolVersion: PROTOCOL_VERSION },
        }) + "\n",
      );
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      try {
        for (const frame of decoder.push(chunk)) {
          const response = parseDaemonReply(frame);
          if (response === undefined) continue;
          if (response.id !== waitingFor) throw new Error("Unexpected daemon response id");
          if ("error" in response)
            throw new Error(
              `Daemon rejected request (${response.error.code}): ${response.error.message}`,
            );
          if (waitingFor === "initialize") {
            instanceId = initializeResponseSchema.parse(response.result).instanceId;
            waitingFor = "ping";
            armDeadline();
            socket.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: waitingFor,
                method: "daemon/ping",
                params: {},
              }) + "\n",
            );
          } else {
            const result = pingResponseSchema.parse(response.result);
            if (result.instanceId !== instanceId)
              throw new Error("Daemon instance changed during handshake");
            clearTimeout(timer);
            settled = true;
            socket.destroy();
            resolve(result);
            return;
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error("Invalid daemon response"));
      }
    });
  });
}
