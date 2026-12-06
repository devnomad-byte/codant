// DDD33 S5: actual Ink renderToString and the actual pure screen-model import graph.
// No Root, daemon, socket or tool is loaded; no terminal renderer or filesystem cleanup runs.
// Snapshot creation is the test runner's single new snapshot artifact, not product IO.
import { createElement, useEffect, useState } from "react";
import stringWidth from "string-width";
import { expect, it, onTestFinished, vi } from "vitest";
import type { QueuedInputSnapshot } from "@codant/api/session-queue-protocol";
import {
  createSessionQueueClient,
  SessionQueueClientError,
  type SessionQueueClientConnection,
} from "@codant/api/session-queue-client";
import {
  INPUT_QUEUE_REJECTED_CODE,
  INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE,
} from "@codant/api/session-queue-protocol";
import { QueuePanel, type QueuePanelState } from "../../src/tui/queue-panel.js";
import type { DaemonHook } from "../../src/tui/daemon-types.js";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import { useDaemonInputQueue } from "../../src/tui/daemon-input-queue.js";
import { fakeStdin, StandardTarget } from "./streams.js";
import type { ScreenProps } from "../../src/tui/view.js";
import { ambiguousLocalCommand } from "../../src/tui/root-local-commands.js";

const input: QueuedInputSnapshot = {
  sessionId: "RAM-session",
  inputId: "00000000-0000-4000-8000-000000000001",
  submissionId: "00000000-0000-4000-8000-000000000002",
  revision: 2,
  mode: "interrupt-send",
  source: "cli",
  delivery: "paused",
  taskOutcome: "none",
  physicalState: "none",
  adoption: "none",
  permissionCeiling: "confirm",
  contentSha256: "a".repeat(64),
  contentBytes: 512,
  textBytes: 80,
  imageCount: 1,
  fileCount: 1,
  preview: "保留原输入，不自动重发",
  createdAt: 1000,
  updatedAt: 1000,
  target: { sessionId: "RAM-session", taskId: "task-A", agentId: "ant-A", generation: 3 },
};
const panel: QueuePanelState = {
  open: true,
  revision: 7,
  selected: 0,
  detail: false,
  scroll: 0,
  busy: false,
  moving: undefined,
  content: undefined,
  operations: [
    {
      sessionId: input.sessionId,
      instanceId: "RAM-daemon",
      inputId: input.inputId,
      operationId: "00000000-0000-4000-8000-000000000003",
      revision: 2,
      submissionId: input.submissionId,
    },
  ],
  value: {
    phase: "ready",
    sessionId: input.sessionId,
    page: { queueVersion: 8, data: [input] },
    activity: {
      sessionId: input.sessionId,
      queueVersion: 8,
      guidanceOpen: false,
      activity: {
        sessionId: input.sessionId,
        kind: "message",
        origin: "session",
        phase: "stopping",
        ...(input.target === undefined ? {} : { identity: input.target }),
      },
    },
  },
};

const screenProps = (layout: ScreenProps["layout"], state: QueuePanelState): ScreenProps => ({
  layout,
  ascii: false,
  accent: undefined,
  brandFrame: 0,
  cwd: "RAM/workspace",
  version: "fixture",
  probe: { status: "ok" },
  approval: undefined,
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
  inputQueue: state,
});

it("saved queue keeps its original page when the observer changes during a body read", async () => {
  const entry = {
    sessionId: "legacy-session",
    inputId: input.inputId,
    revision: input.revision,
    delivery: input.delivery,
    taskOutcome: input.taskOutcome,
    physicalState: input.physicalState,
    adoption: input.adoption,
    preview: input.preview,
    contentSha256: input.contentSha256,
    contentBytes: input.contentBytes,
  };
  let present = true;
  let resolveBody!: (value: { text: string }) => void;
  const savedPage = vi.fn(async () => ({ entries: [entry] }));
  const savedBody = vi.fn(
    () => new Promise<{ text: string }>((resolve) => (resolveBody = resolve)),
  );
  const observer = {
    sessionId: input.sessionId,
    get current() {
      return present;
    },
    savedPage,
    savedBody,
  };
  const daemon = {
    state: { permissionMode: "confirm" },
    inputQueue: { state: panel.value, capture: () => observer },
  } as unknown as DaemonHook;
  const queue = new QueuePanel(
    () => undefined,
    () => undefined,
    true,
  );
  queue.open(daemon);
  queue.handle("g", {} as never, undefined);
  await Promise.resolve();
  await Promise.resolve();
  expect(queue.state.saved?.page?.entries).toEqual([entry]);
  expect(savedPage).toHaveBeenCalledTimes(1);
  queue.handle("b", {} as never, { revision: queue.state.revision - 1, inputId: entry.inputId });
  expect(savedBody).not.toHaveBeenCalled();
  queue.handle("w", {} as never, { revision: queue.state.revision, inputId: entry.inputId });
  queue.handle("b", {} as never, { revision: queue.state.revision, inputId: entry.inputId });
  expect(savedBody).toHaveBeenCalledTimes(1);
  present = false;
  queue.sync({ phase: "disconnected" });
  resolveBody({ text: "LATE ORIGINAL BODY" });
  await Promise.resolve();
  await Promise.resolve();
  expect(queue.state.saved?.body).toBeUndefined();
  expect(queue.state.saved?.page?.entries).toEqual([entry]);
  expect(queue.state.saved?.notice).toContain("Reopen the queue");
  expect(ambiguousLocalCommand("/queue\nsaved")).toBe(true);
});

it.each([false, true])(
  "DDD33 unsupported queue panel never adopts a replacement connection (ASCII %s)",
  (ascii) => {
    let originalCurrent = true;
    const originalPair = {};
    const original = {
      pair: originalPair,
      current: () => originalCurrent,
    } as unknown as NonNullable<DaemonHook["inputQueue"]["unsupported"]>;
    const replacementPair = {};
    const replacement = {
      pair: replacementPair,
      current: () => true,
    } as unknown as NonNullable<DaemonHook["inputQueue"]["unsupported"]>;
    const daemon = {
      state: { permissionMode: "confirm" },
      inputQueue: {
        state: { phase: "unsupported", sessionId: "original-session" },
        capture: () => undefined,
        unsupported: original,
      },
    } as unknown as DaemonHook;
    const queue = new QueuePanel(
      () => undefined,
      () => undefined,
      ascii,
    );
    queue.open(daemon);
    expect(queue.state.value).toMatchObject({ phase: "unsupported" });
    expect(queue.state.value.sessionId).toBeUndefined();
    expect(queue.state.notice).toBeUndefined();

    originalCurrent = false;
    queue.sync({ phase: "unsupported", sessionId: "replacement-session" }, replacement);
    expect(queue.state.value.phase).toBe("disconnected");
    expect(queue.state.notice).toContain(ascii ? "The original session changed" : "原现场已变化");
    queue.sync({ phase: "unsupported", sessionId: "replacement-session" }, replacement);
    expect(queue.state.value.phase).toBe("disconnected");
    expect(daemon.state.permissionMode).toBe("confirm");
  },
);

it("DDD33 unsupported panel keeps connection capability across session changes", async () => {
  vi.stubEnv("DEV", "false");
  const { render, Text } = await import("ink");
  const sent = vi.fn((): never => {
    throw new Error("Queue panel must not send an input");
  });
  const pair = { client: { supported: false, activity: sent }, body: { send: sent } };
  const client = { connected: true, inputQueue: pair };
  const clientRef = { current: client as unknown as TuiDaemonClient | undefined };
  const sessionRef: { current: string | undefined } = { current: undefined };
  const sessionChangeRef: { current: symbol | undefined } = { current: undefined };
  let generation = {};
  let busy = false;
  const sessionOwner = () => {
    const originalGeneration = generation,
      originalSession = sessionRef.current;
    return {
      owner: originalGeneration,
      isCurrent: () => generation === originalGeneration && sessionRef.current === originalSession,
    };
  };
  const panel = new QueuePanel(
    () => undefined,
    () => undefined,
  );
  let current: ReturnType<typeof useDaemonInputQueue> | undefined;
  let rerender: () => void = () => {
    throw new Error("Original Ink fixture is not mounted");
  };
  function Probe() {
    const [, setRevision] = useState(0);
    rerender = () => setRevision((revision) => revision + 1);
    const inputQueue = useDaemonInputQueue(
      clientRef,
      sessionRef,
      { status: "connected", sessionId: sessionRef.current, busy },
      sessionOwner,
      sessionChangeRef,
    );
    current = inputQueue;
    useEffect(
      () => panel.sync(inputQueue.state, inputQueue.unsupported),
      [inputQueue.state, inputQueue.unsupported],
    );
    return createElement(Text, null, "RAM queue panel");
  }
  const input = fakeStdin(),
    output = new StandardTarget(80, 24),
    errors = new StandardTarget(80, 24);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((done) => stream.once("close", done)),
  );
  let app: ReturnType<typeof render> | undefined, exited: Promise<void> | undefined;
  try {
    app = render(createElement(Probe), {
      stdin: input,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: errors as unknown as NodeJS.WriteStream,
      interactive: false,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    exited = app.waitUntilExit();
    void exited.catch(() => {});
    await vi.waitFor(() => expect(current?.unsupported?.current()).toBe(true));
    const open = () =>
      panel.open({
        state: { permissionMode: "confirm" },
        inputQueue: current,
      } as unknown as DaemonHook);
    open();
    expect(panel.state.value.phase).toBe("unsupported");
    expect(panel.state.value.sessionId).toBeUndefined();

    sessionRef.current = "session-A";
    generation = {};
    rerender();
    await vi.waitFor(() => expect(current?.state.sessionId).toBe("session-A"));
    expect(panel.state.value.phase).toBe("unsupported");
    expect(panel.state.value.sessionId).toBeUndefined();
    expect(panel.state.notice).toBeUndefined();
    sessionRef.current = "session-B";
    generation = {};
    rerender();
    await vi.waitFor(() => expect(current?.state.sessionId).toBe("session-B"));
    expect(panel.state.value.phase).toBe("unsupported");
    expect(panel.state.value.sessionId).toBeUndefined();
    expect(panel.state.notice).toBeUndefined();
    sessionRef.current = "session-A";
    generation = {};
    rerender();
    await vi.waitFor(() => expect(current?.state.sessionId).toBe("session-A"));
    expect(panel.state.value.phase).toBe("unsupported");
    expect(panel.state.value.sessionId).toBeUndefined();
    expect(panel.state.notice).toBeUndefined();

    const previousState = current?.state;
    generation = {};
    busy = true;
    rerender();
    await vi.waitFor(() => expect(current?.state).not.toBe(previousState));
    expect(panel.state.value.phase).toBe("unsupported");
    expect(panel.state.value.sessionId).toBeUndefined();
    expect(panel.state.notice).toBeUndefined();

    client.inputQueue = { client: { supported: false, activity: sent }, body: { send: sent } };
    rerender();
    await vi.waitFor(() => expect(panel.state.value.phase).toBe("disconnected"));
    expect(panel.state.notice).toBeDefined();
    expect(sent).not.toHaveBeenCalled();
  } finally {
    const failures: unknown[] = [];
    try {
      app?.unmount();
      if (exited) await exited;
    } catch (error) {
      failures.push(error);
    }
    for (const stream of [input, output, errors]) stream.destroy();
    try {
      await Promise.all(closed);
    } catch (error) {
      failures.push(error);
    }
    vi.unstubAllEnvs();
    if (failures.length) throw new AggregateError(failures, "RAM queue panel did not close");
  }
});

it("checks a local original without selecting a session and fences a pending session change", async () => {
  vi.stubEnv("DEV", "false");
  const { render, Text } = await import("ink");
  const pair = { client: { supported: true } };
  const client = { connected: true, inputQueue: pair } as unknown as TuiDaemonClient;
  const clientRef: { current: TuiDaemonClient | undefined } = { current: client };
  const sessionRef: { current: string | undefined } = { current: undefined };
  const sessionChangeRef: { current: symbol | undefined } = { current: undefined };
  let generation = {};
  const sessionOwner = () => {
    const originalGeneration = generation,
      originalSession = sessionRef.current;
    return {
      owner: originalGeneration,
      isCurrent: () => generation === originalGeneration && sessionRef.current === originalSession,
    };
  };
  let current: ReturnType<typeof useDaemonInputQueue> | undefined;
  function Probe() {
    current = useDaemonInputQueue(
      clientRef,
      sessionRef,
      { status: "connected", sessionId: sessionRef.current, busy: false },
      sessionOwner,
      sessionChangeRef,
    );
    return createElement(Text, null, "RAM original check");
  }
  const input = fakeStdin(),
    output = new StandardTarget(80, 24),
    errors = new StandardTarget(80, 24);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((done) => stream.once("close", done)),
  );
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let delayed = false;
  const checkOriginal = vi.fn(
    async (actualClient: TuiDaemonClient, operationId: string, isCurrent: () => boolean) => {
      expect(actualClient).toBe(client);
      expect(operationId).toBe("original-operation");
      expect(isCurrent()).toBe(true);
      if (delayed) {
        entered();
        await hold;
      }
      return { sessionId: "session-A" };
    },
  );
  const drafts = { checkOriginal } as unknown as Parameters<
    ReturnType<typeof useDaemonInputQueue>["check"]
  >[0];
  let app: ReturnType<typeof render> | undefined, exited: Promise<void> | undefined;
  try {
    app = render(createElement(Probe), {
      stdin: input,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: errors as unknown as NodeJS.WriteStream,
      interactive: false,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    exited = app.waitUntilExit();
    await vi.waitFor(() => expect(current).toBeDefined());
    const queue = current as ReturnType<typeof useDaemonInputQueue> | undefined;
    if (queue === undefined) throw new Error("Original input queue is not mounted");
    sessionChangeRef.current = Symbol("switching");
    await expect(queue.check(drafts, "original-operation")).rejects.toThrow("现场未就绪");
    expect(checkOriginal).not.toHaveBeenCalled();
    sessionChangeRef.current = undefined;
    expect(await queue.check(drafts, "original-operation")).toMatchObject({
      sessionId: "session-A",
      sameSession: false,
    });
    delayed = true;
    const checking = queue.check(drafts, "original-operation");
    await started;
    generation = {};
    sessionRef.current = "session-B";
    sessionRef.current = undefined;
    release();
    expect(await checking).toBeUndefined();
    expect(checkOriginal).toHaveBeenCalledTimes(2);
  } finally {
    release();
    app?.unmount();
    if (exited) await exited;
    for (const stream of [input, output, errors]) stream.destroy();
    await Promise.all(closed);
    vi.unstubAllEnvs();
  }
});

it.each([
  "resume",
  "requeue",
  "unproven",
  "claim",
  "refresh",
  "disconnected",
  "not-sent",
  "rejected",
] as const)(
  "DDD33 resume order notice is scoped to the direct operation (%s)",
  async (scenario) => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("NO_COLOR", "1");
    try {
      const [{ renderToString }, { computeLayout }, { fitScreenModel, TuiView }] =
        await Promise.all([
          import("ink"),
          import("../../src/tui/layout.js"),
          import("../../src/tui/view.js"),
        ]);
      const selected: QueuedInputSnapshot = {
        ...input,
        mode: scenario === "requeue" ? "interrupt-send" : "queue",
        preview: "Saved input B",
      };
      const prior: QueuedInputSnapshot = {
        ...input,
        inputId: "00000000-0000-4000-8000-000000000011",
        preview: "Prior input A",
        taskOutcome: "unknown",
        physicalState: "unknown",
      };
      const page = { queueVersion: 8, data: [prior, selected] };
      const genericFailure = ["unproven", "not-sent", "rejected"].includes(scenario);
      for (const ascii of scenario === "resume" || genericFailure ? [false, true] : [true]) {
        const reject = new Error("RAM transport rejection");
        const proofError = new SessionQueueClientError(
          "rejected",
          { sessionId: input.sessionId, inputId: input.inputId, operationId: prior.inputId },
          reject,
          undefined,
          true,
        );
        let rpcError: ReturnType<NonNullable<SessionQueueClientConnection["getRpcError"]>>;
        const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
          expect(method).toBe("session/inputResume");
          expect(params).toMatchObject({
            sessionId: selected.sessionId,
            inputId: selected.inputId,
            expectedRevision: selected.revision,
            expectedQueueVersion: page.queueVersion,
            action: scenario === "requeue" ? "requeue" : "resume",
          });
          if (scenario === "refresh")
            return {
              queueVersion: 9,
              operationId: params.operationId,
              input: { ...selected, revision: selected.revision + 1 },
            };
          rpcError = {
            code: INPUT_QUEUE_REJECTED_CODE,
            message:
              scenario === "rejected" ? "Queue conflict" : INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE,
            data: {
              version: 1,
              outcome: "not_recorded",
              reason: "conflict",
              method,
              sessionId: params.sessionId,
              inputId: params.inputId,
              operationId: scenario === "unproven" ? prior.inputId : params.operationId,
            },
          };
          if (scenario === "disconnected") {
            observer.current = false;
            localPanel.sync({ phase: "unsupported", sessionId: "replacement-session" });
          }
          throw reject;
        });
        const client = createSessionQueueClient({
          supportsInputQueue: true,
          interactive: true,
          isCurrent: () => true,
          isNotSent: (error) => scenario === "not-sent" && error === reject,
          call,
          getRpcError: (error) => (error === reject ? rpcError : undefined),
        });
        const observer = {
          sessionId: selected.sessionId,
          instanceId: "RAM-daemon",
          current: true,
          pair: { client },
          claim: vi.fn(async () => {
            if (scenario === "claim") throw proofError;
          }),
          refresh: vi.fn(async () => {
            if (scenario === "refresh") throw proofError;
          }),
        };
        const report = vi.fn();
        const localPanel = new QueuePanel(() => undefined, report, ascii);
        localPanel.open({
          state: { permissionMode: "confirm" },
          inputQueue: { capture: () => observer, state: { ...panel.value, page } },
        } as unknown as DaemonHook);
        const layout = computeLayout({ columns: 32, rows: 16, hasMessages: false });
        const model = () => fitScreenModel({ ...screenProps(layout, localPanel.state), ascii });
        type Key = Parameters<QueuePanel["handle"]>[1];
        const press = (text: string, key: Partial<Key> = {}) =>
          localPanel.handle(text, key as Key, model().queueSelection);
        press("", { downArrow: true });
        expect(localPanel.selected?.inputId).toBe(selected.inputId);
        press(scenario === "requeue" ? "t" : "s");
        await vi.waitFor(() => expect(localPanel.state.busy).toBe(false));

        expect(call).toHaveBeenCalledTimes(scenario === "claim" ? 0 : 1);
        expect(observer.refresh).toHaveBeenCalledTimes(scenario === "refresh" ? 1 : 0);
        if (scenario === "disconnected") expect(localPanel.state.value.phase).toBe("disconnected");
        else expect(localPanel.state.value.page).toEqual(page);
        expect(localPanel.state.operations).toHaveLength(scenario === "unproven" ? 1 : 0);
        if (scenario === "unproven")
          expect(localPanel.state.operations[0]?.operationId).toBe(
            call.mock.calls[0]?.[1].operationId,
          );
        const notices: Partial<Record<typeof scenario, string>> = {
          resume: ascii ? "No resume. Prior result unknown" : "本次未恢复，前项结果未知。",
          unproven: ascii
            ? "Unknown. Check ID. No resend"
            : "输入操作结果未确认，请用原操作ID查回；勿重复提交。",
          "not-sent": ascii
            ? "Not sent. Keep draft and ID."
            : "输入操作尚未发送，请保留原稿及原ID。",
          rejected: ascii
            ? "Rejected. Refresh the queue."
            : "输入操作已明确拒绝且未记录，请保留原稿并刷新后明确发起新操作。",
        };
        const notice = notices[scenario] ?? "Queue outcome unconfirmed. State kept.";
        expect(localPanel.state.notice).toBe(notice);
        expect(report).toHaveBeenLastCalledWith(notice);
        if (scenario === "resume" || (genericFailure && ascii)) {
          const frame = renderToString(
            createElement(TuiView, { model: model(), accent: undefined }),
            {
              columns: 32,
            },
          );
          expect(frame).toContain(notice);
          expect(frame).toContain("Saved input B");
          if (process.env.CODANT_DDD33_PRINT_FRAME === "1")
            process.stdout.write(
              `BEGIN DDD33 ${scenario === "resume" ? (ascii ? "ascii" : "zh") : scenario}\n${frame}\nEND DDD33\n`,
            );
        }
        if (scenario === "refresh") expect(report).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each(["current", "saved"] as const)(
  "WIKI-116 %s queue detail reverses immediately after reaching the end",
  async (source) => {
    vi.stubEnv("DEV", "false");
    vi.stubEnv("NO_COLOR", "1");
    onTestFinished(() => vi.unstubAllEnvs());
    const [{ renderToString }, { computeLayout }, { fitScreenModel, TuiView }] = await Promise.all([
      import("ink"),
      import("../../src/tui/layout.js"),
      import("../../src/tui/view.js"),
    ]);
    const body = {
      text: Array.from({ length: 24 }, (_, index) => `Original line ${index}`).join("\n"),
      images: [],
      files: [],
    };
    const readBody = vi.fn(async () => body);
    const observer = {
      current: true,
      sessionId: input.sessionId,
      pair: { body: { read: readBody } },
      savedPage: async () => ({ entries: [input] }),
      savedBody: readBody,
    };
    const queue = new QueuePanel(vi.fn(), vi.fn(), true);
    queue.open({
      state: { permissionMode: "confirm" },
      inputQueue: { state: panel.value, capture: () => observer },
    } as unknown as DaemonHook);
    const columns = 60;
    const initialRows = source === "saved" ? 14 : 19;
    let rows = initialRows;
    const model = () =>
      fitScreenModel({
        ...screenProps(computeLayout({ columns, rows, hasMessages: false }), queue.state),
        ascii: true,
      });
    const visibleBody = () =>
      renderToString(createElement(TuiView, { model: model(), accent: undefined }), { columns })
        .split("\n")
        .filter((line) => line.startsWith("Original line"));
    type Key = Parameters<QueuePanel["handle"]>[1];
    const press = (text: string, key: Partial<Key> = {}) =>
      queue.handle(text, key as Key, model().queueSelection);
    if (source === "saved") {
      press("g");
      await vi.waitFor(() => expect(queue.state.saved?.page?.entries).toEqual([input]));
    }
    press("b");
    await vi.waitFor(() => {
      expect(
        source === "saved" ? queue.state.saved?.body?.text : queue.state.content?.body.text,
      ).toBe(body.text);
    });
    for (let index = 0; index < 10; index++) press("", { pageDown: true });
    expect(visibleBody().at(-1)?.trim()).toBe("Original line 23");

    const endProof = model().queueSelection;
    const firstAtEnd = Number(visibleBody()[0]?.trim().split(" ").at(-1));
    press("", { upArrow: true });
    const afterUp = visibleBody().map((line) => line.trim());
    expect(afterUp[0]).toBe(`Original line ${firstAtEnd - 1}`);
    if (source === "saved")
      expect(afterUp.join("\n")).toMatchInlineSnapshot(`
        "Original line 16
        Original line 17
        Original line 18
        Original line 19
        Original line 20
        Original line 21
        Original line 22"
      `);
    queue.handle("", { pageUp: true } as Key, endProof);
    expect(visibleBody().map((line) => line.trim())).toEqual(afterUp);

    rows = 8;
    const hiddenRevision = queue.state.revision;
    press("", { pageDown: true });
    expect(queue.state.revision).toBe(hiddenRevision);

    rows = initialRows + 5;
    expect(visibleBody().at(-1)?.trim()).toBe("Original line 23");
    press("", { pageUp: true });
    expect(visibleBody().at(-1)?.trim()).toBe(
      source === "saved" ? "Original line 18" : "Original line 19",
    );
    expect(readBody).toHaveBeenCalledTimes(1);
  },
);

it("S5 queue renders original states and complete-body tail with bounded Ink frames and keeps approval priority", async () => {
  // Ink 7.1.1's reconciler optionally imports network DevTools when DEV=true.
  // Guard before either Ink or view is imported; this test never calls Ink.render().
  vi.stubEnv("DEV", "false");
  vi.stubEnv("NO_COLOR", "1");
  try {
    const [{ renderToString }, { computeLayout }, { fitScreenModel, TuiView }] = await Promise.all([
      import("ink"),
      import("../../src/tui/layout.js"),
      import("../../src/tui/view.js"),
    ]);
    const props = (columns: number, rows: number, state = panel): ScreenProps =>
      screenProps(computeLayout({ columns, rows, hasMessages: false }), state);
    const render = (p: ScreenProps, columns: number, rows: number) => {
      const model = fitScreenModel(p);
      expect(model.lines.length).toBeLessThanOrEqual(rows - 1);
      expect(
        model.lines.every(
          (line) => stringWidth(line.map((seg) => seg.text).join("")) <= columns - 1,
        ),
      ).toBe(true);
      const output = renderToString(createElement(TuiView, { model, accent: undefined }), {
        columns,
      });
      expect(output).not.toContain("iVBORw==");
      return { model, output };
    };
    const list = render(props(80, 24), 80, 24);
    expect(list.model.queueSelection).toEqual({ revision: 7, inputId: input.inputId });
    expect(list.output).toContain("共享输入队列");
    expect(list.output).toContain("stopping");
    expect(list.output).toContain("paused");
    expect(list.output).toMatchSnapshot("original queue list");

    const detail: QueuePanelState = {
      ...panel,
      detail: true,
      scroll: Number.MAX_SAFE_INTEGER,
      content: {
        input,
        body: {
          text: "原始长正文\n".repeat(30) + "BODY_END",
          images: [{ mime: "image/png", dataB64: "iVBORw==" }],
          files: [{ path: "original.txt" }],
          intent: "message",
          operation: { kind: "init" },
        },
      },
    };
    const tail = render(props(80, 24, detail), 80, 24);
    expect(tail.output).toContain("BODY_END");
    expect(tail.output).toContain("original.txt");
    expect(tail.output).toContain("init");
    expect(tail.output).toContain("完整数据已保留");
    expect(tail.output).toMatchSnapshot("complete original body tail");

    const narrow = render(props(40, 16), 40, 16);
    expect(narrow.output).toContain("共享输入队列");
    expect(narrow.model.queueSelection?.inputId).toBe(input.inputId);
    expect(narrow.output).toMatchSnapshot("narrow queue frame");

    // Queue actions must remain discoverable after fitting both terminal widths;
    // a long single footer previously hid every one of these original controls.
    for (const output of [list.output, tail.output, narrow.output]) {
      for (const action of ["p暂停", "s恢复", "w撤回", "r首页", "n下一页", "o查原操作"])
        expect(output).toContain(action);
    }

    const asciiProps = (columns: number, rows: number, state = panel): ScreenProps => ({
      ...props(columns, rows, state),
      ascii: true,
    });
    const asciiList = render(asciiProps(80, 24), 80, 24);
    expect(asciiList.model.queueSelection).toEqual(list.model.queueSelection);
    const saved = {
      ...panel,
      saved: {
        selected: 0,
        detail: true,
        scroll: 0,
        busy: false,
        body: { text: "原始草稿\nORIGINAL_LINE", images: 1, files: ["docs/保留.md"] },
        page: {
          view: "list" as const,
          scopeSessionId: input.sessionId,
          subscriptionId: input.submissionId,
          instanceId: "RAM-daemon",
          entries: [{ ...input, sessionId: "legacy-no-standard-history" }],
        },
      },
    };
    const savedFrame = render(asciiProps(80, 24, saved), 80, 24);
    expect(savedFrame.output).toContain("Read only");
    expect(savedFrame.output).toContain("legacy-no-standard-history");
    expect(savedFrame.output).toContain("ORIGINAL_LINE");
    expect(savedFrame.output).not.toContain("pause s resume");
    expect(savedFrame.output).toMatchSnapshot("read-only saved original body");
    const savedNarrow = render(
      asciiProps(32, 16, { ...saved, saved: { ...saved.saved, detail: false } }),
      32,
      16,
    );
    expect(savedNarrow.model.queueSelection?.inputId).toBe(input.inputId);
    expect(savedNarrow.output).toContain("Enter");
    expect(savedNarrow.output).toMatchSnapshot("read-only saved list at 32 columns");
    expect(asciiList.output).toContain(input.preview);
    expect(asciiList.output.replace(input.preview, "")).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(asciiList.output).toMatchSnapshot("ASCII queue list with original preview");

    const asciiNarrow = render(
      asciiProps(40, 16, {
        ...panel,
        notice: "Unconfirmed. No automatic resend.",
        value: {
          ...panel.value,
          page: {
            queueVersion: 8,
            data: [{ ...input, preview: "A long original input name with spaces" }],
          },
        },
      }),
      40,
      16,
    );
    expect(asciiNarrow.model.queueSelection).toEqual(list.model.queueSelection);
    expect(asciiNarrow.output).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(asciiNarrow.output).toContain("Unconfirmed. No automatic resend.");
    for (const command of ["p pause", "s resume", "w withdraw", "o check", "r first", "n next"])
      expect(asciiNarrow.output).toContain(command);
    expect(asciiNarrow.output).toMatchSnapshot("narrow ASCII queue frame");

    const pendingOperation = panel.operations[0];
    if (!pendingOperation) throw new Error("Missing original queue operation");
    const rejectedOrder = new SessionQueueClientError(
      "rejected",
      {
        sessionId: input.sessionId,
        inputId: input.inputId,
        operationId: pendingOperation.operationId,
      },
      undefined,
      undefined,
      true,
    );
    const localPanel = new QueuePanel(
      () => undefined,
      () => undefined,
      true,
    );
    const observer = {
      sessionId: input.sessionId,
      current: true,
      refresh: () => Promise.reject(rejectedOrder),
    };
    localPanel.open({
      state: { permissionMode: "confirm" },
      inputQueue: { capture: () => observer, state: panel.value },
    } as unknown as DaemonHook);
    await localPanel.read();
    const refused = render(asciiProps(40, 16, localPanel.state), 40, 16);
    expect(refused.output).toContain("Queue outcome unconfirmed. State kept.");
    expect(refused.model.queueSelection?.inputId).toBe(input.inputId);
    expect(refused.output).toMatchSnapshot("ASCII queue order rejection");

    const asciiDetails = render(asciiProps(80, 24, { ...panel, detail: true }), 80, 24);
    expect(asciiDetails.output).toContain("Delivery paused | Task none | Physical none");
    expect(asciiDetails.output).toContain("o check, no resend");
    expect(asciiDetails.output).toMatchSnapshot("ASCII original operation details");
    const asciiTail = render(asciiProps(80, 24, detail), 80, 24);
    expect(asciiTail.output).toContain("BODY_END");
    expect(asciiTail.output).toContain("full data retained");
    expect(asciiTail.output).toContain("original.txt");
    expect(asciiTail.output).toContain("原始长正文");

    const unsupported = render(
      asciiProps(80, 24, { ...panel, value: { phase: "unsupported" } }),
      80,
      24,
    );
    expect(unsupported.output).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(unsupported.model.queueSelection).toBeUndefined();
    expect(unsupported.output).toMatchSnapshot("ASCII unsupported connection");

    const externalReason = "上游错误 原文";
    const failed = render(
      asciiProps(80, 24, { ...panel, value: { phase: "failed", reason: externalReason } }),
      80,
      24,
    );
    expect(failed.output).toContain(externalReason);
    expect(failed.output.replace(externalReason, "")).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(failed.model.queueSelection).toBeUndefined();

    const approval = render(
      {
        ...props(80, 24),
        approval: { approvalId: "preview", tool: "RAM read-only preview", path: "original.txt" },
      },
      80,
      24,
    );
    expect(approval.model.queueSelection).toBeUndefined();
    expect(approval.model.approvalActionVisible).toBe(true);
    expect(approval.output).not.toContain("共享输入队列");
  } finally {
    vi.unstubAllEnvs(); // Restores two process-local display flags; no product cleanup.
  }
});
