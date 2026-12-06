import { createElement } from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";

import { applyTuiEvent } from "../../src/tui/messages.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

it("renders an unconfirmed search as a neutral actual TUI row", () => {
  const messages = applyTuiEvent([], {
    kind: "search-complete",
    turnId: "t1",
    query: "fixture",
    error: "远端可能仍在处理，请勿自动重试。",
  });
  const props: ScreenProps = {
    layout: computeLayout({ columns: 80, rows: 24, hasMessages: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages,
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
  };
  const frame = renderToString(
    createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
    { columns: 80 },
  );
  expect(frame).toContain("状态未确认");
  expect(frame).not.toContain("搜索：fixture · 失败");
  expect(frame).toMatchSnapshot();
});
