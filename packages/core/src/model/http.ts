import type { BoundModel, RetryConfig } from "./types.js";
import { ModelFailure } from "./types.js";
import type { ModelRequestBudget } from "./request-budget.js";
import { classifyModelFailure } from "./failure.js";
import { readErrorPayload, ModelErrorBodyFailure } from "./error-body.js";

/** fetch 装饰器层（zcode 分层）：attribution → retry → 裸 fetch；协议补丁都是可组合包装器。 */
export type FetchLike = typeof globalThis.fetch;

export function withAttribution(fetchImpl: FetchLike): FetchLike {
  return (input, init) =>
    fetchImpl(input, {
      ...init,
      headers: {
        "user-agent": "codant-model-client/0.0.1",
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
}

const RETRYABLE_CODES = new Set(["RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"]);

export function backoffMs(attempt: number, retry: RetryConfig): number {
  const base = Math.min(retry.initialDelayMs * 2 ** attempt, retry.maxDelayMs);
  const jitter = base * (Math.random() * 0.4 - 0.2);
  return Math.round(base + jitter);
}

export function parseRetryAfter(value: string | null): number | undefined {
  return retryAfterAdvice(value).retryAfterMs;
}

export function retryAfterAdvice(
  value: string | null,
  receivedAt = Date.now(),
): {
  retryAfterMs?: number;
  retryAfterUnbounded?: true;
} {
  if (value === null) return {};
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000;
    return Number.isSafeInteger(ms) ? { retryAfterMs: ms } : { retryAfterUnbounded: true };
  }
  // HTTP-date only: do not let Date.parse accept negative numbers, decimals or local dates.
  const weekday = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
  const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  const month = `(?:${months.join("|")})`;
  const time = "[0-9]{2}:[0-9]{2}:[0-9]{2}";
  const imf = new RegExp(`^${weekday}, [0-9]{2} ${month} [0-9]{4} ${time} GMT$`);
  const asctime = new RegExp(`^${weekday} ${month} (?: [0-9]|[0-9]{2}) ${time} [0-9]{4}$`);
  const rfc850 = new RegExp(
    `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([0-9]{2})-(${month})-([0-9]{2}) (${time}) GMT$`,
  ).exec(text);
  let dateText = text;
  if (rfc850 !== null) {
    const [, day = "", monthName = "", suffix = "", clock = ""] = rfc850;
    const mm = String(months.indexOf(monthName) + 1).padStart(2, "0");
    const dateInYear = `${mm}-${day}T${clock}`;
    const receivedUtc = new Date(receivedAt);
    const cutoffYear = receivedUtc.getUTCFullYear() + 50;
    let year = Math.floor(cutoffYear / 100) * 100 + Number(suffix);
    // RFC 9110 §5.6.7 compares complete UTC timestamps, including the day and time.
    if (
      year > cutoffYear ||
      (year === cutoffYear && dateInYear > receivedUtc.toISOString().slice(5, 19))
    )
      year -= 100;
    dateText = `${String(year).padStart(4, "0")}-${dateInYear}Z`;
  } else if (asctime.test(text)) dateText += " GMT";
  else if (!imf.test(text)) return {};
  const date = Date.parse(dateText);
  if (!Number.isFinite(date)) return {};
  const calendar = new Date(date);
  const dayText = text.includes(",") ? text.split(", ")[1]?.slice(0, 2) : text.slice(8, 10);
  if (Number(dayText) !== calendar.getUTCDate()) return {};
  const ms = Math.max(date - receivedAt, 0);
  return Number.isSafeInteger(ms) ? { retryAfterMs: ms } : { retryAfterUnbounded: true };
}

function requestIdOf(headers: Headers): string | undefined {
  return (
    headers.get("x-request-id") ?? headers.get("request-id") ?? headers.get("trace-id") ?? undefined
  );
}

/** Parse only a complete bounded error body; failed physical cleanup cannot enter retry. */
export async function classifyResponse(
  response: Response,
  signal?: AbortSignal,
  source?: Pick<BoundModel, "provider" | "baseUrl">,
  advice = retryAfterAdvice(response.headers.get("retry-after")),
): Promise<ModelFailure> {
  const requestId = requestIdOf(response.headers);
  const payload = await readErrorPayload(response, signal);
  return classifyModelFailure({
    status: response.status,
    payload,
    ...advice,
    ...(source === undefined ? {} : { source }),
    ...(requestId === undefined ? {} : { requestId }),
  });
}

function hostedSearchUnconfirmed(failure: ModelFailure): ModelFailure {
  return new ModelFailure(
    failure.code,
    `${failure.message}；联网搜索可能已执行，状态未确认，未自动重试。`,
    {
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
      ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
      ...(failure.retryAfterUnbounded === undefined ? {} : { retryAfterUnbounded: true }),
      ...(failure.reason === undefined ? {} : { reason: failure.reason }),
      hostedSearchUnconfirmed: true,
    },
  );
}

/** transport 级重试（D5）：可重试码指数退避+jitter；Retry-After 优先；AUTH/QUOTA/INVALID 直接抛。 */
export async function fetchWithRetry(
  bound: BoundModel,
  run: (fetchImpl: FetchLike, signal: AbortSignal) => Promise<Response>,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
  budget?: ModelRequestBudget,
  onPhysicalSend?: () => void,
): Promise<Response> {
  if (budget === undefined) throw new ModelFailure("INVALID", "模型HTTP请求缺少原容量owner");
  signal = budget.signal;
  let attempt = 0;
  for (;;) {
    signal?.throwIfAborted();
    let attemptSignal: AbortSignal | undefined;
    try {
      await budget.acquireAttempt();
      attemptSignal = budget.beforeAttempt();
    } catch (error) {
      // The queue's TIMEOUT also represents caller cancellation before a retry is sent.
      if (attempt > 0 && error instanceof ModelFailure && error.code === "TIMEOUT")
        signal.throwIfAborted();
      throw error;
    }
    if (attemptSignal === undefined) continue;
    let response: Response;
    const guarded = budget.needsGuardedDispatch;
    let physicalStarted = !guarded;
    let physicalPromise = !guarded;
    let retryHeld = false;
    try {
      if (guarded) {
        let entered = false;
        const guardedFetch: FetchLike = (input, init) => {
          if (entered) throw new ModelFailure("INVALID", "同一模型尝试不能重复发送");
          entered = true;
          // Prepare options before the final check; getters cannot run between it and fetch.
          const options: RequestInit | undefined = budget.hasHostedTools
            ? { ...init, redirect: "error" }
            : init === undefined
              ? undefined
              : { ...init };
          if (!budget.commitDispatch()) {
            retryHeld = true;
            throw new ModelFailure("RATE_LIMIT", "模型容量已变更，重新排队");
          }
          physicalStarted = true;
          try {
            // A redirected POST would issue an unapproved second hosted request.
            const original = fetchImpl(input, options);
            budget.retainFetch(original);
            physicalPromise = true;
            return original;
          } finally {
            try {
              budget.publishDispatch();
            } catch (error) {
              // The already-invoked fetch remains owned even if admission observation fails.
              budget.retainFailure(error);
            } finally {
              try {
                onPhysicalSend?.();
              } catch {
                // Observation cannot replace an invoked physical request.
              }
            }
          }
        };
        const original = run(guardedFetch, attemptSignal);
        if (!physicalStarted) {
          void original.catch(() => undefined);
          throw new ModelFailure("INVALID", "模型请求未调用原发送入口");
        }
        response = await budget.observeResponse(original);
      } else {
        try {
          onPhysicalSend?.();
        } catch {
          // A host observer cannot replace the physical request outcome.
        }
        response = await budget.observeResponse(run(fetchImpl, attemptSignal));
      }
    } catch (error) {
      if (!physicalStarted) {
        budget.cancelBeforeDispatch();
        if (retryHeld) continue;
        throw error;
      }
      const failure = new ModelFailure(
        error instanceof Error && error.name === "AbortError" ? "TIMEOUT" : "TRANSPORT",
        "模型网络请求失败",
      );
      const wait = backoffMs(attempt, bound.retry);
      const retryAt = budget.retryClockNow() + wait;
      budget.reportFailure(failure, wait);
      if (physicalPromise) budget.physicalDone();
      else budget.retainFailure(error);
      budget.finishAttempt(signal.aborted ? "cancelled" : "transport-failed");
      if (signal?.aborted) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        const timeout = new ModelFailure("TIMEOUT", "请求被中止或超时");
        throw budget.hasHostedTools ? hostedSearchUnconfirmed(timeout) : timeout;
      }
      if (budget.hasHostedTools) throw hostedSearchUnconfirmed(failure);
      if (
        !physicalPromise ||
        !RETRYABLE_CODES.has(failure.code) ||
        attempt >= bound.retry.maxRetries
      )
        throw failure;
      await budget.waitForRetry(retryAt);
      attempt += 1;
      continue;
    }
    if (signal.aborted && response.ok) {
      try {
        await budget.cancelResponse(response);
      } finally {
        budget.finishAttempt("cancelled");
      }
      signal.throwIfAborted();
    }
    if (response.ok) return response;
    const receivedAt = budget.retryClockNow();
    const advice = retryAfterAdvice(response.headers.get("retry-after"));
    const wait = backoffMs(attempt, bound.retry);
    budget.reportFailure(
      classifyModelFailure({
        status: response.status,
        ...advice,
        source: bound,
      }),
      wait,
    );
    let failure: ModelFailure;
    try {
      failure = await classifyResponse(response, signal, bound, advice);
      budget.reportFailure(failure, wait);
      budget.physicalDone();
    } catch (error) {
      if (budget.hasHostedTools && !signal.aborted && error instanceof ModelErrorBodyFailure)
        error.markHostedUnconfirmed();
      budget.retainFailure(error);
      if (!(error instanceof ModelErrorBodyFailure)) budget.physicalDone();
      throw error;
    } finally {
      budget.finishAttempt(signal.aborted ? "cancelled" : "http-failed");
    }
    signal?.throwIfAborted();
    if (budget.hasHostedTools) throw hostedSearchUnconfirmed(failure);
    if (
      failure.retryAfterUnbounded === true ||
      !RETRYABLE_CODES.has(failure.code) ||
      attempt >= bound.retry.maxRetries
    )
      throw failure;
    // Shared congestion has already established a group cooldown at response receipt.
    if (failure.code !== "RATE_LIMIT" && failure.reason !== "overloaded")
      await budget.waitForRetry(receivedAt + (failure.retryAfterMs ?? wait));
    attempt += 1;
  }
}
