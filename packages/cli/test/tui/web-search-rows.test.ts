/** DDD18 §8.3：TUI 搜索行渲染与 web_search 工具显示映射（纯函数）。 */
import { describe, expect, it } from "vitest";

import { applyTuiEvent } from "../../src/tui/messages.js";
import { nextPhase } from "../../src/tui/daemon-state.js";
import type { Message } from "../../src/tui/view.js";

function rows(messages: readonly Message[]): string[] {
  return messages.map((m) => m.text);
}

function lastTool(messages: readonly Message[]): Message | undefined {
  return [...messages].reverse().find((m) => m.kind === "tool");
}

describe("W-A0 搜索行", () => {
  it("search-start 保留已发起事实；complete 独立追加结果", () => {
    let messages = applyTuiEvent([], {
      kind: "search-start",
      turnId: "t1",
      query: "glm-4.7 发布时间",
    });
    expect(rows(messages)).toEqual(["🔍 搜索：glm-4.7 发布时间 · 已发起"]);
    expect(lastTool(messages)?.toolState).toBeUndefined();
    messages = applyTuiEvent(messages, {
      kind: "search-complete",
      turnId: "t1",
      query: "glm-4.7 发布时间",
      resultCount: 3,
      searchStatus: "ok",
    });
    expect(rows(messages)).toEqual([
      "🔍 搜索：glm-4.7 发布时间 · 已发起",
      "🔍 搜索：glm-4.7 发布时间 · 3 条结果",
    ]);
    expect(lastTool(messages)?.toolState).toBe("done");
  });

  it("complete failed → 失败（error）+ error 态", () => {
    let messages = applyTuiEvent([], { kind: "search-start", turnId: "t1", query: "q" });
    messages = applyTuiEvent(messages, {
      kind: "search-complete",
      turnId: "t1",
      query: "q",
      resultCount: 0,
      searchStatus: "failed",
      error: "too_many_requests",
    });
    expect(rows(messages)).toEqual([
      "🔍 搜索：q · 已发起",
      "🔍 搜索：q · 失败（too_many_requests）",
    ]);
    expect(lastTool(messages)?.toolState).toBe("error");
  });

  it("未确认的搜索保持中性，不显示失败或成功", () => {
    const messages = applyTuiEvent([], {
      kind: "search-complete",
      turnId: "t1",
      query: "q",
      error: "远端可能仍在处理，请勿自动重试。",
    });
    expect(rows(messages)).toEqual(["🔍 搜索：q · 状态未确认（远端可能仍在处理，请勿自动重试。）"]);
    expect(lastTool(messages)?.toolState).toBeUndefined();
  });

  it("无 query 不造检索词；真实零结果保留为 0 条", () => {
    let messages = applyTuiEvent([], { kind: "search-start", turnId: "t1" });
    expect(rows(messages)).toEqual(["🔍 搜索 · 已发起"]);
    messages = applyTuiEvent(messages, {
      kind: "search-complete",
      turnId: "t1",
      resultCount: 0,
      searchStatus: "ok",
    });
    expect(rows(messages)).toEqual(["🔍 搜索 · 已发起", "🔍 搜索 · 0 条结果"]);
  });

  it("起始行丢失（事件断档）→ complete 兜底补一行终态", () => {
    const messages = applyTuiEvent([], {
      kind: "search-complete",
      turnId: "t1",
      query: "q",
      resultCount: 2,
      searchStatus: "ok",
    });
    expect(rows(messages)).toEqual(["🔍 搜索：q · 2 条结果"]);
    expect(lastTool(messages)?.toolState).toBe("done");
  });

  it("start 封口正文段并保留当前模型步的权威终态归属", () => {
    let messages = applyTuiEvent([], {
      kind: "assistant-delta",
      turnId: "t1",
      text: "正在思考",
    });
    messages = applyTuiEvent(messages, { kind: "search-start", turnId: "t1", query: "q" });
    expect(messages[0]?.searchSealed).toBe(true);
    expect(messages[0]?.streaming).toBe(true);
    const streaming = messages.find((m) => m.streaming === true && !m.searchSealed);
    expect(streaming).toBeUndefined();
  });
});

describe("W-A1 web_search 工具行显示映射", () => {
  it("tool-start 显示 🔍 搜索；tool-end 按显示名匹配原行改写", () => {
    let messages = applyTuiEvent([], {
      kind: "tool-start",
      turnId: "t1",
      tool: "web_search",
      summary: "kimi k3",
    });
    expect(rows(messages)).toEqual(["[工具] 🔍 搜索 kimi k3"]);
    messages = applyTuiEvent(messages, {
      kind: "tool-end",
      turnId: "t1",
      tool: "web_search",
      preview: "找到 5 条结果",
    });
    expect(rows(messages)).toEqual(["[工具] 🔍 搜索 kimi k3\n找到 5 条结果"]);
    expect(lastTool(messages)?.toolState).toBe("done");
  });
});

describe("W-A2 busy 文案状态机", () => {
  it("search/started 显示联网阶段；结束后不推定其它搜索或思考状态", () => {
    expect(
      nextPhase({
        type: "search/started",
        sessionId: "s",
        turnId: "t",
        seq: 1,
        at: 1,
        query: "glm-4.7",
      }),
    ).toBe("正在联网搜索 glm-4.7…");
    expect(nextPhase({ type: "search/started", sessionId: "s", turnId: "t", seq: 1, at: 1 })).toBe(
      "正在联网搜索…",
    );
    expect(
      nextPhase({
        type: "search/completed",
        sessionId: "s",
        turnId: "t",
        seq: 2,
        at: 1,
        resultCount: 1,
        searchStatus: "ok",
      }),
    ).toBe("蚁群工作中");
  });
});
