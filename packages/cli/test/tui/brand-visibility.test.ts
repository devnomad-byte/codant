import { describe, expect, it } from "vitest";
import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { draftTextWidth, fitScreenModel } from "../../src/tui/view.js";
import type { Message } from "../../src/tui/view.js";

const base = {
  ascii: false,
  accent: "#0F766E",
  brandFrame: 0,
  cwd: "D:\codant",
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

function render(columns: number, rows: number, messages: Message[]): string {
  const layout = computeLayout({ columns, rows, hasMessages: messages.length > 0 });
  const width = layout.usableColumns;
  const composer = new Composer("");
  const model = fitScreenModel({
    ...base,
    layout,
    messages,
    draftLines: composer
      .visualLines(draftTextWidth(width))
      .map((l) => ({ text: l.clusters.join("") })),
    cursorVisual: composer.cursorVisual(draftTextWidth(width)),
  });
  return model.lines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
}

describe("brand stays visible with messages (logo 修复)", () => {
  const messages: Message[] = [
    { id: 1, text: "你好", at: new Date(), kind: "user" },
    { id: 2, text: "你好！我是码蚁。", at: new Date(), kind: "assistant" },
  ];

  it("24 行终端：单行 codant 字标保底 + 消息可见", () => {
    const out = render(80, 24, messages);
    expect(out).toContain("codant");
    expect(out).toContain("> 你好");
    expect(out).toContain("你好！我是码蚁。");
  });

  it("40 行终端：小蚁群+字标保留 + 消息更多行", () => {
    const out = render(110, 40, messages);
    expect(out).toContain("codant");
    expect(out).toMatch(/▄|█/); // 蚁群画还在
    expect(out).toContain("> 你好");
  });

  it("无消息时欢迎屏不受影响（完整蚁群+宽字标）", () => {
    const out = render(120, 40, []);
    expect(out).toMatch(/▄|█/);
    expect(out).toContain("codant");
  });
});

describe("semantic tones (DDD10 配色)", () => {
  it("assigns semantic tones to role markers and keeps message bodies in default foreground", () => {
    const layout = computeLayout({ columns: 80, rows: 40, hasMessages: true });
    const width = layout.usableColumns;
    const composer = new Composer("");
    const messages: Message[] = [
      { id: 1, text: "你好", at: new Date(), kind: "user" },
      { id: 2, text: "回复", at: new Date(), kind: "assistant" },
      {
        id: 3,
        text: "[工具] read_file a.ts\n内容",
        at: new Date(),
        kind: "tool",
        toolState: "running",
      },
      { id: 4, text: "[工具] bash ls\nout", at: new Date(), kind: "tool", toolState: "done" },
      { id: 5, text: "系统提示", at: new Date() },
    ];
    const model = fitScreenModel({
      ...base,
      layout,
      messages,
      daemon: {
        status: "connected",
        model: "m",
        sessionId: "s",
        permissionMode: "auto",
        busy: true,
        phase: "正在思考…",
        reconnectAttempt: 0,
        elapsedMs: 3000,
      },
      draftLines: composer
        .visualLines(draftTextWidth(width))
        .map((l) => ({ text: l.clusters.join("") })),
      cursorVisual: composer.cursorVisual(draftTextWidth(width)),
    });
    const flat = model.lines.flat();
    const toneOf = (needle: string) => flat.find((seg) => seg.text.includes(needle))?.tone;
    expect(toneOf("> ")).toBe("user");
    expect(toneOf("你好")).toBeUndefined();
    expect(toneOf("回复")).toBeUndefined();
    expect(toneOf("[工具] read_file")).toBeUndefined();
    expect(toneOf("内容")).toBeUndefined();
    expect(toneOf("[工具] bash")).toBeUndefined();
    expect(flat.filter((seg) => seg.tone === "toolRun").some((seg) => seg.text === "· ")).toBe(
      true,
    );
    expect(toneOf("✓ ")).toBe("toolDone");
    expect(toneOf("系统提示")).toBeUndefined();
    expect(toneOf("◐ 正在思考…")).toBe("toolRun");
    expect(flat.some((seg) => seg.text.startsWith("─"))).toBe(true);
  });
});
