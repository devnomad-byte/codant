/**
 * IDE 桥客户端（DDD31 B2）：显式私密记录→ws 连接→JSON-RPC 请求配对+通知分发+退避重连。
 * 纯 Node（无 vscode import）——可测模块；extension.ts 是唯一 vscode 触点。
 */
import { dirname } from "node:path";
import { BridgeCallError, BridgeRpcOwner, BRIDGE_IO_MS } from "./bridge-rpc-owner.js";
import type {
  ApprovalNotice,
  ApprovalClosedNotification,
} from "@codant/api/approval-notice-protocol" with {
  "resolution-mode": "import",
};

import WebSocket from "ws";

import type { IdeBridgeRecordReader } from "@codant/api/ide-record-reader" with {
  "resolution-mode": "import",
};
import type { negotiateSessionProtocol } from "@codant/api/session-handshake" with {
  "resolution-mode": "import",
};
import type { SessionQueueClient } from "@codant/api/session-queue-client" with {
  "resolution-mode": "import",
};
import type { SessionQueueBodyClient } from "@codant/api/session-queue-body-client" with {
  "resolution-mode": "import",
};
import type { ModelCapacityClient } from "@codant/api/model-capacity-client" with {
  "resolution-mode": "import",
};

type RecordReader = IdeBridgeRecordReader;
type NegotiatedBridge = Awaited<ReturnType<typeof negotiateSessionProtocol>>;
type BridgeNegotiation = Partial<NegotiatedBridge> &
  Pick<NegotiatedBridge, "instanceId" | "protocolVersion" | "capabilities">;
const APPROVAL_SUBSCRIPTION_FAILURE = "审批终态订阅未确认；请检查后台服务后重新连接。";
const READ_ONLY_HISTORY_METHODS = new Set([
  "session/catalog",
  "session/historyOpen",
  "session/historyRead",
  "session/historyClose",
]);

class ApprovalSubscriptionError extends Error {
  constructor() {
    super(APPROVAL_SUBSCRIPTION_FAILURE);
  }
}

export interface BridgeInputQueue {
  readonly client: SessionQueueClient;
  readonly body: SessionQueueBodyClient;
}

export type BridgeStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface SessionEventWireLike {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface BridgeHandlers {
  onStatus(status: BridgeStatus, detail?: string, cause?: unknown): void;
  onSessionEvent(event: SessionEventWireLike): void;
  onSwarmEvent(event: unknown): void;
  onApprovalRequest(request: ApprovalNotice): void;
  onApprovalClosed?(notice: ApprovalClosedNotification): void;
}

/** 重连退避序列（1s/2s/5s 封顶——纯函数可测）。 */
export function backoffDelayMs(attempt: number): number {
  if (attempt <= 0) return 1000;
  if (attempt === 1) return 1000;
  if (attempt === 2) return 2000;
  return 5000;
}

interface BridgeObserver {
  readonly rpc: BridgeRpcOwner;
  readonly generation: number;
  readonly method: string;
  readonly listener: (params: unknown) => void;
}

export interface BridgeInputViewOwner {
  current(): boolean;
  sameOwner(): boolean;
  call(method: string, params: Record<string, unknown>, timeout?: number): Promise<unknown>;
  listen(listener: (params: unknown) => void): () => void;
  retire(reason: string): void;
}

export class BridgeClient {
  #ws: WebSocket | undefined;
  #rpc: BridgeRpcOwner | undefined;
  readonly #observers = new Map<symbol, BridgeObserver>();
  #ready = false;
  #approvalClosedEnabled = false;
  #negotiated: BridgeNegotiation | undefined;
  #inputQueue: BridgeInputQueue | undefined;
  #capacity: ModelCapacityClient | undefined;
  #attempt = 0;
  #closed = false;
  readonly #handlers: BridgeHandlers;
  readonly #recordPath: string;
  readonly #readOnlyHistory: boolean;
  #recordReader: RecordReader | undefined;
  #readerInitialization: Promise<RecordReader> | undefined;
  #closing: Promise<void> | undefined;
  #instanceId: string | undefined;
  #generation = 0;
  readonly #timers = new Set<NodeJS.Timeout>();

  constructor(
    recordPath: string,
    handlers: BridgeHandlers,
    options: { readonly readOnlyHistory?: boolean } = {},
  ) {
    this.#recordPath = recordPath;
    this.#handlers = handlers;
    this.#readOnlyHistory = options.readOnlyHistory === true;
  }

  get readOnlyHistory(): boolean {
    return this.#readOnlyHistory;
  }

  get generation(): number {
    return this.#generation;
  }
  get connected(): boolean {
    return !this.#closed && this.#ready && this.#rpc?.alive === true;
  }

  get negotiated(): BridgeNegotiation | undefined {
    return this.#negotiated;
  }
  /** The selected bridge record is validated as <private data root>/run/<record>. */
  get dataDirectory(): string {
    return dirname(dirname(this.#recordPath));
  }
  get inputQueue(): BridgeInputQueue | undefined {
    return this.connected ? this.#inputQueue : undefined;
  }

  get capacity(): ModelCapacityClient | undefined {
    return this.connected ? this.#capacity : undefined;
  }

  observeCapacity(listener: (seq: string) => void): () => void {
    const capacity = this.capacity;
    if (capacity === undefined) throw new Error("原桥容量协议未就绪。");
    return this.observe("model/capacityChanged", (params) => {
      const seq = capacity.changed({ jsonrpc: "2.0", method: "model/capacityChanged", params });
      if (seq !== undefined) listener(seq);
    });
  }

  connect(): void {
    if (this.#closed) return;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#ready = false;
    this.#negotiated = undefined;
    this.#inputQueue = undefined;
    this.#capacity = undefined;
    const generation = ++this.#generation;
    this.#handlers.onStatus(this.#attempt === 0 ? "connecting" : "reconnecting");
    void this.#connectSelected(generation).catch((error: unknown) => {
      if (generation !== this.#generation || this.#closed) return;
      this.#handlers.onStatus(
        "disconnected",
        "无法安全连接所选 IDE 桥记录，请核对记录及私密权限。",
        error,
      );
    });
  }

  async #connectSelected(generation: number): Promise<void> {
    if (this.#rpc !== undefined) await this.#rpc.close();
    if (generation !== this.#generation || this.#closed) return;
    // Exact API leaf avoids a CJS static import of ESM and keeps secrets in this host.
    this.#readerInitialization ??= import("@codant/api/ide-record-reader").then(
      ({ createIdeBridgeRecordReader }) => {
        const owner = createIdeBridgeRecordReader(this.#recordPath);
        this.#recordReader = owner;
        return owner;
      },
    );
    const owner = await this.#readerInitialization;
    if (generation !== this.#generation || this.#closed) return;
    const record = await owner.read();
    if (generation !== this.#generation || this.#closed) return;
    if (this.#instanceId !== undefined && this.#instanceId !== record.instanceId)
      throw new Error(
        "IDE bridge instance changed; explicitly select and recover the new instance",
      );
    this.#instanceId ??= record.instanceId;
    const [schemas, framing, approvals] = await Promise.all([
      import("@codant/api/protocol"),
      import("@codant/api/framing"),
      import("@codant/api/approval-notice-protocol"),
    ]);
    if (generation !== this.#generation || this.#closed) return;
    const ws = new WebSocket(`ws://127.0.0.1:${String(record.port)}`, {
      maxPayload: framing.MAX_FRAME_BYTES,
      handshakeTimeout: BRIDGE_IO_MS,
      followRedirects: false,
      perMessageDeflate: false,
      headers: {
        Authorization: `Bearer ${record.token}`,
        Host: `127.0.0.1:${String(record.port)}`,
      },
    });
    this.#ws = ws;
    const current = (): boolean =>
      generation === this.#generation && this.#ws === ws && !this.#closed;
    const rpc: BridgeRpcOwner = new BridgeRpcOwner(ws, schemas, framing.MAX_FRAME_BYTES, {
      notification: (method, params) => {
        if (!current() || !this.#ready || this.#readOnlyHistory) return;
        if (method === "session/inputChanged") {
          const accepted = this.#inputQueue?.client.changed(params);
          if (accepted === undefined) return;
          params = accepted;
        }
        if (method === "session/event")
          this.#handlers.onSessionEvent(schemas.sessionEventV13NotificationSchema.parse(params));
        else if (method === "approval/request")
          this.#handlers.onApprovalRequest(approvals.approvalNoticeSchema.parse(params));
        else if (method === "approval/closed") {
          if (!this.#approvalClosedEnabled) return;
          const notice = approvals.approvalClosedNotificationSchema.parse(params);
          this.#handlers.onApprovalClosed?.(notice);
        } else if (method === "session/taskAccepted")
          schemas.sessionTaskAcceptedNotificationSchema.parse(params);
        else if (method === "swarm/event") this.#handlers.onSwarmEvent(params);
        for (const observer of this.#observers.values())
          if (
            observer.rpc === rpc &&
            observer.generation === generation &&
            observer.method === method
          )
            observer.listener(params);
      },
      unavailable: (cause) => {
        for (const [key, observer] of this.#observers)
          if (observer.rpc === rpc) this.#observers.delete(key);
        if (!current()) return;
        this.#ready = false;
        this.#negotiated = undefined;
        if (this.#readOnlyHistory) {
          this.#handlers.onStatus("disconnected", "只读历史桥连接中断，请重新选择记录。", cause);
        } else {
          this.#handlers.onStatus("reconnecting", "原桥连接中断，保留原提交结果。", cause);
        }
      },
      drained: (reconnect, cause) => {
        if (!current() || this.#readOnlyHistory) return;
        if (!reconnect) {
          this.#handlers.onStatus("disconnected", "原桥协议未通过校验，请明确重新连接。", cause);
          return;
        }
        this.#attempt += 1;
        const timer = setTimeout(() => {
          this.#timers.delete(timer);
          if (current()) this.connect();
        }, backoffDelayMs(this.#attempt));
        timer.unref?.();
        this.#timers.add(timer);
      },
    });
    this.#rpc = rpc;
    ws.once("open", () => {
      if (generation !== this.#generation || this.#ws !== ws || this.#closed) return;
      void import("@codant/api/session-handshake")
        .then(async ({ negotiateSessionProtocol }) => {
          if (!current()) return;
          if (this.#readOnlyHistory) {
            const result = schemas.protocolSchemas.initializeInputQueueResponse.parse(
              await this.#call(
                "daemon/initialize",
                { protocolVersion: "0.14", requestPermissionCeiling: true, nonInteractive: true },
                true,
              ),
            );
            if (!current()) return;
            if (
              result.instanceId !== record.instanceId ||
              !result.capabilities.includes("session/history")
            )
              throw new Error("所选只读历史桥未确认原实例或历史能力。");
            this.#negotiated = {
              instanceId: result.instanceId,
              protocolVersion: result.protocolVersion,
              capabilities: ["session/history"],
            };
            this.#ready = true;
            this.#handlers.onStatus("connected");
            return;
          }
          let initializingVersion: unknown;
          const result = await negotiateSessionProtocol(
            {
              call: (method, params) => {
                if (method === "daemon/initialize") initializingVersion = params.protocolVersion;
                return this.#call(method, params, true);
              },
            },
            current,
            (error) => {
              if (
                initializingVersion !== "0.14" ||
                !(error instanceof BridgeCallError) ||
                error.kind !== "rejected" ||
                typeof error.cause !== "object" ||
                error.cause === null ||
                !("code" in error.cause) ||
                error.cause.code !== -32001
              )
                return false;
              // Rejected .14 options may continue; a rejected .13 must never reach .12.
              return true;
            },
            {
              nonInteractive: false,
              isInvalidInitializeParams: (error) =>
                error instanceof BridgeCallError &&
                error.kind === "rejected" &&
                typeof error.cause === "object" &&
                error.cause !== null &&
                "code" in error.cause &&
                error.cause.code === -32602,
            },
          );
          if (!current()) return;
          if (
            !["0.14", "0.13"].includes(result.protocolVersion) ||
            result.instanceId !== record.instanceId
          )
            throw new Error("Selected IDE bridge did not negotiate the original .14/.13 instance");
          this.#negotiated = result;
          this.#approvalClosedEnabled = false;
          try {
            approvals.approvalSubscribeResponseSchema.parse(
              await this.#call("approval/subscribe", {}, true),
            );
            if (!current()) return;
            this.#approvalClosedEnabled = true;
          } catch (cause) {
            if (
              !(cause instanceof BridgeCallError) ||
              cause.kind !== "rejected" ||
              typeof cause.cause !== "object" ||
              cause.cause === null ||
              !("code" in cause.cause) ||
              cause.cause.code !== -32601
            )
              throw new ApprovalSubscriptionError();
          }
          if (result.supportsInputQueue) {
            const [queue, body] = await Promise.all([
              import("@codant/api/session-queue-client"),
              import("@codant/api/session-queue-body-client"),
            ]);
            if (!current()) return;
            const client = queue.createSessionQueueClient({
              call: (method, params, timeout) =>
                current() && rpc.alive && this.#ready
                  ? rpc.call(method, params, timeout)
                  : Promise.reject(new BridgeCallError("not_sent", new Error("原桥已变化。"))),
              isCurrent: () => current() && rpc.alive && this.#ready,
              supportsInputQueue: true,
              interactive: true,
              isNotSent: (error) => error instanceof BridgeCallError && error.kind === "not_sent",
              getRpcError: (error) => {
                if (
                  !(error instanceof BridgeCallError) ||
                  error.kind !== "rejected" ||
                  typeof error.cause !== "object" ||
                  error.cause === null ||
                  !("code" in error.cause) ||
                  typeof error.cause.code !== "number"
                )
                  return undefined;
                return {
                  code: error.cause.code,
                  ...("data" in error.cause ? { data: error.cause.data } : {}),
                  ...("message" in error.cause && typeof error.cause.message === "string"
                    ? { message: error.cause.message }
                    : {}),
                };
              },
            });
            this.#inputQueue = { client, body: body.createSessionQueueBodyClient(client) };
          }
          const { ModelCapacityClient } = await import("@codant/api/model-capacity-client");
          if (!current()) return;
          this.#capacity = new ModelCapacityClient({
            instanceId: result.instanceId,
            supported: result.supportsModelCapacity,
            isCurrent: () => current() && rpc.alive && this.#ready,
            call: (method, params) =>
              current() && rpc.alive && this.#ready
                ? rpc.call(method, params)
                : Promise.reject(new BridgeCallError("not_sent", new Error("原桥已变化。"))),
          });
          this.#ready = true;
          this.#attempt = 0;
          this.#handlers.onStatus("connected");
        })
        .catch((error: unknown) => {
          if (!current()) return;
          this.#handlers.onStatus(
            "disconnected",
            error instanceof ApprovalSubscriptionError
              ? APPROVAL_SUBSCRIPTION_FAILURE
              : "所选 IDE 桥实例或协议校验失败，请升级或重新选择。",
            error,
          );
          void this.close().catch((closeFailure: unknown) => {
            this.#handlers.onStatus(
              "disconnected",
              "原桥记录资源未确认关闭，拒绝重新连接。",
              closeFailure,
            );
          });
        });
    });
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = BRIDGE_IO_MS,
    beforeSend?: () => void,
  ): Promise<T> {
    // The existing generic facade is retained; shared clients still parse their original strict DTOs.
    return this.#call(method, params, false, timeoutMs, beforeSend).then((value) => value as T);
  }

  #call(
    method: string,
    params: Record<string, unknown>,
    initializing: boolean,
    timeoutMs = BRIDGE_IO_MS,
    beforeSend?: () => void,
  ): Promise<unknown> {
    if (
      this.#readOnlyHistory &&
      !(initializing ? method === "daemon/initialize" : READ_ONLY_HISTORY_METHODS.has(method))
    )
      return Promise.reject(new BridgeCallError("not_sent", new Error("只读历史桥不支持此请求。")));
    const rpc = this.#rpc;
    if (this.#closed || (!initializing && !this.#ready) || rpc === undefined || !rpc.alive)
      return Promise.reject(new BridgeCallError("not_sent", new Error("原桥未就绪。")));
    return rpc.call(method, params, timeoutMs, beforeSend);
  }

  observe(method: string, listener: (params: unknown) => void): () => void {
    const rpc = this.#rpc;
    if (this.#readOnlyHistory || !this.connected || rpc === undefined || this.#observers.size >= 64)
      throw new Error("原桥观察归属不可用或已达到上限。");
    const key = Symbol(method);
    this.#observers.set(key, { rpc, generation: this.#generation, method, listener });
    return () => {
      this.#observers.delete(key);
    };
  }

  /** Capture the original RPC, so delayed input-view cleanup cannot retire a replacement. */
  captureInputViewOwner(): BridgeInputViewOwner {
    const rpc = this.#rpc;
    const generation = this.#generation;
    if (this.#readOnlyHistory || !this.connected || rpc === undefined)
      throw new Error("原桥输入观察连接未就绪。");
    const sameOwner = (): boolean =>
      !this.#closed && this.#rpc === rpc && this.#generation === generation && rpc.alive;
    const current = (): boolean => sameOwner() && this.#ready;
    return {
      current,
      sameOwner,
      call: (method, params, timeout) =>
        current()
          ? rpc.call(method, params, timeout)
          : Promise.reject(new BridgeCallError("not_sent", new Error("原桥输入观察连接已变化。"))),
      listen: (listener) => {
        if (!current() || this.#observers.size >= 64)
          throw new Error("原桥输入观察连接不可用或已达到上限。");
        const key = Symbol("session/inputViewChanged");
        this.#observers.set(key, {
          rpc,
          generation,
          method: "session/inputViewChanged",
          listener,
        });
        return () => {
          this.#observers.delete(key);
        };
      },
      retire: (reason) => {
        if (!sameOwner()) return;
        void rpc.retire(new Error(reason)).catch((cause: unknown) => {
          if (!this.#closed && this.#rpc === rpc && this.#generation === generation)
            this.#handlers.onStatus("disconnected", "原桥连接关闭未确认。", cause);
        });
      },
    };
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    this.#ready = false;
    this.#negotiated = undefined;
    this.#generation++;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#observers.clear();
    const readerDrain = (async () => {
      const owner = this.#recordReader ?? (await this.#readerInitialization);
      if (owner !== undefined) await owner.close();
    })();
    this.#closing = Promise.allSettled([this.#rpc?.close() ?? Promise.resolve(), readerDrain]).then(
      (outcomes) => {
        const failures = outcomes.flatMap((outcome) =>
          outcome.status === "rejected" ? [outcome.reason as unknown] : [],
        );
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, "原桥连接与记录关闭未确认。", { cause: failures[0] });
      },
    );
    return this.#closing;
  }
}
