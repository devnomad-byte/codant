import { buildSync, stop } from "esbuild";
import { createHash, webcrypto } from "node:crypto";
import { Script } from "node:vm";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

import { PanelHostController, type PanelHostPorts } from "../src/panel-host-controller.js";
import { renderWebviewHtml } from "../src/panel-html.js";
import type { PanelHistoryImageReply, PanelSnapshot } from "../src/panel-types.js";
import type { BridgeClient } from "../src/bridge-client.js";
import type { BridgeHandlers } from "../src/bridge-client.js";
import { BridgeCallError } from "../src/bridge-rpc-owner.js";
import { finishInputRead, mergeStartedInput } from "../src/panel-input-messages.js";
import { PanelReadController } from "../src/panel-read-controller.js";
import { PanelScene } from "../src/panel-scene.js";

const approvalBridge = vi.hoisted(() => ({
  clients: [] as Array<{
    connected: boolean;
    generation: number;
    handlers: BridgeHandlers;
    calls: unknown[];
    reply: (() => Promise<unknown>) | undefined;
    closeCalls: number;
  }>,
}));
// Only bridge transport is RAM. The real host callbacks and serialized webview bundle execute.
vi.mock("../src/bridge-client.js", () => ({
  BridgeClient: class {
    connected = false;
    generation = 1;
    negotiated = { supportsSubmission: true, capabilities: [] };
    calls: unknown[] = [];
    reply: (() => Promise<unknown>) | undefined;
    closeCalls = 0;
    constructor(
      _path: string,
      readonly handlers: BridgeHandlers,
    ) {
      approvalBridge.clients.push(this);
    }
    connect(): void {
      this.connected = true;
      this.handlers.onStatus("connected");
    }
    observe(): () => void {
      return () => undefined;
    }
    call(method: string, params: unknown): Promise<unknown> {
      this.calls.push({ method, params });
      if (this.reply === undefined) throw new Error("Unplanned RAM RPC");
      return this.reply();
    }
    close(): Promise<void> {
      this.closeCalls++;
      this.connected = false;
      return Promise.resolve();
    }
  },
}));

// Only DOM and VS Code's serialized page/host channel are substituted. The complete production
// webview bundle, host command parser, scene and controller execute; no socket, model or file IO.
const compiled = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/webview/main.js", import.meta.url))],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
}).outputFiles[0];
if (compiled === undefined) throw new Error("Webview compiler returned no output");
const bundle = compiled.text;
afterAll(() => stop());

class DomNode {
  children: DomNode[] = [];
  dataset: Record<string, string> = {};
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  readOnly = false;
  tabIndex = 0;
  scrollHeight = 0;
  scrollTop = 0;
  clientHeight = 0;
  readonly listeners = new Map<string, Array<() => void>>();
  constructor(readonly tag = "div") {}
  append(...nodes: DomNode[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: DomNode[]): void {
    this.children = nodes;
  }
  querySelector(): null {
    return null;
  }
  setAttribute(name: string, value: string): void {
    this.dataset[name] = value;
  }
  addEventListener(name: string, handler: () => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler]);
  }
}

function page(viewId: string) {
  const html = renderWebviewHtml("test_nonce_0123456789", "https://file.", "webview.js", viewId);
  const expectedViewId = /<body data-view-id="([^"]*)">/u.exec(html)?.[1];
  expect(expectedViewId).toBe(viewId);
  const nodes = new Map<string, DomNode>();
  const node = (id: string): DomNode => {
    let value = nodes.get(id);
    if (value === undefined) {
      value = new DomNode();
      nodes.set(id, value);
    }
    return value;
  };
  const messages: unknown[] = [];
  const handlers = new Map<string, (event: { data: PanelSnapshot }) => void>();
  const documentHandlers = new Map<string, (event: unknown) => void>();
  class FakeFileReader {
    result: string | null = null;
    private readonly listeners = new Map<string, () => void>();
    addEventListener(name: string, handler: () => void): void {
      this.listeners.set(name, handler);
    }
    readAsDataURL(file: { dataUrl: string }): void {
      this.result = file.dataUrl;
      this.listeners.get("load")?.();
    }
  }
  class FakeImage {
    private readonly listeners = new Map<string, () => void>();
    addEventListener(name: string, handler: () => void): void {
      this.listeners.set(name, handler);
    }
    set src(value: string) {
      this.listeners.get(value.includes("invalid") ? "error" : "load")?.();
    }
  }
  new Script(bundle, { filename: "actual-codant-webview.js" }).runInNewContext(
    {
      TextEncoder,
      crypto: webcrypto,
      queueMicrotask,
      setTimeout,
      clearTimeout,
      FileReader: FakeFileReader,
      Image: FakeImage,
      document: {
        body: { dataset: { viewId: expectedViewId } },
        activeElement: null,
        getElementById: node,
        createElement: (tag: string) => new DomNode(tag),
        addEventListener: (name: string, handler: (event: unknown) => void) =>
          documentHandlers.set(name, handler),
        querySelectorAll: () => [],
      },
      window: {
        addEventListener: (name: string, handler: (event: { data: PanelSnapshot }) => void) =>
          handlers.set(name, handler),
      },
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => undefined,
        postMessage: (value: unknown) => messages.push(JSON.parse(JSON.stringify(value))),
      }),
    },
    { timeout: 1000 },
  );
  return {
    messages,
    status: () => node("status").textContent,
    session: () => node("session").textContent,
    inputDisabled: () => node("input").disabled,
    inputReadOnly: () => node("input").readOnly,
    sendDisabled: () => node("send").disabled,
    initDisabled: () => node("init").disabled,
    cancelEditDisabled: () => node("queue-edit-cancel").disabled,
    inputText: () => node("input").value,
    pasteResolutionVisible: () => !node("paste-resolution").hidden,
    parkedVisible: () => !node("paste-parked").hidden,
    parkedLabel: () => node("paste-parked-label").textContent,
    parkedPreview: () => (node("paste-parked-preview") as DomNode & { src?: string }).src,
    pasteImage: (file: { name: string; type: string; size: number; dataUrl: string }) => {
      const event = {
        clipboardData: { files: [file], getData: () => "" },
        preventDefault: () => undefined,
      };
      node("input")
        .listeners.get("paste")
        ?.forEach((handler) => (handler as unknown as (event: unknown) => void)(event));
    },
    clickControl: (id: string) =>
      node(id)
        .listeners.get("click")
        ?.forEach((handler) => handler()),
    approvals: () => node("approvals"),
    attachments: () => node("attachments"),
    conversation: () => node("messages"),
    submissions: () => node("submissions"),
    history: () => node("history"),
    historyImage: () => node("history-image"),
    pressEscape: () => {
      const preventDefault = vi.fn();
      documentHandlers.get("keydown")?.({ key: "Escape", preventDefault });
      return preventDefault;
    },
    edit: (text: string) => {
      node("input").value = text;
      node("input")
        .listeners.get("input")
        ?.forEach((handler) => handler());
    },
    click: () =>
      node("select-bridge")
        .listeners.get("click")
        ?.forEach((handler) => handler()),
    receive: (message: PanelSnapshot | PanelHistoryImageReply) =>
      handlers.get("message")?.({ data: JSON.parse(JSON.stringify(message)) }),
  };
}

function fixture(
  publish: PanelHostPorts["publish"] = () => undefined,
  extra: Partial<PanelHostPorts> = {},
) {
  let selected = 0;
  const ports: PanelHostPorts = {
    trusted: () => true,
    recordPath: () => undefined,
    chooseRecord: async () => {
      selected++;
      return undefined;
    },
    saveRecord: async () => undefined,
    chooseWorkspace: async () => undefined,
    chooseImage: async () => undefined,
    chooseFile: async () => undefined,
    openDiffFile: async () => undefined,
    notifyApproval: async () => undefined,
    publish,
    ...extra,
  };
  const host = new PanelHostController(ports);
  host.scene.attachView();
  const draft = { ...host.scene.snapshot.draft, text: "保留完整原稿\nsecond line" };
  host.scene.patch({ draft });
  return { host, draft, selected: () => selected };
}

// A failed NEW case retains its original RAM host; no finally closes or resets its graph.
const atomicOwners = new Set<PanelHostController>();

describe("DDD31 real page/host view handshake", () => {
  it("renders history image only after an explicit click and drops a late preview after hiding", async () => {
    const dataB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const png = Buffer.from(dataB64, "base64");
    const sha256 = createHash("sha256").update(png).digest("hex");
    const handle = "original-reader";
    const position = { lineOffset: 0, partIndex: 1 };
    const closeIds: string[] = [];
    let imageReads = 0;
    let releaseLateRead!: () => void;
    const lateRead = new Promise<void>((resolve) => {
      releaseLateRead = resolve;
    });
    const views: ReturnType<typeof page>[] = [];
    const { host } = fixture((snapshot) => views[0]?.receive(snapshot));
    const view = page(host.scene.snapshot.viewId);
    views.push(view);
    const replies: PanelHistoryImageReply[] = [];
    const accept = (raw: unknown) =>
      host.receive(raw, {
        current: () => true,
        reply: async (reply) => {
          replies.push(reply);
          view.receive(reply);
        },
      });
    const call = vi.fn(
      async (
        method: string,
        params: Record<string, unknown>,
        _timeout?: number,
        beforeSend?: () => void,
      ) => {
        beforeSend?.();
        if (method === "session/catalog")
          return { data: [{ id: "original-session", messages: 1, size: 1695, updatedAt: 1 }] };
        if (method === "session/historyOpen")
          return { handle, id: "original-session", source: "sessions", size: 1695, capturedAt: 1 };
        if (method === "session/historyRead")
          return {
            cursor: 0,
            done: true,
            attachments: true,
            progress: { readBytes: 1695, totalBytes: 1695 },
            fragments: [
              {
                kind: "text",
                lineOffset: 0,
                field: "content",
                textOffset: 0,
                text: "Original photo question",
              },
              ...[
                ["type", "imageRef"],
                ["image.version", "1"],
                ["image.mime", "image/png"],
              ].map(([field, text]) => ({
                kind: "attachment",
                lineOffset: 0,
                group: "contentParts",
                index: position.partIndex,
                field,
                textOffset: 0,
                text,
              })),
              {
                kind: "attachmentEnd",
                lineOffset: 0,
                group: "contentParts",
                index: position.partIndex,
                valid: true,
              },
              { kind: "record", lineOffset: 0, role: "user", compacted: false, valid: true },
            ],
          };
        if (method === "session/historyClose") return { ok: true };
        expect(method).toBe("session/historyImage");
        expect(params.handle).toBe(handle);
        if (params.action === "probe") return { action: "probe", handle };
        if (params.action === "open") {
          expect(params).toMatchObject(position);
          const previewId =
            imageReads === 0
              ? "00000000-0000-4000-8000-000000000001"
              : "00000000-0000-4000-8000-000000000002";
          return {
            action: "open",
            handle,
            previewId,
            ...position,
            mime: "image/png",
            bytes: png.length,
            sha256,
          };
        }
        if (params.action === "close") {
          closeIds.push(String(params.previewId));
          return { action: "close", handle, previewId: params.previewId };
        }
        expect(params.action).toBe("read");
        expect(params.offset).toBe(0);
        if (++imageReads === 2) await lateRead;
        return { action: "read", handle, previewId: params.previewId, offset: 0, dataB64 };
      },
    );
    const bridge = {
      connected: true,
      generation: 1,
      dataDirectory: "D:\\history-image-test",
      negotiated: { capabilities: ["session/history"] },
      call,
      close: async () => undefined,
    } as unknown as BridgeClient;
    const descendants = (node: DomNode): DomNode[] => [node, ...node.children.flatMap(descendants)];
    const click = (node: DomNode | undefined) => {
      expect(node?.disabled).toBe(false);
      for (const handler of node?.listeners.get("click") ?? []) handler();
    };
    const trigger = () =>
      descendants(view.history()).find((node) => node.textContent.startsWith("查看原图"));
    const source = () =>
      descendants(view.history()).some((node) => node.textContent === "Original photo question");
    const forward = () => accept(view.messages.at(-1));
    let delayed: Promise<void> | undefined;
    try {
      host.scene.bind(bridge);
      host.scene.status(bridge, "connected");
      view.clickControl("tab-history");
      await forward();
      click(descendants(view.history()).find((node) => node.textContent === "读取完整历史"));
      await forward();
      await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
      expect(view.historyImage().children).toHaveLength(0);
      expect(call.mock.calls.filter(([method]) => method === "session/historyImage")).toEqual([
        ["session/historyImage", { action: "probe", handle }, undefined, expect.any(Function)],
      ]);

      click(trigger());
      expect(
        view.historyImage().children.some((node) => node.textContent === "正在读取保存的原图…"),
      ).toBe(true);
      await forward();
      const preview = view.historyImage().children.find((node) => node.tag === "img") as
        (DomNode & { src?: string; alt?: string }) | undefined;
      expect(preview?.src).toBe(`data:image/png;base64,${dataB64}`);
      expect(preview?.alt).toContain("有序内容 #2");
      expect(replies).toHaveLength(1);
      expect(JSON.stringify(host.viewSnapshot())).not.toContain(dataB64);
      expect(source()).toBe(true);

      expect(view.pressEscape()).toHaveBeenCalledOnce();
      expect(view.messages.at(-1)).toMatchObject({ command: "history.imageCancel" });
      await forward();
      expect(view.historyImage().hidden).toBe(true);
      click(trigger());
      delayed = forward();
      await vi.waitFor(() => expect(imageReads).toBe(2));
      view.clickControl("tab-chat");
      await forward();
      releaseLateRead();
      await delayed;
      view.clickControl("tab-history");
      expect(closeIds).toEqual([
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
      ]);
      expect(replies).toHaveLength(1);
      expect(view.historyImage().children).toHaveLength(0);
      expect(view.historyImage().hidden).toBe(true);
      expect(source()).toBe(true);
    } finally {
      releaseLateRead();
      try {
        await delayed;
      } finally {
        await host.close();
      }
    }
  });

  it("shows history reader closure only after the original close receipt", async () => {
    const scene = new PanelScene(() => undefined);
    const view = page(scene.attachView());
    const call = vi.fn<(method: string, params: unknown) => Promise<unknown>>();
    const bridge = {
      connected: true,
      generation: 1,
      negotiated: { capabilities: ["session/history"] },
      call,
    } as unknown as BridgeClient;
    scene.bind(bridge);
    scene.status(bridge, "connected");
    const reads = new PanelReadController(scene);
    view.clickControl("tab-history");
    call.mockResolvedValueOnce({
      data: [{ id: "original-session", messages: 1, size: 1695, updatedAt: 1 }],
    });
    await reads.catalog("sessions");
    const original = {
      cursor: 0,
      done: true,
      attachments: true,
      progress: { readBytes: 1695, totalBytes: 1695 },
      fragments: [
        { kind: "text", lineOffset: 0, field: "content", textOffset: 0, text: "red green blue" },
      ],
    };
    const open = async (handle: string): Promise<void> => {
      const replies = [
        { handle, id: "original-session", source: "sessions", size: 1695, capturedAt: 1 },
        original,
      ];
      call.mockImplementation(() => Promise.resolve(replies.shift()));
      await reads.openHistory("original-session", "sessions");
      expect(replies).toHaveLength(0);
      view.receive(scene.snapshot);
    };
    const closeButton = () =>
      view.history().children.find((node) => node.textContent === "关闭历史读取");
    const status = () =>
      view.history().children.find((node) => node.textContent === "历史读取已关闭，已读内容保留。");
    await open("first-reader");
    expect(closeButton()?.disabled).toBe(false);
    expect(status()).toBeUndefined();

    let finishClose: ((value: unknown) => void) | undefined;
    call.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishClose = resolve;
        }),
    );
    const closing = reads.drainHistory();
    const duplicate = reads.drainHistory();
    await vi.waitFor(() => expect(finishClose).toBeDefined());
    expect(call.mock.calls.filter(([method]) => method === "session/historyClose")).toEqual([
      ["session/historyClose", { handle: "first-reader" }],
    ]);
    expect(scene.snapshot.history.value?.readerClosed).toBe(false);
    finishClose?.({ ok: true });
    await Promise.all([closing, duplicate]);
    view.receive(scene.snapshot);
    expect(scene.snapshot.history.value).toMatchObject({
      fragments: original.fragments,
      progress: original.progress,
      readerClosed: true,
    });
    expect(status()?.textContent).toMatchInlineSnapshot(`"历史读取已关闭，已读内容保留。"`);
    expect(status()?.dataset.role).toBe("status");
    expect(closeButton()?.disabled).toBe(true);

    await open("new-reader");
    expect(closeButton()?.disabled).toBe(false);
    expect(status()).toBeUndefined();
    call.mockResolvedValue({ ok: true });
    await reads.drainHistory();
  });

  it("locks a local edit copy until the exact completed or failed receipt arrives", async () => {
    const { host } = fixture();
    try {
      const current = host.scene.snapshot;
      const requestIds: string[] = [];
      const buttons = (node: DomNode): DomNode[] =>
        node.tag === "button" ? [node] : node.children.flatMap(buttons);
      for (const phase of ["completed", "failed"] as const) {
        const token = "original-edit-token-" + phase;
        const snapshot: PanelSnapshot = {
          ...current,
          sceneRevision: current.sceneRevision + 1,
          sessionId: "target-session",
          connection: { status: "connected", text: "connected", error: null },
          features: ["send", "history", "images", "files"],
          draft: { ...current.draft, revision: 3, text: "", images: [], files: [] },
          localDraftSessions: [
            {
              token,
              sessionId: "target-session",
              workspace: "RAM workspace",
              imageCount: 1,
              fileCount: 1,
              attachable: false,
              editing: true,
              copyable: true,
            },
          ],
        };
        const view = page(snapshot.viewId);
        view.receive(snapshot);
        view.clickControl("tab-history");
        const copy = buttons(view.history()).find((node) =>
          node.textContent.includes("取消未尝试编辑并转为新消息"),
        );
        expect(copy?.disabled).toBe(false);
        if (copy === undefined) throw new Error("Missing original edit copy button");
        view.messages.length = 0;
        copy.listeners.get("click")?.forEach((handler) => handler());
        expect(view.messages).toHaveLength(1);
        const request = view.messages[0] as {
          command: string;
          token: string;
          submissionId: string;
          revision: number;
          requestId: string;
        };
        expect(request).toMatchObject({
          command: "localDraft.copy",
          token,
          submissionId: snapshot.draft.submissionId,
          revision: snapshot.draft.revision,
        });
        expect(request.requestId).toMatch(/^[0-9a-f]{32}$/u);
        requestIds.push(request.requestId);
        expect(view.inputDisabled()).toBe(true);
        expect(view.sendDisabled()).toBe(true);
        view.messages.length = 0;
        view.clickControl("send");
        view.clickControl("choose-image");
        view.clickControl("choose-file");
        expect(view.messages).toEqual([]);

        const pending = {
          operationId: token,
          submissionId: request.submissionId,
          revision: request.revision,
          requestId: request.requestId,
          phase: "pending" as const,
        };
        view.receive({ ...snapshot, localOriginalCopy: pending });
        view.receive({
          ...snapshot,
          draft: { ...snapshot.draft, error: "unrelated error" },
          localOriginalCopy: null,
        });
        expect(view.inputDisabled()).toBe(true);
        const wrongRequestId =
          request.requestId === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32);
        view.receive({
          ...snapshot,
          localOriginalCopy: { ...pending, requestId: wrongRequestId, phase: "failed" },
        });
        expect(view.inputDisabled()).toBe(true);
        view.receive({
          ...snapshot,
          localOriginalCopy: { ...pending, phase: "invalid" as "failed" },
        });
        expect(view.inputDisabled()).toBe(true);
        view.receive({
          ...snapshot,
          sceneRevision: snapshot.sceneRevision - 1,
          localOriginalCopy: { ...pending, phase },
        });
        expect(view.inputDisabled()).toBe(true);

        const finalDraft =
          phase === "completed"
            ? { ...snapshot.draft, submissionId: "copied-draft", revision: 0, text: "copied" }
            : snapshot.draft;
        view.receive({ ...snapshot, draft: finalDraft, localOriginalCopy: pending });
        expect(view.inputDisabled()).toBe(true);
        view.receive({ ...snapshot, draft: finalDraft, localOriginalCopy: { ...pending, phase } });
        expect(view.inputDisabled()).toBe(false);
        expect(view.inputText()).toBe(finalDraft.text);
        expect(view.messages).toEqual([]);
      }
      expect(requestIds[0]).not.toBe(requestIds[1]);
    } finally {
      await host.close();
    }
  });

  it("allows an attached editor to request local edit cancellation without queue capability", async () => {
    const { host } = fixture();
    try {
      const current = host.scene.snapshot;
      const snapshot: PanelSnapshot = {
        ...current,
        sessionId: "edit-session",
        connection: { status: "connected", text: "connected", error: null },
        features: ["send"],
        draft: {
          ...current.draft,
          editing: {
            inputId: "input",
            revision: 1,
            queueVersion: 1,
            phase: "editing",
            operationId: null,
          },
        },
      };
      const view = page(snapshot.viewId);
      view.receive(snapshot);
      expect(view.cancelEditDisabled()).toBe(false);
      view.receive({
        ...snapshot,
        draft: {
          ...snapshot.draft,
          editing: {
            inputId: "input",
            revision: 1,
            queueVersion: 1,
            phase: "unknown",
            operationId: null,
          },
        },
      });
      expect(view.cancelEditDisabled()).toBe(true);
      expect(view.inputDisabled()).toBe(false);
      expect(view.inputReadOnly()).toBe(true);
      expect(view.sendDisabled()).toBe(true);
      view.messages.length = 0;
      view.pasteImage({
        name: "capture.png",
        type: "image/png",
        size: 3,
        dataUrl: "data:image/png;base64,YWJj",
      });
      expect(view.messages).toEqual([]);
    } finally {
      await host.close();
    }
  });

  it("confirms a late pasted image only when the original draft contains its exact content", async () => {
    vi.useFakeTimers();
    const { host } = fixture();
    try {
      const current = host.scene.snapshot;
      const snapshot: PanelSnapshot = {
        ...current,
        sessionId: "image-session",
        connection: { status: "connected", text: "connected", error: null },
        features: ["send", "images"],
        draft: { ...current.draft, text: "", images: [] },
      };
      const view = page(snapshot.viewId);
      view.messages.length = 0;
      view.receive(snapshot);
      view.pasteImage({
        name: "capture.png",
        type: "image/png",
        size: 3,
        dataUrl: "data:image/png;base64,YWJj",
      });
      vi.advanceTimersByTime(10_000);
      expect(view.pasteResolutionVisible()).toBe(true);
      view.receive({
        ...snapshot,
        draft: {
          ...snapshot.draft,
          revision: snapshot.draft.revision + 1,
          images: [
            {
              id: "image-1",
              label: "image",
              mime: "image/png",
              preview: "data:image/png;base64,YWJj",
            },
          ],
        },
      });
      expect(view.pasteResolutionVisible()).toBe(false);
      expect(
        view.messages.filter(
          (message) => (message as { command?: string }).command === "image.paste",
        ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });

  it("keeps an uncertain pasted image visible across drafts until the user chooses to copy it", async () => {
    vi.useFakeTimers();
    const { host } = fixture();
    try {
      const current = host.scene.snapshot;
      const snapshot: PanelSnapshot = {
        ...current,
        sessionId: "source-session",
        connection: { status: "connected", text: "connected", error: null },
        features: ["send", "images"],
        draft: { ...current.draft, text: "", images: [] },
      };
      const view = page(snapshot.viewId);
      view.messages.length = 0;
      view.receive(snapshot);
      view.pasteImage({
        name: "capture.png",
        type: "image/png",
        size: 3,
        dataUrl: "data:image/png;base64,YWJj",
      });
      vi.advanceTimersByTime(10_000);
      view.clickControl("paste-stop-waiting");
      expect(view.parkedVisible()).toBe(true);
      expect(view.parkedPreview()).toBe("data:image/png;base64,YWJj");
      view.receive({
        ...current,
        historyOnly: true,
        sceneRevision: snapshot.sceneRevision + 1,
        connection: snapshot.connection,
        features: ["history"],
        draft: { ...current.draft, submissionId: "read-only", revision: 0 },
      });
      expect(view.parkedVisible()).toBe(false);
      expect(view.parkedLabel()).toBe("");
      expect(view.parkedPreview()).toBe("");
      expect(view.inputDisabled()).toBe(true);
      view.receive({
        ...snapshot,
        sessionId: "other-session",
        sceneRevision: snapshot.sceneRevision + 2,
        draft: { ...snapshot.draft, submissionId: "new-draft", revision: 0 },
      });
      expect(view.parkedVisible()).toBe(true);
      expect(view.parkedLabel()).toContain("source-session");
      expect(
        view.messages.filter(
          (message) => (message as { command?: string }).command === "image.paste",
        ),
      ).toHaveLength(1);
      view.clickControl("paste-restore");
      const pastes = view.messages.filter(
        (message) => (message as { command?: string }).command === "image.paste",
      ) as Array<{ submissionId: string }>;
      expect(pastes).toHaveLength(2);
      expect(pastes[1]?.submissionId).toBe("new-draft");
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });

  it("renders recovered other-client input before its answer with attachment counts", async () => {
    const { host } = fixture();
    try {
      const view = page(host.scene.snapshot.viewId);
      const answer = {
        key: "answer",
        role: "assistant" as const,
        text: "答复",
        at: 1,
        origin: { instanceId: "instance", sessionId: "session", turnId: "turn", seq: 3 },
        streaming: false,
      };
      const input = {
        recordId: "00000000-0000-4000-8000-000000000001",
        taskId: "task",
        turnId: "turn",
        generation: 1,
        submissionId: "submission",
        imageCount: 1,
        fileCount: 2,
        version: 1,
        units: 6,
        available: true,
        sha256: "0".repeat(64),
      };
      const started = mergeStartedInput([answer], "instance", "session", input, true);
      host.scene.patch({
        sessionId: "session",
        messages: finishInputRead(
          started.messages,
          "instance",
          "session",
          input.recordId,
          "你好<raw>",
        ),
      });
      view.receive(host.scene.snapshot);
      expect(
        view
          .conversation()
          .children.map((node) => node.children.map((child) => child.textContent).join(" | "))
          .join("\n"),
      ).toMatchInlineSnapshot(`
          "user · 恢复的实时输入（可能重复，历史未完整） | 你好<raw> | 其他入口输入 · 会话 session · 轮次 turn · 1 张图片 · 2 个文件引用；附件内容未在此展示。
          assistant | 答复 | 会话 session · 轮次 turn · 序列 3"
        `);
    } finally {
      await host.close();
    }
  });

  it("shows a tool step without claiming execution before approval", async () => {
    const views: ReturnType<typeof page>[] = [];
    const { host } = fixture((snapshot) => views[0]?.receive(snapshot), {
      recordPath: () => "RAM-only-record",
    });
    atomicOwners.add(host);
    const view = page(host.scene.snapshot.viewId);
    views.push(view);
    await host.connect();
    host.scene.selected("original-session", false, "confirm");
    const bridge = approvalBridge.clients.at(-1);
    if (bridge === undefined) throw new Error("Missing RAM owner");
    const original = { sessionId: "original-session", turnId: "original-turn", at: 1 };
    bridge.handlers.onSessionEvent({ ...original, type: "turn/started", seq: 1 });
    bridge.handlers.onSessionEvent({
      ...original,
      type: "tool/started",
      seq: 2,
      tool: "write_file",
    });
    bridge.handlers.onApprovalRequest({
      approvalId: "original-approval",
      tool: "write_file",
      path: "fixture.txt",
      preview: "original preview",
    });
    expect(
      [
        view.session(),
        `审批：${host.scene.snapshot.approvals[0]?.phase}`,
        `审批响应：${bridge.calls.length}`,
      ].join("\n"),
    ).toMatchInlineSnapshot(`
      "original-session · 工作中 · 正在处理工具 write_file
      审批：pending
      审批响应：0"
    `);
    bridge.handlers.onApprovalClosed?.({
      approvalId: "original-approval",
      status: "settled",
      decision: "denied",
    });
    expect(host.scene.snapshot.approvals[0]?.phase).toBe("unavailable");
    expect(view.session()).toContain("正在处理工具 write_file");
    expect(bridge.calls).toHaveLength(0);
    bridge.handlers.onSessionEvent({
      ...original,
      type: "tool/completed",
      seq: 3,
      tool: "write_file",
      isError: true,
    });
    expect(view.session()).toBe("original-session · 工作中 · 原轮工作中");
    bridge.handlers.onSessionEvent({ ...original, type: "tool/started", seq: 4, tool: "" });
    expect(view.session()).toBe("original-session · 工作中 · 正在处理工具 未知");
    bridge.handlers.onSessionEvent({ ...original, type: "tool/completed", seq: 5 });
    bridge.handlers.onSessionEvent({ ...original, type: "turn/completed", seq: 6, reply: "完成" });
    bridge.handlers.onSessionEvent({ ...original, type: "tool/started", seq: 7, tool: "late" });
    bridge.handlers.onSessionEvent({ ...original, type: "tool/completed", seq: 8 });
    expect(view.session()).toBe("original-session · 空闲");
    const next = { ...original, turnId: "next-turn" };
    bridge.handlers.onSessionEvent({ ...next, type: "turn/started", seq: 1 });
    bridge.handlers.onSessionEvent({ ...next, type: "tool/started", seq: 2, tool: "read_file" });
    bridge.handlers.onSessionEvent({ ...original, type: "tool/completed", seq: 9 });
    bridge.handlers.onSessionEvent({ ...original, type: "tool/started", seq: 10, tool: "late" });
    bridge.handlers.onSessionEvent({ ...original, type: "turn/completed", seq: 11, reply: "old" });
    expect(view.session()).toBe("original-session · 工作中 · 正在处理工具 read_file");
    expect(host.scene.snapshot.messages.some((message) => message.text === "old")).toBe(false);
    bridge.handlers.onSessionEvent({ ...next, type: "tool/completed", seq: 3 });
    bridge.handlers.onSessionEvent({ ...next, type: "turn/completed", seq: 4, reply: "next" });
    expect(view.session()).toBe("original-session · 空闲");
    await host.close();
    expect(bridge.closeCalls).toBe(1);
    atomicOwners.delete(host);
  });

  it("previews unknown local originals and waits for unsynchronized editor input", async () => {
    const views: ReturnType<typeof page>[] = [];
    let workspaceTrusted = true;
    const { host } = fixture((snapshot) => views[0]?.receive(snapshot), {
      recordPath: () => "RAM-only-record",
      trusted: () => workspaceTrusted,
    });
    const view = page(host.scene.snapshot.viewId);
    views.push(view);
    await host.receive(view.messages.shift());
    await host.connect();
    host.scene.selected("original-session", false, "confirm");
    const envelope = {
      version: 1 as const,
      sessionId: "original-session",
      instanceId: "previous-instance",
      inputId: "00000000-0000-4000-8000-000000000101",
      operationId: "00000000-0000-4000-8000-000000000102",
      submissionId: "00000000-0000-4000-8000-000000000103",
      revision: 1,
      body: {
        text: "原文及旧路径",
        images: [{ mime: "image/png" as const, dataB64: "iVBORw==" }],
        files: [{ path: "old.txt" }],
        permissionCeiling: "plan" as const,
      },
      mode: "queue" as const,
      createdAt: 1000,
    };
    const item = {
      ...envelope,
      preview: envelope.body.text,
      imageCount: 1,
      fileCount: 1,
      recordedPhase: "saved" as const,
      status: "unknown" as const,
    };
    host.scene.patch({
      features: ["send", "inputQueue", "files"],
      localOriginals: { phase: "available", value: [item], error: null, more: false },
      localOriginal: {
        phase: "available",
        value: { status: "unknown", recordedPhase: "saved", envelope },
        error: null,
        more: false,
      },
    });
    const allText = (node: DomNode): string =>
      [node.textContent, ...node.children.map(allText)].join(" ");
    const buttons = (node: DomNode): DomNode[] =>
      node.tag === "button" ? [node] : node.children.flatMap(buttons);
    const nodes = (node: DomNode): DomNode[] => [node, ...node.children.flatMap(nodes)];
    const visibleText = nodes(view.submissions()).map((node) => node.textContent);
    const findText = (value: string): string =>
      visibleText.find((text) => text.includes(value)) ?? "缺失";
    expect(
      [
        findText("未确认：可能已执行或仍在发送"),
        findText("原操作可能已经执行或仍在发送"),
        findText("未记录；文件引用需重新选择"),
        findText("原文及旧路径"),
      ].join("\n"),
    ).toMatchInlineSnapshot(`
      "未确认：可能已执行或仍在发送
      原操作可能已经执行或仍在发送；复制只创建未发送的新稿，原记录保留。请检查正文中的旧路径。
      未记录；文件引用需重新选择
      原文及旧路径"
    `);
    expect(allText(view.submissions())).toContain("目标工作区路径未由此操作确认");
    const renderedImage = nodes(view.submissions()).find((node) => node.tag === "img") as
      (DomNode & { src?: string }) | undefined;
    expect(renderedImage?.src).toBe("data:image/png;base64,iVBORw==");
    let copy = buttons(view.submissions()).find((node) =>
      node.textContent.includes("复制为未发送新稿"),
    );
    expect(copy?.disabled).toBe(false);
    view.messages.length = 0;
    let finishCopy: ((value: boolean) => void) | undefined;
    const copyResult = new Promise<boolean>((resolve) => {
      finishCopy = resolve;
    });
    const pendingCopy = vi.spyOn(host.originals, "copy").mockReturnValue(copyResult);
    copy?.listeners.get("click")?.forEach((handler) => handler());
    const copyRequest = view.messages.shift();
    expect(view.inputDisabled()).toBe(true);
    const receiving = host.receive(copyRequest);
    expect(host.scene.snapshot.localOriginalCopy?.phase).toBe("pending");
    const reloaded = page(host.scene.snapshot.viewId);
    reloaded.receive(host.scene.snapshot);
    expect(reloaded.inputDisabled()).toBe(true);
    workspaceTrusted = false;
    await host.receive(copyRequest);
    workspaceTrusted = true;
    host.trustChanged();
    expect(host.scene.snapshot.localOriginalCopy?.phase).toBe("pending");
    expect(view.inputDisabled()).toBe(true);
    host.scene.patch({ notice: "无关的流式更新" });
    expect(view.inputDisabled()).toBe(true);
    const currentReceipt = host.scene.snapshot.localOriginalCopy;
    if (currentReceipt === null) throw new Error("Missing original copy receipt");
    view.receive({
      ...host.scene.snapshot,
      localOriginalCopy: {
        ...currentReceipt,
        requestId: currentReceipt.requestId === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32),
        phase: "failed",
      },
    });
    expect(view.inputDisabled()).toBe(true);
    host.scene.patch({
      draft: {
        ...host.scene.snapshot.draft,
        submissionId: "00000000-0000-4000-8000-000000000104",
        text: "已恢复原稿",
        files: [{ path: "old.txt" }],
        unconfirmedFileIndexes: [0],
        fileBinding: {
          sceneRevision: host.scene.snapshot.sceneRevision,
          generation: 1,
          sessionId: "original-session",
        },
        recoveredFrom: { operationId: envelope.operationId, mayHaveRun: true },
      },
    });
    reloaded.receive(host.scene.snapshot);
    expect(view.inputDisabled()).toBe(true);
    expect(reloaded.inputDisabled()).toBe(true);
    expect(view.inputText()).toBe("已恢复原稿");
    finishCopy?.(true);
    await receiving;
    reloaded.receive(host.scene.snapshot);
    expect(view.inputDisabled()).toBe(false);
    expect(reloaded.inputDisabled()).toBe(false);
    expect(view.inputText()).toBe("已恢复原稿");
    expect(view.sendDisabled()).toBe(true);
    expect(allText(view.attachments())).toContain("old.txt · 待重新选择");
    expect(allText(view.attachments())).toContain("请移除未确认文件");
    pendingCopy.mockRestore();
    host.scene.patch({
      draft: {
        submissionId: "00000000-0000-4000-8000-000000000105",
        revision: 0,
        text: "",
        images: [],
        files: [],
        error: null,
      },
    });
    copy = buttons(view.submissions()).find((node) =>
      node.textContent.includes("复制为未发送新稿"),
    );
    view.messages.length = 0;
    let finishCancelled: ((value: boolean) => void) | undefined;
    const cancelResult = new Promise<boolean>((resolve) => {
      finishCancelled = resolve;
    });
    const cancelledCopy = vi.spyOn(host.originals, "copy").mockReturnValue(cancelResult);
    copy?.listeners.get("click")?.forEach((handler) => handler());
    const cancelling = host.receive(view.messages.shift());
    expect(view.inputDisabled()).toBe(true);
    const closeOriginals = buttons(view.submissions()).find(
      (node) => node.textContent === "关闭本机保稿",
    );
    closeOriginals?.listeners.get("click")?.forEach((handler) => handler());
    await host.receive(view.messages.shift());
    expect(view.inputDisabled()).toBe(false);
    const staleReceipt = host.scene.snapshot.localOriginalCopy;
    if (staleReceipt === null) throw new Error("Missing cancelled original receipt");
    host.scene.patch({
      localOriginals: { phase: "available", value: [item], error: null, more: false },
      localOriginal: {
        phase: "available",
        value: { status: "unknown", recordedPhase: "saved", envelope },
        error: null,
        more: false,
      },
    });
    const recreated = page(host.scene.snapshot.viewId);
    recreated.receive(host.scene.snapshot);
    const freshCopy = buttons(recreated.submissions()).find((node) =>
      node.textContent.includes("复制为未发送新稿"),
    );
    recreated.messages.length = 0;
    freshCopy?.listeners.get("click")?.forEach((handler) => handler());
    const freshRequest = recreated.messages.shift() as {
      requestId: string;
      operationId: string;
      submissionId: string;
      revision: number;
    };
    expect(freshRequest.requestId).not.toBe(staleReceipt.requestId);
    expect([freshRequest.operationId, freshRequest.submissionId, freshRequest.revision]).toEqual([
      staleReceipt.operationId,
      staleReceipt.submissionId,
      staleReceipt.revision,
    ]);
    recreated.receive(host.scene.snapshot);
    expect(recreated.inputDisabled()).toBe(true);
    view.messages.length = 0;
    view.edit("取消后继续输入");
    await host.receive(view.messages.shift());
    finishCancelled?.(true);
    await cancelling;
    expect(host.scene.snapshot.draft.text).toBe("取消后继续输入");
    cancelledCopy.mockRestore();
    host.scene.patch({
      draft: {
        ...host.scene.snapshot.draft,
        submissionId: "00000000-0000-4000-8000-000000000106",
        revision: 0,
        text: "",
      },
      localOriginals: { phase: "available", value: [item], error: null, more: false },
      localOriginal: {
        phase: "available",
        value: { status: "unknown", recordedPhase: "saved", envelope },
        error: null,
        more: false,
      },
    });
    copy = buttons(view.submissions()).find((node) =>
      node.textContent.includes("复制为未发送新稿"),
    );
    view.messages.length = 0;
    view.edit("尚未同步的新输入");
    copy?.listeners.get("click")?.forEach((handler) => handler());
    expect(
      view.messages.some(
        (message) => (message as { command?: string }).command === "draft.replace",
      ),
    ).toBe(true);
    expect(
      view.messages.some(
        (message) => (message as { command?: string }).command === "originals.copy",
      ),
    ).toBe(false);
    const replace = view.messages.shift();
    await host.receive(replace);
    for (const message of view.messages.splice(0)) await host.receive(message);
    expect(host.scene.snapshot.draft.text).toBe("尚未同步的新输入");
    host.scene.selected("another-session", false, "confirm");
    host.scene.patch({
      features: ["send", "inputQueue", "files"],
      localOriginals: { phase: "available", value: [item], error: null, more: false },
      localOriginal: {
        phase: "available",
        value: { status: "unknown", recordedPhase: "saved", envelope },
        error: null,
        more: false,
      },
    });
    expect(allText(view.submissions())).toContain("another-session");
    expect(allText(view.submissions())).toContain("目标工作区路径未由此操作确认");
    copy = buttons(view.submissions()).find((node) =>
      node.textContent.includes("复制为未发送新稿"),
    );
    expect(copy?.disabled).toBe(false);
    host.scene.workspace("RAM/without-target", "without-target");
    host.scene.patch({
      features: ["send", "inputQueue", "files"],
      localOriginals: { phase: "available", value: [item], error: null, more: false },
      localOriginal: {
        phase: "available",
        value: { status: "unknown", recordedPhase: "saved", envelope },
        error: null,
        more: false,
      },
    });
    expect(allText(view.submissions())).toContain("先新建或选择目标会话");
    copy = buttons(view.submissions()).find((node) =>
      node.textContent.includes("复制为未发送新稿"),
    );
    expect(copy?.disabled).toBe(true);
    await host.close();
  });

  it("shows the recovered permission ceiling and blocks unsafe legacy send without locking the draft", async () => {
    const views: ReturnType<typeof page>[] = [];
    const { host } = fixture((snapshot) => views[0]?.receive(snapshot), {
      recordPath: () => "RAM-only-record",
    });
    const view = page(host.scene.snapshot.viewId);
    views.push(view);
    await host.receive(view.messages.shift());
    await host.connect();
    host.scene.selected("original-session", false, "full");
    host.scene.patch({
      features: ["send", "init"],
      draft: { ...host.scene.snapshot.draft, text: "可编辑的恢复稿", permissionCeiling: "plan" },
    });
    const frame = [
      ...view.attachments().children.map((node) => node.textContent),
      `输入框：${view.inputDisabled() ? "禁用" : "可编辑"}`,
      `发送：${view.sendDisabled() ? "禁用" : "可用"}`,
      `初始化：${view.initDisabled() ? "禁用" : "可用"}`,
      `正文：${view.inputText()}`,
    ].join("\n");
    expect(frame).toMatchInlineSnapshot(`
      "恢复稿权限上限：plan；当前会话和后台审批可能进一步收紧。
      当前后台不能安全保留恢复稿权限上限；原稿未发送，请升级并重新连接。
      输入框：可编辑
      发送：禁用
      初始化：禁用
      正文：可编辑的恢复稿"
    `);
    await host.close();
  });

  it("renders original receipt lookup and keeps a stored cleanup warning visible", async () => {
    const views: ReturnType<typeof page>[] = [];
    let workspaceTrusted = true;
    const { host } = fixture((snapshot) => views[0]?.receive(snapshot), {
      recordPath: () => "RAM-only-record",
      trusted: () => workspaceTrusted,
    });
    const view = page(host.scene.snapshot.viewId);
    views.push(view);
    await host.receive(view.messages.shift());
    await host.connect();
    host.scene.selected("original-session", false, "confirm");
    const envelope = {
      version: 1 as const,
      sessionId: "original-session",
      instanceId: "previous-instance",
      inputId: "00000000-0000-4000-8000-000000000101",
      operationId: "00000000-0000-4000-8000-000000000102",
      submissionId: "00000000-0000-4000-8000-000000000103",
      revision: 1,
      body: { text: "原文", permissionCeiling: "plan" as const },
      mode: "queue" as const,
      createdAt: 1000,
    };
    const original = {
      status: "unknown" as const,
      recordedPhase: "attempted" as const,
      envelope,
      attempt: {
        version: 1 as const,
        kind: "attempted" as const,
        target: {
          kind: "submit" as const,
          command: {
            sessionId: envelope.sessionId,
            inputId: envelope.inputId,
            operationId: envelope.operationId,
            submissionId: envelope.submissionId,
            expectedQueueVersion: 0,
            revision: 1 as const,
            mode: "queue" as const,
          },
        },
        permissionCeiling: "plan" as const,
        contentSha256: "0".repeat(64),
        contentBytes: 32,
      },
    };
    const cleanupWarning = "后台回执已核实；本地原稿回收未确认，请查原操作，不要重发。";
    const recoveryGuidance =
      "请先关闭或重新加载持有原操作的 VS Code 窗口，再连接同一数据根并查看本机原稿后查回。";
    host.scene.patch({
      features: ["send", "inputQueue"],
      draft: { ...host.scene.snapshot.draft, text: "" },
      localOriginals: {
        phase: "available",
        value: [
          {
            ...envelope,
            preview: envelope.body.text,
            imageCount: 0,
            fileCount: 0,
            recordedPhase: "attempted",
            status: "unknown",
          },
        ],
        error: null,
        more: false,
      },
      localOriginal: { phase: "available", value: original, error: null, more: false },
      queuedSubmissions: [
        {
          inputId: envelope.inputId,
          operationId: envelope.operationId,
          submissionId: envelope.submissionId,
          dataDirectory: "D:\\data",
          mode: "queue",
          phase: "stored",
          text: envelope.body.text,
          imageCount: 0,
          fileCount: 0,
          receipt: null,
          error: cleanupWarning,
        },
      ],
    });
    const nodes = (node: DomNode): DomNode[] => [node, ...node.children.flatMap(nodes)];
    const button = (current: ReturnType<typeof page>, label: string): DomNode | undefined =>
      nodes(current.submissions()).find(
        (node) => node.tag === "button" && node.textContent === label,
      );
    const text = (current: ReturnType<typeof page>): string =>
      nodes(current.submissions())
        .map((node) => node.textContent)
        .join(" ");
    const checkLabel = "查回并清理已确认的本地副本";
    const check = button(view, checkLabel);
    const records = nodes(view.submissions()).find(
      (node) => node.dataset.queueRecords === "true",
    ) as (DomNode & { open: boolean }) | undefined;
    expect(check).toBeDefined();
    expect(records).toBeDefined();
    expect(
      [
        `查回按钮：${check?.disabled ? "禁用" : "可用"}`,
        `记录：${records?.children.find((node) => node.tag === "summary")?.textContent}`,
        `默认展开：${records?.open ? "是" : "否"}`,
        `提示：${text(view).includes(cleanupWarning) ? cleanupWarning : "缺失"}`,
        `处理：${text(view).includes(recoveryGuidance) ? recoveryGuidance : "缺失"}`,
      ].join("\n"),
    ).toMatchInlineSnapshot(`
      "查回按钮：可用
      记录：本窗口发送记录（1） · 1 份待处理
      默认展开：是
      提示：后台回执已核实；本地原稿回收未确认，请查原操作，不要重发。
      处理：请先关闭或重新加载持有原操作的 VS Code 窗口，再连接同一数据根并查看本机原稿后查回。"
    `);

    const base = host.scene.snapshot;
    const detachedPage = (snapshot: PanelSnapshot): ReturnType<typeof page> => {
      const result = page(snapshot.viewId);
      result.receive(snapshot);
      return result;
    };
    const other = detachedPage({ ...base, sessionId: "another-session" });
    expect(button(other, checkLabel)?.disabled).toBe(false);
    expect(text(other)).toContain("查询上方原会话的原操作；不切换会话、不重发");
    const noSession = detachedPage({ ...base, sessionId: null });
    expect(button(noSession, checkLabel)?.disabled).toBe(false);
    expect(text(noSession)).toContain("查询上方原会话的原操作；不切换会话、不重发");
    noSession.messages.length = 0;
    button(noSession, checkLabel)
      ?.listeners.get("click")
      ?.forEach((handler) => handler());
    expect(noSession.messages.shift()).toEqual({
      version: 1,
      viewId: base.viewId,
      sceneRevision: base.sceneRevision,
      sessionId: null,
      command: "originals.check",
      operationId: envelope.operationId,
    });
    const disconnected = detachedPage({
      ...base,
      connection: { ...base.connection, status: "disconnected" },
    });
    expect(button(disconnected, checkLabel)?.disabled).toBe(true);
    expect(text(disconnected)).toContain("请重新连接原数据根的后台");
    const unsupported = detachedPage({ ...base, features: ["send"] });
    expect(button(unsupported, checkLabel)?.disabled).toBe(true);
    expect(text(unsupported)).toContain("请确认工作区受信任、后台支持共享队列");
    const loading = detachedPage({
      ...base,
      localOriginal: { ...base.localOriginal, phase: "loading" },
    });
    expect(button(loading, checkLabel)?.disabled).toBe(true);
    expect(button(loading, "了解可能重复，复制为未发送新稿")?.disabled).toBe(true);
    const saved = detachedPage({
      ...base,
      localOriginal: {
        phase: "available",
        value: { status: "unknown", recordedPhase: "saved", envelope },
        error: null,
        more: false,
      },
    });
    expect(button(saved, checkLabel)).toBeUndefined();
    const missingAttempt = detachedPage({
      ...base,
      localOriginal: {
        phase: "available",
        value: { status: "unknown", recordedPhase: "attempted", envelope },
        error: null,
        more: false,
      },
    });
    expect(button(missingAttempt, checkLabel)).toBeUndefined();

    const checkOriginal = vi.spyOn(host.originals, "check").mockResolvedValue(undefined);
    view.messages.length = 0;
    check?.listeners.get("click")?.forEach((handler) => handler());
    const request = view.messages.shift() as Record<string, unknown>;
    expect(request).toMatchObject({
      command: "originals.check",
      operationId: envelope.operationId,
    });
    await host.receive({ ...request, operationId: "not-a-uuid" });
    await host.receive({ ...request, extra: true });
    expect(checkOriginal).not.toHaveBeenCalled();
    workspaceTrusted = false;
    await host.receive(request);
    expect(checkOriginal).not.toHaveBeenCalled();
    workspaceTrusted = true;
    await host.receive(request);
    expect(checkOriginal).toHaveBeenCalledTimes(1);
    expect(checkOriginal).toHaveBeenCalledWith(envelope.operationId);
    checkOriginal.mockRestore();
    await host.close();
  });

  it("shows queued user input with its original transfer state", async () => {
    const views: ReturnType<typeof page>[] = [];
    const { host } = fixture((snapshot) => views[0]?.receive(snapshot));
    const view = page(host.scene.snapshot.viewId);
    views.push(view);
    await host.receive(view.messages.shift());
    const submission: PanelSnapshot["queuedSubmissions"][number] = {
      inputId: "original-input",
      operationId: "original-operation",
      submissionId: "original-submission",
      dataDirectory: "D:\\原桥<私有>\\data",
      mode: "queue",
      phase: "sending",
      text: "我的原始问题",
      imageCount: 1,
      fileCount: 2,
      receipt: null,
      error: null,
    };
    host.scene.patch({
      messages: [
        {
          key: "queued-user:" + submission.submissionId,
          role: "user",
          text: submission.text,
          at: null,
          origin: null,
          streaming: false,
          input: {
            instanceId: "instance",
            sessionId: "session",
            submissionId: submission.submissionId,
            imageCount: 1,
            fileCount: 2,
            state: "local",
            local: true,
          },
        },
      ],
      queuedSubmissions: [submission],
    });
    const bubble = view.conversation().children[0];
    if (bubble === undefined) throw new Error("Missing queued input bubble");
    const frame = bubble.children.map((node) => node.textContent).join("\n");
    expect(frame).toMatchInlineSnapshot(`
      "user · 依次执行 · 正在传输，入队未确认
      我的原始问题
      本窗口原始输入 · 1 张图片 · 2 个文件引用；执行状态请查看共享队列。"
    `);
    host.scene.patch({ queuedSubmissions: [{ ...submission, phase: "stored" }] });
    expect(view.conversation().children[0]?.children[0]?.textContent).toBe(
      "user · 依次执行 · 原提交已持久记录",
    );
    host.scene.patch({ queuedSubmissions: [{ ...submission, phase: "unknown" }] });
    expect(view.conversation().children[0]?.children[0]?.textContent).toBe(
      "user · 依次执行 · 结果未知，请查原操作",
    );
    host.scene.patch({ queuedSubmissions: [{ ...submission, phase: "saving" }] });
    expect(view.conversation().children[0]?.children[0]?.textContent).toMatchInlineSnapshot(
      `"user · 依次执行 · 正在本地保稿，尚未确认保存"`,
    );
    const text = (node: DomNode): string =>
      [node.textContent, ...node.children.map((child) => text(child))].join(" ");
    expect(text(view.submissions())).toContain("D:\\原桥<私有>\\data");
    expect(text(view.submissions())).toContain("扩展宿主所在机器");
    expect(text(view.submissions())).toContain("/queue show <原操作ID>");
    host.scene.patch({ queuedSubmissions: [] });
    expect(view.conversation().children[0]?.children[0]?.textContent).toBe(
      "user · 状态未确认，请查看共享队列或历史",
    );
    expect(view.conversation().children[0]?.children[2]?.textContent).toBe(
      "本窗口原始输入 · 1 张图片 · 2 个文件引用；队列状态未确认，请查看共享队列或历史。",
    );
    await host.close();
  });

  it("approval subscription failure renders a disabled send and retains the draft", async () => {
    let view: ReturnType<typeof page> | undefined = undefined;
    const { host } = fixture((snapshot) => view?.receive(snapshot), {
      recordPath: () => "RAM-only-record",
    });
    atomicOwners.add(host);
    view = page(host.scene.snapshot.viewId);
    await host.receive(view.messages.shift());
    await host.connect();
    const bridge = approvalBridge.clients.at(-1);
    if (bridge === undefined) throw new Error("Missing RAM owner");
    host.scene.selected("original-session", false, "confirm");
    view.edit("保留完整原稿\nsecond line");
    await host.receive(view.messages.shift());
    expect(host.scene.snapshot.draft.text).toBe("保留完整原稿\nsecond line");
    expect(view.inputDisabled()).toBe(false);
    expect(view.sendDisabled()).toBe(false);

    bridge.connected = false;
    bridge.handlers.onStatus("disconnected", "审批终态订阅未确认；请检查后台服务后重新连接。");
    expect(host.scene.snapshot.draft.text).toBe("保留完整原稿\nsecond line");
    expect(
      [
        `状态：${view.status()}`,
        `发送按钮：${view.sendDisabled() ? "禁用" : "启用"}`,
        `输入框：${view.inputDisabled() ? "禁用" : "启用"}`,
        `原稿：${view.inputText()}`,
      ].join("\n"),
    ).toMatchInlineSnapshot(`
      "状态：审批终态订阅未确认；请检查后台服务后重新连接。
      发送按钮：禁用
      输入框：禁用
      原稿：保留完整原稿
      second line"
    `);
    await host.close();
    expect(bridge.closeCalls).toBe(1);
    atomicOwners.delete(host);
  });

  it("approval closure keeps the complete preview, disables actions and rejects late dialog decisions", async () => {
    let view: ReturnType<typeof page> | undefined = undefined;
    let choose: ((value: "approved") => void) | undefined;
    const dialog = new Promise<"approved">((resolve) => {
      choose = resolve;
    });
    const { host } = fixture((snapshot) => view?.receive(snapshot), {
      recordPath: () => "RAM-only-record",
      notifyApproval: (notice) =>
        notice.approvalId === "expired" ? dialog : Promise.resolve(undefined),
    });
    atomicOwners.add(host);
    view = page(host.scene.snapshot.viewId);
    await host.connect();
    const bridge = approvalBridge.clients.at(-1);
    if (bridge === undefined || choose === undefined) throw new Error("Missing RAM owner");
    const notice = {
      approvalId: "expired",
      tool: "write_file",
      path: "fixture.txt",
      preview: "original line\nsecond line\n",
    };
    bridge.handlers.onApprovalRequest(notice);
    const buttons = (node: DomNode): DomNode[] =>
      node.tag === "button" ? [node] : node.children.flatMap(buttons);
    expect(buttons(view.approvals()).map((button) => button.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    bridge.handlers.onApprovalClosed?.({
      approvalId: "foreign",
      status: "settled",
      decision: "abort",
    });
    expect(host.scene.snapshot.approvals[0]?.phase).toBe("pending");
    bridge.handlers.onApprovalClosed?.({
      approvalId: "expired",
      status: "settled",
      decision: "abort",
    });
    const lines = (node: DomNode): string[] => [
      ...(node.textContent ? [node.textContent] : []),
      ...(node.tag === "button" ? [`disabled=${node.disabled}`] : []),
      ...node.children.flatMap(lines),
    ];
    expect(lines(view.approvals()).join("\n")).toMatchInlineSnapshot(`
      "审批（1） · 待处理 0
      审批：
      expired
      工具：
      write_file
      路径：
      fixture.txt
      执行身份未提供；不推定属于当前任务。
      完整预览
      original line
      second line

      后台已结算：中止。此状态只表示审批决定，不代表工具执行结果。
      审批当前不可处理
      批准一次
      disabled=true
      批准本会话
      disabled=true
      拒绝
      disabled=true
      中止
      disabled=true"
    `);
    choose("approved");
    await dialog;
    await Promise.resolve();
    expect(bridge.calls).toEqual([]);
    await expect(host.approve("expired", "approved")).rejects.toThrow("归属已失效");
    bridge.handlers.onApprovalRequest({ ...notice, approvalId: "next" });
    expect(host.scene.snapshot.approvals.find((card) => card.approvalId === "next")?.phase).toBe(
      "pending",
    );
    bridge.handlers.onApprovalClosed?.({ approvalId: "expired", status: "unconfirmed" });
    expect(host.scene.snapshot.approvals.find((card) => card.approvalId === "next")?.phase).toBe(
      "pending",
    );
    await host.close();
    expect(bridge.closeCalls).toBe(1);
    atomicOwners.delete(host);
  });

  it("approval closure fences late successful and not_sent responses without reviving or deleting a card", async () => {
    for (const late of ["success", "not_sent"] as const) {
      const { host } = fixture(undefined, { recordPath: () => "RAM-only-record" });
      atomicOwners.add(host);
      await host.connect();
      const bridge = approvalBridge.clients.at(-1);
      if (bridge === undefined) throw new Error("Missing RAM owner");
      let resolve: ((value: unknown) => void) | undefined;
      let reject: ((cause: unknown) => void) | undefined;
      bridge.reply = () =>
        new Promise((done, fail) => {
          resolve = done;
          reject = fail;
        });
      bridge.handlers.onApprovalRequest({
        approvalId: "old",
        tool: "write_file",
        path: "old.txt",
        preview: "complete",
      });
      const responding = host.approve("old", "approved");
      bridge.handlers.onApprovalClosed?.({ approvalId: "old", status: "unconfirmed" });
      const closed = host.scene.snapshot.approvals[0];
      expect(closed).toMatchObject({ phase: "unavailable", preview: "complete" });
      expect(closed?.error).toContain("未能确认");
      bridge.handlers.onApprovalRequest({
        approvalId: "next",
        tool: "write_file",
        path: "next.txt",
      });
      if (late === "success") resolve?.({ ok: true });
      else reject?.(new BridgeCallError("not_sent", "approval/respond"));
      await responding;
      expect(host.scene.snapshot.approvals[0]).toEqual(closed);
      expect(host.scene.snapshot.approvals[1]?.phase).toBe("pending");
      expect(bridge.calls).toHaveLength(1);
      bridge.generation++;
      bridge.handlers.onApprovalClosed?.({
        approvalId: "next",
        status: "settled",
        decision: "approved",
      });
      expect(host.scene.snapshot.approvals[1]?.phase).toBe("pending");
      await host.close();
      expect(bridge.closeCalls).toBe(1);
      atomicOwners.delete(host);
    }
  });
  it("approval confirmed response clears only its matching settled card after closure", async () => {
    const { host } = fixture(undefined, { recordPath: () => "RAM-only-record" });
    atomicOwners.add(host);
    await host.connect();
    const bridge = approvalBridge.clients.at(-1);
    if (bridge === undefined) throw new Error("Missing RAM owner");
    let complete: ((value: unknown) => void) | undefined;
    bridge.reply = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    bridge.handlers.onApprovalRequest({
      approvalId: "approved",
      tool: "write_file",
      path: "original.txt",
      preview: "complete",
    });
    const responding = host.approve("approved", "approved");
    bridge.handlers.onApprovalClosed?.({
      approvalId: "approved",
      status: "settled",
      decision: "approved",
    });
    expect(host.scene.snapshot.approvals[0]?.phase).toBe("unavailable");
    bridge.handlers.onApprovalRequest({ approvalId: "next", tool: "write_file", path: "next.txt" });
    complete?.({ ok: true });
    await responding;
    expect(host.scene.snapshot.approvals).toMatchObject([{ approvalId: "next", phase: "pending" }]);
    expect(bridge.calls).toHaveLength(1);
    await host.close();
    expect(bridge.closeCalls).toBe(1);
    atomicOwners.delete(host);
  });
  it("atomic scene null to A to B keeps every page frame and command on the current identity", async () => {
    expect(atomicOwners.size).toBe(0);
    const frames: PanelSnapshot[] = [];
    let view: ReturnType<typeof page> | undefined = undefined;
    const { host } = fixture((snapshot) => {
      frames.push(snapshot);
      view?.receive(snapshot);
    });
    atomicOwners.add(host);
    view = page(host.scene.snapshot.viewId);
    for (const frame of frames) view.receive(frame);
    await host.receive(view.messages.shift());
    let closeCalls = 0;
    // Only connected metadata and close are RAM; no bridge/RPC operation is selected.
    const transport = {
      connected: true,
      generation: 1,
      negotiated: { supportsSubmission: true, capabilities: [] },
      close() {
        closeCalls++;
        this.connected = false;
        return Promise.resolve();
      },
    };
    const client = transport as unknown as BridgeClient;
    host.scene.bind(client);
    host.scene.status(client, "connected");
    const initial = host.scene.snapshot;
    let start = frames.length;
    host.scene.selected("A", false, "confirm");
    expect(frames.slice(start)).toHaveLength(1);
    expect(host.scene.snapshot.sceneRevision).toBe(initial.sceneRevision + 1);
    expect(view.inputDisabled()).toBe(false);
    view.edit("A 的原稿");
    const commandA = view.messages.shift();
    expect(commandA).toMatchObject({
      command: "draft.replace",
      sessionId: "A",
      sceneRevision: host.scene.snapshot.sceneRevision,
    });
    await host.receive(commandA);
    expect(host.scene.snapshot.draft.text).toBe("A 的原稿");
    const a = host.scene.snapshot;
    host.scene.selected("A", true, "confirm", true);
    expect(host.scene.snapshot.sceneRevision).toBe(a.sceneRevision);
    expect(host.scene.snapshot.draft).toBe(a.draft);
    expect(view.inputText()).toBe("A 的原稿");
    host.scene.patch({ draft: { ...host.scene.snapshot.draft, saving: true } });
    expect(view.inputDisabled()).toBe(false);
    expect(view.inputReadOnly()).toBe(true);
    expect(view.sendDisabled()).toBe(true);
    start = frames.length;
    host.scene.selected("B", false, "confirm", true);
    expect(frames.slice(start)).toHaveLength(1);
    expect(host.scene.snapshot.sceneRevision).toBe(a.sceneRevision + 1);
    expect(host.scene.snapshot.draft.submissionId).not.toBe(a.draft.submissionId);
    expect(view.inputDisabled()).toBe(false);
    expect(view.inputText()).toBe("");
    expect(host.scene.accepts(a)).toBe(false);
    expect(host.scene.accepts(host.scene.snapshot)).toBe(true);
    await host.receive(commandA);
    expect(host.scene.snapshot.draft.text).toBe("");
    view.receive(initial);
    view.receive(a);
    view.edit("B 的原稿");
    const commandB = view.messages.shift();
    expect(commandB).toMatchObject({
      command: "draft.replace",
      sessionId: "B",
      sceneRevision: host.scene.snapshot.sceneRevision,
    });
    await host.receive(commandB);
    expect(host.scene.snapshot.draft.text).toBe("B 的原稿");
    await host.close();
    expect(closeCalls).toBe(1);
    expect(transport.connected).toBe(false);
    atomicOwners.delete(host);
  });

  it("atomic scene A to new workspace to B publishes the final identity in every revision", async () => {
    expect(atomicOwners.size).toBe(0);
    const frames: PanelSnapshot[] = [];
    let view: ReturnType<typeof page> | undefined = undefined;
    const { host, selected } = fixture((snapshot) => {
      frames.push(snapshot);
      view?.receive(snapshot);
    });
    atomicOwners.add(host);
    view = page(host.scene.snapshot.viewId);
    for (const frame of frames) view.receive(frame);
    await host.receive(view.messages.shift());
    let closeCalls = 0;
    const transport = {
      connected: true,
      generation: 1,
      negotiated: { supportsSubmission: true, capabilities: [] },
      close() {
        closeCalls++;
        this.connected = false;
        return Promise.resolve();
      },
    };
    const client = transport as unknown as BridgeClient;
    host.scene.bind(client);
    host.scene.status(client, "connected");
    host.scene.workspace("/owned/first", "first");
    host.scene.selected("A", false, "confirm");
    expect(view.inputDisabled()).toBe(false);
    view.edit("A workspace draft");
    const commandA = view.messages.shift();
    await host.receive(commandA);
    expect(host.scene.snapshot.draft.text).toBe("A workspace draft");
    const a = host.scene.snapshot;
    let start = frames.length;
    host.scene.workspace("/owned/second", "second");
    expect(frames.slice(start)).toHaveLength(1);
    const unselected = host.scene.snapshot;
    expect(unselected.sceneRevision).toBe(a.sceneRevision + 1);
    expect(unselected.sessionId).toBeNull();
    expect(view.inputDisabled()).toBe(true);
    expect(view.inputText()).toBe("");
    expect(host.scene.accepts(a)).toBe(false);
    expect(host.scene.accepts(unselected)).toBe(true);
    view.receive(a);
    view.click();
    const workspaceCommand = view.messages.shift();
    expect(workspaceCommand).toMatchObject({
      command: "bridge.select",
      sessionId: null,
      sceneRevision: unselected.sceneRevision,
    });
    await host.receive(workspaceCommand);
    expect(selected()).toBe(1);
    await host.receive(commandA);
    expect(host.scene.snapshot.draft.text).toBe("");
    start = frames.length;
    host.scene.selected("B", false, "confirm");
    expect(frames.slice(start)).toHaveLength(1);
    expect(host.scene.snapshot.sceneRevision).toBe(unselected.sceneRevision + 1);
    expect(view.inputDisabled()).toBe(false);
    view.receive(a);
    view.receive(unselected);
    view.edit("B workspace draft");
    const commandB = view.messages.shift();
    expect(commandB).toMatchObject({
      command: "draft.replace",
      sessionId: "B",
      sceneRevision: host.scene.snapshot.sceneRevision,
    });
    expect(host.scene.accepts(unselected)).toBe(false);
    await host.receive(commandB);
    expect(host.scene.snapshot.draft.text).toBe("B workspace draft");
    await host.close();
    expect(closeCalls).toBe(1);
    expect(transport.connected).toBe(false);
    atomicOwners.delete(host);
  });

  it("early snapshot followed by ready keeps actual select-button commands usable", async () => {
    const { host, draft, selected } = fixture();
    try {
      const original = host.scene.snapshot;
      const view = page(original.viewId);
      view.receive(original); // Visibility or autoConnect publishes before page ready.
      await host.receive(view.messages.shift());
      view.receive(host.scene.snapshot);
      expect(host.scene.snapshot.viewId).toBe(original.viewId);
      view.click();
      await host.receive(view.messages.shift());
      expect(selected()).toBe(1);
      await host.receive({ version: 1, command: "ready" });
      expect(host.scene.snapshot.viewId).toBe(original.viewId);
      expect(host.scene.snapshot.draft).toEqual(draft);
    } finally {
      await host.close();
    }
  });

  it("new page rejects an old first snapshot and old-page commands while preserving the draft", async () => {
    const { host, draft, selected } = fixture();
    try {
      const old = host.scene.snapshot;
      const oldPage = page(old.viewId);
      oldPage.messages.shift();
      oldPage.receive(old);
      host.scene.attachView();
      const current = host.scene.snapshot;
      const fresh = page(current.viewId);
      fresh.messages.shift();
      fresh.receive(old);
      expect(fresh.status()).toBe("");
      oldPage.click();
      await host.receive(oldPage.messages.shift());
      expect(selected()).toBe(0);
      fresh.receive(current);
      fresh.click();
      await host.receive(fresh.messages.shift());
      expect(selected()).toBe(1);
      expect(host.scene.snapshot.draft).toEqual(draft);
    } finally {
      await host.close();
    }
  });

  it("same-view lower revisions and same-revision different sessions remain rejected", async () => {
    const { host, draft } = fixture();
    try {
      host.scene.invalidate();
      const current = host.scene.snapshot;
      const view = page(current.viewId);
      view.receive(current);
      view.receive({ ...current, sceneRevision: current.sceneRevision - 1, notice: "stale" });
      view.receive({ ...current, sessionId: "foreign-session", notice: "foreign" });
      view.messages.shift();
      view.click();
      expect(view.messages.shift()).toEqual({
        version: 1,
        command: "bridge.select",
        viewId: current.viewId,
        sceneRevision: current.sceneRevision,
        sessionId: current.sessionId,
      });
      expect(host.scene.snapshot.draft).toEqual(draft);
    } finally {
      await host.close();
    }
  });
});
