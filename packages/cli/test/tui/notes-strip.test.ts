import { describe, expect, it } from "vitest";
import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { draftTextWidth, fitScreenModel } from "../../src/tui/view.js";
import type { Message } from "../../src/tui/view.js";

const base = {
  ascii: false,
  accent: "#0F766E",
  brandFrame: 3,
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

describe("系统提示不砍 logo（第五轮修复）", () => {
  it("only-notes keeps full brand + dim note strip", () => {
    const messages: Message[] = [
      { id: 1, text: "已自动启动后台 daemon（codant stop 可停止）", at: new Date() },
    ];
    const layout = computeLayout({ columns: 120, rows: 40, hasMessages: false, hasNotes: true });
    const width = layout.usableColumns;
    const composer = new Composer("");
    const out = fitScreenModel({
      ...base,
      layout,
      messages,
      draftLines: composer
        .visualLines(draftTextWidth(width))
        .map((l) => ({ text: l.clusters.join("") })),
      cursorVisual: composer.cursorVisual(draftTextWidth(width)),
    })
      .lines.map((segs) => segs.map((s) => s.text).join(""))
      .join("\n");
    expect(out).toMatch(/▄|█/); // 大蚂蚁还在
    expect(out).toContain("已自动启动后台 daemon");
    const toneSeg = fitScreenModel({
      ...base,
      layout,
      messages,
      draftLines: [],
      cursorVisual: { row: 0, column: 0 },
    })
      .lines.flat()
      .find((s) => s.text.includes("已自动启动"));
    expect(toneSeg?.tone).toBeUndefined();
  });

  it("first user message still collapses brand to reserve", () => {
    const layout = computeLayout({ columns: 120, rows: 40, hasMessages: true });
    expect(layout.messageRows).toBeGreaterThan(10);
    expect(layout.noteRows).toBe(0);
  });
});
