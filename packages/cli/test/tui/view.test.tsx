import { createElement } from "react";

import { renderToString } from "ink";

import { describe, expect, it } from "vitest";

import stringWidth from "string-width";

import { NetworkClientError } from "@codant/api/network-client";
import type { NetworkStatusResult } from "@codant/api/network-protocol";
import { capacityActivityText, capacityWaitUntil } from "../../src/capacity-display.js";
import { Composer } from "../../src/tui/composer.js";
import { antColony, wordmark } from "../../src/tui/brand.js";
import { computeLayout } from "../../src/tui/layout.js";
import { runNetworkCommand } from "../../src/tui/network-commands.js";
import {
  draftTextWidth,
  fitScreenModel,
  helpLines,
  hintKeys,
  TuiView,
} from "../../src/tui/view.js";
import type { Message, ProbeState, ScreenProps } from "../../src/tui/view.js";

const FIXED_DATE = new Date(2026, 8, 21, 12, 34, 56);

interface Case {
  columns?: number;
  rows?: number;
  cwd?: string;
  draft?: string;
  probe?: ProbeState;
  messages?: Message[];
  helpOpen?: boolean;
  helpScroll?: number;
  statusOpen?: boolean;
  exitConfirm?: boolean;
  pasteMode?: boolean;
  ascii?: boolean;
  screenReader?: boolean;
  brandFrame?: number;
  /** null 表示不使用强调色（NO_COLOR/低色深退路）。 */
  accent?: string | null;
}

function makeProps(c: Case): ScreenProps {
  const columns = c.columns ?? 120;
  const rows = c.rows ?? 40;
  const layout = computeLayout({
    columns,
    rows,
    hasMessages: (c.messages?.length ?? 0) > 0,
  });
  const composer = new Composer(c.draft ?? "");
  const width = layout.usableColumns;
  return {
    layout,
    ascii: c.ascii ?? false,
    accent: c.accent === null ? undefined : (c.accent ?? "#0F766E"),
    brandFrame: c.brandFrame ?? 0,
    cwd: "D:\\fixtures\\codant-workspace",
    version: "0.0.1",
    probe: c.probe ?? { status: "probing" },
    messages: c.messages ?? [],
    messageScroll: 0,
    draftLines: composer
      .visualLines(draftTextWidth(width))
      .map((line) => ({ text: line.clusters.join("") })),
    cursorVisual: composer.cursorVisual(draftTextWidth(width)),
    pasteMode: c.pasteMode ?? false,
    helpOpen: c.helpOpen ?? false,
    helpScroll: c.helpScroll ?? 0,
    statusOpen: c.statusOpen ?? false,
    exitConfirm: c.exitConfirm ?? false,
    screenReader: c.screenReader ?? false,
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
}

function snapshot(c: Case): string {
  const props = makeProps(c);
  const model = fitScreenModel(props);
  return renderToString(createElement(TuiView, { model, accent: props.accent }), {
    columns: c.columns ?? 120,
  });
}

describe("TuiView snapshots", () => {
  it("DDD33 keeps the restored draft ceiling visible in narrow Ink frames", () => {
    for (const [columns, subject] of [
      [40, "恢复稿"],
      [40, "编辑"],
      [80, "编辑"],
    ] as const) {
      const props = {
        ...makeProps({ columns, rows: 24, draft: "待发送" }),
        sendMode: `草稿上限 plan · ${subject}·interrupt-send · 00000000-1111-4222-8333-444444444444 r1 · message`,
      };
      const frame = renderToString(
        createElement(TuiView, { model: fitScreenModel(props), accent: props.accent }),
        { columns },
      );
      expect(frame).toContain("草稿上限 plan");
      expect(frame).toContain(subject);
      expect(frame).toContain("interrupt-send");
    }
  });

  it("120x40 welcome with brand color while probing", () => {
    expect(snapshot({ probe: { status: "probing" } })).toMatchSnapshot();
  });

  it("120x40 without accent color (NO_COLOR fallback)", () => {
    expect(snapshot({ accent: null, probe: { status: "probing" } })).toMatchSnapshot();
  });

  it("120x40 ascii brand", () => {
    const frame = snapshot({ ascii: true, probe: { status: "probing" } });
    expect(frame).toContain("Enter a task or /help");
    expect(frame).toContain("Checking local daemon");
    expect(frame.replace(/\x1b\[[\d;]*m/gu, "")).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(frame).toMatchSnapshot();
  });

  it("renders the original network command response and source as readable ASCII", async () => {
    const source = "D:\\配置😀\\codant.toml";
    const result: NetworkStatusResult = {
      metadata: {
        ownerId: "fcebe13a-f43e-4b51-bdec-cd64708fd2a9",
        policyId: "a".repeat(64),
        snapshotId: "b".repeat(64),
        configuredMode: "proxy",
        effectiveMode: "blocked",
        state: "close_failed",
        source,
        sourceTruncated: false,
        restartRequired: true,
        scope: "daemon-tool-network",
        commandCapability: {
          platform: "win32",
          availability: "runtime_dependent",
          reason: "windows_native_required",
        },
        reason: "network_close_unconfirmed",
        resources: { port: 0, clients: 1, upstreams: 1, pendingDns: 0, unconfirmedResources: true },
        log: {
          state: "close_failed",
          confirmed: 1,
          dropped: 2,
          pending: true,
          reason: "write_unconfirmed",
        },
      },
      data: [
        { index: 0, kind: "allow", host: "allowed.test" },
        { index: 1, kind: "deny", host: "denied.test", port: 443 },
      ],
    };
    const messages: Message[] = [];
    const text = "/network";
    expect(
      runNetworkCommand({
        ascii: true,
        text,
        daemon: { networkStatus: async () => result },
        composerRef: { current: new Composer(text) },
        addMessage: (message) =>
          messages.push({ id: messages.length + 1, text: message, at: FIXED_DATE }),
      }),
    ).toBe(true);
    await Promise.resolve();
    expect(messages).toHaveLength(2);
    expect(messages[1]?.text).toContain(
      "In proxy mode, deny rules take priority and an empty allowlist denies all.",
    );
    const sourceLine = messages[1]?.text
      .split("\n")
      .find((line) => line.startsWith("Configuration source: "));
    expect(JSON.parse(sourceLine?.slice("Configuration source: ".length) ?? "null")).toBe(source);
    const frame = snapshot({ columns: 80, rows: 32, ascii: true, messages });
    expect(frame.replace(/\x1b\[[\d;]*m/gu, "")).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(frame).toContain("Tool network: configured proxy | current blocked | close unconfirmed");
    const rules = frame
      .split("\n")
      .map((row) => row.trim())
      .filter((row) => /(?:allowed|denied)\.test/u.test(row));
    expect(rules).toMatchInlineSnapshot(`
      [
        "1. Allow allowed.test (default ports 80/443)",
        "2. Deny denied.test:443",
      ]
    `);
  });

  it("keeps network command validation and status failures readable in ASCII", async () => {
    const messages: string[] = [];
    const command = (text: string): boolean =>
      runNetworkCommand({
        ascii: true,
        text,
        daemon: {
          networkStatus: async () => {
            throw new NetworkClientError("invalid_response");
          },
        },
        composerRef: { current: new Composer(text) },
        addMessage: (message) => messages.push(message),
      });
    expect(command("/network other")).toBe(true);
    expect(command("/network help")).toBe(true);
    expect(command("/network status")).toBe(true);
    await Promise.resolve();
    expect(messages).toEqual([
      expect.stringContaining("Usage: /network"),
      expect.stringContaining("PgUp/PgDn"),
      "Reading the complete network status...",
      "Network status or snapshot is invalid. Read from the first page with /network.",
    ]);
    expect(messages.join("\n")).toMatch(/^[\x20-\x7e\n]*$/u);
  });

  it("renders accurate pending image sizes in an 80-column terminal", () => {
    const props: ScreenProps = {
      ...makeProps({ columns: 80, rows: 24, ascii: true }),
      pendingImages: [
        { label: "small.png", mime: "image/png", dataB64: "iVBORw0KGgo=", sizeBytes: 371 },
        { label: "exact.png", mime: "image/png", dataB64: "iVBORw0KGgo=", sizeBytes: 1024 },
        {
          label: "slightly-over.png",
          mime: "image/png",
          dataB64: "iVBORw0KGgo=",
          sizeBytes: 1025,
          detail: "low",
        },
        { label: "old.png", mime: "image/png", dataB64: "iVBORw0KGgo=" },
      ],
    };
    const frame = renderToString(
      createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
      { columns: 80 },
    );
    const attachments = frame
      .split("\n")
      .map((row) => row.trimEnd())
      .filter((row) => /(?:Draft images|\.png )/u.test(row));
    expect(attachments).toMatchInlineSnapshot(`
      [
        "Draft images 4/4 | Ctrl+D remove last",
        "1 small.png 371B auto",
        "2 exact.png 1KiB auto",
        "3 slightly-over.png ~1.0KiB low",
        "4 old.png 8B auto",
      ]
    `);
  });

  it("keeps capacity blocks, attachments and exit guidance readable in ASCII", () => {
    const props: ScreenProps = {
      ...makeProps({ ascii: true }),
      statusOpen: true,
      sendMode: "Send to queue",
      daemon: {
        status: "connected",
        model: "model",
        sessionId: "session",
        permissionMode: "confirm",
        busy: true,
        phase: capacityActivityText({ phase: "blocked", reason: "quota", untilAt: null }, true),
        contextRatio: undefined,
        reconnectAttempt: 0,
        elapsedMs: 1000,
      },
      pendingImages: [{ label: "image.png", mime: "image/png", dataB64: "iVBORw0KGgo=" }],
    };
    const status = renderToString(
      createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
      { columns: 120 },
    );
    expect(status).toContain("Capacity blocked (quota)");
    expect(status).toContain("/capacity probe <group-id> <model-alias>");
    const draft = fitScreenModel({ ...props, statusOpen: false });
    const frame = renderToString(createElement(TuiView, { model: draft, accent: undefined }), {
      columns: 120,
    });
    expect(frame).toContain("Capacity blocked (quota)");
    expect(frame).toContain("Draft images 1/4 | Ctrl+D remove last");
    expect(frame).toContain("Send to queue");
    const help = helpLines(120, true).join("\n");
    expect(help).toContain("/exit closes the session and exits");
    expect(help.replaceAll("\n", "")).toContain("Unsaved drafts may be lost");
  });

  it("keeps known capacity wait times and exit guidance visible at 40 columns", () => {
    const columns = 40;
    const untilAt = 1700000060;
    const deadline = "2023-11-14T22:14:20.000Z";
    for (const [ascii, activity] of [
      [false, { phase: "queued", untilAt }],
      [true, { phase: "cooling", reason: "rate-limit", untilAt }],
      [false, { phase: "cooling", reason: "rate-limit", untilAt: null }],
    ] as const) {
      const props: ScreenProps = {
        ...makeProps({ columns, rows: 18, ascii, draft: "draft" }),
        daemon: {
          status: "connected",
          model: "model",
          sessionId: "session",
          permissionMode: "confirm",
          busy: true,
          phase: capacityActivityText(activity, ascii),
          capacityWaitUntil: capacityWaitUntil(activity),
          contextRatio: undefined,
          reconnectAttempt: 0,
          elapsedMs: 1000,
        },
      };
      const frame = renderToString(
        createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
        { columns },
      );
      expect(frame).toContain(ascii ? "Ctrl+C exit" : "Ctrl+C 关闭客户端");
      expect(frame).toContain("draft");
      if (activity.untilAt === null) expect(frame).not.toContain("最早 ");
      else expect(frame).toContain(`${ascii ? "Earliest" : "最早"} ${deadline}`);
      expect(frame.split("\n").length).toBeLessThanOrEqual(17);
      expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true);
      process.stdout.write(`DDD34_CAPACITY_FRAME_BEGIN\n${frame}\nDDD34_CAPACITY_FRAME_END\n`);
    }
  });

  it("80x24 compact welcome", () => {
    expect(snapshot({ columns: 80, rows: 24, probe: { status: "probing" } })).toMatchSnapshot();
  });

  it("40x24 reduced colony", () => {
    expect(snapshot({ columns: 40, rows: 24, probe: { status: "probing" } })).toMatchSnapshot();
  });

  it("80x16 minimal single-line brand", () => {
    expect(snapshot({ columns: 80, rows: 16, probe: { status: "probing" } })).toMatchSnapshot();
  });

  it("24x10 operable boundary keeps input and keys", () => {
    const output = snapshot({
      columns: 24,
      rows: 10,
      draft: "草稿保留",
      probe: { status: "fail" },
    });
    // 非空草稿与 > 前缀同一行；占位提示只给空稿。
    expect(output).toContain("> 草稿保留");
    expect(output).toContain("Ctrl+N");
    expect(output).toMatchSnapshot();
  });

  it("20x8 critical window keeps only the expand hint and exit key", () => {
    const output = snapshot({ columns: 20, rows: 8, draft: "草稿保留", probe: { status: "fail" } });
    expect(output).toContain("窗口过小");
    expect(output).toMatchSnapshot();
  });

  it("help overlay", () => {
    expect(
      snapshot({ columns: 80, rows: 24, helpOpen: true, draft: "多行\n草稿保留" }),
    ).toMatchSnapshot();
  });

  it("status overlay shows the full cwd and instance id (R07)", () => {
    const output = snapshot({
      columns: 80,
      rows: 24,
      statusOpen: true,
      probe: { status: "ok", at: FIXED_DATE, instanceId: "00000000-1111-2222-3333-444444444444" },
    });
    expect(output).toContain("codant 状态");
    expect(output).toContain("D:\\fixtures\\codant-workspace");
    expect(output).toContain("00000000-1111-2222-3333-444444444444");
    expect(output).toMatchSnapshot();
  });

  it("exit confirmation banner with a non-empty draft", () => {
    const output = snapshot({ columns: 80, rows: 24, draft: "改造计划", exitConfirm: true });
    expect(output).toContain("Ctrl+C 或 Y 退出并丢弃草稿 · Esc 取消");
    expect(output).toMatchSnapshot();
  });

  it("messages window renders local notes above the input", () => {
    const messages: Message[] = [
      { id: 1, text: "当前版本尚未开放任务执行，内容未发送，草稿已保留。", at: FIXED_DATE },
      { id: 2, text: "未知命令 /map · 可用 /help 查看已实现命令", at: FIXED_DATE },
    ];
    const output = snapshot({ messages, draft: "继续编辑" });
    expect(output).toContain("尚未开放任务执行");
    expect(output).toContain("/map");
    expect(output).toMatchSnapshot();
  });

  it("paste mode banner replaces the default hint", () => {
    const output = snapshot({ pasteMode: true, draft: "第一行" });
    expect(output).toContain("粘贴模式");
  });

  it("screen reader mode drops art to a labeled single line", () => {
    const output = snapshot({ screenReader: true });
    expect(output).not.toContain("▀");
    expect(output).toContain("codant");
  });

  it("draft renders CJK text with a visible cursor row", () => {
    const output = snapshot({ draft: "把全仓旧 API 调用迁移到新 SDK" });
    expect(output).toContain("迁移到新 SDK");
  });
});

describe("final frame budget and geometry (R03/R04/R08)", () => {
  const sizes: ReadonlyArray<readonly [number, number]> = [
    [120, 40],
    [80, 24],
    [40, 24],
    [80, 16],
    [24, 10],
    [20, 8],
  ];
  const states: ReadonlyArray<Case> = [
    { probe: { status: "probing" } },
    { probe: { status: "fail" }, draft: "两行\n草稿", exitConfirm: true },
    {
      probe: { status: "ok", at: FIXED_DATE, instanceId: "00000000-1111-2222-3333-444444444444" },
      messages: [{ id: 1, text: "一条本地消息", at: FIXED_DATE }],
    },
    { helpOpen: true },
    { statusOpen: true, probe: { status: "fail" } },
  ];

  it("every fitted model fits rows-1 and the usable width, cursor included", () => {
    for (const [columns, rows] of sizes) {
      for (const state of states) {
        const props = makeProps({ ...state, columns, rows });
        const model = fitScreenModel(props);
        expect(model.lines.length).toBeLessThanOrEqual(rows - 1);
        for (const segments of model.lines) {
          const total = segments.reduce((sum, segment) => sum + stringWidth(segment.text), 0);
          expect(total).toBeLessThanOrEqual(props.layout.usableColumns);
        }
        if (model.cursor) {
          expect(model.cursor.y).toBeLessThanOrEqual(model.lines.length - 1);
          expect(model.cursor.x).toBeLessThanOrEqual(props.layout.usableColumns - 1);
        }
      }
    }
  });

  it("rendered line count equals the model line count (empty rows are real rows)", () => {
    for (const size of [
      { columns: 120, rows: 40 },
      { columns: 80, rows: 24 },
      { columns: 24, rows: 10 },
    ]) {
      const props = makeProps({ ...size, draft: "多行\n草稿" });
      const model = fitScreenModel(props);
      const output = renderToString(createElement(TuiView, { model, accent: undefined }), {
        columns: size.columns,
      });
      expect(output.split("\n").length).toBe(model.lines.length);
    }
  });

  it("art rows match the brand data with one uniform shift (R04/V09)", () => {
    const props = makeProps({ columns: 120, rows: 40 });
    const model = fitScreenModel(props);
    const artLines: string[] = [];
    for (const segments of model.lines) {
      const art = segments.length === 1 && segments[0]?.accent === true ? segments[0] : undefined;
      if (art) artLines.push(art.text);
    }
    const colony = antColony(0, 119, false);
    const mark = wordmark(true, false);
    expect(artLines.length).toBe(colony.rows.length + mark.length);
    const antPad = " ".repeat(Math.floor((119 - 91) / 2));
    const markPad = " ".repeat(Math.floor((119 - 70) / 2));
    artLines.slice(0, colony.rows.length).forEach((line, index) => {
      expect(line).toBe(antPad + colony.rows[index]);
    });
    artLines.slice(colony.rows.length).forEach((line, index) => {
      expect(line).toBe(markPad + mark[index]);
    });
  });

  it("NO_COLOR plus raw ANSI draft never emits the injected SGR sequence (R02)", () => {
    const output = snapshot({
      accent: null,
      draft: "a\x1b[41mredbg\x1b[0mz",
      probe: { status: "probing" },
    });
    expect(output).toContain("redbg");
    expect(output).not.toContain("\x1b[41m");
    expect(output).not.toContain("\x1b[0m");
  });
});

describe("hint priority keeps key names intact (R07)", () => {
  it("keeps every key at 80 columns via the compact form", () => {
    const hint = hintKeys(79, false);
    expect(hint).toContain("Ctrl+N");
    expect(hint).toContain("Ctrl+G");
    expect(hint).toContain("Ctrl+P");
    expect(hint).toContain("Ctrl+R");
    expect(hint).not.toContain("…");
  });

  it("keeps the primary newline key at 40 columns", () => {
    expect(hintKeys(39, false)).toContain("Ctrl+N 换行");
  });

  it("keeps newline and help keys at 24 columns without cutting a key in half", () => {
    const hint = hintKeys(23, false);
    expect(hint).toContain("Ctrl+N");
    expect(hint).toContain("Ctrl+G");
    expect(hint).not.toContain("…");
  });
});

describe("remediation V05/V07/V08 model cases", () => {
  it("empty draft lines render as real rows (V05)", () => {
    const props = makeProps({ columns: 80, rows: 24, draft: "first\n\nLAST" });
    const model = fitScreenModel(props);
    const output = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 80,
    });
    expect(output.split("\n").length).toBe(model.lines.length);
    // 光标在第 3 视觉行，输入视口只显示后两行：空行是真实行（行数相等），LAST 可见。
    expect(output).toContain("LAST");
  });

  it("cursor x matches the sanitized prefix width (V05)", () => {
    const props = makeProps({ columns: 80, rows: 24, draft: "a\x1b[41mredbg\x1b[0mz" });
    const model = fitScreenModel(props);
    expect(model.cursor).toBeDefined();
    expect(model.cursor?.x).toBe(16); // > 前缀 2 列 + sanitize("a[41mredbg[0mz") 的显示宽度 14
  });

  it("a full-width draft line keeps the cursor inside the usable columns (V05)", () => {
    const props = makeProps({ columns: 24, rows: 24, draft: "x".repeat(23) });
    const model = fitScreenModel(props);
    expect(model.cursor?.x).toBeLessThanOrEqual(props.layout.usableColumns - 1);
    const cursorLine = model.lines[model.cursor?.y ?? 0] ?? [];
    const total = cursorLine.reduce((sum, segment) => sum + stringWidth(segment.text), 0);
    expect(total).toBeLessThanOrEqual(props.layout.usableColumns);
  });

  it("paste label keeps the exit key at 24 columns without truncation (V05)", () => {
    const props = makeProps({ columns: 24, rows: 24, pasteMode: true });
    const model = fitScreenModel(props);
    const label = model.lines.find((segments) =>
      segments.some((segment) => segment.text.includes("粘贴模式")),
    );
    expect(label).toBeDefined();
    const text = label?.map((segment) => segment.text).join("") ?? "";
    expect(text).toContain("Ctrl+P");
    expect(text).not.toContain("…");
  });

  it("status overlay keeps time and instance id under a long cwd (V07)", () => {
    const longCwd = `D:/${"nested-project-folder/".repeat(25)}`;
    const props = makeProps({
      columns: 40,
      rows: 24,
      statusOpen: true,
      cwd: longCwd,
      probe: { status: "ok", at: FIXED_DATE, instanceId: "00000000-1111-2222-3333-444444444444" },
    });
    const model = fitScreenModel(props);
    const text = model.lines.map((segments) => segments.map((s) => s.text).join("")).join("\n");
    expect(text).toContain("codant 状态");
    expect(text).toContain("最近成功时间：12:34:56");
    // 39 列装不下“实例：+36 位 id”，允许在行内折行但字符必须完整可达（V07）。
    expect(text.replace(/\n/g, "")).toContain("00000000-1111-2222-3333-444444444444");
  });

  it("status overlay survives at 24x10 (V07)", () => {
    const props = makeProps({
      columns: 24,
      rows: 10,
      statusOpen: true,
      probe: { status: "fail" },
    });
    const model = fitScreenModel(props);
    const text = model.lines.map((segments) => segments.map((s) => s.text).join("")).join("\n");
    expect(text).toContain("codant 状态");
    expect(model.lines.length).toBeLessThanOrEqual(9);
  });

  it("overlay scrolling engages when content exceeds the budget (V07)", () => {
    const base = {
      columns: 24,
      rows: 10,
      helpOpen: true,
      probe: { status: "probing" as const },
    };
    const top = fitScreenModel(makeProps({ ...base, helpScroll: 0 }));
    const scrolled = fitScreenModel(makeProps({ ...base, helpScroll: 6 }));
    const textOf = (m: typeof top) =>
      m.lines.map((segs) => segs.map((s) => s.text).join("")).join("\n");
    expect(textOf(top)).not.toBe(textOf(scrolled));
    // 状态层的分页键保持接线：cwd 按预算封顶后无隐藏行，PageUp/Down 不改变画面。
    const statusProps = makeProps({
      columns: 40,
      rows: 24,
      statusOpen: true,
      cwd: `D:/${"nested-project-folder/".repeat(25)}`,
      probe: {
        status: "ok" as const,
        at: FIXED_DATE,
        instanceId: "00000000-1111-2222-3333-444444444444",
      },
    });
    expect(textOf(fitScreenModel(statusProps))).toBe(
      textOf(fitScreenModel({ ...statusProps, helpScroll: 5 })),
    );
  });

  it("exit confirmation is visible inside the status overlay (V08)", () => {
    const props = makeProps({
      columns: 80,
      rows: 24,
      statusOpen: true,
      draft: "改动",
      exitConfirm: true,
    });
    const model = fitScreenModel(props);
    const text = model.lines.map((segments) => segments.map((s) => s.text).join("")).join("\n");
    expect(text).toContain("再次 Ctrl+C");
    expect(text).toContain("codant 状态");
  });

  it("critical window dimensions exclude no rows for the persistent host banner", () => {
    const props: ScreenProps = {
      ...makeProps({ columns: 20, rows: 8 }),
      computer: { phase: "ready" },
    };
    const model = fitScreenModel(props);
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 20,
    });
    expect(frame.replaceAll("\n", "")).toContain("当前 20×8");
    expect(frame.replaceAll("\n", "")).not.toContain("当前 20×6");
    expect(model.lines.length).toBeLessThanOrEqual(7);
    for (const line of model.lines) {
      expect(stringWidth(line.map((segment) => segment.text).join(""))).toBeLessThanOrEqual(19);
    }
    expect(frame).toMatchInlineSnapshot(`
      "宿主：已撤权 · /com
      puter status
      窗口过小：请扩大到
      至少 24×10（当前 20
      ×8）
      Ctrl+C 退出
      Ctrl+N 换行"
    `);
  });

  it("critical windows keep the confirm banner and an exit key (V08)", () => {
    const withBanner = makeProps({
      columns: 20,
      rows: 8,
      draft: "草稿",
      exitConfirm: true,
    });
    const bannerModel = fitScreenModel(withBanner);
    const bannerText = bannerModel.lines
      .map((segments) => segments.map((s) => s.text).join(""))
      .join("\n");
    expect(bannerText).toContain("再次 Ctrl+C");
    const plain = fitScreenModel(makeProps({ columns: 20, rows: 8 }));
    const plainText = plain.lines
      .map((segments) => segments.map((s) => s.text).join(""))
      .join("\n");
    expect(plainText).toContain("Ctrl+C");
    expect(plainText).toContain("Ctrl+N");
  });
});
