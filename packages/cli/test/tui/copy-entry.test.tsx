import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LocalClipboard } from "@codant/api/local-clipboard";
import type { copyHistoryField } from "@codant/api/history-copy";
import type { DaemonHook, TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import type { HistoryReader, HistoryTransport } from "../../src/tui/history-browser.js";
import type { ScreenProps, ScreenModel } from "../../src/tui/view.js";
import { TuiNotSentError } from "../../src/tui/connection-frame.js";
import type * as View from "../../src/tui/view.js";
import { CopyController } from "../../src/tui/copy-controller.js";
import { parseCopyCommand } from "../../src/tui/copy-command.js";
import { computeLayout } from "../../src/tui/layout.js";
import { startSession, runTui } from "../../src/tui/session.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import { fakeStdin, GateTarget } from "./streams.js";

const ram = vi.hoisted(() => ({
  daemon: undefined as DaemonHook | undefined,
  event: undefined as ((event: TuiDaemonEvent) => void) | undefined,
  props: undefined as ScreenProps | undefined,
  model: undefined as ScreenModel | undefined,
  copy: vi.fn<LocalClipboard["copy"]>(),
  close: vi.fn<LocalClipboard["close"]>(),
  history: vi.fn<typeof copyHistoryField>(),
  forbidden: vi.fn((): never => {
    throw new Error("Unexpected external I/O in copy fixture");
  }),
}));
// Only I/O owners are replaced. Root, hooks, Composer, browsers, input routing and Ink are real.
vi.mock("@codant/api/client", () => ({
  daemonEndpoint: () => "ram-only",
  pingDaemon: async () => ({ instanceId: "ram" }),
  SqliteRuntime: class {
    stop(): void {}
  },
}));
vi.mock("../../src/tui/useDaemon.js", () => ({
  useDaemon: (event: (value: TuiDaemonEvent) => void) => {
    ram.event = event;
    return ram.daemon;
  },
}));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: ram.forbidden }));
vi.mock("@codant/api/local-clipboard", () => ({
  LocalClipboard: class {
    copy = ram.copy;
    close = ram.close;
  },
}));
vi.mock("@codant/api/history-copy", () => ({ copyHistoryField: ram.history }));
vi.mock("@codant/api/local-image-input", () => ({
  LocalImageInputs: class {
    hasActiveWork = false;
    readFile = ram.forbidden;
    readClipboard = ram.forbidden;
    async drain() {
      return [];
    }
  },
}));
vi.mock("../../src/tui/view.js", async (original) => {
  const actual = await original<typeof View>();
  return {
    ...actual,
    fitScreenModel: (props: ScreenProps) => {
      ram.props = props;
      ram.model = actual.fitScreenModel(props);
      return ram.model;
    },
  };
});
const cleanups: (() => Promise<void>)[] = [];
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const full = "Answer\n```ts\n  print('😀');\n```\nTail  ";
const historyTransport: HistoryTransport & HistoryReader = {
  identity: {},
  current: vi.fn(() => true),
  capture: vi.fn(() => historyTransport),
  catalog: vi.fn(async () => ({ data: [] })),
  open: vi.fn(async (id, source) => ({
    id,
    source,
    handle: "original-overlay",
    size: 400,
    capturedAt: 1,
  })),
  read: vi.fn(async () => ({
    cursor: 0,
    done: true,
    progress: { readBytes: 400, totalBytes: 400 },
    fragments: [
      {
        kind: "text" as const,
        lineOffset: 24,
        field: "content" as const,
        textOffset: 20,
        text: "old visible",
        role: "assistant" as const,
      },
      {
        kind: "record" as const,
        lineOffset: 24,
        role: "assistant" as const,
        compacted: false,
        valid: true,
      },
    ],
  })),
  close: vi.fn(async () => ({ ok: true })),
};
beforeEach(() => {
  vi.stubEnv("NO_COLOR", "1");
  ram.copy.mockReset().mockResolvedValue({
    status: "accepted",
    destination: "local",
    notice: "RAM backend accepted",
  });
  ram.close.mockReset().mockResolvedValue();
  ram.history
    .mockReset()
    .mockResolvedValue({ text: "complete historical field", capturedAt: 2, size: 500 });
  ram.forbidden.mockClear();
  ram.props = undefined;
  ram.model = undefined;
  const inactive = {
    owner: {},
    isCurrent: () => false,
    catalog: ram.forbidden,
    set: ram.forbidden,
  };
  const model = {
    ...inactive,
    ready: false,
    supported: false,
    status: "unsupported",
    models: { list: ram.forbidden },
    request: ram.forbidden,
    query: ram.forbidden,
    select: ram.forbidden,
    target: ram.forbidden,
  };
  // Unopened feature transports are explicit unavailable ports, never default daemon factories.
  ram.daemon = {
    state: {
      status: "connected",
      sessionId: "copy-session",
      model: "fixture-model",
      permissionMode: "confirm",
      busy: false,
      reconnectAttempt: 0,
      elapsedMs: 0,
    },
    approval: undefined,
    modelSelection: model,
    modelSetup: model,
    rules: { list: ram.forbidden, revoke: ram.forbidden },
    computer: {
      state: { phase: "idle" },
      command: ram.forbidden,
      submission: () => undefined,
      handedOff: () => undefined,
      close: async () => undefined,
    },
    inputQueue: { state: { phase: "disconnected" }, supported: false, capture: () => undefined },
    durableInputs: { list: () => [] },
    fileSuggestions: { ...inactive, supported: false, query: ram.forbidden },
    workspaceDiff: inactive,
    skills: inactive,
    mcp: { ...inactive, availability: "unsupported" },
    scheduler: { status: ram.forbidden, inspect: ram.forbidden, evidence: ram.forbidden },
    history: historyTransport,
    memory: { catalog: ram.forbidden, read: ram.forbidden },
    swarm: { ants: [], tasks: [], pheromones: [], seq: 0, loaded: false },
    refreshSwarm: ram.forbidden,
    submit: ram.forbidden,
    submitParallel: ram.forbidden,
    respondApproval: ram.forbidden,
    interruptTurn: ram.forbidden,
    noteKeystroke: () => {},
  } as unknown as DaemonHook;
  for (const method of Object.values(historyTransport))
    if (typeof method === "function") vi.mocked(method).mockClear();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  expect(ram.forbidden).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function mount(ascii = true) {
  const input = fakeStdin(),
    output = new GateTarget(120, 50);
  const fatal: unknown[] = [];
  const handle = startSession({
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    options: { animation: false, ascii },
    version: "copy-fixture",
    cwd: () => "RAM workspace",
    closing: { current: false },
    onExit: () => {},
    onFatal: (error) => fatal.push(error),
  });
  cleanups.push(async () => {
    await handle.closeResources();
    handle.unmount();
    await handle.waitUntilExit();
    input.destroy();
    output.destroy();
    expect(fatal).toEqual([]);
  });
  await vi.waitFor(() => expect(ram.props).toBeDefined());
  return {
    handle,
    input,
    async command(text: string) {
      input.write(text);
      await vi.waitFor(() => expect(draft()).toBe(text));
      input.write("\r");
    },
    async dismiss() {
      input.write("\x1b");
      await vi.waitFor(() => expect(ram.props?.copy?.open).toBe(false));
    },
  };
}
const draft = () => ram.props?.draftLines.map((line) => line.text).join("\n");
async function answer(text = full) {
  ram.event?.({ kind: "assistant-final", turnId: "original-turn", text });
  await vi.waitFor(() =>
    expect(ram.props?.messages.some((message) => message.copySource?.text === text)).toBe(true),
  );
}
async function copied(count: number, text: string) {
  await vi.waitFor(() => expect(ram.copy).toHaveBeenCalledTimes(count));
  expect(ram.copy.mock.calls[count - 1]?.[0]).toBe(text);
  await vi.waitFor(() => expect(ram.props?.copy?.pending).toBe(false));
}

it("routes Ctrl+O and complete commands through real Root; preserves the draft and renders frozen sources", async () => {
  const ui = await mount();
  await answer();
  ui.input.write("unsent draft");
  await vi.waitFor(() => expect(draft()).toBe("unsent draft"));
  ui.input.write("\x0f");
  await copied(1, full);
  expect(ram.props?.copy?.notice).toBe("Clipboard backend accepted the copy.");
  expect(draft()).toBe("unsent draft");
  const frozen = ram.props?.copy;
  await answer("later authoritative answer");
  expect(ram.props?.copy).toBe(frozen);
  const props = ram.props;
  if (!props) throw new Error("No real Root frame");
  for (const [columns, rows] of [
    [120, 50],
    [40, 18],
  ] as const) {
    const model = fitScreenModel({
      ...props,
      layout: computeLayout({ columns, rows, hasMessages: true }),
    });
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), { columns });
    expect(frame).toContain("Copy sources");
    expect(frame).toMatch(/Esc\s*back/);
    expect(frame).toMatchSnapshot(`actual copy overlay ${columns}x${rows}`);
  }
  await ui.dismiss();
  for (let remaining = "unsent draft".length - 1; remaining >= 0; remaining--) {
    ui.input.write("\x7f");
    await vi.waitFor(() => expect(draft()).toHaveLength(remaining));
  }
  await answer();
  const id = ram.props?.messages.find((message) => message.copySource?.text === full)?.id;
  if (id === undefined) throw new Error("Missing original full-source ID");
  await ui.command(`/copy ${id} code 1`);
  await copied(2, "  print('😀');\n");
  await ui.dismiss();
  await ui.command(`/copy ${id} lines 1:2`);
  await copied(3, "Answer\n```ts\n");
  await ui.dismiss();
  await ui.command(`/copy ${id} chars 1:6`);
  await copied(4, "Answer");
  expect(parseCopyCommand("/copy 0")).toEqual({ target: "0" });
  expect(() => parseCopyCommand("/copy 0 lines 0:1")).toThrow("位置从1开始");
});

it("opens preview history with h then c, reads an independent full field, and keeps the original page", async () => {
  const ui = await mount();
  ram.event?.({
    kind: "session-restored",
    sessionId: "copy-session",
    restored: 1,
    preview: [{ role: "assistant", text: "restored preview" }],
  });
  await vi.waitFor(() =>
    expect(
      ram.props?.messages.some((message) => message.copySource?.completeness === "preview"),
    ).toBe(true),
  );
  await ui.command("/copy select");
  await vi.waitFor(() => expect(ram.model?.copySelection).toBeDefined());
  expect(ram.props?.copy?.items.some((item) => item.completeness === "preview")).toBe(true);
  ui.input.write("h");
  await vi.waitFor(() => expect(ram.model?.historyViewport).toBeDefined());
  const original = ram.props?.history;
  ui.input.write("c");
  await vi.waitFor(() => expect(ram.model?.copySelection).toBeDefined());
  const copyScreen = ram.model;
  if (!copyScreen) throw new Error("Missing history copy frame");
  const copyFrame = renderToString(
    createElement(TuiView, { model: copyScreen, accent: undefined }),
    {
      columns: 120,
    },
  );
  expect(copyFrame).toContain("[History field] sessions | Byte 24 | content");
  expect(copyFrame).not.toContain("h history");
  ui.input.write("\r");
  await copied(1, "complete historical field");
  expect(ram.history).toHaveBeenCalledWith(
    {
      id: "copy-session",
      source: "sessions",
      lineOffset: 24,
      field: "content",
      role: "assistant",
      visible: [{ textOffset: 20, text: "old visible" }],
    },
    { signal: expect.any(AbortSignal) },
  );
  expect(historyTransport.close).not.toHaveBeenCalled();
  expect(ram.props?.history).toBe(original);
  await ui.dismiss();
  expect(ram.model?.historyViewport).toBeDefined();
});

it("retains one unconfirmed notice for a retired history connection", async () => {
  const ui = await mount(false);
  ram.event?.({
    kind: "session-restored",
    sessionId: "copy-session",
    restored: 1,
    preview: [{ role: "assistant", text: "restored preview" }],
  });
  await vi.waitFor(() =>
    expect(
      ram.props?.messages.some((message) => message.copySource?.completeness === "preview"),
    ).toBe(true),
  );
  await ui.command("/copy select");
  await vi.waitFor(() => expect(ram.model?.copySelection).toBeDefined());
  expect(ram.props?.copy?.notice).toContain("已固定当前来源");
  ui.input.write("h");
  await vi.waitFor(() => expect(ram.model?.historyViewport).toBeDefined());
  const current = vi.mocked(historyTransport.current);
  const close = vi.mocked(historyTransport.close);
  try {
    current.mockReturnValue(false);
    close.mockRejectedValueOnce(new TuiNotSentError("socket replaced"));
    await ui.handle.closeResources();
    await ui.handle.closeResources();
    expect(close).toHaveBeenCalledTimes(1);
    expect(ui.handle.historyNotices()).toEqual(["原历史连接已不可用，读取器释放状态未确认。"]);
  } finally {
    current.mockReturnValue(true);
  }
});

it("cancels original copy work and retains a new command during close without late success", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<LocalClipboard["copy"]>>>();
  ram.copy.mockReturnValueOnce(pending.promise);
  const ui = await mount();
  try {
    await answer();
    await ui.command("/copy");
    await vi.waitFor(() => expect(ram.copy).toHaveBeenCalledTimes(1));
    expect(ram.props?.copy?.notice).toBe("Copying... Esc cancels the copy.");
    await ui.dismiss();
    expect(ram.copy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await ui.command("/copy last");
    await vi.waitFor(() => expect(ram.props?.copy?.notice).toContain("Command and draft kept"));
    expect(draft()).toBe("/copy last");
    pending.resolve({ status: "accepted", destination: "local", notice: "late ACK" });
    await vi.waitFor(() => expect(ram.props?.copy?.pending).toBe(false));
    expect(ram.props?.copy?.notice).not.toContain("late ACK");
    expect(ram.copy).toHaveBeenCalledTimes(1);
  } finally {
    pending.resolve({ status: "accepted", destination: "local", notice: "late ACK" });
  }
});

it("shows ASCII usage, range errors and unconfirmed clipboard requests", async () => {
  const ui = await mount();
  await ui.command("/copy invalid");
  await vi.waitFor(() => expect(ram.props?.copy?.open).toBe(true));
  const model = ram.model;
  if (!model) throw new Error("Missing empty copy frame");
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 120,
  });
  expect(frame).toContain("Usage: /copy");
  expect(frame).toContain("Positions start at 1.");
  expect(ram.copy).not.toHaveBeenCalled();
  await ui.dismiss();
  expect(draft()).toBe("/copy invalid");
  for (let remaining = "/copy invalid".length - 1; remaining >= 0; remaining--) {
    ui.input.write("\x7f");
    await vi.waitFor(() => expect(draft()).toHaveLength(remaining));
  }

  await answer();
  await ui.command("/copy last chars 2:1");
  await vi.waitFor(() =>
    expect(ram.props?.copy?.notice).toBe("The copy range ends before it starts."),
  );
  expect(ram.copy).not.toHaveBeenCalled();
  await ui.dismiss();

  ram.copy.mockResolvedValueOnce({
    status: "requested",
    destination: "wsl",
    notice: "终端尚未确认剪贴板",
  });
  await ui.command("/copy");
  await copied(1, full);
  expect(ram.props?.copy?.notice).toBe("Copy request unconfirmed | Windows clipboard");
  const props = ram.props;
  if (!props) throw new Error("Missing copy receipt frame");
  const narrow = fitScreenModel({
    ...props,
    layout: computeLayout({ columns: 40, rows: 18, hasMessages: true }),
  });
  expect(
    renderToString(createElement(TuiView, { model: narrow, accent: undefined }), { columns: 40 }),
  ).toContain("Copy request unconfirmed");
});

it("retains a failed independent history close capability and retries that owner on exit", async () => {
  const closeOriginal = vi.fn(async () => {});
  const failure = Object.assign(new Error("original history close unconfirmed"), { closeOriginal });
  const controller = new CopyController(
    { copy: ram.copy, close: ram.close },
    {
      readHistory: async () => {
        throw failure;
      },
    },
  );
  const terminal = new GateTarget();
  controller.state = {
    open: true,
    pending: false,
    selected: 0,
    notice: "",
    items: [
      {
        id: "field",
        label: "field",
        completeness: "history",
        history: {
          id: "copy-session",
          source: "sessions",
          lineOffset: 0,
          field: "content",
          visible: [],
        },
      },
    ],
  };
  controller.copy("field", terminal);
  await tick();
  expect(controller.state.notice).toContain("unconfirmed");
  await controller.close();
  expect(closeOriginal).toHaveBeenCalledTimes(1);
  expect(ram.copy).not.toHaveBeenCalled();
  terminal.destroy();
});

it("real runTui EOF waits for original clipboard close and close failure upgrades the exit code", async () => {
  const gate = Promise.withResolvers<undefined>();
  ram.close.mockImplementation(() => gate.promise);
  const input = fakeStdin(),
    output = new GateTarget();
  let settled = false;
  const running = runTui({ animation: false, ascii: true }, "copy-fixture", {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    cwd: () => "RAM workspace",
  }).then((code) => {
    settled = true;
    return code;
  });
  try {
    await vi.waitFor(() => expect(ram.props).toBeDefined());
    input.emit("end");
    await vi.waitFor(() => expect(ram.close).toHaveBeenCalled());
    expect(settled).toBe(false);
    gate.resolve(undefined);
    expect(await running).toBe(0);
  } finally {
    gate.resolve(undefined);
    await running;
    input.destroy();
    output.destroy();
  }
  ram.props = undefined;
  ram.close.mockRejectedValue(new Error("original clipboard close unconfirmed"));
  const secondInput = fakeStdin(),
    secondOutput = new GateTarget();
  const failed = runTui({ animation: false, ascii: true }, "copy-fixture", {
    stdin: secondInput,
    stdout: secondOutput as unknown as NodeJS.WriteStream,
    cwd: () => "RAM workspace",
  });
  try {
    await vi.waitFor(() => expect(ram.props).toBeDefined());
    secondInput.emit("end");
    expect(await failed).toBe(1);
  } finally {
    secondInput.emit("end");
    await failed;
    secondInput.destroy();
    secondOutput.destroy();
  }
});
