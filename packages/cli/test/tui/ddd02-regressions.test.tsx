import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";

import { handleApprovalKey } from "../../src/tui/approval.js";
import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { appendMessage, applyTuiEvent } from "../../src/tui/messages.js";
import { draftTextWidth, fitScreenModel } from "../../src/tui/view.js";
import { shortenPath } from "../../src/tui/screen-text.js";
import type { Message, ScreenProps } from "../../src/tui/view.js";

function props(columns = 120, rows = 40, messages: Message[] = []): ScreenProps {
  const layout = computeLayout({ columns, rows, hasMessages: messages.length > 0 });
  const composer = new Composer("");
  const width = draftTextWidth(layout.usableColumns);
  return {
    layout,
    messages,
    ascii: false,
    accent: "#0F766E",
    brandFrame: 0,
    cwd: "D:\\codant",
    version: "0.0.1",
    probe: { status: "ok", at: new Date(0) },
    daemon: {
      status: "connected",
      model: "test/model",
      permissionMode: "default",
      sessionId: "chat-test",
      busy: false,
      reconnectAttempt: 0,
      elapsedMs: 0,
      phase: undefined,
      contextRatio: undefined,
    },
    messageScroll: 0,
    draftLines: composer.visualLines(width).map((line) => ({ text: line.clusters.join("") })),
    cursorVisual: composer.cursorVisual(width),
    pasteMode: false,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
  };
}

const text = (p: ScreenProps): string =>
  fitScreenModel(p)
    .lines.map((line) => line.map((s) => s.text).join(""))
    .join("\n");

describe("DDD02 current-session transcript regressions", () => {
  it("accumulates incremental chunks and keeps separate rounds", () => {
    let messages: Message[] = [];
    for (const chunk of ["你", "好", "，第一轮"])
      messages = applyTuiEvent(messages, { kind: "assistant-delta", turnId: "one", text: chunk });
    expect(messages[0]?.text).toBe("你好，第一轮");
    messages = applyTuiEvent(messages, {
      kind: "assistant-final",
      turnId: "one",
      text: "你好，第一轮完成",
    });
    messages = appendMessage(messages, "第二问", "user");
    messages = applyTuiEvent(messages, { kind: "assistant-delta", turnId: "two", text: "第二答" });
    expect(messages.map((m) => m.text)).toEqual(["你好，第一轮完成", "第二问", "第二答"]);
  });

  it("does not delete early messages after 100 rounds or 64 KiB", () => {
    let messages: Message[] = [];
    for (let i = 0; i < 100; i++) {
      messages = appendMessage(messages, `问题 ${i}`, "user");
      messages = appendMessage(messages, `回答 ${i} ${"字".repeat(250)}`, "assistant");
    }
    expect(messages).toHaveLength(200);
    expect(messages[0]?.text).toBe("问题 0");
    const p = { ...props(80, 24, messages), messageScroll: Number.MAX_SAFE_INTEGER };
    expect(text(p)).toContain("问题 0");
  });

  it("keeps the large leader on a short first exchange and fixes the input to the bottom", () => {
    const welcome = props();
    const exchange = props(120, 40, [
      { id: 1, text: "第一问", kind: "user", at: new Date(0) },
      { id: 2, text: "第一答", kind: "assistant", at: new Date(0) },
    ]);
    expect(exchange.layout.smallLeader).toBe(false);
    expect(text(exchange)).toContain("第一问");
    expect(text(exchange)).toContain("第一答");
    expect(fitScreenModel(exchange).cursor?.y).toBe(fitScreenModel(welcome).cursor?.y);
    expect(fitScreenModel(exchange).cursor?.y).toBeGreaterThanOrEqual(36);
  });

  it("expanding from 33 to 34 rows never loses transcript space", () => {
    const messages = Array.from({ length: 60 }, (_, id) => ({
      id,
      at: new Date(0),
      text: `line-${id}`,
      kind: "assistant" as const,
    }));
    const count = (rows: number): number =>
      text(props(120, rows, messages)).match(/line-/g)?.length ?? 0;
    expect(count(34)).toBeGreaterThanOrEqual(count(33));
  });

  it("preserves model text before a tool and only finalizes the model block after it", () => {
    let messages = applyTuiEvent([], {
      kind: "assistant-delta",
      turnId: "t",
      text: "工具前的说明",
    });
    messages = applyTuiEvent(messages, { kind: "tool-start", turnId: "t", tool: "read_file" });
    messages = applyTuiEvent(messages, {
      kind: "tool-end",
      turnId: "other",
      tool: "read_file",
      preview: "wrong turn",
    });
    expect(messages[1]?.toolState).toBe("running");
    messages = applyTuiEvent(messages, {
      kind: "tool-end",
      turnId: "t",
      tool: "read_file",
      preview: "result",
    });
    messages = applyTuiEvent(messages, { kind: "assistant-delta", turnId: "t", text: "最终" });
    messages = applyTuiEvent(messages, { kind: "assistant-final", turnId: "t", text: "最终回答" });
    expect(messages.map((message) => message.text)).toEqual([
      "工具前的说明",
      "[工具] read_file\nresult",
      "最终回答",
    ]);
    expect(messages.every((message) => !message.streaming && message.toolState !== "running")).toBe(
      true,
    );
  });

  it("reflows a long CJK/emoji message around the same source offset", () => {
    const source = Array.from({ length: 500 }, (_, n) => `片段${n}🙂 `).join("");
    const messages: Message[] = [{ id: 5, text: source, kind: "assistant", at: new Date(0) }];
    const wide = fitScreenModel({ ...props(80, 24, messages), messageScroll: 10 });
    const anchor = wide.transcript?.rows[wide.transcript.start]?.anchor;
    expect(anchor?.messageId).toBe(5);
    expect(anchor?.offset).toBeGreaterThan(300);
    const narrow = fitScreenModel({ ...props(40, 24, messages), messageAnchor: anchor });
    const moved = narrow.transcript?.rows[narrow.transcript.start]?.anchor;
    expect(moved?.messageId).toBe(5);
    expect(Math.abs((moved?.offset ?? 0) - (anchor?.offset ?? 0))).toBeLessThanOrEqual(37);
    const restored = fitScreenModel({ ...props(80, 24, messages), messageAnchor: anchor });
    expect(restored.transcript?.rows[restored.transcript.start]?.anchor).toEqual(anchor);
  });

  it("keeps identity, body and draft at the smallest operable size during exit confirmation", () => {
    const p = props(24, 10, [{ id: 1, text: "重要正文", kind: "assistant", at: new Date(0) }]);
    const model = fitScreenModel({
      ...p,
      exitConfirm: true,
      draftLines: [{ text: "草稿" }],
      probe: { status: "fail", versionMismatch: true },
    });
    expect(model.lines.length).toBeLessThanOrEqual(9);
    expect(
      model.lines
        .flat()
        .map((seg) => seg.text)
        .join("\n"),
    ).toContain("重要正文");
    expect(
      model.lines
        .flat()
        .map((seg) => seg.text)
        .join("\n"),
    ).toContain("codant");
    expect(model.cursor).toBeDefined();
  });

  it("reserves actual blank draft lines and limits growth to six rows", () => {
    const p = props();
    const blank = fitScreenModel({
      ...p,
      draftLines: [{ text: "" }, { text: "" }, { text: "" }],
      cursorVisual: { row: 2, column: 0 },
    });
    const empty = fitScreenModel(p);
    expect(empty.cursor?.y).toBe(blank.cursor?.y);
    const multiline = fitScreenModel({
      ...p,
      draftLines: Array.from({ length: 9 }, (_, n) => ({ text: `draft-${n}` })),
      cursorVisual: { row: 8, column: 7 },
    });
    const out = multiline.lines
      .flat()
      .map((seg) => seg.text)
      .join("\n");
    expect(out).toContain("draft-8");
    expect(out).not.toContain("draft-0");
    expect(out.match(/draft-/g)).toHaveLength(6);
    expect(multiline.cursor?.y).toBe(empty.cursor?.y);
  });

  it("long model, phase and CJK cwd cannot remove body or input", () => {
    const p = props(40, 24, [{ id: 1, text: "重要正文", at: new Date(0), kind: "assistant" }]);
    const long = {
      ...p,
      daemon: {
        ...p.daemon,
        model: "model/".repeat(40),
        busy: true,
        phase: "正在执行 " + "路径".repeat(50),
      } as ScreenProps["daemon"],
      cwd: "D:\\" + "中文目录".repeat(30),
    };
    expect(text(long)).toContain("重要正文");
    expect(fitScreenModel(long).cursor).toBeDefined();
    expect(stringWidth(shortenPath(long.cwd, 35))).toBeLessThanOrEqual(35);
  });
});

describe("DDD02 visible approval selection", () => {
  it("does not approve directly with y or s", () => {
    const respond = vi.fn();
    handleApprovalKey("y", respond);
    handleApprovalKey("s", respond);
    expect(respond).not.toHaveBeenCalled();
  });

  it.each([
    [40, 24],
    [80, 16],
    [24, 10],
  ])("keeps approval and its action visible at %i x %i", (columns, rows) => {
    const p = {
      ...props(columns, rows),
      approval: { tool: "edit_file", path: "中文路径/".repeat(30) },
    };
    const out = text(p);
    expect(out).toContain("审批");
    expect(out).toContain("拒绝");
    expect(out).toContain("Enter");
    expect(fitScreenModel(p).cursor).toBeUndefined();
    expect(fitScreenModel(p).lines.length).toBeLessThanOrEqual(rows - 1);
    expect(
      fitScreenModel(p).lines.every(
        (line) => stringWidth(line.map((s) => s.text).join("")) <= columns - 1,
      ),
    ).toBe(true);
  });

  it("NO_COLOR blocks role and tool colors even with FORCE_COLOR", () => {
    const env = { ...process.env, FORCE_COLOR: "3" };
    delete env.NO_COLOR;
    const path = fileURLToPath(new URL("./no-color-child.mjs", import.meta.url));
    const colored: string = JSON.parse(
      execFileSync(process.execPath, [path], { env, encoding: "utf8" }),
    );
    expect(colored).toMatch(/\u001b\[(?:3\d|38)[;m]/);
    for (const value of ["1", "0"]) {
      const plain: string = JSON.parse(
        execFileSync(process.execPath, [path], {
          env: { ...env, NO_COLOR: value },
          encoding: "utf8",
        }),
      );
      expect(plain).not.toMatch(/\u001b\[(?:3\d|38)[;m]/);
    }
  });

  it("fresh Ink ANSI colors only semantic markers, not bodies or the workspace path", () => {
    const env = { ...process.env, FORCE_COLOR: "3" };
    delete env.NO_COLOR;
    const path = fileURLToPath(new URL("./no-color-child.mjs", import.meta.url));
    const result: { text: string; styled: { value: string; codes: string[] }[] } = JSON.parse(
      execFileSync(process.execPath, [path, "conversation"], { env, encoding: "utf8" }),
    );
    expect(result.text).toMatch(/\u001b\[36m/);
    expect(result.text).toMatch(/\u001b\[32m/);
    expect(result.text).toMatch(/\u001b\[31m/);
    for (const body of [
      "UserBodyDefault",
      "SuccessBodyDefault",
      "ErrorBodyDefault",
      "WorkspaceDefault",
    ]) {
      const start = result.styled.findIndex(
        (_, index) =>
          result.styled
            .slice(index, index + body.length)
            .map((c) => c.value)
            .join("") === body,
      );
      expect(start).toBeGreaterThanOrEqual(0);
      expect(
        result.styled
          .slice(start, start + body.length)
          .flatMap((c) => c.codes)
          .some((code) => /\u001b\[(?:3\d|38)[;m]/.test(code)),
      ).toBe(false);
    }
  });
});
