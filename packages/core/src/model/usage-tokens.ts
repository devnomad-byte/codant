import { numericUsage } from "./budget-usage.js";
import type { WireType } from "./types.js";

export interface UsageTokens {
  readonly source: "provider-raw-usage" | "unknown";
  readonly inputSemantics: "inclusive" | "partitioned";
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly uncachedInputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
}
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function add(...values: (number | null)[]): number | null {
  if (values.some((value) => value === null)) return null;
  const sum = values.reduce<number>((total, value) => total + (value ?? 0), 0);
  return Number.isSafeInteger(sum) ? sum : null;
}
/** Read actual numeric wire fields; no provider/model-name guesses, price table or quota inference. */
export function projectUsageTokens(wire: WireType, value?: Record<string, unknown>): UsageTokens {
  const raw = value !== undefined && numericUsage(value) ? value : {};
  const anthropic = wire === "anthropic-messages";
  const chat = wire === "openai-chat-completions";
  const base = count(raw[chat ? "prompt_tokens" : "input_tokens"]);
  const output = count(raw[chat ? "completion_tokens" : "output_tokens"]);
  const inputDetails = object(raw[chat ? "prompt_tokens_details" : "input_tokens_details"]);
  const outputDetails = object(raw[chat ? "completion_tokens_details" : "output_tokens_details"]);
  let read = count(anthropic ? raw.cache_read_input_tokens : inputDetails.cached_tokens);
  let write = count(anthropic ? raw.cache_creation_input_tokens : inputDetails.cache_write_tokens);
  let reasoning = anthropic ? null : count(outputDetails.reasoning_tokens);
  if (!anthropic && base !== null) {
    if (read !== null && read > base) read = null;
    if (write !== null && write > base) write = null;
    if (read !== null && write !== null && read + write > base) {
      read = null;
      write = null;
    }
  }
  if (reasoning !== null && output !== null && reasoning > output) reasoning = null;
  const input = anthropic ? add(base, read, write) : base;
  // OpenAI cache categories are already included; absent cache fields cannot be assumed zero.
  const uncached = anthropic
    ? base
    : input === null || read === null || write === null
      ? null
      : input - read - write;
  return Object.freeze({
    source: Object.keys(raw).length === 0 ? "unknown" : "provider-raw-usage",
    inputSemantics: anthropic ? "partitioned" : "inclusive",
    inputTokens: input,
    outputTokens: output,
    uncachedInputTokens: uncached,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    reasoningTokens: reasoning,
  });
}
