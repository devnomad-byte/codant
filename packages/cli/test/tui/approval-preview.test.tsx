import { createElement } from "react";
import { renderToString } from "ink";
import stringWidth from "string-width";
import { expect, it } from "vitest";

import { computeLayout } from "../../src/tui/layout.js";
import { handleApprovalKey, STALE_APPROVAL_WARNING } from "../../src/tui/approval.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ScreenProps } from "../../src/tui/view.js";

function props(columns = 80, rows = 24): ScreenProps {
  return {
    layout: computeLayout({ columns, rows, hasMessages: false }),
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
    approval: {
      approvalId: "preview",
      tool: "edit_file",
      path: "source.ts",
      preview: "查找文本：old\n替换文本：new",
    },
  };
}
const plain = (model: ReturnType<typeof fitScreenModel>): string =>
  model.lines.map((line) => line.map((seg) => seg.text).join("")).join("\n");

it("renders readable ASCII approval scope and preserves the default denial", () => {
  const approval = {
    approvalId: "preview",
    tool: "bash",
    path: "C:\\fixture\\中文",
    preview: "中\n\\u{4e2d}",
    localWarning: STALE_APPROVAL_WARNING.unicode,
    commandRule: {
      approvalId: "preview",
      available: true as const,
      candidateId: "candidate",
      scope: {
        command: "echo 中文",
        workspaceRoot: "C:\\fixture",
        physicalWorkspaceRoot: "C:\\fixture",
        cwd: "C:\\fixture\\中文",
      },
    },
  };
  const model = fitScreenModel({ ...props(120, 30), ascii: true, approval });
  expect(plain(model)).toContain("Remember only this exact command, workspace and directory");
  expect(plain(model)).toContain("The original session changed. Approval was not sent.");
  expect(plain(model)).toContain("\\u{4e2d}\n\\\\u{4e2d}");
  expect(plain(model)).toMatch(/^[\x20-\x7e\n]*$/u);
  expect(plain(model)).toContain("> Deny");
  expect(model.approvalOwner).toEqual({ id: "preview", selection: 2 });
  expect(model.approvalActionVisible).toBe(true);
  const decisions: string[] = [];
  const respond = (value: string) => decisions.push(value);
  const narrow = fitScreenModel({ ...props(23, 9), ascii: true, approval });
  expect(narrow.approvalActionVisible).toBe(false);
  handleApprovalKey("return", respond, undefined, narrow.approvalActionVisible);
  expect(decisions).toEqual([]);
  handleApprovalKey("return", respond, undefined, model.approvalActionVisible);
  expect(decisions).toEqual(["denied"]);
  expect(
    renderToString(createElement(TuiView, { model, accent: undefined }), { columns: 120 }),
  ).toMatchSnapshot();
});

it("keeps ASCII approval draft and exit visibility tied to the rendered text", () => {
  const draft = fitScreenModel({
    ...props(24, 10),
    ascii: true,
    approval: undefined,
    approvalDraftHint: "Pending | Ctrl+E back",
    approvalQueueHint: "Shared queue available",
    approvalMenuHint: ["1 queue 2 interrupt", "3 guide Esc cancel"],
    approvalDraftMode: "Stop, then send",
    sendMode: "Stop, then send | Task 42",
    draftLines: [{ text: "draft" }],
    cursorVisual: { row: 0, column: 5 },
  });
  expect(draft.approvalDraftReady).toBe(true);
  expect(draft.approvalDraftMenuVisible).toBe(true);
  expect(plain(draft)).toMatch(/^[\x20-\x7e\n]*$/u);
  const exit = {
    ...props(80, 24),
    ascii: true,
    exitConfirm: true,
    exitConfirmation: {},
    approval: undefined,
  };
  expect(fitScreenModel(exit).exitConfirmation).toBe(exit.exitConfirmation);
  const narrow = fitScreenModel({ ...exit, layout: props(20, 4).layout });
  expect(narrow.exitActionVisible).toBe(false);
  expect(narrow.exitConfirmation).toBeUndefined();
});
it("keeps approval draft mode, menu and attachments visible within a narrow frame", () => {
  const model = fitScreenModel({
    ...props(24, 10),
    approval: undefined,
    computer: { phase: "ready" },
    approvalDraftHint: "待审批 Ctrl+E返回",
    approvalQueueHint: "支持共享队列",
    approvalMenuHint: ["1排队 2停止后发送", "3指导 Esc取消"],
    approvalDraftMode: "停止后发送",
    sendMode: "停止后发送 · 草稿上限 confirm",
    draftLines: [{ text: "draft" }],
    cursorVisual: { row: 0, column: 5 },
    pendingImages: Array.from({ length: 4 }, (_, index) => ({
      label: `image-${index}`,
      mime: "image/png" as const,
      dataB64: "iVBORw0KGgo=",
    })),
  });
  expect(model.lines.length).toBeLessThanOrEqual(9);
  expect(model.approvalDraftReady).toBe(true);
  expect(model.approvalDraftMenuVisible).toBe(true);
  expect(plain(model)).toContain("待发图片 4/4");
  expect(renderToString(createElement(TuiView, { model, accent: undefined }), { columns: 24 }))
    .toMatchInlineSnapshot(`
      "宿主：已撤权 · /compute
      r status
      待发图片 4/4
      待审批 Ctrl+E返回
      支持共享队列
      1排队 2停止后发送
      3指导 Esc取消
      停止后发送 · 草稿上限 …
      > draft"
    `);
});

it.each([
  [80, 24],
  [40, 16],
  [24, 10],
])("keeps preview tail and choices reachable at %i x %i", (columns, rows) => {
  const p = props(columns, rows);
  const preview = "本会话仅同工具/路径\n" + "中文 old/new\n".repeat(30) + "PREVIEW_END";
  const request = { approvalId: "preview", tool: "edit_file", path: "source.ts", preview };
  const first = fitScreenModel({ ...p, approval: request });
  const last = fitScreenModel({ ...p, approval: request, approvalScroll: Number.MAX_SAFE_INTEGER });
  expect(first.approvalViewport?.maxStart).toBeGreaterThan(0);
  expect(plain(last)).toContain("PREVIEW_END");
  for (const model of [first, last]) {
    expect(model.approvalActionVisible).toBe(true);
    expect(plain(model)).toContain("▶ 拒绝");
    expect(plain(model)).toContain("本次批准");
    expect(plain(model)).toContain("本会话自动");
    expect(model.lines.length).toBeLessThanOrEqual(rows - 1);
    expect(
      model.lines.every((line) => stringWidth(line.map((seg) => seg.text).join("")) <= columns - 1),
    ).toBe(true);
  }
  if (columns === 24)
    expect(
      renderToString(createElement(TuiView, { model: last, accent: undefined }), { columns }),
    ).toMatchSnapshot();
});

it("shows both preview fields in the normal approval frame", () => {
  const model = fitScreenModel(props());
  expect(plain(model)).toContain("查找文本：old");
  expect(plain(model)).toContain("替换文本：new");
  expect(
    renderToString(createElement(TuiView, { model, accent: undefined }), { columns: 80 }),
  ).toMatchSnapshot();
});

it("renders the hosted search scope and keeps full settings reachable", () => {
  const request = {
    approvalId: "preview",
    tool: "托管联网搜索（厂商决定搜索词和次数）",
    path: "anthropic · fixture/fixture-model",
    preview: [
      "厂商可能使用本次模型上下文，自行决定是否搜索、搜索词和次数。",
      "本次批准仅此模型步；本会话自动将允许本会话后续同来源、同设置的模型步搜索。",
      "模型端点：https://api.anthropic.com/v1/messages",
      '完整搜索设置（省略的可选项不发送，由厂商处理）：[{"maxUses":3,"allowedDomains":["docs.example.com"]}]',
      "maxUses 是单模型请求的搜索次数上限；count 是搜索返回条数。",
    ].join("\n"),
  };
  const first = fitScreenModel({ ...props(), approval: request });
  const last = fitScreenModel({
    ...props(40, 16),
    approval: request,
    approvalScroll: Number.MAX_SAFE_INTEGER,
  });
  expect(plain(first)).toContain("厂商决定搜索词和次数");
  expect(plain(first)).toContain("本会话自动");
  expect(plain(last).replaceAll("\n", "")).toContain("count 是搜索返回条数");
  expect(last.approvalActionVisible).toBe(true);
  expect(
    renderToString(createElement(TuiView, { model: first, accent: undefined }), { columns: 80 }),
  ).toMatchSnapshot();
});

it("shows the exact Unicode units in an edit approval", () => {
  const model = fitScreenModel({
    ...props(),
    approval: {
      approvalId: "preview",
      tool: "edit_file",
      path: "cafe\u0301.txt",
      preview: '目标路径（JSON转义）："cafe\\u0301.txt"\n查找文本：old\n替换文本：new',
    },
  });
  expect(plain(model)).toContain('"cafe\\u0301.txt"');
  expect(renderToString(createElement(TuiView, { model, accent: undefined }), { columns: 80 }))
    .toMatchInlineSnapshot(`
      "待审批
      审批 preview
      edit_file → café.txt
      执行身份未提供（未知）
      目标路径（JSON转义）："cafe\\u0301.txt"
      查找文本：old
      替换文本：new











        本次批准
        本会话自动
      ▶ 拒绝
        中止
      ↑↓ 选择 · Enter 确认 · Esc 拒绝 · Ctrl+E 输入"
    `);
});

it("keeps old notifications without preview usable", () => {
  const model = fitScreenModel({
    ...props(),
    approval: { approvalId: "legacy", tool: "write_file", path: "legacy.txt" },
  });
  expect(plain(model)).toContain("legacy.txt");
  expect(plain(model)).not.toContain("undefined");
  expect(model.approvalActionVisible).toBe(true);
});

it("keeps a notification without an approval identity non-confirmable", () => {
  const model = fitScreenModel({
    ...props(),
    approval: { tool: "write_file", path: "unknown.txt" },
  });
  expect(model.approvalActionVisible).toBe(false);
  expect(model.approvalOwner).toBeUndefined();
});

it("visibly escapes control and bidi text from any approval producer", () => {
  const model = fitScreenModel({
    ...props(),
    approval: {
      tool: "tool\u202e",
      path: "source\u001b[2J.ts",
      preview: "BODY\u2066\r\u0085TAIL",
    },
  });
  const text = plain(model);
  expect(text).not.toMatch(/[\u202e\u2066\r\u0085\u001b]/u);
  for (const escaped of ["\\u{202e}", "\\u{1b}", "\\u{2066}", "\\u{d}", "\\u{85}"])
    expect(text).toContain(escaped);
  expect(text).toContain("TAIL");
});

it("does not expose approvable actions in a critical tiny viewport", () => {
  const model = fitScreenModel(props(20, 5));
  expect(model.approvalActionVisible).toBe(false);
  expect(plain(model)).toContain("扩窗");
});
