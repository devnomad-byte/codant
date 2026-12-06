import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { applyTuiEvent } from "../../src/tui/messages.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

it("DDD04 approval abort wording renders the retained failure through the existing TUI message view", () => {
  vi.stubEnv("NO_COLOR", "1");
  // Explicit transport-event substitute for the separately tested Worker error.
  // This case proves real message projection/Ink rendering, not daemon transport.
  const messages = applyTuiEvent([], {
    kind: "turn-failed",
    turnId: "abort-turn",
    text: "审批已中止（Abort，来源未确认）",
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
  const model = fitScreenModel(props);
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 80,
  });
  expect(frame).toContain("轮次失败：审批已中止（Abort，来源未确认）");
  expect(frame).not.toContain("用户中止");
  expect(frame.split("\n")).toHaveLength(23);
  expect(frame).toMatchSnapshot();
});
