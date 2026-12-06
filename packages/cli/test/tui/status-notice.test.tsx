import { createElement } from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { computeLayout } from "../../src/tui/layout.js";
import { probeLine } from "../../src/tui/status-view.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

function propsFor(columns: number): ScreenProps {
  return {
    layout: computeLayout({ columns, rows: 24, hasMessages: false }),
    ascii: false,
    accent: undefined,
    brandFrame: 0,
    cwd: "D:/fixture",
    version: "fixture",
    probe: { status: "fail" },
    daemon: {
      status: "disconnected",
      model: undefined,
      sessionId: undefined,
      permissionMode: "confirm",
      busy: false,
      phase: undefined,
      contextRatio: undefined,
      reconnectAttempt: 0,
      elapsedMs: 0,
    },
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "草稿保留" }],
    cursorVisual: { row: 0, column: 8 },
    approval: undefined,
    mentionPanel: undefined,
    pasteMode: false,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: true,
    contextOpen: false,
    compactCount: undefined,
    contextData: undefined,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
  };
}

function frame(props: ScreenProps, columns: number): string {
  return renderToString(
    createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
    {
      columns,
    },
  );
}

it.each([80, 40])("DDD02 status probe failure is actionable at %i columns", (columns) => {
  const props = propsFor(columns);
  const output = frame(props, columns);
  expect(output).toMatchSnapshot();
  expect(output).toContain("与 daemon 的连接已断开");
  expect(output).toContain("Ctrl+R 重新探测");
  expect(output).toContain("codant logs list --offline");
  expect(output).toContain("草稿保留");
  expect(output).not.toContain("codant serve");

  expect(probeLine(props.probe)).toBe("无法确认服务状态 · Ctrl+R 重新探测");

  const mismatch = frame({ ...props, probe: { status: "fail", versionMismatch: true } }, columns);
  expect(mismatch.replace(/\n/gu, "")).toContain("协议版本不一致，请核对 CLI 与 daemon 版本");
  expect(mismatch).not.toContain("codant serve");
});

it.each([40, 80])("DDD02 ASCII status offers a copyable diagnostic at %i columns", (columns) => {
  const props = { ...propsFor(columns), ascii: true };
  const output = frame(props, columns);
  expect(output).toMatchSnapshot();
  expect(output.split("\n")).toContain("codant logs list --offline");
  expect(output).toContain("Ctrl+R to recheck");
  expect(output).toContain("草稿保留");
  expect(output).not.toContain("codant serve");

  const mismatch = frame({ ...props, probe: { status: "fail", versionMismatch: true } }, columns);
  expect(mismatch).toContain("Check the CLI and daemon versions.");
  expect(mismatch).not.toContain("codant logs list");
});
