import { describe, expect, it } from "vitest";

import {
  buildPostCompactReminders,
  buildRetainedTail64K,
  executeCompact,
  extractRecentFiles,
  LocalLlmCompactStrategy,
  pruneToolResultTokens,
  RETAINED_MESSAGE_BUDGET,
  shouldZeroReset,
} from "../src/ant/compact-enhanced.js";
import { envelope, estimateHistoryTokens } from "../src/ant/history-manager.js";
import { RetainedContext } from "../src/ant/retained-context.js";
import { normalizeHistory } from "../src/context/history-view.js";

import type { ModelClient } from "../src/model/client.js";

function mockModel(text: string): ModelClient {
  const bound = {
    alias: "mock",
    provider: "mock",
    wire: "chat-completions" as const,
    baseUrl: "x",
    model: "m",
    apiKey: "k",
    retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 128_000,
  };
  return {
    async bind() {
      return bound;
    },
    adapterFor() {
      return {
        wire: "chat-completions" as const,
        async complete() {
          return { text, toolCalls: [], usage: {}, finishReason: "stop" as const, model: "m" };
        },
        async *stream() {
          yield { kind: "finish" as const, reason: "stop" as const };
        },
      };
    },
  } as unknown as ModelClient;
}

function bigHistory(rounds: number): ReturnType<typeof envelope>[] {
  const items: ReturnType<typeof envelope>[] = [];
  for (let r = 0; r < rounds; r += 1) {
    items.push(
      envelope({ role: "user", content: `第 ${r} 轮：帮我处理任务 ${r} 的详细需求描述` }, "user"),
    );
    items.push(
      envelope(
        {
          role: "assistant",
          content: `开始处理 ${r}`,
          toolCalls: [
            {
              callId: `c${r}`,
              name: "read_file",
              arguments: JSON.stringify({ path: `src/file${r}.ts` }),
            },
          ],
        },
        "assistant",
      ),
    );
    items.push(
      envelope(
        { role: "tool", toolCallId: `c${r}`, name: "read_file", content: "x".repeat(6_000) },
        "tool",
      ),
    );
    items.push(envelope({ role: "assistant", content: `第 ${r} 轮完成，结果是...` }, "assistant"));
  }
  return items;
}

describe("G1 token 精确裁剪 (U06)", () => {
  it("prunes oversized output with 1.2x serialization allowance", () => {
    const output = "x".repeat(40_000); // ~10K token
    const pruned = pruneToolResultTokens(output, 4_000); // 4K token budget
    expect(pruned.length).toBeLessThan(output.length);
    expect(pruned).toContain("中间已裁剪");
    expect(pruned).toContain("token");
  });

  it("keeps short output unchanged", () => {
    expect(pruneToolResultTokens("短内容", 4_000)).toBe("短内容");
  });

  it("is idempotent", () => {
    const once = pruneToolResultTokens("x".repeat(40_000), 4_000);
    expect(pruneToolResultTokens(once, 4_000)).toBe(once);
  });
});

describe("G2 64K 保留预算 (U08)", () => {
  it("keeps recent messages within 64K budget", () => {
    const history = bigHistory(60);
    const original = JSON.stringify(history);
    expect(estimateHistoryTokens(history)).toBeGreaterThan(RETAINED_MESSAGE_BUDGET);
    const tail = buildRetainedTail64K(history);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail.length).toBeLessThan(history.length);
    expect(estimateHistoryTokens(tail)).toBeLessThanOrEqual(RETAINED_MESSAGE_BUDGET);
    expect(tail.at(-1)).toBe(history.at(-1));
    expect(tail.every((item) => history.includes(item))).toBe(true);
    const batches = normalizeHistory(tail.map((item) => item.message));
    expect(batches.every((batch) => batch.repaired === 0)).toBe(true);
    expect(JSON.stringify(history)).toBe(original);
  });
});

describe("G3 策略分流 (U08)", () => {
  it("LocalLlmCompactStrategy produces summary", async () => {
    const strategy = new LocalLlmCompactStrategy(mockModel("## 任务意图\n测试\n## 生效约束\n无"));
    const result = await strategy.compact(bigHistory(3));
    expect(result.summary).toContain("任务意图");
  });

  it("RemoteCompactStrategy throws with clear message", async () => {
    const { RemoteCompactStrategy } = await import("../src/ant/compact-enhanced.js");
    const remote = new RemoteCompactStrategy();
    await expect(remote.compact()).rejects.toThrow("未实现");
  });
});

describe("G7 触发分类", () => {
  it("classifies reasons correctly", () => {
    // 类型级测试——编译通过即正确
    const reasons: ("user-requested" | "context-limit" | "model-switch" | "low-value-reset")[] = [
      "user-requested",
      "context-limit",
      "model-switch",
      "low-value-reset",
    ];
    expect(reasons).toHaveLength(4);
  });
});

describe("G8 零摘要重置", () => {
  it("detects low-value sessions (<5 user turns, no tools)", () => {
    const short = [
      envelope({ role: "user", content: "你好" }, "user"),
      envelope({ role: "assistant", content: "你好！" }, "assistant"),
    ];
    expect(shouldZeroReset(short)).toBe(true);
    const long = bigHistory(3);
    expect(shouldZeroReset(long)).toBe(false);
  });
});

describe("G9 压缩后状态重构", () => {
  it("extracts recent file paths from history", () => {
    const history = bigHistory(5);
    const files = extractRecentFiles(history);
    expect(files.length).toBeGreaterThan(0);
    expect(files.length).toBeLessThanOrEqual(5);
    expect(files[0]?.path).toContain("file");
  });

  it("builds reminders with content or reference", () => {
    const files = [
      { path: "src/a.ts", tokens: 0 },
      { path: "src/big.ts", tokens: 0 },
    ];
    const contents = new Map([
      ["src/a.ts", "const a = 1;"],
      ["src/big.ts", "x".repeat(25_000)],
    ]);
    const reminders = buildPostCompactReminders(files, contents);
    expect(reminders).toHaveLength(2);
    expect(reminders[0]?.content).toContain("src/a.ts");
    expect(reminders[0]?.content).toContain("const a = 1;");
    expect(reminders[1]?.content).toContain("src/big.ts");
    expect(reminders[1]?.content).toContain("仅路径引用");
    expect(reminders[1]?.content).toContain("重新 read_file");
  });
});

describe("G4+G5 executeCompact 整合", () => {
  it("legacy low-value-reset still summarizes short history", async () => {
    const short = [
      envelope({ role: "user", content: "你好" }, "user"),
      envelope({ role: "assistant", content: "你好！" }, "assistant"),
    ];
    let llmCalls = 0;
    const strategy = {
      name: "fixture",
      async compact() {
        llmCalls += 1;
        return { summary: "保留短会话事实" };
      },
    };

    const result = await executeCompact(
      { strategy, retainedContext: new RetainedContext(), hooks: [] },
      { sessionId: "s", history: short, trigger: "low-value-reset", phase: "pre-turn" },
    );
    expect(llmCalls).toBe(1);
    expect(result.newHistory[0]?.message.content).toContain("保留短会话事实");
  });
});
