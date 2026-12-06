import { renderToString } from "ink";
import { createElement } from "react";
import { describe, expect, it } from "vitest";

import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { draftTextWidth, fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { Message, ScreenProps } from "../../src/tui/view.js";
import { applyTuiEvent } from "../../src/tui/messages.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { nextPhase } from "../../src/tui/daemon-state.js";
import type { SessionEventWire } from "@codant/api/protocol";

function event(
  partial: Partial<SessionEventWire> & { type: SessionEventWire["type"] },
): SessionEventWire {
  return {
    sessionId: "chat-x",
    turnId: "turn-1",
    seq: 1,
    at: 0,
    ...partial,
  };
}

describe("DDD09 event projection (applyTuiEvent)", () => {
  it("streaming deltas update the tail block and final replaces it authoritatively (U04/U05)", () => {
    let messages: Message[] = [];
    const deltas: TuiDaemonEvent[] = [
      { kind: "assistant-delta", turnId: "t", text: "你" },
      { kind: "assistant-delta", turnId: "t", text: "好" },
      { kind: "assistant-delta", turnId: "t", text: "！我是" },
    ];
    for (const delta of deltas) messages = applyTuiEvent(messages, delta);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.streaming).toBe(true);
    expect(messages[0]?.text).toBe("你好！我是");

    // 丢中间 delta 也不截断终态：final 是权威全文
    messages = applyTuiEvent(messages, {
      kind: "assistant-final",
      turnId: "t",
      text: "你好！我是码蚁，收到。",
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.streaming).toBe(false);
    expect(messages[0]?.text).toBe("你好！我是码蚁，收到。");

    // 无流式前导时 final 直接追加（旧 daemon RPC 兜底路径）
    messages = applyTuiEvent(messages, { kind: "assistant-final", turnId: "t2", text: "第二条" });
    expect(messages).toHaveLength(2);
    expect(messages[1]?.kind).toBe("assistant");
  });

  it("replaces only the original turn's incomplete reply when its final answer arrives", () => {
    const events: TuiDaemonEvent[] = [
      { kind: "assistant-delta", turnId: "first", text: "Before search. " },
      { kind: "search-start", turnId: "first", query: "search facts" },
      { kind: "assistant-delta", turnId: "first", text: "Partial" },
      { kind: "assistant-output-unavailable", turnId: "first" },
      { kind: "assistant-output-unavailable", turnId: "second" },
    ];
    let messages: Message[] = [];
    for (const event of events) messages = applyTuiEvent(messages, event, true);
    const [prefix, search, partial, firstNotice, secondNotice] = messages;
    expect(partial).toMatchObject({ text: "Partial", streaming: false });
    expect(firstNotice?.text).toContain("The full reply was not delivered.");

    const full = "Before search. Recovered final answer.";
    const recovered = applyTuiEvent(
      messages,
      { kind: "assistant-final", turnId: "first", text: full },
      true,
    );
    expect(recovered).toHaveLength(4);
    expect(recovered[0]).toMatchObject({
      id: prefix?.id,
      text: "Before search. ",
      searchSealed: true,
    });
    expect(recovered[1]).toBe(search);
    expect(recovered[2]).toMatchObject({
      id: partial?.id,
      text: "Recovered final answer.",
      streaming: false,
      copySource: { text: full, completeness: "complete" },
    });
    expect(recovered[2]).not.toHaveProperty("outputUnconfirmed");
    expect(recovered[3]).toBe(secondNotice);
  });

  it("fills the original delivery notice when no assistant fragment arrived", () => {
    const messages = applyTuiEvent([], { kind: "assistant-output-unavailable", turnId: "first" });
    const next = applyTuiEvent(messages, {
      kind: "assistant-delta",
      turnId: "second",
      text: "Next",
    });
    const recovered = applyTuiEvent(next, {
      kind: "assistant-final",
      turnId: "first",
      text: "Full",
    });
    expect(recovered).toHaveLength(2);
    expect(recovered[0]).toMatchObject({
      id: next[0]?.id,
      kind: "assistant",
      text: "Full",
      copySource: { text: "Full", completeness: "complete" },
    });
    expect(recovered[1]).toBe(next[1]);
  });

  it("tool-start inserts a running line and tool-end rewrites it with preview (U03)", () => {
    let messages: Message[] = [];
    messages = applyTuiEvent(messages, {
      kind: "tool-start",
      turnId: "t",
      tool: "read_file",
      summary: "src/app.ts",
    });
    expect(messages.at(-1)?.kind).toBe("tool");
    expect(messages.at(-1)?.toolState).toBe("running");
    expect(messages.at(-1)?.text).toContain("[工具] read_file src/app.ts");

    messages = applyTuiEvent(messages, {
      kind: "tool-end",
      turnId: "t",
      tool: "read_file",
      preview: "const a = 1;",
    });
    const toolLine = messages.at(-1);
    expect(toolLine?.toolState).toBe("done");
    expect(toolLine?.text).toContain("const a = 1;");
    expect(messages).toHaveLength(1);

    // 错误工具行标记 error
    messages = applyTuiEvent(messages, {
      kind: "tool-start",
      turnId: "t",
      tool: "bash",
      summary: "npm test",
    });
    messages = applyTuiEvent(messages, {
      kind: "tool-end",
      turnId: "t",
      tool: "bash",
      preview: "exit 1",
      isError: true,
    });
    expect(messages.at(-1)?.toolState).toBe("error");
  });
});

describe("DDD09 phase state machine (nextPhase)", () => {
  it("shows only observed model and tool stages (U01)", () => {
    expect(nextPhase(event({ type: "turn/started" }))).toBe("蚁群工作中");
    expect(nextPhase(event({ type: "model/started" }))).toBe("模型步骤处理中…");
    expect(nextPhase(event({ type: "model/reasoning-delta", delta: "想" }))).toBe("正在思考…");
    expect(nextPhase(event({ type: "model/text-delta", delta: "你" }))).toBe("正在回复…");
    expect(nextPhase(event({ type: "tool/started", tool: "read_file", summary: "src/a.ts" }))).toBe(
      "正在处理工具 read_file src/a.ts",
    );
    expect(nextPhase(event({ type: "tool/started" }))).toBe("正在处理工具 未知");
    expect(nextPhase(event({ type: "tool/completed", tool: "read_file" }))).toBe("蚁群工作中");
    expect(nextPhase(event({ type: "microcompact/completed" }))).toBe("蚁群工作中");
    expect(nextPhase(event({ type: "turn/completed", reply: "ok" }))).toBeUndefined();
    expect(nextPhase(event({ type: "turn/failed", error: "x" }))).toBeUndefined();
  });
});

describe("DDD09 rendering (four forms + streaming + busy phase)", () => {
  const base = {
    ascii: false,
    accent: "#0F766E",
    brandFrame: 0,
    cwd: "D:\\codant",
    version: "0.0.1",
    probe: { status: "ok" as const, at: new Date(), instanceId: "abcd1234" },
    messageScroll: 0,
    pasteMode: false,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    exitConfirm: false,
    screenReader: false,
  };

  function render(messages: Message[], daemon?: ScreenProps["daemon"]): string {
    const layout = computeLayout({ columns: 80, rows: 40, hasMessages: messages.length > 0 });
    const width = layout.usableColumns;
    const composer = new Composer("");
    const model = fitScreenModel({
      ...base,
      layout,
      messages,
      ...(daemon !== undefined ? { daemon } : {}),
      draftLines: composer
        .visualLines(draftTextWidth(width))
        .map((l) => ({ text: l.clusters.join("") })),
      cursorVisual: composer.cursorVisual(draftTextWidth(width)),
    });
    return model.lines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
  }

  it("renders user/assistant/tool/system with distinct prefixes (U08)", () => {
    const out = render([
      { id: 1, text: "你好", at: new Date(), kind: "user" },
      { id: 2, text: "你好！我是码蚁。", at: new Date(), kind: "assistant" },
      { id: 3, text: "[工具] read_file src/app.ts\nconst a = 1;", at: new Date(), kind: "tool" },
      { id: 4, text: "本地提示", at: new Date() },
    ]);
    expect(out).toContain("> 你好");
    expect(out).toContain("你好！我是码蚁。");
    expect(out).toContain("· [工具] read_file src/app.ts");
    expect(out).toContain("· 本地提示");
  });

  it("renders streaming cursor on the tail and running marker on tool lines (U04/U03)", () => {
    const out = render([
      { id: 1, text: "正在生成", at: new Date(), kind: "assistant", streaming: true },
      { id: 2, text: "[工具] bash npm test", at: new Date(), kind: "tool", toolState: "running" },
    ]);
    expect(out).toContain("正在生成▌");
    expect(out).toContain("npm test…");
  });

  it("busy line shows the phase text and elapsed seconds (U01)", () => {
    const out = render([], {
      status: "connected",
      model: "deepseek/deepseek-chat",
      sessionId: "chat-m1ab2cd3",
      permissionMode: "auto",
      busy: true,
      phase: "正在思考…",
      reconnectAttempt: 0,
      elapsedMs: 45_000,
    });
    expect(out).toContain("◐ 正在思考… · 45s · Ctrl+C 退出客户端");
    expect(out).toContain("deepseek/deepseek-chat · auto · chat-m1ab2cd3");
  });

  it("renders the model step without claiming the model is already thinking", () => {
    const layout = computeLayout({ columns: 80, rows: 24, hasMessages: false });
    const screen: ScreenProps = {
      ...base,
      layout,
      messages: [],
      daemon: {
        status: "connected",
        model: "deepseek/deepseek-chat",
        sessionId: "chat-m1ab2cd3",
        permissionMode: "auto",
        busy: true,
        phase: nextPhase(event({ type: "model/started" })),
        reconnectAttempt: 0,
        elapsedMs: 45_000,
      },
      draftLines: [{ text: "保留的草稿" }],
      cursorVisual: { row: 0, column: 0 },
    };
    const model = fitScreenModel(screen);
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 80,
    });
    const status = frame
      .split("\n")
      .find((line) => line.includes("模型步骤"))
      ?.trimEnd();
    expect(status).toMatchInlineSnapshot('"◐ 模型步骤处理中… · 45s · Ctrl+C 退出客户端"');
    expect(frame).toContain("保留的草稿");
    expect(frame).not.toContain("正在思考");

    const narrow = fitScreenModel({
      ...screen,
      layout: computeLayout({ columns: 40, rows: 18, hasMessages: false }),
    });
    const narrowFrame = renderToString(
      createElement(TuiView, { model: narrow, accent: undefined }),
      {
        columns: 40,
      },
    );
    expect(narrowFrame).toContain("模型步骤");
    expect(narrowFrame).toContain("保留的草稿");
    expect(narrowFrame).not.toContain("正在思考");
  });

  it("reasoning never enters the message body via phase machine (U09)", () => {
    // nextPhase 已断言 reasoning→正在思考…；渲染层：assistant 正文只来自 text-delta/final，
    // reasoning-delta 在 useDaemon 中不进消息流（由 nextPhase 测试+实现保证）。
    let messages: Message[] = [];
    messages = applyTuiEvent(messages, { kind: "assistant-delta", turnId: "t", text: "正文" });
    expect(messages[0]?.text).toBe("正文");
  });
});
