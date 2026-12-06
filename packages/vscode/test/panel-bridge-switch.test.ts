import { expect, it, vi } from "vitest";
import type { BridgeHandlers } from "../src/bridge-client.js";
import { BridgeCallError } from "../src/bridge-rpc-owner.js";
import { PanelHostController, type PanelHostPorts } from "../src/panel-host-controller.js";
import type { PanelSnapshot } from "../src/panel-types.js";

const ram = vi.hoisted(() => ({
  clients: [] as Array<{
    connected: boolean;
    generation: number;
    dataDirectory: string;
    negotiated: {
      instanceId: string;
      capabilities: string[];
      supportsSubmission: boolean;
      supportsAttachment: boolean;
      supportsResumeCwd: boolean;
    };
    handlers: BridgeHandlers;
    calls: Array<{ method: string; params: unknown }>;
    retired: number;
    beforeAttachSend?: (check: () => void) => void;
    duringAttach?: () => void;
    attachError?: Error;
  }>,
  instances: new Map<string, string>(),
  failConnect: 0,
}));

function clientAt(index: number) {
  const client = ram.clients[index];
  if (client === undefined) throw new Error("Expected RAM bridge client");
  return client;
}

// The bridge transport and read resources are RAM-only; no daemon, process, file, or model is used.
vi.mock("../src/bridge-client.js", () => ({
  BridgeClient: class {
    connected = false;
    generation = 1;
    readonly dataDirectory: string;
    readonly negotiated: {
      instanceId: string;
      capabilities: string[];
      supportsSubmission: boolean;
      supportsAttachment: boolean;
      supportsResumeCwd: boolean;
    };
    readonly calls: Array<{ method: string; params: unknown }> = [];
    retired = 0;
    beforeAttachSend?: (check: () => void) => void;
    duringAttach?: () => void;
    attachError?: Error;
    constructor(
      path: string,
      readonly handlers: BridgeHandlers,
    ) {
      this.dataDirectory = path;
      this.negotiated = {
        instanceId: ram.instances.get(path) ?? path,
        capabilities: [],
        supportsSubmission: true,
        supportsAttachment: true,
        supportsResumeCwd: true,
      };
      ram.clients.push(this);
    }
    connect(): void {
      if (ram.failConnect > 0) {
        ram.failConnect--;
        this.handlers.onStatus("disconnected");
        return;
      }
      this.connected = true;
      this.handlers.onStatus("connected");
    }
    observe(): () => void {
      return () => undefined;
    }
    captureInputViewOwner() {
      return { retire: () => this.retired++ };
    }
    async call(
      method: string,
      params: { sessionId?: string },
      ...[, beforeSend]: [timeout?: number, beforeSend?: () => void]
    ): Promise<unknown> {
      if (method === "session/attach" && this.beforeAttachSend !== undefined) {
        if (beforeSend === undefined) throw new Error("Expected an automatic attach send guard");
        try {
          this.beforeAttachSend(beforeSend);
        } catch (cause) {
          throw new BridgeCallError("not_sent", cause);
        }
      }
      this.calls.push({ method, params });
      if (method === "session/attach") {
        this.duringAttach?.();
        if (this.attachError !== undefined) {
          const error = this.attachError;
          delete this.attachError;
          throw error;
        }
        return { sessionId: params.sessionId, status: "idle", mode: "plan" };
      }
      if (method === "session/start") return { sessionId: "new-session" };
      throw new Error("Unexpected RAM RPC: " + method);
    }
    async close(): Promise<void> {
      this.connected = false;
    }
  },
}));

function fixture(extra: Partial<PanelHostPorts> = {}) {
  ram.clients.length = 0;
  ram.instances.clear();
  ram.failConnect = 0;
  ram.instances.set("root-a", "instance-a");
  ram.instances.set("root-b", "instance-b");
  let selected = "root-a";
  let published: PanelSnapshot | undefined;
  const ports: PanelHostPorts = {
    trusted: () => true,
    recordPath: () => selected,
    chooseRecord: async () => selected,
    saveRecord: async () => undefined,
    chooseWorkspace: async () => ({ path: "D:\\fixture", label: "fixture" }),
    workspaceCurrent: () => true,
    chooseImage: async () => undefined,
    chooseFile: async () => undefined,
    openDiffFile: async () => undefined,
    notifyApproval: async () => undefined,
    publish: (snapshot) => {
      published = snapshot;
    },
    ...extra,
  };
  const host = new PanelHostController(ports);
  vi.spyOn(host.reads, "catalogEntry").mockReturnValue(true);
  vi.spyOn(host.reads, "drainHistory").mockResolvedValue(undefined);
  vi.spyOn(host.inspect, "drainDiff").mockResolvedValue(undefined);
  vi.spyOn(host.queue, "close").mockResolvedValue(undefined);
  vi.spyOn(host.queue, "open").mockResolvedValue(undefined);
  vi.spyOn(host.queueActions, "publish").mockImplementation(() => undefined);
  vi.spyOn(host.inputViews, "open").mockImplementation(() => undefined);
  vi.spyOn(host.inputViews, "close").mockResolvedValue(undefined);
  vi.spyOn(host.drafts, "stop").mockResolvedValue(undefined);
  return {
    host,
    select: (path: string) => {
      selected = path;
    },
    snapshot: () => {
      if (published === undefined) throw new Error("Expected a published panel snapshot");
      return published;
    },
  };
}

it("does not attach or operate on the old session after explicit bridge selection", async () => {
  const { host, select } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  const original = host.scene.snapshot.draft;
  host.drafts.replace(original.submissionId, original.revision, "original draft");
  select("root-b");
  await host.connect(true);
  const second = clientAt(1);
  expect(second.calls).toEqual([]);
  expect(host.scene.snapshot.draft.text).toBe("original draft");
  await expect(host.mode("full")).rejects.toThrow();
  await expect(host.interrupt()).rejects.toThrow();
  await expect(host.approve("old-approval", "denied")).rejects.toThrow();
  await expect(
    host.action({
      command: "draft.submit",
      submissionId: original.submissionId,
      revision: 1,
      operation: "message",
    }),
  ).rejects.toThrow();
  expect(second.calls).toEqual([]);
  await host.session("new");
  expect(second.calls.map((call) => call.method)).toEqual(["session/start", "session/attach"]);
  await host.close();
});

it("isolates colliding session IDs after the same data root restarts", async () => {
  const { host, select } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  const original = host.scene.snapshot.draft;
  host.drafts.replace(original.submissionId, original.revision, "root-a draft");
  host.scene.patch({
    messages: [
      {
        key: "old",
        role: "user",
        text: "root-a message",
        at: null,
        origin: null,
        streaming: false,
      },
    ],
  });
  select("root-b");
  await host.connect(true);
  await host.session("attach", "same-session");
  expect(host.scene.snapshot.draft.text).toBe("");
  expect(host.scene.snapshot.messages).toEqual([]);
  ram.instances.set("root-a", "instance-a-restarted");
  select("root-a");
  await host.connect(true);
  expect(clientAt(2).calls).toEqual([]);
  await host.session("attach", "same-session");
  expect(host.scene.snapshot.draft.text).toBe("");
  expect(host.drafts.savedDraft("root-a", "instance-a", "same-session")?.text).toBe("root-a draft");
  expect(host.scene.snapshot.messages).toEqual([]);
  await host.close();
});

it("shows and explicitly restores the original instance's local draft after switching bridges", async () => {
  const { host, select, snapshot } = fixture();
  await host.connect();
  await host.session("new");
  const initial = host.scene.snapshot.draft;
  host.drafts.replace(initial.submissionId, initial.revision, "root-a draft");
  const withText = host.scene.snapshot.draft;
  await host.action({
    command: "image.paste",
    submissionId: withText.submissionId,
    revision: withText.revision,
    image: { mime: "image/png", dataB64: "iVBORw==" },
  });
  const originalImages = host.scene.snapshot.draft.images;
  expect(originalImages).toHaveLength(1);

  select("root-b");
  await host.connect(true);
  expect(snapshot().localDraftSessions).toEqual([]);
  await host.session("new");
  expect(host.scene.snapshot.sessionId).toBe("new-session");
  expect(host.scene.snapshot.draft.text).toBe("");
  expect(host.scene.snapshot.draft.images).toEqual([]);
  const other = host.scene.snapshot.draft;
  host.drafts.replace(other.submissionId, other.revision, "root-b draft");

  select("root-a");
  await host.connect(true);
  const entry = snapshot().localDraftSessions?.find((value) => value.sessionId === "new-session");
  expect(entry).toMatchObject({ imageCount: 1, fileCount: 0, attachable: true });
  if (entry === undefined) throw new Error("Expected the original local draft");
  await host.action({ command: "localDraft.show", token: entry.token });
  expect(snapshot().localDraftPreview?.draft).toMatchObject({
    text: "root-a draft",
    images: originalImages,
  });
  expect(host.scene.snapshot.draft.text).toBe("root-b draft");

  vi.mocked(host.reads.catalogEntry).mockReturnValue(false);
  await host.action({ command: "localDraft.attach", token: entry.token });
  expect(clientAt(2).calls).toEqual([
    { method: "session/attach", params: { sessionId: "new-session" } },
  ]);
  expect(host.scene.snapshot.draft.text).toBe("root-a draft");
  expect(host.scene.snapshot.draft.images).toEqual(originalImages);
  expect(host.drafts.savedDraft("root-b", "instance-b", "new-session")?.text).toBe("root-b draft");
  await host.close();
});

it("keeps a same-root, same-session draft previewable but cannot attach it on another instance", async () => {
  const { host, select, snapshot } = fixture();
  await host.connect();
  await host.session("new");
  const original = host.scene.snapshot.draft;
  host.drafts.replace(original.submissionId, original.revision, "original instance draft");

  ram.instances.set("root-a", "instance-a-restarted");
  select("root-a");
  await host.connect(true);
  const entry = snapshot().localDraftSessions?.find((value) => value.sessionId === "new-session");
  expect(entry?.attachable).toBe(false);
  if (entry === undefined) throw new Error("Expected the retained original instance draft");
  await host.action({ command: "localDraft.show", token: entry.token });
  expect(snapshot().localDraftPreview?.draft.text).toBe("original instance draft");
  await expect(host.action({ command: "localDraft.attach", token: entry.token })).rejects.toThrow();
  expect(clientAt(1).calls).toEqual([]);

  await host.session("attach", "new-session");
  expect(host.scene.snapshot.draft.text).toBe("");
  expect(host.drafts.savedDraft("root-a", "instance-a", "new-session")?.text).toBe(
    "original instance draft",
  );
  expect(
    snapshot().localDraftSessions?.find((value) => value.token === entry.token)?.attachable,
  ).toBe(false);

  ram.instances.set("root-a", "instance-a");
  await host.connect(true);
  expect(
    snapshot().localDraftSessions?.find((value) => value.token === entry.token)?.attachable,
  ).toBe(true);
  await host.action({ command: "localDraft.attach", token: entry.token });
  expect(host.scene.snapshot.draft.text).toBe("original instance draft");
  await host.close();
});

it("retains the original local draft when queue observation fails after the attach is confirmed", async () => {
  const { host, select, snapshot } = fixture();
  vi.mocked(host.queue.open).mockRejectedValueOnce(new Error("queue observation unavailable"));
  await host.connect();
  await expect(host.session("new")).rejects.toThrow("queue observation unavailable");
  expect(clientAt(0).calls.map((call) => call.method)).toEqual(["session/start", "session/attach"]);
  expect(host.scene.snapshot.sessionId).toBe("new-session");
  const original = host.scene.snapshot.draft;
  host.drafts.replace(original.submissionId, original.revision, "draft after queue error");

  select("root-b");
  await host.connect(true);
  await host.session("new");
  select("root-a");
  await host.connect(true);
  const entry = snapshot().localDraftSessions?.find((value) => value.sessionId === "new-session");
  expect(entry?.attachable).toBe(true);
  if (entry === undefined) throw new Error("Expected the draft from the confirmed attach");
  await host.action({ command: "localDraft.show", token: entry.token });
  expect(snapshot().localDraftPreview?.draft.text).toBe("draft after queue error");
  vi.mocked(host.reads.catalogEntry).mockReturnValue(false);
  await host.action({ command: "localDraft.attach", token: entry.token });
  expect(host.scene.snapshot.draft.text).toBe("draft after queue error");
  await host.close();
});

it("retains the draft and revokes the old session when its workspace becomes unavailable", async () => {
  let workspaceAvailable = true;
  const { host, snapshot } = fixture({
    workspaceCurrent: (path) => workspaceAvailable && path === "D:\\fixture",
  });
  await host.connect();
  await host.session("new");
  const draft = host.scene.snapshot.draft;
  host.drafts.replace(draft.submissionId, draft.revision, "keep this draft");
  host.scene.patch({
    inputQueue: {
      phase: "available",
      value: { items: [], queueVersion: 7, activity: null, controlled: true },
      error: null,
      more: false,
    },
  });
  const local = host.localDrafts.snapshot().localDraftSessions?.[0];
  if (local === undefined) throw new Error("Expected the attached session's local draft");
  expect(local.attachable).toBe(true);
  expect(snapshot().features).toContain("send");
  const closes = vi.mocked(host.queue.close).mock.calls.length;
  const inputCloses = vi.mocked(host.inputViews.close).mock.calls.length;

  workspaceAvailable = false;
  host.trustChanged();
  expect(snapshot().draft.text).toBe("keep this draft");
  expect(snapshot().session).toMatchObject({ busy: false, phase: "工作区已变化", mode: null });
  expect(snapshot().features).not.toContain("send");
  expect(snapshot().inputQueue).toMatchObject({ phase: "idle", value: null });
  expect(host.queue.close).toHaveBeenCalledTimes(closes + 1);
  expect(host.inputViews.close).toHaveBeenCalledTimes(inputCloses + 1);
  expect(
    snapshot().localDraftSessions?.find((entry) => entry.token === local.token)?.attachable,
  ).toBe(false);
  await host.action({ command: "localDraft.show", token: local.token });
  expect(snapshot().localDraftPreview?.draft.text).toBe("keep this draft");
  await expect(host.action({ command: "localDraft.attach", token: local.token })).rejects.toThrow();
  await expect(host.mode("full")).rejects.toThrow();
  await expect(
    host.action({
      command: "draft.submit",
      submissionId: draft.submissionId,
      revision: draft.revision + 1,
      operation: "message",
    }),
  ).rejects.toThrow();
  expect(clientAt(0).calls.map((call) => call.method)).toEqual(["session/start", "session/attach"]);
  await host.close();
});

it("revokes an attached session with an unknown working directory after a workspace change", async () => {
  const { host, snapshot } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  expect(host.scene.capture().cwd).toBe("");
  const draft = host.scene.snapshot.draft;
  host.drafts.replace(draft.submissionId, draft.revision, "keep unknown-workspace draft");
  host.scene.patch({
    inputQueue: {
      phase: "available",
      value: { items: [], queueVersion: 7, activity: null, controlled: true },
      error: null,
      more: false,
    },
  });
  expect(snapshot().features).toContain("send");
  const closes = vi.mocked(host.queue.close).mock.calls.length;

  host.trustChanged();
  expect(snapshot().draft.text).toBe("keep unknown-workspace draft");
  expect(snapshot().session).toMatchObject({ busy: false, phase: "工作区已变化", mode: null });
  expect(snapshot().features).not.toContain("send");
  expect(snapshot().inputQueue).toMatchObject({ phase: "idle", value: null });
  expect(host.queue.close).toHaveBeenCalledTimes(closes + 1);
  await expect(host.mode("full")).rejects.toThrow();
  await host.connect();
  expect(clientAt(1).calls).toEqual([]);
  expect(host.scene.snapshot.draft.text).toBe("keep unknown-workspace draft");
  await host.close();
});

it("reattaches once when the original client reconnects", async () => {
  const { host } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  const original = clientAt(0);
  original.connected = false;
  original.handlers.onStatus("reconnecting");
  original.generation++;
  original.connected = true;
  original.handlers.onStatus("connected");
  await vi.waitFor(() =>
    expect(original.calls.filter((call) => call.method === "session/attach")).toHaveLength(2),
  );
  expect(original.retired).toBe(0);
  await host.close();
});

it("does not reuse a reconnect selection revoked while the original bridge is disconnected", async () => {
  let workspaceAvailable = true;
  const { host, snapshot } = fixture({
    workspaceCurrent: (path) => workspaceAvailable && path === "D:\\fixture",
  });
  await host.connect();
  await host.session("new");
  const draft = host.scene.snapshot.draft;
  host.drafts.replace(draft.submissionId, draft.revision, "draft from the original workspace");
  const original = clientAt(0);
  original.connected = false;
  original.handlers.onStatus("reconnecting");
  const releases = vi.mocked(host.queue.close);
  const originalReleases = releases.mock.calls.length;
  let release!: () => void;
  releases.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const reconnect = host.connect();
  try {
    await vi.waitFor(() => expect(releases).toHaveBeenCalledTimes(originalReleases + 1));
    workspaceAvailable = false;
    host.trustChanged();
    expect(snapshot().draft.text).toBe("draft from the original workspace");
    expect(snapshot().session.phase).toBe("工作区已变化");
    expect(snapshot().features).not.toContain("send");
    workspaceAvailable = true;
    host.trustChanged();
    release();
    await reconnect;
    const reconnected = clientAt(1);
    expect(reconnected.calls).toEqual([]);
    expect(snapshot().session.phase).toBe("等待在新桥选择会话");
    expect(snapshot().draft.text).toBe("draft from the original workspace");
    await host.session("attach", "new-session");
    expect(reconnected.calls).toEqual([
      { method: "session/attach", params: { sessionId: "new-session" } },
    ]);
    expect(snapshot().draft.text).toBe("draft from the original workspace");
  } finally {
    release();
    await Promise.allSettled([reconnect]);
    await host.close();
  }
});

it("checks the known workspace again before automatic attachment on a reconnected bridge", async () => {
  let workspaceAvailable = true;
  const { host, snapshot } = fixture({
    workspaceCurrent: (path) => workspaceAvailable && path === "D:\\fixture",
  });
  await host.connect();
  try {
    await host.session("new");
    const restore = clientAt(0);
    restore.connected = false;
    restore.handlers.onStatus("reconnecting");
    workspaceAvailable = false;
    restore.generation++;
    restore.connected = true;
    restore.handlers.onStatus("connected");
    expect(restore.calls.map((call) => call.method)).toEqual(["session/start", "session/attach"]);
    expect(snapshot().session.phase).toBe("工作区已变化");
    expect(snapshot().features).not.toContain("send");
    expect(restore.retired).toBe(0);
  } finally {
    await host.close();
  }
});

it("does not dispatch automatic attachment when the workspace changes before the bridge sends", async () => {
  let workspaceAvailable = true;
  const { host, snapshot } = fixture({
    workspaceCurrent: (path) => workspaceAvailable && path === "D:\\fixture",
  });
  await host.connect();
  try {
    await host.session("new");
    const draft = host.scene.snapshot.draft;
    host.drafts.replace(draft.submissionId, draft.revision, "draft survives the send guard");
    const original = clientAt(0);
    original.connected = false;
    original.handlers.onStatus("reconnecting");
    const beforeSend = vi.fn((check: () => void) => {
      workspaceAvailable = false;
      const closedWhileWriting = vi.mocked(host.queue.close).mock.calls.length;
      try {
        check();
      } finally {
        expect(host.queue.close).toHaveBeenCalledTimes(closedWhileWriting);
        workspaceAvailable = true;
      }
    });
    original.beforeAttachSend = beforeSend;
    original.generation++;
    original.connected = true;
    original.handlers.onStatus("connected");
    await vi.waitFor(() => expect(snapshot().session.phase).toBe("工作区已变化"));
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(snapshot().draft.text).toBe("draft survives the send guard");
    expect(snapshot().features).not.toContain("send");
    expect(original.calls.map((call) => call.method)).toEqual(["session/start", "session/attach"]);
    expect(original.retired).toBe(0);
  } finally {
    await host.close();
  }
});

it("keeps target events received before attach and treats early approvals as unconfirmed", async () => {
  const { host } = fixture();
  await host.connect();
  const client = clientAt(0);
  client.duringAttach = () => {
    client.handlers.onSessionEvent({
      type: "turn/started",
      sessionId: "same-session",
      turnId: "early",
      at: 1,
      seq: 1,
    });
    client.handlers.onApprovalRequest({
      approvalId: "early-approval",
      tool: "write_file",
      path: "fixture.txt",
    });
  };
  await host.session("attach", "same-session");
  expect(host.scene.snapshot.session.busy).toBe(true);
  expect(host.scene.snapshot.approvals[0]?.phase).toBe("unavailable");
  await expect(host.approve("early-approval", "approved")).rejects.toThrow();
  expect(client.calls.filter((call) => call.method === "approval/respond")).toEqual([]);
  await host.close();
});

it("reattaches through the reconnect button only when the original instance matches", async () => {
  const { host } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  await host.connect();
  const reconnected = clientAt(1);
  await vi.waitFor(() =>
    expect(reconnected.calls.filter((call) => call.method === "session/attach")).toHaveLength(1),
  );
  await host.close();
});

it("replays only original-session events when a same-ID reattach was not sent", async () => {
  const { host } = fixture();
  await host.connect();
  host.scene.workspace("D:\\fixture", "fixture");
  await host.session("attach", "same-session");
  host.scene.patch({
    inputQueue: {
      phase: "available",
      value: { items: [], queueVersion: 42, activity: null, controlled: true },
      error: null,
      more: false,
    },
  });
  const client = clientAt(0);
  let target = "different-session";
  client.duringAttach = () => {
    client.handlers.onSessionEvent({
      type: "turn/started",
      sessionId: target,
      turnId: "early",
      at: 1,
      seq: 1,
    });
    client.handlers.onApprovalRequest({
      approvalId: "unknown-owner",
      tool: "write_file",
      path: "fixture.txt",
    });
  };
  client.attachError = new BridgeCallError("not_sent", new Error("not dispatched"));
  await expect(host.session("attach", target)).rejects.toBeInstanceOf(BridgeCallError);
  expect(host.scene.snapshot.session.busy).toBe(false);
  expect(host.scene.snapshot.approvals).toMatchObject([
    { approvalId: "unknown-owner", phase: "unavailable" },
  ]);
  expect(host.scene.snapshot.inputQueue).toMatchObject({ phase: "idle", value: null });
  expect(host.queue.open).toHaveBeenCalledTimes(2);
  await expect(host.approve("unknown-owner", "approved")).rejects.toThrow();
  target = "same-session";
  client.attachError = new BridgeCallError("not_sent", new Error("not dispatched"));
  await expect(host.session("attach", target)).rejects.toBeInstanceOf(BridgeCallError);
  expect(host.scene.snapshot.session.busy).toBe(true);
  expect(host.scene.snapshot.approvals).toMatchObject([
    { approvalId: "unknown-owner", phase: "unavailable" },
  ]);
  expect(host.queue.open).toHaveBeenCalledTimes(3);
  expect(client.calls.filter((call) => call.method === "approval/respond")).toEqual([]);
  expect(client.retired).toBe(0);
  await host.close();
});

it("settles a known original approval while a different attach is not sent", async () => {
  const { host } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  const client = clientAt(0);
  client.handlers.onApprovalRequest({
    approvalId: "known",
    tool: "write_file",
    path: "fixture.txt",
  });
  expect(host.scene.snapshot.approvals[0]?.phase).toBe("pending");
  client.duringAttach = () => {
    client.handlers.onApprovalRequest({
      approvalId: "unknown",
      tool: "write_file",
      path: "other.txt",
    });
    client.handlers.onApprovalClosed?.({
      approvalId: "known",
      status: "settled",
      decision: "denied",
    });
  };
  client.attachError = new BridgeCallError("not_sent", new Error("not dispatched"));
  await expect(host.session("attach", "different-session")).rejects.toBeInstanceOf(BridgeCallError);
  expect(host.scene.snapshot.approvals).toMatchObject([
    { approvalId: "known", phase: "unavailable" },
    { approvalId: "unknown", phase: "unavailable" },
  ]);
  await expect(host.approve("known", "approved")).rejects.toThrow();
  await expect(host.approve("unknown", "approved")).rejects.toThrow();
  expect(client.calls.filter((call) => call.method === "approval/respond")).toEqual([]);
  await host.close();
});

it("does not submit a dialog decision after approval close is staged during attach", async () => {
  let decide!: (decision: "approved") => void;
  const decision = new Promise<"approved">((resolve) => {
    decide = resolve;
  });
  const { host } = fixture({ notifyApproval: () => decision });
  await host.connect();
  await host.session("attach", "same-session");
  const client = clientAt(0);
  client.handlers.onApprovalRequest({
    approvalId: "known",
    tool: "write_file",
    path: "fixture.txt",
  });
  client.duringAttach = () => {
    client.handlers.onApprovalClosed?.({
      approvalId: "known",
      status: "settled",
      decision: "denied",
    });
    decide("approved");
  };
  client.attachError = new BridgeCallError("not_sent", new Error("not dispatched"));
  await expect(host.session("attach", "different-session")).rejects.toBeInstanceOf(BridgeCallError);
  await Promise.resolve();
  expect(client.calls.filter((call) => call.method === "approval/respond")).toEqual([]);
  expect(host.scene.snapshot.approvals[0]?.phase).toBe("unavailable");
  await host.close();
});

it("keeps an overflow warning visible through the original client's reconnect status", async () => {
  const { host } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  const client = clientAt(0);
  client.duringAttach = () => {
    for (let seq = 1; seq <= 129; seq++)
      client.handlers.onSessionEvent({
        type: "turn/started",
        sessionId: "same-session",
        turnId: "burst",
        at: 1,
        seq,
      });
  };
  await expect(host.session("attach", "same-session")).rejects.toThrow();
  expect(client.retired).toBe(1);
  client.connected = false;
  client.handlers.onStatus("reconnecting");
  client.generation++;
  client.connected = true;
  client.handlers.onStatus("connected");
  expect(host.scene.snapshot.notice).toContain("事件未完整保留");
  await host.connect();
  expect(host.scene.snapshot.notice).toContain("事件未完整保留");
  expect(clientAt(1).calls).toEqual([]);
  await host.close();
});

it("retains the confirmed reconnect source across a failed handshake and manual retry", async () => {
  const { host } = fixture();
  await host.connect();
  await host.session("attach", "same-session");
  ram.failConnect = 1;
  await host.connect();
  expect(clientAt(1).connected).toBe(false);
  await host.connect();
  const retried = clientAt(2);
  await vi.waitFor(() =>
    expect(retried.calls.filter((call) => call.method === "session/attach")).toHaveLength(1),
  );
  await host.close();
});
