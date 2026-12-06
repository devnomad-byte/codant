import { expect, it, vi } from "vitest";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import type { QueuedInputSnapshot } from "@codant/api/session-queue-protocol";
import type { BridgeClient } from "../src/bridge-client.js";
import { PanelDraftController } from "../src/panel-draft-controller.js";
import { PanelScene } from "../src/panel-scene.js";

// Queue reads and mutation failures are RAM substitutes; no daemon, model, filesystem or process runs.
async function fixture() {
  let failure: "unknown" | "not_sent" | "rejected" | undefined;
  const body = {
    text: "原队列编辑正文",
    images: [{ mime: "image/png" as const, dataB64: "iVBORw==" }],
    files: [{ path: "notes.md" }],
    permissionCeiling: "full" as const,
  };
  const pair = {
    body: {
      read: vi.fn(async () => body),
      send: vi.fn(async () => {
        if (failure !== undefined)
          throw new SessionQueueClientError(failure, {} as never, new Error("RAM failure"));
      }),
    },
    client: {
      claim: vi.fn(async () => undefined),
      uploadClose: vi.fn(async () => {
        throw new Error("RAM close unconfirmed");
      }),
    },
  };
  const makeClient = (dataDirectory: string, instanceId: string, inputQueue: unknown) => ({
    connected: true,
    generation: 1,
    dataDirectory,
    negotiated: { instanceId, capabilities: [] },
    inputQueue,
  });
  const scene = new PanelScene(() => undefined);
  const drafts = new PanelDraftController(scene);
  scene.bind(makeClient("root-a", "old-instance", pair) as unknown as BridgeClient);
  scene.selected("session", false, "plan");
  drafts.selected();
  const initial = scene.snapshot.draft;
  const input = {
    sessionId: "session",
    inputId: "00000000-0000-4000-8000-000000000001",
    revision: 1,
    delivery: "queued",
    adoption: "ready",
    permissionCeiling: "plan",
  } as unknown as QueuedInputSnapshot;
  await drafts.composeQueue(input, 1, true, initial.submissionId, initial.revision);
  const restore = (root = "root-a", session = "session") => {
    drafts.remember();
    let queueReads = 0;
    const client = {
      ...makeClient(root, "new-instance", undefined),
      get inputQueue() {
        queueReads++;
        return undefined;
      },
    };
    scene.bind(client as unknown as BridgeClient);
    scene.selected(session, false, "full", false, true);
    drafts.selected();
    return () => queueReads;
  };
  return {
    scene,
    drafts,
    pair,
    restore,
    setFailure: (kind: typeof failure) => {
      failure = kind;
    },
  };
}

it("locally detaches an unattempted edit after restart, preserving contents and strict ceiling", async () => {
  const { scene, drafts, pair, restore } = await fixture();
  const original = scene.snapshot.draft;
  // Even a wider displayed value cannot widen the original editor's permission ceiling.
  scene.patch({ draft: { ...original, permissionCeiling: "full" } });
  const queueReads = restore();
  expect(scene.snapshot.draft.text).toBe("");
  await drafts.detachSaved("root-a", "old-instance", "session", scene.capture());
  const detached = scene.snapshot.draft;
  expect(detached.submissionId).not.toBe(original.submissionId);
  expect(detached.text).toBe("原队列编辑正文");
  expect(detached.images[0]?.preview).toBe("data:image/png;base64,iVBORw==");
  expect(detached.permissionCeiling).toBe("plan");
  expect(detached.files).toEqual([{ path: "notes.md" }]);
  expect(detached.unconfirmedFileIndexes).toEqual([0]);
  expect(scene.snapshot.notice).toContain("可能仍会执行");
  expect(queueReads()).toBe(0);
  expect(pair.body.send).not.toHaveBeenCalled();
  expect(pair.client.claim).not.toHaveBeenCalled();

  // Intercept the first local enqueue after explicit file reselection; no request is dispatched.
  drafts.files(detached.submissionId, detached.revision, 0);
  let selected = scene.snapshot.draft;
  drafts.files(selected.submissionId, selected.revision, "notes.md");
  selected = scene.snapshot.draft;
  const queued = vi.spyOn(drafts.queued, "submit").mockImplementation(() => {
    throw new Error("RAM enqueue intercepted before dispatch");
  });
  Object.defineProperty(scene.client, "inputQueue", { value: {}, configurable: true });
  drafts.submit(selected.submissionId, selected.revision, "message");
  expect(queued).toHaveBeenCalledWith(
    selected.submissionId,
    expect.objectContaining({
      text: "原队列编辑正文",
      images: [{ mime: "image/png", dataB64: "iVBORw==" }],
      files: [{ path: "notes.md" }],
      permissionCeiling: "plan",
    }),
    undefined,
    undefined,
  );
  await drafts.stop();
});

it("requires file references to be reselected again after the original connection changes", async () => {
  const { scene, drafts, restore } = await fixture();
  const queueReads = restore();
  await drafts.detachSaved("root-a", "old-instance", "session", scene.capture());
  let draft = scene.snapshot.draft;
  expect(draft.fileBinding).toEqual({
    sceneRevision: scene.snapshot.sceneRevision,
    generation: 1,
    sessionId: "session",
  });
  expect(draft.unconfirmedFileIndexes).toEqual([0]);

  drafts.files(draft.submissionId, draft.revision, 0);
  draft = scene.snapshot.draft;
  expect(draft.files).toEqual([]);
  expect(draft.unconfirmedFileIndexes).toEqual([]);
  // The path stands in for an item already verified by PanelFileController's suggestion owner.
  drafts.files(draft.submissionId, draft.revision, "notes.md");
  draft = scene.snapshot.draft;
  expect(draft.files).toEqual([{ path: "notes.md" }]);
  expect(draft.unconfirmedFileIndexes).toEqual([]);

  const client = scene.client as unknown as { connected: boolean; generation: number };
  client.connected = false;
  scene.status(client as unknown as BridgeClient, "reconnecting");
  client.generation++;
  client.connected = true;
  scene.status(client as unknown as BridgeClient, "connected");
  scene.selected("session", false, "plan", true);
  draft = scene.snapshot.draft;
  drafts.submit(draft.submissionId, draft.revision, "message");
  expect(scene.snapshot.draft.unconfirmedFileIndexes).toEqual([0]);
  expect(scene.snapshot.draft.error).toContain("未确认文件");
  expect(queueReads()).toBe(0);
  await drafts.stop();
});

it.each(["not_sent", "unknown", "rejected"] as const)(
  "does not locally detach an edit after an attempted or unconfirmed operation: %s",
  async (kind) => {
    const { scene, drafts, pair, restore, setFailure } = await fixture();
    setFailure(kind);
    const initial = scene.snapshot.draft;
    await drafts.editQueue({
      command: "queue.editSave",
      submissionId: initial.submissionId,
      revision: initial.revision,
    });
    const queueReads = restore();
    const original = drafts.savedDraft("root-a", "old-instance", "session");
    const target = scene.snapshot.draft;
    expect(original).toBeDefined();
    await expect(
      Promise.resolve().then(() =>
        drafts.detachSaved("root-a", "old-instance", "session", scene.capture()),
      ),
    ).rejects.toThrow();
    expect(scene.snapshot.draft).toBe(target);
    expect(drafts.savedDraft("root-a", "old-instance", "session")).toBe(original);
    expect(queueReads()).toBe(0);
    expect(pair.body.send).toHaveBeenCalledTimes(1);
    await drafts.stop();
  },
);

it.each([
  ["root-b", "session"],
  ["root-a", "other-session"],
])(
  "does not detach a stale draft under a different data root or session",
  async (root, session) => {
    const { scene, drafts, restore } = await fixture();
    const original = scene.snapshot.draft;
    const queueReads = restore(root, session);
    const target = scene.snapshot.draft;
    await expect(
      Promise.resolve().then(() =>
        drafts.detachSaved("root-a", "old-instance", "session", scene.capture()),
      ),
    ).rejects.toThrow();
    expect(scene.snapshot.draft).toBe(target);
    expect(drafts.savedDraft("root-a", "old-instance", "session")).toBe(original);
    expect(queueReads()).toBe(0);
    await drafts.stop();
  },
);

it("does not replace a nonempty draft in the new instance", async () => {
  const { scene, drafts, restore } = await fixture();
  const original = scene.snapshot.draft;
  const queueReads = restore();
  const target = scene.snapshot.draft;
  drafts.replace(target.submissionId, target.revision, "当前实例已有草稿");
  const nonempty = scene.snapshot.draft;
  await expect(
    Promise.resolve().then(() =>
      drafts.detachSaved("root-a", "old-instance", "session", scene.capture()),
    ),
  ).rejects.toThrow();
  expect(scene.snapshot.draft).toBe(nonempty);
  expect(drafts.savedDraft("root-a", "old-instance", "session")).toBe(original);
  expect(queueReads()).toBe(0);
  await drafts.stop();
});

it("does not replace an empty target with an existing permission ceiling", async () => {
  const { scene, drafts, restore } = await fixture();
  const original = scene.snapshot.draft;
  const queueReads = restore();
  const target = { ...scene.snapshot.draft, permissionCeiling: "plan" as const };
  scene.patch({ draft: target });
  await expect(
    Promise.resolve().then(() =>
      drafts.detachSaved("root-a", "old-instance", "session", scene.capture()),
    ),
  ).rejects.toThrow();
  expect(scene.snapshot.draft).toBe(target);
  expect(drafts.savedDraft("root-a", "old-instance", "session")).toBe(original);
  expect(queueReads()).toBe(0);
  await drafts.stop();
});
