import { createHash, randomUUID } from "node:crypto";
import {
  createSessionImageClient,
  SessionImageClientError,
} from "@codant/api/session-image-client";
import { inputImageSchema, IMAGE_COUNT } from "@codant/api/image-input-protocol";
import {
  sessionSendV13ParamsSchema,
  sessionFileReferencesSchema,
} from "@codant/api/daily-input-protocol";
import { SESSION_INPUT_BYTES } from "@codant/api/session-input-protocol";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import {
  constrainPermissionMode,
  queueUploadTargetSchema,
  queuedInputBodySchema,
  sessionQueueMutationResponseSchema,
  sessionQueueUploadRecoveryParamsSchema,
  sessionQueueUploadRecoveryResponseSchema,
} from "@codant/api/session-queue-protocol";
import { SqliteOutboxRuntimeError } from "@codant/api/sqlite-outbox";
import type { SqliteOutboxRecovery } from "@codant/api/sqlite-outbox";
import type { QueuedInputBody, QueuedInputSnapshot } from "@codant/api/session-queue-protocol";
import type { QueueUploadTarget } from "@codant/api/session-queue-protocol";
import { taskInspectResponseSchema, taskCancelResponseSchema } from "@codant/api/protocol";
import type { SessionSendV13Params } from "@codant/api/daily-input-protocol";
import type { SessionImageClient } from "@codant/api/session-image-client";
import type {
  PanelDraft,
  PanelSubmission,
  PanelActionCommand,
  PanelQueueDelivery,
  PanelMode,
} from "./panel-types.js";
import { BridgeCallError } from "./bridge-rpc-owner.js";
import { newDraft } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import { PanelQueuedDrafts } from "./panel-queued-drafts.js";
import { handoffQueuedDraft } from "./panel-draft-handoff.js";
import { mergeLocalInput } from "./panel-input-messages.js";
import type { DraftImage, SavedDraft } from "./panel-draft-handoff.js";

interface Job {
  readonly owner: PanelCapture;
  readonly dataDirectory: string;
  readonly instanceId: string;
  readonly input: SessionSendV13Params;
  readonly draft: PanelDraft;
  readonly images: readonly DraftImage[];
  value: PanelSubmission;
  failure?: unknown;
  sendSettled: boolean;
}
interface Editing {
  readonly input: QueuedInputSnapshot;
  readonly dataDirectory: string;
  readonly instanceId: string;
  readonly original: Pick<QueuedInputBody, "intent" | "operation" | "permissionCeiling">;
  state: NonNullable<PanelDraft["editing"]>;
  releaseOperationId: string | undefined;
  attempt: EditAttempt | undefined;
}

interface EditAttempt {
  readonly instanceId: string;
  readonly target: Extract<QueueUploadTarget, { kind: "edit" }>;
  readonly bytes: number;
  readonly sha256: string;
  readonly draftRevision: number;
  readonly recoverable: boolean;
  readonly permissionCeiling: PanelMode;
  readonly mode: QueuedInputSnapshot["mode"];
  readonly activityTarget: QueuedInputSnapshot["target"];
}

const EDIT_VOLATILE = "原稿及附件仅保留在当前扩展内存，关闭 VS Code 可能丢失。";

// A volatile draft keeps the daemon instance that actually owned its original session.
function draftKey(
  dataDirectory: string | undefined,
  instanceId: string | undefined,
  sessionId: string | null,
): string {
  return JSON.stringify([dataDirectory ?? null, instanceId ?? null, sessionId]);
}

/** Original UUID draft and FIFO use the existing shared sender; never replay unknown jobs. */
export class PanelDraftController {
  readonly queued: PanelQueuedDrafts;
  readonly #jobs = new Map<string, Job>();
  readonly #queue: Job[] = [];
  readonly #settled = new Map<
    string,
    { dataDirectory: string; instanceId: string; sessionId: string; value: PanelSubmission }
  >();
  readonly #saved = new Map<string, SavedDraft>();
  readonly #edits = new Map<string, Editing>();
  readonly #saving = new Set<string>();
  #images: readonly DraftImage[] = [];
  #displaySession: string | null = null;
  #displayDataDirectory: string | undefined;
  #displayInstance: string | undefined;
  #sender: { owner: PanelCapture; client: SessionImageClient } | undefined;
  #running = false;
  #stopped = false;
  #lastFailure: unknown;
  constructor(
    private readonly scene: PanelScene,
    private readonly trusted: () => boolean = () => true,
  ) {
    this.queued = new PanelQueuedDrafts(scene);
  }
  get failureCause(): unknown {
    return this.#lastFailure;
  }
  get hasPendingDraftSave(): boolean {
    return this.#saving.size > 0;
  }
  savedDraft(dataDirectory: string, instanceId: string, sessionId: string): PanelDraft | undefined {
    const draft = this.#saved.get(draftKey(dataDirectory, instanceId, sessionId))?.draft;
    return draft !== undefined &&
      (draft.text.length > 0 ||
        draft.images.length > 0 ||
        draft.files.length > 0 ||
        draft.editing !== undefined ||
        draft.saving === true)
      ? draft
      : undefined;
  }
  canDetachSaved(dataDirectory: string, instanceId: string, sessionId: string, owner: PanelCapture): boolean {
    const saved = this.#saved.get(draftKey(dataDirectory, instanceId, sessionId));
    const draft = saved?.draft;
    const edit = draft === undefined ? undefined : this.#edits.get(draft.submissionId);
    const target = this.scene.snapshot.draft;
    const targetJob = this.#jobs.get(target.submissionId)?.value ?? this.#settled.get(target.submissionId)?.value;
    return (
      !this.#stopped &&
      this.scene.current(owner) &&
      owner.client.dataDirectory === dataDirectory &&
      owner.client.negotiated?.instanceId !== undefined &&
      owner.client.negotiated.instanceId !== instanceId &&
      owner.sessionId === sessionId &&
      saved !== undefined &&
      draft !== undefined &&
      edit !== undefined &&
      edit.dataDirectory === dataDirectory &&
      edit.instanceId === instanceId &&
      edit.input.sessionId === sessionId &&
      draft.editing === edit.state &&
      edit.state.phase === "editing" &&
      edit.state.operationId === null &&
      edit.attempt === undefined &&
      edit.releaseOperationId === undefined &&
      edit.original.permissionCeiling !== undefined &&
      !this.#saving.has(draft.submissionId) &&
      draft.saving !== true &&
      draft.images.length === saved.images.length &&
      draft.images.every(
        (image, index) =>
          image.id === saved.images[index]?.id && image.mime === saved.images[index]?.image.mime,
      ) &&
      target.text.length === 0 &&
      target.images.length === 0 &&
      target.files.length === 0 &&
      target.permissionCeiling === undefined &&
      target.fileBinding === undefined &&
      target.error === null &&
      target.editing === undefined &&
      target.saving !== true &&
      (targetJob === undefined || targetJob.phase === "not_sent") &&
      this.#images.length === 0
    );
  }
  detachSaved(dataDirectory: string, instanceId: string, sessionId: string, owner: PanelCapture): void {
    if (!this.canDetachSaved(dataDirectory, instanceId, sessionId, owner))
      throw new Error("原编辑、目标空稿或实例尚未确认；原稿保留，不能转为新消息。");
    const oldKey = draftKey(dataDirectory, instanceId, sessionId);
    const saved = this.#saved.get(oldKey);
    if (saved === undefined) throw new Error("原编辑稿已变化，不能转为新消息。");
    const draft = saved.draft;
    const edit = this.#edits.get(draft.submissionId);
    const currentInstance = owner.client.negotiated?.instanceId;
    const originalCeiling = edit?.original.permissionCeiling;
    if (edit === undefined || currentInstance === undefined || originalCeiling === undefined)
      throw new Error("原编辑来源或权限上限已变化，不能转为新消息。");
    const next: PanelDraft = {
      ...newDraft(),
      text: draft.text,
      images: draft.images,
      files: draft.files,
      permissionCeiling: constrainPermissionMode(originalCeiling, draft.permissionCeiling),
      fileBinding: { sceneRevision: owner.revision, generation: owner.generation, sessionId },
      ...(draft.files.length === 0
        ? {}
        : { unconfirmedFileIndexes: draft.files.map((_file, index) => index) }),
    };
    this.#saved.set(oldKey, { draft: newDraft(), images: [] });
    this.#saved.set(draftKey(dataDirectory, currentInstance, sessionId), {
      draft: next,
      images: saved.images,
    });
    this.#images = saved.images;
    this.#edits.delete(draft.submissionId);
    this.scene.patch({
      draft: next,
      notice:
        "已在本地保留为独立新稿。原队列输入可能仍会执行，请先核对避免重复；文件须在当前会话重新选择。",
    });
  }
  remember(): void {
    // workspace() can clear the displayed session before a later attach finishes.
    if (this.scene.snapshot.sessionId !== this.#displaySession) return;
    this.#saved.set(draftKey(this.#displayDataDirectory, this.#displayInstance, this.#displaySession), {
      draft: this.scene.snapshot.draft,
      images: this.#images,
    });
  }
  selected(reconfirmFiles = false): void {
    this.#displaySession = this.scene.snapshot.sessionId;
    this.#displayDataDirectory = this.scene.client?.dataDirectory;
    this.#displayInstance = this.scene.client?.negotiated?.instanceId;
    const previous = this.#saved.get(
      draftKey(this.#displayDataDirectory, this.#displayInstance, this.#displaySession),
    );
    this.#images = previous?.images ?? [];
    let draft = previous?.draft ?? newDraft();
    if (reconfirmFiles && draft.files.length > 0 && this.#displaySession !== null) {
      const owner = this.scene.capture();
      draft = {
        ...draft,
        fileBinding: {
          sceneRevision: owner.revision,
          generation: owner.generation,
          sessionId: this.#displaySession,
        },
        unconfirmedFileIndexes: draft.files.map((_file, index) => index),
        error: [draft.error, "切换来源后请重新选择文件引用，再发送。"].filter(Boolean).join(" "),
      };
    }
    this.scene.patch({ draft });
    this.remember();
    this.#publish();
    this.queued.publish();
  }
  #publish(): void {
    const sessionId = this.scene.snapshot.sessionId;
    this.scene.patch({
      submissions: [
        ...[...this.#settled.values()]
          .filter(
            (value) =>
              value.sessionId === sessionId &&
              value.dataDirectory === this.#displayDataDirectory &&
              value.instanceId === this.#displayInstance,
          )
          .map((value) => value.value),
        ...[...this.#jobs.values()]
          .filter(
            (job) =>
              job.input.sessionId === sessionId &&
              job.dataDirectory === this.#displayDataDirectory &&
              job.instanceId === this.#displayInstance,
          )
          .map((job) => job.value),
      ],
    });
  }
  #archive(job: Job): void {
    if (!job.sendSettled) return;
    if (job.value.phase !== "completed" && job.value.phase !== "not_sent") return;
    this.#settled.set(job.input.submissionId, {
      dataDirectory: job.dataDirectory,
      instanceId: job.instanceId,
      sessionId: job.input.sessionId,
      value: job.value,
    });
    this.#jobs.delete(job.input.submissionId);
    // Only recent local receipt summaries are bounded; full messages and original persisted history remain.
    let bytes = [...this.#settled.values()].reduce(
      (sum, value) => sum + Buffer.byteLength(JSON.stringify(value.value)),
      0,
    );
    for (const [id, value] of this.#settled) {
      if (this.#settled.size <= 32 && bytes <= 64 * 1024 * 1024) break;
      this.#settled.delete(id);
      bytes -= Buffer.byteLength(JSON.stringify(value.value));
    }
  }
  #owned(submissionId: string, revision: number): PanelDraft {
    const draft = this.scene.snapshot.draft;
    const job = this.#jobs.get(submissionId)?.value ?? this.#settled.get(submissionId)?.value;
    if (
      this.#stopped ||
      draft.submissionId !== submissionId ||
      draft.revision !== revision ||
      draft.saving === true ||
      (draft.editing !== undefined && draft.editing.phase !== "editing") ||
      (job !== undefined && job.phase !== "not_sent")
    )
      throw new Error("原输入稿已变化或提交结果尚未确认。");
    return draft;
  }
  assertEditable(submissionId: string, revision: number): void {
    this.#owned(submissionId, revision);
  }
  replace(submissionId: string, revision: number, text: string): void {
    try {
      const draft = this.#owned(submissionId, revision);
      if (Buffer.byteLength(text, "utf8") > SESSION_INPUT_BYTES)
        throw new Error("原输入稿超过32MiB。");
      if (text.length > 0) sessionSendV13ParamsSchema.unwrap().shape.text.parse(text);
      this.scene.patch({ draft: { ...draft, revision: draft.revision + 1, text, error: null } });
      this.remember();
    } catch (cause) {
      this.#draftFailure(cause, "原输入稿更新未接受，完整输入保留。");
    }
  }
  #draftFailure(cause: unknown, text: string): void {
    this.#lastFailure = cause;
    this.scene.patch({ draft: { ...this.scene.snapshot.draft, error: text } });
  }
  images(command: Extract<PanelActionCommand, { command: "image.paste" }>): void {
    try {
      const draft = this.#owned(command.submissionId, command.revision);
      const image = inputImageSchema.parse(command.image);
      if (this.#images.length >= IMAGE_COUNT) throw new Error("原四张图片预算已满。");
      this.#images = [...this.#images, { id: randomUUID(), label: "用户选择的图片", image }];
      this.scene.patch({
        draft: {
          ...draft,
          revision: draft.revision + 1,
          images: this.#images.map((value) => ({
            id: value.id,
            label: value.label,
            mime: value.image.mime,
            preview: "data:" + value.image.mime + ";base64," + value.image.dataB64,
          })),
          error: null,
        },
      });
      this.remember();
    } catch (cause) {
      this.#draftFailure(cause, "图片未加入原输入稿；请核对格式、大小与原稿版本。");
    }
  }
  removeImage(submissionId: string, revision: number, id: string): void {
    try {
      const draft = this.#owned(submissionId, revision);
      if (!this.#images.some((value) => value.id === id)) throw new Error("原图片不存在。");
      this.#images = this.#images.filter((value) => value.id !== id);
      this.scene.patch({
        draft: {
          ...draft,
          revision: draft.revision + 1,
          images: draft.images.filter((value) => value.id !== id),
          error: null,
        },
      });
      this.remember();
    } catch (cause) {
      this.#draftFailure(cause, "原图片移除未接受，当前输入稿保留。");
    }
  }
  files(submissionId: string, revision: number, path: string | number): void {
    try {
      const draft = this.#owned(submissionId, revision);
      if (typeof path === "number" && path >= draft.files.length) throw new Error("原附件不存在。");
      const owner =
        draft.fileBinding === undefined && draft.recoveredFrom === undefined
          ? undefined
          : this.scene.capture();
      const stale = owner !== undefined && !this.#fileBindingCurrent(draft, owner);
      const unconfirmed = stale
        ? draft.files.map((_file, index) => index)
        : (draft.unconfirmedFileIndexes ?? []);
      const files = sessionFileReferencesSchema.parse(
        typeof path === "number"
          ? draft.files.filter((_file, index) => index !== path)
          : [...draft.files, { path }],
      );
      const nextUnconfirmed =
        typeof path === "number"
          ? unconfirmed
              .filter((index) => index !== path)
              .map((index) => (index > path ? index - 1 : index))
          : unconfirmed;
      this.scene.patch({
        draft: {
          ...draft,
          files,
          ...(owner?.sessionId === undefined || owner.sessionId === null
            ? {}
            : {
                fileBinding: {
                  sceneRevision: owner.revision,
                  generation: owner.generation,
                  sessionId: owner.sessionId,
                },
                unconfirmedFileIndexes: nextUnconfirmed,
              }),
          revision: draft.revision + 1,
          error: null,
        },
      });
      this.remember();
    } catch (cause) {
      this.#draftFailure(cause, "原附件修改未接受；完整有序附件保留。");
    }
  }
  #fileBindingCurrent(draft: PanelDraft, owner: PanelCapture): boolean {
    const binding = draft.fileBinding;
    return (
      binding === undefined ||
      (binding.sceneRevision === owner.revision &&
        binding.generation === owner.generation &&
        binding.sessionId === owner.sessionId)
    );
  }
  submit(
    submissionId: string,
    revision: number,
    operation: "message" | "init",
    delivery?: PanelQueueDelivery,
  ): void {
    try {
      let draft = this.#owned(submissionId, revision);
      if (draft.editing !== undefined)
        throw new Error("当前是队列编辑稿，请明确保存编辑或取消编辑并保留为新稿。");
      const owner = this.scene.capture();
      if (owner.sessionId === null) throw new Error("尚无原会话。");
      if (
        draft.files.length > 0 &&
        (!this.#fileBindingCurrent(draft, owner) || (draft.unconfirmedFileIndexes?.length ?? 0) > 0)
      ) {
        const unconfirmedFileIndexes = this.#fileBindingCurrent(draft, owner)
          ? (draft.unconfirmedFileIndexes ?? [])
          : draft.files.map((_file, index) => index);
        this.scene.patch({
          draft: {
            ...draft,
            unconfirmedFileIndexes,
            error: "恢复稿包含未确认文件；请逐项移除，并从当前会话的文件建议重新选择后发送。",
          },
        });
        this.remember();
        return;
      }
      if (owner.client.inputQueue !== undefined) {
        const instanceId = owner.client.negotiated?.instanceId;
        const dataDirectory = owner.client.dataDirectory;
        const accepted = this.queued.submit(
          submissionId,
          {
            text: operation === "init" && draft.text.length === 0 ? "/init" : draft.text,
            ...(this.#images.length === 0
              ? {}
              : { images: this.#images.map((value) => value.image) }),
            ...(draft.files.length === 0 ? {} : { files: [...draft.files] }),
            ...(draft.permissionCeiling === undefined
              ? {}
              : { permissionCeiling: draft.permissionCeiling }),
            ...(operation === "init" ? { operation: { kind: "init" } } : {}),
          },
          delivery?.mode,
          delivery?.target,
        );
        this.#saving.add(submissionId);
        this.scene.patch({ draft: { ...draft, saving: true, error: null } });
        this.remember();
        handoffQueuedDraft({
          scene: this.scene,
          owner,
          original: draft,
          operation,
          dataDirectory,
          instanceId,
          accepted,
          pending: this.#saving,
          saved: this.#saved,
          savedKey: draftKey(dataDirectory, instanceId, owner.sessionId),
          stopped: () => this.#stopped,
          clearImages: () => {
            this.#images = [];
          },
          remember: () => this.remember(),
          transferred: (id) => this.queued.transferred(id),
        });
        return;
      }
      if (delivery !== undefined)
        throw new Error("当前daemon不支持此发送模式；原稿保留，不转为普通发送。");
      if (draft.permissionCeiling !== undefined) {
        this.#draftFailure(
          new Error("当前后台无法落实恢复稿权限上限。"),
          "当前后台不能安全保留恢复稿权限上限；原稿未发送，请升级并重新连接。",
        );
        return;
      }
      const previous =
        this.#jobs.get(submissionId)?.value ?? this.#settled.get(submissionId)?.value;
      if (previous !== undefined) {
        if (previous.phase !== "not_sent") throw new Error("同一原UUID已有提交；不会重放。");
        // Only an explicit new submit after proven non-admission creates a new UUID with the complete draft.
        draft = { ...draft, submissionId: randomUUID(), revision: draft.revision + 1, error: null };
        submissionId = draft.submissionId;
        this.scene.patch({ draft });
        this.remember();
      }
      if (this.#jobs.size >= 32 || this.#queue.length >= 16)
        throw new Error("原在途提交保留预算已满；请查询未结算原UUID。");
      const input = sessionSendV13ParamsSchema.parse({
        sessionId: owner.sessionId,
        submissionId,
        text: operation === "init" && draft.text.length === 0 ? "/init" : draft.text,
        ...(this.#images.length === 0 ? {} : { images: this.#images.map((value) => value.image) }),
        ...(draft.files.length === 0 ? {} : { files: draft.files }),
        ...(operation === "init" ? { operation: { kind: "init" } } : {}),
      });
      const total = [...this.#jobs.values()].reduce(
        (bytes, job) => bytes + Buffer.byteLength(JSON.stringify(job.input)),
        0,
      );
      if (total + Buffer.byteLength(JSON.stringify(input)) > 64 * 1024 * 1024)
        throw new Error("原提交64MiB本地保留预算已满。");
      const instanceId = owner.client.negotiated?.instanceId;
      if (instanceId === undefined) throw new Error("原后台实例未确认，原稿保留。");
      const job: Job = {
        owner,
        dataDirectory: owner.client.dataDirectory,
        instanceId,
        input,
        draft,
        images: this.#images,
        sendSettled: false,
        value: { submissionId, text: draft.text, phase: "queued", receipt: null, error: null },
      };
      this.#jobs.set(submissionId, job);
      this.#queue.push(job);
      this.scene.patch({
        messages: mergeLocalInput(this.scene.snapshot.messages, {
          key: "user:" + submissionId,
          role: "user",
          text:
            operation === "init"
              ? "/init" + (draft.text.length > 0 ? "\n" + draft.text : "")
              : draft.text,
          at: null,
          origin: null,
          streaming: false,
          ...(instanceId === undefined
            ? {}
            : {
                input: {
                  instanceId,
                  sessionId: owner.sessionId,
                  submissionId,
                  imageCount: input.images?.length ?? 0,
                  fileCount: input.files?.length ?? 0,
                  state: "local",
                  local: true,
                },
              }),
        }),
      });
      this.#publish();
      void this.#pump();
    } catch (cause) {
      this.#draftFailure(
        cause,
        cause instanceof SqliteOutboxRuntimeError
          ? (cause.reason === "outdated"
              ? "当前 VS Code 扩展宿主的 SQLite 版本过旧，保稿需要 3.53.4 或更新；请更新 VS Code 或改用符合版本要求的 CLI。"
              : "当前 VS Code 扩展宿主的 SQLite 安全检查未确认，请更新 VS Code 或使用符合要求的 CLI。") +
              "原提交未派发；正文和附件仅在当前窗口内存，关闭 VS Code 可能丢失，请先手工保存。"
          : "原提交未派发，完整输入与附件保留。",
      );
      if (!this.#jobs.has(submissionId)) {
        const draft = this.scene.snapshot.draft;
        this.scene.patch({
          submissions: [
            ...this.scene.snapshot.submissions,
            {
              submissionId,
              text: draft.text,
              phase: "not_sent",
              receipt: null,
              error: "原提交未派发。",
            },
          ],
        });
      }
    }
  }
  #receipt(job: Job, receipt: NonNullable<PanelSubmission["receipt"]>): void {
    job.value = { ...job.value, receipt, phase: "accepted", error: null };
    if (
      this.scene.current(job.owner) &&
      this.scene.snapshot.draft.submissionId === job.input.submissionId
    ) {
      this.#images = [];
      this.scene.patch({ draft: newDraft() });
      this.remember();
    }
    const key = draftKey(job.dataDirectory, job.instanceId, job.input.sessionId);
    const saved = this.#saved.get(key);
    if (
      this.scene.current(job.owner) &&
      saved?.draft.submissionId === job.input.submissionId &&
      saved.draft.revision === job.draft.revision
    )
      this.#saved.set(key, { draft: newDraft(), images: [] });
    this.#publish();
  }
  async #pump(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    try {
      for (let job = this.#queue.shift(); job !== undefined; job = this.#queue.shift()) {
        if (!this.scene.current(job.owner)) {
          job.value = {
            ...job.value,
            phase: "not_sent",
            error: "原排队现场已改变，此原UUID未发送。",
          };
          job.sendSettled = true;
          this.#archive(job);
          this.#publish();
          continue;
        }
        const owner = job.owner,
          flags = owner.client.negotiated;
        if (
          this.#sender === undefined ||
          this.#sender.owner.client !== owner.client ||
          this.#sender.owner.generation !== owner.generation ||
          this.#sender.owner.revision !== owner.revision
        ) {
          this.#sender = {
            owner,
            client: createSessionImageClient({
              call: (method, params, timeout) => owner.client.call(method, params, timeout),
              observeAccepted: (listener) => owner.client.observe("session/taskAccepted", listener),
              isCurrent: () => this.scene.current(owner),
              supported: flags?.supportsSubmission === true,
              supportsImageInput: flags?.supportsImageInput === true,
              supportsFileInput: flags?.supportsFileInput === true,
              supportsInit: flags?.supportsInit === true,
              isNotSent: (error) => error instanceof BridgeCallError && error.kind === "not_sent",
            }),
          };
        }
        job.value = { ...job.value, phase: "sending" };
        this.#publish();
        try {
          const result = await this.#sender.client.send(job.input, (receipt) =>
            this.#receipt(job, receipt),
          );
          job.value = { ...job.value, acquired: result };
          if (result.status === "pending") job.value = { ...job.value, phase: "pending" };
          else {
            this.#receipt(job, result.receipt);
            if (result.status === "completed") job.value = { ...job.value, phase: "completed" };
          }
        } catch (cause) {
          this.#lastFailure = cause;
          job.failure = cause;
          const known = cause instanceof SessionImageClientError;
          if (known && cause.receipt !== undefined) this.#receipt(job, cause.receipt);
          job.value = {
            ...job.value,
            ...(known && cause.acquired !== undefined ? { acquired: cause.acquired } : {}),
            phase: known && cause.kind === "not_sent" ? "not_sent" : "unknown",
            error: known ? cause.message : "原提交结果未确认；原UUID、稿件和附件保留，不会重送。",
          };
        }
        job.sendSettled = true;
        this.#archive(job);
        this.#publish();
      }
    } finally {
      this.#running = false;
    }
  }
  async status(submissionId: string, cancel = false): Promise<void> {
    if (this.queued.has(submissionId)) {
      if (cancel) throw new Error("共享队列输入请使用队列中的原输入或原任务操作。");
      return this.queued.query(submissionId);
    }
    const job = this.#jobs.get(submissionId),
      summary = this.#settled.get(submissionId),
      owner = this.scene.capture();
    const sessionId = job?.input.sessionId ?? summary?.sessionId,
      original = job?.value ?? summary?.value;
    const dataDirectory = job?.dataDirectory ?? summary?.dataDirectory;
    const instanceId = job?.instanceId ?? summary?.instanceId;
    if (
      original === undefined ||
      sessionId !== owner.sessionId ||
      owner.sessionId === null ||
      dataDirectory !== owner.client.dataDirectory ||
      instanceId !== owner.client.negotiated?.instanceId
    )
      throw new Error("提交不属于当前原会话。");
    const originalCurrent = (): boolean => {
      const present = this.#jobs.get(submissionId);
      return job === undefined
        ? present === undefined && this.#settled.get(submissionId) === summary
        : present === job ||
            (present === undefined && this.#settled.get(submissionId)?.value === job.value);
    };
    const result = taskInspectResponseSchema.parse(
      await owner.client.call("task/inspect", {
        submissionId,
        sessionId: owner.sessionId,
        limit: 1,
      }),
    );
    if (!this.scene.current(owner) || !originalCurrent()) return;
    // The original send can acquire a result or become unknown while task/inspect is awaited.
    let value = job?.value ?? this.#settled.get(submissionId)?.value ?? original;
    if (result.status !== "found") {
      value = {
        ...value,
        error:
          result.status === "not-found"
            ? "截至原查询水位未找到任务；原UUID及未知结果保留，不推定未发送或重放。"
            : result.reason,
      };
    } else {
      const receipt = value.receipt;
      if (
        result.task.id !== result.task.rootTaskId ||
        (receipt !== null &&
          (result.task.id !== receipt.taskId ||
            result.task.rootTaskId !== receipt.rootTaskId ||
            receipt.sessionId !== owner.sessionId ||
            receipt.submissionId !== submissionId))
      )
        throw new Error("原UUID查询与会话任务回执归属不符。");
      const query = {
        sessionId: owner.sessionId,
        submissionId,
        taskId: result.task.id,
        rootTaskId: result.task.rootTaskId,
        status: result.task.status,
        throughSeq: result.throughSeq,
        fingerprint: result.fingerprint,
      };
      value = { ...value, query };
      if (cancel) {
        if (!this.scene.snapshot.features.includes("cancel"))
          throw new Error("原任务取消能力不可用。");
        taskCancelResponseSchema.parse(
          await owner.client.call("task/cancel", { taskId: result.task.id }),
        );
        if (!this.scene.current(owner) || !originalCurrent()) return;
        const latest = job?.value ?? this.#settled.get(submissionId)?.value ?? value;
        value = { ...latest, query, error: "取消请求已接受；原任务终态须继续查询。" };
      } else if (["completed", "failed", "cancelled"].includes(result.task.status)) {
        // A business terminal does not prove the original failed send cleanup was physically confirmed.
        value = {
          ...value,
          ...(value.phase === "unknown" || !job?.sendSettled
            ? {}
            : {
                phase: "completed" as const,
              }),
          error:
            value.phase === "unknown"
              ? "原任务终态：" +
                result.task.status +
                "；原提交清理仍未确认，保留原owner与已获结果。"
              : job !== undefined && !job.sendSettled
                ? "原任务终态：" + result.task.status + "；原发送仍在途，保留原owner与输入。"
                : result.task.status === "completed"
                  ? null
                  : "原任务终态：" + result.task.status + "（非成功）",
        };
      } else value = { ...value, error: "原任务当前状态：" + result.task.status };
    }
    if (job !== undefined) {
      job.value = value;
      this.#archive(job);
    } else if (summary !== undefined && this.#settled.has(submissionId))
      this.#settled.set(submissionId, { ...summary, value });
    this.#publish();
  }
  async copyQueued(submissionId: string): Promise<void> {
    const capture = this.scene.capture(),
      original = this.scene.snapshot.draft;
    if (
      original.editing !== undefined ||
      original.text.length > 0 ||
      original.images.length > 0 ||
      original.files.length > 0
    )
      throw new Error("当前输入框已有新稿，请先保留它再恢复原输入。");
    const body = await this.queued.copy(submissionId);
    if (!this.scene.current(capture) || this.scene.snapshot.draft !== original)
      throw new Error("读取期间新稿已变化，未覆盖新稿。");
    this.#installBody(body, body.permissionCeiling);
    this.queued.transferred(submissionId);
  }
  #installBody(
    body: QueuedInputBody,
    permissionCeiling: PanelMode,
    editing?: Editing,
    recovered?: {
      readonly owner: PanelCapture;
      readonly operationId: string;
      readonly mayHaveRun: boolean;
    },
  ): void {
    this.#images = (body.images ?? []).map((image) => ({
      id: randomUUID(),
      label: "原输入图片",
      image,
    }));
    const draft = newDraft();
    if (editing !== undefined) this.#edits.set(draft.submissionId, editing);
    this.scene.patch({
      draft: {
        ...draft,
        permissionCeiling,
        ...(recovered === undefined
          ? {}
          : {
              recoveredFrom: {
                operationId: recovered.operationId,
                mayHaveRun: recovered.mayHaveRun,
              },
              ...(body.files?.length && recovered.owner.sessionId !== null
                ? {
                    unconfirmedFileIndexes: body.files.map((_file, index) => index),
                    fileBinding: {
                      sceneRevision: recovered.owner.revision,
                      generation: recovered.owner.generation,
                      sessionId: recovered.owner.sessionId,
                    },
                  }
                : {}),
            }),
        ...(editing === undefined ? {} : { editing: editing.state }),
        text: body.text,
        files: body.files ?? [],
        images: this.#images.map(({ id, label, image }) => ({
          id,
          label,
          mime: image.mime,
          preview: "data:" + image.mime + ";base64," + image.dataB64,
        })),
      },
    });
    this.remember();
  }
  restoreLocal(recovery: SqliteOutboxRecovery, owner: PanelCapture, original: PanelDraft): void {
    const draft = this.#owned(original.submissionId, original.revision);
    if (
      draft !== original ||
      !this.scene.current(owner) ||
      owner.sessionId === null ||
      draft.editing !== undefined ||
      draft.text.length > 0 ||
      draft.images.length > 0 ||
      draft.files.length > 0 ||
      draft.permissionCeiling !== undefined
    )
      throw new Error("当前输入框或原会话已变化，未覆盖当前稿。");
    const body = recovery.envelope.body;
    if (body.permissionCeiling === undefined) throw new Error("原稿权限上限未确认，未复制。");
    const ceiling = constrainPermissionMode(
      constrainPermissionMode(
        body.permissionCeiling,
        recovery.envelope.edit?.input.permissionCeiling,
      ),
      recovery.attempt?.permissionCeiling,
    );
    this.#installBody(body, ceiling, undefined, {
      owner,
      operationId: recovery.envelope.operationId,
      mayHaveRun: recovery.status === "unknown" || recovery.attempt !== undefined,
    });
  }
  async composeQueue(
    input: QueuedInputSnapshot,
    queueVersion: number,
    edit: boolean,
    submissionId: string,
    revision: number,
  ): Promise<void> {
    const original = this.#owned(submissionId, revision),
      capture = this.scene.capture();
    if (
      original.editing !== undefined ||
      original.text.length > 0 ||
      original.images.length > 0 ||
      original.files.length > 0
    )
      throw new Error("请先保留当前草稿，再把完整原稿放入空输入框。");
    const pair = capture.client.inputQueue,
      instanceId = capture.client.negotiated?.instanceId;
    if (pair === undefined || instanceId === undefined || input.sessionId !== capture.sessionId)
      throw new Error("原队列连接未就绪。");
    if (
      edit &&
      (this.#edits.size >= 32 ||
        !["queued", "paused", "waitingForStop"].includes(input.delivery) ||
        input.adoption === "unconsumed")
    )
      throw new Error("当前输入不可编辑；可只读查看或复制为新稿。");
    const body = await pair.body.read(input);
    if (!this.scene.current(capture) || this.scene.snapshot.draft !== original)
      throw new Error("读取期间草稿或现场已变化，未覆盖新稿。");
    const permissionCeiling = constrainPermissionMode(
      input.permissionCeiling,
      body.permissionCeiling,
    );
    this.#installBody(
      body,
      permissionCeiling,
      edit
        ? {
            input,
            dataDirectory: capture.client.dataDirectory,
            instanceId,
            original: {
              ...(body.intent === undefined ? {} : { intent: body.intent }),
              ...(body.operation === undefined ? {} : { operation: body.operation }),
              permissionCeiling,
            },
            state: {
              inputId: input.inputId,
              revision: input.revision,
              queueVersion,
              phase: "editing",
              operationId: null,
            },
            releaseOperationId: undefined,
            attempt: undefined,
          }
        : undefined,
    );
    if (!edit)
      this.scene.patch({
        notice:
          "正文、图片和文件引用已复制为独立普通新消息；原初始化或并行操作不会自动执行，请按当前模式明确发送。",
      });
  }
  #editReceipt(attempt: EditAttempt, raw: unknown) {
    const receipt = sessionQueueMutationResponseSchema.parse(raw);
    const input = receipt.input,
      target = attempt.target;
    if (
      receipt.operationId !== target.operationId ||
      input.sessionId !== target.sessionId ||
      input.inputId !== target.inputId ||
      input.submissionId !== target.submissionId ||
      input.revision !== target.expectedRevision + 1 ||
      input.contentBytes !== attempt.bytes ||
      input.contentSha256 !== attempt.sha256 ||
      input.mode !== attempt.mode ||
      JSON.stringify(input.target ?? null) !== JSON.stringify(attempt.activityTarget ?? null) ||
      constrainPermissionMode(attempt.permissionCeiling, input.permissionCeiling) !==
        input.permissionCeiling
    )
      throw new Error("原编辑回执身份、修订或正文摘要不符。");
    return receipt;
  }
  #retainEditUnknown(
    edit: Editing,
    attempt: EditAttempt,
    phase: "unknown" | "close_unknown",
    error: string,
  ): void {
    if (edit.attempt !== attempt) return;
    error += " " + EDIT_VOLATILE;
    edit.state = { ...edit.state, phase };
    const key = draftKey(edit.dataDirectory, edit.instanceId, edit.input.sessionId);
    const matches = (draft: PanelDraft): boolean =>
      draft.submissionId === attempt.target.submissionId &&
      draft.revision === attempt.draftRevision &&
      draft.editing?.operationId === attempt.target.operationId;
    const saved = this.#saved.get(key);
    if (saved !== undefined && matches(saved.draft))
      this.#saved.set(key, { ...saved, draft: { ...saved.draft, editing: edit.state, error } });
    const visible = this.scene.snapshot.draft;
    if (
      this.scene.client?.dataDirectory === edit.dataDirectory &&
      this.scene.snapshot.sessionId === edit.input.sessionId &&
      matches(visible)
    )
      this.scene.patch({ draft: { ...visible, editing: edit.state, error } });
  }
  #retainEditNotSent(edit: Editing, attempt: EditAttempt): void {
    if (edit.attempt !== attempt) return;
    const matches = (draft: PanelDraft): boolean =>
      draft.submissionId === attempt.target.submissionId &&
      draft.revision === attempt.draftRevision &&
      draft.editing?.operationId === attempt.target.operationId;
    edit.state = { ...edit.state, phase: "editing", operationId: null };
    edit.attempt = undefined;
    const error = "原编辑正文确认未发送且原上传未打开；原稿保留，不自动重发。";
    const key = draftKey(edit.dataDirectory, edit.instanceId, edit.input.sessionId);
    const saved = this.#saved.get(key);
    if (saved !== undefined && matches(saved.draft))
      this.#saved.set(key, { ...saved, draft: { ...saved.draft, editing: edit.state, error } });
    const visible = this.scene.snapshot.draft;
    if (
      this.scene.client?.dataDirectory === edit.dataDirectory &&
      this.scene.snapshot.sessionId === edit.input.sessionId &&
      matches(visible)
    )
      this.scene.patch({ draft: { ...visible, editing: edit.state, error } });
  }
  #editState(
    submissionId: string,
    edit: Editing,
    owner: PanelCapture,
    error: string | null,
    finished = false,
  ): void {
    if (!this.scene.current(owner)) return;
    const replace = (saved: SavedDraft): SavedDraft =>
      finished
        ? { draft: newDraft(), images: [] }
        : { ...saved, draft: { ...saved.draft, editing: edit.state, error } };
    const key = draftKey(edit.dataDirectory, edit.instanceId, edit.input.sessionId);
    const saved = this.#saved.get(key);
    if (saved?.draft.submissionId === submissionId) this.#saved.set(key, replace(saved));
    if (this.scene.snapshot.draft.submissionId === submissionId) {
      const next = replace({ draft: this.scene.snapshot.draft, images: this.#images });
      this.#images = next.images;
      this.scene.patch({ draft: next.draft });
      this.remember();
    }
    if (finished) this.#edits.delete(submissionId);
  }
  async editQueue(
    command: Extract<
      PanelActionCommand,
      {
        command:
          | "queue.editSave"
          | "queue.editCancel"
          | "queue.editRefresh"
          | "queue.editStatus"
          | "queue.editRelease";
      }
    >,
  ): Promise<"local_detached" | undefined> {
    const draft = this.scene.snapshot.draft,
      edit = this.#edits.get(command.submissionId),
      capture = this.scene.capture();
    const instanceId = capture.client.negotiated?.instanceId;
    if (
      command.command === "queue.editCancel" &&
      edit !== undefined &&
      instanceId !== undefined &&
      instanceId !== edit.instanceId
    ) {
      if (
        draft.submissionId !== command.submissionId ||
        draft.revision !== command.revision ||
        capture.sessionId !== edit.input.sessionId ||
        capture.client.dataDirectory !== edit.dataDirectory ||
        !this.scene.current(capture)
      )
        throw new Error("编辑稿不属于当前原数据根或会话，请保留原稿。");
      if (
        draft.editing !== edit.state ||
        edit.state.phase !== "editing" ||
        edit.state.operationId !== null ||
        edit.releaseOperationId !== undefined ||
        this.#saving.has(draft.submissionId)
      ) {
        const error =
          "原操作已尝试或上传状态未确认，请保留原稿；不能在新实例假定关闭。 " + EDIT_VOLATILE;
        this.scene.patch({ draft: { ...draft, error }, notice: error });
        throw new Error(error);
      }
      this.#owned(command.submissionId, command.revision);
      const originalCeiling = edit.original.permissionCeiling;
      if (
        originalCeiling === undefined ||
        draft.images.length !== this.#images.length ||
        draft.images.some(
          (image, index) =>
            image.id !== this.#images[index]?.id || image.mime !== this.#images[index]?.image.mime,
        )
      )
        throw new Error("原稿图片或权限上限未确认，不能脱离原编辑。");
      const next: PanelDraft = {
        ...newDraft(),
        text: draft.text,
        images: draft.images,
        files: draft.files,
        permissionCeiling: constrainPermissionMode(originalCeiling, draft.permissionCeiling),
        fileBinding: {
          sceneRevision: capture.revision,
          generation: capture.generation,
          sessionId: edit.input.sessionId,
        },
        ...(draft.files.length === 0
          ? {}
          : { unconfirmedFileIndexes: draft.files.map((_file, index) => index) }),
      };
      // Save before publication; a page callback may synchronously change the current scene.
      this.#saved.set(draftKey(edit.dataDirectory, instanceId, edit.input.sessionId), {
        draft: next,
        images: this.#images,
      });
      this.#edits.delete(draft.submissionId);
      this.scene.patch({
        draft: next,
        notice:
          "已在本地保留为独立新稿。原队列输入可能仍会执行，请先核对避免重复；文件须在当前会话重新选择。",
      });
      return "local_detached";
    }
    const pair = capture.client.inputQueue;
    if (
      edit === undefined ||
      draft.submissionId !== command.submissionId ||
      draft.revision !== command.revision ||
      capture.sessionId !== edit.input.sessionId ||
      pair === undefined ||
      capture.client.dataDirectory !== edit.dataDirectory ||
      capture.client.negotiated?.instanceId !== edit.instanceId
    )
      throw new Error("编辑稿不属于当前原会话或daemon，请保留原稿。");
    if (command.command === "queue.editStatus") {
      const attempt = edit.attempt,
        originalState = edit.state;
      if (
        edit.state.phase !== "unknown" ||
        edit.state.operationId === null ||
        attempt === undefined ||
        attempt.target.operationId !== edit.state.operationId
      )
        throw new Error("仅查回原未知编辑操作。");
      const result = await pair.client.get({
        view: "operation",
        sessionId: edit.input.sessionId,
        operationId: edit.state.operationId,
      });
      if (
        !this.scene.current(capture) ||
        !this.trusted() ||
        edit.attempt !== attempt ||
        edit.state !== originalState
      )
        return;
      if (result.view === "operation" && result.result.status === "recorded") {
        const receipt = this.#editReceipt(attempt, result.result.receipt);
        this.#editState(draft.submissionId, edit, capture, null, true);
        if (this.scene.current(capture))
          this.scene.patch({
            notice: `原编辑已记录：会话 ${receipt.input.sessionId}，输入 ${receipt.input.inputId}，提交 ${receipt.input.submissionId}，操作 ${receipt.operationId}，修订 ${receipt.input.revision}，正文 ${receipt.input.contentBytes} 字节，SHA-256 ${receipt.input.contentSha256}；不代表任务完成。`,
          });
      } else {
        this.#editState(
          draft.submissionId,
          edit,
          capture,
          "未取得匹配原操作的已记录回执；原稿与操作ID保留，不重发。 " + EDIT_VOLATILE,
        );
      }
      return;
    }
    if (command.command === "queue.editRelease") {
      const attempt = edit.attempt;
      if (
        edit.state.phase !== "close_unknown" ||
        attempt === undefined ||
        !attempt.recoverable ||
        edit.state.operationId !== attempt.target.operationId ||
        attempt.instanceId !== capture.client.negotiated?.instanceId
      )
        throw new Error("没有可在原实例明确核对的原上传；原稿保留。");
      if (pair.client.recoverUpload === undefined) {
        this.#editState(
          draft.submissionId,
          edit,
          capture,
          "原后台不支持上传恢复；原稿与操作ID保留。 " + EDIT_VOLATILE,
        );
        return;
      }
      const ceiling = this.scene.snapshot.session.mode;
      if (ceiling === null) throw new Error("原权限现场不可用。");
      edit.state = { ...edit.state, phase: "closing" };
      const closingState = edit.state;
      this.#editState(draft.submissionId, edit, capture, null);
      const current = (): boolean => {
        try {
          return (
            this.scene.current(capture) &&
            this.trusted() &&
            capture.client.inputQueue === pair &&
            capture.client.negotiated?.instanceId === attempt.instanceId &&
            edit.attempt === attempt &&
            edit.state === closingState &&
            this.scene.snapshot.draft.submissionId === draft.submissionId &&
            this.scene.snapshot.draft.revision === draft.revision
          );
        } catch {
          return false;
        }
      };
      try {
        await pair.client.claim({
          sessionId: edit.input.sessionId,
          permissionCeiling: constrainPermissionMode(
            constrainPermissionMode(ceiling, edit.original.permissionCeiling),
            draft.permissionCeiling,
          ),
        });
        if (!current()) throw new Error("原上传核对现场已变化。");
        const result = sessionQueueUploadRecoveryResponseSchema.parse(
          await pair.client.recoverUpload({
            instanceId: attempt.instanceId,
            target: attempt.target,
            bytes: attempt.bytes,
            sha256: attempt.sha256,
          }),
        );
        if (
          result.instanceId !== attempt.instanceId ||
          result.bytes !== attempt.bytes ||
          result.sha256 !== attempt.sha256 ||
          JSON.stringify(result.target) !== JSON.stringify(attempt.target)
        )
          throw new Error("原上传核对回执身份或摘要不符。");
        if (!current()) throw new Error("原上传核对回执到达时现场已变化。");
        if (result.status === "sealed") {
          edit.attempt = undefined;
          edit.releaseOperationId = undefined;
          edit.state = { ...edit.state, phase: "editing", operationId: null };
          this.#editState(draft.submissionId, edit, capture, null);
          if (this.scene.current(capture))
            this.scene.patch({
              notice: "原上传已封存；原稿保留，可明确选择下一步，不会自动重发。",
            });
        } else {
          const receipt = this.#editReceipt(attempt, result.receipt);
          this.#editState(draft.submissionId, edit, capture, null, true);
          if (this.scene.current(capture))
            this.scene.patch({
              notice: `原编辑已记录：会话 ${receipt.input.sessionId}，输入 ${receipt.input.inputId}，提交 ${receipt.input.submissionId}，操作 ${receipt.operationId}，修订 ${receipt.input.revision}，正文 ${receipt.input.contentBytes} 字节，SHA-256 ${receipt.input.contentSha256}；不代表任务完成。`,
            });
        }
      } catch (cause) {
        this.#lastFailure = cause;
        this.#retainEditUnknown(
          edit,
          attempt,
          "close_unknown",
          "原上传核对或关闭未确认；原稿与原操作ID保留，不自动重发。",
        );
        return;
      }
      return;
    }
    this.#owned(command.submissionId, command.revision);
    if (
      edit.releaseOperationId !== undefined ||
      edit.attempt !== undefined ||
      edit.state.operationId !== null
    )
      throw new Error("原上传或编辑操作尚未确认；保留原操作，不使用裸关闭或重发。");
    if (command.command === "queue.editCancel") {
      this.#edits.delete(draft.submissionId);
      this.scene.patch({
        draft: {
          ...newDraft(),
          text: draft.text,
          images: draft.images,
          files: draft.files,
          ...(draft.permissionCeiling === undefined
            ? {}
            : { permissionCeiling: draft.permissionCeiling }),
        },
      });
      this.remember();
      this.scene.patch({
        notice:
          "正文、图片和文件引用已保留为独立普通新消息；原初始化或并行操作不会自动执行，请按当前模式明确发送。",
      });
      return;
    }
    if (command.command === "queue.editRefresh") {
      const originalState = edit.state;
      const result = await pair.client.get({
        view: "metadata",
        sessionId: edit.input.sessionId,
        inputId: edit.input.inputId,
      });
      if (!this.scene.current(capture) || edit.state !== originalState) return;
      if (result.view !== "metadata" || result.input.revision !== edit.input.revision)
        throw new Error("原输入已被修改；当前编辑稿保留，未替换为另一修订。");
      edit.state = { ...edit.state, queueVersion: result.queueVersion };
      this.#editState(draft.submissionId, edit, capture, null);
      return;
    }
    const currentMode = this.scene.snapshot.session.mode;
    if (currentMode === null) throw new Error("当前权限现场未提供。");
    const ceiling = constrainPermissionMode(
      constrainPermissionMode(currentMode, edit.original.permissionCeiling),
      draft.permissionCeiling,
    );
    const body = {
      ...edit.original,
      permissionCeiling: ceiling,
      text: draft.text,
      ...(this.#images.length ? { images: this.#images.map((item) => item.image) } : {}),
      ...(draft.files.length ? { files: [...draft.files] } : {}),
    };
    const operationId = randomUUID();
    const expectedQueueVersion = edit.state.queueVersion;
    const target = queueUploadTargetSchema.parse({
      kind: "edit",
      sessionId: edit.input.sessionId,
      inputId: edit.input.inputId,
      expectedRevision: edit.input.revision,
      expectedQueueVersion,
      submissionId: draft.submissionId,
      operationId,
    });
    if (target.kind !== "edit") throw new Error("原编辑上传目标不符。");
    const normalizedBody = queuedInputBodySchema.parse(body);
    // The body client parses once more before UTF-8 JSON serialization.
    const payload = Buffer.from(
      JSON.stringify(queuedInputBodySchema.parse(normalizedBody)),
      "utf8",
    );
    const proof = sessionQueueUploadRecoveryParamsSchema.parse({
      instanceId: edit.instanceId,
      target,
      bytes: payload.byteLength,
      sha256: createHash("sha256").update(payload).digest("hex"),
    });
    if (proof.target.kind !== "edit") throw new Error("原编辑上传目标不符。");
    const attempt: EditAttempt = Object.freeze({
      instanceId: proof.instanceId,
      target: Object.freeze(proof.target),
      bytes: proof.bytes,
      sha256: proof.sha256,
      draftRevision: draft.revision,
      recoverable: false,
      permissionCeiling: ceiling,
      mode: edit.input.mode,
      activityTarget:
        edit.input.target === undefined ? undefined : Object.freeze({ ...edit.input.target }),
    });
    edit.attempt = attempt;
    edit.state = { ...edit.state, phase: "saving", operationId };
    this.#editState(draft.submissionId, edit, capture, null);
    const current = (): boolean => {
      try {
        return (
          this.scene.current(capture) &&
          this.trusted() &&
          capture.client.inputQueue === pair &&
          edit.attempt === attempt &&
          this.scene.snapshot.draft.submissionId === draft.submissionId &&
          this.scene.snapshot.draft.revision === draft.revision
        );
      } catch {
        return false;
      }
    };
    let bodyStarted = false;
    try {
      if (!current()) throw new Error("原编辑现场已变化。");
      await pair.client.claim({
        sessionId: edit.input.sessionId,
        permissionCeiling: ceiling,
      });
      if (!current()) throw new Error("原现场已变化，编辑尚未发送。");
      bodyStarted = true;
      const receipt = this.#editReceipt(attempt, await pair.body.send(target, normalizedBody));
      if (!current()) throw new Error("原编辑回执到达时现场已变化。");
      this.#editState(draft.submissionId, edit, capture, null, true);
      if (this.scene.current(capture))
        this.scene.patch({
          notice: `原编辑已记录：会话 ${receipt.input.sessionId}，输入 ${receipt.input.inputId}，提交 ${receipt.input.submissionId}，操作 ${receipt.operationId}，修订 ${receipt.input.revision}，正文 ${receipt.input.contentBytes} 字节，SHA-256 ${receipt.input.contentSha256}；不代表任务完成。`,
        });
    } catch (cause) {
      this.#lastFailure = cause;
      if (!bodyStarted) {
        this.#retainEditNotSent(edit, attempt);
        return;
      }
      const original =
        cause instanceof SessionQueueClientError &&
        cause.identity.sessionId === target.sessionId &&
        cause.identity.inputId === target.inputId &&
        cause.identity.operationId === target.operationId;
      const upload = original ? cause.upload : undefined;
      const matchingUpload =
        upload !== undefined &&
        upload.sessionId === target.sessionId &&
        upload.inputId === target.inputId &&
        upload.operationId === target.operationId &&
        upload.submissionId === target.submissionId &&
        upload.transferId === target.operationId;
      if (
        original &&
        cause.kind === "not_sent" &&
        matchingUpload &&
        upload.state === "not_opened"
      ) {
        this.#retainEditNotSent(edit, attempt);
        return;
      }
      if (
        original &&
        matchingUpload &&
        ((cause.kind === "not_sent" && upload.state === "unknown") ||
          ((cause.kind === "not_sent" || cause.kind === "rejected") &&
            upload.state === "opened" &&
            upload.bytes === attempt.bytes &&
            upload.sha256 === attempt.sha256))
      ) {
        const recoverable: EditAttempt = Object.freeze({ ...attempt, recoverable: true });
        edit.attempt = recoverable;
        this.#retainEditUnknown(
          edit,
          recoverable,
          "close_unknown",
          "原上传可能已打开；请在原实例明确核对，原稿保留，不自动重发。",
        );
        return;
      }
      this.#retainEditUnknown(
        edit,
        attempt,
        "unknown",
        "原编辑或上传结果未确认；原稿和操作ID保留，只查询原操作。",
      );
    }
  }
  stop(): Promise<void> {
    const closing = this.queued.stop();
    this.#stopped = true;
    this.remember();
    return closing;
  }
}
