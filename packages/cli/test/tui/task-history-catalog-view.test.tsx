import { createElement } from "react";
import { renderToString, type Key } from "ink";
import stringWidth from "string-width";
import { afterEach, expect, it, vi } from "vitest";

import { computeLayout } from "../../src/tui/layout.js";
import { taskHistoryOverlay } from "../../src/tui/task-history-view.js";
import {
  TaskHistoryBrowser,
  type TaskHistoryBrowserState,
} from "../../src/tui/task-history-browser.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

const parentId = "5125d2e3-79c1-45d2-a929-c747be356144";
const childIds = [
  "65fed31c-632e-4b8b-ad92-0a4ccb3e1e43",
  "267f702e-2f40-4bbb-8ab8-b83f6c774097",
] as const;
const titles = [
  "第一只码蚁负责检查并回复。".repeat(35),
  "第二只码蚁 👩‍💻 完成后向同伴报告。".repeat(30),
];

function catalog(selection: number): TaskHistoryBrowserState {
  return {
    open: true,
    phase: "ready",
    page: {
      method: "task/catalog",
      params: { parentTaskId: parentId },
      result: {
        status: "found",
        source: "task-store-journal",
        version: 1,
        throughSeq: 172,
        fingerprint: "a".repeat(64),
        complete: true,
        data: childIds.map((id, index) => ({
          id,
          rootTaskId: parentId,
          parentTaskId: parentId,
          status: "completed" as const,
          titlePreview: titles[index] ?? "",
          createdAt: 1,
          updatedAt: 2,
          logicalTaskId: id,
          attempt: 0,
          live: { source: "cold-unknown" as const, observedAt: 3, owned: false },
        })),
      },
    },
    selection,
    scroll: undefined,
    viewSelection: 0,
    live: [],
    liveOmitted: false,
    liveMode: false,
    observing: false,
  };
}

function screen(state: TaskHistoryBrowserState): ScreenProps {
  return {
    layout: computeLayout({ columns: 80, rows: 24, hasMessages: true }),
    ascii: true,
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
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    swarmOpen: true,
    taskHistory: state,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
}

it("shows both completed children and their full IDs in the actual 80×24 Ink frame", () => {
  vi.stubEnv("NO_COLOR", "1");
  const state = catalog(1);
  const frame = renderToString(
    createElement(TuiView, { model: fitScreenModel(screen(state)), accent: undefined }),
    {
      columns: 80,
    },
  );
  expect(frame).toContain(childIds[0]);
  expect(frame).toContain(childIds[1]);
  expect(frame).toContain("> completed | 第二只码蚁");
  expect(frame).toContain("~");
  expect(frame).toContain("Swarm | History");
  expect(frame).toContain("Esc Back | Enter history | n/p pages");
  expect(frame).toContain("End of catalog");
  expect(frame).not.toContain("p Previous page");
  expect(frame).not.toContain("蚁群 · 历史浏览");
  expect(frame).toMatchSnapshot();
  expect(
    state.page.method === "task/catalog" &&
      state.page.result?.status === "found" &&
      state.page.result.data[1]?.titlePreview,
  ).toBe(titles[1]);
});

it("keeps the pending history view and narrow-screen keys readable in ASCII", () => {
  vi.stubEnv("NO_COLOR", "1");
  const state: TaskHistoryBrowserState = {
    ...catalog(0),
    phase: "loading",
    page: { method: "task/history", params: { taskId: childIds[0] } },
  };
  const frame = renderToString(
    createElement(TuiView, {
      model: fitScreenModel({
        ...screen(state),
        layout: computeLayout({ columns: 40, rows: 18, hasMessages: true }),
      }),
      accent: undefined,
    }),
    { columns: 40 },
  );
  expect(frame).toContain(childIds[0]);
  expect(frame).toContain("Reading original history...");
  expect(frame).toContain("Esc Back | n/p pages | k filter");
  expect(frame).not.toMatch(/[^\x00-\x7F]/u);
  expect(frame).toMatchSnapshot();
});

it("localizes client history diagnostics without changing the original server error", async () => {
  const browser = new TaskHistoryBrowser({}, () => {}, true);
  await browser.open();
  expect(browser.state.error).toContain("does not support the task history catalog");
  await browser.open({ method: "task/history", params: { taskId: childIds[0] } });
  expect(browser.state.error).toContain("does not support saved task history");
  browser.disconnected();
  expect(browser.state.error).toContain("press r to reread the same task");

  const originalError = "后端原始错误：请求被拒绝";
  const remote = new TaskHistoryBrowser(
    {
      catalog: () => Promise.reject(new Error(originalError)),
    },
    () => {},
    true,
  );
  await remote.open();
  expect(taskHistoryOverlay(remote.state, 80, 14, true).lines).toContain(originalError);

  const unavailable = new TaskHistoryBrowser(
    { catalog: async () => ({ status: "unsupported", reason: originalError }) },
    () => {},
    true,
  );
  await unavailable.open();
  expect(taskHistoryOverlay(unavailable.state, 80, 14, true).lines).toContain(
    "Saved task catalog is unavailable.",
  );
  expect(taskHistoryOverlay(unavailable.state, 80, 14, true).lines).toContain(originalError);
});

it("scrolls saved task history up immediately after enlarging the terminal", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const text = Array.from({ length: 24 }, (_, index) => `Original output ${index}`).join("\n");
  const history = vi.fn(async () => ({
    status: "found" as const,
    source: "task-store-journal" as const,
    version: 1 as const,
    throughSeq: 3,
    fingerprint: "a".repeat(64),
    taskId: childIds[0],
    rootTaskId: parentId,
    history: {
      state: "readable" as const,
      taskId: childIds[0],
      rootTaskId: parentId,
      source: "raw" as const,
      capturedBytes: text.length,
      data: [
        { kind: "tool" as const, field: "content", lineOffset: 0, textOffset: 0, text, end: true },
      ],
      progress: { readBytes: text.length, totalBytes: text.length },
      complete: true,
    },
  }));
  const subject = new TaskHistoryBrowser({ history }, () => {}, true);
  await subject.open({ method: "task/history", params: { taskId: childIds[0] } });
  const model = (columns: number, rows: number) =>
    fitScreenModel({
      ...screen(subject.state),
      layout: computeLayout({ columns, rows, hasMessages: true }),
    });
  subject.handleKey("", { end: true } as Key, model(32, 11).swarmDetailViewport);

  const enlarged = () => model(110, 16);
  const viewport = enlarged().swarmDetailViewport;
  expect(viewport?.start).toBeLessThan(subject.state.scroll ?? 0);
  subject.handleKey("", { upArrow: true } as Key, viewport);
  const frame = renderToString(createElement(TuiView, { model: enlarged(), accent: undefined }), {
    columns: 110,
  });
  expect(frame.match(/^Original output \d+/gmu)).toMatchInlineSnapshot(`
    [
      "Original output 15",
      "Original output 16",
      "Original output 17",
      "Original output 18",
      "Original output 19",
      "Original output 20",
      "Original output 21",
      "Original output 22",
      "Original output 23",
    ]
  `);
  expect(history).toHaveBeenCalledTimes(1);
  await subject.close();
});

it("pages upward from the centered catalog selection and remembers a manual top position", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const seed = catalog(0).page;
  if (seed.method !== "task/catalog" || seed.result?.status !== "found")
    throw new Error("Missing catalog fixture");
  const template = seed.result.data[0];
  if (template === undefined) throw new Error("Missing catalog row");
  const data = Array.from({ length: 12 }, (_, index) => ({
    ...template,
    id: `267f702e-2f40-4bbb-8ab8-${String(index).padStart(12, "0")}`,
    titlePreview: `Task ${index}`,
  }));
  const read = vi.fn().mockResolvedValue({ ...seed.result, data });
  const subject = new TaskHistoryBrowser({ catalog: read }, () => {}, true);
  await subject.open();
  const columns = 60;
  const model = () =>
    fitScreenModel({
      ...screen(subject.state),
      layout: computeLayout({ columns, rows: 16, hasMessages: true }),
    });
  const press = (key: Partial<Key>) =>
    subject.handleKey("", key as Key, model().swarmDetailViewport);
  press({ end: true });
  const centered = model().swarmDetailViewport;
  expect(centered?.start).toBeGreaterThan(centered?.capacity ?? 0);
  press({ pageUp: true });
  expect(model().swarmDetailViewport?.start).toBe(
    (centered?.start ?? 0) - (centered?.capacity ?? 0),
  );

  for (let page = 0; page < 6; page++) press({ pageUp: true });
  expect(model().swarmDetailViewport?.start).toBe(0);
  expect(subject.selectedTask()).toBe(data.at(-1)?.id);
  await subject.enter({ method: "task/catalog", params: { parentTaskId: template.id } });
  await subject.back();
  expect(model().swarmDetailViewport?.start).toBe(0);
  expect(subject.selectedTask()).toBe(data.at(-1)?.id);
  const frame = renderToString(createElement(TuiView, { model: model(), accent: undefined }), {
    columns,
  });
  expect(frame.split("\n").slice(0, 3).join("\n")).toMatchInlineSnapshot(`
    "Swarm | History
    Swarm history | Saved task catalog
    Enter history | f Files | c Children | s Summary | Esc Back"
  `);
  press({ pageDown: true });
  expect(model().swarmDetailViewport?.start).toBe(centered?.capacity);
  press({ upArrow: true });
  expect(subject.selectedTask()).toBe(data.at(-2)?.id);
  expect(model().swarmDetailViewport?.start).toBeGreaterThan(centered?.capacity ?? 0);
  expect(read).toHaveBeenCalledTimes(2);
  await subject.close();
});

it("keeps long Unicode and multiline titles to one row without breaking selection", () => {
  const state = catalog(0);
  if (state.page.method !== "task/catalog" || state.page.result?.status !== "found")
    throw new Error("fixture");
  const first = state.page.result.data[0];
  if (first === undefined) throw new Error("fixture");
  const unusual = {
    ...first,
    titlePreview: `A\tB\nC${"\u200b".repeat(80)}👩‍💻${"文".repeat(80)}`,
  };
  const changed: TaskHistoryBrowserState = {
    ...state,
    page: {
      ...state.page,
      result: { ...state.page.result, data: [unusual, ...state.page.result.data.slice(1)] },
    },
  };
  const view = taskHistoryOverlay(changed, 24, 80);
  const headings = view.lines.filter((line) => line.includes("completed ·"));
  expect(headings).toHaveLength(2);
  expect(headings[0]).toContain("A B C");
  expect(headings[0]).toMatch(/^▸ completed · .*…$/u);
  expect(headings[1]).toMatch(/^  completed · .*…$/u);
  expect(headings.every((line) => !/[\t\r\n]/u.test(line) && stringWidth(line) <= 24)).toBe(true);
  expect(unusual.titlePreview).toContain("\tB\nC");
});
