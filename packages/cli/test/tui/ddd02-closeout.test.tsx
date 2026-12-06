import { createElement } from "react";
import { renderToString } from "ink";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";

import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ScreenProps } from "../../src/tui/view.js";
import type { MemoryBrowserState } from "../../src/tui/memory-browser.js";

const cards = Array.from({ length: 30 }, (_, n) => ({
  id: `memory-${n}`,
  type: "project" as const,
  scope: "fixture-project",
  topic: `record-${n}`,
  title: `记录${n} 中文👩‍💻` + "长标题".repeat(30),
  importance: 7,
  strength: 3,
  modified: "2026-09-28",
  created: "2026-09-28",
  manual: true,
  content: "完整记忆中文👩‍💻内容".repeat(80),
}));
function memoryState(selected = 29, detail?: string): MemoryBrowserState {
  const card = cards.find((item) => item.id === detail);
  const data = cards.map(({ content: _content, ...metadata }) => {
    void _content;
    return metadata;
  });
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
const sessions = cards.map((card, n) => ({
  id: `session-${n}`,
  messages: n + 1,
  size: 128,
  updatedAt: 0,
  firstUserMessage: card.title,
}));
function props(columns = 80, rows = 24): ScreenProps {
  return {
    layout: computeLayout({ columns, rows, hasMessages: false }),
    ascii: false,
    accent: "#0F766E",
    brandFrame: 0,
    cwd: "D:/工作区/codant",
    version: "fixture",
    probe: { status: "ok", at: new Date(0) },
    approval: undefined,
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    swarm: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    memory: memoryState(),
    sessionsOpen: false,
    sessionList: sessions,
    sessionCursor: 29,
    exitConfirm: false,
    screenReader: false,
  };
}
const plain = (model: ReturnType<typeof fitScreenModel>): string =>
  model.lines.map((row) => row.map((s) => s.text).join("")).join("\n");

describe("DDD02 list closeout", () => {
  it.each(["memory", "sessions"] as const)(
    "keeps the selected %s entry visible through resize",
    (kind) => {
      for (const columns of [24, 40, 80, 120]) {
        for (const rows of [10, 16, 24, 40]) {
          for (const cursor of [0, 1, 15, 29, 99]) {
            const p = {
              ...props(columns, rows),
              memoryOpen: kind === "memory",
              sessionsOpen: kind === "sessions",
              memory: memoryState(cursor),
              sessionCursor: cursor,
            };
            const model = fitScreenModel(p);
            const out = plain(model);
            expect(out).toContain(kind === "memory" ? "记忆 · 当前项目" : "历史会话");
            expect(out).toContain("Esc");
            expect(out).toMatch(new RegExp(`▶ .*记录${Math.min(29, cursor)} `));
            expect(model.listSelection?.id).toBe(
              `${kind === "memory" ? "memory" : "session"}-${Math.min(29, cursor)}`,
            );
            expect(model.lines.length).toBeLessThanOrEqual(rows - 1);
            expect(
              model.lines.every(
                (line) => stringWidth(line.map((s) => s.text).join("")) <= columns - 1,
              ),
            ).toBe(true);
          }
        }
      }
    },
  );

  it("wraps long memory detail instead of losing the panel and makes the tail reachable", () => {
    const state = memoryState(29, "memory-29");
    const detail = state.detail;
    if (!detail) throw new Error("fixture memory-29 detail missing");
    const p = { ...props(40, 24), memoryOpen: true, memory: state };
    const first = fitScreenModel(p);
    expect(plain(first)).toContain("记忆详情 · fixture-project");
    expect(first.listSelection).toBeUndefined();
    const tail = fitScreenModel({
      ...p,
      memory: {
        ...state,
        detail: { ...detail, scroll: 10_000 },
      },
    });
    expect(plain(tail)).toContain("内容");
    expect(tail.lines.every((row) => stringWidth(row.map((s) => s.text).join("")) <= 39)).toBe(
      true,
    );
    expect(plain(tail)).not.toBe(plain(first));
    const narrow = plain(
      fitScreenModel({
        ...props(24, 10),
        memoryOpen: true,
        memory: state,
      }),
    );
    expect(narrow).toContain("PgUp/PgDn");
    expect(narrow).toContain("Esc");
  });

  it("does not expose list actions when the frame is critical", () => {
    for (const kind of ["memory", "sessions"]) {
      const model = fitScreenModel({
        ...props(20, 8),
        memoryOpen: kind === "memory",
        sessionsOpen: kind === "sessions",
      });
      expect(model.listSelection).toBeUndefined();
      expect(plain(model)).toContain("窗口过小");
    }
  });

  it("uses default foreground for message bodies and cwd while retaining semantic markers", () => {
    const model = fitScreenModel({
      ...props(),
      messages: [
        { id: 1, kind: "user", text: "用户正文", at: new Date(0) },
        { id: 2, kind: "tool", toolState: "done", text: "[工具] 成功正文", at: new Date(0) },
        { id: 3, kind: "tool", toolState: "error", text: "[工具] 失败正文", at: new Date(0) },
      ],
    });
    for (const body of ["用户正文", "成功正文", "失败正文", "工作区"]) {
      const seg = model.lines.flat().find((s) => s.text.includes(body));
      expect(seg).toBeDefined();
      expect(seg?.tone).toBeUndefined();
      expect(seg?.accent).not.toBe(true);
    }
    expect(
      model.lines
        .flat()
        .filter((s) => ["user", "toolDone", "toolError"].includes(s.tone ?? ""))
        .map((s) => s.text),
    ).toEqual(["> ", "✓ ", "! "]);
  });

  it("snapshots the last visible entry in each narrow list", () => {
    for (const kind of ["memory", "sessions"]) {
      const p = {
        ...props(40, 16),
        memoryOpen: kind === "memory",
        sessionsOpen: kind === "sessions",
      };
      expect
        .soft(
          renderToString(createElement(TuiView, { model: fitScreenModel(p), accent: p.accent }), {
            columns: 40,
          }),
        )
        .toMatchSnapshot(kind);
    }
  });
});
