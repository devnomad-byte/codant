import { describe, expect, it } from "vitest";

import { estimateMessage, estimateText } from "../src/context/estimate.js";
import { buildRequestView } from "../src/context/request-view.js";
import { projectHistory } from "../src/context/history-view.js";
import { ConfigError } from "../src/model/types.js";
import type { NeutralMessage } from "../src/model/types.js";
import { DEFAULT_WEB_SEARCH, resolveSearchPlan } from "../src/search/plan.js";

const bound = { contextWindow: 32768 };
const current: NeutralMessage = { role: "user", content: "CURRENT_INPUT" };
const base = { bound, castePrompt: "CASTE", modePrompt: "FULL_MODE", history: [current] };

describe("final request-only budget view", () => {
  it("charges the actual hosted source prompt in the model window budget", () => {
    const plan = resolveSearchPlan({
      wire: "openai-chat-completions",
      provider: "fixture",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      webSearch: { ...DEFAULT_WEB_SEARCH, enabled: true },
    });
    if (plan.mode !== "hosted") throw new Error("expected hosted search");
    const { searchPrompt, ...legacySettings } = plan.tool.settings;
    expect(searchPrompt).toBeTruthy();
    const withPrompt = buildRequestView({ ...base, tools: [plan.tool] });
    const withoutPrompt = buildRequestView({
      ...base,
      tools: [{ ...plan.tool, settings: legacySettings }],
    });
    expect(withPrompt.limits.task).toBeLessThan(withoutPrompt.limits.task);
    expect(withPrompt.request.tools?.[0]).toEqual(plan.tool);
  });

  it("charges all four categories, definitions, output and notices without editing raw input", () => {
    const history: NeutralMessage[] = [
      { role: "system", content: "historical rule" },
      current,
      {
        role: "assistant",
        content: "reading",
        toolCalls: [{ callId: "x", name: "read_file", arguments: '{"path":"fixture"}' }],
      },
      { role: "tool", name: "read_file", toolCallId: "x", content: "T".repeat(50000) },
    ];
    const tools = [{ name: "read_file", parameters: { type: "object" } }];
    const raw = structuredClone(history);
    const view = buildRequestView({
      ...base,
      history,
      tools,
      tasks: [{ role: "user", content: "ACCEPTANCE" }],
      extras: [
        { role: "system", content: "AGENTS ".repeat(10000) },
        { role: "system", content: "SKILLS" },
      ],
    });
    for (const segment of ["system", "task", "history", "tool"] as const)
      expect(view.used[segment]).toBeLessThanOrEqual(view.limits[segment]);
    const messages = view.request.messages;
    const total = messages.reduce((sum, message) => sum + estimateMessage(message), 0);
    expect(total).toBe(Object.values(view.used).reduce((a, b) => a + b, 0));
    expect(total + 4096 + 64 + 16 + estimateText(JSON.stringify(tools[0]))).toBeLessThanOrEqual(
      bound.contextWindow,
    );
    expect(messages.some((m) => m.role === "system" && m.content.includes("FULL_MODE"))).toBe(true);
    expect(messages.some((m) => typeof m.content === "string" && m.content.includes("裁剪"))).toBe(
      true,
    );
    expect(messages.filter((m) => m.role === "tool")).toHaveLength(1);
    expect(history).toEqual(raw);
  });

  it("keeps current media intact and charges images independently of opaque encoding size", () => {
    const short: NeutralMessage = {
      role: "user",
      content: [{ type: "image", mime: "image/png", dataB64: "opaque" }],
    };
    const long: NeutralMessage = {
      role: "user",
      content: [{ type: "image", mime: "image/png", dataB64: "a".repeat(200000) }],
    };
    expect(estimateMessage(short)).toBe(estimateMessage(long));
    const multi: NeutralMessage = {
      role: "user",
      content: Array.from({ length: 4 }, () => ({
        type: "image" as const,
        mime: "image/png" as const,
        dataB64: "opaque",
        detail: "high" as const,
      })),
    };
    const view = buildRequestView({ ...base, bound: { contextWindow: 128000 }, history: [multi] });
    expect(view.request.messages.at(-1)).toBe(multi);
    expect(view.used.task).toBe(16392);
  });

  it("refuses oversized protected text, insufficient task space, absent inputs and mandatory instructions", () => {
    expect(() =>
      buildRequestView({ ...base, history: [{ role: "user", content: "q".repeat(60000) }] }),
    ).toThrow(ConfigError);
    expect(() =>
      buildRequestView({
        ...base,
        bound: { contextWindow: 8192 },
        history: [{ role: "user", content: "q".repeat(15000) }],
      }),
    ).toThrow(ConfigError);
    expect(() => buildRequestView({ ...base, history: [] })).toThrow(ConfigError);
    expect(() => buildRequestView({ ...base, modePrompt: "mode".repeat(20000) })).toThrow(
      ConfigError,
    );
  });

  it("never shrinks explicit output or truncates oversized/aggregate tool definitions", () => {
    expect(() =>
      buildRequestView({ ...base, bound: { ...bound, maxOutputTokens: 32768 } }),
    ).toThrow(ConfigError);
    expect(() =>
      buildRequestView({
        ...base,
        tools: [{ name: "t", description: "d".repeat(60000), parameters: {} }],
      }),
    ).toThrow(ConfigError);
    const tools = Array.from({ length: 10 }, (_, i) => ({
      name: `t${i}`,
      description: "d".repeat(15000),
      parameters: {},
    }));
    expect(() => buildRequestView({ ...base, tools })).toThrow(ConfigError);
  });

  it("repairs incomplete batches only in the model view with accurate governance counts", () => {
    const history: NeutralMessage[] = [
      current,
      { role: "tool", toolCallId: "orphan", name: "read_file", content: "orphan" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ callId: "x", name: "read_file", arguments: "{}" }],
      },
    ];
    const raw = structuredClone(history);
    const view = buildRequestView({ ...base, history });
    expect(view.dropped).toBe(1);
    expect(view.repaired).toBe(1);
    expect(view.request.messages.at(-1)?.content).toContain("执行结果未知");
    expect(
      view.request.messages.some(
        (m) => typeof m.content === "string" && m.content.includes("排除 1 条历史"),
      ),
    ).toBe(true);
    expect(history).toEqual(raw);
    expect(projectHistory(history, 10000).repaired).toBe(1);
  });

  it("clips only tool result text, preserving both calls and their adjacent results", () => {
    const calls = [
      { callId: "a", name: "read_file", arguments: "{}" },
      { callId: "b", name: "read_file", arguments: "{}" },
    ];
    const history: NeutralMessage[] = [
      current,
      { role: "assistant", content: "", toolCalls: calls },
      ...calls.map((call) => ({
        role: "tool" as const,
        toolCallId: call.callId,
        name: call.name,
        content: "\u{1f600}".repeat(10000),
      })),
    ];
    const view = buildRequestView({ ...base, history });
    const assistantIndex = view.request.messages.findIndex((m) => m.role === "assistant");
    expect(view.request.messages[assistantIndex]).toBe(history[1]);
    for (const offset of [1, 2]) {
      const message = view.request.messages[assistantIndex + offset];
      expect(message?.role).toBe("tool");
      expect(message?.content).toContain("裁剪");
      const content = String(message?.content);
      expect(content).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
    }
    expect(view.used.tool).toBeLessThanOrEqual(view.limits.tool);
  });

  it("retains the latest user anchor in order when a newer assistant cannot fit", () => {
    const tail: NeutralMessage = { role: "assistant", content: "retained newer" };
    const view = buildRequestView({
      ...base,
      history: [
        { role: "user", content: "old" },
        current,
        { role: "assistant", content: "a".repeat(60000) },
        tail,
      ],
    });
    expect(view.request.messages.slice(-2)).toEqual([current, tail]);
    expect(view.dropped).toBe(2);
  });

  it("positions the current user before a retained copied system fragment", () => {
    const view = buildRequestView({
      ...base,
      history: [
        current,
        { role: "assistant", content: "a".repeat(60000) },
        { role: "system", content: "s".repeat(10000) },
      ],
    });
    const position = view.request.messages.indexOf(current);
    expect(view.request.messages[position + 1]?.role).toBe("system");
    expect(String(view.request.messages[position + 1]?.content)).toContain("裁剪");
  });
});
