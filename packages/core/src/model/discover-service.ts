import type { ReadableStreamReadResult } from "node:stream/web";
import type { ProviderTable } from "./config.js";
import { backoffMs, classifyResponse, retryAfterAdvice, withAttribution } from "./http.js";
import type { FetchLike } from "./http.js";
import { classifyModelFailure } from "./failure.js";
import { ModelErrorBodyFailure } from "./error-body.js";
import type { ModelCapacityReference } from "./client.js";
import type { CapacityAttempt, CapacityRequest } from "./capacity-owner.js";
import { resolveModelEndpoint } from "./model-endpoint.js";
import { ModelFailure } from "./types.js";

export type ModelDiscoveryFailureReason =
  "unavailable" | "timeout" | "auth" | "protocol" | "invalid" | "unknown";

export class ModelDiscoveryFailure extends Error {
  constructor(
    readonly reason: ModelDiscoveryFailureReason,
    readonly streamUnconfirmed = false,
  ) {
    super("模型发现未完成（" + reason + "）；请检查所选服务、鉴权与模型目录");
    this.name = "ModelDiscoveryFailure";
  }
}

type DiscoveryBudget = { bytes: number; reads: number; rows: number };
type DiscoveryPage = { ids: string[]; next: string | null };

/** Selected response fields are strict; unrelated service metadata grants no capabilities. */
function discoveredPage(
  payload: unknown,
  budget: DiscoveryBudget,
  anthropic: boolean,
  cursors: ReadonlySet<string>,
  seen: ReadonlySet<string>,
): DiscoveryPage {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload))
    throw new ModelDiscoveryFailure("protocol");
  const value = payload as Record<string, unknown>;
  if (!("data" in value) && !("models" in value)) throw new ModelDiscoveryFailure("protocol");
  const rows: unknown[][] = [];
  for (const key of ["data", "models"]) {
    if (!(key in value)) continue;
    const list = value[key];
    // OpenAI-compatible services can include a second, differently shaped
    // `models` field as metadata. When `data` exists it is the sole directory;
    // still count secondary array rows against the existing response budget.
    if (key === "models" && "data" in value) {
      if (Array.isArray(list)) {
        budget.rows += list.length;
        if (budget.rows > 4096) throw new ModelDiscoveryFailure("protocol");
      }
      continue;
    }
    if (!Array.isArray(list) || list.length > 4096) throw new ModelDiscoveryFailure("protocol");
    budget.rows += list.length;
    if (budget.rows > 4096) throw new ModelDiscoveryFailure("protocol");
    rows.push(list);
  }
  const ids = new Set<string>();
  let first: string | undefined, last: string | undefined;
  for (const list of rows) {
    for (const row of list) {
      if (typeof row !== "object" || row === null || Array.isArray(row))
        throw new ModelDiscoveryFailure("protocol");
      const id = (row as Record<string, unknown>).id;
      if (
        typeof id !== "string" ||
        id.length === 0 ||
        id.length > 512 ||
        /[\u0000-\u001f\u007f]/.test(id)
      )
        throw new ModelDiscoveryFailure("protocol");
      ids.add(id);
      first ??= id;
      last = id;
    }
  }
  const markers = ["has_more", "last_id", "first_id"].some((key) => key in value);
  if (!markers) {
    if (cursors.size !== 0) throw new ModelDiscoveryFailure("protocol");
    return { ids: [...ids], next: null };
  }
  if (
    typeof value.has_more !== "boolean" ||
    !("last_id" in value) ||
    value.last_id !== (last ?? null) ||
    ("first_id" in value && value.first_id !== (first ?? null)) ||
    !Array.isArray(value.data) ||
    "models" in value
  )
    throw new ModelDiscoveryFailure("protocol");
  if (!value.has_more) return { ids: [...ids], next: null };
  if (
    !anthropic ||
    last === undefined ||
    cursors.has(last) ||
    ![...ids].some((id) => !seen.has(id))
  )
    throw new ModelDiscoveryFailure("protocol");
  return { ids: [...ids], next: last };
}

/** Only an explicitly selected, validated endpoint; no redirects, retries or model inference. */
export async function discoverModelIds(
  providerId: string,
  provider: ProviderTable,
  apiKey: string,
  fetchImpl: FetchLike = withAttribution(globalThis.fetch),
  options: { readonly signal?: AbortSignal; readonly capacity?: ModelCapacityReference } = {},
): Promise<string[]> {
  if (
    providerId.length === 0 ||
    providerId.length > 512 ||
    /[\u0000-\u001f\u007f]/.test(providerId)
  )
    throw new ModelDiscoveryFailure("invalid");
  let base: string;
  try {
    base = resolveModelEndpoint(provider.base_url).baseUrl;
  } catch {
    throw new ModelDiscoveryFailure("invalid");
  }
  if (provider.auth !== "none" && (apiKey.length === 0 || /[\r\n\u0000]/.test(apiKey)))
    throw new ModelDiscoveryFailure("auth");
  const capacity = options.capacity;
  if (capacity === undefined) throw new ModelDiscoveryFailure("invalid");
  const headers: Record<string, string> = { accept: "application/json" };
  if (provider.type === "anthropic-messages") {
    if (!/\/v\d+$/.test(base)) base += "/v1";
    if (provider.auth !== "none") headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (provider.auth !== "none") {
    headers.authorization = "Bearer " + apiKey;
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    capacity.owner.lifetimeSignal,
    ...(options.signal === undefined ? [] : [options.signal]),
  ]);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 10_000);
  const budget: DiscoveryBudget = { bytes: 0, reads: 0, rows: 0 };
  const ids = new Set<string>(),
    cursors = new Set<string>();
  const anthropic = provider.type === "anthropic-messages";
  let cursor: string | undefined;
  try {
    for (let page = 0; page < 64; page++) {
      signal.throwIfAborted();
      const query = anthropic
        ? "?limit=1000" + (cursor === undefined ? "" : "&after_id=" + encodeURIComponent(cursor))
        : "";
      // Await includes this page's original physical close; no next request can overtake it.
      const result = await fetchDiscoveryPage({
        providerId,
        base,
        url: base + "/models" + query,
        headers,
        fetchImpl,
        capacity,
        signal,
        timedOut: () => timedOut,
        budget,
        anthropic,
        cursors,
        seen: ids,
      });
      signal.throwIfAborted();
      for (const id of result.ids) ids.add(id);
      if (result.next === null) return [...ids];
      cursor = result.next;
      cursors.add(cursor);
    }
    throw new ModelDiscoveryFailure("protocol");
  } catch (error) {
    if (error instanceof ModelDiscoveryFailure) throw error;
    throw new ModelDiscoveryFailure(
      timedOut ? "timeout" : signal.aborted ? "unknown" : "unavailable",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** One original request/ticket owns every promise of one page, including failed closure. */
async function fetchDiscoveryPage(input: {
  providerId: string;
  base: string;
  url: string;
  headers: Record<string, string>;
  fetchImpl: FetchLike;
  capacity: ModelCapacityReference;
  signal: AbortSignal;
  timedOut: () => boolean;
  budget: DiscoveryBudget;
  anthropic: boolean;
  cursors: ReadonlySet<string>;
  seen: ReadonlySet<string>;
}): Promise<DiscoveryPage> {
  const { providerId, base, url, headers, fetchImpl, capacity, signal, budget } = input;
  const physical: {
    fetch?: Promise<Response>;
    response?: Response;
    reader?: ReadableStreamDefaultReader<Uint8Array>;
    read?: Promise<ReadableStreamReadResult<Uint8Array>>;
    cancel?: Promise<void>;
    close?: Promise<void>;
    classification?: Promise<ModelFailure>;
    errorBody?: ModelErrorBodyFailure;
  } = {};
  let attempt: CapacityAttempt | undefined;
  let request: CapacityRequest | undefined;
  let sent = false;
  let completed = false;
  let protocolComplete = false;
  let delay: number | undefined;
  const source = { provider: providerId, baseUrl: base };
  const feedback = (failure: ModelFailure): void => {
    if (!sent || attempt === undefined) return;
    if (signal.aborted && failure.status === undefined && failure.reason === undefined) return;
    delay ??= backoffMs(0, { maxRetries: 0, initialDelayMs: 500, maxDelayMs: 30_000 });
    capacity.owner.failure(attempt, failure, delay);
  };
  const cancelRead = (): void => {
    if (physical.cancel !== undefined || physical.reader === undefined) return;
    try {
      physical.cancel = physical.reader.cancel(signal.reason);
    } catch (error) {
      physical.cancel = Promise.reject(error);
    }
    void physical.cancel.catch(() => undefined);
  };
  signal.addEventListener("abort", cancelRead, { once: true });
  try {
    signal.throwIfAborted();
    request = capacity.owner.createRequest(capacity.binding, {
      ...capacity.context,
      ...(capacity.log === undefined ? {} : { log: capacity.log }),
      purpose: "discovery",
      demand: { kind: "token-free" },
      signal,
    });
    for (;;) {
      attempt = await capacity.owner.acquire(request);
      if (capacity.owner.markSent(attempt, physical)) break;
      const reason: unknown = attempt.signal.reason;
      attempt = undefined;
      if (!(reason instanceof ModelFailure) || reason.code !== "RATE_LIMIT") throw reason;
    }
    sent = true;
    physical.fetch = fetchImpl(url, { headers, signal, redirect: "error" });
    const response = (physical.response = await physical.fetch);
    capacity.owner.requestLog.response(attempt, response.status);
    if (!response.ok) {
      feedback(
        classifyModelFailure({
          status: response.status,
          source,
          ...retryAfterAdvice(response.headers.get("retry-after")),
        }),
      );
      try {
        physical.classification = classifyResponse(response, signal, source);
        feedback(await physical.classification);
      } catch (error) {
        if (error instanceof ModelErrorBodyFailure) physical.errorBody = error;
        throw error;
      } finally {
        completed = physical.errorBody === undefined;
      }
      throw new ModelDiscoveryFailure(
        response.status === 401 || response.status === 403
          ? "auth"
          : response.status === 408 || response.status === 504
            ? "timeout"
            : response.status >= 500 || response.status === 429
              ? "unavailable"
              : "invalid",
      );
    }
    signal.throwIfAborted();
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > 1_048_576 - budget.bytes))
      throw new ModelDiscoveryFailure("protocol");
    if (response.body === null) throw new ModelDiscoveryFailure("protocol");
    const reader = (physical.reader = response.body.getReader());
    const bytes = new Uint8Array(1_048_576 - budget.bytes);
    let used = 0;
    for (;;) {
      if (budget.reads >= 16_384) throw new ModelDiscoveryFailure("protocol");
      budget.reads++;
      signal.throwIfAborted();
      physical.read = reader.read();
      const chunk = await physical.read;
      signal.throwIfAborted();
      if (chunk.done) {
        completed = true;
        break;
      }
      if (!(chunk.value instanceof Uint8Array) || chunk.value.length > bytes.length - used)
        throw new ModelDiscoveryFailure("protocol");
      bytes.set(chunk.value, used);
      used += chunk.value.length;
      budget.bytes += chunk.value.length;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)),
      );
    } catch {
      throw new ModelDiscoveryFailure("protocol");
    }
    signal.throwIfAborted();
    const page = discoveredPage(payload, budget, input.anthropic, input.cursors, input.seen);
    protocolComplete = true;
    capacity.owner.requestLog.protocol(attempt);
    return page;
  } catch (cause) {
    if (cause instanceof ModelDiscoveryFailure && attempt !== undefined)
      capacity.owner.requestLog.failure(
        attempt,
        new ModelFailure(
          cause.reason === "auth"
            ? "AUTH"
            : cause.reason === "timeout"
              ? "TIMEOUT"
              : cause.reason === "invalid" || cause.reason === "protocol"
                ? "INVALID"
                : "TRANSPORT",
          "模型目录请求未完成",
        ),
      );
    if (!(cause instanceof ModelDiscoveryFailure))
      feedback(
        cause instanceof ModelFailure ? cause : new ModelFailure("TRANSPORT", "模型目录请求失败"),
      );
    const failure =
      cause instanceof ModelDiscoveryFailure
        ? cause
        : new ModelDiscoveryFailure(
            input.timedOut() ? "timeout" : signal.aborted ? "unknown" : "unavailable",
          );
    throw failure;
  } finally {
    try {
      // Original promises stay with the sent ticket, including rejected or uncooperative close.
      physical.close ??= (async () => {
        if (physical.errorBody !== undefined) await physical.errorBody.settle();
        else if (!completed) {
          if (physical.reader !== undefined) cancelRead();
          else if (physical.response?.body !== undefined && physical.response.body !== null)
            physical.cancel = physical.response.body.cancel(signal.reason);
        }
        const [read, cancel] = await Promise.allSettled([physical.read, physical.cancel]);
        const expected =
          signal.aborted &&
          read?.status === "rejected" &&
          (read.reason === signal.reason ||
            (read.reason instanceof DOMException && read.reason.name === "AbortError"));
        if ((read?.status === "rejected" && !expected) || cancel?.status === "rejected")
          throw new ModelDiscoveryFailure("unknown", true);
        physical.reader?.releaseLock();
      })();
      await physical.close;
      if (sent && attempt !== undefined)
        capacity.owner.finish(attempt, undefined, protocolComplete);
    } catch {
      throw new ModelDiscoveryFailure("unknown", true);
    } finally {
      signal.removeEventListener("abort", cancelRead);
      if (!sent && attempt !== undefined) capacity.owner.refundUnsent(attempt);
      if (request !== undefined) capacity.owner.requestLog.end(request, signal.aborted);
    }
  }
}
