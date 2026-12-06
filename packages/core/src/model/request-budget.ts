import { estimateText, IMAGE_ESTIMATE } from "../context/estimate.js";
import { collectUsage, mergeUsage, usageTotals } from "./budget-usage.js";
import { quotedJsonBytes } from "./capacity-body.js";
import type { CapacityBodyTicket } from "./capacity-body.js";
import type { CapacityAttempt, CapacityRequest } from "./capacity-owner.js";
import type { CapacityTokens } from "./capacity-window.js";
import type { ModelCapacityReference } from "./client.js";
import { readJsonBody } from "./json-body.js";
import { backoffMs } from "./http.js";
import type { SseReader } from "./sse.js";
import { ConfigError, ModelFailure } from "./types.js";
import type { BoundModel } from "./types.js";
import type { ModelBudgetScope, ModelBudgetTicket } from "./token-budget.js";

function ownData(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor?.enumerable === true && "value" in descriptor
    ? (descriptor.value as unknown)
    : undefined;
}

/** The body pool has already validated these ordinary JSON values synchronously. */
function estimateWire(value: unknown): number {
  let total = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === null) total += 2;
    else if (typeof item === "string") total += Math.ceil(quotedJsonBytes(item) / 3);
    else if (typeof item === "number")
      total += estimateText(Number.isFinite(item) ? String(item) : "null");
    else if (typeof item === "boolean") total += 2;
    else if (Array.isArray(item)) {
      total += item.length;
      for (let index = 0; index < item.length; index += 1) pending.push(item[index]);
    } else if (typeof item === "object") {
      const object = item as Record<string, unknown>;
      if (
        (ownData(object, "type") === "image" && ownData(object, "source") !== undefined) ||
        (ownData(object, "type") === "image_url" && ownData(object, "image_url") !== undefined) ||
        (ownData(object, "type") === "input_image" &&
          (ownData(object, "image_url") !== undefined || ownData(object, "file_id") !== undefined))
      ) {
        total += IMAGE_ESTIMATE;
      } else
        for (const [key, child] of Object.entries(object)) {
          total += estimateText(key) + 2;
          pending.push(child);
        }
    }
  }
  return total;
}
/** Owns one final body and logical deadline across every original physical retry attempt. */
export class ModelRequestBudget {
  readonly body: string;
  readonly signal: AbortSignal;
  readonly #inputEstimate: number;
  readonly #outputLimit: number;
  readonly #hosted: boolean;
  readonly #rootScope: ModelBudgetScope | undefined;
  readonly #capacity: ModelCapacityReference;
  readonly #bodyTicket: CapacityBodyTicket;
  readonly #request: CapacityRequest;
  readonly #resources = new Map<
    "fetch" | "response" | "reader" | "read" | "cancel" | "closed" | "close" | "failure",
    object
  >();
  #attempt: CapacityAttempt | undefined;
  #physical = false;
  #successful = false;
  #fallbackDelay: number | undefined;
  #ended = false;
  #actual: CapacityTokens | undefined;
  #ticket: ModelBudgetTicket | undefined;
  #accountingTicket: ModelBudgetTicket | undefined;
  #attemptOrdinal = 0;
  #raw: Record<string, unknown> = {};
  #valid = true;
  #latestComplete = false;
  #finished = false;
  #failure: unknown;

  constructor(
    private readonly bound: BoundModel,
    body: Record<string, unknown>,
    outputField: "max_tokens" | "max_completion_tokens" | "max_output_tokens",
    capacity?: ModelCapacityReference,
    signal?: AbortSignal,
    private readonly assertBeforeSend?: () => void,
  ) {
    if (capacity === undefined) throw new ModelFailure("INVALID", "模型请求缺少原宿主共享容量绑定");
    this.#capacity = capacity;
    this.#rootScope = bound.budgetScope;
    this.signal = AbortSignal.any([
      capacity.owner.lifetimeSignal,
      ...(signal === undefined ? [] : [signal]),
    ]);
    this.signal.throwIfAborted();
    body[outputField] ??= 8192;
    const limit = body[outputField];
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
      throw new ConfigError("模型输出上限须为有限正整数，未发送请求");
    this.#outputLimit = limit;
    this.#bodyTicket = capacity.owner.serializeBody(body, capacity.binding);
    this.body = this.#bodyTicket.body;
    try {
      this.#inputEstimate = estimateWire(body);
      const tools = ownData(body, "tools");
      this.#hosted =
        Array.isArray(tools) &&
        Array.prototype.some.call(tools, (tool: unknown) => {
          const type =
            tool !== null && typeof tool === "object" ? ownData(tool, "type") : undefined;
          return typeof type === "string" && type !== "function";
        });
      if (this.#hosted && capacity.probe !== undefined)
        throw new ModelFailure("INVALID", "恢复探测不能携带托管工具，未发送请求");
      this.#request = capacity.owner.createRequest(
        capacity.binding,
        {
          demand: { kind: "tokens", input: this.#inputEstimate, output: this.#outputLimit },
          ...capacity.context,
          ...(capacity.log === undefined ? {} : { log: capacity.log }),
          ...(capacity.accounting === undefined ? {} : { accounting: capacity.accounting }),
          signal: this.signal,
        },
        capacity.probe === undefined ? undefined : { permit: capacity.probe, bound },
      );
    } catch (error) {
      capacity.owner.releaseBody(this.#bodyTicket);
      throw error;
    }
  }

  /** Whether the actual serialized request declares a server-executed tool. */
  get hasHostedTools(): boolean {
    return this.#hosted;
  }

  get needsGuardedDispatch(): boolean {
    return this.#hosted || this.#rootScope !== undefined;
  }

  retryClockNow(): number {
    return this.#capacity.owner.retryClockNow();
  }

  waitForRetry(notBefore: number): Promise<void> {
    return this.#capacity.owner.waitForRetry(this.#request, notBefore);
  }

  async acquireAttempt(): Promise<void> {
    if (this.#ended || this.#attempt !== undefined)
      throw new ModelFailure("INVALID", "原模型请求不能重复取得活动容量");
    this.#attempt = await this.#capacity.owner.acquire(this.#request);
    this.#attemptOrdinal += 1;
    this.#physical = false;
  }

  /** Guarded attempts remain held until the actual fetch wrapper has prepared the request. */
  beforeAttempt(): AbortSignal | undefined {
    const attempt = this.#attempt;
    if (attempt === undefined) throw new ModelFailure("INVALID", "模型请求尚未取得容量");
    if (!this.#capacity.owner.readyToSend(attempt)) {
      this.#attempt = undefined;
      if (
        attempt.signal.reason instanceof ModelFailure &&
        attempt.signal.reason.code === "RATE_LIMIT"
      )
        return undefined;
      attempt.signal.throwIfAborted();
      throw new ModelFailure("INVALID", "原模型容量票据已失效");
    }
    this.#ticket = undefined;
    this.#accountingTicket = undefined;
    this.#finished = false;
    this.#raw = {};
    this.#valid = true;
    this.#latestComplete = false;
    this.#actual = undefined;
    this.#successful = false;
    this.#fallbackDelay = undefined;
    try {
      this.#assertDispatchAllowed();
      if (this.#rootScope === undefined) this.#beginAttemptAccounting();
      if (this.needsGuardedDispatch) return attempt.signal;
      if (!this.#capacity.owner.markSent(attempt, this)) {
        attempt.signal.throwIfAborted();
        throw new ModelFailure("INVALID", "模型请求容量在发送前已失效");
      }
      return attempt.signal;
    } catch (error) {
      try {
        this.unknown("cancelled"); // The original root ledger has no unsent-refund operation.
      } finally {
        this.#capacity.owner.refundUnsent(attempt);
        this.#attempt = undefined;
      }
      if (
        error === attempt.signal.reason &&
        error instanceof ModelFailure &&
        error.code === "RATE_LIMIT"
      )
        return undefined;
      throw error;
    }
  }

  #assertDispatchAllowed(): void {
    this.signal.throwIfAborted();
    this.assertBeforeSend?.();
    this.signal.throwIfAborted();
  }

  #beginAttemptAccounting(): void {
    this.#accountingTicket = this.#capacity.accounting?.begin({
      attempt: this.#attemptOrdinal,
      provider: this.bound.provider,
      model: this.bound.alias,
      wire: this.bound.wire,
      inputEstimate: this.#inputEstimate,
      outputLimit: this.#outputLimit,
    });
  }

  /** Authorization and capacity must pass before committing root evidence. */
  commitDispatch(): boolean {
    const attempt = this.#attempt;
    if (!this.needsGuardedDispatch || attempt === undefined)
      throw new ModelFailure("INVALID", "受保护模型请求缺少原容量票据");
    const scope = this.#rootScope;
    try {
      if (
        this.#capacity.owner.markSent(attempt, this, {
          beforeCommit: () => this.#assertDispatchAllowed(),
          ...(scope === undefined
            ? {}
            : {
                commitRootBudget: () => {
                  this.#ticket = scope.reserve(this.bound, {
                    inputEstimate: this.#inputEstimate,
                    outputLimit: this.#outputLimit,
                    hosted: this.#hosted,
                  });
                  this.signal.throwIfAborted();
                  this.#beginAttemptAccounting();
                },
              }),
        })
      )
        return true;
      const reason: unknown = attempt.signal.reason;
      const retryHeld =
        this.#ticket === undefined &&
        reason instanceof ModelFailure &&
        reason.code === "RATE_LIMIT";
      this.cancelBeforeDispatch();
      if (retryHeld) return false;
      attempt.signal.throwIfAborted();
      throw new ModelFailure("INVALID", "受保护模型容量在发送前已失效");
    } catch (error) {
      this.cancelBeforeDispatch();
      throw error;
    }
  }

  /** A rejected held attempt never claimed a physical send. */
  cancelBeforeDispatch(): void {
    const attempt = this.#attempt;
    if (attempt === undefined) return;
    try {
      this.unknown("cancelled");
    } finally {
      this.#capacity.owner.refundUnsent(attempt);
      this.#attempt = undefined;
    }
  }

  retainFetch(original: Promise<Response>): void {
    this.#resources.set("fetch", original);
  }

  publishDispatch(): void {
    if (this.#attempt !== undefined) this.#capacity.owner.publishGuardedSend(this.#attempt);
  }

  async observeResponse(original: Promise<Response>): Promise<Response> {
    this.#resources.set("fetch", original);
    const response = await original;
    this.#resources.set("response", response);
    if (this.#attempt !== undefined)
      this.#capacity.owner.requestLog.response(this.#attempt, response.status);
    return response;
  }
  async cancelResponse(response: Response): Promise<void> {
    const cancelling = response.body?.cancel(this.signal.reason);
    if (cancelling !== undefined) this.#resources.set("cancel", cancelling);
    await cancelling;
    this.physicalDone();
  }
  retainFailure(error: unknown): void {
    if (error !== null && typeof error === "object") this.#resources.set("failure", error);
  }
  physicalDone(): void {
    this.#physical = true;
  }
  readJson(response: Response, parse?: (text: string) => unknown): Promise<unknown> {
    return readJsonBody(
      response,
      this.signal,
      () => this.physicalDone(),
      (role, original) => this.#resources.set(role, original),
      parse,
    );
  }
  async closeReader(reader: SseReader, error?: unknown): Promise<void> {
    if (error !== undefined) this.reportFailure(error);
    this.#resources.set("reader", reader);
    const closing = reader.close(error);
    this.#resources.set("close", closing);
    await closing;
    this.physicalDone();
    this.finishAttempt(this.signal.aborted ? "cancelled" : "response-incomplete");
  }
  finishAttempt(reason: Parameters<ModelBudgetTicket["unknown"]>[0]): void {
    try {
      this.unknown(reason);
    } finally {
      if (this.#attempt !== undefined && this.#physical) {
        this.#capacity.owner.finish(
          this.#attempt,
          this.#actual,
          this.#successful && !this.signal.aborted,
        );
        this.#resources.clear();
        this.#attempt = undefined;
      }
    }
  }
  /** Protocol completion is independent of financial usage and does not release physical IO. */
  protocolComplete(): void {
    this.#successful = true;
    if (this.#attempt !== undefined) this.#capacity.owner.requestLog.protocol(this.#attempt);
  }
  reportFailure(error: unknown, delayMs?: number): void {
    this.#successful = false;
    if (this.#attempt === undefined || this.isFailure(error)) return;
    const providerFact =
      error instanceof ModelFailure &&
      ((error.status !== undefined && error.status >= 400) || error.reason !== undefined);
    if (this.signal.aborted && !providerFact) return;
    this.#fallbackDelay ??= delayMs ?? backoffMs(0, this.bound.retry);
    if (error instanceof ModelFailure)
      this.#capacity.owner.failure(this.#attempt, error, this.#fallbackDelay);
    else this.#capacity.owner.requestLog.failure(this.#attempt, error);
  }
  endLogical(reason: Parameters<ModelBudgetTicket["unknown"]>[0]): void {
    if (this.#ended) return;
    this.#ended = true;
    try {
      this.finishAttempt(reason);
    } finally {
      if (this.#attempt === undefined) this.#capacity.owner.releaseBody(this.#bodyTicket);
      this.#capacity.owner.requestLog.end(this.#request, this.signal.aborted);
    }
  }
  isFailure(error: unknown): boolean {
    return this.#failure !== undefined && this.#failure === error;
  }
  captureUsage(value: unknown): void {
    if (value === undefined) return;
    const next = collectUsage(value);
    this.#latestComplete =
      this.bound.wire === "anthropic-messages" ||
      (next.valid && usageTotals(this.bound.wire, next.raw) !== undefined);
    const merged = collectUsage(mergeUsage(this.#raw, next.raw));
    this.#raw = merged.raw;
    this.#valid &&= next.valid && merged.valid;
  }
  /** A terminal records actual usage; physical ownership is released only by finishAttempt. */
  confirmUsage(value?: unknown): void {
    if (this.#finished) return;
    this.captureUsage(value);
    const totals =
      this.#valid && this.#latestComplete ? usageTotals(this.bound.wire, this.#raw) : undefined;
    this.#actual =
      totals === undefined ? undefined : { input: totals.inputTokens, output: totals.outputTokens };
    this.#finished = true;
    if (this.#attempt !== undefined)
      this.#capacity.owner.requestLog.usage(
        this.#attempt,
        this.bound.wire,
        this.#raw,
        totals !== undefined,
      );
    try {
      if (totals === undefined) this.#accountingTicket?.unknown("usage-incomplete", this.#raw);
      else this.#accountingTicket?.settle(totals.inputTokens, totals.outputTokens, this.#raw);
      if (totals === undefined) this.#ticket?.unknown("usage-incomplete", this.#raw);
      else this.#ticket?.settle(totals.inputTokens, totals.outputTokens, this.#raw);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
  }
  rejectProviderRefusal(hasTerminalUsage = true): never {
    if (hasTerminalUsage) this.confirmUsage();
    else this.unknown("usage-incomplete");
    throw new ModelFailure("INVALID", "模型服务拒绝生成或过滤了回复，本轮未完成。");
  }
  unknown(reason: Parameters<ModelBudgetTicket["unknown"]>[0]): void {
    if (this.#finished) return;
    if (this.#attempt !== undefined)
      this.#capacity.owner.requestLog.usage(this.#attempt, this.bound.wire, this.#raw, false);
    if (this.#ticket === undefined && this.#accountingTicket === undefined) return;
    this.#finished = true;
    try {
      this.#accountingTicket?.unknown(reason, this.#raw);
      this.#ticket?.unknown(reason, this.#raw);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
  }
}
