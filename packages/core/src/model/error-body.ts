import type { ReadableStreamReadResult } from "node:stream/web";

import { ModelFailure } from "./types.js";

/** Retains the original physical reader after a failed close; settling never retries IO. */
export class ModelErrorBodyFailure extends ModelFailure {
  readonly #owner: ErrorBodyReader;
  constructor(owner: ErrorBodyReader) {
    super("TRANSPORT", "模型错误响应读取或收束未确认");
    this.#owner = owner;
  }
  markHostedUnconfirmed(): void {
    this.markHostedSearchUnconfirmed();
    this.message = "模型错误响应读取或收束未确认；联网搜索可能已执行，状态未确认，未自动重试。";
  }
  settle(): Promise<void> {
    return this.#owner.close();
  }
}

class ErrorBodyReader {
  readonly #response: Response;
  readonly #signal: AbortSignal | undefined;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  #cancelling: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #complete = false;
  #failed = false;
  #failure: unknown;

  constructor(response: Response, signal?: AbortSignal) {
    this.#response = response;
    this.#signal = signal;
  }

  #cancel(): void {
    if (this.#cancelling !== undefined || this.#reader === undefined) return;
    try {
      this.#cancelling = this.#reader.cancel(this.#signal?.reason);
    } catch (error) {
      this.#cancelling = Promise.reject(error);
    }
    void this.#cancelling.catch(() => undefined);
  }

  async read(): Promise<unknown> {
    const bytes = new Uint8Array(65_536);
    let used = 0;
    let empty = 0;
    let payload: unknown;
    const abort = () => this.#cancel();
    try {
      if (this.#response.body === null) this.#complete = true;
      else this.#reader = this.#response.body.getReader();
      this.#signal?.addEventListener("abort", abort, { once: true });
      if (this.#signal?.aborted) abort();
      while (this.#reader !== undefined) {
        this.#signal?.throwIfAborted();
        this.#pending = this.#reader.read();
        const next = await this.#pending;
        this.#signal?.throwIfAborted();
        if (next.done) {
          this.#complete = true;
          break;
        }
        if (next.value.byteLength > bytes.length - used) break;
        if (next.value.byteLength === 0) {
          if (++empty > 65_536) break;
        }
        bytes.set(next.value, used);
        used += next.value.byteLength;
      }
      if (this.#complete) {
        try {
          payload = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)),
          ) as unknown;
        } catch {
          /* Malformed or non-JSON bodies retain only the actual HTTP classification. */
        }
      }
    } catch (error) {
      this.#failed = true;
      this.#failure = error;
    }
    try {
      await this.close();
    } catch {
      throw new ModelErrorBodyFailure(this);
    } finally {
      this.#signal?.removeEventListener("abort", abort);
    }
    this.#signal?.throwIfAborted();
    return payload;
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      if (!this.#complete) this.#cancel();
      const results = await Promise.allSettled([this.#pending, this.#cancelling]);
      const aborted = this.#signal?.aborted === true;
      const expected = (reason: unknown) =>
        aborted &&
        (reason === this.#signal?.reason ||
          (reason instanceof DOMException && reason.name === "AbortError"));
      const read = results[0];
      const cancel = results[1];
      if (
        (this.#failed && !expected(this.#failure)) ||
        (read?.status === "rejected" && !expected(read.reason)) ||
        cancel?.status === "rejected"
      )
        throw new Error("模型错误响应实体未确认");
      try {
        this.#reader?.releaseLock();
      } catch (error) {
        this.#failure = error;
        throw new Error("模型错误响应读锁未确认释放");
      }
    })();
    return this.#closing;
  }
}

export function readErrorPayload(response: Response, signal?: AbortSignal): Promise<unknown> {
  return new ErrorBodyReader(response, signal).read();
}
