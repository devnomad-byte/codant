import { createElement } from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ScreenProps } from "../../src/tui/view.js";

function screen(columns: number, rows: number): ScreenProps {
  return {
    layout: computeLayout({ columns, rows, hasMessages: true }),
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
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
    daemon: {
      status: "connected",
      model: "glm",
      sessionId: "session",
      permissionMode: "full",
      busy: true,
      phase: "正在思考",
      elapsedMs: 1000,
      reconnectAttempt: 0,
      contextRatio: undefined,
      permissions: {
        version: 1,
        sessionId: "session",
        sessionMode: "full",
        state: "active",
        identity: { sessionId: "session", taskId: "task", agentId: "worker", generation: 1 },
        ceiling: "confirm",
        effective: "plan",
      },
    },
  };
}

it.each([
  [80, 24],
  [24, 14],
])("renders session and original-turn modes at %i columns", (columns, rows) => {
  const model = fitScreenModel(screen(columns, rows));
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), { columns });
  expect(frame).toContain("会话模式 full");
  expect(frame.replaceAll("\n", "")).toContain("轮次上限 confirm");
  expect(frame.replaceAll("\n", "")).toContain("最近确认有效 plan");
  expect(frame).toMatchSnapshot();
});

it("marks the current turn unconfirmed in a narrow window with a long model name", () => {
  const props = screen(24, 14);
  if (!props.daemon) throw new Error("missing fixture daemon");
  const { permissions, ...daemon } = props.daemon;
  void permissions;
  const model = fitScreenModel({
    ...props,
    daemon: { ...daemon, model: "bigmodel/glm-5.3-flash" },
  });
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 24,
  });
  expect(frame.replaceAll("\n", "")).toContain("当前轮次权限：未确认");
  expect(frame.replaceAll("\n", "")).toContain("会话模式 full（未实时确认）");
});

it("keeps the status entry visible at the minimum supported terminal height", () => {
  const model = fitScreenModel(screen(24, 10));
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 24,
  });
  expect(frame).toContain("权限：/status");
  expect(frame.split("\n").length).toBeLessThanOrEqual(9);
  const status = fitScreenModel({ ...screen(24, 10), statusOpen: true });
  const details = renderToString(createElement(TuiView, { model: status, accent: undefined }), {
    columns: 24,
  }).replaceAll("\n", "");
  expect(details).toContain("会话模式 full");
  expect(details).toContain("轮次上限 confirm");
  expect(details).toContain("最近确认有效 plan");
});
