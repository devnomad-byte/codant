import { expect, it, vi } from "vitest";

import type { BridgeHandlers } from "../src/bridge-client.js";
import { parsePanelCommand } from "../src/panel-command.js";
import { PanelHostController, type PanelHostPorts } from "../src/panel-host-controller.js";

const ram = vi.hoisted(() => ({
  clients: [] as Array<{
    readonly readOnlyHistory: boolean;
    connected: boolean;
    generation: number;
    handlers: BridgeHandlers;
    calls: Array<{ method: string; params: Record<string, unknown> }>;
    deferCatalog: Promise<unknown> | undefined;
    captureInputCalls: number;
    includeImage: boolean;
  }>,
}));

// The transport alone is replaced. The production host, command parser, scene,
// history reader and response schemas run without a process, socket or filesystem.
vi.mock("../src/bridge-client.js", () => ({
  BridgeClient: class {
    connected = false;
    generation = 1;
    readonly dataDirectory: string;
    readonly readOnlyHistory: boolean;
    readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    deferCatalog: Promise<unknown> | undefined;
    captureInputCalls = 0;
    includeImage = false;
    readonly negotiated = {
      instanceId: "fixture-instance",
      capabilities: ["session/history", "session/context", "session/compact"],
      supportsSubmission: true,
      supportsAttachment: true,
      supportsResumeCwd: true,
    };
    constructor(
      path: string,
      readonly handlers: BridgeHandlers,
      options?: { readonly readOnlyHistory?: boolean },
    ) {
      this.dataDirectory = path;
      this.readOnlyHistory = options?.readOnlyHistory === true;
      ram.clients.push(this);
    }
    connect(): void {
      this.connected = true;
      this.handlers.onStatus("connected");
    }
    observe(): () => void {
      return () => undefined;
    }
    captureInputViewOwner() {
      this.captureInputCalls++;
      if (this.readOnlyHistory) throw new Error("Restricted bridge has no input owner");
      return { retire: () => undefined };
    }
    async call(method: string, params: Record<string, unknown>): Promise<unknown> {
      this.calls.push({ method, params });
      if (method === "session/catalog") {
        if (this.deferCatalog !== undefined) return this.deferCatalog;
        return {
          data: [{ id: this.dataDirectory + "-history", messages: 2, size: 20, updatedAt: 1 }],
        };
      }
      if (method === "session/historyOpen")
        return {
          handle: "original-handle",
          id: params.id,
          source: params.source,
          size: 20,
          capturedAt: 1,
        };
      if (method === "session/historyRead") {
        const second = params.cursor === 1;
        return {
          cursor: second ? 1 : 0,
          ...(!second ? { nextCursor: 1 } : {}),
          done: second,
          attachments: true,
          progress: { readBytes: second ? 20 : 10, totalBytes: 20 },
          fragments: this.includeImage
            ? [
                { kind: "record", lineOffset: 0, role: "user", compacted: false, valid: true },
                ...[
                  ["type", "imageRef"],
                  ["image.version", "1"],
                ].map(([field, text]) => ({
                  kind: "attachment",
                  lineOffset: 0,
                  group: "contentParts",
                  index: 0,
                  field,
                  textOffset: 0,
                  text,
                })),
                { kind: "attachmentEnd", lineOffset: 0, group: "contentParts", index: 0, valid: true },
              ]
            : [{
              kind: "text",
              lineOffset: second ? 10 : 0,
              field: "content",
              textOffset: 0,
              text: second ? "SECOND-PAGE" : "FIRST-PAGE",
              role: "user",
            }],
        };
      }
      if (method === "session/historyClose") return { ok: true };
      if (method === "session/start") return { sessionId: "new-session" };
      if (method === "session/attach")
        return { sessionId: params.sessionId, status: "idle", mode: "plan" };
      throw new Error("Unexpected RAM RPC: " + method);
    }
    async close(): Promise<void> {
      this.connected = false;
    }
  },
}));

function clientAt(index: number) {
  const client = ram.clients[index];
  if (client === undefined) throw new Error("Expected RAM bridge client");
  return client;
}

function fixture(initialTrusted: boolean) {
  ram.clients.length = 0;
  let trusted = initialTrusted;
  let selected = "root-a";
  const recordPath = vi.fn(() => "saved-root");
  const chooseRecord = vi.fn(async () => selected);
  const saveRecord = vi.fn<PanelHostPorts["saveRecord"]>(async () => undefined);
  const chooseWorkspace = vi.fn(async () => ({ path: "D:\\fixture", label: "fixture" }));
  const chooseImage = vi.fn(async () => undefined);
  const chooseFile = vi.fn(async () => undefined);
  const openDiffFile = vi.fn(async () => undefined);
  const notifyApproval = vi.fn(async () => undefined);
  const ports: PanelHostPorts = {
    trusted: () => trusted,
    recordPath,
    chooseRecord,
    saveRecord,
    chooseWorkspace,
    workspaceCurrent: () => true,
    chooseImage,
    chooseFile,
    openDiffFile,
    notifyApproval,
    publish: () => undefined,
  };
  const host = new PanelHostController(ports);
  // These unrelated owners have no acquired resource in this test.
  vi.spyOn(host.inspect, "drainDiff").mockResolvedValue(undefined);
  vi.spyOn(host.queue, "close").mockResolvedValue(undefined);
  vi.spyOn(host.queue, "open").mockResolvedValue(undefined);
  vi.spyOn(host.queueActions, "publish").mockImplementation(() => undefined);
  vi.spyOn(host.inputViews, "open").mockImplementation(() => undefined);
  vi.spyOn(host.inputViews, "close").mockResolvedValue(undefined);
  vi.spyOn(host.drafts, "stop").mockResolvedValue(undefined);
  return {
    host,
    recordPath,
    chooseRecord,
    saveRecord,
    chooseWorkspace,
    chooseImage,
    chooseFile,
    openDiffFile,
    notifyApproval,
    select: (value: string) => {
      selected = value;
    },
    setTrusted: (value: boolean) => {
      trusted = value;
    },
  };
}

it("requires an explicit ephemeral restricted bridge and only reads its original history pages", async () => {
  const f = fixture(false);
  const { host } = f;
  try {
    host.ready();
    await host.connect();
    expect(ram.clients).toHaveLength(0);
    expect(f.chooseRecord).not.toHaveBeenCalled();
    expect(f.saveRecord).not.toHaveBeenCalled();

    await host.action({ command: "bridge.select" });
    const client = clientAt(0);
    expect(client.readOnlyHistory).toBe(true);
    expect(f.chooseRecord).toHaveBeenCalledTimes(1);
    expect(f.saveRecord).not.toHaveBeenCalled();
    expect(client.calls).toEqual([]);
    expect(host.viewSnapshot().features).toEqual(["history"]);

    await host.action({ command: "catalog.open", source: "sessions" });
    await host.action({ command: "history.open", id: "root-a-history", source: "sessions" });
    expect(host.scene.snapshot.history.value?.fragments).toEqual([
      expect.objectContaining({ text: "FIRST-PAGE" }),
    ]);
    const before = [...client.calls];
    const initialDraft = host.scene.snapshot.draft;
    const origin = () => ({
      version: 1 as const,
      viewId: host.scene.snapshot.viewId,
      sceneRevision: host.scene.snapshot.sceneRevision,
      sessionId: host.scene.snapshot.sessionId,
    });
    const draft = { submissionId: initialDraft.submissionId, revision: initialDraft.revision };
    const denied = [
      { command: "session.new" },
      { command: "session.attach", id: "root-a-history" },
      { command: "session.resume", id: "root-a-history", source: "sessions" },
      { command: "approval.respond", approvalId: "approval-id", decision: "approved" },
      { command: "approval.respond", approvalId: "approval-id", decision: "denied" },
      { command: "mode.set", mode: "full" },
      { command: "context.compact" },
      { command: "file.choose", ...draft },
      { command: "file.query", ...draft, query: "example.txt" },
      { command: "file.select", ...draft, path: "example.txt" },
      { command: "image.choose", ...draft },
      { command: "swarm.message", antId: "ant-1", text: "must not be sent" },
      { command: "submission.cancel", submissionId: draft.submissionId },
      { command: "draft.replace", ...draft, text: "must not replace the draft" },
      { command: "draft.submit", ...draft, operation: "message" },
    ];
    for (const command of denied) {
      const raw = { ...origin(), ...command };
      expect(parsePanelCommand(raw)).not.toBeNull();
      await host.receive(raw);
    }
    const imageReply = vi.fn(async () => undefined);
    const image = {
      ...origin(),
      command: "history.image",
      readerId: 1,
      requestId: "a".repeat(32),
      lineOffset: 0,
      partIndex: 0,
    };
    expect(parsePanelCommand(image)).not.toBeNull();
    await host.receive(image, { current: () => true, reply: imageReply });
    expect(imageReply).not.toHaveBeenCalled();
    expect(client.calls).toEqual(before);
    const currentDraft = host.scene.snapshot.draft;
    expect({ ...currentDraft, error: initialDraft.error }).toEqual(initialDraft);
    expect(currentDraft.error).toContain("未确认");
    expect(f.chooseWorkspace).not.toHaveBeenCalled();
    expect(f.chooseFile).not.toHaveBeenCalled();
    expect(f.chooseImage).not.toHaveBeenCalled();
    expect(f.openDiffFile).not.toHaveBeenCalled();
    expect(f.notifyApproval).not.toHaveBeenCalled();

    await host.action({ command: "history.more" });
    expect(client.calls.at(-1)).toEqual({
      method: "session/historyRead",
      params: { handle: "original-handle", cursor: 1, includeAttachments: true },
    });
    expect(host.scene.snapshot.history.value?.fragments).toEqual([
      expect.objectContaining({ text: "FIRST-PAGE" }),
      expect.objectContaining({ text: "SECOND-PAGE" }),
    ]);
    await host.action({ command: "history.close" });
    expect(client.calls.at(-1)).toEqual({
      method: "session/historyClose",
      params: { handle: "original-handle" },
    });
  } finally {
    await host.close();
  }
});

it("does not publish a late restricted catalog from an old bridge generation", async () => {
  const f = fixture(false);
  const { host } = f;
  let resolveOld!: (value: unknown) => void;
  try {
    await host.action({ command: "bridge.select" });
    const old = clientAt(0);
    old.deferCatalog = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const pending = host.action({ command: "catalog.open", source: "sessions" });
    await vi.waitFor(() => expect(old.calls).toHaveLength(1));
    f.select("root-b");
    await host.action({ command: "bridge.select" });
    const current = clientAt(1);
    expect(current.readOnlyHistory).toBe(true);
    await host.action({ command: "catalog.open", source: "sessions" });
    resolveOld({ data: [{ id: "stale-history", messages: 1, size: 1, updatedAt: 1 }] });
    await pending;
    expect(host.scene.snapshot.catalog.value?.entries.map((entry) => entry.id)).toEqual([
      "root-b-history",
    ]);
    expect(f.saveRecord).not.toHaveBeenCalled();
  } finally {
    resolveOld?.({ data: [] });
    await host.close();
  }
});

it("keeps the restricted bridge read-only after trust is granted until explicit reselection", async () => {
  const f = fixture(false);
  try {
    await f.host.action({ command: "bridge.select" });
    const original = clientAt(0);
    // The scene can retain the previous trusted session even while the restricted
    // projection intentionally exposes no session to the Webview.
    f.host.scene.selected("legacy-session", false, "plan");
    expect(f.host.viewSnapshot().sessionId).toBeNull();
    f.setTrusted(true);
    expect(() => f.host.trustChanged()).not.toThrow();
    expect(original.captureInputCalls).toBe(0);
    expect(f.host.viewSnapshot().features).toEqual(["history"]);
    original.includeImage = true;
    await f.host.action({ command: "catalog.open", source: "sessions" });
    await f.host.action({ command: "history.open", id: "root-a-history", source: "sessions" });
    expect(f.host.scene.snapshot.history.value?.imagePreview).toBeUndefined();
    expect(original.calls.map(({ method }) => method)).toEqual([
      "session/catalog",
      "session/historyOpen",
      "session/historyRead",
    ]);
    const before = [...original.calls];

    await expect(f.host.action({ command: "bridge.connect" })).rejects.toThrow();
    await f.host.connect(false);
    await expect(f.host.session("attach", "legacy-session")).rejects.toThrow();
    expect(ram.clients).toHaveLength(1);
    expect(original.calls).toEqual(before);
    expect(f.saveRecord).not.toHaveBeenCalled();

    await f.host.action({ command: "bridge.select" });
    const current = clientAt(1);
    expect(current.readOnlyHistory).toBe(false);
    expect(original.connected).toBe(false);
    expect(current.calls).toEqual([]);
    expect(f.saveRecord).toHaveBeenCalledWith("root-a");
  } finally {
    await f.host.close();
  }
});

it("preserves explicit bridge persistence and session creation for a trusted workspace", async () => {
  const f = fixture(true);
  try {
    await f.host.action({ command: "bridge.select" });
    expect(f.saveRecord).toHaveBeenCalledWith("root-a");
    expect(clientAt(0).readOnlyHistory).toBe(false);
    await f.host.session("new");
    expect(clientAt(0).calls.map(({ method }) => method)).toEqual([
      "session/start",
      "session/attach",
    ]);
  } finally {
    await f.host.close();
  }
});
