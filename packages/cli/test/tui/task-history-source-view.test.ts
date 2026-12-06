import { createElement } from "react";
import { renderToString, Text } from "ink";
import { expect, it, vi } from "vitest";
import { createTaskHistoryClient } from "@codant/api/task-history-client";
import { parseTaskHistoryArgs } from "../../src/task-history-args.js";
import {
  TaskHistoryBrowser,
  type TaskHistoryBrowserState,
  type TaskHistoryTransport,
} from "../../src/tui/task-history-browser.js";
import { taskHistoryOverlay } from "../../src/tui/task-history-view.js";

const prefix = {
  source: "task-store-journal" as const,
  version: 1 as const,
  throughSeq: 3,
  fingerprint: "a".repeat(64),
};
function page(cursor?: string) {
  return {
    status: "found" as const,
    ...prefix,
    taskId: "task-1",
    rootTaskId: "root-1",
    history: {
      state: "readable" as const,
      taskId: "task-1",
      rootTaskId: "root-1",
      source: "raw" as const,
      capturedBytes: 100,
      data: [],
      progress: { readBytes: 100, totalBytes: 100 },
      complete: cursor !== undefined,
      ...(cursor === undefined ? { nextCursor: "legacy-cursor" } : {}),
    },
  };
}

it("pins old-service fallback for the following task history pages", async () => {
  const call = vi.fn(async (_method: string, params: Record<string, unknown>) => {
    if (params.includeSearchSources === true)
      throw Object.assign(new Error("unsupported"), { code: -32602 });
    return page(typeof params.cursor === "string" ? params.cursor : undefined);
  });
  const client = createTaskHistoryClient({ call, supported: true, isCurrent: () => true });
  const browser = new TaskHistoryBrowser({ history: (params) => client.history(params) }, () => {});
  await browser.open({ method: "task/history", params: { taskId: "task-1" } });
  expect(browser.state.page.method === "task/history" && browser.state.page.sourceMode).toBe(
    "legacy",
  );
  await browser.next();
  expect(call.mock.calls.map((row) => row[1])).toEqual([
    { taskId: "task-1", includeSearchSources: true },
    { taskId: "task-1" },
    { taskId: "task-1", cursor: "legacy-cursor" },
  ]);
  expect(taskHistoryOverlay(browser.state, 80, 30).lines.join("\n")).toContain(
    "当前服务未提供搜索来源详情，不代表原记录没有来源。",
  );
  await browser.close();
});

it("keeps source mode on the next page when the server supports it", async () => {
  const call = vi.fn(async (_method: string, params: Record<string, unknown>) => ({
    ...page(typeof params.cursor === "string" ? params.cursor : undefined),
    sourceDetails: true,
  }));
  const client = createTaskHistoryClient({ call, supported: true, isCurrent: () => true });
  const browser = new TaskHistoryBrowser({ history: (params) => client.history(params) }, () => {});
  await browser.open({ method: "task/history", params: { taskId: "task-1" } });
  await browser.next();
  expect(call.mock.calls.map((row) => row[1])).toEqual([
    { taskId: "task-1", includeSearchSources: true },
    { taskId: "task-1", includeSearchSources: true, cursor: "legacy-cursor" },
  ]);
  expect(browser.state.page.method === "task/history" && browser.state.page.sourceMode).toBe(
    "available",
  );
  await browser.close();
});

it.each([true, false])(
  "keeps an in-flight history page while another panel is open (finishes while hidden: %s)",
  async (finishesWhileHidden) => {
    const last = page("last");
    const finished = {
      ...last,
      history: {
        ...last.history,
        data: [
          {
            kind: "tool" as const,
            field: "content",
            lineOffset: 20,
            textOffset: 0,
            text: "原工具输出已读回",
            end: true,
          },
        ],
      },
    };
    const pending = Promise.withResolvers<typeof finished>();
    const history = vi.fn().mockResolvedValueOnce(page()).mockReturnValueOnce(pending.promise);
    const browser = new TaskHistoryBrowser({ history }, () => {});
    const initial = { method: "task/history", params: { taskId: "task-1" } } as const;
    await browser.open(initial);
    const reading = browser.enter({ ...initial, params: { ...initial.params, kind: "tool" } });
    await browser.suspend();
    expect(browser.state.open).toBe(false);
    if (finishesWhileHidden) {
      pending.resolve(finished);
      await reading;
      expect(browser.state.open).toBe(false);
    }
    await browser.resume();
    if (!finishesWhileHidden) {
      pending.resolve(finished);
      await reading;
    }
    const lines = taskHistoryOverlay(browser.state, 80, 30).lines;
    const rendered = renderToString(createElement(Text, null, lines.join("\n")), { columns: 80 });
    expect(browser.state.phase, rendered).toBe("ready");
    expect(rendered).toMatchInlineSnapshot(`
      "蚁群 · 历史浏览
      任务：task-1
      执行历史 · tool · raw
      n/p 分页 · f 文件成果 · k 分类 · t 实时/已存 · m 通信 · e 原事实 · s 概览
      任务状态来源：TaskStore · 水位 3（与正文分别捕获）
      来源：raw · 捕获 100 字节 · readable
      已扫描 100/100 字节
      当前服务未提供搜索来源详情，不代表原记录没有来源。

      tool · 原字节位置 20 · content @0
      原工具输出已读回
      已到捕获来源末页 · r 读取最新来源
      原JSONL及压缩来源长期保留，浏览不会重放任务。"
    `);
    expect(history).toHaveBeenCalledTimes(2);
    await browser.back();
    expect(browser.state.open).toBe(true);
    expect(browser.state.page.params).toEqual(initial.params);
    await browser.close();
  },
);

it("ignores a retired observation but marks a real disconnect while history is hidden", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const history = vi.fn().mockResolvedValueOnce(page()).mockReturnValueOnce(pending.promise);
  const disconnects: (() => void)[] = [];
  const planSource: NonNullable<TaskHistoryTransport["planSource"]> = () => ({
    supported: true,
    current: () => true,
    read: async () => {
      throw new Error("Unexpected plan read");
    },
    observe: async (_event, disconnected) => {
      disconnects.push(disconnected);
      return true;
    },
    close: async () => {},
  });
  const browser = new TaskHistoryBrowser({ history, planSource }, () => {});
  await browser.open({ method: "task/history", params: { taskId: "task-1" } });
  const reading = browser.next();
  await browser.suspend();
  const retired = disconnects[0];
  if (retired === undefined) throw new Error("Missing original observation");
  retired();
  expect(browser.state.phase).toBe("loading");
  browser.disconnected();
  pending.resolve(page("late"));
  await reading;
  await browser.resume();
  expect(browser.state.phase).toBe("disconnected");
  expect(browser.state.page.params).toEqual({ taskId: "task-1" });
  expect(history).toHaveBeenCalledTimes(2);
  await browser.close();
});

it("Esc restores the original catalog while a task history entry is loading", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const history = vi.fn(() => pending.promise);
  const catalog = vi.fn(async () => ({
    ...prefix,
    status: "found" as const,
    complete: true,
    data: ["task-other", "task-1"].map((id) => ({
      id,
      rootTaskId: "root-1",
      titlePreview: id === "task-1" ? "原选中任务" : "其他任务",
      status: "completed" as const,
      createdAt: 1,
      updatedAt: 2,
      logicalTaskId: id,
      attempt: 0,
      live: { source: "cold-unknown" as const, observedAt: 2, owned: false },
    })),
  }));
  const browser = new TaskHistoryBrowser({ catalog, history }, () => {});
  await browser.open();
  browser.handleKey("", { downArrow: true } as Parameters<typeof browser.handleKey>[1]);
  browser.handleKey("", { return: true } as Parameters<typeof browser.handleKey>[1]);
  expect(browser.state.phase).toBe("loading");
  expect(browser.state.page.method).toBe("task/history");
  browser.handleKey("", { escape: true } as Parameters<typeof browser.handleKey>[1]);
  expect(browser.state.open).toBe(true);
  expect(browser.state.page.method).toBe("task/catalog");
  expect(browser.selectedTask()).toBe("task-1");
  expect(browser.state.phase).toBe("ready");
  const lines = taskHistoryOverlay(browser.state, 80, 30).lines;
  const rendered = renderToString(createElement(Text, null, lines.join("\n")), { columns: 80 });
  expect(rendered).toContain("原选中任务");
  expect(rendered).toMatchInlineSnapshot(`
    "蚁群 · 历史浏览
    蚁群历史 · 原持久任务目录
    Enter 步骤正文 · f 文件成果 · c 子任务树 · s 概览 · Esc 返回
    筛选：/ants history --status completed --query 关键词
    范围：全部根任务 · 状态 全部 · 关键词 无
    来源：TaskStore · 固定水位 3
      completed · 其他任务
      task-other
      父 根任务 · 尝试 0
    ▸ completed · 原选中任务
      task-1
      父 根任务 · 尝试 0
    目录已到末页
    历史长期保留；查看不会重新执行任务。"
  `);
  pending.resolve(page("late"));
  await pending.promise;
  expect(browser.state.page.method).toBe("task/catalog");
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledTimes(1);
  await browser.close();
});

it.each(["Esc", "读取失败"])(
  "%s after refreshing a pending filter preserves the same live task observation",
  async (outcome) => {
    const opened = Promise.withResolvers<ReturnType<typeof page>>();
    const refreshed = Promise.withResolvers<ReturnType<typeof page>>();
    const history = vi
      .fn()
      .mockResolvedValueOnce(page())
      .mockReturnValueOnce(opened.promise)
      .mockReturnValueOnce(refreshed.promise);
    const close = vi.fn(async () => {});
    const source = vi.fn(() => ({
      supported: true,
      current: () => true,
      read: async () => {
        throw new Error("Unexpected plan read");
      },
      observe: async () => true,
      close,
    }));
    const browser = new TaskHistoryBrowser({ history, planSource: source }, () => {});
    const original = { method: "task/history", params: { taskId: "task-1" } } as const;
    await browser.open(original);
    await vi.waitFor(() => expect(browser.state.observing).toBe(true));
    browser.handleKey("t", {} as Parameters<typeof browser.handleKey>[1]);
    const first = browser.enter({ ...original, params: { ...original.params, kind: "tool" } });
    const retry = browser.refresh();
    if (outcome === "Esc") {
      await browser.back();
      refreshed.resolve(page("retired refresh"));
    } else {
      refreshed.reject(new Error(outcome));
    }
    opened.resolve(page("retired entry"));
    await Promise.all([first, retry]);
    expect(browser.state).toMatchObject({
      open: true,
      page: { params: original.params },
      phase: outcome === "Esc" ? "ready" : "failed",
      error: outcome === "Esc" ? undefined : outcome,
      liveMode: true,
      observing: true,
    });
    expect(source).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    await browser.close();
  },
);

it("renders a system source as unconfirmed and keeps the CLI source cursor explicit", () => {
  expect(parseTaskHistoryArgs(["task-1", "--sources", "--cursor", "opaque"])).toEqual({
    method: "task/history",
    params: { taskId: "task-1", includeSearchSources: true, cursor: "opaque" },
  });
  const saved = page();
  const state = {
    open: true,
    phase: "ready",
    selection: 0,
    scroll: 0,
    viewSelection: 0,
    live: [],
    liveOmitted: false,
    liveMode: false,
    observing: false,
    page: {
      method: "task/history",
      params: { taskId: "task-1", includeSearchSources: true },
      sourceMode: "available",
      result: {
        ...saved,
        sourceDetails: true,
        history: {
          ...saved.history,
          data: [
            {
              kind: "message",
              role: "system",
              lineOffset: 10,
              recordId: "record-1",
              field: "zhipuSource.state",
              textOffset: 0,
              text: "unconfirmed",
              end: true,
            },
          ],
        },
      },
    },
  } as TaskHistoryBrowserState;
  const lines = taskHistoryOverlay(state, 80, 30).lines;
  const rendered = renderToString(createElement(Text, null, lines.join("\n")), { columns: 80 });
  expect(rendered).toContain("来源仅为保存的观察，不证明已检索或网页内容真实。");
  expect(rendered).toContain("系统失败或未确认记录");
  expect(rendered).toContain("来源未确认");
  expect(rendered).toMatchSnapshot();
  const item =
    state.page.method === "task/history" && state.page.result?.status === "found"
      ? state.page.result.history.data[0]
      : undefined;
  if (!item) throw new Error("missing source fragment");
  item.valid = false;
  expect(taskHistoryOverlay(state, 80, 30).lines.join("\n")).toContain("来源观察不完整或未确认");
});
