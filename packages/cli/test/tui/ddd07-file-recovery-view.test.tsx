import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";

import { applyTuiEvent } from "../../src/tui/messages.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

it("renders the file publication recovery preview in the TUI", () => {
  vi.stubEnv("NO_COLOR", "1");
  const stage = ".01234567-89ab-4cde-8f01-23456789abcd.tmp";
  // Wire-preview substitute: production failure and daemon transport are not exercised here.
  // This fixture performs no file, process, network, or cleanup operations.
  const preview = [
    "文件发布结果未确认，请勿自动重试。",
    `原暂存名（位置未知）：${JSON.stringify(stage)}`,
    "完整历史保存未确认，请保留当前提示。",
    "…（+4 行）",
  ].join("\n");
  let messages = applyTuiEvent([], {
    kind: "tool-start",
    turnId: "file-recovery-turn",
    tool: "write_file",
    summary: "src/example.ts",
  });
  messages = applyTuiEvent(messages, {
    kind: "tool-end",
    turnId: "file-recovery-turn",
    tool: "write_file",
    preview,
    isError: true,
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
  expect(frame).toContain(stage);
  expect(frame).toContain("原暂存名（位置未知）");
  expect(frame).toContain("完整历史保存未确认");
  expect(frame).toMatchSnapshot();
});

it("renders patch staging recovery when history is unconfirmed", () => {
  vi.stubEnv("NO_COLOR", "1");
  const target = "src/example.ts";
  const stage = ".01234567-89ab-4cde-8f01-23456789abcd.patch-staging";
  // Transport preview substitute; this exercises TUI projection and rendering only.
  const preview = [
    "历史保存未确认。",
    `补丁暂存关闭未确认；目标：${JSON.stringify(target)}`,
    `原暂存名（位置未知）：${JSON.stringify(stage)}`,
    "…（+4 行）",
  ].join("\n");
  let messages = applyTuiEvent([], {
    kind: "tool-start",
    turnId: "patch-recovery-turn",
    tool: "apply_patch",
  });
  messages = applyTuiEvent(messages, {
    kind: "tool-end",
    turnId: "patch-recovery-turn",
    tool: "apply_patch",
    preview,
    isError: true,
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
  expect(frame).toContain("历史保存未确认");
  expect(frame).toContain(`目标：${JSON.stringify(target)}`);
  expect(frame).toContain("原暂存名（位置未知）");
  expect(frame).toContain(stage);
  expect(frame).toMatchSnapshot();
});

it("renders the retained hard-link warning for a published patch", () => {
  vi.stubEnv("NO_COLOR", "1");
  const stage = ".01234567-89ab-4cde-8f01-23456789abcd.patch-staging";
  // Transport preview is a substitute; the production TUI layout and Ink renderer are real.
  const preview = [
    "补丁已完整应用。",
    "发布时暂存与目标为硬链接；删除目标不会删除暂存，数据可能仍保留。暂存不是独立备份。",
    `暂存名（目标同目录）：${JSON.stringify(stage)}；完整清单见操作详情。`,
    "…（+4 行）",
  ].join("\n");
  let messages = applyTuiEvent([], {
    kind: "tool-start",
    turnId: "patch-retained-link-turn",
    tool: "apply_patch",
  });
  messages = applyTuiEvent(messages, {
    kind: "tool-end",
    turnId: "patch-retained-link-turn",
    tool: "apply_patch",
    preview,
    isError: false,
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
  expect(frame).toContain("暂存与目标为硬链接");
  expect(frame).toContain(stage);
  expect(frame).toMatchInlineSnapshot(`
    "码蚁 / codant · 工作区 fixture
    模型接入尚未开放
    最近探测成功 · /status
         ##  #   ##         ##   #  ##          #   #  #           #  #   #

                                          #               #
                                          #               #
                           ####  ###   ####  ###  ####  #####
                          #     #   # #   #     # #   #   #
                          #     #   # #   #  #### #   #   #
                          #     #   # #   # #   # #   #   # #
                           ####  ###   ####  #### #   #    #

    + [工具] apply_patch
      补丁已完整应用。
      发布时暂存与目标为硬链接；删除目标不会删除暂存，数据可能仍保留。暂存不是独立
      备份。
      暂存名（目标同目录）：".01234567-89ab-4cde-8f01-23456789abcd.patch-staging"；
      完整清单见操作详情。
      …（+4 行）
    ───────────────────────────────────────────────────────────────────────────────
    > 输入任务草稿或 /help
    Ctrl+N 换行 · Ctrl+G 帮助 · /mode 权限 · Ctrl+P 粘贴模式 · Ctrl+R 探测"
  `);
});

it("renders a published-file recovery warning when the staging location is unknown", () => {
  vi.stubEnv("NO_COLOR", "1");
  const stage = ".01234567-89ab-4cde-8f01-23456789abcd.patch-staging";
  // The transport preview is substituted; Ink renders the actual 80×24 TUI.
  const preview = [
    "文件已写入，但后续验证未完成。",
    "发布时暂存与目标为硬链接；删除目标后数据可能仍保留。暂存不是独立备份。",
    `原暂存名（位置未知）：${JSON.stringify(stage)}`,
    "完整恢复信息如已保存，可在原会话或任务历史查看。",
  ].join("\n");
  let messages = applyTuiEvent([], {
    kind: "tool-start",
    turnId: "published-file-recovery-turn",
    tool: "write_file",
  });
  messages = applyTuiEvent(messages, {
    kind: "tool-end",
    turnId: "published-file-recovery-turn",
    tool: "write_file",
    preview,
    isError: true,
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
  expect(frame).toContain("暂存与目标为硬链接");
  expect(frame).toContain("原暂存名（位置未知）");
  expect(frame).toContain(stage);
  expect(frame).toMatchSnapshot();
});
