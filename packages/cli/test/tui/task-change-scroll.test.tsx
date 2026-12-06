import { renderToString, type Key } from "ink";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  TaskChangeEntry,
  TaskChangeListParams,
  TaskChangeListResponse,
  TaskChangeReadResponse,
} from "@codant/api/task-change-protocol";
import { computeLayout } from "../../src/tui/layout.js";
import { TaskChangeBrowser } from "../../src/tui/task-change-browser.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

const columns = 40;
const rows = 18;
const taskId = "a3f3c43a-b354-4a96-b18c-655aa9bbde63";
const params = { taskId, generation: 2, turnId: "source-turn", source: "writes" } as const;
const key = (partial: Partial<Key>): Key => ({
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  home: false,
  end: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
  super: false,
  hyper: false,
  capsLock: false,
  numLock: false,
  ...partial,
});

function renderChanges(subject: TaskChangeBrowser, ascii = false, size = { columns, rows }) {
  const props: ScreenProps = {
    layout: computeLayout({ ...size, hasMessages: false }),
    ascii,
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
    swarmOpen: true,
    swarm: undefined,
    taskChanges: subject.state,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
  const model = fitScreenModel(props);
  const viewport = model.swarmDetailViewport;
  if (viewport === undefined) throw new Error("Missing task-change viewport");
  return {
    viewport,
    frame: renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: size.columns,
    }),
  };
}

function changeListFixture(): TaskChangeListResponse {
  const data = ["first-change.ts", "selected-change.ts", "last-change.ts"].map(
    (name, index): TaskChangeEntry => ({
      entryId: `b98f1f91-3dfd-4aad-91cf-1b9ddbdf414${index}`,
      identity: {
        taskId,
        rootTaskId: taskId,
        agentId: "ant-fixture",
        generation: params.generation,
        turnId: params.turnId,
        callId: `call-${index}`,
        actionId: null,
        workspaceRoot: "fixture",
      },
      source: params.source,
      path: `packages/source/${"nested-module/".repeat(8)}${name}`,
      operation: "modify",
      state: "confirmed",
      createdAt: index,
      before: null,
      after: null,
      stats: { kind: "text", added: 1, deleted: 2, algorithm: "line-alignment" },
      continuity: "first",
    }),
  );
  return {
    status: "found",
    taskId,
    rootTaskId: taskId,
    data,
    prefix: null,
    journal: null,
    coverage: "file-tools-only",
    notice: "文件工具范围",
  };
}

function diffFixture(selected: TaskChangeEntry): TaskChangeReadResponse {
  const body = "-old\n+new\n";
  return {
    status: "found",
    taskId,
    rootTaskId: taskId,
    journal: null,
    entryId: selected.entryId,
    part: "diff",
    row: selected,
    encoding: "utf8",
    body,
    offset: 0,
    bytes: body.length,
    totalBytes: body.length,
    sha256: null,
    startLine: 1,
    notice: "原已保存差异",
  };
}

it("renders the candidate file list in ASCII with original names and page-only totals", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const response = changeListFixture();
  const data = response.data.slice(0, 2).map((entry, index): TaskChangeEntry => ({
    ...entry,
    path: index === 0 ? "src/原文件.ts" : "src/other.ts",
    source: "candidate",
    stats: { kind: "text", added: 1, deleted: 0, algorithm: "line-alignment" },
  }));
  const notice = "候选并不表示已交付；完整来源与排除项沿原围猎工件。";
  const browser = new TaskChangeBrowser(
    { changeList: async () => ({ ...response, data, notice, coverage: "candidate-tree" }) },
    () => {},
    true,
  );
  await browser.open({ method: "task/changeList", params: { taskId, source: "candidate" } });
  const { frame } = renderChanges(browser, true, { columns: 80, rows: 24 });
  expect(frame).toContain("Swarm | File results");
  expect(frame).toContain("Candidate files alone do not establish delivery.");
  expect(frame).not.toContain(notice);
  expect(frame).toContain(taskId);
  expect(frame).toContain('> "src/原文件.ts"');
  expect(frame).toContain("+2 / -0");
  expect(frame).toContain("(this page only)");
  expect(frame).toContain("Esc Back | Enter diff | PgUp/Dn | n/p");
  expect(frame).toMatchSnapshot();

  const narrow = renderChanges(browser, true);
  expect(narrow.viewport.start).toBeGreaterThan(0);
  expect(narrow.frame).toContain("Shown: candidate tree");
  expect(narrow.frame).toContain('> "src/原文件.ts"');
  expect(narrow.frame).toContain("Esc Back | Enter diff | PgUp/Dn | n/p");
  expect(narrow.frame).toMatchSnapshot("narrow source and selected file");
});

it("renders loading and saved diff in ASCII while preserving original diff text", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const response = changeListFixture();
  const first = response.data[0];
  if (first === undefined) throw new Error("Missing file fixture");
  const selected = { ...first, path: "src/已保存.ts" };
  const pending = Promise.withResolvers<TaskChangeReadResponse>();
  const original = "-旧正文\n+新正文\n";
  const bytes = Buffer.byteLength(original);
  const browser = new TaskChangeBrowser(
    {
      changeList: async () => ({ ...response, data: [selected] }),
      changeRead: () => pending.promise,
    },
    () => {},
    true,
  );
  await browser.open({ method: "task/changeList", params });
  const reading = browser.enter("diff");
  const loading = renderChanges(browser, true).frame;
  pending.resolve({
    ...diffFixture(selected),
    body: original,
    bytes,
    totalBytes: bytes,
    notice: "不可变历史内容；当前磁盘可能已变化。",
  });
  await reading;

  expect(loading).toContain("Reading original file result...");
  expect(loading).toContain(response.notice);
  expect(loading).toContain("Shown: file tools only");
  expect(loading).toContain("Esc Back | Enter diff | PgUp/Dn | n/p");
  expect(loading).toMatchSnapshot("loading");

  const { frame } = renderChanges(browser, true, { columns: 80, rows: 24 });
  expect(frame).toContain("Body: diff");
  expect(frame).toContain("Saved historical content is immutable.");
  expect(frame).toContain('Path: "src/已保存.ts"');
  expect(frame).toContain("1 | -旧正文");
  expect(frame).toContain("2 | +新正文");
  expect(frame).toContain("Esc Back | n/p pages | d/b/a parts");
  expect(frame).toMatchSnapshot("body");
  expect(renderChanges(browser, false, { columns: 80, rows: 24 }).frame).toContain("原字节");
});

it("pages the 40-column file list without changing the selected result or its original read identity", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const response = changeListFixture();
  const selected = response.data[1];
  if (selected === undefined) throw new Error("Missing selected fixture entry");
  const detail = diffFixture(selected);
  const changeList = vi.fn(async () => response);
  const changeRead = vi.fn(async () => detail);
  const browser = new TaskChangeBrowser({ changeList, changeRead }, () => undefined);
  await browser.open({ method: "task/changeList", params });
  const press = (partial: Partial<Key>) => {
    browser.handleKey("", key(partial), renderChanges(browser).viewport);
    return renderChanges(browser);
  };

  const focused = press({ downArrow: true });
  expect(browser.selected()?.entryId).toBe(selected.entryId);
  expect(focused.viewport.start).toBeGreaterThan(0);

  let top = focused;
  const upPages = Math.ceil(focused.viewport.start / focused.viewport.capacity);
  for (let i = 0; i < upPages; i++) top = press({ pageUp: true });
  expect(top.viewport.start).toBe(0);
  expect(top.frame).toContain("1 写入 / 2 候选");
  expect(top.frame).toMatch(/轮次 source-tur\n?n/u);

  let end = top;
  const downPages = Math.ceil(top.viewport.maxStart / top.viewport.capacity);
  for (let i = 0; i < downPages; i++) end = press({ pageDown: true });
  expect(end.viewport.start).toBe(end.viewport.maxStart);
  expect(end.frame).toContain("last-change.ts");
  expect(end.frame).toContain("已到捕获来源末页");
  expect(browser.selected()?.entryId).toBe(selected.entryId);
  expect(changeList).toHaveBeenCalledExactlyOnceWith(params);
  expect(changeRead).not.toHaveBeenCalled();

  await browser.enter();
  expect(changeRead).toHaveBeenCalledExactlyOnceWith({
    taskId,
    entryId: selected.entryId,
    part: "diff",
  });
  expect(browser.state.page.method).toBe("task/changeRead");
  const restored = press({ escape: true });
  expect(restored).toEqual(end);
  expect(browser.selected()?.entryId).toBe(selected.entryId);
  expect(changeList).toHaveBeenCalledExactlyOnceWith(params);

  expect(top.frame).toMatchSnapshot("top after PageUp");
  expect(restored.frame).toMatchSnapshot("end after PageDown and returning from detail");
});

it("keeps the selected file and scrolled list when Esc cancels an in-flight diff", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const response = changeListFixture();
  const selected = response.data[1];
  if (selected === undefined) throw new Error("Missing selected fixture entry");
  const pending = Promise.withResolvers<TaskChangeReadResponse>();
  const changeList = vi.fn(async () => response);
  const changeRead = vi.fn(() => pending.promise);
  const browser = new TaskChangeBrowser({ changeList, changeRead }, () => undefined);
  await browser.open({ method: "task/changeList", params });
  browser.handleKey("", key({ downArrow: true }));
  browser.handleKey("", key({ pageDown: true }), renderChanges(browser).viewport);
  expect(browser.state.scroll).toBeGreaterThan(0);
  expect(browser.selected()?.entryId).toBe(selected.entryId);
  const original = browser.state;
  const frame = renderChanges(browser);

  const reading = browser.enter("diff");
  expect(browser.state.phase).toBe("loading");
  browser.handleKey("", key({ escape: true }), frame.viewport);
  const cancelled = browser.state;
  pending.resolve(diffFixture(selected));
  await reading;

  expect(cancelled).toEqual(original);
  expect(browser.state).toEqual(original);
  expect(renderChanges(browser)).toEqual(frame);
  expect(changeList).toHaveBeenCalledExactlyOnceWith(params);
  expect(changeRead).toHaveBeenCalledExactlyOnceWith({
    taskId,
    entryId: selected.entryId,
    part: "diff",
  });
  process.stdout.write("File list after Esc (40x18):\n" + frame.frame + "\n");
});

it.each(["success", "failure"])(
  "keeps the new file selected after an old diff reply (%s)",
  async (outcome) => {
    vi.stubEnv("NO_COLOR", "1");
    const response = changeListFixture();
    const [first, second] = response.data;
    if (first === undefined || second === undefined) throw new Error("Two fixture files required");
    const pending = Promise.withResolvers<TaskChangeReadResponse>();
    const changeList = vi.fn(async () => response);
    const changeRead = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(diffFixture(second));
    const browser = new TaskChangeBrowser({ changeList, changeRead }, () => undefined);
    await browser.open({ method: "task/changeList", params });
    const original = browser.enter("diff");
    expect(browser.state.phase).toBe("loading");
    browser.handleKey("", key({ downArrow: true }));
    expect(browser.selected()?.entryId).toBe(second.entryId);
    const selectedFrame = renderChanges(browser);
    if (outcome === "success") pending.resolve(diffFixture(first));
    else pending.reject(new Error("This error belongs to the previous file"));
    await original;

    expect(browser.state.phase).toBe("ready");
    expect(browser.state.page.method).toBe("task/changeList");
    expect(browser.selected()?.entryId).toBe(second.entryId);
    expect(renderChanges(browser)).toEqual(selectedFrame);
    expect(selectedFrame.frame).not.toContain("正在读取原成果");
    if (outcome === "success")
      process.stdout.write("New file stays selected (40x18):\n" + selectedFrame.frame + "\n");
    await browser.enter("diff");
    expect(browser.state.page.method).toBe("task/changeRead");
    expect(browser.selected()?.entryId).toBe(second.entryId);
    browser.back();
    expect(renderChanges(browser)).toEqual(selectedFrame);
    expect(changeList).toHaveBeenCalledExactlyOnceWith(params);
    expect(changeRead.mock.calls).toEqual(
      [first, second].map((row) => [{ taskId, entryId: row.entryId, part: "diff" }]),
    );
    browser.close();
  },
);

it("explains why the selected file cannot be filtered by turn", async () => {
  const response = changeListFixture();
  const data = response.data.map((row) => ({
    ...row,
    identity: { ...row.identity, turnId: null },
  }));
  const changeList = vi.fn(async () => ({ ...response, data }));
  const browser = new TaskChangeBrowser({ changeList }, () => undefined);
  const listParams = { taskId, source: "writes" } as const;
  await browser.open({ method: "task/changeList", params: listParams });
  browser.handleKey("", key({ downArrow: true }));
  browser.handleKey("", key({ pageDown: true }), renderChanges(browser).viewport);
  const selected = browser.selected();
  const scroll = browser.state.scroll;
  browser.handleKey("t", key({}));
  expect(renderChanges(browser).frame).toContain("所选成果未记录轮次，无法按本轮筛选。");
  expect(browser.selected()).toBe(selected);
  expect(browser.state.scroll).toBe(scroll);
  expect(changeList).toHaveBeenCalledExactlyOnceWith(listParams);
  await browser.filter(undefined, "generation");
  expect(browser.state.scopeHint).toBeUndefined();
  expect(changeList).toHaveBeenLastCalledWith({ ...listParams, generation: 2 });
  browser.close();
});

it("filters the selected turn, expands to its generation, and restores all scopes", async () => {
  const response = changeListFixture();
  const entries = response.data.map((row, index) => ({
    ...row,
    identity: {
      ...row.identity,
      generation: index === 1 ? params.generation + 1 : params.generation,
      turnId: index === 2 ? "another-turn" : params.turnId,
    },
  }));
  const initial = { taskId, source: params.source, limit: 3 } as const;
  const changeList = vi.fn(async ({ generation, turnId }: TaskChangeListParams) => ({
    ...response,
    data: entries.filter(
      (entry) =>
        (generation === undefined || entry.identity.generation === generation) &&
        (turnId === undefined || entry.identity.turnId === turnId),
    ),
  }));
  const browser = new TaskChangeBrowser({ changeList }, () => undefined);
  await browser.open({ method: "task/changeList", params: initial });
  expect(browser.selected()?.entryId).toBe(entries[0]?.entryId);

  await browser.filter(undefined, "turn");
  const turn = browser.state.page;
  await browser.filter(undefined, "generation");
  const generation = browser.state.page;
  await browser.filter(undefined, "all");
  const all = browser.state.page;

  expect(changeList.mock.calls).toEqual([
    [initial],
    [{ ...initial, generation: params.generation, turnId: params.turnId }],
    [{ ...initial, generation: params.generation }],
    [initial],
  ]);
  expect(turn).toMatchObject({ method: "task/changeList", result: { data: [entries[0]] } });
  expect(generation).toMatchObject({
    method: "task/changeList",
    result: { data: [entries[0], entries[2]] },
  });
  expect(all).toMatchObject({ method: "task/changeList", result: { data: entries } });
});

it("distinguishes an unavailable page total from confirmed zero text lines", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const base: TaskChangeEntry = {
    entryId: "b98f1f91-3dfd-4aad-91cf-1b9ddbdf4140",
    identity: {
      taskId,
      rootTaskId: taskId,
      agentId: "ant-fixture",
      generation: params.generation,
      turnId: params.turnId,
      callId: null,
      actionId: null,
      workspaceRoot: "fixture",
    },
    source: params.source,
    path: "file.txt",
    operation: "modify",
    state: "confirmed",
    createdAt: 1,
    before: null,
    after: null,
    stats: { kind: "text", added: 0, deleted: 0, algorithm: "equal" },
    continuity: "first",
  };
  const frame = async (data: TaskChangeEntry[]): Promise<string> => {
    const changeList = async (): Promise<TaskChangeListResponse> => ({
      status: "found",
      taskId,
      rootTaskId: taskId,
      data,
      prefix: null,
      journal: null,
      coverage: "file-tools-only",
      notice: "文件工具范围",
    });
    const browser = new TaskChangeBrowser({ changeList }, () => undefined);
    await browser.open({ method: "task/changeList", params });
    browser.handleKey("", key({ pageUp: true }), renderChanges(browser).viewport);
    return renderChanges(browser).frame;
  };
  const unavailable = await frame([
    { ...base, path: "file.bin", stats: { kind: "binary", reason: "无文本行数" } },
    {
      ...base,
      entryId: "b98f1f91-3dfd-4aad-91cf-1b9ddbdf4141",
      path: "unknown.txt",
      stats: { kind: "unknown", reason: "正文未确认" },
    },
    { ...base, entryId: "b98f1f91-3dfd-4aad-91cf-1b9ddbdf4142", state: "prepared" },
    {
      ...base,
      entryId: "b98f1f91-3dfd-4aad-91cf-1b9ddbdf4143",
      supersededBy: "b98f1f91-3dfd-4aad-91cf-1b9ddbdf4144",
    },
  ]);
  const zero = await frame([base]);
  const totals = [unavailable, zero].map(
    (rendered) =>
      rendered
        .split("\n")
        .find((line) => line.startsWith("本页"))
        ?.split("（")[0],
  );
  expect(totals).toMatchInlineSnapshot(`
    [
      "本页 4 条 · 无可汇总的已确认文本行数",
      "本页 1 条 · 已确认文本 +0 / -0 行",
    ]
  `);
});
