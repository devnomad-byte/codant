import type { ReadableStreamReadResult } from "node:stream/web";

import type { CapacityAttempt, CapacityRequest } from "../model/capacity-owner.js";
import type { CapacityBodyTicket } from "../model/capacity-body.js";
import type { ModelCapacityReference } from "../model/client.js";
import type { ModelBudgetTicket } from "../model/token-budget.js";
import { ModelErrorBodyFailure } from "../model/error-body.js";
import { backoffMs, classifyResponse, retryAfterAdvice } from "../model/http.js";
import { classifyModelFailure } from "../model/failure.js";
import { ModelFailure } from "../model/types.js";
import type { BoundModel } from "../model/types.js";
import type { KimiSearchOptions, KimiSearchResult } from "./kimi.js";

/** One original search operation survives its caller's early cancellation result. */
export class KimiSearchRequest {
  readonly signal: AbortSignal;
  readonly #capacity: ModelCapacityReference;
  readonly #body: CapacityBodyTicket;
  readonly #request: CapacityRequest;
  readonly #controller = new AbortController();
  readonly #aborted: Promise<never>;
  readonly #abort: () => void;
  readonly #timer: ReturnType<typeof setTimeout>;
  #attempt: CapacityAttempt | undefined;
  #operation: Promise<KimiSearchResult> | undefined;
  #fetch: Promise<Response> | undefined;
  #response: Response | undefined;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #read: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  #cancel: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #errorBody: ModelErrorBodyFailure | undefined;
  #classification: Promise<ModelFailure> | undefined;
  #complete = false;
  #sent = false;
  #confirmed = false;
  #timedOut = false;
  #successful = false;
  #ticket: ModelBudgetTicket | undefined;
  #budgetFinished = false;
  #budgetFailure: unknown;
  #delay: number | undefined;
  feeFacts: Record<string, unknown> = {};

  constructor(
    private readonly bound: BoundModel,
    body: Record<string, unknown>,
    private readonly options: KimiSearchOptions,
  ) {
    const capacity = options.capacity;
    if (capacity === undefined) throw new ModelFailure("INVALID", "搜索缺少原宿主共享容量绑定");
    if (capacity.probe !== undefined)
      throw new ModelFailure("INVALID", "恢复探测不能携带 Kimi 搜索，未发送请求");
    this.#capacity = capacity;
    this.signal = AbortSignal.any([
      this.#controller.signal,
      capacity.owner.lifetimeSignal,
      ...(options.signal === undefined ? [] : [options.signal]),
    ]);
    this.signal.throwIfAborted();
    this.#body = capacity.owner.serializeBody(body);
    try {
      this.#request = capacity.owner.createRequest(capacity.binding, {
        ...capacity.context,
        ...(capacity.log === undefined ? {} : { log: capacity.log }),
        purpose: "search",
        demand: { kind: "unknown" },
        signal: this.signal,
      });
    } catch (error) {
      capacity.owner.releaseBody(this.#body);
      throw error;
    }
    let abort!: () => void;
    this.#aborted = new Promise<never>((_, reject) => {
      abort = () => {
        this.#cancelReader();
        reject(this.signal.reason);
      };
    });
    this.#abort = abort;
    void this.#aborted.catch(() => undefined);
    this.signal.addEventListener("abort", abort, { once: true });
    if (this.signal.aborted) abort();
    this.#timer = setTimeout(() => {
      this.#timedOut = true;
      this.#controller.abort(new ModelFailure("TIMEOUT", "Kimi搜索期限已到"));
    }, 30_000);
  }

  async execute(run: () => Promise<KimiSearchResult>): Promise<KimiSearchResult> {
    this.#operation = (async () => {
      try {
        const result = await run();
        this.#successful = result.isError !== true;
        if (this.#successful && this.#attempt !== undefined)
          this.#capacity.owner.requestLog.protocol(this.#attempt);
        return result;
      } finally {
        try {
          await this.#close();
        } finally {
          if (this.#attempt !== undefined) {
            if (!this.#sent) this.#capacity.owner.refundUnsent(this.#attempt);
            else if (this.#confirmed)
              this.#capacity.owner.finish(this.#attempt, undefined, this.#successful);
          }
          if (!this.#sent || this.#confirmed) this.#capacity.owner.releaseBody(this.#body);
          clearTimeout(this.#timer);
          this.signal.removeEventListener("abort", this.#abort);
          this.#capacity.owner.requestLog.end(this.#request, this.signal.aborted);
        }
      }
    })();
    void this.#operation.catch(() => undefined);
    try {
      return await Promise.race([this.#operation, this.#aborted]);
    } catch {
      this.options.signal?.throwIfAborted();
      if (this.#timedOut) return searchFailure("超时（30s）；可精简关键词后重试");
      this.signal.throwIfAborted();
      if (this.#budgetFailure !== undefined) throw this.#budgetFailure;
      return searchFailure("响应释放未确认");
    }
  }

  async send(endpoint: string, fetchImpl: typeof globalThis.fetch): Promise<Response> {
    const init: RequestInit = {
      method: "POST",
      redirect: "manual",
      signal: this.signal,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + this.bound.apiKey,
      },
      body: this.#body.body,
    };
    const assertDispatchAllowed = (): void => {
      this.options.assertCurrent?.();
      this.options.beforeDispatch?.();
      this.signal.throwIfAborted();
    };
    for (;;) {
      const attempt = await this.#capacity.owner.acquire(this.#request);
      this.#attempt = attempt;
      try {
        this.#ticket = undefined;
        this.#budgetFinished = false;
        assertDispatchAllowed();
        const scope = this.bound.budgetScope;
        if (
          !this.#capacity.owner.markSent(attempt, this, {
            beforeCommit: assertDispatchAllowed,
            ...(scope === undefined
              ? {}
              : {
                  commitRootBudget: () => {
                    try {
                      this.#ticket = scope.reserveSearch(this.bound);
                    } catch (error) {
                      this.#budgetFailure = error;
                      throw error;
                    }
                  },
                }),
          })
        ) {
          attempt.signal.throwIfAborted();
          throw new ModelFailure("INVALID", "搜索原容量在发送前已失效");
        }
        this.#sent = true;
        break;
      } catch (error) {
        try {
          this.finishBudget("cancelled");
        } finally {
          this.#capacity.owner.refundUnsent(attempt);
          this.#attempt = undefined;
        }
        if (
          this.#ticket === undefined &&
          this.#budgetFailure === undefined &&
          error === attempt.signal.reason &&
          error instanceof ModelFailure &&
          error.code === "RATE_LIMIT"
        )
          continue;
        throw error;
      }
    }
    this.feeFacts = { request_attempts: 1 };
    const committed = this.#attempt;
    try {
      try {
        this.#fetch = fetchImpl(endpoint, init);
      } finally {
        try {
          if (committed !== undefined) this.#capacity.owner.publishGuardedSend(committed);
        } catch {
          // Observation cannot replace the original physical request or its owner.
        }
      }
      this.#response = await this.#fetch;
      if (this.#attempt !== undefined)
        this.#capacity.owner.requestLog.response(this.#attempt, this.#response.status);
    } catch {
      throw new ModelFailure("TRANSPORT", "搜索原网络请求失败");
    }
    this.feeFacts = { ...this.feeFacts, http_status: this.#response.status };
    if (this.#response.status !== 200)
      this.failure(
        classifyModelFailure({
          status: this.#response.status,
          source: this.bound,
          ...retryAfterAdvice(this.#response.headers.get("retry-after")),
        }),
      );
    return this.#response;
  }

  async readError(response: Response): Promise<void> {
    try {
      this.#classification = classifyResponse(response, this.signal, this.bound);
      this.failure(await this.#classification);
    } catch (error) {
      if (error instanceof ModelErrorBodyFailure) this.#errorBody = error;
      throw error;
    } finally {
      this.#complete = this.#errorBody === undefined;
    }
  }

  async readPayload(response: Response): Promise<unknown> {
    this.signal.throwIfAborted();
    if (Number(response.headers.get("content-length")) > 512 * 1024 || response.body === null)
      throw new ModelFailure("INVALID", "搜索响应缺少正文或超过字节上限");
    this.#reader = response.body.getReader();
    const bytes = new Uint8Array(512 * 1024);
    let used = 0,
      empty = 0;
    for (;;) {
      this.signal.throwIfAborted();
      this.#read = this.#reader.read();
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await this.#read;
      } catch {
        throw new ModelFailure("TRANSPORT", "搜索原正文读取失败");
      }
      if (part.done) {
        this.#complete = true;
        break;
      }
      if (
        part.value.byteLength > bytes.length - used ||
        (part.value.byteLength === 0 && ++empty > 65_536)
      )
        throw new ModelFailure("INVALID", "搜索响应超过读取上限");
      bytes.set(part.value, used);
      used += part.value.byteLength;
    }
    this.signal.throwIfAborted();
    try {
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)),
      ) as unknown;
    } catch {
      throw new ModelFailure("INVALID", "搜索响应不是完整UTF-8 JSON");
    }
  }

  failure(error: unknown): void {
    if (this.#attempt === undefined || this.isBudgetFailure(error)) return;
    const failure =
      error instanceof ModelFailure ? error : new ModelFailure("TRANSPORT", "搜索响应读取失败");
    if (this.signal.aborted && failure.status === undefined && failure.reason === undefined) return;
    this.#delay ??= backoffMs(0, this.bound.retry);
    this.#capacity.owner.failure(this.#attempt, failure, this.#delay);
  }

  finishBudget(reason: Parameters<ModelBudgetTicket["unknown"]>[0]): void {
    if (this.#attempt !== undefined)
      this.#capacity.owner.requestLog.usage(this.#attempt, this.bound.wire, undefined, false);
    if (this.#ticket === undefined || this.#budgetFinished) return;
    this.#budgetFinished = true;
    try {
      this.#ticket.unknown(reason, this.feeFacts);
    } catch (error) {
      this.#budgetFailure = error;
      throw error;
    }
  }

  isBudgetFailure(error: unknown): boolean {
    return this.#budgetFailure !== undefined && error === this.#budgetFailure;
  }

  #cancelReader(): void {
    if (this.#cancel !== undefined || this.#reader === undefined) return;
    try {
      this.#cancel = this.#reader.cancel(this.signal.reason);
    } catch (error) {
      this.#cancel = Promise.reject(error);
    }
    void this.#cancel.catch(() => undefined);
  }

  #close(): Promise<void> {
    return (this.#closing ??= (async () => {
      if (this.#sent && this.#fetch === undefined)
        throw new ModelFailure("TRANSPORT", "搜索原实体收束未确认");
      if (this.#errorBody !== undefined) await this.#errorBody.settle();
      else if (!this.#complete) {
        if (this.#reader !== undefined) this.#cancelReader();
        else if (this.#response?.body !== null && this.#response?.body !== undefined) {
          try {
            this.#cancel = this.#response.body.cancel(this.signal.reason);
          } catch (error) {
            this.#cancel = Promise.reject(error);
          }
        }
      }
      const results = await Promise.allSettled([this.#read, this.#cancel]);
      const read = results[0];
      const expected =
        this.signal.aborted &&
        read?.status === "rejected" &&
        (read.reason === this.signal.reason ||
          (read.reason instanceof DOMException && read.reason.name === "AbortError"));
      if ((read?.status === "rejected" && !expected) || results[1]?.status === "rejected")
        throw new ModelFailure("TRANSPORT", "搜索原实体收束未确认");
      this.#reader?.releaseLock();
      this.#confirmed = true;
    })());
  }
}

export function searchFailure(hint: string): KimiSearchResult {
  return {
    output: "错误：Kimi 搜索失败（" + hint + "）。计费状态未知，请以厂商记录为准。",
    isError: true,
  };
}
