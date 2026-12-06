import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { computeLayout } from "../src/tui/layout.js";
import { fitScreenModel, TuiView } from "../src/tui/view.js";

it("renders a complete new memory ID in the save receipt", async () => {
  const id = "mem-0123456789abcdef0123456789abcdef";
  const output = process.env.CODANT_ACCEPTANCE_TMP
    ? await mkdtemp(join(process.env.CODANT_ACCEPTANCE_TMP, "memory-frames-"))
    : undefined;
  for (const columns of [80, 24]) {
    const model = fitScreenModel({
      layout: computeLayout({ columns, rows: 28, hasMessages: true }),
      ascii: true,
      accent: undefined,
      brandFrame: 0,
      cwd: "fixture",
      version: "fixture",
      probe: { status: "ok" },
      approval: undefined,
      messages: [{ id: 1, text: `已记住（当前项目）：${id} · 测试记忆`, at: new Date(0) }],
      messageScroll: 0,
      draftLines: [{ text: "" }],
      cursorVisual: { row: 0, col: 0 },
      pasteMode: false,
      mentionPanel: undefined,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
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
    });
    const frame = renderToString(createElement(TuiView, { model }), { columns });
    if (output) await writeFile(join(output, `receipt-${columns}.txt`), frame, { flag: "wx" });
    expect(frame.replace(/\s+/gu, "")).toContain(id);
  }
});
