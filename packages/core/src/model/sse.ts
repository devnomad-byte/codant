import type { ReadableStreamReadResult } from "node:stream/web";

import { createParser, type EventSourceMessage } from "eventsource-parser";

import { ModelFailure, type BoundModel } from "./types.js";

/** Own the raw body: byte activity resets idle, and close waits for actual IO. */
export class SseReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #closed: Promise<void>;
  readonly #signal: AbortSignal | undefined;
  readonly #idleMs: number;
  readonly #maxBytes: number | undefined;
  readonly #decoder = new TextDecoder();
  readonly #events: EventSourceMessage[] = [];
  readonly #parser = createParser({ onEvent: (event) => this.#events.push(event) });
  #pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  #cancelling: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #bytes = 0;
  #emptyChunks = 0;

  constructor(
    body: ReadableStream<Uint8Array>,
    bound: BoundModel,
    signal?: AbortSignal,
    maxBytes?: number,
  ) {
    this.#reader = body.getReader();
    this.#closed = this.#reader.closed;
    // Retain the original terminal result before releaseLock replaces reader.closed.
    void this.#closed.catch(() => undefined);
    this.#signal = signal;
    this.#idleMs = bound.streamIdleTimeoutMs ?? 300_000;
    this.#maxBytes = maxBytes;
  }

  async read(): Promise<ReadableStreamReadResult<EventSourceMessage>> {
    this.#signal?.throwIfAborted();
    let event = this.#events.shift();
    while (event === undefined) {
      const next = await this.#readBytes();
      this.#signal?.throwIfAborted();
      if (next.done) {
        this.#parser.feed(this.#decoder.decode());
        return { done: true, value: undefined };
      }
      if (this.#maxBytes !== undefined) {
        if (next.value.byteLength > this.#maxBytes - this.#bytes)
          throw new ModelFailure("INVALID", "模型流响应超过读取上限，本轮未完成。");
        if (next.value.byteLength === 0 && ++this.#emptyChunks > 65_536)
          throw new ModelFailure("INVALID", "模型流空数据块过多，本轮未完成。");
        this.#bytes += next.value.byteLength;
      }
      this.#parser.feed(this.#decoder.decode(next.value, { stream: true }));
      event = this.#events.shift();
    }
    this.#signal?.throwIfAborted();
    return { done: false, value: event };
  }

  #cancel(reason?: unknown): Promise<void> {
    this.#cancelling ??= this.#reader.cancel(reason);
    // The owner observes failure in close(), even if cancellation settles before read().
    void this.#cancelling.catch(() => undefined);
    return this.#cancelling;
  }

  #readBytes(): Promise<ReadableStreamReadResult<Uint8Array>> {
    const pending = this.#reader.read();
    this.#pending = pending;
    return new Promise((resolve, reject) => {
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        this.#signal?.removeEventListener("abort", abort);
        settle();
      };
      const abort = () => {
        finish(() => reject(this.#signal?.reason));
        void this.#cancel(this.#signal?.reason);
      };
      const timer = setTimeout(() => {
        const failure = new ModelFailure("TIMEOUT", "等待模型流数据超时");
        finish(() => reject(failure));
        void this.#cancel(failure);
      }, this.#idleMs);
      this.#signal?.addEventListener("abort", abort, { once: true });
      if (this.#signal?.aborted) abort();
      pending.then(
        (next) => finish(() => resolve(next)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  }

  close(primaryError?: unknown): Promise<void> {
    this.#closing ??= (async () => {
      const outcomes = await Promise.allSettled([
        this.#cancel(primaryError),
        this.#pending,
        this.#closed,
      ]);
      this.#reader.releaseLock();
      const cancelled = outcomes[0];
      const closed = outcomes[2];
      // An errored stream rejects cancel with its stored error without cancelling the source.
      // A readable stream closes first; its underlying cancellation can still fail independently.
      const storedError =
        cancelled.status === "rejected" &&
        closed.status === "rejected" &&
        cancelled.reason !== null &&
        typeof cancelled.reason === "object" &&
        cancelled.reason === closed.reason;
      const errors = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" &&
        !(storedError && cancelled.status === "rejected" && outcome.reason === cancelled.reason)
          ? [outcome.reason as unknown]
          : [],
      );
      if (errors.length === 0) return;
      if (primaryError !== undefined && !errors.includes(primaryError))
        errors.unshift(primaryError);
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(errors, "模型流读取及收束失败");
    })();
    return this.#closing;
  }
}

export function streamReadFailure(error: unknown, signal?: AbortSignal): ModelFailure {
  if (signal?.aborted && error === signal.reason) throw error;
  return error instanceof ModelFailure
    ? error
    : new ModelFailure("TRANSPORT", `流中断: ${error instanceof Error ? error.message : "未知"}`);
}
