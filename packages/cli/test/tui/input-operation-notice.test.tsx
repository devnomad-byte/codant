import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { createElement } from "react";
import { render, Text } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import {
  sessionQueueMutationResponseSchema,
  type SessionQueueCommand,
  type QueuedInputBody,
} from "@codant/api/session-queue-protocol";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import { createTuiInputQueue } from "../../src/tui/connection-input-queue.js";
import type { DaemonHook, TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { useDaemonSender } from "../../src/tui/daemon-sender.js";
import { useDaemonMessages } from "../../src/tui/daemon-messages.js";
import { useDaemonDraft } from "../../src/tui/daemon-draft.js";
import { TuiInputViews } from "../../src/tui/daemon-input-views.js";
import { useQueueOriginals } from "../../src/tui/queue-originals.js";
import { Composer } from "../../src/tui/composer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ImageDraft } from "../../src/tui/image-draft.js";
import { fakeStdin, StandardTarget } from "./streams.js";
import { RamOutbox } from "./ram-outbox.js";

// Real sender, retained originals, strict queue/body clients, message hooks and Ink run.
// Only the RPC call boundary and unused image/host ports are RAM substitutes. All streams
// are owned here; no socket, model, filesystem, command, native helper or cleanup script runs.
type Receipt = ReturnType<typeof sessionQueueMutationResponseSchema.parse>;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cleanups: (() => Promise<void>)[] = [];
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("RAM fixture value missing");
  return value;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(ascii = false) {
  const uploads = new Map<string, { bytes: number; sha256: string; chunks: Buffer[] }>();
  const commits: {
    command: SessionQueueCommand;
    body: QueuedInputBody;
    gate: ReturnType<typeof deferred<Receipt>>;
  }[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const query = vi.fn<(params: Record<string, unknown>) => Promise<unknown>>(async () => ({
    view: "operation",
    sessionId: "first-session",
    operationId: uuid(999),
    result: { status: "unknown" },
  }));
  const options: Parameters<typeof useDaemonSender>[0] = {
    outbox: new RamOutbox(),
    permissionMode: "confirm",
    clientRef: { current: undefined },
    sessionIdRef: { current: "first-session" },
    sessionChangeRef: { current: undefined },
    recoveryRef: { current: undefined },
    busyRef: { current: false },
    activeTurnRef: { current: undefined },
    finishedTurnsRef: { current: new Set() },
    compactingRef: { current: false },
    renderedTurnRef: { current: undefined },
    onEventRef: { current: () => {} },
    setBusy: vi.fn(),
    flushDelta: vi.fn(),
    updateState: vi.fn(),
  };
  const reconnect = () => {
    const client = {
      connected: true,
      instanceId: uuid(10),
      supportsSubmissions: true,
    } as TuiDaemonClient;
    const pair = createTuiInputQueue(
      {
        supportsInputQueue: true,
        interactive: true,
        isCurrent: () => options.clientRef.current === client && client.connected,
        async call(method, params) {
          calls.push({ method, params });
          if (method === "session/claimInputControl")
            return { sessionId: params.sessionId, permissionCeiling: "confirm" };
          if (method === "session/inputList") return { queueVersion: 0, data: [] };
          if (method === "session/inputUpload/open") {
            const target = params.target as { command: SessionQueueCommand };
            uploads.set(target.command.operationId, {
              bytes: params.bytes as number,
              sha256: params.sha256 as string,
              chunks: [],
            });
            return { transferId: target.command.operationId, offset: 0 };
          }
          if (method === "session/inputUpload/append") {
            const upload = uploads.get(params.transferId as string);
            if (!upload) throw new Error("RAM upload missing");
            upload.chunks.push(Buffer.from(params.dataB64 as string, "base64"));
            return {
              transferId: params.transferId,
              offset: upload.chunks.reduce((n, chunk) => n + chunk.length, 0),
            };
          }
          if (method === "session/input") {
            const command = params.command as SessionQueueCommand;
            const upload = uploads.get(params.transferId as string);
            if (!upload) throw new Error("RAM body missing");
            const gate = deferred<Receipt>();
            commits.push({
              command,
              body: JSON.parse(Buffer.concat(upload.chunks).toString("utf8")) as QueuedInputBody,
              gate,
            });
            return gate.promise;
          }
          if (method === "session/inputGet") return query(params);
          throw new Error("Unexpected RAM RPC: " + method);
        },
      },
      () => {},
      (error) => {
        throw error;
      },
    );
    Object.assign(client, { inputQueue: pair });
    options.clientRef.current = client;
    return client;
  };
  reconnect();
  const composerRef = { current: new Composer("") },
    generation = { current: 0 };
  const images = { images: [], capturing: false, reset: vi.fn() } as unknown as ImageDraft;
  let sender!: ReturnType<typeof useDaemonSender>, messages!: ReturnType<typeof useDaemonMessages>;
  let draft!: ReturnType<typeof useDaemonDraft>, originals!: ReturnType<typeof useQueueOriginals>;
  const events: TuiDaemonEvent[] = [];
  function Probe() {
    messages = useDaemonMessages(ascii);
    options.onEventRef.current = (event) => {
      events.push(event);
      messages.onDaemonEvent(event);
    };
    sender = useDaemonSender(options);
    const capture = () => {
      const client = required(options.clientRef.current),
        sessionId = required(options.sessionIdRef.current);
      const pair = required(client.inputQueue);
      return {
        client,
        pair,
        sessionId,
        instanceId: client.instanceId,
        get current() {
          return (
            options.clientRef.current === client &&
            client.inputQueue === pair &&
            options.sessionIdRef.current === sessionId
          );
        },
      };
    };
    const daemon = {
      state: {
        status: "connected",
        sessionId: options.sessionIdRef.current,
        permissionMode: "confirm",
      },
      submit: sender.submit,
      durableInputs: sender.durableInputs,
      computer: { submission: () => undefined, handedOff: () => {} },
      inputQueue: {
        supported: true,
        capture,
        check: async (store: typeof sender.durableInputs, operationId: string) => {
          const observer = capture();
          const result = await store.checkOriginal(
            observer.client,
            operationId,
            () => observer.current,
          );
          if (!observer.current) return undefined;
          return { ...result, sameSession: observer.sessionId === result.sessionId };
        },
      },
    } as unknown as DaemonHook;
    originals = useQueueOriginals(
      daemon,
      composerRef,
      images,
      generation,
      messages.addMessage,
      () => {},
      messages.onDaemonEvent,
      messages.captureScene,
    );
    draft = useDaemonDraft({
      daemon,
      composerRef,
      draftGenerationRef: generation,
      pendingImages: [],
      capturing: false,
      clearImages: () => {},
      addMessage: messages.addMessage,
    });
    if (ascii) {
      const model = fitScreenModel({
        layout: computeLayout({ columns: 120, rows: 30, hasMessages: true }),
        ascii,
        accent: undefined,
        brandFrame: 0,
        cwd: "fixture",
        version: "fixture",
        probe: { status: "ok" },
        messages: messages.messages,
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
        compactCount: undefined,
        memoryOpen: false,
        sessionsOpen: false,
        sessionList: [],
        sessionCursor: 0,
        swarm: undefined,
        exitConfirm: false,
        screenReader: false,
        approval: undefined,
      });
      return createElement(TuiView, { model, accent: undefined });
    }
    return createElement(
      Text,
      null,
      messages.messages
        .map((message) => `${message.kind === "user" ? ">" : "·"} ${message.text}`)
        .join("\n"),
    );
  }
  const input = fakeStdin(),
    output = new StandardTarget(200, 40),
    errors = new StandardTarget(200, 40);
  const closes = [input, output, errors].map(
    (stream) => new Promise<void>((resolve) => stream.once("close", resolve)),
  );
  const app = render(createElement(Probe), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = app.waitUntilExit();
  cleanups.push(async () => {
    // Release any unfinished RAM response before tearing down the only three owned streams.
    for (const commit of commits) commit.gate.reject(new Error("RAM fixture closed"));
    app.unmount();
    await exited;
    input.destroy();
    output.destroy();
    errors.destroy();
    await Promise.all(closes);
  });
  await vi.waitFor(() => expect(sender).toBeDefined());
  return {
    options,
    calls,
    commits,
    query,
    events,
    reconnect,
    get sender() {
      return sender;
    },
    get messages() {
      return messages;
    },
    notices: () => messages.messages.filter((message) => message.inputOperationId !== undefined),
    send(text: string) {
      composerRef.current = new Composer(text);
      generation.current++;
      draft();
      return required(sender.durableInputs.list().at(-1));
    },
    submitDraft(text: string) {
      composerRef.current = new Composer(text);
      generation.current++;
      draft();
    },
    draftText: () => composerRef.current.text,
    check(operationId: string) {
      expect(originals.command(`/queue check ${operationId}`)).toBe(true);
    },
    command(text: string) {
      expect(originals.command(text)).toBe(true);
    },
    switchSession(sessionId: string, restore = false, preserveDraft = false) {
      options.sessionIdRef.current = sessionId;
      messages.onDaemonEvent(
        restore
          ? {
              kind: "session-restored",
              sessionId,
              restored: 0,
              preview: [],
              ...(preserveDraft ? { preserveDraft: true } : {}),
            }
          : { kind: "session-cleared", ...(preserveDraft ? { preserveDraft: true } : {}) },
      );
      app.rerender(createElement(Probe));
    },
    async frame() {
      await app.waitUntilRenderFlush();
      // Ink flushes stdout with an empty chunk; debug mode writes the complete frame before it.
      const frame = output.chunks.findLast((chunk) =>
        stripVTControlCharacters(chunk.toString("utf8")).trim(),
      );
      return stripVTControlCharacters(frame?.toString("utf8") ?? "").trim();
    },
    receipt(index: number): Receipt {
      const { command, body } = required(commits[index]),
        upload = required(uploads.get(command.operationId));
      return sessionQueueMutationResponseSchema.parse({
        queueVersion: index + 1,
        operationId: command.operationId,
        input: {
          sessionId: command.sessionId,
          inputId: command.inputId,
          submissionId: command.submissionId,
          revision: 1,
          mode: "queue",
          source: "cli",
          delivery: "queued",
          taskOutcome: "none",
          physicalState: "none",
          adoption: "none",
          permissionCeiling: "confirm",
          contentSha256: upload.sha256,
          contentBytes: upload.bytes,
          textBytes: Buffer.byteLength(body.text),
          imageCount: 0,
          fileCount: 0,
          preview: body.text.slice(0, 200),
          createdAt: 1,
          updatedAt: 1,
        },
      });
    },
  };
}

it("keeps a draft out of the supported shared queue while an original request is unconfirmed", async () => {
  const f = await fixture();
  const client = required(f.options.clientRef.current);
  const original = {
    client,
    sessionId: "first-session",
    submissionId: uuid(42),
    confirmed: false,
  };
  f.sender.pauseQueue(client, original.sessionId, "原请求结果未知", original);
  f.submitDraft("retain this draft");
  await vi.waitFor(() =>
    expect(
      f.events.some((event) => event.kind === "system" && event.text.includes("未转交共享队列")),
    ).toBe(true),
  );
  expect(f.draftText()).toBe("retain this draft");
  expect(f.sender.hasHeld(client, original.sessionId)).toBe(true);
  expect(original.confirmed).toBe(false);
  expect(f.sender.durableInputs.list()).toHaveLength(0);
  expect(f.calls).toEqual([]);
  expect(f.commits).toHaveLength(0);
  expect(await f.frame()).toContain("新输入留在草稿，未转交共享队列");
});

it("keeps delayed local draft reads in the transcript that requested them", async () => {
  const f = await fixture();
  type SavedList = Awaited<ReturnType<typeof f.sender.durableInputs.savedDrafts>>;
  type SavedDraft = Awaited<ReturnType<typeof f.sender.durableInputs.readSaved>>;
  const lateList = deferred<SavedList>();
  const list = vi
    .spyOn(f.sender.durableInputs, "savedDrafts")
    .mockReturnValueOnce(lateList.promise);
  f.command("/queue drafts");
  f.switchSession("second-session", false, true);
  f.switchSession("first-session", true, true);
  await vi.waitFor(() => expect(f.messages.messages[0]?.text).toBe("已恢复会话（0 条消息）"));
  const summary = [
    {
      recordedPhase: "attempted",
      status: "unknown",
      sessionId: "first-session",
      operationId: uuid(700),
      inputId: uuid(701),
      preview: "old list private text",
    },
  ] as unknown as SavedList;
  lateList.resolve(summary);
  await lateList.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await f.frame()).toMatchInlineSnapshot('"· 已恢复会话（0 条消息）"');

  const lateShow = deferred<SavedDraft>();
  const show = vi.spyOn(f.sender.durableInputs, "readSaved").mockReturnValueOnce(lateShow.promise);
  f.command(`/queue show ${uuid(700)}`);
  f.switchSession("third-session");
  await vi.waitFor(() => expect(f.messages.messages[0]?.text).toBe("已开新会话"));
  const saved = {
    recordedPhase: "attempted",
    status: "unknown",
    envelope: {
      sessionId: "first-session",
      operationId: uuid(700),
      inputId: uuid(701),
      submissionId: uuid(702),
      revision: 1,
      mode: "queue",
      body: { text: "old saved private text" },
    },
  } as unknown as SavedDraft;
  lateShow.resolve(saved);
  await lateShow.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await f.frame()).toMatchInlineSnapshot('"· 已开新会话"');

  const lateFailure = deferred<SavedList>();
  list.mockReturnValueOnce(lateFailure.promise);
  f.command("/queue drafts");
  f.switchSession("fourth-session");
  await vi.waitFor(() => expect(f.messages.messages[0]?.text).toBe("已开新会话"));
  lateFailure.reject(new Error("old read failure"));
  await lateFailure.promise.catch(() => undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await f.frame()).toMatchInlineSnapshot('"· 已开新会话"');

  show.mockResolvedValueOnce(saved);
  f.command(`/queue show ${uuid(700)}`);
  await vi.waitFor(() =>
    expect(
      f.messages.messages.some((message) => message.text.includes("old saved private text")),
    ).toBe(true),
  );
});

it("clears only a matching accepted original while a second concurrent original stays unknown without replay", async () => {
  const f = await fixture();
  const a = f.send("first original"),
    b = f.send("second original");
  await vi.waitFor(() => expect(f.notices()).toHaveLength(2));
  expect(
    (await f.frame())
      .replaceAll(a.operationId, "<operation A>")
      .replaceAll(b.operationId, "<operation B>"),
  ).toMatchInlineSnapshot(`
    "· 原稿已保存到本地，尚未确认后台入队。操作：<operation A>
    · 原稿已保存到本地，尚未确认后台入队。操作：<operation B>"
  `);
  await vi.waitFor(() => expect(f.commits).toHaveLength(1));
  required(f.commits[0]).gate.resolve(f.receipt(0));
  await vi.waitFor(() => expect(f.commits).toHaveLength(2));
  required(f.commits[1]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[1]?.phase).toBe("unconfirmed"));
  await vi.waitFor(() =>
    expect(f.notices().map((message) => message.inputOperationId)).toEqual([b.operationId]),
  );
  expect(f.sender.durableInputs.original(b.operationId)?.text).toBe("second original");
  expect(
    f.messages.messages.filter((message) => message.kind === "user").map((message) => message.text),
  ).toEqual(["first original"]);
  expect(f.notices()[0]?.copySource?.text).toContain("不会自动重发");
  expect(f.notices()[0]?.copySource?.text).toBe(f.notices()[0]?.text);
  const before = f.messages.messages;
  f.messages.onDaemonEvent({ kind: "input-notice-clear", operationId: a.operationId });
  f.messages.onDaemonEvent({ kind: "input-notice-clear", operationId: a.operationId });
  await vi.waitFor(() => expect(f.messages.messages).toEqual(before));
  expect(f.calls.filter((call) => call.method === "session/input")).toHaveLength(2);
  const finalFrame = await f.frame();
  expect(finalFrame).toContain("/queue check " + b.operationId);
  expect(finalFrame).toContain("> first original");
  expect(finalFrame).toContain("输入已保存到共享队列：" + a.inputId);
  expect(finalFrame).not.toContain("尚未确认后台入队。操作：" + a.operationId);
});

it.each(["operationId", "sessionId", "inputId", "submissionId"] as const)(
  "retains the original notice and body after a strict receipt with another %s",
  async (field) => {
    const f = await fixture(),
      a = f.send("identity guarded original");
    await vi.waitFor(() => expect(f.commits).toHaveLength(1));
    const receipt = f.receipt(0);
    if (field === "operationId") receipt.operationId = uuid(999);
    else receipt.input[field] = field === "sessionId" ? "other-session" : uuid(999);
    required(f.commits[0]).gate.resolve(receipt);
    await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("unconfirmed"));
    await vi.waitFor(() => expect(f.notices()[0]?.text).toContain("不会自动重发"));
    expect(f.notices()[0]?.inputOperationId).toBe(a.operationId);
    expect(f.sender.durableInputs.original(a.operationId)?.text).toBe("identity guarded original");
    expect(f.messages.messages.some((message) => message.kind === "user")).toBe(false);
    expect(f.events.some((event) => event.kind === "input-notice-clear")).toBe(false);
    expect(f.calls.filter((call) => call.method === "session/input")).toHaveLength(1);
  },
);

it("does not project a late original feedback into the newly selected session", async () => {
  const f = await fixture();
  f.send("previous session original");
  await vi.waitFor(() => expect(f.commits).toHaveLength(1));
  f.switchSession("next-session");
  required(f.commits[0]).gate.resolve(f.receipt(0));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("accepted"));
  await vi.waitFor(() =>
    expect(f.messages.messages.map((message) => message.text)).toEqual(["已开新会话"]),
  );
  expect(await f.frame()).toBe("· 已开新会话");
  expect(f.calls.filter((call) => call.method === "session/input")).toHaveLength(1);
});

it("renders the ASCII input receipt and updates the original tool row while preserving Unicode content", async () => {
  const f = await fixture(true);
  const original = f.send("用户原文");
  await vi.waitFor(() => expect(f.commits).toHaveLength(1));
  expect(f.notices()[0]?.text).toBe(
    "Draft saved locally. Daemon enqueue is unconfirmed. Operation: " + original.operationId,
  );
  required(f.commits[0]).gate.resolve(f.receipt(0));
  const receipt = "Input saved to the shared queue: " + original.inputId;
  await vi.waitFor(() =>
    expect(f.messages.messages.some((message) => message.text === receipt)).toBe(true),
  );
  expect(f.notices()).toHaveLength(0);

  f.messages.onDaemonEvent({
    kind: "tool-start",
    turnId: "previous",
    tool: "bash",
    antLabel: "ant-one",
  });
  f.messages.onDaemonEvent({
    kind: "tool-start",
    turnId: "current",
    tool: "bash",
    summary: "echo test",
  });
  await vi.waitFor(() =>
    expect(f.messages.messages.filter((message) => message.kind === "tool")).toHaveLength(2),
  );
  const runningId = f.messages.messages.find((message) => message.turnId === "current")?.id;
  f.messages.onDaemonEvent({
    kind: "tool-end",
    turnId: "current",
    tool: "bash",
    antLabel: "ant-two",
    preview: "工具原文",
  });
  f.messages.onDaemonEvent({ kind: "assistant-final", turnId: "current", text: "模型原文" });
  await vi.waitFor(() =>
    expect(f.messages.messages.find((message) => message.id === runningId)?.toolState).toBe("done"),
  );
  expect(f.messages.messages.find((message) => message.turnId === "previous")?.toolState).toBe(
    "running",
  );
  expect(f.messages.messages.filter((message) => message.kind === "tool")).toHaveLength(2);
  const frame = await f.frame();
  expect(
    frame
      .slice(frame.indexOf("> 用户原文"), frame.indexOf("\n---"))
      .replace(original.inputId, "<input id>"),
  ).toMatchInlineSnapshot(`
    "> 用户原文
    - Input saved to the shared queue: <input id>
    - [ant-one] bash...
    + [Tool] bash echo test
      工具原文
      模型原文"
  `);
});

it("renders the restored input cache notice in ASCII without hiding a fresh session gap", async () => {
  const f = await fixture(true);
  const source = new EventEmitter();
  const connection = {};
  const sessionId = "restored-session";
  const notices: TuiDaemonEvent[] = [];
  const call = vi.fn(async (method: string): Promise<unknown> => {
    if (method === "session/inputViewUnobserve") return { ok: true };
    throw new Error("Unexpected input view method: " + method);
  });
  const peer = Object.assign(source, {
    connected: true,
    instanceId: uuid(10),
    connectionIdentity: connection,
    call,
  }) as unknown as TuiDaemonClient;
  const observe = async (fresh: boolean, gap: boolean): Promise<void> => {
    call.mockResolvedValueOnce({
      sessionId,
      subscriptionId: uuid(11),
      epoch: uuid(12),
      version: 0,
      oldestRetainedVersion: 1,
      droppedThrough: 0,
      gap,
      historyUnknown: true,
      volatile: true,
      inputs: [],
    });
    const view = new TuiInputViews(
      peer,
      sessionId,
      uuid(10),
      connection,
      () => true,
      () => true,
      () => false,
      (event) => {
        notices.push(event);
        f.messages.onDaemonEvent(event);
      },
      fresh,
      { records: new Map(), units: 0 },
      [],
    );
    try {
      await view.start();
    } finally {
      view.stop();
    }
    expect(source.listenerCount("inputViewChanged")).toBe(0);
  };

  await observe(true, true);
  expect(notices).toEqual([
    {
      kind: "system",
      text: "部分其他客户端输入已离开实时视图，请查阅原会话历史。",
      asciiText:
        "Some inputs from other clients are outside the live view. See the original session history.",
    },
  ]);
  f.messages.onDaemonEvent({
    kind: "session-restored",
    sessionId,
    restored: 2,
    preview: [
      { role: "user", text: "原始输入" },
      { role: "assistant", text: "原始回答" },
    ],
  });
  await observe(false, false);
  expect(notices[1]).toEqual({
    kind: "system",
    text: "实时输入缓存不代表完整历史；较早内容请查看会话历史。",
    asciiText:
      "The live input cache may omit older entries. See session history for earlier messages.",
  });
  expect(call.mock.calls.map(([method]) => method)).toEqual([
    "session/inputViewObserve",
    "session/inputViewUnobserve",
    "session/inputViewObserve",
    "session/inputViewUnobserve",
  ]);
  await vi.waitFor(() =>
    expect(f.messages.messages.at(-1)?.text).toContain("The live input cache"),
  );
  const frame = await f.frame();
  expect(frame).toContain("> 原始输入");
  expect(frame).toContain("原始回答");
  expect(frame.split("\n").filter((line) => /Session restored|The live input cache/u.test(line)))
    .toMatchInlineSnapshot(`
    [
      "- Session restored (2 messages).",
      "- The live input cache may omit older entries. See session history for earlier messages.",
    ]
  `);
});

it("checks the same retained operation after reconnect, preserves unknowns and hands off its body exactly once", async () => {
  const f = await fixture(),
    a = f.send("recovered original");
  await vi.waitFor(() => expect(f.commits).toHaveLength(1));
  required(f.commits[0]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("unconfirmed"));
  f.reconnect(); // The old captured feedback owner is now fenced; /queue check uses the new observer.
  f.query.mockImplementation(async (params) => ({ ...params, result: { status: "unknown" } }));
  f.check(a.operationId);
  await vi.waitFor(() => expect(f.query).toHaveBeenCalledTimes(1));
  await vi.waitFor(() =>
    expect(f.messages.messages.some((message) => message.text.includes("原操作尚无确认回执"))).toBe(
      true,
    ),
  );
  expect(f.notices()).toHaveLength(1);
  expect(f.sender.durableInputs.original(a.operationId)?.text).toBe("recovered original");
  const wrong = f.receipt(0);
  wrong.input.submissionId = uuid(999);
  f.query.mockImplementation(async (params) => ({
    ...params,
    result: { status: "recorded", receipt: wrong },
  }));
  f.check(a.operationId);
  await vi.waitFor(() =>
    expect(
      f.messages.messages.some((message) =>
        message.text.includes("回执与原稿或实际发送正文不一致"),
      ),
    ).toBe(true),
  );
  expect(f.notices()).toHaveLength(1);
  expect(f.sender.durableInputs.original(a.operationId)?.text).toBe("recovered original");
  f.query.mockImplementation(async (params) => ({
    ...params,
    result: { status: "recorded", receipt: f.receipt(0) },
  }));
  f.check(a.operationId);
  await vi.waitFor(() => expect(f.notices()).toHaveLength(0));
  expect(
    f.messages.messages.filter((message) => message.kind === "user").map((message) => message.text),
  ).toEqual(["recovered original"]);
  expect(f.sender.durableInputs.original(a.operationId)).toBeUndefined();
  f.check(a.operationId);
  await vi.waitFor(() =>
    expect(
      f.messages.messages.filter(
        (message) =>
          message.text.startsWith("原操作已查回确认回执") && message.text.includes("没有重复发送"),
      ),
    ).toHaveLength(2),
  );
  expect(f.query).toHaveBeenCalledTimes(3); // Reuse the already confirmed in-memory receipt.
  expect(f.messages.messages.filter((message) => message.kind === "user")).toHaveLength(1);
  expect(f.calls.filter((call) => call.method === "session/input")).toHaveLength(1);
  expect(await f.frame()).toContain("> recovered original");
});

it("keeps a retained body when its explicit check outlives the original session observer", async () => {
  const f = await fixture(),
    a = f.send("do not transplant this original");
  await vi.waitFor(() => expect(f.commits).toHaveLength(1));
  required(f.commits[0]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("unconfirmed"));
  const check = deferred<unknown>();
  f.query.mockReturnValueOnce(check.promise);
  f.check(a.operationId);
  await vi.waitFor(() => expect(f.query).toHaveBeenCalledTimes(1));
  f.switchSession("next-session");
  check.resolve({
    view: "operation",
    sessionId: "first-session",
    operationId: a.operationId,
    result: { status: "recorded", receipt: f.receipt(0) },
  });
  await check.promise;
  await Promise.resolve();
  await vi.waitFor(() =>
    expect(f.messages.messages.map((message) => message.text)).toEqual(["已开新会话"]),
  );
  expect(f.sender.durableInputs.original(a.operationId)?.text).toBe(
    "do not transplant this original",
  );
  expect(f.calls.filter((call) => call.method === "session/input")).toHaveLength(1);
});
