import type { SavedQueuePage } from "@codant/api/session-queue-protocol";

import type { BridgeInputQueue } from "./bridge-client.js";
import { emptyRead, failedRead } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import type { PanelMode } from "./panel-types.js";

interface Observation {
  readonly capture: PanelCapture;
  readonly pair: BridgeInputQueue;
  stop(): void;
  subscriptionId?: string;
  cursor: string | undefined;
  active: boolean;
  ready: boolean;
  dirty: boolean;
  readRevision: number;
  refreshing: Promise<void> | undefined;
  opening: ReturnType<BridgeInputQueue["client"]["observe"]> | undefined;
  closing: Promise<void> | undefined;
  saved?: SavedQueuePage;
  savedRevision: number;
  savedPrevious: (string | undefined)[];
}

/** The panel owns only the selected metadata page. Queue order and authority remain on daemon. */
export class PanelQueueController {
  #owner: Observation | undefined;
  #failure: unknown;
  #transition: Promise<void> = Promise.resolve();
  constructor(private readonly scene: PanelScene) {}

  get failureCause(): unknown {
    return this.#failure;
  }
  #current(owner: Observation): boolean {
    return (
      owner.active &&
      this.#owner === owner &&
      this.scene.current(owner.capture) &&
      owner.capture.client.inputQueue === owner.pair
    );
  }
  #failed(owner: Observation, cause: unknown): void {
    this.#failure = cause;
    if (this.#current(owner))
      this.scene.patch({
        inputQueue: failedRead(
          this.scene.snapshot.inputQueue,
          "队列读取未确认，原页保留；请重新读取，未自动重发输入。",
        ),
      });
  }
  open(): Promise<void> {
    const capture = this.scene.capture();
    const action = this.#transition.then(() => this.#open(capture));
    this.#transition = action.catch(() => undefined); // Failure remains on the caller's promise.
    return action;
  }
  async #open(capture: PanelCapture): Promise<void> {
    if (!this.scene.current(capture)) return;
    await this.close();
    if (!this.scene.current(capture)) return;
    const pair = capture.client.inputQueue;
    if (pair === undefined) {
      this.scene.patch({
        inputQueue: {
          ...emptyRead(),
          phase: "unsupported",
          error: "当前daemon不支持共享输入队列；旧版发送仅在此窗口本地排队。",
        },
      });
      return;
    }
    const sessionId = capture.sessionId;
    if (sessionId === null) return;
    const owner: Observation = {
      capture,
      pair,
      stop: () => undefined,
      ready: false,
      dirty: false,
      readRevision: 0,
      active: true,
      cursor: undefined,
      refreshing: undefined,
      opening: undefined,
      closing: undefined,
      savedRevision: 0,
      savedPrevious: [],
    };
    this.#owner = owner;
    this.scene.patch({ inputQueue: { ...emptyRead(), phase: "loading" } });
    // Install before observe: even an already-registered notification may precede await continuation.
    owner.stop = capture.client.observe("session/inputChanged", (raw) => {
      if (!this.#current(owner)) return;
      const change = pair.client.changed(raw);
      if (change?.sessionId !== sessionId) return;
      if (owner.subscriptionId !== undefined && change.subscriptionId !== owner.subscriptionId)
        return;
      owner.dirty = true;
      if (owner.ready) void this.refresh().catch((cause: unknown) => this.#failed(owner, cause));
    });
    try {
      owner.opening = pair.client.observe(sessionId);
      const page = await owner.opening;
      owner.subscriptionId = page.subscriptionId;
      if (!this.#current(owner)) return;
      owner.cursor = page.nextCursor;
      this.scene.patch({
        inputQueue: {
          phase: "available",
          error: null,
          more: page.nextCursor !== undefined,
          value: {
            items: page.data,
            queueVersion: page.queueVersion,
            activity: null,
            controlled: false,
          },
        },
      });
      if (pair.client.takePendingChange(page.subscriptionId) !== undefined) owner.dirty = true;
      owner.ready = true;
      // Fetch authoritative activity even if no queue revision changed while subscribing.
      await this.refresh();
    } catch (cause) {
      if (this.#current(owner)) {
        this.#failed(owner, cause);
        throw cause;
      }
    }
  }
  async refresh(): Promise<void> {
    const owner = this.#owner;
    if (owner === undefined || !this.#current(owner) || !owner.ready) return;
    if (owner.refreshing !== undefined) {
      owner.dirty = true;
      return owner.refreshing;
    }
    owner.refreshing = (async () => {
      do {
        owner.dirty = false;
        await this.#page(owner);
      } while (this.#current(owner) && owner.dirty);
    })();
    try {
      await owner.refreshing;
    } finally {
      owner.refreshing = undefined;
    }
  }
  async next(): Promise<void> {
    const owner = this.#owner;
    if (owner === undefined || !this.#current(owner) || owner.cursor === undefined) return;
    await this.#page(owner, owner.cursor);
  }

  async saved(direction: "first" | "next" | "previous"): Promise<void> {
    const owner = this.#owner;
    const sessionId = owner?.capture.sessionId;
    if (
      !owner?.ready ||
      !this.#current(owner) ||
      sessionId == null ||
      owner.subscriptionId === undefined
    )
      return;
    const read = this.scene.snapshot.savedQueue ?? emptyRead();
    if (read.phase === "loading") return;
    const cursor = direction === "next" ? owner.saved?.nextCursor : owner.savedPrevious.at(-1);
    if (
      (direction === "next" && cursor === undefined) ||
      (direction === "previous" && owner.savedPrevious.length === 0)
    )
      return;
    const revision = ++owner.savedRevision;
    this.scene.patch({ savedQueue: { ...read, phase: "loading", error: null } });
    try {
      const page = await owner.pair.client.saved?.({
        view: "list",
        scopeSessionId: sessionId,
        subscriptionId: owner.subscriptionId,
        ...(direction === "first" || cursor === undefined ? {} : { cursor }),
      });
      if (!this.#current(owner) || revision !== owner.savedRevision) return;
      if (page === undefined) {
        this.scene.patch({
          savedQueue: {
            ...read,
            phase: "unsupported",
            error: "当前后台未提供已保存输入查阅。离线可用 codant history --queue。",
          },
        });
        return;
      }
      if (page.view !== "list" || page.instanceId !== owner.capture.client.negotiated?.instanceId)
        throw new Error("The original saved queue observation changed");
      if (direction === "first") owner.savedPrevious = [];
      else if (direction === "previous") owner.savedPrevious.pop();
      else {
        owner.savedPrevious.push(owner.saved?.cursor);
        if (owner.savedPrevious.length > 20) owner.savedPrevious.shift();
      }
      owner.saved = page;
      this.scene.patch({
        savedQueue: {
          phase: "available",
          error: null,
          more: page.nextCursor !== undefined,
          value: {
            items: page.entries.map(({ contentSha256, contentBytes, ...item }) => {
              void contentSha256;
              void contentBytes;
              return item;
            }),
            previous: owner.savedPrevious.length > 0,
          },
        },
      });
    } catch {
      if (this.#current(owner) && revision === owner.savedRevision)
        this.scene.patch({
          savedQueue: failedRead(read, "无法确认已保存输入，原页保留。请刷新或重新打开。"),
        });
    }
  }

  async savedBody(inputId: string, inputRevision: number): Promise<void> {
    const owner = this.#owner;
    const read = this.scene.snapshot.savedQueue;
    const page = owner?.saved;
    const getBody = owner?.pair.body.readSaved;
    if (
      !owner ||
      !this.#current(owner) ||
      !page ||
      !getBody ||
      !read?.value ||
      read.phase === "loading"
    )
      return;
    const item = page.entries.find(
      ({ inputId: id, revision }) => id === inputId && revision === inputRevision,
    );
    if (item === undefined) return;
    const revision = ++owner.savedRevision;
    const value = read.value;
    this.scene.patch({ savedQueue: { ...read, phase: "loading", error: null } });
    try {
      const body = await getBody(page, item);
      if (this.#current(owner) && revision === owner.savedRevision)
        this.scene.patch({
          savedQueue: {
            ...read,
            phase: "available",
            error: null,
            value: {
              ...value,
              body: {
                inputId,
                revision: inputRevision,
                text: body.text,
                images: body.images?.length ?? 0,
                files: body.files?.map(({ path }) => path) ?? [],
              },
            },
          },
        });
    } catch {
      if (this.#current(owner) && revision === owner.savedRevision)
        this.scene.patch({
          savedQueue: failedRead(read, "原输入正文未能核验。请刷新后重试。"),
        });
    }
  }

  closeSaved(): void {
    const owner = this.#owner;
    if (owner !== undefined) {
      owner.savedRevision++;
      delete owner.saved;
      owner.savedPrevious = [];
    }
    this.scene.patch({ savedQueue: undefined });
  }
  async #page(owner: Observation, cursor?: string): Promise<void> {
    const sessionId = owner.capture.sessionId;
    if (sessionId === null) return;
    const revision = ++owner.readRevision;
    try {
      const [page, activity] = await Promise.all([
        owner.pair.client.list({
          sessionId,
          limit: 20,
          ...(cursor === undefined ? {} : { cursor }),
        }),
        owner.pair.client.activity(sessionId),
      ]);
      if (!this.#current(owner) || revision !== owner.readRevision) return;
      owner.cursor = page.nextCursor;
      this.scene.patch({
        inputQueue: {
          phase: "available",
          error: null,
          more: page.nextCursor !== undefined,
          value: {
            items: page.data,
            queueVersion: page.queueVersion,
            activity,
            controlled: this.scene.snapshot.inputQueue.value?.controlled ?? false,
          },
        },
      });
    } catch (cause) {
      if (revision !== owner.readRevision) return;
      this.#failed(owner, cause);
      throw cause;
    }
  }
  async claim(permissionCeiling: PanelMode): Promise<BridgeInputQueue> {
    const owner = this.#owner;
    if (owner === undefined || !this.#current(owner) || owner.capture.sessionId === null)
      throw new Error("当前队列连接与会话未就绪。");
    await owner.pair.client.claim({ sessionId: owner.capture.sessionId, permissionCeiling });
    if (!this.#current(owner)) throw new Error("输入控制回执后原现场已变化。");
    const read = this.scene.snapshot.inputQueue;
    if (read.value !== null)
      this.scene.patch({
        inputQueue: {
          ...read,
          value: { ...read.value, controlled: true },
        },
      });
    return owner.pair;
  }
  /** Disconnect invalidates the local view; it never resumes paused inputs or sends a claim. */
  disconnected(): void {
    this.#owner?.stop();
    this.#owner = undefined;
  }
  close(): Promise<void> {
    const owner = this.#owner;
    if (owner === undefined) return Promise.resolve();
    if (owner.closing !== undefined) return owner.closing;
    owner.active = false;
    owner.stop();
    owner.ready = false;
    owner.closing = (async () => {
      const opened = await owner.opening?.catch(() => undefined);
      const subscriptionId = opened?.subscriptionId ?? owner.subscriptionId;
      if (
        subscriptionId !== undefined &&
        owner.pair.client.supported &&
        owner.capture.sessionId !== null
      )
        await owner.pair.client.unobserve({ sessionId: owner.capture.sessionId, subscriptionId });
      if (this.#owner === owner) this.#owner = undefined;
    })();
    return owner.closing;
  }
}
