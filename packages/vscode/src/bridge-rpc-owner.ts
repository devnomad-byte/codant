import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";

import type { requestSchema, responseSchema } from "@codant/api/protocol" with {
  "resolution-mode": "import",
};

type WireSchemas = { requestSchema: typeof requestSchema; responseSchema: typeof responseSchema };
type Response = ReturnType<WireSchemas["responseSchema"]["parse"]>;
export const BRIDGE_IO_MS = 30_000;
const PENDING = 64,
  WRITES = 16,
  WRITE_BYTES = 1024 * 1024;

export class BridgeCallError extends Error {
  constructor(
    readonly kind: "not_sent" | "unknown" | "rejected",
    cause: unknown,
    readonly acquired: unknown = undefined,
  ) {
    super(
      kind === "not_sent"
        ? "请求尚未发送。"
        : kind === "rejected"
          ? "原请求被拒绝。"
          : "原请求结果未知，请查询原提交状态。",
      { cause },
    );
    this.name = "BridgeCallError";
  }
}
interface Pending {
  readonly id: string;
  readonly frame: string;
  readonly bytes: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly beforeSend?: (() => void) | undefined;
  started: boolean;
  written: boolean;
  response: Response | undefined;
}
interface Hooks {
  notification(method: string, params: unknown): void;
  unavailable(cause: unknown): void;
  drained(reconnect: boolean, cause: unknown): void;
}

/** One original socket, exact pending IDs and physically accepted write callbacks. */
export class BridgeRpcOwner {
  readonly #ws: WebSocket;
  readonly #schemas: WireSchemas;
  readonly #frameBytes: number;
  readonly #hooks: Hooks;
  readonly #pending = new Map<string, Pending>();
  readonly #retired = new Map<string, "completed" | "expired">();
  #queue: Pending[] = [];
  #current: Pending | undefined;
  #bytes = 0;
  #callbacks = 0;
  #live = true;
  #reconnect = true;
  #socketClosed = false;
  #failure: Error | undefined;
  #closeStarted = false;
  #closeState: "pending" | "fulfilled" | "unknown" = "pending";
  #closeTimer: NodeJS.Timeout | undefined;
  #writeTimer: NodeJS.Timeout | undefined;
  readonly #closing: Promise<void>;
  #resolveClose: (() => void) | undefined;
  #rejectClose: ((cause: Error) => void) | undefined;

  constructor(ws: WebSocket, schemas: WireSchemas, frameBytes: number, hooks: Hooks) {
    this.#ws = ws;
    this.#schemas = schemas;
    this.#frameBytes = frameBytes;
    this.#hooks = hooks;
    this.#closing = new Promise<void>((resolve, reject) => {
      this.#resolveClose = resolve;
      this.#rejectClose = reject;
    });
    // Observe rejection without replacing or fulfilling the original resource promise.
    void this.#closing.catch(() => undefined);
    ws.on("message", (data, binary) => {
      if (!this.#live) return;
      try {
        this.#receive(data, binary);
      } catch (cause) {
        this.#reconnect = false;
        this.#fault(cause);
      }
    });
    ws.on("error", (cause) => {
      this.#fault(cause);
    });
    ws.on("close", () => {
      this.#socketClosed = true;
      this.#fault(this.#failure ?? new Error("Original bridge socket closed"));
      this.#finishClose();
    });
  }

  get alive(): boolean {
    return this.#live && this.#ws.readyState === WebSocket.OPEN;
  }

  call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = BRIDGE_IO_MS,
    beforeSend?: () => void,
  ): Promise<unknown> {
    let frame: string, bytes: number, id: string;
    try {
      if (!this.alive) throw new Error("Original bridge socket is unavailable");
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
        throw new Error("Request deadline is outside the original bounded call range");
      if (
        this.#pending.size >= PENDING ||
        this.#queue.length + Number(this.#current !== undefined) >= WRITES
      )
        throw new Error("Original bridge pending/write budget exhausted");
      id = randomUUID();
      if (this.#pending.has(id) || this.#retired.has(id))
        throw new Error("Original request ID collision");
      frame = JSON.stringify(
        this.#schemas.requestSchema.parse({ jsonrpc: "2.0", id, method, params }),
      );
      bytes = Buffer.byteLength(frame, "utf8");
      if (bytes > this.#frameBytes || this.#bytes + bytes > WRITE_BYTES)
        throw new Error("Original bridge frame/write-byte budget exhausted");
    } catch (cause) {
      return Promise.reject(new BridgeCallError("not_sent", cause));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (entry === undefined) return;
        this.#fail(
          entry,
          new BridgeCallError(
            entry.started ? "unknown" : "not_sent",
            new Error("Original request deadline expired"),
            this.#acquired(entry),
          ),
        );
        if (entry.started && !entry.written)
          this.#fault(new Error("Original send callback deadline expired"));
      }, timeoutMs);
      timer.unref?.();
      const entry: Pending = {
        id,
        frame,
        bytes,
        resolve,
        reject,
        timer,
        beforeSend,
        started: false,
        written: false,
        response: undefined,
      };
      this.#pending.set(id, entry);
      this.#queue.push(entry);
      this.#bytes += bytes;
      this.#pump();
    });
  }

  #retire(id: string, state: "completed" | "expired"): void {
    this.#retired.set(id, state);
    if (this.#retired.size > PENDING * 2) {
      const oldest = this.#retired.keys().next().value;
      if (oldest !== undefined) this.#retired.delete(oldest);
    }
  }
  #acquired(entry: Pending): unknown {
    return entry.response !== undefined && "result" in entry.response
      ? entry.response.result
      : undefined;
  }
  #fail(entry: Pending, error: Error): void {
    if (this.#pending.get(entry.id) !== entry) return;
    this.#pending.delete(entry.id);
    clearTimeout(entry.timer);
    this.#retire(entry.id, "expired");
    if (!entry.started) {
      this.#queue = this.#queue.filter((queued) => queued !== entry);
      this.#bytes -= entry.bytes;
    }
    entry.reject(error);
  }
  #finish(entry: Pending): void {
    if (!entry.written || entry.response === undefined || this.#pending.get(entry.id) !== entry)
      return;
    this.#pending.delete(entry.id);
    clearTimeout(entry.timer);
    this.#retire(entry.id, "completed");
    if ("error" in entry.response)
      entry.reject(new BridgeCallError("rejected", entry.response.error));
    else entry.resolve(entry.response.result);
  }

  #pump(): void {
    if (!this.alive || this.#current !== undefined) return;
    const entry = this.#queue[0];
    if (entry === undefined) return;
    try {
      entry.beforeSend?.();
    } catch (cause) {
      this.#fail(entry, new BridgeCallError("not_sent", cause));
      this.#pump();
      return;
    }
    this.#queue.shift();
    this.#current = entry;
    entry.started = true;
    this.#callbacks++;
    this.#writeTimer = setTimeout(() => {
      this.#fault(new Error("Original write callback did not settle"));
    }, BRIDGE_IO_MS);
    this.#writeTimer.unref?.();
    let settled = false;
    const callback = (cause?: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(this.#writeTimer);
      this.#writeTimer = undefined;
      this.#callbacks--;
      this.#bytes -= entry.bytes;
      this.#current = undefined;
      if (cause != null) this.#fault(cause);
      else {
        entry.written = true;
        this.#finish(entry);
      }
      this.#pump();
      this.#finishClose();
    };
    try {
      this.#ws.send(entry.frame, { binary: false, compress: false }, callback);
    } catch (cause) {
      // A synchronous throw can follow a partially accepted write. It is not a callback.
      this.#fault(cause);
    }
  }

  #text(data: RawData, binary: boolean): string {
    if (binary) throw new Error("Bridge response must be a text frame");
    let bytes: Buffer;
    if (Array.isArray(data)) {
      let size = 0;
      for (const part of data) {
        size += part.byteLength;
        if (size > this.#frameBytes)
          throw new Error("Bridge response exceeds the original frame budget");
      }
      bytes = Buffer.concat(data, size);
    } else bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (bytes.byteLength > this.#frameBytes)
      throw new Error("Bridge response exceeds the original frame budget");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }
  #receive(data: RawData, binary: boolean): void {
    const value: unknown = JSON.parse(this.#text(data, binary));
    const response = this.#schemas.responseSchema.safeParse(value);
    if (response.success) {
      if (response.data.id === null) throw new Error("Unowned bridge error response");
      const entry = this.#pending.get(response.data.id);
      if (entry === undefined) {
        if (this.#retired.get(response.data.id) === "expired") return;
        throw new Error("Unknown or duplicate original bridge response ID");
      }
      if (!entry.started || entry.response !== undefined)
        throw new Error("Unexpected original bridge response");
      entry.response = response.data;
      this.#finish(entry);
      return;
    }
    const notification = this.#schemas.requestSchema.safeParse(value);
    if (!notification.success || notification.data.id !== undefined)
      throw new Error("Malformed original bridge envelope");
    this.#hooks.notification(notification.data.method, notification.data.params);
  }

  #fault(cause: unknown): void {
    this.#failure ??=
      cause instanceof Error ? cause : new Error("Original bridge transport failed", { cause });
    if (this.#live) {
      this.#live = false;
      for (const entry of this.#pending.values())
        this.#fail(
          entry,
          new BridgeCallError(
            entry.started ? "unknown" : "not_sent",
            this.#failure,
            this.#acquired(entry),
          ),
        );
      // Accepted in-flight bytes stay charged until the actual original callback.
      this.#queue = [];
      try {
        this.#hooks.unavailable(this.#failure);
      } catch (cause) {
        this.#reconnect = false;
        this.#failure = new AggregateError(
          [this.#failure, cause],
          "Bridge failure observer failed",
          { cause: this.#failure },
        );
      }
    }
    this.#beginClose();
  }
  #beginClose(): void {
    if (this.#closeStarted) {
      this.#finishClose();
      return;
    }
    this.#closeStarted = true;
    clearTimeout(this.#writeTimer);
    this.#writeTimer = undefined;
    this.#closeTimer = setTimeout(() => {
      if (this.#closeState !== "pending") return;
      this.#closeState = "unknown";
      this.#rejectClose?.(
        new Error("Original socket or accepted callbacks did not confirm physical closure", {
          cause: this.#failure,
        }),
      );
    }, BRIDGE_IO_MS);
    this.#closeTimer.unref?.();
    try {
      this.#ws.close();
    } catch (cause) {
      this.#failure ??=
        cause instanceof Error ? cause : new Error("Original socket close failed", { cause });
    }
    this.#finishClose();
  }
  #finishClose(): void {
    if (
      !this.#closeStarted ||
      this.#closeState !== "pending" ||
      !this.#socketClosed ||
      this.#callbacks !== 0
    )
      return;
    this.#closeState = "fulfilled";
    clearTimeout(this.#closeTimer);
    this.#closeTimer = undefined;
    this.#resolveClose?.();
    try {
      this.#hooks.drained(this.#reconnect, this.#failure);
    } catch (cause) {
      this.#failure = new AggregateError([this.#failure, cause], "Bridge drain observer failed", {
        cause: this.#failure,
      });
    }
  }
  retire(cause: Error): Promise<void> {
    this.#fault(cause);
    return this.#closing;
  }

  close(): Promise<void> {
    return this.retire(new Error("Original bridge owner was closed"));
  }
}
