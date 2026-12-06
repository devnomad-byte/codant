import { describe, expect, it } from "vitest";

import {
  clearedResultPlaceholder,
  COMPACT_THRESHOLD_RATIO,
  contextPressure,
  isClearedResult,
  pruneToolResult,
  TOOL_RESULT_HEAD,
  TOOL_RESULT_LIMIT,
  TOOL_RESULT_TAIL,
} from "../src/ant/context-budget.js";

const big = (n: number, seed = "x"): string => Array.from({ length: n }, () => seed).join("");

describe("DDD13 Tier 0 pruneToolResult (U01)", () => {
  it("keeps short output unchanged", () => {
    expect(pruneToolResult("短输出")).toBe("短输出");
    expect(pruneToolResult(big(TOOL_RESULT_LIMIT))).toBe(big(TOOL_RESULT_LIMIT));
  });

  it("prunes middle for oversized output with head+marker+tail", () => {
    const output = big(TOOL_RESULT_LIMIT + 5_000, "a");
    const pruned = pruneToolResult(output);
    expect(pruned.length).toBeLessThan(TOOL_RESULT_LIMIT + 300);
    expect(pruned.startsWith(big(TOOL_RESULT_HEAD, "a"))).toBe(true);
    expect(pruned.endsWith(big(TOOL_RESULT_TAIL, "a"))).toBe(true);
    expect(pruned).toContain("中间已裁剪");
  });

  it("is idempotent (already pruned not re-pruned)", () => {
    const once = pruneToolResult(big(TOOL_RESULT_LIMIT * 3));
    expect(pruneToolResult(once)).toBe(once);
  });
});

describe("DDD13 contextPressure dual-track (U03)", () => {
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user" }));

  it("uses usage baseline + estimate increment for newer messages", () => {
    const result = contextPressure({
      lastUsage: { inputTokens: 50_000, outputTokens: 1_000 },
      lastUsageMessageCount: 6,
      messages,
      contextWindow: 128_000,
      estimator: () => 100,
    });
    expect(result.source).toBe("usage");
    expect(result.usedTokens).toBe(51_000 + 4 * 100);
    expect(result.ratio).toBeCloseTo(51_400 / 128_000, 5);
  });

  it("falls back to full estimate when no usage yet", () => {
    const result = contextPressure({
      lastUsageMessageCount: 0,
      messages,
      contextWindow: 100_000,
      estimator: () => 1_000,
    });
    expect(result.source).toBe("estimate");
    expect(result.usedTokens).toBe(2_000 + 10 * 1_000);
  });

  it("ratio crosses threshold correctly", () => {
    const result = contextPressure({
      lastUsage: { inputTokens: 110_000, outputTokens: 0 },
      lastUsageMessageCount: 10,
      messages,
      contextWindow: 128_000,
    });
    expect(result.ratio).toBeGreaterThan(COMPACT_THRESHOLD_RATIO);
  });
});

describe("DDD13 microcompact placeholders", () => {
  it("placeholder roundtrip", () => {
    const ph = clearedResultPlaceholder(1234);
    expect(isClearedResult(ph)).toBe(true);
    expect(isClearedResult("普通内容")).toBe(false);
    expect(ph).toContain("1234");
  });
});
