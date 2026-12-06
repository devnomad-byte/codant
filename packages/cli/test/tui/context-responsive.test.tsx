// Actual Ink rendering and key parsing with in-memory streams only.
import { createElement, useState } from "react";
import { render, renderToString } from "ink";
import stringWidth from "string-width";
import { expect, it, vi } from "vitest";
import { computeLayout } from "../../src/tui/layout.js";
import { useRootInput } from "../../src/tui/root-input.js";
import { fitScreenModel, TuiView, type ScreenModel, type ScreenProps } from "../../src/tui/view.js";
import { fakeStdin, StandardTarget } from "./streams.js";

function props(columns: number, rows: number): ScreenProps {
  return {
    layout: computeLayout({ columns, rows, hasMessages: false }),
    ascii: false,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    approval: undefined,
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "draft" }],
    cursorVisual: { row: 0, column: 5 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: true,
    contextData: {
      systemEstimate: 12345,
      historyTokens: 12312,
      toolResults: 321,
      clearedResults: 2,
      usedTokens: 45678,
      contextWindow: 128000,
      ratio: 0.85,
      source: "usage",
    },
    compactCount: 4,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
  };
}

it("keeps context values visible and within width after narrow and wide layout", () => {
  for (const columns of [40, 80]) {
    const model = fitScreenModel(props(columns, 24));
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), { columns });
    const joined = frame.replace(/\s+/gu, "");
    expect(joined).toContain("上下文构成（85%");
    expect(joined).toContain("system段（蚁种+项目文档+记忆）：约12345tok");
    expect(joined).toContain("本会话已压缩4次");
    expect(frame).toContain("PgUp/PgDn");
    expect(model.lines.length).toBeLessThanOrEqual(23);
    expect(
      model.lines.every((row) => stringWidth(row.map((part) => part.text).join("")) < columns),
    ).toBe(true);
  }
  const widened = fitScreenModel({ ...props(80, 24), helpScroll: 99 });
  expect(widened.overlayViewport?.start).toBe(0);
});

it("renders ASCII context guidance with the original values on narrow and wide screens", () => {
  for (const columns of [40, 80]) {
    const data = props(columns, 24);
    const model = fitScreenModel({ ...data, ascii: true });
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), { columns });
    const joined = frame.replace(/\s+/gu, "");
    expect(frame).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(joined).toContain(
      "Contextbreakdown(85%|source:usagebaseline|at/abovecompactionthreshold)",
    );
    expect(joined).toContain("System(agenttypes+projectdocs+memory):about12345tok");
    expect(joined).toContain("History(tooloutput321tok/cleared2):about12312tok");
    expect(joined).toContain("Window128000|Usedabout45678|Remainingabout82322");
    expect(joined).toContain("Compactionthreshold85%(108800tok);/compacttocompactmanually");
    expect(joined).toContain("Thissessionwascompacted4times");
    expect(frame).toContain("PgUp/PgDn");
    expect(
      model.lines.every((row) => stringWidth(row.map((part) => part.text).join("")) < columns),
    ).toBe(true);
  }
  const baseline = props(80, 24);
  if (baseline.contextData == null) throw new Error("Context fixture is missing");
  const estimate = fitScreenModel({
    ...baseline,
    ascii: true,
    compactCount: undefined,
    contextData: { ...baseline.contextData, source: "estimate", ratio: 0.5, usedTokens: 128001 },
  });
  const estimateFrame = renderToString(
    createElement(TuiView, { model: estimate, accent: undefined }),
    {
      columns: 80,
    },
  ).replace(/\s+/gu, "");
  expect(estimateFrame).toContain("Contextbreakdown(50%|source:estimate)");
  expect(estimateFrame).toContain("Remainingabout0");
  expect(estimateFrame).toContain("Thissessionwascompacted0times");
  expect(estimateFrame).not.toContain("at/abovecompactionthreshold");
  const loading = fitScreenModel({ ...props(24, 10), ascii: true, contextData: undefined });
  const loadingFrame = renderToString(
    createElement(TuiView, { model: loading, accent: undefined }),
    { columns: 24 },
  );
  expect(loadingFrame).toContain("Context breakdown");
  expect(loadingFrame).toContain("Loading...");
  expect(loadingFrame).toMatch(/^[\x20-\x7e\n]*$/u);
  const tail = fitScreenModel({ ...props(24, 10), ascii: true, helpScroll: 999 });
  expect(tail.overlayViewport?.start).toBe(tail.overlayViewport?.maxStart);
  const tailFrame = renderToString(createElement(TuiView, { model: tail, accent: undefined }), {
    columns: 24,
  });
  expect(tailFrame.replace(/\s+/gu, "")).toContain("Thissessionwascompacted4times");
  expect(tailFrame).toMatch(/^[\x20-\x7e\n]*$/u);
});

it("pages the original context in a short terminal and Esc preserves the draft", async () => {
  const dimensions = props(24, 10);
  const modelRef = { current: undefined as ScreenModel | undefined };
  const requestExit = vi.fn();
  let observed = { open: true, scroll: 0 };
  function Probe() {
    const [open, setOpen] = useState(true);
    const [scroll, setScroll] = useState(0);
    observed = { open, scroll };
    modelRef.current = fitScreenModel({ ...dimensions, contextOpen: open, helpScroll: scroll });
    useRootInput({
      exitingRef: { current: false },
      exitConfirm: false,
      requestExit,
      modelRef,
      layout: dimensions.layout,
      setupPanel: { controller: { open: false } },
      modelPanel: { open: false },
      queuePanel: { state: { open: false } },
      mcpPanel: { open: false },
      skillPanel: { open: false },
      helpOpen: false,
      contextOpen: open,
      closeContext: () => setOpen(false),
      setHelpScroll: setScroll,
      memoryOpen: false,
      swarmOpen: false,
      sessionsOpen: false,
      statusOpen: false,
    } as unknown as Parameters<typeof useRootInput>[0]);
    return createElement(TuiView, { model: modelRef.current, accent: undefined });
  }
  const input = fakeStdin(),
    output = new StandardTarget(24, 10),
    errors = new StandardTarget(24, 10);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((done) => stream.once("close", done)),
  );
  let app: ReturnType<typeof render> | undefined;
  let exited: Promise<void> | undefined;
  try {
    app = render(createElement(Probe), {
      stdin: input,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: errors as unknown as NodeJS.WriteStream,
      debug: true,
      interactive: false,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    exited = app.waitUntilExit();
    void exited.catch(() => {});
    await vi.waitFor(() => expect(input.listenerCount("readable")).toBeGreaterThan(0));
    const maximum = modelRef.current?.overlayViewport?.maxStart;
    if (maximum === undefined || maximum <= 3)
      throw new Error("Context fixture did not require paging");
    for (let expected = Math.min(3, maximum); ; expected = Math.min(expected + 3, maximum)) {
      input.write("\x1b[6~");
      await vi.waitFor(() => expect(observed.scroll).toBe(expected));
      if (expected === maximum) break;
    }
    const tail = modelRef.current?.lines
      .map((row) => row.map((part) => part.text).join(""))
      .join("");
    expect(tail).toContain("本会话已压缩 4 次");
    input.write("\x1b[5~");
    await vi.waitFor(() => expect(observed.scroll).toBe(Math.max(0, maximum - 3)));
    input.write("\x1b");
    await vi.waitFor(() => expect(observed).toEqual({ open: false, scroll: 0 }));
    expect(requestExit).not.toHaveBeenCalled();
    expect(
      modelRef.current?.lines.map((row) => row.map((part) => part.text).join("")).join(""),
    ).toContain("draft");
  } finally {
    app?.unmount();
    if (exited) await exited;
    for (const stream of [input, output, errors]) stream.destroy();
    await Promise.all(closed);
  }
}, 20_000);
