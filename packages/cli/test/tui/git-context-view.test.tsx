import { createElement } from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { GIT_CONTEXT_UNAVAILABLE_SUMMARY } from "@codant/api/protocol";
import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { draftTextWidth, fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ScreenProps } from "../../src/tui/view.js";

it("renders the Git context notice in the 80 by 24 terminal", () => {
  const layout = computeLayout({ columns: 80, rows: 24, hasMessages: true });
  const composer = new Composer("");
  const width = draftTextWidth(layout.usableColumns);
  const props: ScreenProps = {
    layout,
    ascii: false,
    accent: undefined,
    brandFrame: 0,
    cwd: "D:\\workspace",
    version: "fixture",
    probe: { status: "probing" },
    daemon: {
      status: "connected",
      model: "glm-5.3-flash",
      sessionId: "fixture-session",
      permissionMode: "confirm",
      busy: true,
      phase: "正在思考…",
      contextRatio: undefined,
      reconnectAttempt: 0,
      elapsedMs: 1_000,
    },
    messages: [{ id: 1, text: GIT_CONTEXT_UNAVAILABLE_SUMMARY, at: new Date(0) }],
    messageScroll: 0,
    draftLines: composer.visualLines(width).map((line) => ({ text: line.clusters.join("") })),
    cursorVisual: composer.cursorVisual(width),
    pasteMode: false,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
    mentionPanel: undefined,
    contextOpen: false,
    compactCount: undefined,
    contextData: undefined,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
  };
  const model = fitScreenModel(props);
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 80,
  });
  expect(frame).toContain("本次未取得 Git 状态");
  expect(frame).toMatchInlineSnapshot(`
    "码蚁 / codant · 工作区 D:\\workspace
    glm-5.3-flash · confirm · fixture-session
    ◐ 正在思考… · 1s · Ctrl+C 退出客户端
         ▄    ▄   ▄          ▄   ▄  ▄           ▄  ▄   ▄          ▄   ▄    ▄
      ▀▄  ▀█    █▀▄▄▄    ▀▄   █    █ ▄▄▄    ▀▄   █    █ ▄▄▄    ▀▄  ▀█    █▀▄▄▄
       ████▄████▄█████▄   ████▄████▄█████▄   ████▄████▄█████▄   ████▄████▄█████▄
      ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀
         ▀▀  █   ▀▀         ▀▀   █  ▀▀          ▀   █  ▀           ▀  █   ▀

                                          █               █
                                          █               █
                           ████  ███   ████  ███  ████  █████
                          █     █   █ █   █     █ █   █   █
                          █     █   █ █   █  ████ █   █   █
                          █     █   █ █   █ █   █ █   █   █ █
                           ████  ███   ████  ████ █   █    █

    · 本次未取得 Git 状态，不能据此判断工作区是否干净。


    ───────────────────────────────────────────────────────────────────────────────
    > 输入任务草稿或 /help
    Ctrl+N 换行 · Ctrl+G 帮助 · /mode 权限 · Ctrl+P 粘贴模式 · Ctrl+R 探测"
  `);
});
