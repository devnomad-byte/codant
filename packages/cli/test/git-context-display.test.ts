import { expect, it } from "vitest";
import { GIT_CONTEXT_UNAVAILABLE_SUMMARY } from "@codant/api/protocol";
import { TaskLiveHistory } from "../src/tui/task-live-history.js";

it("keeps unconfirmed and legacy task search outcomes distinct from completed and failed", () => {
  const current = new TaskLiveHistory("task", true);
  const common = { sessionId: "task", turnId: "task-1", at: 1 };
  current.receive({ ...common, seq: 1, type: "search/started", query: "q" });
  current.receive({ ...common, seq: 2, type: "search/completed", query: "q" });
  current.receive({
    ...common,
    seq: 3,
    type: "search/completed",
    query: "q",
    searchStatus: "failed",
  });
  current.receive({ ...common, seq: 4, type: "search/completed", query: "q", searchStatus: "ok" });
  expect(current.rows.map((row) => row.text)).toEqual([
    "搜索：q 进行中",
    "搜索：q 状态未确认",
    "搜索：q 失败",
    "搜索：q 完成",
  ]);
  const legacy = new TaskLiveHistory("task");
  legacy.receive({
    ...common,
    seq: 1,
    type: "search/completed",
    query: "q",
    searchStatus: "failed",
  });
  expect(legacy.rows[0]?.text).toBe("搜索：q 失败或状态未确认（旧版后台）");
});

it("shows the Git notice and an unconfirmed task outcome without claiming failure", () => {
  const history = new TaskLiveHistory("task");
  const common = { sessionId: "task", turnId: "task-1", at: 1 };
  expect(
    history.receive({
      ...common,
      seq: 1,
      type: "model/started",
      summary: GIT_CONTEXT_UNAVAILABLE_SUMMARY,
    }),
  ).toBe(true);
  expect(history.rows[0]?.text).toBe(`模型步骤开始\n${GIT_CONTEXT_UNAVAILABLE_SUMMARY}`);
  expect(
    history.receive({
      ...common,
      seq: 2,
      type: "tool/started",
      tool: "read_file",
      summary: "src/a.ts",
    }),
  ).toBe(true);
  expect(history.rows[1]?.text).toBe("工具步骤开始：read_file\nsrc/a.ts");
  expect(
    history.receive({
      ...common,
      seq: 3,
      type: "turn/failed",
      error: "本轮未完成；任务当前状态请查询。",
    }),
  ).toBe(true);
  expect(history.rows[2]?.text).toBe("本轮未完成；任务当前状态请查询。");
});
