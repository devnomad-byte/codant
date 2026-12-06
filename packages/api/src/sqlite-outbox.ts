import { Worker } from "node:worker_threads";
import { dataRoot } from "@codant/core/runtime-paths";

import { clientOutboxEnvelopeSchema } from "./client-outbox-schema.js";
import type {
  ClientOutboxEnvelope,
  ClientOutboxReceipt,
  ClientOutboxTarget,
} from "./client-outbox-schema.js";
import type { QueuedInputBody } from "./session-queue-protocol.js";
import { SessionQueueClientError } from "./session-queue-client.js";
import { SqliteOutboxError } from "./sqlite-outbox-contract.js";
import { SqliteOutboxRuntime } from "./sqlite-outbox-runtime.js";
import type {
  SqliteOutboxCommand,
  SqliteOutboxRecovery,
  SqliteOutboxSummary,
} from "./sqlite-outbox-contract.js";

export { SqliteOutboxError, SqliteOutboxRuntimeError } from "./sqlite-outbox-contract.js";
export {
  attemptFor,
  checkOutboxOriginal,
  outboxOriginalFingerprint,
  verifyOutboxReceipt,
} from "./client-outbox-schema.js";
export type {
  ClientOutboxEnvelope,
  ClientOutboxReceipt,
  ClientOutboxTarget,
} from "./client-outbox-schema.js";
export type { SqliteOutboxRecovery, SqliteOutboxSummary } from "./sqlite-outbox-contract.js";

type ReplyKind = "capacity" | "conflict" | "invalid" | "storage" | "unknown";
interface Request {
  readonly id: number;
  readonly command: SqliteOutboxCommand;
  readonly bytes: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

/** Owns one fixed worker and its original SQLite connection; recovery never transmits inputs. */
export class SqliteOutbox {
  readonly #root: string;
  readonly #runtime = new SqliteOutboxRuntime();
  readonly #drafts = new Set<SqliteOutboxDraft>();
  readonly #queue: Request[] = [];
  #worker: Worker | undefined;
  #exit: Promise<void> | undefined;
  #active: Request | undefined;
  #nextId = 0;
  #bytes = 0;
  #failure: unknown;
  #closing: Promise<void> | undefined;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  #stopping = false;
  #closeAck = false;

  constructor(dataDirectory?: string) {
    this.#root = dataRoot(dataDirectory);
  }

  create(raw: ClientOutboxEnvelope): SqliteOutboxDraft {
    if (this.#stopping) throw new Error("本地保稿已停止接收新稿。");
    this.#runtime.assertAvailable();
    const envelope = clientOutboxEnvelopeSchema.parse(raw);
    const owner = new SqliteOutboxDraft(
      envelope,
      (command) => this.#request(command),
      () => this.#drafts.delete(owner),
    );
    this.#drafts.add(owner);
    return owner;
  }

  list(sessionId?: string): Promise<SqliteOutboxSummary[]> {
    return this.#request({
      kind: "list",
      ...(sessionId === undefined ? {} : { sessionId }),
    }) as Promise<SqliteOutboxSummary[]>;
  }

  /** Null means only that no temporary row exists; it does not establish delivery status. */
  read(operationId: string): Promise<SqliteOutboxRecovery | null> {
    return this.#request({ kind: "read", operationId }) as Promise<SqliteOutboxRecovery | null>;
  }

  /** A recovered attempted row may retire only after checking its exact real daemon receipt. */
  confirm(operationId: string, receipt: ClientOutboxReceipt): Promise<void> {
    return this.#request({ kind: "confirm", operationId, receipt }) as Promise<void>;
  }

  /** This distinct worker command fails closed on older workers that lack row comparison. */
  confirmExact(
    operationId: string,
    receipt: ClientOutboxReceipt,
    fingerprint: string,
  ): Promise<void> {
    if (!/^[0-9a-f]{64}$/u.test(fingerprint))
      return Promise.reject(new SqliteOutboxError("invalid", "原保稿指纹无效，未清理。"));
    return this.#request({
      kind: "confirm-exact",
      operationId,
      receipt,
      fingerprint,
    }) as Promise<void>;
  }

  /** Called only after the user explicitly discards a draft whose refusal is certain. */
  async discardRefused(operationId: string): Promise<void> {
    await this.#request({ kind: "discard-refused", operationId });
    for (const draft of this.#drafts) draft.discarded(operationId);
  }

  /** Internal requests are already admitted by a draft before closing begins. */
  #request(command: SqliteOutboxCommand, internal = false): Promise<unknown> {
    try {
      if ((this.#stopping && !internal) || this.#failure !== undefined)
        throw new SqliteOutboxError("unknown", "本地保稿已关闭或原资源状态未确认。", this.#failure);
      const encoded = JSON.stringify(command);
      const bytes = Buffer.byteLength(encoded);
      if (
        this.#queue.length + (this.#active === undefined ? 0 : 1) >= 32 ||
        this.#bytes + bytes > 64 * 1024 * 1024
      )
        throw new SqliteOutboxError("capacity", "本地保稿请求已达上限；原输入保留。");
      const copied = JSON.parse(encoded) as SqliteOutboxCommand;
      this.#start();
      return new Promise((resolve, reject) => {
        this.#bytes += bytes;
        this.#queue.push({ id: ++this.#nextId, command: copied, bytes, resolve, reject });
        this.#dispatch();
      });
    } catch (error) {
      return Promise.reject(
        error instanceof SqliteOutboxError
          ? error
          : new SqliteOutboxError("unknown", "本地保稿请求状态未确认。", error),
      );
    }
  }

  #start(): void {
    if (this.#worker !== undefined) return;
    const worker = new Worker(new URL("./sqlite-outbox-worker.js", import.meta.url), {
      eval: false,
      execArgv: [],
      env: {},
      workerData: { root: this.#root },
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    });
    this.#worker = worker;
    this.#exit = new Promise((resolve) => {
      worker.once("exit", () => {
        if (!this.#closeAck) this.#fault(new Error("本地保稿工作线程意外退出。"));
        resolve();
      });
    });
    worker.on("message", (message: unknown) => this.#message(message));
    worker.on("messageerror", (error: unknown) => this.#fault(error));
    worker.on("error", (error: unknown) => this.#fault(error));
  }

  #dispatch(): void {
    if (this.#active !== undefined || this.#failure !== undefined) return;
    const next = this.#queue.shift();
    if (next === undefined) return;
    this.#active = next;
    try {
      this.#worker?.postMessage({ id: next.id, command: next.command });
    } catch (error) {
      this.#fault(error);
    }
  }

  #message(raw: unknown): void {
    const active = this.#active;
    if (
      active === undefined ||
      typeof raw !== "object" ||
      raw === null ||
      !("id" in raw) ||
      raw.id !== active.id ||
      !("ok" in raw) ||
      typeof raw.ok !== "boolean"
    ) {
      this.#fault(new Error("本地保稿响应身份不符。"));
      return;
    }
    this.#active = undefined;
    this.#bytes -= active.bytes;
    if (raw.ok) {
      if (active.command.kind === "close") this.#closeAck = true;
      active.resolve("value" in raw ? raw.value : undefined);
    } else if (
      "kind" in raw &&
      typeof raw.kind === "string" &&
      ["capacity", "conflict", "invalid", "storage", "unknown"].includes(raw.kind) &&
      "message" in raw &&
      typeof raw.message === "string" &&
      raw.message.length <= 256
    ) {
      active.reject(new SqliteOutboxError(raw.kind as ReplyKind, raw.message));
    } else {
      active.reject(new SqliteOutboxError("unknown", "本地保稿响应无法确认。"));
      this.#fault(new Error("Invalid outbox worker reply"));
      return;
    }
    this.#dispatch();
  }

  #fault(cause: unknown): void {
    if (this.#failure !== undefined) return;
    this.#failure = cause;
    // Retain the original worker, but do not trap the client process on an unconfirmed fault.
    this.#worker?.unref();
    const failure = new SqliteOutboxError(
      "unknown",
      "本地保稿工作线程状态未确认；不要自动重发。",
      cause,
    );
    const pending = [...(this.#active === undefined ? [] : [this.#active]), ...this.#queue];
    this.#active = undefined;
    this.#queue.length = 0;
    this.#bytes = 0;
    for (const item of pending) item.reject(failure);
  }

  close(remainingMs = 30_000): Promise<void> {
    if (this.#closing !== undefined) {
      if (remainingMs <= 0) {
        this.#worker?.unref();
        this.#closeTimer?.unref();
      }
      return this.#closing;
    }
    this.#stopping = true;
    const drafts = [...this.#drafts];
    for (const draft of drafts) draft.stop();
    if (remainingMs <= 0) {
      // The original close continues owning its resources, but must not keep the client alive.
      this.#worker?.unref();
      void this.#finishClose(drafts).catch(() => undefined);
      this.#closing = Promise.reject(
        new SqliteOutboxError("unknown", "本地保稿关闭已超时，原资源状态未确认。"),
      );
      void this.#closing.catch(() => undefined);
      return this.#closing;
    }
    this.#closing = (async () => {
      try {
        await Promise.race([
          this.#finishClose(drafts),
          new Promise<never>((_, reject) => {
            this.#closeTimer = setTimeout(
              () =>
                reject(
                  new SqliteOutboxError("unknown", "本地保稿关闭超过30秒，原资源状态未确认。"),
                ),
              Math.min(remainingMs, 30_000),
            );
          }),
        ]);
      } catch (error) {
        // The original operation continues owning its resources; never replay or terminate it.
        this.#worker?.unref();
        throw error;
      } finally {
        if (this.#closeTimer !== undefined) clearTimeout(this.#closeTimer);
        this.#closeTimer = undefined;
      }
    })();
    void this.#closing.catch(() => undefined);
    return this.#closing;
  }

  async #finishClose(drafts: SqliteOutboxDraft[]): Promise<void> {
    const settled = await Promise.allSettled(drafts.map((draft) => draft.close()));
    const failures = settled.flatMap((result) =>
      result.status === "rejected" &&
      (!(result.reason instanceof SqliteOutboxError) || result.reason.kind === "unknown")
        ? [result.reason]
        : [],
    );
    try {
      this.#runtime.assertClosed();
    } catch (error) {
      failures.push(error);
    }
    if (this.#worker === undefined) {
      if (failures.length > 0) throw new AggregateError(failures, "本地保稿有失败的操作。");
      return;
    }
    if (this.#failure !== undefined) {
      throw new SqliteOutboxError("unknown", "本地保稿工作线程或关闭状态未确认。", this.#failure);
    }
    try {
      await this.#request({ kind: "close" }, true);
      await this.#exit;
    } catch (error) {
      failures.push(error);
    }
    if (!this.#closeAck || this.#failure !== undefined)
      failures.push(new SqliteOutboxError("unknown", "本地保稿原资源关闭未确认。", this.#failure));
    if (failures.length > 0) throw new AggregateError(failures, "本地保稿有未确认或失败的操作。");
  }
}

/** The caller must await ready before upload and attempted before initiating transmission. */
export class SqliteOutboxDraft {
  readonly #request: (command: SqliteOutboxCommand) => Promise<unknown>;
  readonly #sessionId: string;
  readonly #inputId: string;
  readonly #operationId: string;
  readonly #release: () => void;
  readonly ready: Promise<void>;
  #pending: Promise<void>;
  #busy = true;
  #stopped = false;
  #saved = false;

  constructor(
    envelope: ClientOutboxEnvelope,
    request: (command: SqliteOutboxCommand) => Promise<unknown>,
    release: () => void,
  ) {
    this.#request = request;
    this.#sessionId = envelope.sessionId;
    this.#inputId = envelope.inputId;
    this.#operationId = envelope.operationId;
    this.#release = release;
    this.ready = request({ kind: "save", envelope }).then(() => {
      this.#saved = true;
    });
    this.#pending = this.ready.finally(() => {
      this.#busy = false;
    });
    void this.#pending.catch(() => undefined);
  }

  #run(command: SqliteOutboxCommand): Promise<void> {
    if (this.#stopped || this.#busy || !this.#saved)
      return Promise.reject(new SqliteOutboxError("conflict", "原保稿尚未确认或仍有操作在途。"));
    this.#busy = true;
    const work = this.#request(command) as Promise<void>;
    let confirmed = false;
    this.#pending = work
      .then(() => {
        confirmed = command.kind === "confirm";
      })
      .finally(() => {
        this.#busy = false;
        if (confirmed) {
          this.#stopped = true;
          this.#release();
        }
      });
    void this.#pending.catch(() => undefined);
    return this.#pending;
  }

  attempted(target: ClientOutboxTarget, body: QueuedInputBody): Promise<void> {
    return this.#run({ kind: "attempt", operationId: this.#operationId, target, body });
  }
  confirmed(receipt: ClientOutboxReceipt): Promise<void> {
    return this.#run({ kind: "confirm", operationId: this.#operationId, receipt });
  }
  notSent(): Promise<void> {
    return this.#run({ kind: "not-sent", operationId: this.#operationId });
  }
  refused(error: unknown): Promise<void> {
    if (
      !(error instanceof SessionQueueClientError) ||
      error.kind === "unknown" ||
      error.identity.sessionId !== this.#sessionId ||
      error.identity.inputId !== this.#inputId ||
      error.identity.operationId !== this.#operationId
    )
      return Promise.reject(new SqliteOutboxError("conflict", "未确认原操作被拒绝，草稿保留。"));
    return this.#run({ kind: "refuse", operationId: this.#operationId, reason: error.kind });
  }
  /** Retire only the exact original row inspected before the server sealed its upload. */
  refusedExact(error: unknown, fingerprint: string): Promise<void> {
    if (
      !(error instanceof SessionQueueClientError) ||
      error.kind === "unknown" ||
      error.identity.sessionId !== this.#sessionId ||
      error.identity.inputId !== this.#inputId ||
      error.identity.operationId !== this.#operationId ||
      !/^[0-9a-f]{64}$/u.test(fingerprint)
    )
      return Promise.reject(new SqliteOutboxError("conflict", "原操作或原保稿指纹未确认。"));
    return this.#run({
      kind: "refuse-exact",
      operationId: this.#operationId,
      reason: error.kind,
      fingerprint,
    });
  }
  stop(): void {
    this.#stopped = true;
  }

  discarded(operationId: string): void {
    if (this.#operationId !== operationId || !this.#saved) return;
    this.#stopped = true;
    if (!this.#busy) this.#release();
    else void this.#pending.then(this.#release, () => undefined);
  }
  async close(): Promise<void> {
    this.stop();
    await this.#pending;
  }
}
