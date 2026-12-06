import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";

import { computeLayout } from "../../src/tui/layout.js";
import { appendMessage, applyTuiEvent } from "../../src/tui/messages.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

const identity = {
  instanceId: "daemon",
  sessionId: "session",
  submissionId: "submission",
  taskId: "task",
  turnId: "turn",
  generation: 1,
  recordId: "record",
  imageCount: 1,
  fileCount: 0,
};

it("inserts a late input ahead of the real turn and renders its original text", () => {
  vi.stubEnv("NO_COLOR", "1");
  let messages = applyTuiEvent([], {
    kind: "assistant-final",
    turnId: "turn",
    text: "SDK_ACK_9F2A",
  });
  messages = applyTuiEvent(messages, { kind: "user-input-start", identity });
  expect(messages[0]?.copySource?.completeness).toBe("preview");
  messages = applyTuiEvent(messages, {
    kind: "user-input-content",
    recordId: "record",
    text: "SDK_SOURCE_9F2A",
  });
  messages = appendMessage(messages, "later", "assistant");
  expect(new Set(messages.map((item) => item.id)).size).toBe(messages.length);
  expect(messages[0]?.copySource).toEqual({ text: "SDK_SOURCE_9F2A", completeness: "complete" });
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
  expect(
    frame
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("SDK_")),
  ).toMatchInlineSnapshot(`
      [
        "> SDK_SOURCE_9F2A",
        "SDK_ACK_9F2A",
      ]
    `);
  expect(frame).toContain("图片 1");
});

it("merges a local original by submission and moves it before a late turn", () => {
  let messages = applyTuiEvent([], { kind: "tool-start", turnId: "turn", tool: "read_file" });
  messages = appendMessage(messages, "local text", "user", {
    userInputLocal: true,
    userInputIdentity: { instanceId: "daemon", sessionId: "session", submissionId: "submission" },
  });
  messages = applyTuiEvent(messages, { kind: "user-input-start", identity });
  messages = applyTuiEvent(messages, {
    kind: "user-input-content",
    recordId: "record",
    text: "remote text",
  });
  expect(messages.map((item) => item.kind)).toEqual(["user", "tool"]);
  expect(messages[0]?.text).toBe("local text");
  expect(messages.filter((item) => item.kind === "user")).toHaveLength(1);
});

it("does not merge different submissions or make an unavailable preview copyable", () => {
  let messages = applyTuiEvent([], { kind: "user-input-start", identity });
  messages = applyTuiEvent(messages, {
    kind: "user-input-content",
    recordId: "record",
    text: "same",
  });
  messages = applyTuiEvent(messages, {
    kind: "user-input-start",
    identity: {
      ...identity,
      recordId: "second",
      taskId: "task-2",
      turnId: "turn-2",
      submissionId: "submission-2",
    },
    recovered: true,
  });
  messages = applyTuiEvent(messages, {
    kind: "user-input-content",
    recordId: "second",
    reason: "budget",
  });
  expect(messages.filter((item) => item.kind === "user")).toHaveLength(2);
  expect(messages[1]?.copySource?.completeness).toBe("preview");
  expect(messages[1]?.text).toContain("正文较长");
  const conflict = applyTuiEvent(messages, {
    kind: "user-input-start",
    identity: { ...identity, taskId: "different" },
  });
  expect(conflict.at(-1)?.text).toContain("身份冲突");
});
