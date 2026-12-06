import type { ToolResult } from "./tools.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import type { NetworkGetResponse } from "../sandbox/network-get.js";
import { NetworkGetCloseFailure } from "../sandbox/network-get-resources.js";

export interface WebFetchOptions {
  readonly network: NetworkAccess;
  readonly assertCurrent: () => void;
  readonly beforeDispatch?: () => void;
}

const WEB_FETCH_TIMEOUT_MS = 30_000;
const WEB_FETCH_MAX_BYTES = 64 * 1024;

/** Permission refusal is distinct from a transport error; original close evidence still wins. */
export class WebFetchPermissionError extends Error {}

/** The same target is used for preflight, authorization and the actual GET. */
export function webFetchTarget(args: unknown): string | undefined {
  const parsed: unknown = typeof args === "string" ? safeParse(args) : args;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("url" in parsed) ||
    typeof parsed.url !== "string"
  )
    return undefined;
  try {
    const target = new URL(parsed.url);
    if (!["https:", "http:"].includes(target.protocol) || target.username || target.password)
      return undefined;
    target.hash = "";
    return target.href;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return undefined;
  }
}

/** Bounded HTTP GET; caller cancellation and the deadline own the entire body lifetime. */
export async function executeWebFetch(
  args: unknown,
  signal?: AbortSignal,
  options?: WebFetchOptions,
): Promise<ToolResult> {
  signal?.throwIfAborted();
  const url = webFetchTarget(args);
  if (url === undefined)
    return { output: "错误：web_fetch 需要有效且不含凭证的 HTTP(S) url 参数", isError: true };
  if (options === undefined)
    return { output: "错误：缺少可信网络出口，GET 未派发。", isError: true };
  options.assertCurrent();
  options.network.assertCurrent();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("web_fetch deadline"));
  }, WEB_FETCH_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let response: Response | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let acquired: NetworkGetResponse | undefined;
  let result: ToolResult, readFailure: ToolResult["readFailure"];
  const cleanupFailures: unknown[] = [];
  try {
    acquired = await options.network.get(url, {
      signal: requestSignal,
      assertCurrent: options.assertCurrent,
      ...(options.beforeDispatch === undefined ? {} : { beforeDispatch: options.beforeDispatch }),
    });
    response = acquired.response;
    requestSignal.throwIfAborted();
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      let next: string | undefined;
      const location = response.headers.get("location");
      if (location) {
        try {
          next = webFetchTarget({ url: new URL(location, url).href });
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
      result = {
        output: `HTTP ${response.status}：重定向未跟随，请独立请求并授权新 URL。${next ? `\nURL: ${next}` : ""}`,
        isError: true,
      };
    } else if (!response.ok) {
      result = {
        output: `HTTP ${response.status}: ${response.statusText}\nURL: ${url}`,
        isError: true,
      };
    } else {
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (
        !contentType.includes("text/") &&
        !contentType.includes("json") &&
        !contentType.includes("xml") &&
        !contentType.includes("javascript")
      ) {
        result = {
          output: `不支持的 content-type: ${contentType}（仅支持文本类内容）`,
          isError: true,
        };
      } else {
        const bytes = new Uint8Array(WEB_FETCH_MAX_BYTES + 1);
        let total = 0;
        reader = response.body?.getReader();
        if (reader) {
          while (total < bytes.length) {
            requestSignal.throwIfAborted();
            const pendingRead = reader.read();
            let abortRead: (() => void) | undefined;
            const abortedRead = new Promise<never>((_, reject) => {
              abortRead = () => reject(requestSignal.reason);
              requestSignal.addEventListener("abort", abortRead, { once: true });
              if (requestSignal.aborted) abortRead();
            });
            let chunk: Awaited<typeof pendingRead>;
            try {
              // Both original promises stay observed even when cancellation wins.
              chunk = await Promise.race([pendingRead, abortedRead]);
            } finally {
              if (abortRead !== undefined) requestSignal.removeEventListener("abort", abortRead);
            }
            requestSignal.throwIfAborted();
            if (chunk.done) break;
            const accepted = chunk.value.subarray(0, bytes.length - total);
            bytes.set(accepted, total);
            total += accepted.byteLength;
          }
        }
        const truncated = total > WEB_FETCH_MAX_BYTES;
        // Streaming decode leaves an incomplete final UTF8 character out of a truncated prefix.
        const text = new TextDecoder().decode(
          bytes.subarray(0, Math.min(total, WEB_FETCH_MAX_BYTES)),
          { stream: truncated },
        );
        result = { output: truncated ? `${text}\n[已截断至 64KiB UTF-8 原文字节]` : text };
      }
    }
  } catch (error) {
    if (error instanceof NetworkGetCloseFailure)
      readFailure = { kind: "unconfirmed", cause: error.cause, confirmClose: error.confirmClose };
    result = timedOut
      ? { output: `获取超时（${WEB_FETCH_TIMEOUT_MS / 1000}s）：${url}`, isError: true }
      : error instanceof WebFetchPermissionError
        ? { output: `${error.message}\n此前的解析或连接可能已经发生。`, isError: true }
        : {
            output: `获取失败：工具网络政策、传输或响应未确认。\nURL: ${url}`,
            isError: true,
          };
  } finally {
    let cancellation: Promise<void> | undefined;
    try {
      cancellation = reader ? reader.cancel() : response?.body?.cancel();
      if (cancellation !== undefined)
        void cancellation.then(undefined, (cause: unknown) => {
          cleanupFailures.push(cause);
        });
    } catch (cause) {
      cleanupFailures.push(cause);
    }
    try {
      reader?.releaseLock();
    } catch (cause) {
      cleanupFailures.push(cause);
    }
    try {
      if (acquired !== undefined) await acquired.confirmClose(cancellation);
    } catch (cause) {
      readFailure = {
        kind: "unconfirmed",
        cause:
          cleanupFailures.length === 0
            ? cause
            : new AggregateError([...cleanupFailures, cause], "GET 正文与原资源未确认", { cause }),
        ...(acquired === undefined ? {} : { confirmClose: acquired.confirmClose }),
      };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  // The caller captures this exact close capability before any late cancellation/owner assertion.
  if (readFailure !== undefined) return { ...result, isError: true, readFailure };
  signal?.throwIfAborted();
  if (timedOut)
    return { output: `获取超时（${WEB_FETCH_TIMEOUT_MS / 1000}s）：${url}`, isError: true };
  if (cleanupFailures.length > 0)
    return {
      ...result,
      output: result.output + "\n[响应流释放失败，原资源已确认关闭]",
      isError: true,
      readFailure: {
        kind: "unavailable",
        cause: new AggregateError(cleanupFailures, "GET 响应流释放失败"),
      },
    };
  return result;
}

function safeParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
