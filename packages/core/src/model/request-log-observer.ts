import { types as utilTypes } from "node:util";

import type { ModelCapacityContext } from "./capacity-owner.js";
import type { CapacityDemand } from "./capacity-window.js";
import type {
  ModelRequestLogEvent,
  ModelRequestLogMetadata,
  ModelRequestLogObserver,
} from "./request-log.js";
import { modelRequestLogEventSchema } from "./request-log.js";
import { ModelFailure } from "./types.js";
import type { WireType } from "./types.js";
import { projectUsageTokens } from "./usage-tokens.js";

type Fields = Partial<
  Pick<
    ModelRequestLogEvent,
    "status" | "failureCode" | "failureReason" | "outcome" | "usage" | "estimate"
  >
>;
interface Request {
  readonly base: Pick<
    ModelRequestLogEvent,
    | "runtimeId"
    | "requestId"
    | "purpose"
    | "provider"
    | "model"
    | "wire"
    | "taskId"
    | "rootTaskId"
    | "sessionId"
    | "memory"
  >;
  readonly started: number;
  attempt: number;
  sent: boolean;
  closed: boolean;
  ended: boolean;
  callerCancelled: boolean;
  outcome?: ModelRequestLogEvent["outcome"];
  latest?: Attempt;
}
interface Attempt {
  readonly request: Request;
  readonly ordinal: number;
  readonly queued: number;
  admitted?: number;
  sentAt?: number;
  sent: boolean;
  closed: boolean;
  cancelled: boolean;
  failure: boolean;
  usageObserved: boolean;
}
function label(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  // Config aliases/IDs remain useful, but arbitrary strings are not a diagnostic outlet.
  return /^[\p{L}\p{N}][\p{L}\p{N}._:@/-]{0,511}$/u.test(value) &&
    !/\/\/|^[a-z]:\//iu.test(value) &&
    !/(?:^sk[-_]|^AIza|bearer|api[-_]?key|password|secret|token[=:])/iu.test(value)
    ? value
    : "omitted";
}
const elapsed = (since: number): number => Math.max(0, Math.floor(performance.now() - since));
const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;

function callerCancellation(error: unknown, signal?: AbortSignal): "yes" | "no" | "unknown" {
  if (signal === undefined || !(error instanceof ModelFailure) || error.code !== "TIMEOUT")
    return "no";
  try {
    if (nativeAborted === undefined) return "unknown";
    return nativeAborted.call(signal) === true ? "yes" : "no";
  } catch {
    return "unknown";
  }
}

/** An abort reason is diagnostic input only; it must not affect cancellation or expose text. */
function cancellationFields(signal: AbortSignal): Fields {
  try {
    const reason: unknown = signal.reason;
    if (utilTypes.isProxy(reason)) return {};
    if (utilTypes.isNativeError(reason) && reason instanceof ModelFailure) {
      const code = Object.getOwnPropertyDescriptor(reason, "code");
      if (code !== undefined && "value" in code && code.value === "TIMEOUT")
        return { failureCode: "TIMEOUT" };
    }
    if (typeof DOMException !== "undefined" && reason instanceof DOMException) {
      const nativeName = Object.getOwnPropertyDescriptor(DOMException.prototype, "name")?.get;
      if (nativeName?.call(reason) === "TimeoutError") return { failureCode: "TIMEOUT" };
    }
  } catch {
    // A hostile reason, getter or proxy is not evidence of a timeout.
  }
  return {};
}

/** Weak identities add observation only; no queues, timers or physical resource ownership. */
export class ModelRequestLog {
  readonly #requests = new WeakMap<object, Request>();
  readonly #attempts = new WeakMap<object, Attempt>();
  #failures = 0;
  constructor(private readonly observer?: ModelRequestLogObserver) {}
  get failures(): number {
    return this.#failures;
  }
  request(
    key: object,
    id: string,
    input: ModelCapacityContext & { demand: CapacityDemand; log?: ModelRequestLogMetadata },
  ): void {
    if (this.observer === undefined) return;
    const metadata: ModelRequestLogMetadata = {};
    for (const field of ["provider", "model"] as const) {
      const value = label(input.log?.[field]);
      if (value !== undefined) metadata[field] = value;
    }
    if (input.log?.wire !== undefined) metadata.wire = input.log.wire;
    if (input.log?.memory !== undefined) metadata.memory = input.log.memory;
    const context: Pick<ModelRequestLogEvent, "taskId" | "rootTaskId" | "sessionId"> = {};
    for (const field of ["taskId", "rootTaskId", "sessionId"] as const) {
      const value = label(input[field]);
      if (value !== undefined) context[field] = value;
    }
    const request: Request = {
      base: {
        runtimeId: this.observer.runtimeId,
        requestId: `${this.observer.runtimeId}:${id}`,
        purpose: input.purpose,
        ...metadata,
        ...context,
      },
      started: performance.now(),
      attempt: 0,
      sent: false,
      closed: true,
      ended: false,
      callerCancelled: false,
    };
    this.#requests.set(key, request);
    this.#emit(
      request,
      "request",
      undefined,
      input.demand.kind === "tokens"
        ? {
            estimate: { inputTokens: input.demand.input, outputLimit: input.demand.output },
          }
        : {},
    );
  }
  queued(request: object, key: object): void {
    const state = this.#requests.get(request);
    if (state === undefined) return;
    const attempt: Attempt = {
      request: state,
      ordinal: ++state.attempt,
      queued: performance.now(),
      sent: false,
      closed: true,
      cancelled: false,
      failure: false,
      usageObserved: false,
    };
    state.latest = attempt;
    this.#attempts.set(key, attempt);
    this.#emit(state, "queued", attempt);
  }
  admitted(key: object): void {
    const attempt = this.#attempts.get(key);
    if (attempt === undefined) return;
    attempt.admitted = performance.now();
    this.#emit(attempt.request, "admitted", attempt);
  }
  sent(key: object): void {
    const attempt = this.#attempts.get(key);
    if (attempt === undefined || attempt.sent) return;
    attempt.sent = true;
    attempt.sentAt = performance.now();
    attempt.closed = attempt.request.closed = false;
    attempt.request.sent = true;
    this.#emit(attempt.request, "sent", attempt);
  }
  response(key: object, status: number): void {
    const attempt = this.#attempts.get(key);
    if (attempt !== undefined) this.#emit(attempt.request, "response", attempt, { status });
  }
  failure(key: object, error: unknown): void {
    const attempt = this.#attempts.get(key);
    if (attempt === undefined) return;
    attempt.failure = true;
    this.#emit(attempt.request, "failure", attempt, this.#failure(error));
  }
  cancel(key: object, error: unknown, signal?: AbortSignal): void {
    const attempt = this.#attempts.get(key);
    if (attempt === undefined || attempt.cancelled) return;
    attempt.cancelled = true;
    const caller = callerCancellation(error, signal);
    if (caller !== "no") attempt.request.callerCancelled = true;
    this.#emit(attempt.request, "cancelled", attempt, {
      ...(caller === "yes" && signal !== undefined
        ? cancellationFields(signal)
        : caller === "unknown"
          ? {}
          : this.#failure(error)),
      outcome: "cancelled",
    });
  }
  cancelRequest(request: object, signal: AbortSignal, verified = true): void {
    const state = this.#requests.get(request);
    if (state === undefined || state.callerCancelled) return;
    state.callerCancelled = true;
    state.outcome = "cancelled";
    // A prior retry may have sent even though this new attempt never began.
    this.#emit(state, "cancelled", undefined, {
      ...(verified ? cancellationFields(signal) : {}),
      outcome: "cancelled",
    });
  }
  rejected(request: object, error: unknown, signal?: AbortSignal): void {
    const caller = callerCancellation(error, signal);
    if (caller !== "no" && signal !== undefined) {
      this.cancelRequest(request, signal, caller === "yes");
      return;
    }
    const state = this.#requests.get(request);
    if (state !== undefined) {
      state.outcome = "failed";
      this.#emit(state, "failure", undefined, this.#failure(error));
    }
  }
  protocol(key: object): void {
    const attempt = this.#attempts.get(key);
    if (attempt !== undefined)
      this.#emit(attempt.request, "protocol", attempt, { outcome: "succeeded" });
  }
  usage(
    key: object,
    wire: WireType,
    raw: Record<string, unknown> | undefined,
    actual: boolean,
  ): void {
    const attempt = this.#attempts.get(key);
    if (attempt === undefined || attempt.usageObserved) return;
    attempt.usageObserved = true;
    this.#emit(attempt.request, "usage", attempt, {
      usage: { state: actual ? "actual" : "unknown", tokens: projectUsageTokens(wire, raw) },
    });
  }
  finish(key: object, successful: boolean): void {
    const attempt = this.#attempts.get(key);
    if (attempt === undefined || attempt.closed) return;
    attempt.closed = attempt.request.closed = true;
    attempt.request.outcome = attempt.cancelled ? "cancelled" : successful ? "succeeded" : "failed";
    this.#emit(attempt.request, "finished", attempt, {
      outcome: attempt.cancelled ? "cancelled" : successful ? "succeeded" : "failed",
    });
  }
  end(key: object, cancelled = false): void {
    const state = this.#requests.get(key);
    if (state === undefined || state.ended) return;
    state.ended = true;
    if (cancelled && !state.callerCancelled && !state.latest?.cancelled)
      this.#emit(state, "cancelled", state.latest, { outcome: "cancelled" });
    this.#emit(state, "logical-finished", state.latest, {
      outcome: cancelled
        ? "cancelled"
        : state.closed
          ? (state.outcome ?? (state.latest?.cancelled ? "cancelled" : "unknown"))
          : "unknown",
    });
  }
  #failure(error: unknown): Fields {
    return error instanceof ModelFailure
      ? {
          failureCode: error.code,
          ...(error.status === undefined ? {} : { status: error.status }),
          ...(error.reason === undefined ? {} : { failureReason: error.reason }),
        }
      : { failureCode: "TRANSPORT" };
  }
  #emit(
    request: Request,
    phase: ModelRequestLogEvent["phase"],
    attempt?: Attempt,
    fields: Fields = {},
  ): void {
    try {
      const event = modelRequestLogEventSchema.parse({
        version: 1,
        source: "model-request",
        ...request.base,
        phase,
        atMs: Date.now(),
        ...(attempt === undefined
          ? {}
          : {
              attempt: attempt.ordinal,
              queuedMs: Math.max(
                0,
                Math.floor((attempt.admitted ?? performance.now()) - attempt.queued),
              ),
            }),
        durationMs: elapsed(attempt?.sentAt ?? request.started),
        sent: attempt?.sent ?? request.sent,
        resourcesClosed: attempt?.closed ?? request.closed,
        ...fields,
      });
      this.observer?.emit(Object.freeze(event));
    } catch {
      this.#failures = Math.min(Number.MAX_SAFE_INTEGER, this.#failures + 1);
    }
  }
}
