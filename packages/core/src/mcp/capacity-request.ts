import type { ModelCapacityReference } from "../model/client.js";
import type { CapacityAttempt, CapacityRequest } from "../model/capacity-owner.js";
import type { CapacityBodyTicket } from "../model/capacity-body.js";
import { ModelFailure } from "../model/types.js";
import { backoffMs, retryAfterAdvice } from "../model/http.js";
import { classifyModelFailure } from "../model/failure.js";
import { parseToolCompletion } from "./notification.js";
import { protocolRecord } from "./protocol.js";
import type { McpProtocolEra } from "./protocol.js";
import type { JsonRpcMessage } from "./contracts.js";

/** One associated tool's original body and admission, retained until physical confirmation. */
export class McpCapacityRequest {
  readonly signal: AbortSignal;
  readonly wire: JsonRpcMessage;
  readonly #body: CapacityBodyTicket;
  readonly #request: CapacityRequest;
  #attempt: CapacityAttempt | undefined;
  #sent = false;
  #finished = false;
  #success = false;
  #delay: number | undefined;
  constructor(
    private readonly capacity: ModelCapacityReference,
    message: JsonRpcMessage,
    signal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([signal, capacity.owner.lifetimeSignal]);
    this.signal.throwIfAborted();
    this.#body = capacity.owner.serializeBody(message);
    try {
      if (this.#body.bytes > 4 * 1024 * 1024)
        throw new ModelFailure("INVALID", "MCP原请求正文超过4MiB，未发送");
      this.wire = JSON.parse(this.#body.body) as JsonRpcMessage;
      const pending: object[] = [this.wire];
      while (pending.length > 0) {
        const item = pending.pop();
        if (item === undefined) break;
        for (const child of Object.values(item))
          if (child !== null && typeof child === "object") pending.push(child);
        Object.freeze(item);
      }
      this.#request = capacity.owner.createRequest(capacity.binding, {
        ...capacity.context,
        ...(capacity.log === undefined ? {} : { log: capacity.log }),
        purpose: "mcp",
        demand: { kind: "unknown" },
        signal: this.signal,
      });
    } catch (error) {
      capacity.owner.releaseBody(this.#body);
      throw error;
    }
  }
  get body(): string {
    return this.#body.body;
  }
  get sent(): boolean {
    return this.#sent;
  }
  async acquire(): Promise<void> {
    this.#attempt = await this.capacity.owner.acquire(this.#request);
  }
  /** A false result only requeues this original unsent request, with its original deadline. */
  markSent(physicalOwner: object, beforeSend?: () => void): boolean {
    const attempt = this.#attempt;
    this.signal.throwIfAborted();
    if (attempt === undefined || !this.capacity.owner.readyToSend(attempt)) return false;
    beforeSend?.();
    this.signal.throwIfAborted();
    if (!this.capacity.owner.markSent(attempt, physicalOwner)) return false;
    this.#sent = true;
    return true;
  }
  httpFailure(response: Response, url: string, payload?: unknown): void {
    if (this.#attempt !== undefined)
      this.capacity.owner.requestLog.response(this.#attempt, response.status);
    this.failure(
      classifyModelFailure({
        status: response.status,
        payload,
        source: { provider: "mcp", baseUrl: url },
        ...retryAfterAdvice(response.headers.get("retry-after")),
      }),
    );
  }
  failure(failure: ModelFailure): void {
    if (!this.#sent || this.#attempt === undefined) return;
    if (this.signal.aborted && failure.status === undefined && failure.reason === undefined) return;
    this.#delay ??= backoffMs(0, { maxRetries: 0, initialDelayMs: 500, maxDelayMs: 500 });
    this.capacity.owner.failure(this.#attempt, failure, this.#delay);
  }
  terminal(message: unknown, era: McpProtocolEra): void {
    if (!protocolRecord(message)) return;
    if (Object.hasOwn(message, "error")) {
      const failure = classifyModelFailure({ payload: message });
      if (failure.reason !== undefined) this.failure(failure);
      return;
    }
    if (!Object.hasOwn(message, "result")) return;
    try {
      this.#success = !parseToolCompletion(message.result, era).isError;
      if (this.#success && this.#attempt !== undefined)
        this.capacity.owner.requestLog.protocol(this.#attempt);
    } catch {
      this.#success = false;
    }
  }
  finish(confirmed: boolean, successful: boolean): void {
    if (this.#finished || (this.#sent && !confirmed)) return;
    this.#finished = true;
    try {
      if (this.#attempt !== undefined) {
        if (this.#sent)
          this.capacity.owner.finish(this.#attempt, undefined, successful && this.#success);
        else this.capacity.owner.refundUnsent(this.#attempt);
      }
    } finally {
      this.capacity.owner.releaseBody(this.#body);
      this.capacity.owner.requestLog.end(this.#request, this.signal.aborted);
    }
  }
}
