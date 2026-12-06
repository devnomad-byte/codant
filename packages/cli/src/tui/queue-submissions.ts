import type { ReservedSubmission } from "./computer-controller.js";
import { randomUUID } from "node:crypto";
import {
  SqliteOutbox,
  SqliteOutboxRuntimeError,
  attemptFor,
  outboxOriginalFingerprint,
  verifyOutboxReceipt,
} from "@codant/api/sqlite-outbox";
import type { ClientOutboxEnvelope, ClientOutboxTarget } from "@codant/api/sqlite-outbox";
import {
  queuedInputBodySchema,
  sessionActivityIdentitySchema,
  queuedInputSnapshotSchema,
  sessionClaimInputControlParamsSchema,
} from "@codant/api/session-queue-protocol";
import type { QueuedInputBody } from "@codant/api/session-queue-protocol";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import type { TuiDaemonClient } from "./connection.js";
import type { TuiInputQueue } from "./connection-input-queue.js";
import type { SubmissionFeedback } from "./daemon-types.js";
import { checkOutboxOriginal } from "./queue-outbox.js";
import type { QueueOutbox } from "./queue-outbox.js";
import { asciiSubmissionDetail } from "./daemon-submission.js";
import {
  releaseQueueUpload,
  restoreQueueDraft,
  type QueueRestoreOwner,
} from "./queue-draft-recovery.js";

type Receipt = Awaited<ReturnType<TuiInputQueue["client"]["input"]>>;
type Command = Parameters<TuiInputQueue["client"]["input"]>[0]["command"];
export interface QueueEditSelection {
  readonly input: Receipt["input"];
  readonly queueVersion: number;
}
export type QueueDelivery =
  | { readonly mode: "queue"; current?(): boolean }
  | {
      readonly mode: "interrupt-send" | "steer";
      readonly target: NonNullable<Receipt["input"]["target"]>;
      current(): boolean;
    };
export interface QueueDraftSummary {
  readonly inputId: string;
  readonly operationId: string;
  readonly submissionId: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly instanceId: string;
  readonly workspaceRoot?: string;
  readonly mode: QueueDelivery["mode"];
  readonly target?: NonNullable<Receipt["input"]["target"]>;
  readonly editPermissionCeiling?: NonNullable<QueuedInputBody["permissionCeiling"]>;
  readonly preview: string;
  readonly phase:
    "saving" | "saved" | "sending" | "accepted" | "refused" | "unconfirmed" | "transferred";
  readonly localSaved: boolean;
  /** This live client observed local save failure before any upload could start. */
  readonly locallyUnsent?: true;
  /** The original input was not committed, but its verified upload still needs closing. */
  readonly pendingUploadClose?: true;
  /** Closing succeeded, but persisting the original refusal did not confirm. */
  readonly refusalWriteUnconfirmed?: true;
  readonly reason?: string;
  readonly asciiReason?: string;
  readonly receipt?: Receipt;
}
export interface QueueDraft {
  envelope: ClientOutboxEnvelope | undefined;
  persistence: ReturnType<QueueOutbox["create"]> | undefined;
  ready: Promise<void>;
  summary: QueueDraftSummary;
  readonly instanceId: string;
  body: QueuedInputBody | undefined;
  readonly bytes: number;
  readonly originalOwner: QueueSubmitOwner;
  readonly ownerEpoch: number;
  saveFailed: boolean;
  restoreFenced: boolean;
  closeFenced: boolean;
  attemptStarted: boolean;
  notSent: Promise<void> | undefined;
  pendingRejection: SessionQueueClientError | undefined;
  refusalWriteStarted: boolean;
  closing: Promise<void> | undefined;
  readonly edit?: QueueEditSelection;
  readonly delivery: Pick<Command, "mode"> & {
    readonly target?: NonNullable<Receipt["input"]["target"]>;
  };
  feedback: ((value: SubmissionFeedback) => void) | undefined;
  accepted: (() => void) | undefined;
}
export interface QueueSubmitOwner {
  readonly client: TuiDaemonClient;
  readonly pair: TuiInputQueue;
  readonly sessionId: string;
  readonly permissionMode: string;
  readonly workspaceRoot?: string;
  current(): boolean;
}

/** Bounded original drafts; serializes upload/commit only, never waits for or schedules a Task. */
export class TuiQueueSubmissions {
  readonly #drafts = new Map<string, QueueDraft>();
  #transmitting: Promise<void> = Promise.resolve();
  #epoch = 0;
  readonly #writes = new Set<Promise<void>>();
  readonly #checking = new Set<string>();
  #stopping = false;
  #closing: Promise<void> | undefined;

  constructor(private readonly outbox: QueueOutbox = new SqliteOutbox()) {}

  savedDrafts(sessionId?: string) {
    return this.outbox.list(sessionId);
  }
  readSaved(operationId: string) {
    return this.outbox.read(operationId);
  }
  /** Fence this client's original sender before a durable original is checked or sealed. */
  fenceOriginal(operationId: string, sessionId: string, instanceId: string): void {
    if (this.#checking.has(operationId))
      throw new Error("原操作查回仍在进行；原稿保留，请等待结果。");
    const draft = this.#drafts.get(operationId);
    if (draft === undefined) return;
    if (
      this.#stopping ||
      draft.summary.sessionId !== sessionId ||
      draft.instanceId !== instanceId ||
      !draft.summary.localSaved ||
      draft.closing !== undefined ||
      (draft.refusalWriteStarted && draft.summary.phase !== "refused") ||
      draft.summary.phase === "accepted" ||
      draft.summary.phase === "transferred"
    )
      throw new Error("原发送仍在收束或现场不符；原稿保留。");
    draft.restoreFenced = true;
  }
  confirmSaved(operationId: string, receipt: Receipt) {
    return this.outbox.confirm(operationId, receipt);
  }
  async discardRefused(operationId: string): Promise<void> {
    const draft = this.#drafts.get(operationId);
    if (draft !== undefined && draft.summary.phase !== "refused")
      throw new Error("原输入尚未明确拒绝，未丢弃本地副本。");
    await this.outbox.discardRefused(operationId);
    this.#drafts.delete(operationId);
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#stopping = true;
    this.invalidate();
    const candidates = [...this.#drafts.values()].filter(
      (draft) => !draft.attemptStarted && draft.body !== undefined,
    );
    // Fence synchronously, including senders suspended in claim/list or waiting behind another.
    for (const draft of candidates) draft.closeFenced = true;
    const writes = new Set(this.#writes);
    for (const draft of candidates) writes.delete(draft.ready);
    let timedOut = false;
    const finish = (async () => {
      const results = await Promise.allSettled([
        ...writes,
        ...candidates.map(async (draft) => {
          await draft.ready;
          if (!timedOut && draft.body !== undefined) await this.#recordNotSent(draft);
        }),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (!timedOut) {
        try {
          await this.outbox.close();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0)
        throw new AggregateError(failures, "本地原稿保存、未发送记录或关闭未确认；请勿自动重发。");
    })();
    this.#closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          finish,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              try {
                void this.outbox.close(0).catch(() => undefined);
              } catch {
                // The original write or close remains unconfirmed.
              }
              reject(
                new Error("本地原稿保存或关闭超过30秒，状态未确认；请检查原稿，不要自动重发。"),
              );
            }, 30_000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    void this.#closing.catch(() => undefined);
    return this.#closing;
  }

  invalidate(): void {
    this.#epoch += 1;
  }

  list(): readonly QueueDraftSummary[] {
    return [...this.#drafts.values()].map((draft) => draft.summary);
  }

  isChecking(operationId: string): boolean {
    return this.#checking.has(operationId);
  }

  original(operationId: string): Readonly<QueuedInputBody> | undefined {
    return this.#drafts.get(operationId)?.body;
  }

  hasOriginals(): boolean {
    for (const draft of this.#drafts.values())
      if (draft.body !== undefined && !draft.summary.localSaved) return true;
    return false;
  }

  /** Transfer only a refused or provably unsent packet after the editor accepts it. */
  restore(
    operationId: string,
    owner: QueueRestoreOwner,
    install: (
      body: QueuedInputBody,
      edit: QueueEditSelection | undefined,
      delivery: QueueDelivery,
    ) => void,
  ): void {
    restoreQueueDraft(operationId, owner, install, {
      drafts: this.#drafts,
      epoch: () => this.#epoch,
    });
  }

  /** Explicitly release only the verified upload of a definitely unsent or rejected commit. */
  releaseUpload(
    operationId: string,
    owner: QueueRestoreOwner & { readonly permissionMode: string },
  ): Promise<void> {
    return releaseQueueUpload(operationId, owner, {
      drafts: this.#drafts,
      checking: this.#checking,
      epoch: () => this.#epoch,
      stopping: () => this.#stopping,
      readOriginal: (id) => this.outbox.read(id),
      notify: (draft) => this.#notify(draft),
    });
  }

  submit(
    owner: QueueSubmitOwner,
    raw: QueuedInputBody,
    feedback: (value: SubmissionFeedback) => void,
    accepted: () => void,
    delivery: QueueDelivery = { mode: "queue" },
    edit?: QueueEditSelection,
    reserved?: ReservedSubmission,
  ): Promise<void> {
    if (this.#stopping) throw new Error("客户端保稿正在关闭，新稿未转交。");
    if (
      reserved &&
      (!reserved.current() ||
        raw.intent === "parallel" ||
        raw.operation !== undefined ||
        edit !== undefined ||
        delivery.mode === "steer")
    )
      throw new Error("宿主授权不能改投恢复、编辑或指导输入。");
    const epoch = this.#epoch,
      originalOwner = owner;
    if (edit !== undefined)
      edit = Object.freeze({
        input: Object.freeze(queuedInputSnapshotSchema.parse(edit.input)),
        queueVersion: edit.queueVersion,
      });
    if (edit?.input.target !== undefined) Object.freeze(edit.input.target);
    const chosen =
      edit !== undefined
        ? { mode: edit.input.mode, ...(edit.input.target ? { target: edit.input.target } : {}) }
        : delivery.mode === "queue"
          ? { mode: "queue" as const }
          : {
              mode: delivery.mode,
              target: Object.freeze(sessionActivityIdentitySchema.parse(delivery.target)),
            };
    const deliveryCurrent =
      delivery.mode === "queue" ? (delivery.current ?? (() => true)) : delivery.current;
    owner = {
      ...originalOwner,
      current: () =>
        this.#epoch === epoch &&
        originalOwner.current() &&
        deliveryCurrent() &&
        (reserved?.current() ?? true),
    };
    if (!owner.current() || !owner.pair.client.interactive || owner.client.instanceId === undefined)
      throw new Error("原交互连接或会话未就绪，原稿未转交。");
    const body = queuedInputBodySchema.parse({
      ...raw,
      permissionCeiling: raw.permissionCeiling ?? owner.permissionMode,
    });
    if (edit !== undefined && edit.input.sessionId !== owner.sessionId)
      throw new Error("编辑原输入属于另一会话。");
    if (chosen.target !== undefined && chosen.target.sessionId !== owner.sessionId)
      throw new Error("所选活动属于另一会话，原稿保留。");
    if (chosen.mode === "steer" && (body.intent !== "message" || body.operation !== undefined))
      throw new Error("指导当前任务只接受普通消息，不能并行委派或初始化；原稿保留。");
    const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
    for (const [id, draft] of this.#drafts)
      if (draft.body === undefined && this.#drafts.size >= 32) this.#drafts.delete(id);
    const retained = [...this.#drafts.values()].reduce(
      (sum, draft) => sum + (draft.body === undefined ? 0 : draft.bytes),
      0,
    );
    if (this.#drafts.size >= 32 || retained + bytes > 64 * 1024 * 1024)
      throw new Error("原稿保留已达32份或64MiB，请先处理原操作；新稿未转交。");
    for (const image of body.images ?? []) Object.freeze(image);
    for (const file of body.files ?? []) Object.freeze(file);
    if (body.images !== undefined) Object.freeze(body.images);
    if (body.files !== undefined) Object.freeze(body.files);
    if (body.operation !== undefined) Object.freeze(body.operation);
    Object.freeze(body);
    const inputId = edit?.input.inputId ?? randomUUID(),
      operationId = randomUUID(),
      submissionId = reserved?.submissionId ?? randomUUID();
    const envelope: ClientOutboxEnvelope = {
      version: 1,
      inputId,
      operationId,
      submissionId,
      sessionId: owner.sessionId,
      instanceId: owner.client.instanceId,
      revision: (edit?.input.revision ?? 0) + 1,
      body,
      ...(owner.workspaceRoot === undefined ? {} : { workspaceRoot: owner.workspaceRoot }),
      ...chosen,
      ...(edit === undefined ? {} : { edit }),
      createdAt: Math.floor(Date.now() / 1000),
    };
    const draft: QueueDraft = {
      envelope,
      persistence: undefined,
      ready: Promise.resolve(),
      summary: Object.freeze({
        inputId,
        operationId,
        submissionId,
        revision: (edit?.input.revision ?? 0) + 1,
        sessionId: owner.sessionId,
        instanceId: owner.client.instanceId,
        ...(owner.workspaceRoot === undefined ? {} : { workspaceRoot: owner.workspaceRoot }),
        ...chosen,
        ...(edit === undefined ? {} : { editPermissionCeiling: edit.input.permissionCeiling }),
        preview: Buffer.from(body.text.slice(0, 200), "utf16le").toString("utf16le"),
        phase: "saving",
        localSaved: false,
      }),
      instanceId: owner.client.instanceId,
      body,
      bytes,
      originalOwner,
      ownerEpoch: epoch,
      saveFailed: false,
      restoreFenced: false,
      closeFenced: false,
      attemptStarted: false,
      notSent: undefined,
      pendingRejection: undefined,
      refusalWriteStarted: false,
      closing: undefined,
      ...(edit === undefined ? {} : { edit }),
      delivery: Object.freeze(chosen),
      feedback: (value) => {
        if (owner.current() || value.phase === "saved") feedback(value);
      },
      accepted: () => {
        if (owner.current()) accepted();
      },
    };
    this.#drafts.set(draft.summary.operationId, draft);
    let creationFailed = false;
    try {
      draft.persistence = this.outbox.create(envelope);
      draft.ready = draft.persistence.ready.then(
        () => {
          draft.summary = Object.freeze({ ...draft.summary, phase: "saved", localSaved: true });
          this.#notify(draft);
        },
        (error: unknown) => {
          draft.saveFailed = true;
          draft.summary = Object.freeze({
            ...draft.summary,
            phase: "unconfirmed",
            locallyUnsent: true,
            reason: "本地保存未确认；完整原稿仍在客户端内存，退出可能丢失。",
            asciiReason:
              "Local saving is unconfirmed. The full draft is still in memory and may be lost on exit.",
          });
          this.#notify(draft);
          throw error;
        },
      );
    } catch (error) {
      if (error instanceof SqliteOutboxRuntimeError) {
        this.#drafts.delete(operationId);
        throw error;
      }
      creationFailed = true;
      draft.ready = Promise.reject(error);
    }
    this.#writes.add(draft.ready);
    void draft.ready.finally(() => this.#writes.delete(draft.ready)).catch(() => undefined);
    const action = this.#transmitting.then(() => this.#send(owner, draft));
    this.#transmitting = action.catch(() => undefined); // Each original caller observes its result.
    this.#notify(draft);
    if (creationFailed) {
      draft.saveFailed = true;
      draft.summary = Object.freeze({
        ...draft.summary,
        phase: "unconfirmed",
        locallyUnsent: true,
        reason: "本地保存未确认；完整原稿仍在客户端内存，退出可能丢失。",
        asciiReason:
          "Local saving is unconfirmed. The full draft is still in memory and may be lost on exit.",
      });
      this.#notify(draft);
    }
    return action;
  }

  /** Keep the one original write even when its outcome is unknown; never retry it on close. */
  #recordNotSent(draft: QueueDraft): Promise<void> {
    if (draft.notSent === undefined)
      draft.notSent = Promise.resolve().then(() => {
        if (draft.attemptStarted || !draft.summary.localSaved || draft.persistence === undefined)
          throw new Error("原稿未确认保存或已开始发送记录，不能标记为未发送。");
        return draft.persistence.notSent();
      });
    return draft.notSent;
  }

  #notify(draft: QueueDraft): void {
    const value = draft.summary;
    if (value.phase === "transferred") return;
    const feedback = draft.feedback,
      accepted = draft.accepted;
    if (value.phase === "accepted") draft.feedback = draft.accepted = undefined;
    feedback?.({
      phase: value.phase,
      instanceId: value.instanceId,
      sessionId: value.sessionId,
      inputId: value.inputId,
      operationId: value.operationId,
      submissionId: value.submissionId,
      localSaved: value.localSaved,
      ...(value.pendingUploadClose === undefined ? {} : { pendingUploadClose: true as const }),
      ...(value.refusalWriteUnconfirmed === undefined
        ? {}
        : { refusalWriteUnconfirmed: true as const }),
      ...(value.reason === undefined ? {} : { reason: value.reason }),
      ...(value.asciiReason === undefined ? {} : { asciiReason: value.asciiReason }),
      ...(value.receipt === undefined ? {} : { queueReceipt: value.receipt }),
    });
    if (value.phase === "accepted") accepted?.();
  }

  async #send(owner: QueueSubmitOwner, draft: QueueDraft): Promise<void> {
    if (draft.restoreFenced || draft.closeFenced) return;
    let body = draft.body;
    const envelope = draft.envelope;
    if (body === undefined || envelope === undefined) return;
    let rejection: SessionQueueClientError | undefined;
    let recordedAttempt: ReturnType<typeof attemptFor> | undefined;
    try {
      await draft.ready;
      if (draft.restoreFenced || draft.closeFenced) return;
      if (!owner.current()) throw new Error("原连接或会话已变化；未自动改投新现场。");
      draft.summary = Object.freeze({ ...draft.summary, phase: "sending" });
      this.#notify(draft);
      if (draft.restoreFenced || draft.closeFenced) return;
      if (!owner.current()) throw new Error("申请控制前原现场已变化，输入未提交。");
      await owner.pair.client.claim({
        sessionId: owner.sessionId,
        permissionCeiling: sessionClaimInputControlParamsSchema.shape.permissionCeiling.parse(
          owner.permissionMode,
        ),
      });
      if (draft.restoreFenced || draft.closeFenced) return;
      if (!owner.current()) throw new Error("申请控制后原现场已变化，输入未提交。");
      // Only this upload's first attempt freezes the current queue version, after prior transfers.
      const queueVersion =
        draft.edit?.queueVersion ??
        (await owner.pair.client.list({ sessionId: owner.sessionId, limit: 1 })).queueVersion;
      if (draft.restoreFenced || draft.closeFenced) return;
      if (!owner.current()) throw new Error("读取队列后原现场已变化，输入未提交。");
      const { inputId, operationId, submissionId } = draft.summary;
      const target: ClientOutboxTarget = draft.edit
        ? {
            kind: "edit",
            sessionId: owner.sessionId,
            inputId,
            operationId,
            submissionId,
            expectedRevision: draft.edit.input.revision,
            expectedQueueVersion: queueVersion,
          }
        : {
            kind: "submit",
            command: {
              sessionId: owner.sessionId,
              inputId,
              operationId,
              submissionId,
              expectedQueueVersion: queueVersion,
              revision: 1,
              ...(draft.delivery.mode === "queue"
                ? { mode: "queue" }
                : {
                    mode: draft.delivery.mode,
                    target: sessionActivityIdentitySchema.parse(draft.delivery.target),
                  }),
            },
          };
      const attempt = attemptFor(envelope, target, body);
      if (!draft.persistence) throw new Error("本地保稿尚未建立。");
      draft.attemptStarted = true;
      await draft.persistence.attempted(target, body);
      recordedAttempt = attempt;
      if (draft.restoreFenced || draft.closeFenced) return;
      if (!owner.current()) throw new Error("记录发送后原现场已变化，未开始上传。");
      let received: Receipt;
      try {
        received = await owner.pair.body.send(target, body);
      } catch (error) {
        if (
          error instanceof SessionQueueClientError &&
          error.kind !== "unknown" &&
          error.identity.sessionId === owner.sessionId &&
          error.identity.inputId === inputId &&
          error.identity.operationId === operationId
        )
          rejection = error;
        throw error;
      }
      if (draft.restoreFenced || draft.closeFenced) return;
      const receipt = verifyOutboxReceipt(envelope, attempt, received);
      // The original row can disappear before its local confirmation resolves.
      draft.summary = Object.freeze({
        ...draft.summary,
        phase: "accepted",
        receipt,
        localSaved: false,
      });
      try {
        await draft.persistence.confirmed(receipt);
        draft.body = undefined;
        draft.envelope = undefined;
      } catch {
        draft.summary = Object.freeze({
          ...draft.summary,
          localSaved: false,
          reason: "后台回执已确认；本地保稿回收未确认，完整原稿暂留内存，请查原操作，不要重发。",
          asciiReason:
            "The daemon receipt is confirmed. Local draft cleanup is unconfirmed, and the full draft remains in memory. Look up the original operation before taking further action.",
        });
      }
    } catch (error) {
      if (draft.restoreFenced || draft.closeFenced) return;
      let refused = false;
      let reason =
        (draft.summary.localSaved ? "本地原稿已保存。" : "本地保存未确认，原稿仍在客户端内存。") +
        (error instanceof Error ? error.message : "原输入结果未确认，未自动重发。");
      let asciiReason = draft.summary.localSaved
        ? "The original draft is saved locally."
        : "Local saving is unconfirmed. The original draft is still in memory.";
      if (rejection?.kind === "not_sent") {
        asciiReason += " The input was not sent. Keep the original draft and operation ID.";
      } else if (rejection?.kind === "rejected") {
        asciiReason += rejection.unconfirmedOrder
          ? " An input in the affected queue has an unconfirmed outcome. The original queue state was retained."
          : " The daemon rejected this input without recording it.";
      } else if (error instanceof Error && !(error instanceof SessionQueueClientError)) {
        asciiReason += " Details: " + asciiSubmissionDetail(error.message);
      }
      if (rejection !== undefined && draft.persistence && draft.summary.localSaved) {
        const upload = rejection.upload,
          original = draft.summary;
        const identityMatches =
          upload !== undefined &&
          upload.sessionId === original.sessionId &&
          upload.inputId === original.inputId &&
          upload.operationId === original.operationId &&
          upload.submissionId === original.submissionId &&
          upload.transferId === original.operationId;
        const opened =
          identityMatches &&
          upload.state === "opened" &&
          recordedAttempt !== undefined &&
          upload.bytes === recordedAttempt.contentBytes &&
          upload.sha256 === recordedAttempt.contentSha256 &&
          Number.isSafeInteger(upload.offset) &&
          upload.offset >= 0 &&
          upload.offset <= upload.bytes;
        if (opened) {
          draft.pendingRejection = rejection;
          reason += " 原上传需由用户明确关闭后才能恢复；本地保稿状态仍为未知。";
        } else if (
          identityMatches &&
          upload.state === "not_opened" &&
          rejection.kind === "not_sent"
        ) {
          try {
            await draft.persistence.refused(rejection);
            refused = true;
          } catch {
            reason += " 本地未发送状态未确认，原稿保留。";
            asciiReason += " The local record that the input was not sent is unconfirmed.";
          }
        } else {
          reason += " 原上传打开状态未确认，不能视为已关闭；原稿保留。";
          asciiReason +=
            " The original upload could not be confirmed closed. The draft is retained.";
        }
      } else if (draft.persistence && draft.summary.localSaved && !draft.attemptStarted) {
        try {
          await this.#recordNotSent(draft);
          refused = true;
        } catch {
          reason += " 本地未发送状态未确认，原稿保留。";
          asciiReason += " The local record that the input was not sent is unconfirmed.";
        }
      }
      draft.summary = Object.freeze({
        ...draft.summary,
        phase: refused ? "refused" : "unconfirmed",
        ...(draft.pendingRejection === undefined ? {} : { pendingUploadClose: true as const }),
        reason,
        asciiReason,
      });
    }
    body = undefined;
    this.#notify(draft);
  }

  /** Explicit recovery reads only the original operation; an absent receipt never permits resend. */
  async check(
    client: TuiDaemonClient,
    sessionId: string,
    operationId: string,
    current: () => boolean,
  ): Promise<string | undefined> {
    return (await this.#checkOriginal(client, operationId, current, sessionId)).notice;
  }

  /** The selected local original, rather than the current chat, supplies the session identity. */
  async checkOriginal(
    client: TuiDaemonClient,
    operationId: string,
    current: () => boolean,
  ): Promise<{ sessionId: string; notice?: string; body?: QueuedInputBody }> {
    return this.#checkOriginal(client, operationId, current);
  }

  async #checkOriginal(
    client: TuiDaemonClient,
    operationId: string,
    current: () => boolean,
    expectedSession?: string,
  ): Promise<{ sessionId: string; notice?: string; body?: QueuedInputBody }> {
    if (this.#checking.has(operationId)) throw new Error("原操作查回仍在进行，请等待原结果。");
    this.#checking.add(operationId);
    try {
      const draft = this.#drafts.get(operationId);
      const active = (): boolean => !this.#stopping && current();
      if (
        !active() ||
        (draft && expectedSession !== undefined && draft.summary.sessionId !== expectedSession)
      )
        throw new Error("原稿不属于当前会话现场。");
      if (draft?.pendingRejection !== undefined || draft?.closing !== undefined)
        throw new Error(
          draft?.refusalWriteStarted
            ? "原拒绝事实落盘未确认；原稿保留，不自动重试。"
            : `本次输入未受理；使用 /queue restore ${operationId} 先关闭原上传再恢复，且不会自动发送。`,
        );
      if (draft && ["saving", "saved", "sending"].includes(draft.summary.phase))
        throw new Error("原正文传输仍在进行，请等待原结果，未解除其正文所有权。");
      const original = await this.outbox.read(operationId);
      if (!active()) throw new Error("读取原稿后当前现场已变化，原稿未改变。");
      if (original === null) {
        if (draft?.summary.phase === "accepted" && draft.summary.receipt) {
          draft.body = undefined;
          draft.envelope = undefined;
          draft.summary = Object.freeze({ ...draft.summary, localSaved: false });
          return {
            sessionId: draft.summary.sessionId,
            notice: "后台原操作已确认；本地临时副本已不存在，未重复发送。",
          };
        }
        throw new Error("没有该本地临时副本；请查后台队列或会话历史，不据此重发。");
      }
      const sessionId = original.envelope.sessionId;
      if (
        (expectedSession !== undefined && expectedSession !== sessionId) ||
        (draft !== undefined && draft.summary.sessionId !== sessionId)
      )
        throw new Error("原稿不属于当前会话现场。");
      const fingerprint = outboxOriginalFingerprint(original);
      const { receipt, retired } = await checkOutboxOriginal(
        this.outbox,
        client,
        sessionId,
        operationId,
        active,
        () => {
          // A dispatched cleanup may finish before its reply reaches this client.
          if (draft?.body !== undefined && this.#drafts.get(operationId) === draft)
            draft.summary = Object.freeze({ ...draft.summary, localSaved: false });
        },
        fingerprint,
      );
      if (draft) {
        draft.summary = Object.freeze({
          ...draft.summary,
          phase: "accepted",
          receipt,
          ...(retired
            ? { reason: "后台原操作已确认，本地临时副本已清理。" }
            : {
                localSaved: false,
                reason:
                  draft.body === undefined
                    ? "后台原操作已确认；本地副本是否保留未确认，请勿重发。"
                    : "后台原操作已确认；本地副本是否保留未确认，完整原稿暂留内存，请勿重发。",
              }),
        });
        if (retired) {
          draft.body = undefined;
          draft.envelope = undefined;
        }
        // Explicit lookup has its own scene-bound presentation; never revive an old handoff.
        draft.feedback = draft.accepted = undefined;
      }
      return {
        sessionId,
        body: original.envelope.body,
        ...(retired ? {} : { notice: "后台原操作已确认；本地副本是否保留未确认，请勿重发。" }),
      };
    } finally {
      this.#checking.delete(operationId);
    }
  }
}
