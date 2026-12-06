import {
  sessionCatalogResponseSchema,
  sessionHistoryOpenResponseSchema,
  sessionHistoryCloseResponseSchema,
  sessionContextResponseSchema,
  sessionCompactResponseSchema,
  sessionRefreshResponseSchema,
} from "@codant/api/protocol";
import type { SessionCatalogResponse, SessionHistoryOpenResponse } from "@codant/api/protocol";
import { createPlanClient } from "@codant/api/plan-client";
import { createUsageClient } from "@codant/api/usage-client";
import type { PlanClient } from "@codant/api/plan-client";
import type { UsageClient } from "@codant/api/usage-client";
import type {
  PanelPlan,
  PanelUsage,
  PanelActionCommand,
  PanelHistory,
  PanelHistoryImagePosition,
} from "./panel-types.js";
import { failedRead, retainPlan } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import {
  readSessionHistoryImage,
  readSessionHistoryPage,
  supportsSessionHistoryImages,
} from "@codant/api/history-attachment-client";
import { BridgeCallError } from "./bridge-rpc-owner.js";

interface CatalogOwner {
  owner: PanelCapture;
  source: "sessions" | "archives";
  page: SessionCatalogResponse;
}
interface HistoryOwner {
  owner: PanelCapture;
  opened: SessionHistoryOpenResponse;
  readerId: number;
  cursor: number;
  close: Promise<void> | undefined;
}
interface PlanOwner {
  owner: PanelCapture;
  client: PlanClient;
  cursor: string | undefined;
}
interface UsageOwner {
  owner: PanelCapture;
  client: UsageClient;
  cursor: string | undefined;
  afterSeq: number;
}

function sameCapture(left: PanelCapture, right: PanelCapture): boolean {
  return (
    left.client === right.client &&
    left.generation === right.generation &&
    left.revision === right.revision &&
    left.sessionId === right.sessionId &&
    left.cwd === right.cwd
  );
}

function historyImages(fragments: PanelHistory["fragments"]): PanelHistoryImagePosition[] {
  const records = new Map<number, boolean>();
  const parts = new Map<
    string,
    {
      lineOffset: number;
      partIndex: number;
      type?: string;
      version?: string;
      valid?: boolean;
      invalid?: true;
    }
  >();
  for (const fragment of fragments) {
    if (fragment.kind === "record") {
      records.set(
        fragment.lineOffset,
        fragment.valid && (fragment.role === "user" || fragment.role === "tool"),
      );
      continue;
    }
    if (
      (fragment.kind !== "attachment" && fragment.kind !== "attachmentEnd") ||
      fragment.group !== "contentParts" ||
      fragment.index >= 2048
    )
      continue;
    const key = `${fragment.lineOffset}/${fragment.index}`;
    let part = parts.get(key);
    if (part === undefined) {
      part = { lineOffset: fragment.lineOffset, partIndex: fragment.index };
      parts.set(key, part);
    }
    if (fragment.kind === "attachmentEnd") part.valid = part.valid === undefined && fragment.valid;
    else if (fragment.field === "type" || fragment.field === "image.version") {
      const field = fragment.field === "type" ? "type" : "version";
      const previous = part[field] ?? "";
      if (
        part.valid !== undefined ||
        fragment.textOffset !== previous.length ||
        previous.length + fragment.text.length > 8
      )
        part.invalid = true;
      else part[field] = previous + fragment.text;
    }
  }
  return [...parts.values()]
    .filter(
      (part) =>
        records.get(part.lineOffset) &&
        part.valid &&
        !part.invalid &&
        part.type === "imageRef" &&
        part.version === "1",
    )
    .map(({ lineOffset, partIndex }) => ({ lineOffset, partIndex }));
}

/** Fixed original clients and history handles; only explicit page commands advance their cursors. */
export class PanelReadController {
  readonly #pending = new Map<string, { owner: PanelCapture }>();
  #catalog: CatalogOwner | undefined;
  #history: HistoryOwner | undefined;
  #plan: PlanOwner | undefined;
  #usage: UsageOwner | undefined;
  readonly #baseline = new Map<
    string,
    { client: PanelCapture["client"]; generation: number; throughSeq: number }
  >();
  #historyWork: Promise<void> | undefined;
  #nextHistoryReader = 0;
  #historyImage: { readonly readerId: number; readonly requestId: string } | undefined;
  #historyImageBusy = false;
  #failure: unknown;
  #planAgain = false;
  constructor(
    private readonly scene: PanelScene,
    private readonly canPreviewHistoryImage: () => boolean = () => false,
  ) {}
  get failureCause(): unknown {
    return this.#failure;
  }
  async #query(
    key: string,
    owner: PanelCapture,
    operation: () => Promise<void>,
    failed: () => void,
  ): Promise<void> {
    const previous = this.#pending.get(key);
    // Catalog is a read without a server-owned handle. A different scene may query
    // its own bridge while the original request remains in flight.
    if (previous !== undefined && (key !== "catalog" || sameCapture(previous.owner, owner))) return;
    const request = { owner };
    this.#pending.set(key, request);
    try {
      await operation();
    } catch (cause) {
      if (key !== "catalog" || this.scene.current(owner)) this.#failure = cause;
      if (this.scene.current(owner)) failed();
    } finally {
      if (this.#pending.get(key) === request) this.#pending.delete(key);
    }
  }
  async catalog(source: "sessions" | "archives", direction?: "older" | "newer"): Promise<void> {
    const owner = this.scene.capture(false),
      previous = this.#catalog;
    if (
      direction !== undefined &&
      (previous === undefined || !this.scene.current(previous.owner) || source !== previous.source)
    )
      throw new Error("目录继续不属于原连接与来源。");
    const cursor =
      direction === "older"
        ? previous?.page.nextCursor
        : direction === "newer"
          ? previous?.page.previousCursor
          : undefined;
    if (direction !== undefined && cursor === undefined) return;
    await this.#query(
      "catalog",
      owner,
      async () => {
        this.scene.patch({
          catalog: { ...this.scene.snapshot.catalog, phase: "loading", error: null },
        });
        const page = sessionCatalogResponseSchema.parse(
          await owner.client.call("session/catalog", {
            source,
            limit: 20,
            ...(direction === undefined ? {} : { direction, cursor }),
          }),
        );
        if (!this.scene.current(owner)) return;
        this.#catalog = { owner, source, page };
        this.scene.patch({
          catalog: {
            phase: "available",
            value: { source, entries: page.data, previous: page.previousCursor !== undefined },
            error: null,
            more: page.nextCursor !== undefined,
          },
        });
      },
      () =>
        this.scene.patch({
          catalog: failedRead(this.scene.snapshot.catalog, "原目录读取失败，保留已取得的页。"),
        }),
    );
  }
  catalogEntry(id: string, source: "sessions" | "archives"): boolean {
    return (
      this.#catalog !== undefined &&
      this.scene.current(this.#catalog.owner) &&
      this.#catalog.source === source &&
      this.#catalog.page.data.some((value) => value.id === id)
    );
  }
  async openHistory(id: string, source: "sessions" | "archives"): Promise<void> {
    if (!this.catalogEntry(id, source)) throw new Error("历史选择不是当前原目录颁发的记录。");
    const owner = this.scene.capture(false);
    const work = this.#query(
      "history",
      owner,
      async () => {
        await this.closeHistory();
        if (!this.scene.current(owner)) return;
        this.scene.patch({
          history: { ...this.scene.snapshot.history, phase: "loading", error: null },
        });
        const opened = sessionHistoryOpenResponseSchema.parse(
          await owner.client.call("session/historyOpen", { id, source }),
        );
        if (opened.id !== id || opened.source !== source)
          throw new Error("原历史打开回执来源不符。");
        const history: HistoryOwner = {
          owner,
          opened,
          readerId: ++this.#nextHistoryReader,
          cursor: 0,
          close: undefined,
        };
        this.#history = history;
        if (!this.scene.current(owner)) {
          await this.closeHistory();
          return;
        }
        this.scene.patch({
          history: {
            phase: "available",
            value: {
              id,
              source,
              capturedAt: opened.capturedAt,
              fragments: [],
              progress: { readBytes: 0, totalBytes: opened.size },
              done: false,
              readerClosed: false,
              media: "pending",
            },
            more: true,
            error: null,
          },
        });
        await this.#historyPage(history);
      },
      () =>
        this.scene.patch({
          history: failedRead(
            this.scene.snapshot.history,
            "原历史读取或关闭未确认；完整旧内容保留。",
          ),
        }),
    );
    this.#historyWork = work;
    await work;
  }
  async drainHistory(): Promise<void> {
    await this.#historyWork;
    await this.closeHistory();
  }
  async moreHistory(): Promise<void> {
    const history = this.#history;
    if (history === undefined || !this.scene.current(history.owner) || history.close !== undefined)
      throw new Error("原历史句柄不可继续，未猜测或重开。");
    const work = this.#query(
      "history",
      history.owner,
      () => this.#historyPage(history),
      () =>
        this.scene.patch({
          history: failedRead(this.scene.snapshot.history, "原历史下一页失败；不会拼接不同来源。"),
        }),
    );
    this.#historyWork = work;
    await work;
  }
  async #historyPage(history: HistoryOwner): Promise<void> {
    const previous = this.scene.snapshot.history.value;
    if (previous === null || previous.done) return;
    const page = await readSessionHistoryPage(
      async (method, params) => {
        if (!this.scene.current(history.owner) || this.#history !== history)
          throw new Error("原历史连接已变化。");
        try {
          const result = await history.owner.client.call(method, params);
          if (!this.scene.current(history.owner) || this.#history !== history)
            throw new Error("原历史连接已变化。");
          return result;
        } catch (error) {
          if (error instanceof BridgeCallError && error.kind === "rejected") {
            const cause = error.cause;
            if (
              typeof cause === "object" &&
              cause !== null &&
              "code" in cause &&
              cause.code === -32602
            )
              throw Object.assign(new Error(error.message, { cause: error }), { code: -32602 });
          }
          throw error;
        }
      },
      history.opened.handle,
      history.cursor,
    );
    if (
      page.cursor !== history.cursor ||
      page.progress.totalBytes !== history.opened.size ||
      page.progress.readBytes < previous.progress.readBytes ||
      (page.done
        ? page.nextCursor !== undefined
        : page.nextCursor === undefined || page.nextCursor <= history.cursor)
    )
      throw new Error("原历史页范围或进度不符。");
    if (!this.scene.current(history.owner) || this.#history !== history) return;
    if (page.nextCursor !== undefined) history.cursor = page.nextCursor;
    const fragments = [...previous.fragments, ...page.fragments];
    const lastPreview = this.scene.snapshot.history.value?.imagePreview;
    const images = this.canPreviewHistoryImage() ? historyImages(fragments) : [];
    const imagePreview =
      images.length === 0
        ? undefined
        : {
            readerId: history.readerId,
            phase: lastPreview?.phase ?? ("checking" as const),
            images,
          };
    this.scene.patch({
      history: {
        phase: "available",
        value: {
          ...previous,
          fragments,
          ...(imagePreview === undefined ? {} : { imagePreview }),
          progress: page.progress,
          done: page.done,
          media: "attachments" in page ? "saved-fields" : "not-provided",
        },
        error: null,
        more: !page.done,
      },
    });
    if (imagePreview !== undefined && lastPreview === undefined)
      void this.#probeHistoryImages(history);
  }

  #currentHistoryImage(readerId: number): HistoryOwner | undefined {
    const history = this.#history;
    return history?.readerId === readerId &&
      history.close === undefined &&
      this.scene.snapshot.history.phase === "available" &&
      this.scene.current(history.owner) &&
      this.canPreviewHistoryImage()
      ? history
      : undefined;
  }

  async #probeHistoryImages(history: HistoryOwner): Promise<void> {
    const current = () => this.#currentHistoryImage(history.readerId) === history;
    let phase: "available" | "unsupported" | "failed" = "failed";
    try {
      if (!current()) return;
      const supported = await supportsSessionHistoryImages(
        (method, params) =>
          history.owner.client.call(method, params, undefined, () => {
            if (!current()) throw new Error("原历史读取已变化。");
          }),
        history.opened.handle,
      );
      phase = supported ? "available" : "unsupported";
    } catch {
      // Image preview is opt-in. The original history remains usable on older or failed bridges.
    }
    const view = this.scene.snapshot.history;
    if (!current() || view.value?.imagePreview?.readerId !== history.readerId) return;
    this.scene.patch({
      history: {
        ...view,
        value: {
          ...view.value,
          imagePreview: { ...view.value.imagePreview, phase },
        },
      },
    });
  }

  cancelHistoryImage(readerId?: number, requestId?: string): void {
    if (
      readerId === undefined ||
      (this.#historyImage?.readerId === readerId && this.#historyImage.requestId === requestId)
    )
      this.#historyImage = undefined;
  }

  async previewHistoryImage(
    selection: PanelHistoryImagePosition & {
      readonly readerId: number;
      readonly requestId: string;
    },
    pageCurrent: () => boolean,
    reply: (result: Awaited<ReturnType<typeof readSessionHistoryImage>> | null) => Promise<void>,
  ): Promise<void> {
    const history = this.#currentHistoryImage(selection.readerId);
    const preview = this.scene.snapshot.history.value?.imagePreview;
    if (!pageCurrent()) return;
    if (
      history === undefined ||
      preview?.phase !== "available" ||
      preview.readerId !== selection.readerId ||
      !preview.images.some(
        ({ lineOffset, partIndex }) =>
          lineOffset === selection.lineOffset && partIndex === selection.partIndex,
      ) ||
      this.#historyImageBusy
    ) {
      await reply(null);
      return;
    }
    const request = { readerId: selection.readerId, requestId: selection.requestId };
    this.#historyImage = request;
    this.#historyImageBusy = true;
    const current = () =>
      this.#historyImage === request &&
      this.#currentHistoryImage(request.readerId) === history &&
      pageCurrent();
    try {
      let result: Awaited<ReturnType<typeof readSessionHistoryImage>> | null = null;
      try {
        result = await readSessionHistoryImage(
          (method, params) =>
            history.owner.client.call(method, params, undefined, () => {
              // A cancelled page still releases its acquired preview through the original transport.
              const allowed =
                params.action === "close"
                  ? this.#history === history && this.scene.current(history.owner)
                  : current();
              if (!allowed) throw new Error("原历史图片读取已取消。");
            }),
          history.opened.handle,
          { lineOffset: selection.lineOffset, partIndex: selection.partIndex },
          current,
        );
      } catch {
        // Publish the preview's failure only to its original view and request.
      }
      if (current()) await reply(result);
    } finally {
      if (this.#historyImage === request) this.#historyImage = undefined;
      this.#historyImageBusy = false;
    }
  }
  closeHistory(): Promise<void> {
    this.cancelHistoryImage();
    const history = this.#history;
    if (history === undefined) return Promise.resolve();
    history.close ??= (async () => {
      sessionHistoryCloseResponseSchema.parse(
        await history.owner.client.call("session/historyClose", { handle: history.opened.handle }),
      );
      if (this.#history === history) {
        this.#history = undefined;
        const view = this.scene.snapshot.history;
        if (this.scene.current(history.owner) && view.value !== null)
          this.scene.patch({
            history: { ...view, more: false, value: { ...view.value, readerClosed: true } },
          });
      }
    })();
    return history.close;
  }
  async plan(more = false): Promise<void> {
    if (this.#pending.has("plan")) {
      if (!more) this.#planAgain = true;
      return;
    }
    const owner = this.scene.capture();
    if (owner.sessionId === null) return;
    let state = this.#plan;
    if (!more) {
      const flags = owner.client.negotiated;
      state = {
        owner,
        cursor: undefined,
        client: createPlanClient({
          call: (method, params, timeout) => owner.client.call(method, params, timeout),
          isCurrent: () => this.scene.current(owner),
          supportsSessionPlan: flags?.supportsSessionPlan === true,
          supportsTaskPlan: flags?.supportsTaskPlan === true,
          supportsTaskObservation: flags?.supportsTaskObservation === true,
        }),
      };
      this.#plan = state;
    }
    if (
      state === undefined ||
      !this.scene.current(state.owner) ||
      (more && state.cursor === undefined)
    )
      return;
    const captured = state;
    await this.#query(
      "plan",
      owner,
      async () => {
        this.scene.patch({ plan: { ...this.scene.snapshot.plan, phase: "loading", error: null } });
        const value = await captured.client.session({
          sessionId: owner.sessionId ?? "",
          ...(more ? { cursor: captured.cursor } : {}),
          limit: 64,
        });
        if (!this.scene.current(owner) || this.#plan !== captured) return;
        const old = this.scene.snapshot.plan.value;
        let display: PanelPlan = value;
        if (value.status === "found" && value.confirmed !== undefined) {
          const { nextCursor, ...confirmed } = value.confirmed;
          captured.cursor = nextCursor;
          if (more && old?.status === "found" && old.confirmed !== undefined) {
            if (
              confirmed.offset !== old.confirmed.endOffset ||
              confirmed.explanation.offset !== old.confirmed.explanation.endOffset
            )
              throw new Error("原计划步骤或说明不是连续范围。");
            display = {
              ...value,
              confirmed: {
                ...confirmed,
                offset: old.confirmed.offset,
                data: [...old.confirmed.data, ...confirmed.data],
                explanation: {
                  ...confirmed.explanation,
                  offset: old.confirmed.explanation.offset,
                  text: old.confirmed.explanation.text + confirmed.explanation.text,
                },
              },
            };
          } else display = { ...value, confirmed };
        } else {
          captured.cursor = undefined;
          if (old?.status === "found" && old.confirmed !== undefined) {
            this.scene.patch({
              plan: {
                phase: "retained",
                value: { ...old, confirmed: { ...old.confirmed, relation: "unknown" } },
                more: false,
                error: "本次原来源未提供当前确认；保留完整旧计划，活动归属未知。",
              },
            });
            return;
          }
        }
        this.scene.patch({
          plan: {
            phase: "available",
            value: display,
            more: captured.cursor !== undefined,
            error: null,
          },
        });
      },
      () =>
        this.scene.patch({
          plan: retainPlan(
            this.scene.snapshot.plan,
            "原计划读取失败；不将旧计划或原工具文本当成当前确认。",
          ),
        }),
    );
    if (this.#planAgain) {
      this.#planAgain = false;
      if (this.scene.current(owner)) await this.plan();
    }
  }
  async usage(more = false): Promise<void> {
    if (this.#pending.has("usage")) return;
    const owner = this.scene.capture();
    if (owner.sessionId === null) return;
    let state = this.#usage;
    if (!more) {
      const baseline = this.#baseline.get(owner.sessionId);
      const afterSeq =
        baseline?.client === owner.client && baseline.generation === owner.generation
          ? baseline.throughSeq
          : 0;
      state = {
        owner,
        cursor: undefined,
        afterSeq,
        client: createUsageClient({
          call: (method, params, timeout) => owner.client.call(method, params, timeout),
          isCurrent: () => this.scene.current(owner),
          supported: owner.client.negotiated?.supportsUsage === true,
        }),
      };
      this.#usage = state;
    }
    if (
      state === undefined ||
      !this.scene.current(state.owner) ||
      (more && state.cursor === undefined)
    )
      return;
    const captured = state;
    await this.#query(
      "usage",
      owner,
      async () => {
        this.scene.patch({
          usage: { ...this.scene.snapshot.usage, phase: "loading", error: null },
        });
        const value = await captured.client.read({
          sessionId: owner.sessionId ?? "",
          limit: 16,
          observedAfterSeq: captured.afterSeq,
          ...(more ? { cursor: captured.cursor } : {}),
        });
        if (!this.scene.current(owner) || this.#usage !== captured) return;
        let display: PanelUsage = value;
        if (value.status === "available") {
          const { nextCursor, ...page } = value;
          const previous = this.scene.snapshot.usage.value;
          captured.cursor = nextCursor;
          display =
            more && previous?.status === "available"
              ? { ...page, offset: previous.offset, data: [...previous.data, ...page.data] }
              : page;
          const baseline = this.#baseline.get(value.sessionId);
          if (
            baseline === undefined ||
            baseline.client !== owner.client ||
            baseline.generation !== owner.generation
          )
            this.#baseline.set(value.sessionId, {
              client: owner.client,
              generation: owner.generation,
              throughSeq: value.prefix.throughSeq,
            });
        } else captured.cursor = undefined;
        this.scene.patch({
          usage: {
            phase: "available",
            value: display,
            more: captured.cursor !== undefined,
            error: null,
          },
        });
      },
      () =>
        this.scene.patch({
          usage: failedRead(
            this.scene.snapshot.usage,
            "原票据用量读取失败；未知数保持未知，保留原快照。",
          ),
        }),
    );
  }
  async context(
    command: Extract<
      PanelActionCommand,
      { command: "context.read" | "context.compact" | "context.refresh" }
    >["command"],
  ): Promise<void> {
    const owner = this.scene.capture();
    if (owner.sessionId === null) return;
    await this.#query(
      "context",
      owner,
      async () => {
        const previous = this.scene.snapshot.context.value ?? {
          measurement: null,
          compact: { phase: "idle" as const, result: null, error: null },
        };
        this.scene.patch({
          context: { phase: "loading", value: previous, more: false, error: null },
        });
        if (command === "context.compact") {
          if (!this.scene.snapshot.features.includes("compact"))
            throw new Error("原压缩能力不可用。");
          this.scene.patch({
            context: {
              phase: "loading",
              value: { ...previous, compact: { phase: "running", result: null, error: null } },
              more: false,
              error: null,
            },
          });
          const result = sessionCompactResponseSchema.parse(
            await owner.client.call("session/compact", { sessionId: owner.sessionId }, 600_000),
          );
          if (!this.scene.current(owner)) return;
          this.scene.patch({
            context: {
              phase: "available",
              value: { ...previous, compact: { phase: "completed", result, error: null } },
              more: false,
              error: null,
            },
          });
        } else if (command === "context.refresh") {
          if (!this.scene.snapshot.features.includes("refresh"))
            throw new Error("原刷新能力不可用。");
          sessionRefreshResponseSchema.parse(
            await owner.client.call("session/refresh", { sessionId: owner.sessionId }),
          );
          if (!this.scene.current(owner)) return;
        }
        const measurement = sessionContextResponseSchema.parse(
          await owner.client.call("session/context", { sessionId: owner.sessionId }),
        );
        if (!this.scene.current(owner)) return;
        this.scene.patch({
          context: {
            phase: "available",
            value: {
              ...(this.scene.snapshot.context.value ?? previous),
              measurement,
            },
            more: false,
            error: null,
          },
        });
      },
      () => {
        const old = this.scene.snapshot.context;
        this.scene.patch({
          context: failedRead(
            {
              ...old,
              value:
                old.value === null
                  ? null
                  : {
                      ...old.value,
                      compact:
                        old.value.compact.phase === "running"
                          ? { phase: "failed", result: null, error: "原压缩结果未确认。" }
                          : old.value.compact,
                    },
            },
            "原上下文操作或读取失败；保留原快照，不伪造压缩完成。",
          ),
        });
      },
    );
  }
}
