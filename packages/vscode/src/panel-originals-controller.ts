import { outboxOriginalFingerprint } from "@codant/api/sqlite-outbox";
import type { SqliteOutboxRecovery, SqliteOutboxSummary } from "@codant/api/sqlite-outbox";
import { emptyRead } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import type { PanelDraft } from "./panel-types.js";
import type { PanelDraftController } from "./panel-draft-controller.js";

interface OriginalOwner {
  readonly capture: PanelCapture;
  readonly viewId: string;
  readonly dataDirectory: string;
}
interface OriginalPreview {
  readonly owner: OriginalOwner;
  readonly draft: PanelDraft;
  readonly value: SqliteOutboxRecovery;
  readonly fingerprint: string;
}
const fingerprint = outboxOriginalFingerprint;

/** Read from the selected bridge's existing outbox; never send or mutate a recovered row. */
export class PanelOriginalsController {
  #listed:
    { readonly owner: OriginalOwner; readonly items: readonly SqliteOutboxSummary[] } | undefined;
  #preview: OriginalPreview | undefined;
  #pendingCopyRead: Promise<SqliteOutboxRecovery | null> | undefined;
  readonly #checks = new Map<string, Promise<unknown>>();
  readonly #uncertainChecks = new Set<string>();
  #generation = 0;
  #stopped = false;
  constructor(
    private readonly scene: PanelScene,
    private readonly drafts: PanelDraftController,
    private readonly trusted: () => boolean,
  ) {}
  #capture(): OriginalOwner {
    const capture = this.scene.capture(false);
    return {
      capture,
      viewId: this.scene.snapshot.viewId,
      dataDirectory: capture.client.dataDirectory,
    };
  }
  #current(owner: OriginalOwner): boolean {
    return (
      !this.#stopped &&
      this.scene.current(owner.capture) &&
      this.scene.snapshot.viewId === owner.viewId &&
      owner.capture.client.dataDirectory === owner.dataDirectory
    );
  }
  async list(): Promise<void> {
    const owner = this.#capture(),
      generation = ++this.#generation;
    this.#listed = undefined;
    this.#preview = undefined;
    this.scene.patch({
      localOriginals: { ...emptyRead(), phase: "loading" },
      localOriginal: emptyRead(),
    });
    try {
      const items = await this.drafts.queued.listOriginals(owner.dataDirectory);
      if (!this.#current(owner) || generation !== this.#generation) return;
      this.#listed = { owner, items };
      this.scene.patch({
        localOriginals: { phase: "available", value: items, error: null, more: false },
      });
    } catch {
      if (this.#current(owner) && generation === this.#generation)
        this.scene.patch({
          localOriginals: {
            phase: "error",
            value: null,
            more: false,
            error:
              "本机保稿读取未确认；原库保留，请检查数据目录权限和空间，不能据此判断原操作未执行。",
          },
        });
    }
  }
  async show(operationId: string): Promise<void> {
    const listed = this.#listed;
    if (
      listed === undefined ||
      !this.#current(listed.owner) ||
      !listed.items.some((item) => item.operationId === operationId)
    )
      throw new Error("原保稿不在当前数据根的已读取列表中。");
    const owner = listed.owner,
      draft = this.scene.snapshot.draft,
      generation = ++this.#generation;
    this.#preview = undefined;
    this.scene.patch({ localOriginal: { ...emptyRead(), phase: "loading" } });
    try {
      const value = await this.drafts.queued.readOriginal(owner.dataDirectory, operationId);
      if (!this.#current(owner) || generation !== this.#generation) return;
      if (this.scene.snapshot.draft !== draft) {
        this.scene.patch({ localOriginal: emptyRead() });
        return;
      }
      if (value === null || value.envelope.operationId !== operationId)
        throw new Error("原记录不再可读。");
      this.#preview = { owner, draft, value, fingerprint: fingerprint(value) };
      this.scene.patch({ localOriginal: { phase: "available", value, error: null, more: false } });
    } catch {
      if (
        this.#current(owner) &&
        generation === this.#generation &&
        this.scene.snapshot.draft === draft
      )
        this.scene.patch({
          localOriginal: {
            phase: "error",
            value: null,
            more: false,
            error: "原保稿读取未确认或已不在本地；不能据此判断原操作未执行。",
          },
        });
    }
  }
  async copy(operationId: string, submissionId: string, revision: number): Promise<boolean> {
    const preview = this.#preview;
    if (
      preview === undefined ||
      preview.value.envelope.operationId !== operationId ||
      !this.#current(preview.owner) ||
      this.scene.snapshot.draft !== preview.draft ||
      preview.draft.submissionId !== submissionId ||
      preview.draft.revision !== revision
    )
      throw new Error("原保稿预览或输入框已变化，请重新查看。");
    if (preview.owner.capture.sessionId === null) {
      this.scene.patch({ notice: "请先新建或选择目标会话，再明确复制；原保稿仍可查看。" });
      return false;
    }
    if (!this.trusted()) {
      this.scene.patch({ notice: "工作区未受信任；原保稿保留，未复制。" });
      return false;
    }
    if (this.drafts.queued.originalBusy(operationId)) {
      this.scene.patch({ notice: "本窗口原操作仍在保存、传输或状态未知；请先查询原操作。" });
      return false;
    }
    if (this.#checks.has(operationId) || this.#uncertainChecks.has(operationId)) {
      this.scene.patch({ notice: "原保稿查回或清理尚未确认；请先核对原操作。" });
      return false;
    }
    if (this.#pendingCopyRead !== undefined) {
      this.scene.patch({ notice: "上一次本机保稿读取仍未结束；本次未复制，请稍后重试。" });
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reading = this.drafts.queued.readOriginal(preview.owner.dataDirectory, operationId);
      this.#pendingCopyRead = reading;
      const release = (): void => {
        if (this.#pendingCopyRead === reading) this.#pendingCopyRead = undefined;
      };
      void reading.then(release, release);
      const value = await Promise.race([
        reading,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("原保稿读取超时。")), 30_000);
        }),
      ]);
      if (
        !this.#current(preview.owner) ||
        this.#preview !== preview ||
        this.scene.snapshot.draft !== preview.draft
      )
        return false;
      if (!this.trusted()) {
        this.scene.patch({ notice: "工作区不再受信任；原保稿保留，未复制。" });
        return false;
      }
      if (
        value === null ||
        fingerprint(value) !== preview.fingerprint ||
        this.drafts.queued.originalBusy(operationId) ||
        this.#checks.has(operationId) ||
        this.#uncertainChecks.has(operationId)
      ) {
        this.#preview = undefined;
        this.scene.patch({ notice: "原保稿状态已变化或仍在传输；未复制，请重新查看原操作。" });
        return false;
      }
      this.drafts.restoreLocal(value, preview.owner.capture, preview.draft);
      this.#preview = undefined;
      this.scene.patch({
        localOriginal: emptyRead(),
        notice: "已复制到当前会话的未发送新稿；原保稿保留。请核对旧路径、@ 和可能重复执行的提示。",
      });
      return true;
    } catch {
      if (this.#current(preview.owner) && this.scene.snapshot.draft === preview.draft)
        this.scene.patch({ notice: "原保稿或当前输入框未确认；未覆盖、未发送，请重新查看。" });
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  async check(operationId: string): Promise<void> {
    const preview = this.#preview;
    if (
      preview === undefined ||
      preview.value.envelope.operationId !== operationId ||
      !this.#current(preview.owner)
    )
      throw new Error("原保稿预览已变化，请重新查看。");
    const owner = preview.owner;
    // The ID comes only from the selected original, never from the page or current draft.
    const sessionId = preview.value.envelope.sessionId;
    const pair = owner.capture.client.inputQueue;
    if (pair === undefined || !pair.client.supported) {
      this.scene.patch({ notice: "请连接支持共享队列的原数据根后台；本次未清理。" });
      return;
    }
    if (!this.trusted() || this.drafts.queued.ownsOriginal(operationId)) {
      this.scene.patch({
        notice: "工作区未受信任或本窗口仍持有原操作；请先结束原窗口并重新查看。",
      });
      return;
    }
    if (preview.value.recordedPhase !== "attempted" || preview.value.attempt === undefined) {
      this.scene.patch({ notice: "没有完整的原发送尝试；原稿保留，不能据此重发。" });
      return;
    }
    if (
      this.#pendingCopyRead !== undefined ||
      this.#checks.has(operationId) ||
      this.#uncertainChecks.has(operationId)
    ) {
      this.scene.patch({ notice: "原保稿读取或清理仍在收束或结果未确认；请先核对原操作。" });
      return;
    }
    const generation = this.#generation;
    const current = (): boolean =>
      this.#current(owner) &&
      this.#preview === preview &&
      this.#generation === generation &&
      this.trusted() &&
      !this.drafts.queued.ownsOriginal(operationId) &&
      owner.capture.client.inputQueue === pair;
    this.scene.patch({
      localOriginal: { phase: "loading", value: preview.value, error: null, more: false },
      notice: "正在查询原操作并核对本地副本。",
    });
    const checking = this.drafts.queued.checkOriginal(
      owner.dataDirectory,
      pair.client,
      sessionId,
      operationId,
      current,
      preview.fingerprint,
    );
    const completing = checking
      .then(
        (result) => {
          if (!result.retired) this.#uncertainChecks.add(operationId);
          if (!current()) return;
          if (!result.retired) {
            this.scene.patch({
              localOriginal: { phase: "available", value: preview.value, error: null, more: false },
              notice:
                "后台已记录原操作；本地副本清理结果未确认，请关闭并重启扩展后查看，不要重发。",
            });
            return;
          }
          this.#preview = undefined;
          const listed = this.#listed;
          if (listed !== undefined && listed.owner === owner) {
            const items = listed.items.filter((item) => item.operationId !== operationId);
            this.#listed = { owner, items };
            this.scene.patch({
              localOriginals: { phase: "available", value: items, error: null, more: false },
              localOriginal: emptyRead(),
              notice: "后台已记录原操作；本地临时副本已清理。任务是否完成请查看队列。",
            });
          }
        },
        () => {
          if (current())
            this.scene.patch({
              localOriginal: { phase: "available", value: preview.value, error: null, more: false },
              notice: "未取得匹配的原操作回执，本次未清理；原操作可能已执行，不要自动重发。",
            });
        },
      )
      .finally(() => {
        if (this.#checks.get(operationId) === completing) this.#checks.delete(operationId);
      });
    this.#checks.set(operationId, completing);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        completing,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (current() && this.#checks.get(operationId) === completing)
              this.scene.patch({
                notice: "原操作查回或本地清理仍在等待，结果未确认；不要重复操作或重发。",
              });
            resolve();
          }, 30_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  close(): void {
    this.#generation++;
    this.#listed = undefined;
    this.#preview = undefined;
    this.scene.patch({ localOriginals: emptyRead(), localOriginal: emptyRead() });
  }
  stop(): void {
    this.#stopped = true;
    this.#generation++;
    this.#listed = undefined;
    this.#preview = undefined;
  }
}
