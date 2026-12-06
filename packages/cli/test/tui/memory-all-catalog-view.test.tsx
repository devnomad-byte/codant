import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";

import { computeLayout } from "../../src/tui/layout.js";
import { memoryCatalogLines, memoryDetailLayout } from "../../src/tui/memory-view.js";
import { MemoryBrowser, type MemoryBrowserState } from "../../src/tui/memory-browser.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

function memory(selected = 0): MemoryBrowserState {
  return {
    mode: "catalog",
    catalog: {
      scope: "all",
      currentScope: "all",
      previous: [],
      offset: 0,
      selected,
      loading: false,
      data: [
        {
          id: "mem-c000696b",
          scope: "v2-workspace-5ecd0e4e82a5a99711c16e0cf474a81b5963da166b04943acb0c428849166921",
          type: "project",
          topic: "status",
          title: "青杉验收档案：状态报告格式约定",
          importance: 8,
          strength: 3,
          created: "2026-10-29",
          modified: "2026-10-29",
          manual: false,
        },
        {
          id: "mem-12345678",
          scope: "user",
          type: "feedback",
          topic: "status",
          title: "青杉验收档案：状态报告格式约定",
          importance: 8,
          strength: 3,
          created: "2026-10-29",
          modified: "2026-10-29",
          manual: true,
        },
      ],
    },
    deleting: false,
  };
}

function screen(state: MemoryBrowserState): ScreenProps {
  return {
    layout: computeLayout({ columns: 80, rows: 24, hasMessages: true }),
    ascii: false,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: true,
    memory: state,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
}

it("renders project memory recovery guidance and distinguishes an empty later page", () => {
  vi.stubEnv("NO_COLOR", "1");
  const state = memory();
  state.catalog = {
    ...state.catalog,
    scope: "project",
    currentScope: `v2-workspace-${"a".repeat(64)}`,
    data: [],
  };
  const render = (columns: number): string =>
    renderToString(
      createElement(TuiView, {
        model: fitScreenModel({
          ...screen(state),
          ascii: false,
          layout: computeLayout({ columns, rows: 24, hasMessages: true }),
        }),
        accent: undefined,
      }),
      { columns },
    );
  expect(render(80)).toMatchInlineSnapshot(`
    "蚁群记忆 · 当前项目
    （空）此范围没有记忆
    Esc 后输 /memory all
    按原路径拼写查找

    > 输入任务草稿或 /help
    Esc 返回 · PgUp/PgDn 翻页 · ↑↓ 选择 · Enter 详情 · d 删除 · r 刷新 · Home 从头"
  `);
  expect(render(24)).toMatchInlineSnapshot(`
    "蚁群记忆 · 当前项目
    （空）此范围没有记忆
    Esc 后输 /memory all
    按原路径拼写查找

    > 输入任务草稿或 /help
    Esc ↑↓ Enter PgUp/Dn d"
  `);
  const compact = renderToString(
    createElement(TuiView, {
      model: fitScreenModel({
        ...screen(state),
        ascii: false,
        layout: computeLayout({ columns: 24, rows: 10, hasMessages: true }),
        computer: { phase: "ready" },
        sendMode: "排队发送",
      }),
      accent: undefined,
    }),
    { columns: 24 },
  );
  expect(compact).toContain("/memory all");
  expect(compact).toContain("核对归属");
  expect(compact).toMatchInlineSnapshot(`
    "/computer status
    宿主：已撤权
    当前项目记忆为空
    退 /memory all 核对归属

    排队发送
    > 输入任务草稿或 /help
    Esc ↑↓ Enter PgUp/Dn d"
  `);
  expect(memoryCatalogLines(state, 23, 1).lines).toEqual(["退 /memory all 核对归属"]);
  expect(
    memoryCatalogLines({ ...state, catalog: { ...state.catalog, loading: true } }, 23, 1).lines,
  ).toEqual(["读取中…"]);
  const laterPage = {
    ...state,
    catalog: { ...state.catalog, cursor: "next", previous: [undefined], offset: 20 },
  };
  expect(memoryCatalogLines(laterPage, 80, 10).lines).toEqual([
    "蚁群记忆 · 当前项目",
    "（空）本页没有记忆",
  ]);
  const original = memory();
  state.catalog = { ...state.catalog, data: original.catalog.data.slice(0, 1) };
  expect(render(24)).toContain("项目记忆 · 按原拼写");
  state.catalog = {
    ...state.catalog,
    currentScope: state.catalog.currentScope.replace(/^v2-/u, "v3-"),
    data: [],
  };
  expect(render(24)).toContain("Esc 后输 /memory all");
  expect(render(24)).not.toContain("按原路径拼写查找");
});

it("reports an empty catalog error rather than showing recovery guidance", async () => {
  const browser = new MemoryBrowser(
    {
      catalog: vi
        .fn()
        .mockResolvedValueOnce({ data: [], currentScope: `v2-workspace-${"a".repeat(64)}` })
        .mockRejectedValueOnce(new Error("")),
      read: async () => null,
    },
    () => {},
  );
  browser.showCatalog();
  await browser.load("project");
  await browser.load("project");
  const lines = memoryCatalogLines(browser.state, 80, 10).lines.join("\n");
  expect(lines).toContain("记忆读取失败，请重试");
  expect(lines).not.toContain("/memory all");
  expect(memoryCatalogLines(browser.state, 23, 1).lines).toEqual(["记忆读取失败，请重试"]);
});

it("renders the title, selected ID and distinct scopes in the all-memory Ink view", () => {
  vi.stubEnv("NO_COLOR", "1");
  const frame = renderToString(
    createElement(TuiView, { model: fitScreenModel(screen(memory())), accent: undefined }),
    {
      columns: 80,
    },
  );
  expect(frame).toContain("mem-c000696b");
  expect(frame).toContain("青杉验收档案：状态报告格式约定");
  expect(frame).toContain("项目范围#5ecd0e…6921");
  expect(frame).toContain("用户范围");
  expect(frame).toMatchSnapshot();
});

it("renders the ASCII memory catalog and detail with escaped data and original selection", () => {
  vi.stubEnv("NO_COLOR", "1");
  const state = memory(1);
  const item = state.catalog.data[1];
  if (!item) throw new Error("Missing fixture card");
  const id = "mem-卡\u202e";
  const metadata = { ...item, id, title: "偏好" };
  state.catalog.data[1] = metadata;
  const catalog = fitScreenModel({ ...screen(state), ascii: true });
  const catalogText = renderToString(
    createElement(TuiView, { model: catalog, accent: undefined }),
    {
      columns: 80,
    },
  );
  expect(catalog.listSelection).toMatchObject({ kind: "memory", id, index: 1 });
  expect(catalogText).toContain("All memory");
  expect(catalogText).toContain("> [feedback] \\u504f\\u597d");
  expect(catalogText).toMatch(/Enter\s*details/u);

  const content = "正文\nline \\u1234";
  const detail: MemoryBrowserState = {
    ...state,
    mode: "detail",
    detail: {
      id,
      metadata,
      index: 0,
      scroll: 0,
      loading: false,
      terminal: false,
      pages: [
        {
          id,
          metadata,
          content,
          cursor: 0,
          version: "a".repeat(64),
          totalCharacters: content.length,
        },
      ],
    },
  };
  const text = memoryDetailLayout(detail, 80, 24, true).lines.join("\n");
  expect(text).toContain("Memory details | user");
  expect(text).toContain(`0-${content.length}/${content.length} characters`);
  expect(text).toContain("ID (escaped): mem-\\u5361\\u202e");
  expect(text).toContain("Text (escaped):");
  expect(text).toContain("\\u6b63\\u6587\nline \\\\u1234");
  expect(text).not.toMatch(/[^\x20-\x7e\n]/u);
  expect(detail.detail?.pages[0]?.content).toBe(content);
});

it("keeps selected ID and scope visible at 24 columns, including when feedback is shown", () => {
  const state = memory(1);
  state.catalog.notice = "删除结果未确认，请先刷新核实";
  const view = memoryCatalogLines(state, 23, 10);
  expect(view.lines[0]).toBe("全部记忆 mem-12345678");
  expect(view.lines.join("\n")).toContain("用户范围");
  expect(view.lines.join("\n")).toContain("删除结果未确认");
  expect(view.selection?.id).toBe("mem-12345678");
  const project = memoryCatalogLines(memory(0), 23, 10);
  expect(project.lines[0]).toBe("全部记忆 mem-c000696b");
  expect(project.lines.join("\n")).toContain("项目范围");
});

it("escapes unusual IDs without changing the selected ID or hiding the next-page notice", () => {
  const state = memory(99);
  const item = state.catalog.data[1];
  if (item === undefined) throw new Error("fixture");
  const id = "custom-\tB\u0085C";
  const metadata = { ...item, id };
  state.catalog.data[1] = metadata;
  state.catalog.nextCursor = "next";
  const narrow = memoryCatalogLines(state, 23, 10);
  expect(narrow.selection?.id).toBe(id);
  expect(narrow.lines[0]).toContain("转义:");
  expect(narrow.lines[0]).toContain("…");
  expect(narrow.lines[0]).not.toContain("\t");
  expect(narrow.lines[1]).toContain("PgDn下一页");
  const wide = memoryCatalogLines(state, 100, 10);
  expect(wide.lines[0]).toContain('转义:"custom-\\tB\\u{85}C"');
  const detail: MemoryBrowserState = {
    ...state,
    mode: "detail",
    detail: {
      id,
      metadata,
      index: 0,
      scroll: 0,
      loading: false,
      terminal: false,
      pages: [
        { id, metadata, content: "正文", cursor: 0, version: "a".repeat(64), totalCharacters: 2 },
      ],
    },
  };
  expect(memoryDetailLayout(detail, 80, 24).lines.join("\n")).toContain(
    'ID：转义:"custom-\\tB\\u{85}C"',
  );
});
