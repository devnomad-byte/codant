import type { WireType } from "./types.js";

/** Persist only bounded numeric usage facts; provider text and credentials are excluded. */
export function numericUsage(
  value: unknown,
  depth = 0,
  budget = { items: 0 },
): value is Record<string, unknown> {
  if (!plain(value) || depth > 4) return false;
  const entries = Object.entries(value);
  if (entries.length > 64) return false;
  return entries.every(
    ([key, item]) =>
      ++budget.items <= 256 &&
      key.length > 0 &&
      key.length <= 128 &&
      (typeof item === "number"
        ? counter(item)
        : !/_(?:tokens|requests)$/u.test(key) && numericUsage(item, depth + 1, budget)),
  );
}
function plain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Non-numeric metadata is excluded; invalid or excessively large counters never permit refunds. */
export function collectUsage(value: unknown): { raw: Record<string, unknown>; valid: boolean } {
  let valid = true,
    items = 0;
  const visit = (object: unknown, depth: number): Record<string, unknown> => {
    const raw: Record<string, unknown> = {};
    if (!plain(object) || depth > 4) {
      valid = false;
      return raw;
    }
    for (const [index, [key, item]] of Object.entries(object).entries()) {
      if (index >= 64 || ++items > 256 || key.length === 0 || key.length > 128) {
        valid = false;
        continue;
      }
      if (typeof item === "number") {
        if (counter(item))
          Object.defineProperty(raw, key, {
            value: item,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        else valid = false;
      } else if (/_(?:tokens|requests)$/u.test(key)) valid = false;
      else if (plain(item)) {
        const nested = visit(item, depth + 1);
        if (Object.keys(nested).length > 0)
          Object.defineProperty(raw, key, {
            value: nested,
            enumerable: true,
            configurable: true,
            writable: true,
          });
      } else if (Array.isArray(item)) valid = false;
    }
    return raw;
  };
  const raw = visit(value, 0);
  return { raw, valid };
}

/** Stream usage is cumulative per field; later values replace earlier values, never add them. */
export function mergeUsage(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...previous };
  for (const [key, value] of Object.entries(next))
    Object.defineProperty(merged, key, {
      value: plain(value) && plain(previous[key]) ? mergeUsage(previous[key], value) : value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  return merged;
}

/** The same totals validate live terminal responses and every persisted known settlement. */
export function usageTotals(
  wire: WireType,
  raw: Record<string, unknown>,
): { inputTokens: number; outputTokens: number } | undefined {
  if (!numericUsage(raw)) return undefined;
  const input = raw[wire === "openai-chat-completions" ? "prompt_tokens" : "input_tokens"];
  const output = raw[wire === "openai-chat-completions" ? "completion_tokens" : "output_tokens"];
  if (!counter(input) || !counter(output)) return undefined;
  let inputTokens = input;
  if (wire === "anthropic-messages") {
    const creation = raw.cache_creation_input_tokens,
      read = raw.cache_read_input_tokens;
    if (!counter(creation) || !counter(read)) return undefined;
    inputTokens += creation + read;
    const buckets = raw.cache_creation;
    if (plain(buckets)) {
      let subtotal = 0;
      for (const value of Object.values(buckets)) {
        if (!counter(value)) return undefined;
        subtotal += value;
      }
      if (!Number.isSafeInteger(subtotal) || subtotal > creation) return undefined;
    }
  } else {
    const total = raw.total_tokens;
    if (total !== undefined && total !== input + output) return undefined;
    const inputDetails =
      raw[wire === "openai-chat-completions" ? "prompt_tokens_details" : "input_tokens_details"];
    const outputDetails =
      raw[
        wire === "openai-chat-completions" ? "completion_tokens_details" : "output_tokens_details"
      ];
    if (
      plain(inputDetails) &&
      counter(inputDetails.cached_tokens) &&
      inputDetails.cached_tokens > input
    )
      return undefined;
    if (
      plain(outputDetails) &&
      counter(outputDetails.reasoning_tokens) &&
      outputDetails.reasoning_tokens > output
    )
      return undefined;
  }
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(inputTokens + output))
    return undefined;
  return { inputTokens, outputTokens: output };
}
