import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { draftTextWidth, fitScreenModel } from "../../src/tui/view.js";
import type { ScreenProps } from "../../src/tui/view.js";

const base = {
  ascii: false,
  accent: "#0F766E",
  brandFrame: 0,
  cwd: "D:\fixtures\codant-workspace",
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

function build(draft: string, messages: ScreenProps["messages"], daemon?: ScreenProps["daemon"]) {
  const layout = computeLayout({ columns: 80, rows: 24, hasMessages: messages.length > 0 });
  const width = layout.usableColumns;
  const composer = new Composer(draft);
  return fitScreenModel({
    ...base,
    layout,
    messages,
    ...(daemon ? { daemon } : {}),
    draftLines: composer
      .visualLines(draftTextWidth(width))
      .map((l) => ({ text: l.clusters.join("") })),
    cursorVisual: composer.cursorVisual(draftTextWidth(width)),
  });
}

function text(model: ReturnType<typeof fitScreenModel>): string {
  return model.lines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
}

describe("draft and user echo share the > line (DDD08 fix)", () => {
  it("empty draft: placeholder and cursor on one line", () => {
    const model = build("", []);
    const out = text(model);
    expect(out).toContain("> 输入任务草稿或 /help");
  });

  it("typing 你好 stays on the > line", () => {
    const model = build("你好", []);
    const out = text(model);
    expect(out).toContain("> 你好");
    expect(model.cursor).toBeDefined();
    expect(model.cursor?.x).toBe(2 + 4);
  });

  it("after send: user echo uses > prefix, notes use ·", () => {
    const model = build("", [
      { id: 1, text: "你好", at: new Date(), kind: "user" },
      { id: 2, text: "你好！我是码蚁，收到你的第一条消息。", at: new Date() },
    ]);
    const out = text(model);
    expect(out).toContain("> 你好");
    expect(out).toContain("· 你好！我是码蚁");
  });

  it("all lines within usable width (V05)", () => {
    for (const draft of ["x".repeat(77), "汉".repeat(38), "a\nb\nc"]) {
      const model = build(draft, []);
      for (const segs of model.lines) {
        const total = segs.reduce((sum, s) => sum + stringWidth(s.text), 0);
        expect(total).toBeLessThanOrEqual(79);
      }
    }
  });
  it("daemon status line replaces the stale copy (§6.1)", () => {
    const connected = build("", [], {
      status: "connected",
      model: "deepseek/deepseek-chat",
      permissionMode: "auto",
      busy: false,
      reconnectAttempt: 0,
      elapsedMs: 0,
    });
    const out = text(connected);
    expect(out).toContain("deepseek/deepseek-chat · auto");
    expect(out).not.toContain("模型接入尚未开放");

    const busy = build("", [], {
      status: "connected",
      model: "deepseek/deepseek-chat",
      permissionMode: "auto",
      busy: true,
      reconnectAttempt: 0,
      elapsedMs: 45_000,
    });
    expect(text(busy)).toContain("蚁群工作中 · 45s");

    const reconnecting = build("", [], {
      status: "reconnecting",
      model: undefined,
      permissionMode: "confirm",
      busy: false,
      reconnectAttempt: 2,
      elapsedMs: 0,
    });
    expect(text(reconnecting)).toContain("daemon 重连中…（第 2/5 次）");

    const disconnected = build("", [], {
      status: "disconnected",
      model: undefined,
      permissionMode: "confirm",
      busy: false,
      reconnectAttempt: 5,
      elapsedMs: 0,
    });
    expect(text(disconnected)).toContain("daemon 已断开");
  });
});
