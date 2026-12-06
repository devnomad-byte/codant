import { randomUUID } from "node:crypto";
import { ZodError } from "zod";

import { MAX_FRAME_BYTES } from "./framing.js";
import type { SessionInputViewChange, SessionInputViews } from "./session-input-view.js";
import {
  sessionInputViewChangedSchema,
  sessionInputViewListParamsSchema,
  sessionInputViewObserveParamsSchema,
  sessionInputViewReadParamsSchema,
  sessionInputViewReadResponseSchema,
  sessionInputViewSnapshotSchema,
  sessionInputViewUnobserveParamsSchema,
  sessionInputViewUnobserveResponseSchema,
} from "./session-input-view-protocol.js";

interface SelectedSession {
  /** The actual selected Session; the connection, not the cache, retains this owner. */
  readonly owner: object;
  current(): boolean;
  watchUnavailable(onUnavailable: () => void): () => void;
}

interface Host {
  readonly views: SessionInputViews | undefined;
  readonly accepting: boolean;
  capture(sessionId: string): SelectedSession | undefined;
  send(value: unknown, complete?: (error?: Error | null) => void): boolean;
  fail(id: string | null, code: number, message: string): void;
  close(): void;
}

interface Subscription {
  readonly id: string;
  readonly sessionId: string;
  readonly selected: SelectedSession;
  readonly dispose: () => void;
  barrier: boolean;
  writing: boolean;
  pending: SessionInputViewChange[];
}

const methods = new Set([
  "session/inputViewObserve",
  "session/inputViewList",
  "session/inputViewRead",
  "session/inputViewUnobserve",
]);

/** One explicit, selected-session observer on one original transport connection. */
export class SessionInputViewRequests {
  #subscription: Subscription | undefined;
  #disposed = false;

  constructor(private readonly host: Host) {}

  reset(): void {
    const original = this.#subscription;
    this.#subscription = undefined;
    original?.dispose();
  }

  dispose(): void {
    this.#disposed = true;
    this.reset();
  }

  #current(original: Subscription): boolean {
    return (
      !this.#disposed &&
      this.host.accepting &&
      this.#subscription === original &&
      original.selected.current()
    );
  }

  #require(sessionId: string, subscriptionId: string): Subscription {
    const original = this.#subscription;
    if (
      original === undefined ||
      original.id !== subscriptionId ||
      original.sessionId !== sessionId ||
      !this.#current(original)
    )
      throw new Error("原会话输入观察已变化，请重新选择会话。");
    return original;
  }

  #bounded(value: unknown): void {
    if (Buffer.byteLength(JSON.stringify(value) + "\n", "utf8") > MAX_FRAME_BYTES)
      throw new Error("原会话输入投影超过帧预算，请缩小页面。");
  }

  #close(): void {
    this.dispose();
    this.host.close();
  }

  #changed(original: Subscription, change: SessionInputViewChange): void {
    if (!this.#current(original)) {
      if (this.#subscription === original) this.reset();
      return;
    }
    if (change.sessionId !== original.sessionId) throw new Error("Input view session mismatch");
    if (original.pending.length >= 32 || original.pending[0]?.reason === "evicted")
      original.pending = [
        {
          sessionId: change.sessionId,
          epoch: change.epoch,
          version: change.version,
          reason: "evicted",
        },
      ];
    else original.pending.push(change);
    this.#flush(original);
  }

  #flush(original: Subscription): void {
    if (!this.#current(original) || original.barrier || original.writing) return;
    const change = original.pending.shift();
    if (change === undefined) return;
    try {
      const params = sessionInputViewChangedSchema.parse({
        sessionId: original.sessionId,
        subscriptionId: original.id,
        epoch: change.epoch,
        version: change.version,
        reason: change.reason === "started" ? "started" : "resync",
        ...(change.reason === "started" ? { input: change.input } : {}),
      });
      const notification = { jsonrpc: "2.0", method: "session/inputViewChanged", params };
      this.#bounded(notification);
      if (!this.#current(original)) return;
      original.writing = true;
      this.host.send(notification, (error) => {
        original.writing = false;
        if (error) this.#close();
        else if (this.#current(original)) this.#flush(original);
      });
    } catch {
      this.#close();
    }
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (!methods.has(method)) return false;
    if (id.length > 256) {
      this.host.fail(null, -32600, "输入投影请求 ID 超过限制。");
      return true;
    }
    const views = this.host.views;
    if (views === undefined || this.#disposed || !this.host.accepting) {
      this.host.fail(id, -32601, "当前连接的输入投影不可用。");
      return true;
    }
    let created: Subscription | undefined;
    let responseStarted = false;
    try {
      if (method === "session/inputViewObserve") {
        const { sessionId } = sessionInputViewObserveParamsSchema.parse(params);
        if (this.#subscription !== undefined) throw new Error("请先关闭原会话输入观察。");
        const selected = this.host.capture(sessionId);
        if (selected === undefined || !selected.current())
          throw new Error("请先选择原会话后再观察输入。");
        const subscriptionId = randomUUID();
        const disposeView = views.observe(
          sessionId,
          selected.owner,
          (change) => this.#changed(original, change),
          () => this.#close(),
        );
        let disposeSession: () => void = () => undefined;
        const original: Subscription = {
          id: subscriptionId,
          sessionId,
          selected,
          dispose: () => {
            disposeView();
            disposeSession();
          },
          barrier: true,
          writing: false,
          pending: [],
        };
        this.#subscription = original;
        created = original;
        const stopSession = selected.watchUnavailable(() => {
          if (this.#subscription === original) this.#close();
        });
        if (!this.#current(original)) {
          stopSession();
          throw new Error("原会话已不可用。");
        }
        disposeSession = stopSession;
        const result = sessionInputViewSnapshotSchema.parse({
          ...views.snapshot(sessionId, selected.owner),
          subscriptionId: original.id,
        });
        const response = { jsonrpc: "2.0", id, result };
        this.#bounded(response);
        if (!this.#current(original)) throw new Error("原会话观察已变化。");
        responseStarted = true;
        this.host.send(response, (error) => {
          original.barrier = false;
          if (error) this.#close();
          else if (this.#current(original)) this.#flush(original);
        });
        return true;
      }
      if (method === "session/inputViewUnobserve") {
        const input = sessionInputViewUnobserveParamsSchema.parse(params);
        this.#require(input.sessionId, input.subscriptionId);
        this.reset();
        const response = {
          jsonrpc: "2.0",
          id,
          result: sessionInputViewUnobserveResponseSchema.parse({ ok: true }),
        };
        this.#bounded(response);
        this.host.send(response);
        return true;
      }
      if (method === "session/inputViewList") {
        const input = sessionInputViewListParamsSchema.parse(params);
        const original = this.#require(input.sessionId, input.subscriptionId);
        const result = sessionInputViewSnapshotSchema.parse({
          ...views.snapshot(
            input.sessionId,
            original.selected.owner,
            input.epoch === undefined || input.version === undefined
              ? undefined
              : { epoch: input.epoch, version: input.version },
            input.after,
          ),
          subscriptionId: original.id,
        });
        const response = { jsonrpc: "2.0", id, result };
        this.#bounded(response);
        if (!this.#current(original)) throw new Error("原会话观察已变化。");
        this.host.send(response);
        return true;
      }
      const input = sessionInputViewReadParamsSchema.parse(params);
      const original = this.#require(input.sessionId, input.subscriptionId);
      const result = sessionInputViewReadResponseSchema.parse(
        views.read(
          input.sessionId,
          original.selected.owner,
          {
            epoch: input.epoch,
            recordId: input.input.recordId,
            taskId: input.input.taskId,
            turnId: input.input.turnId,
            generation: input.input.generation,
            version: input.input.version,
            ...(input.input.submissionId === undefined
              ? {}
              : { submissionId: input.input.submissionId }),
          },
          input.offset,
          input.limit,
        ),
      );
      const response = { jsonrpc: "2.0", id, result };
      this.#bounded(response);
      if (!this.#current(original)) throw new Error("原会话观察已变化。");
      this.host.send(response);
    } catch (error) {
      if (created !== undefined && this.#subscription === created) this.reset();
      if (responseStarted) {
        this.host.close();
        return true;
      }
      // Never expose input text or parser details in diagnostics.
      this.host.fail(
        id,
        error instanceof ZodError ? -32602 : -32022,
        "原会话输入投影不可确认；请查阅原会话历史。",
      );
    }
    return true;
  }
}
