import { createConnection } from "node:net";

import { runtimePaths } from "@codant/core/platform";

import { JsonLineDecoder, MAX_FRAME_BYTES } from "./framing.js";
import { hookDiagnosticNotificationSchema } from "./hook-diagnostic-protocol.js";
import { responseSchema, approvalRespondResponseSchema } from "./protocol.js";
import {
  initializeSearchStatusExecResponseSchema,
  initializeV9ResponseSchema,
} from "./protocol-initialization.js";
import { EXEC_PROTOCOL_VERSION, EXEC_IO_TIMEOUT_MS, EXEC_METHODS } from "./exec-protocol.js";
import { createExecClient, type ExecClient, type ExecTransport } from "./exec-client.js";

export interface ExecApprovalNotice {
  readonly tool: string;
  readonly path: string;
  readonly preview?: string;
}
class ExecRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}
interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  timer: NodeJS.Timeout | undefined;
  writeConfirmed: boolean;
  response?: { result: unknown } | { error: ExecRpcError };
}

/** Native IPC is transport only; all accepted work belongs to the same daemon. */
export async function connectExecClient(
  options: {
    dataDirectory?: string;
    /** Applicable only before the initialized client is handed to its caller. */
    signal?: AbortSignal;
    onApproval?: (notice: ExecApprovalNotice) => void;
  } = {},
): Promise<{ client: ExecClient; readonly instanceId?: string; close(): Promise<void> }> {
  const { signal } = options;
  signal?.throwIfAborted();
  const socket = createConnection(runtimePaths(options.dataDirectory).endpoint);
  const decoder = new JsonLineDecoder();
  const pending = new Map<string, Pending>();
  const observers = new Set<(method: string, params: unknown) => void>();
  let connected = false,
    closed = false,
    ready = false,
    nextId = 0;
  let rejectConnect: ((error: unknown) => void) | undefined;
  let confirmSocketClosed!: () => void;
  const socketClosed = new Promise<void>((resolve) => {
    confirmSocketClosed = resolve;
  });

  const closeTransport = (
    cause: unknown = new Error("exec连接已关闭；已受理任务继续由daemon监督，请查询原ID。"),
  ): void => {
    if (closed) return;
    closed = true;
    ready = false;
    rejectConnect?.(cause);
    rejectConnect = undefined;
    for (const item of pending.values()) {
      if (item.timer !== undefined) clearTimeout(item.timer);
      item.reject(cause);
    }
    pending.clear();
    observers.clear();
    socket.destroy();
  };
  const abortConnect = (): void => closeTransport(signal?.reason);
  const waitForSocketClose = async (): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("原exec连接关闭未确认。")), EXEC_IO_TIMEOUT_MS);
        void socketClosed.then(resolve);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const finishResponse = (id: string, item: Pending): void => {
    if (!item.writeConfirmed || item.response === undefined) return;
    pending.delete(id);
    if (item.timer !== undefined) clearTimeout(item.timer);
    if ("error" in item.response) item.reject(item.response.error);
    else item.resolve(item.response.result);
  };
  const call: ExecTransport["call"] = (method, params) => {
    if (!connected || closed || pending.size >= 4)
      return Promise.reject(new Error("exec请求未派发：连接不可用或请求容量已满。"));
    let id: string, frame: string;
    try {
      if (!Number.isSafeInteger(nextId + 1)) throw new Error("exec request ID exhausted");
      id = `exec-${++nextId}`;
      frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      if (
        Buffer.byteLength(frame) > MAX_FRAME_BYTES ||
        socket.writableLength + Buffer.byteLength(frame) > MAX_FRAME_BYTES
      )
        throw new Error("exec请求未派发：原帧或写缓冲预算不足。");
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const item: Pending = {
        resolve,
        reject,
        writeConfirmed: false,
        timer: setTimeout(
          () => closeTransport(new Error("exec写入确认超时；结果未知，勿重复提交。")),
          EXEC_IO_TIMEOUT_MS,
        ),
      };
      pending.set(id, item);
      try {
        socket.write(frame, (error) => {
          if (closed || pending.get(id) !== item) return;
          if (error) {
            closeTransport(error);
            return;
          }
          item.writeConfirmed = true;
          if (item.timer !== undefined) clearTimeout(item.timer);
          // A business run has no arbitrary 30-second completion limit.
          item.timer =
            method === "exec/run"
              ? undefined
              : setTimeout(
                  () =>
                    closeTransport(new Error(`exec请求 ${method} 回执超时；结果未知，勿重播。`)),
                  EXEC_IO_TIMEOUT_MS,
                );
          finishResponse(id, item);
        });
      } catch (error) {
        closeTransport(error);
      }
    });
  };
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      for (const frame of decoder.push(chunk)) {
        const value: unknown = JSON.parse(frame);
        if (value !== null && typeof value === "object" && "method" in value) {
          if (
            !("jsonrpc" in value) ||
            value.jsonrpc !== "2.0" ||
            "id" in value ||
            !("params" in value)
          )
            throw new Error("exec notification frame is invalid");
          const method = value.method,
            params = value.params;
          if (method === "approval/request") {
            if (
              params === null ||
              typeof params !== "object" ||
              !("approvalId" in params) ||
              typeof params.approvalId !== "string" ||
              params.approvalId.length > 256 ||
              params.approvalId.length === 0
            )
              throw new Error("exec approval identity is invalid");
            const approvalId = params.approvalId;
            // Settle through the original approval owner immediately; no interactive grant exists.
            const denial = call("approval/respond", { approvalId, decision: "denied" });
            try {
              options.onApproval?.({
                tool: "tool" in params && typeof params.tool === "string" ? params.tool : "unknown",
                path: "path" in params && typeof params.path === "string" ? params.path : "unknown",
                ...("preview" in params && typeof params.preview === "string"
                  ? { preview: params.preview }
                  : {}),
              });
            } finally {
              void denial
                .then((result) => {
                  approvalRespondResponseSchema.parse(result);
                })
                .catch((error: unknown) => {
                  // The host may already have durably denied this noninteractive request.
                  if (!(error instanceof ExecRpcError) || error.code !== -32012)
                    closeTransport(error);
                });
            }
          } else if (method === "exec/taskAccepted" || method === "exec/event") {
            for (const observer of observers) observer(method, params);
          } else if (method === "hook/diagnostic") {
            // Configuration observations can arrive before the initialize reply.
            hookDiagnosticNotificationSchema.parse(params);
          } else throw new Error("unexpected exec notification");
          continue;
        }
        const response = responseSchema.parse(value);
        if (response.id === null) throw new Error("uncorrelated exec response");
        const item = pending.get(response.id);
        if (item === undefined || item.response !== undefined)
          throw new Error("duplicate or unknown exec response");
        item.response =
          "error" in response
            ? {
                error: new ExecRpcError(
                  response.error.code,
                  response.error.message,
                  response.error.data,
                ),
              }
            : { result: response.result };
        finishResponse(response.id, item);
      }
    } catch (error) {
      closeTransport(error);
    }
  });
  socket.on("error", closeTransport);
  socket.once("close", () => {
    closeTransport();
    confirmSocketClosed();
  });
  socket.once("end", () => closeTransport(new Error("exec连接结束；已受理任务状态请按原ID查询。")));
  let connectionTimer: NodeJS.Timeout | undefined;
  try {
    signal?.addEventListener("abort", abortConnect, { once: true });
    await new Promise<void>((resolve, reject) => {
      rejectConnect = reject;
      connectionTimer = setTimeout(
        () => closeTransport(new Error("无法连接daemon；请先运行codant serve。")),
        5000,
      );
      socket.once("connect", () => {
        if (connectionTimer !== undefined) clearTimeout(connectionTimer);
        if (closed) return;
        connected = true;
        rejectConnect = undefined;
        resolve();
      });
    });
    signal?.throwIfAborted();
    let supportsSearchStatusEvents = false;
    let initialized: ReturnType<typeof initializeV9ResponseSchema.parse>;
    try {
      const confirmed = initializeSearchStatusExecResponseSchema.parse(
        await call("daemon/initialize", {
          protocolVersion: EXEC_PROTOCOL_VERSION,
          requestSearchStatusEvents: true,
        }),
      );
      const { searchStatusEvents: _confirmed, ...legacy } = confirmed;
      void _confirmed;
      initialized = initializeV9ResponseSchema.parse(legacy);
      supportsSearchStatusEvents = true;
    } catch (error) {
      if (!(error instanceof ExecRpcError) || ![-32602, -32001].includes(error.code)) throw error;
      initialized = initializeV9ResponseSchema.parse(
        await call("daemon/initialize", { protocolVersion: EXEC_PROTOCOL_VERSION }),
      );
    }
    signal?.throwIfAborted();
    if (!EXEC_METHODS.every((method) => initialized.capabilities.includes(method)))
      throw new Error("daemon尚未接通完整exec运行时，请升级daemon/client。");
    ready = true;
    const client = createExecClient(
      {
        call,
        protocolVersion: initialized.protocolVersion,
        supportsSearchStatusEvents,
        isCurrent: () => ready && !closed,
        observe: (listener) => {
          if (!ready || closed || observers.size >= 4) throw new Error("exec observer unavailable");
          observers.add(listener);
          return () => {
            observers.delete(listener);
          };
        },
      },
      true,
    );
    return {
      client,
      instanceId: initialized.instanceId,
      async close() {
        closeTransport();
        await waitForSocketClose();
      },
    };
  } catch (error) {
    closeTransport(error);
    try {
      await waitForSocketClose();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "exec握手失败，原连接关闭未确认。", {
        cause: error,
      });
    }
    throw new Error("exec连接或完整0.9握手失败，任务未重复提交，请检查daemon版本与服务状态。", {
      cause: error,
    });
  } finally {
    signal?.removeEventListener("abort", abortConnect);
    if (connectionTimer !== undefined) clearTimeout(connectionTimer);
  }
}
