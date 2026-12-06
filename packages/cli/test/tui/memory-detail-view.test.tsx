import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { memoryUsageText } from "../../src/memory-usage.js";
import { appendMessage } from "../../src/tui/messages.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

it("renders the local memory failure lookup in the real TUI message view", () => {
  vi.stubEnv("NO_COLOR", "1");
  const runId = "12345678-1234-4234-9234-123456789abc";
  const text = memoryUsageText(
    { coverage: "since-enabled", highwater: 0, data: [] },
    { runId },
    true,
  );
  const messages = appendMessage([], text);
  const props: ScreenProps = {
    layout: computeLayout({ columns: 100, rows: 24, hasMessages: true }),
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
    {
      columns: 100,
    },
  );
  expect(frame).toContain("在本机系统终端查看结束详情：codant logs memory --run");
  expect(frame).toContain(runId);
  expect(frame).toMatchSnapshot();
});
