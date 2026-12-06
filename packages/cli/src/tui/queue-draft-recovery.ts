import {
  attemptFor,
  outboxOriginalFingerprint,
  verifyOutboxReceipt,
} from "@codant/api/sqlite-outbox";
import {
  sessionClaimInputControlParamsSchema,
  sessionQueueUploadRecoveryResponseSchema,
} from "@codant/api/session-queue-protocol";
import type { QueuedInputBody } from "@codant/api/session-queue-protocol";
import type { TuiInputQueue } from "./connection-input-queue.js";
import type { QueueOutbox } from "./queue-outbox.js";
import type { QueueDraft, QueueDelivery, QueueEditSelection } from "./queue-submissions.js";

export interface QueueRestoreOwner {
  readonly pair: TuiInputQueue;
  readonly sessionId: string;
  readonly instanceId: string | undefined;
  current(): boolean;
}

export class QueueDraftRecoveryError extends Error {
  constructor(
    message: string,
    readonly asciiMessage: string,
  ) {
    super(message);
  }
}

interface QueueRecoveryState {
  readonly drafts: ReadonlyMap<string, QueueDraft>;
  readonly checking: ReadonlySet<string>;
  readonly epoch: () => number;
  readonly stopping: () => boolean;
  readonly readOriginal: QueueOutbox["read"];
  readonly notify: (draft: QueueDraft) => void;
}

function ownsRestore(draft: QueueDraft, owner: QueueRestoreOwner, epoch: () => number): boolean {
  return (
    owner.current() &&
    draft.summary.sessionId === owner.sessionId &&
    draft.instanceId === owner.instanceId &&
    (!(draft.saveFailed || draft.pendingRejection !== undefined) ||
      (draft.ownerEpoch === epoch() &&
        draft.originalOwner.current() &&
        draft.originalOwner.client.connected &&
        draft.originalOwner.client.inputQueue === draft.originalOwner.pair &&
        draft.originalOwner.pair === owner.pair &&
        draft.originalOwner.client.instanceId === owner.instanceId))
  );
}

/** Transfer only a refused or provably unsent packet after the editor accepts it. */
export function restoreQueueDraft(
  operationId: string,
  owner: QueueRestoreOwner,
  install: (
    body: QueuedInputBody,
    edit: QueueEditSelection | undefined,
    delivery: QueueDelivery,
  ) => void,
  { drafts, epoch }: Pick<QueueRecoveryState, "drafts" | "epoch">,
): void {
  const draft = drafts.get(operationId),
    body = draft?.body;
  if (
    draft === undefined ||
    (draft.summary.phase !== "refused" && !draft.saveFailed) ||
    body === undefined ||
    !draft.restoreFenced ||
    draft.pendingRejection !== undefined ||
    draft.closing !== undefined ||
    !ownsRestore(draft, owner, epoch)
  )
    throw new QueueDraftRecoveryError(
      "原稿并未确认拒绝或不属于原会话实例；未知输入只能查回原操作。",
      "The refusal or original session is unconfirmed. Look up the original receipt for an input with an unknown outcome.",
    );
  const delivery: QueueDelivery =
    draft.delivery.mode === "queue"
      ? { mode: "queue" }
      : draft.delivery.target === undefined
        ? (() => {
            throw new QueueDraftRecoveryError(
              "原稿发送目标未确认，未恢复。",
              "The original target is unconfirmed. The draft was not restored.",
            );
          })()
        : {
            mode: draft.delivery.mode,
            target: draft.delivery.target,
            current: () => owner.current(),
          };
  install(body, draft.edit, delivery);
  draft.body = undefined;
  draft.envelope = undefined;
  draft.feedback = draft.accepted = undefined;
  draft.summary = Object.freeze({
    ...draft.summary,
    phase: "transferred",
    reason: "完整原稿已交给新输入框，尚未发送。",
  });
}

/** Explicitly release only the verified upload of a definitely unsent or rejected commit. */
export function releaseQueueUpload(
  operationId: string,
  owner: QueueRestoreOwner & {
    readonly permissionMode: string;
  },
  { drafts, checking, stopping, epoch, readOriginal, notify }: QueueRecoveryState,
): Promise<void> {
  if (stopping())
    throw new QueueDraftRecoveryError(
      "客户端保稿正在关闭，新稿未转交。",
      "The local draft store is closing. The editor did not receive the draft.",
    );
  const draft = drafts.get(operationId);
  if (
    draft === undefined ||
    (draft.summary.phase !== "refused" &&
      !draft.saveFailed &&
      !(draft.summary.phase === "unconfirmed" && draft.pendingRejection !== undefined)) ||
    !ownsRestore(draft, owner, epoch)
  )
    return Promise.reject(
      new QueueDraftRecoveryError(
        "仅可在原连接、会话和实例恢复明确拒绝或确认未上传的内存原稿。",
        "Restore an in-memory draft on its original connection, session, and daemon instance after refusal or after confirming that no upload started.",
      ),
    );
  if (checking.has(operationId))
    return Promise.reject(
      new QueueDraftRecoveryError(
        "原操作查回仍在进行；原稿保留。",
        "The original receipt lookup is still running. The draft is retained.",
      ),
    );
  // Synchronously retire any pending sender before yielding to editor installation.
  draft.restoreFenced = true;
  if (draft.closing) return draft.closing;
  const rejection = draft.pendingRejection;
  if (rejection === undefined) return Promise.resolve();
  if (draft.refusalWriteStarted)
    return Promise.reject(
      new QueueDraftRecoveryError(
        "原拒绝事实落盘状态未确认；原稿保留，不自动重试。",
        "Saving the original refusal is unconfirmed. The draft is retained. There is no automatic retry.",
      ),
    );
  const current = (): boolean =>
    !stopping() &&
    draft.summary.phase === "unconfirmed" &&
    draft.pendingRejection === rejection &&
    draft.body !== undefined &&
    ownsRestore(draft, owner, epoch);
  let recorded = false;
  let refusalConfirmed = false;
  const closing = Promise.resolve()
    .then(async () => {
      if (!current())
        throw new QueueDraftRecoveryError(
          "核对前原现场已变化，原稿保留。",
          "The original context changed before verification. The draft is retained.",
        );
      const persistence = draft.persistence;
      const recover = owner.pair.client.recoverUpload;
      const instanceId = owner.instanceId;
      if (persistence?.refusedExact === undefined || recover === undefined || !instanceId)
        throw new QueueDraftRecoveryError(
          "当前客户端或 daemon 不支持安全核对原上传；原稿保留。",
          "The client or daemon does not support verifying the original upload. The draft is retained.",
        );
      // Another client may retire or replace the row during the asynchronous check.
      draft.summary = Object.freeze({ ...draft.summary, localSaved: false });
      const saved = await readOriginal(operationId);
      if (!current())
        throw new QueueDraftRecoveryError(
          "读取原稿后现场已变化，原稿保留。",
          "The original context changed after reading the draft. The draft is retained.",
        );
      const envelope = draft.envelope;
      const body = draft.body;
      const attempt = saved?.attempt;
      if (
        saved === null ||
        saved.status !== "unknown" ||
        saved.recordedPhase !== "attempted" ||
        envelope === undefined ||
        body === undefined ||
        attempt === undefined
      )
        throw new QueueDraftRecoveryError(
          "原发送事实未确认；原稿保留。",
          "The original submission is unconfirmed. The draft is retained.",
        );
      const expected = attemptFor(envelope, attempt.target, body);
      const fingerprint = outboxOriginalFingerprint(saved);
      if (
        fingerprint !==
        outboxOriginalFingerprint({
          status: "unknown",
          recordedPhase: "attempted",
          envelope,
          attempt: expected,
        })
      )
        throw new QueueDraftRecoveryError(
          "原保稿或发送事实已变化；原稿保留。",
          "The original draft or submission record changed. The draft is retained.",
        );
      const upload = rejection.upload;
      if (
        upload?.state !== "opened" ||
        upload.sessionId !== envelope.sessionId ||
        upload.inputId !== envelope.inputId ||
        upload.operationId !== envelope.operationId ||
        upload.submissionId !== envelope.submissionId ||
        upload.transferId !== envelope.operationId ||
        upload.bytes !== attempt.contentBytes ||
        upload.sha256 !== attempt.contentSha256 ||
        !Number.isSafeInteger(upload.offset) ||
        upload.offset < 0 ||
        upload.offset > upload.bytes
      )
        throw new QueueDraftRecoveryError(
          "原上传身份或正文未确认；原稿保留。",
          "The original upload or its content is unconfirmed. The draft is retained.",
        );
      await owner.pair.client.claim({
        sessionId: owner.sessionId,
        permissionCeiling: sessionClaimInputControlParamsSchema.shape.permissionCeiling.parse(
          owner.permissionMode,
        ),
      });
      if (!current())
        throw new QueueDraftRecoveryError(
          "申请控制后原现场已变化，原稿保留。",
          "The original context changed after claiming input control. The draft is retained.",
        );
      const result = sessionQueueUploadRecoveryResponseSchema.parse(
        await recover.call(owner.pair.client, {
          instanceId,
          target: attempt.target,
          bytes: attempt.contentBytes,
          sha256: attempt.contentSha256,
        }),
      );
      if (!current())
        throw new QueueDraftRecoveryError(
          "原上传核对后现场已变化，请明确重试同原ID。",
          "The original context changed after checking the upload. Use the original operation ID to retry explicitly.",
        );
      if (
        result.instanceId !== instanceId ||
        result.bytes !== attempt.contentBytes ||
        result.sha256 !== attempt.contentSha256 ||
        JSON.stringify(result.target) !== JSON.stringify(attempt.target)
      )
        throw new QueueDraftRecoveryError(
          "原上传核对回执身份不符；原稿保留。",
          "The upload verification receipt does not match the original operation. The draft is retained.",
        );
      if (result.status === "recorded") {
        const receipt = verifyOutboxReceipt(envelope, attempt, result.receipt);
        recorded = true;
        draft.pendingRejection = undefined;
        // The original editor was already handed off; never replay its callbacks.
        draft.feedback = draft.accepted = undefined;
        const { pendingUploadClose, reason, ...summary } = draft.summary;
        void pendingUploadClose;
        void reason;
        const message = `原输入已有后台受理回执；未恢复或重发。请用 /queue check ${operationId} 查原操作。`;
        draft.summary = Object.freeze({
          ...summary,
          phase: "accepted",
          receipt,
          localSaved: false,
        });
        throw new QueueDraftRecoveryError(
          message,
          `The daemon already accepted the original input. It was not restored or resent. Use /queue check ${operationId} to look up the original receipt.`,
        );
      }
      if (draft.summary.pendingUploadClose !== true)
        throw new QueueDraftRecoveryError(
          "原上传待关闭状态已变化，拒绝事实未写入。",
          "The original upload state changed. The refusal was not recorded locally.",
        );
      draft.refusalWriteStarted = true;
      await persistence.refusedExact(rejection, fingerprint);
      refusalConfirmed = true;
      const sameScene = current();
      draft.pendingRejection = undefined;
      const { pendingUploadClose, ...summary } = draft.summary;
      void pendingUploadClose;
      draft.summary = Object.freeze({
        ...summary,
        phase: "refused",
        reason: "原上传封存及拒绝写入曾确认；原稿仍在内存，可恢复。",
        asciiReason:
          "The original upload was sealed and the refusal was saved. The draft is still in memory and can be restored.",
      });
      if (!sameScene)
        throw new QueueDraftRecoveryError(
          "原上传已封存，但现场已变化；原稿仍在内存，请先处理。",
          "The original upload was sealed, but the context changed. The draft is still in memory. Review it before continuing.",
        );
    })
    .catch((error: unknown) => {
      if (recorded) throw error;
      if (refusalConfirmed) {
        notify(draft);
        throw error;
      }
      if (draft.refusalWriteStarted) {
        const { pendingUploadClose, ...summary } = draft.summary;
        void pendingUploadClose;
        draft.summary = Object.freeze({
          ...summary,
          refusalWriteUnconfirmed: true,
          reason: "原拒绝事实落盘未确认；完整稿与原ID保留，不自动重试。",
          asciiReason:
            "Saving the original refusal is unconfirmed. The full draft and operation ID are retained. There is no automatic retry.",
        });
      } else {
        draft.summary = Object.freeze({
          ...draft.summary,
          reason: "原上传核对或封存未确认；完整稿与原ID保留，可再次明确核对。",
          asciiReason:
            "Verification or closure of the original upload is unconfirmed. The full draft and operation ID are retained. You can explicitly check the upload again.",
        });
      }
      notify(draft);
      throw error;
    })
    .finally(() => {
      if (draft.closing === closing) draft.closing = undefined;
    });
  draft.closing = closing;
  return closing;
}
