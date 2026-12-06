import { describe, expect, it } from "vitest";

import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { draftTextWidth, fitScreenModel } from "../../src/tui/view.js";
import { formatRelative } from "../../src/tui/relative-time.js";
import type { ScreenProps } from "../../src/tui/view.js";
import type { MemoryBrowserState } from "../../src/tui/memory-browser.js";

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

const entries = [
  {
    id: "chat-new",
    messages: 4,
    size: 1024,
    updatedAt: Date.now() - 5 * 60_000,
    firstUserMessage: "帮我读一下配置文件",
  },
  {
    id: "chat-old",
    messages: 12,
    size: 8192,
    updatedAt: Date.now() - 3 * 3_600_000,
    firstUserMessage: "很长的首条消息".repeat(10),
  },
];

function renderSessions(cursor: number, list = entries): string {
  const layout = computeLayout({ columns: 80, rows: 30, hasMessages: false });
  const width = layout.usableColumns;
  const composer = new Composer("");
  const props: ScreenProps = {
    ...base,
    layout,
    sessionsOpen: true,
    sessionList: list,
    sessionCursor: cursor,
    draftLines: composer
      .visualLines(draftTextWidth(width))
      .map((l) => ({ text: l.clusters.join("") })),
    cursorVisual: composer.cursorVisual(draftTextWidth(width)),
  };
  return fitScreenModel(props)
    .lines.map((segs) => segs.map((s) => s.text).join(""))
    .join("\n");
}

describe("DDD11 sessions overlay", () => {
  it("renders entries with relative time, first message, count and cursor marker (U04/U05)", () => {
    const out = renderSessions(0);
    expect(out).toContain("历史会话");
    expect(out).toContain("▶ 5 分钟前 · 帮我读一下配置文件 · 4 条");
    expect(out).toContain("3 小时前 · 很长的首条消息");
    expect(out).toContain("… · 12 条");
    expect(out).toContain("↑↓ 选择 · Enter 恢复 · Esc 返回");
  });

  it("cursor moves with selection index", () => {
    const out = renderSessions(1);
    expect(out).toContain("▶ 3 小时前");
    expect(out).not.toContain("▶ 5 分钟前");
  });

  it("empty list shows explicit hint", () => {
    const out = renderSessions(0, []);
    expect(out).toContain("（空）没有可恢复的会话");
  });
});

describe("formatRelative (DDD11)", () => {
  const now = Date.now();
  it("buckets relative time and falls back to date", () => {
    expect(formatRelative(now - 30_000, now)).toBe("刚刚");
    expect(formatRelative(now - 5 * 60_000, now)).toBe("5 分钟前");
    expect(formatRelative(now - 2 * 3_600_000, now)).toBe("2 小时前");
    expect(formatRelative(now - 2 * 86_400_000, now)).toBe("2 天前");
    const old = new Date(2026, 0, 15, 10, 0, 0).getTime();
    expect(formatRelative(old, now)).toMatch(/^2026-01-15$/);
  });
});

describe("DDD12 memory overlay (U10)", () => {
  const cards = [
    {
      id: "mem-aaa1",
      type: "feedback" as const,
      scope: "fixture-project",
      topic: "discuss-first",
      title: "先讨论后动手",
      importance: 8,
      strength: 5,
      modified: new Date().toISOString(),
      created: "2026-09-28",
      manual: true,
      content: "重大改动先讨论方案。",
    },
    {
      id: "mem-bbb2",
      type: "project" as const,
      scope: "fixture-project",
      topic: "build-order",
      title: "构建顺序",
      importance: 7,
      strength: 3,
      modified: new Date().toISOString(),
      created: "2026-09-28",
      manual: false,
      content: "先 pnpm -r gen 再 build。",
    },
  ];
  function memoryState(selected: number, detail?: string, empty = false): MemoryBrowserState {
    const data = (empty ? [] : cards).map(({ content: _content, ...metadata }) => metadata);
    const card = cards.find((item) => item.id === detail);
    const metadata = data.find((item) => item.id === detail);
    return {
      mode: card ? "detail" : "catalog",
      catalog: {
        scope: "project",
        currentScope: "fixture-project",
        data,
        previous: [],
        offset: 0,
        selected,
        loading: false,
      },
      deleting: false,
      ...(card && metadata
        ? {
            detail: {
              id: card.id,
              metadata,
              index: 0,
              scroll: 0,
              loading: false,
              terminal: false,
              pages: [
                {
                  id: card.id,
                  metadata,
                  content: card.content,
                  cursor: 0,
                  version: "a".repeat(64),
                  totalCharacters: card.content.length,
                },
              ],
            },
          }
        : {}),
    };
  }

  function renderMemory(cursor: number, detail?: string): string {
    const layout = computeLayout({ columns: 80, rows: 30, hasMessages: false });
    const width = layout.usableColumns;
    const composer = new Composer("");
    return fitScreenModel({
      ...base,
      layout,
      memoryOpen: true,
      memory: memoryState(cursor, detail),
      sessionsOpen: false,
      sessionList: [],
      sessionCursor: 0,
      draftLines: composer
        .visualLines(draftTextWidth(width))
        .map((l) => ({ text: l.clusters.join("") })),
      cursorVisual: composer.cursorVisual(draftTextWidth(width)),
    })
      .lines.map((segs) => segs.map((s) => s.text).join(""))
      .join("\n");
  }

  it("renders list with cursor, type badge and strength", () => {
    const out = renderMemory(0);
    expect(out).toContain("记忆 · 当前项目");
    expect(out).toContain("▶ [feedback] 先讨论后动手 · 强5");
    expect(out).toContain("[project] 构建顺序 · 强3");
    expect(out).toContain("d 删除");
  });

  it("renders detail view for selected card", () => {
    const out = renderMemory(0, "mem-aaa1");
    expect(out).toContain("记忆详情 · fixture-project");
    expect(out).toContain("重大改动先讨论方案。");
    expect(out).toContain("Esc 目录");
  });

  it("empty state has explicit hint", () => {
    const layout = computeLayout({ columns: 80, rows: 30, hasMessages: false });
    const width = layout.usableColumns;
    const composer = new Composer("");
    const out = fitScreenModel({
      ...base,
      layout,
      memoryOpen: true,
      memory: memoryState(0, undefined, true),
      sessionsOpen: false,
      sessionList: [],
      sessionCursor: 0,
      draftLines: composer
        .visualLines(draftTextWidth(width))
        .map((l) => ({ text: l.clusters.join("") })),
      cursorVisual: composer.cursorVisual(draftTextWidth(width)),
    })
      .lines.map((segs) => segs.map((s) => s.text).join(""))
      .join("\n");
    expect(out).toContain("此范围没有记忆");
  });
});
