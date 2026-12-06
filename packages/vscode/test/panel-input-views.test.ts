import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { QueuedInputBody, SavedQueuePage } from "@codant/api/session-queue-protocol";

import type { BridgeClient, BridgeInputViewOwner } from "../src/bridge-client.js";
import { PanelInputViews } from "../src/panel-input-views.js";
import { PanelQueueController } from "../src/panel-queue-controller.js";
import { PanelScene } from "../src/panel-scene.js";
import type { PanelSnapshot } from "../src/panel-types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const instanceId = "11111111-1111-4111-8111-111111111111";
const epoch = "22222222-2222-4222-8222-222222222222";
const recordId = "33333333-3333-4333-8333-333333333333";
const secondRecordId = "44444444-4444-4444-8444-444444444444";

/** Only the bridge and its JSON-RPC peer are substituted; schemas and input client remain real. */
class RamRpc {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  readonly listRequested = deferred<undefined>();
  readonly readRequested = deferred<undefined>();
  readonly listenerClosed = deferred<undefined>();
  readonly listReply = deferred<unknown>();
  readonly readReply = deferred<unknown>();
  readonly retired: string[] = [];
  listener: ((value: unknown) => void) | undefined;
  readonly input;

  constructor(
    readonly sessionId: string,
    readonly subscriptionId: string,
    readonly text: string,
    readonly paged = false,
  ) {
    this.input = {
      recordId,
      taskId: "original-task",
      turnId: "original-turn",
      generation: 1,
      submissionId: "original-submission",
      imageCount: 0,
      fileCount: 0,
      version: 1,
      units: text.length,
      available: true,
      sha256: createHash("sha256").update(Buffer.from(text, "utf16le")).digest("hex"),
    };
  }

  #snapshot(inputs: unknown[], second = false): Record<string, unknown> {
    return {
      sessionId: this.sessionId,
      subscriptionId: this.subscriptionId,
      epoch,
      version: this.paged ? 2 : 1,
      oldestRetainedVersion: 1,
      droppedThrough: 0,
      gap: false,
      historyUnknown: true,
      volatile: true,
      inputs,
      ...(this.paged && !second ? { nextVersion: 1 } : {}),
    };
  }

  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === "session/inputViewObserve") return Promise.resolve(this.#snapshot([this.input]));
    if (method === "session/inputViewList") {
      this.listRequested.resolve(undefined);
      return this.listReply.promise;
    }
    if (method === "session/inputViewRead") {
      this.readRequested.resolve(undefined);
      return this.readReply.promise;
    }
    if (method === "session/inputViewUnobserve") return Promise.resolve({ ok: true });
    return Promise.reject(new Error("Unexpected RAM input-view request: " + method));
  }

  releaseList(): void {
    this.listReply.resolve(
      this.#snapshot(
        [
          {
            recordId: secondRecordId,
            taskId: "second-task",
            turnId: "second-turn",
            generation: 1,
            imageCount: 0,
            fileCount: 0,
            version: 2,
            units: 0,
            available: false,
          },
        ],
        true,
      ),
    );
  }

  releaseRead(): void {
    this.readReply.resolve({
      sessionId: this.sessionId,
      epoch,
      input: this.input,
      offset: 0,
      text: this.text,
    });
  }
}

class RamBridge {
  connected = true;
  generation = 1;
  readonly negotiated = { instanceId, capabilities: [] as string[] };
  constructor(public rpc: RamRpc) {}

  captureInputViewOwner(): BridgeInputViewOwner {
    const original = this.rpc,
      generation = this.generation;
    const sameOwner = (): boolean =>
      this.connected && this.generation === generation && this.rpc === original;
    return {
      current: sameOwner,
      sameOwner,
      call: (method, params) =>
        sameOwner()
          ? original.call(method, params)
          : Promise.reject(new Error("Original RAM connection has changed")),
      listen: (listener) => {
        if (!sameOwner()) throw new Error("Original RAM connection has changed");
        original.listener = listener;
        return () => {
          if (original.listener === listener) original.listener = undefined;
          original.listenerClosed.resolve(undefined);
        };
      },
      retire: (reason) => {
        if (sameOwner()) original.retired.push(reason);
      },
    };
  }

  replace(rpc: RamRpc): void {
    this.generation++;
    this.rpc = rpc;
    this.connected = true;
  }
}

function fixture(rpc: RamRpc) {
  const bridge = new RamBridge(rpc),
    placeholder = deferred<undefined>(),
    ready = deferred<undefined>();
  const scene = new PanelScene((snapshot: PanelSnapshot) => {
    const input = snapshot.messages.find((message) => message.input?.recordId === recordId);
    if (input?.input?.state === "loading") placeholder.resolve(undefined);
    if (input?.input?.state === "ready") ready.resolve(undefined);
  });
  scene.bind(bridge as unknown as BridgeClient);
  scene.selected(rpc.sessionId, false, "confirm");
  return { bridge, scene, placeholder, ready, views: new PanelInputViews(scene) };
}

it("IDE saved queue remains read only and cannot open late text into another workspace", async () => {
  const sessionId = "selected-session";
  const subscriptionId = epoch;
  const nextCursor = secondRecordId;
  const entry = {
    sessionId: "original-session",
    inputId: recordId,
    revision: 1,
    delivery: "paused" as const,
    taskOutcome: "none" as const,
    physicalState: "none" as const,
    adoption: "none" as const,
    preview: "原稿",
    contentSha256: "0".repeat(64),
    contentBytes: 300,
  };
  const page: SavedQueuePage = {
    view: "list",
    instanceId,
    scopeSessionId: sessionId,
    subscriptionId,
    nextCursor,
    entries: [entry],
  };
  const late = deferred<QueuedInputBody>();
  const readSaved = vi.fn(() => late.promise);
  const claim = vi.fn();
  const client = {
    supported: true,
    observe: vi.fn(async () => ({ data: [], queueVersion: 0, subscriptionId })),
    unobserve: vi.fn(async () => undefined),
    takePendingChange: () => undefined,
    list: async () => ({ data: [], queueVersion: 0 }),
    activity: async () => ({ sessionId, queueVersion: 0, guidanceOpen: false }),
    saved: vi.fn(async () => page),
    claim,
  };
  const bridge = {
    connected: true,
    generation: 1,
    negotiated: { instanceId, supportsInputQueue: true, capabilities: [] },
    observe: () => () => undefined,
    inputQueue: { client, body: { readSaved } },
  };
  const scene = new PanelScene(() => undefined);
  scene.bind(bridge as unknown as BridgeClient);
  scene.workspace("isolated-first", "first");
  scene.selected(sessionId, false, "confirm");
  const draft = scene.snapshot.draft;
  const controller = new PanelQueueController(scene);
  await controller.open();
  await controller.saved("first");
  expect(client.saved).toHaveBeenCalledWith({
    view: "list",
    scopeSessionId: sessionId,
    subscriptionId,
  });
  expect(scene.snapshot.savedQueue?.value?.items).toMatchObject([
    { inputId: recordId, delivery: "paused" },
  ]);
  expect(scene.snapshot.savedQueue?.value?.items[0]).not.toHaveProperty("contentSha256");
  expect(scene.snapshot.draft).toBe(draft);
  const pending = controller.savedBody(recordId, 1);
  expect(readSaved).toHaveBeenCalledWith(page, entry);
  scene.workspace("isolated-second", "second");
  late.resolve({ text: "LATE ORIGINAL BODY", images: [] });
  await pending;
  expect(scene.snapshot.savedQueue).toBeUndefined();
  expect(claim).not.toHaveBeenCalled();
  await controller.close();
});

describe("IDE selected-session input observation", () => {
  it("retains a snapshot input delivered before the observer returns, then reads its original pages", async () => {
    const rpc = new RamRpc(
      "session-a",
      "55555555-5555-4555-8555-555555555555",
      "同会话输入 🌱\n原文",
      true,
    );
    const { views, scene, placeholder, ready } = fixture(rpc);
    views.open(true);
    await placeholder.promise;
    await rpc.listRequested.promise;
    expect(rpc.calls.some((call) => call.method === "session/inputViewRead")).toBe(false);
    expect(
      scene.snapshot.messages.find((message) => message.input?.recordId === recordId)?.text,
    ).toContain("正在读取");

    rpc.releaseList();
    await rpc.readRequested.promise;
    expect(rpc.calls.find((call) => call.method === "session/inputViewRead")?.params).toMatchObject(
      {
        sessionId: rpc.sessionId,
        subscriptionId: rpc.subscriptionId,
        epoch,
        input: { recordId, taskId: "original-task", turnId: "original-turn", version: 1 },
        offset: 0,
        limit: 4096,
      },
    );
    rpc.releaseRead();
    await ready.promise;
    expect(
      scene.snapshot.messages.find((message) => message.input?.recordId === recordId)?.text,
    ).toBe(rpc.text);
    await views.close();
    expect(rpc.calls.filter((call) => call.method === "session/inputViewUnobserve")).toEqual([
      {
        method: "session/inputViewUnobserve",
        params: { sessionId: rpc.sessionId, subscriptionId: rpc.subscriptionId },
      },
    ]);
    expect(rpc.listener).toBeUndefined();
    expect(rpc.retired).toEqual([]);
  });

  it("waits for the original read while closing and never publishes its late text into a new session", async () => {
    const rpc = new RamRpc("session-a", "66666666-6666-4666-8666-666666666666", "迟到的原输入");
    const { views, scene } = fixture(rpc);
    views.open(true);
    await rpc.readRequested.promise;
    const closing = views.close();
    let closed = false;
    void closing.then(
      () => {
        closed = true;
      },
      () => {
        closed = true;
      },
    );
    await Promise.resolve();
    expect(closed).toBe(false);

    // Simulate a scene invalidation while the original transport reply is still outstanding.
    scene.selected("session-b", false, "confirm");
    rpc.releaseRead();
    await closing;
    expect(scene.snapshot.sessionId).toBe("session-b");
    expect(scene.snapshot.messages.some((message) => message.text === rpc.text)).toBe(false);
    expect(scene.snapshot.messages).toEqual([]);
    // The old session no longer owns this selection; do not send a close into the new scene.
    expect(rpc.calls.some((call) => call.method === "session/inputViewUnobserve")).toBe(false);
    expect(rpc.listener).toBeUndefined();
    expect(rpc.retired).toEqual([]);
  });

  it("keeps a same-session replacement owner when the disconnected original read settles late", async () => {
    const original = new RamRpc(
      "session-a",
      "77777777-7777-4777-8777-777777777777",
      "恢复后的相同输入",
    );
    const replacement = new RamRpc(
      "session-a",
      "88888888-8888-4888-8888-888888888888",
      original.text,
    );
    const { bridge, scene, views, ready } = fixture(original);
    views.open(true);
    await original.readRequested.promise;

    bridge.connected = false;
    views.disconnected();
    scene.status(bridge as unknown as BridgeClient, "reconnecting");
    bridge.replace(replacement);
    scene.status(bridge as unknown as BridgeClient, "connected");
    scene.selected("session-a", true, "confirm", true);
    views.open(false);
    await replacement.readRequested.promise;

    original.releaseRead();
    await original.listenerClosed.promise;
    expect(
      scene.snapshot.messages.find((message) => message.input?.recordId === recordId)?.input?.state,
    ).toBe("loading");
    expect(replacement.listener).toBeDefined();
    expect(original.calls.some((call) => call.method === "session/inputViewUnobserve")).toBe(false);
    expect(replacement.calls.some((call) => call.method === "session/inputViewUnobserve")).toBe(
      false,
    );
    expect(replacement.retired).toEqual([]);

    replacement.releaseRead();
    await ready.promise;
    expect(
      scene.snapshot.messages.find((message) => message.input?.recordId === recordId)?.text,
    ).toBe(replacement.text);
    await views.close();
    expect(
      replacement.calls.filter((call) => call.method === "session/inputViewUnobserve"),
    ).toEqual([
      {
        method: "session/inputViewUnobserve",
        params: { sessionId: replacement.sessionId, subscriptionId: replacement.subscriptionId },
      },
    ]);
    expect(replacement.listener).toBeUndefined();
  });
});
