/**
 * Kimi搜索REST：完整Basic/Pro参数，30秒覆盖请求、正文与释放。
 * 计费只依据厂商规则；无法确认的响应不声称免费。不自动跟随重定向。
 */
import { TOOL_RESULT_LIMIT } from "../ant/context-budget.js";
import { POST_INJECT_LIMIT } from "../hooks.js";
import type { BoundModel } from "../model/types.js";
import type { ModelCapacityReference } from "../model/client.js";
import { ModelFailure } from "../model/types.js";
import { KimiSearchRequest, searchFailure } from "./kimi-request.js";
import { parseKimiSearchArgs, validateKimiSearchSettings } from "./kimi-input.js";
import type { KimiSearchSettings } from "./kimi-input.js";

export interface KimiSearchResult {
  readonly output: string;
  readonly isError?: boolean;
}

export type KimiSearchFetch = typeof globalThis.fetch;
export interface KimiSearchOptions extends KimiSearchSettings {
  readonly signal?: AbortSignal;
  readonly capacity?: ModelCapacityReference;
  readonly assertCurrent?: () => void;
  readonly beforeDispatch?: () => void;
}

/** A locally refused, not-yet-sent search is not a provider or transport failure. */
export class KimiSearchPermissionError extends Error {}

const KIMI_OUTPUT_BYTES = 16 * 1024;
// Worker会追加既有post-hook尾注；合并后仍须让通用prune保持完整结果块。
const KIMI_OUTPUT_CHARACTERS = TOOL_RESULT_LIMIT - POST_INJECT_LIMIT - "\n[hooks] ".length;

export async function executeKimiWebSearch(
  args: unknown,
  bound: BoundModel,
  tier: "basic" | "pro",
  fallbackLimit: number,
  fetchImpl: KimiSearchFetch = globalThis.fetch,
  options: KimiSearchOptions = {},
): Promise<KimiSearchResult> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const parsed = parseKimiSearchArgs(args, fallbackLimit);
  if ("error" in parsed) return { output: "错误：" + parsed.error, isError: true };
  const settingsError = validateKimiSearchSettings(tier, options);
  if (settingsError !== undefined) return { output: "错误：" + settingsError, isError: true };
  const sites = options.sites === undefined ? undefined : [...options.sites];
  const timeWindow = options.timeWindow === undefined ? undefined : { ...options.timeWindow };
  const includeContent = options.includeContent ?? false;
  const { query, limit } = parsed;
  const endpoint =
    bound.baseUrl.replace(/\/+$/, "") + "/tools/search" + (tier === "pro" ? "_pro" : "");
  const body = {
    text_query: query,
    limit,
    timeout_seconds: 20,
    ...(tier === "basic" ? { include_content: includeContent } : {}),
    ...(sites !== undefined ? { sites } : {}),
    ...(timeWindow !== undefined ? { time_window: timeWindow } : {}),
  };
  const request = new KimiSearchRequest(bound, body, options);
  return request.execute(() =>
    runKimiSearch(request, endpoint, fetchImpl, tier, query, limit, includeContent),
  );
}

async function runKimiSearch(
  request: KimiSearchRequest,
  endpoint: string,
  fetchImpl: KimiSearchFetch,
  tier: "basic" | "pro",
  query: string,
  limit: number,
  includeContent: boolean,
): Promise<KimiSearchResult> {
  let response: Response | undefined;
  let result: KimiSearchResult | undefined;
  try {
    response = await request.send(endpoint, fetchImpl);
    if (response.status !== 200) {
      await request.readError(response);
      request.finishBudget("http-failed");
      result = searchFailure("HTTP " + response.status + describeKimiStatus(response.status));
    } else {
      const payload = await request.readPayload(response);
      const raw =
        payload !== null && typeof payload === "object"
          ? (payload as { search_results?: unknown }).search_results
          : undefined;
      if (!Array.isArray(raw)) throw new ModelFailure("INVALID", "缺少search_results数组");
      const billable = raw.length > 0 ? 1 : 0;
      request.feeFacts = {
        ...request.feeFacts,
        search_result_count: raw.length,
        billable_search_requests: billable,
        [tier === "pro"
          ? "kimi_pro_billable_search_requests"
          : "kimi_basic_billable_search_requests"]: billable,
      };
      request.finishBudget("kimi-token-unknown");
      let shortened = raw.length > limit;
      const clip = (value: string, max: number): string => {
        const encoded = Buffer.from(value);
        if (encoded.length <= max) return value;
        shortened = true;
        return new TextDecoder().decode(encoded.subarray(0, max - 3), { stream: true }) + "…";
      };
      const displayQuery = clip(query, 512);
      if (raw.length === 0) {
        result = {
          output: "未找到结果（query：" + displayQuery + "；空结果不计费）。可换关键词再试。",
        };
      } else {
        const footer = "\n部分结果或字段因显示预算被省略/截断；完整URL未截断。";
        const heading = "条结果（引擎：" + tier + "；query：" + displayQuery + "）：";
        const reserved = "找到 20 " + heading + footer;
        let used = Buffer.byteLength(reserved);
        let usedCharacters = reserved.length;
        const blocks: string[] = [];
        for (const entry of raw.slice(0, limit)) {
          if (entry === null || typeof entry !== "object") {
            shortened = true;
            continue;
          }
          const item = entry as Record<string, unknown>;
          const url = item["url"];
          if (
            typeof url !== "string" ||
            Buffer.byteLength(url) > 2048 ||
            /[\s\u0000-\u001f\u007f]/u.test(url)
          ) {
            shortened = true;
            continue;
          }
          try {
            const target = new URL(url);
            if (
              !["http:", "https:"].includes(target.protocol) ||
              target.username !== "" ||
              target.password !== ""
            ) {
              shortened = true;
              continue;
            }
          } catch {
            shortened = true;
            continue;
          }
          const title = typeof item["title"] === "string" ? clip(item["title"], 512) : "(无标题)";
          const meta: string[] = [];
          for (const [key, prefix] of [
            ["date", ""],
            ["authority", "权威度 "],
            ["site_name", ""],
          ] as const) {
            const value = item[key];
            if (typeof value === "string" && value.length > 0) meta.push(prefix + clip(value, 128));
          }
          const lines = [
            "[" +
              (blocks.length + 1) +
              "] " +
              title +
              " — " +
              url +
              (meta.length > 0 ? "（" + meta.join("，") + "）" : ""),
          ];
          const snippet = typeof item["snippet"] === "string" ? item["snippet"] : "";
          const text =
            tier === "pro" && Array.isArray(item["chunks"])
              ? item["chunks"]
                  .flatMap((chunk: unknown) => {
                    if (chunk === null || typeof chunk !== "object") return [];
                    const value = (chunk as { text?: unknown }).text;
                    return typeof value === "string" ? [value] : [];
                  })
                  .join("\n")
              : includeContent && typeof item["text"] === "string"
                ? item["text"]
                : "";
          for (const [value, prefix, maxBytes] of [
            [snippet, "    ", 1024],
            [text, "    正文摘录：", 2048],
          ] as const) {
            if (value.length === 0) continue;
            const partial = "\n" + lines.join("\n") + "\n" + prefix;
            const available =
              blocks.length === 0
                ? Math.min(
                    maxBytes,
                    KIMI_OUTPUT_BYTES - used - Buffer.byteLength(partial),
                    KIMI_OUTPUT_CHARACTERS - usedCharacters - partial.length,
                  )
                : maxBytes;
            if (available < 3) {
              shortened = true;
              continue;
            }
            lines.push(prefix + clip(value, available));
          }
          const block = "\n" + lines.join("\n");
          const blockBytes = Buffer.byteLength(block);
          if (
            used + blockBytes > KIMI_OUTPUT_BYTES ||
            usedCharacters + block.length > KIMI_OUTPUT_CHARACTERS
          ) {
            shortened = true;
            break;
          }
          used += blockBytes;
          usedCharacters += block.length;
          blocks.push(block);
        }
        result =
          blocks.length === 0
            ? searchFailure("非空响应没有可展示的有效结果或完整HTTP(S) URL")
            : {
                output:
                  "找到 " +
                  blocks.length +
                  " " +
                  heading +
                  blocks.join("") +
                  (shortened ? footer : ""),
              };
      }
    }
  } catch (error) {
    if (request.isBudgetFailure(error)) throw error;
    if (error instanceof KimiSearchPermissionError) {
      result = { output: error.message, isError: true };
    } else {
      request.failure(
        error instanceof ModelFailure ? error : new ModelFailure("INVALID", "搜索响应处理失败"),
      );
      request.finishBudget(
        request.signal.aborted
          ? "cancelled"
          : response === undefined
            ? "transport-failed"
            : "response-incomplete",
      );
      result = searchFailure("网络、响应读取或JSON/数据格式失败；可精简关键词后重试");
    }
  }
  request.signal.throwIfAborted();
  return result ?? searchFailure("未收到可确认的搜索结果");
}

function describeKimiStatus(status: number): string {
  if (status === 429) return "——限流，请稍后重试";
  if (status === 504) return "——搜索超时，可精简关键词后重试";
  if (status === 401 || status === 403) return "——请检查密钥及账号权限";
  return "";
}
