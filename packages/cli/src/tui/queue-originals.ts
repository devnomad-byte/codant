import { useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  INPUT_QUEUE_TEXT_BYTES,
  constrainPermissionMode,
  sessionClaimInputControlParamsSchema,
  type QueuedInputBody,
} from "@codant/api/session-queue-protocol";
import type { DaemonHook, TuiDaemonEvent } from "./daemon-types.js";
import { Composer } from "./composer.js";
import type { ImageDraft } from "./image-draft.js";
import type { QueueDelivery, QueueEditSelection } from "./queue-submissions.js";
import { QueueDraftRecoveryError } from "./queue-draft-recovery.js";
import type { InputQueueObserver } from "./input-queue-observer.js";
import { verifyOutboxReceipt } from "@codant/api/sqlite-outbox";
import { restoredDelivery, restoredLabel, useRestoredQueueMode } from "./restored-mode.js";
import { copyOwnerBusy, savedFingerprint, type QueueRebindPreview } from "./queue-outbox.js";
import {
  allReferences,
  assertWorkspaceIdentity,
  previewRepairReferences,
  repairReferences,
  resolveReferences,
  type WorkspaceIdentity,
} from "./queue-original-files.js";
import { fileMentionTokens } from "./file-mention-syntax.js";
import { handleQueueOriginalLookup, listQueueOriginals } from "./queue-original-lookup.js";
import { asciiSubmissionDetail } from "./daemon-submission.js";

export interface RestoredQueueDraft {
  readonly composer: Composer;
  readonly body: QueuedInputBody;
  readonly delivery: QueueDelivery;
  readonly operationId?: string;
  readonly edit?: QueueEditSelection;
  readonly copied?: true;
  readonly fileValidation?: {
    readonly allowAbsolute: boolean;
    readonly identity: WorkspaceIdentity;
  };
  readonly workspaceRoot?: string;
  readonly sessionId: string;
  readonly instanceId: string | undefined;
  current(): boolean;
}

/** Restore a complete proven unsubmitted packet; no body is released until the new editor owns it. */
export function useQueueOriginals(
  daemon: DaemonHook,
  composerRef: RefObject<Composer>,
  images: ImageDraft,
  generation: RefObject<number>,
  report: (text: string, kind?: "user", operationId?: string) => void,
  ordinaryMessage: () => void,
  onDaemonEvent: (event: TuiDaemonEvent) => void,
  captureMessageScene: () => () => boolean,
  ascii = false,
) {
  const textFor = (zh: string, en: string): string => (ascii ? en : zh);
  const divider = textFor(" · ", " | ");
  const errorText = (error: unknown, zh: string, en: string): string => {
    if (!(error instanceof Error)) return textFor(zh, en);
    if (ascii && error instanceof QueueDraftRecoveryError) return error.asciiMessage;
    if (!ascii || /^[ -~]+$/.test(error.message)) return error.message;
    return `${en} Details: ${asciiSubmissionDetail(error.message)}`;
  };
  const [restored, setRestoredState] = useState<RestoredQueueDraft | undefined>(undefined);
  const restoredRef = useRef<RestoredQueueDraft | undefined>(undefined);
  const setRestored: Dispatch<SetStateAction<RestoredQueueDraft | undefined>> = (update) => {
    const next = typeof update === "function" ? update(restoredRef.current) : update;
    restoredRef.current = next;
    setRestoredState(next);
  };
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const fileMenu = useRef<
    { readonly owner: RestoredQueueDraft; readonly revision: number } | undefined
  >(undefined);
  const mode = useRestoredQueueMode({
    restored,
    setRestored,
    daemon,
    composerRef,
    images,
    generation,
    ordinaryMessage,
    report,
  });
  const pendingRebind = useRef<QueueRebindPreview | undefined>(undefined);
  const previewSerial = useRef(0);
  const lookup = {
    daemon,
    report,
    captureMessageScene,
    onDaemonEvent,
    ascii,
    textFor,
    errorText,
    divider,
  };
  const command = (text: string): boolean => {
    const match =
      /^\/queue\s+(drafts|show|check|restore|copy|restore-here|copy-edit|restore-edit|edit-original|discard|discard-refused)(?:\s+(\S+))?$/u.exec(
        text.trim(),
      );
    if (!match) return false;
    if (composerRef.current.text === text) {
      composerRef.current.clear();
      generation.current += 1;
    }
    const action = match[1],
      operationId = match[2];
    if (action !== "restore-here" && action !== "restore-edit") {
      pendingRebind.current = undefined;
      previewSerial.current++;
    }
    const serial = previewSerial.current;
    if (action === "drafts") {
      listQueueOriginals(lookup);
      return true;
    }
    if (action === "discard") {
      if (restored?.composer === composerRef.current) {
        fileMenu.current = undefined;
        setFileMenuOpen(false);
        composerRef.current.clear();
        images.reset();
        generation.current += 1;
        mode.close();
        setRestored(undefined);
        report("已放弃当前恢复/编辑稿；后台原输入历史未改。");
      }
      return true;
    }
    if (!operationId) {
      report(
        textFor(
          "请指定原操作ID；使用 /queue drafts 查看。",
          "Specify the original operation ID. Use /queue drafts to find it.",
        ),
      );
      return true;
    }
    if (handleQueueOriginalLookup(action, operationId, lookup)) return true;
    void (async () => {
      const originalScene = captureMessageScene();
      const originalPreview = pendingRebind.current;
      try {
        const observer = daemon.inputQueue.capture();
        if (!observer?.current)
          throw new Error(
            textFor(
              "请连接原daemon并恢复原会话后再查看稿件。",
              "Reconnect to the original daemon and resume the original session before opening this draft.",
            ),
          );
        const summary = daemon.durableInputs
          .list()
          .find((item) => item.operationId === operationId);
        const repairCopy = action === "copy-edit" || action === "restore-edit";
        const confirmCopy = action === "restore-here" || action === "restore-edit";
        const isCopy = action === "copy" || action === "restore-here" || repairCopy;
        const ownerBusy = () =>
          daemon.durableInputs.isChecking(operationId) ||
          copyOwnerBusy(
            daemon.durableInputs.list().find((item) => item.operationId === operationId),
          );
        if (isCopy && ownerBusy())
          throw new Error(
            textFor(
              "原客户端仍在保存、发送或收束该原稿；原稿保留，暂不能复制。",
              "The original client is still handling this draft. It has been retained and cannot be copied yet.",
            ),
          );
        const memory = daemon.durableInputs.original(operationId);
        const memoryFiles =
          memory !== undefined &&
          action !== "edit-original" &&
          !repairCopy &&
          (summary?.phase === "refused" || summary?.pendingUploadClose || summary?.locallyUnsent)
            ? allReferences(memory)
            : [];
        const memoryRoot = memory === undefined ? undefined : daemon.workspaceRoot?.();
        const sameMemoryRoot =
          summary?.workspaceRoot !== undefined &&
          memoryRoot !== undefined &&
          summary.workspaceRoot === memoryRoot;
        if (
          action === "edit-original" &&
          (memory === undefined ||
            summary === undefined ||
            !sameMemoryRoot ||
            summary.sessionId !== observer.sessionId ||
            summary.instanceId !== observer.instanceId ||
            !(summary.locallyUnsent || summary.pendingUploadClose || summary.phase === "refused"))
        )
          throw new Error(
            textFor(
              "仅能在原会话及工作区修复明确未发送的内存原稿；原稿保留。",
              "An unsent in-memory draft can only be edited in its original session and workspace. The draft is retained.",
            ),
          );
        if ((summary?.locallyUnsent || summary?.pendingUploadClose) && isCopy)
          throw new Error(
            textFor(
              "本地保存或原上传尚未收束；只能在原现场恢复，原稿保留，不能从磁盘复制。",
              "Local saving or upload closure is unconfirmed. Restore on the original connection. Copying from disk is unavailable, and the draft is retained.",
            ),
          );
        if ((summary?.locallyUnsent || summary?.pendingUploadClose) && !sameMemoryRoot)
          throw new Error(
            textFor(
              "内存原稿或待关闭上传的原工作区与当前会话未能共同确认；原稿仍保留在原客户端，不能改投或从磁盘推断恢复。",
              "The original workspace is unconfirmed for this session. The original client retains the draft. It cannot be restored in another workspace or recovered from disk here.",
            ),
          );
        if (
          isCopy ||
          memory === undefined ||
          (summary?.phase === "unconfirmed" && summary.localSaved && !summary.pendingUploadClose) ||
          (summary?.phase === "refused" &&
            summary.localSaved &&
            (summary.sessionId !== observer.sessionId ||
              summary.instanceId !== observer.instanceId ||
              !sameMemoryRoot))
        ) {
          const prior = composerRef.current,
            revision = generation.current,
            priorImages = images.images,
            imageGeneration = images.generation,
            pair = observer.pair,
            sessionId = observer.sessionId,
            instanceId = observer.instanceId;
          const editorOwned = () => restoredRef.current?.composer === prior;
          if (editorOwned())
            throw new Error(
              textFor(
                "当前仍有恢复稿或文件引用，请先处理或放弃当前稿；不会覆盖。",
                "Finish or discard the current draft and its file references first. The editor was not overwritten.",
              ),
            );
          const preview = pendingRebind.current;
          if (confirmCopy && (preview?.operationId !== operationId || preview.composer !== prior))
            throw new Error(
              textFor(
                `请先对该原稿使用 /queue ${repairCopy ? "copy-edit" : "copy"} ${operationId} 预览当前工作区和文件目标。`,
                `First run /queue ${repairCopy ? "copy-edit" : "copy"} ${operationId} to preview the workspace and file targets.`,
              ),
            );
          const saved = await daemon.durableInputs.readSaved(operationId);
          if (saved === null)
            throw new Error(
              textFor(
                "没有该本地临时副本，不能据此重发。",
                "No local copy was found. This does not confirm that resending is safe.",
              ),
            );
          const unknownCopy =
            isCopy &&
            saved.status === "unknown" &&
            (saved.recordedPhase === "saved" || saved.recordedPhase === "attempted");
          if (
            saved.attempt === undefined &&
            (saved.status !== "refused" || saved.refusal !== "not_sent") &&
            !unknownCopy
          )
            throw new Error(
              textFor(
                "原稿未明确拒绝；只能查看或按原操作查证，未恢复或重发。",
                "The original refusal is unconfirmed. Preview the draft or look up the original receipt. Nothing was restored or resent.",
              ),
            );
          const extracted = repairCopy ? repairReferences(saved.envelope.body) : undefined;
          const references = extracted?.references ?? allReferences(saved.envelope.body);
          const root = daemon.workspaceRoot?.();
          if (root === undefined)
            throw new Error(
              textFor(
                "当前工作区尚未通过会话启动或恢复确认；请先确认会话，原稿保留。",
                "The workspace has not been confirmed for this session. Confirm the session first. The draft is retained.",
              ),
            );
          const sameRoot = saved.envelope.workspaceRoot === root;
          const sameSession = saved.envelope.sessionId === observer.sessionId;
          const sameInstance = observer.instanceId === saved.envelope.instanceId;
          // V1 kept the refusal and the attempted upload, but no durable upload closure proof.
          const uncertainCopy =
            unknownCopy ||
            ((action === "copy" || action === "restore-here") &&
              saved.status === "refused" &&
              saved.recordedPhase === "refused" &&
              (saved.refusal === "not_sent" || saved.refusal === "rejected") &&
              saved.attempt !== undefined &&
              sameRoot &&
              sameSession &&
              observer.instanceId !== undefined &&
              !sameInstance);
          if (
            saved.attempt !== undefined &&
            (!sameRoot || !sameSession || !sameInstance) &&
            !uncertainCopy
          )
            throw new Error(
              textFor(
                "原上传不属于当前已确认的会话、工作区和 daemon 实例；原稿保留。",
                "The original upload belongs to a different session, workspace, or daemon instance. The draft is retained.",
              ),
            );
          const copyWarning = uncertainCopy
            ? textFor(
                "⚠ 原上传关闭及任务结果未确认，原任务可能已经执行或修改文件；发送副本可能重复执行。",
                "Warning: The original upload closure and task outcome are unconfirmed. The task may have run or changed files. Sending the copy may run it twice.",
              )
            : "";
          const repair = repairCopy
            ? await previewRepairReferences(root, references, sameRoot && sameSession)
            : undefined;
          const targets = repair
            ? repair.targets
            : references.length === 0
              ? []
              : await resolveReferences(root, references, sameRoot && sameSession);
          if (
            !observer.current ||
            observer.pair !== pair ||
            observer.sessionId !== sessionId ||
            observer.instanceId !== instanceId ||
            previewSerial.current !== serial ||
            daemon.workspaceRoot?.() !== root ||
            composerRef.current !== prior ||
            editorOwned() ||
            generation.current !== revision ||
            !prior.isEmpty ||
            images.images !== priorImages ||
            images.generation !== imageGeneration ||
            images.capturing ||
            images.images.length > 0 ||
            (isCopy && ownerBusy())
          )
            throw new Error(
              textFor(
                "文件目标确认期间现场或新稿已变化；原稿保留。",
                "The original context or new draft changed while checking files. The original draft is retained.",
              ),
            );
          const fingerprint = savedFingerprint(saved);
          if (confirmCopy) {
            if (
              !preview ||
              (preview.repairIdentity !== undefined) !== repairCopy ||
              (repair !== undefined &&
                (preview.repairIdentity?.dev !== repair.identity.dev ||
                  preview.repairIdentity?.ino !== repair.identity.ino)) ||
              preview.root !== root ||
              preview.fingerprint !== fingerprint ||
              !preview.observer.current ||
              preview.pair !== pair ||
              preview.sessionId !== sessionId ||
              preview.instanceId !== instanceId ||
              preview.images !== priorImages ||
              preview.imageGeneration !== imageGeneration ||
              JSON.stringify(preview.targets) !== JSON.stringify(targets)
            )
              throw new Error(
                textFor(
                  "原稿、文件目标或会话已变化；请重新预览，原稿保留。",
                  "The draft, file targets, or session changed. Preview again. The original draft is retained.",
                ),
              );
          } else if (action === "copy" || action === "copy-edit" || !sameRoot || !sameSession) {
            pendingRebind.current = {
              operationId,
              fingerprint,
              root,
              targets,
              ...(repair === undefined ? {} : { repairIdentity: repair.identity }),
              observer,
              pair,
              sessionId,
              instanceId,
              composer: prior,
              images: priorImages,
              imageGeneration,
            };
            const copyCommand = `/queue ${repairCopy ? "restore-edit" : "restore-here"} ${operationId}`;
            const confirmation =
              ascii && uncertainCopy && !repairCopy
                ? `To copy as a new draft, run ${copyCommand}. The copy is not sent automatically and does not inherit the original target or authorization.`
                : `确认在当前工作区复制为普通新稿，请输入 ${copyCommand}。并行、初始化、编辑与原任务目标不会继承；文件可能变化，发送仍受当前审批。不会自动发送。`;
            report(
              `${textFor("原会话", "Original session")} ${repairCopy ? JSON.stringify(saved.envelope.sessionId) : saved.envelope.sessionId}${divider}${textFor("原工作区", "Original workspace")} ${saved.envelope.workspaceRoot === undefined ? textFor("未知", "unknown") : repairCopy ? JSON.stringify(saved.envelope.workspaceRoot) : saved.envelope.workspaceRoot}\n${textFor("当前会话", "Current session")} ${repairCopy ? JSON.stringify(observer.sessionId) : observer.sessionId}${divider}${textFor("当前工作区", "Current workspace")} ${repairCopy ? JSON.stringify(root) : root}\n` +
                references
                  .map((file, index) => {
                    const explicit = saved.envelope.body.files?.some(
                      (item) => item.path === file.path,
                    );
                    const mentioned = fileMentionTokens(saved.envelope.body.text).some(
                      (item) => item.error === undefined && item.path === file.path,
                    );
                    const kind = repairCopy
                      ? `（${explicit ? "附件" : ""}${explicit && mentioned ? "+" : ""}${mentioned ? "正文@" : ""}）`
                      : "";
                    return `${JSON.stringify(file.path)}${kind} ${textFor("→", "->")} ${targets[index] === null ? textFor("未确认（不存在、不可访问或不在允许范围）", "Unconfirmed (missing, inaccessible, or outside the allowed scope)") : JSON.stringify(targets[index])}`;
                  })
                  .join("\n") +
                `${copyWarning ? `\n${copyWarning} ${textFor(`请先使用 /queue check ${operationId} 查询原会话；原会话不可用时请尝试恢复，无法恢复则保留原稿；查无回执不等于未执行。`, `Check the original with /queue check ${operationId}. If the session is unavailable, try resuming it or keep the original draft. A missing receipt does not prove the task did not run.`)}` : ""}\n${repairCopy ? "正文、图片及全部文件引用都会保留；Ctrl+F 可选择移除附件，正文 @ 请自行编辑。发送时会重新核对所有引用。\n" : ""}${extracted?.needsEditing ? "正文中的 @ 格式未完成或引用过多；预览可能不完整，请编辑后再发送。\n" : ""}${confirmation}`,
            );
            return;
          }
          const originalCeiling = saved.envelope.body.permissionCeiling;
          if (originalCeiling === undefined)
            throw new Error(
              textFor(
                "原稿权限上限未确认；原稿保留，不能恢复发送。",
                "The original draft permission limit is unconfirmed. The draft is retained and cannot be restored for sending.",
              ),
            );
          let restoredCeiling = constrainPermissionMode(
            constrainPermissionMode(originalCeiling, saved.envelope.edit?.input.permissionCeiling),
            saved.attempt?.permissionCeiling,
          );
          if (
            !observer.current ||
            composerRef.current !== prior ||
            editorOwned() ||
            generation.current !== revision ||
            !prior.isEmpty ||
            images.capturing ||
            images.images.length > 0
          )
            throw new Error(
              textFor(
                "查看原稿期间现场或新稿已变化；原稿保留，未覆盖。",
                "The original context or new draft changed while opening the original. The draft is retained and the editor was not overwritten.",
              ),
            );
          if (saved.attempt !== undefined && !uncertainCopy && !repairCopy) {
            const instanceId = observer.instanceId;
            const recover = observer.pair.client.recoverUpload;
            if (instanceId === undefined || recover === undefined)
              throw new Error(
                textFor(
                  "当前 daemon 不支持原上传恢复；原稿保留。",
                  "This daemon does not support recovery of the original upload. The draft is retained.",
                ),
              );
            daemon.durableInputs.fenceOriginal(operationId, observer.sessionId, instanceId);
            const permissionCeiling = constrainPermissionMode(
              sessionClaimInputControlParamsSchema.shape.permissionCeiling.parse(
                daemon.state.permissionMode,
              ),
              restoredCeiling,
            );
            const grant = await observer.claim(permissionCeiling);
            if (
              !observer.current ||
              daemon.workspaceRoot?.() !== root ||
              composerRef.current !== prior ||
              editorOwned() ||
              generation.current !== revision ||
              !prior.isEmpty ||
              images.capturing ||
              images.images.length > 0
            )
              throw new Error(
                textFor(
                  "原输入控制期间现场或新稿已变化；原稿保留。",
                  "The original context or new draft changed while confirming input control. The original draft is retained.",
                ),
              );
            const result = await recover({
              instanceId,
              target: saved.attempt.target,
              bytes: saved.attempt.contentBytes,
              sha256: saved.attempt.contentSha256,
            });
            if (
              !observer.current ||
              daemon.workspaceRoot?.() !== root ||
              composerRef.current !== prior ||
              editorOwned() ||
              generation.current !== revision ||
              !prior.isEmpty ||
              images.capturing ||
              images.images.length > 0
            )
              throw new Error(
                textFor(
                  "原上传核对期间现场或新稿已变化；原稿保留。",
                  "The original context or new draft changed while checking the upload. The original draft is retained.",
                ),
              );
            if (result.status === "recorded") {
              const receipt = verifyOutboxReceipt(saved.envelope, saved.attempt, result.receipt);
              if (saved.recordedPhase === "attempted") {
                try {
                  await daemon.durableInputs.confirmSaved(operationId, receipt);
                } catch {
                  /* retain uncertain local copy */
                }
              }
              throw new Error(
                textFor(
                  "原输入已有后台受理回执；未恢复或重复发送。任务完成状态请查看原队列。",
                  "The daemon already accepted the original input. Nothing was restored or resent. Check the original queue for task status.",
                ),
              );
            }
            const checked = await daemon.durableInputs.readSaved(operationId);
            if (
              checked === null ||
              savedFingerprint(checked) !== fingerprint ||
              !observer.current ||
              daemon.workspaceRoot?.() !== root ||
              composerRef.current !== prior ||
              editorOwned() ||
              generation.current !== revision ||
              !prior.isEmpty ||
              images.capturing ||
              images.images.length > 0
            )
              throw new Error(
                textFor(
                  "原稿或现场已变化；完整原稿保留，未覆盖。",
                  "The draft or original context changed. The full original draft is retained and the editor was not overwritten.",
                ),
              );
            restoredCeiling = constrainPermissionMode(restoredCeiling, grant.permissionCeiling);
          }
          if (uncertainCopy || action === "restore-edit") {
            const confirmedRepair = repairCopy
              ? await previewRepairReferences(root, references, sameRoot && sameSession)
              : undefined;
            const confirmedTargets = confirmedRepair
              ? confirmedRepair.targets
              : references.length === 0
                ? []
                : await resolveReferences(root, references, sameRoot && sameSession);
            const checked = await daemon.durableInputs.readSaved(operationId);
            const selected = daemon.inputQueue.capture();
            if (
              checked === null ||
              savedFingerprint(checked) !== fingerprint ||
              pendingRebind.current !== preview ||
              previewSerial.current !== serial ||
              (confirmedRepair !== undefined &&
                (confirmedRepair.identity.dev !== repair?.identity.dev ||
                  confirmedRepair.identity.ino !== repair?.identity.ino)) ||
              JSON.stringify(confirmedTargets) !== JSON.stringify(targets) ||
              !observer.current ||
              !selected?.current ||
              selected.pair !== pair ||
              selected.sessionId !== sessionId ||
              selected.instanceId !== instanceId ||
              daemon.workspaceRoot?.() !== root ||
              composerRef.current !== prior ||
              editorOwned() ||
              generation.current !== revision ||
              !prior.isEmpty ||
              images.images !== priorImages ||
              images.generation !== imageGeneration ||
              images.capturing ||
              images.images.length > 0 ||
              ownerBusy()
            )
              throw new Error("原稿、文件目标或现场已变化；原稿保留，未复制。");
          }
          const copied = confirmCopy;
          const body: QueuedInputBody = {
            ...(copied
              ? { text: saved.envelope.body.text, intent: "message" as const }
              : saved.envelope.body),
            permissionCeiling: restoredCeiling,
            ...(copied && saved.envelope.body.images !== undefined
              ? { images: saved.envelope.body.images }
              : {}),
            ...(copied && saved.envelope.body.files !== undefined
              ? { files: saved.envelope.body.files }
              : {}),
          };
          const current = () => observer.current && daemon.workspaceRoot?.() === root;
          const delivery = restoredDelivery(
            copied ? "queue" : saved.envelope.mode,
            copied ? undefined : saved.envelope.target,
            current,
          );
          const composer = new Composer(body.text, INPUT_QUEUE_TEXT_BYTES);
          images.installRecovered(
            (body.images ?? []).map((image, index) => ({
              ...image,
              label: `${textFor("恢复图片", "Restored image")} ${index + 1}`,
            })),
          );
          composerRef.current = composer;
          generation.current++;
          mode.close();
          ordinaryMessage();
          setRestored({
            composer,
            body,
            delivery,
            ...(copied ? { copied: true as const } : {}),
            ...(action === "restore-edit" && repair !== undefined
              ? {
                  fileValidation: {
                    allowAbsolute: sameRoot && sameSession,
                    identity: repair.identity,
                  },
                }
              : {}),
            ...(!copied && saved.envelope.edit !== undefined ? { edit: saved.envelope.edit } : {}),
            operationId,
            workspaceRoot: root,
            sessionId: observer.sessionId,
            instanceId: observer.instanceId,
            current,
          });
          pendingRebind.current = undefined;
          if (!uncertainCopy && !repairCopy)
            onDaemonEvent({ kind: "input-notice-clear", operationId });
          const copiedStatus =
            ascii && uncertainCopy && !repairCopy
              ? "Copied as a new draft. It has not been sent. The original draft is retained. Current permissions and approvals still apply."
              : `已复制为普通新稿，尚未发送；不继承并行、初始化、编辑、原目标或宿主授权。${action === "restore-edit" ? "文件引用和正文 @ 已保留，Ctrl+F 选择移除文件，正文 @ 请自行编辑；发送前会重新核对。" : ""}实际权限仍受当前会话和授权约束。旧副本保留。`;
          report(
            ascii && !copied
              ? "Original draft restored with its intent, operation, and send mode. It has not been sent. Ctrl+T changes send mode. An edit stays bound to its original input and revision. Current permissions and approvals still apply. The old copy is retained."
              : copied
                ? `${copyWarning ? `${copyWarning} ` : ""}${copiedStatus}`
                : `已恢复完整原稿及原意图、操作和发送方式，尚未发送；Ctrl+T 选择发送方式。编辑稿保留原输入/修订，冲突时不会改投。实际权限仍受当前会话和授权约束。旧副本保留。`,
          );
          return;
        }
        if (restored?.operationId === operationId && restored.composer === composerRef.current) {
          if (!composerRef.current.isEmpty || images.capturing || images.images.length > 0)
            throw new Error(
              textFor(
                "当前新稿或附件未处理，原稿保留，未覆盖。",
                "Finish the current draft or attachments first. The original draft is retained and the editor was not overwritten.",
              ),
            );
          if (
            restored.sessionId !== observer.sessionId ||
            restored.instanceId !== observer.instanceId ||
            (restored.workspaceRoot !== undefined &&
              daemon.workspaceRoot?.() !== restored.workspaceRoot)
          )
            throw new Error(
              textFor(
                "恢复稿属于另一会话或daemon实例，未重新绑定。",
                "The restored draft belongs to a different session or daemon instance. It was not rebound.",
              ),
            );
          const composer = new Composer(restored.body.text, INPUT_QUEUE_TEXT_BYTES);
          images.installRecovered(
            (restored.body.images ?? []).map((image, index) => ({
              ...image,
              label: `${textFor("恢复图片", "Restored image")} ${index + 1}`,
            })),
          );
          composerRef.current = composer;
          generation.current += 1;
          mode.close();
          ordinaryMessage();
          const current = () =>
            observer.current &&
            (restored.workspaceRoot === undefined ||
              daemon.workspaceRoot?.() === restored.workspaceRoot);
          setRestored({
            ...restored,
            composer,
            current,
            delivery: restoredDelivery(
              restored.delivery.mode,
              restored.delivery.mode === "queue" ? undefined : restored.delivery.target,
              current,
            ),
          });
          report(
            textFor(
              "已在明确确认的原会话连接重新安装完整原稿；尚未发送。实际权限仍受当前会话和授权约束。",
              "Draft restored on the confirmed original connection. It has not been sent. Current permissions and approvals still apply.",
            ),
          );
          return;
        }
        if (
          images.capturing ||
          images.images.length > 0 ||
          !composerRef.current.isEmpty ||
          restoredRef.current?.composer === composerRef.current
        )
          throw new Error(
            textFor(
              "当前还有附件或已恢复正文，请先处理当前稿；不会覆盖。",
              "Finish the current attachments or restored draft first. The editor was not overwritten.",
            ),
          );
        if (!sameMemoryRoot || memoryRoot === undefined)
          throw new Error(
            textFor(
              "内存原稿的原工作区未确认；原稿保留，不能改投。",
              "The original workspace for this in-memory draft is unconfirmed. The draft is retained and cannot be restored to another workspace.",
            ),
          );
        const composer = composerRef.current,
          revision = generation.current;
        const memoryRepair =
          action === "edit-original" && memory !== undefined
            ? await previewRepairReferences(memoryRoot, repairReferences(memory).references, true)
            : undefined;
        if (memoryRepair === undefined && memoryFiles.length > 0)
          await resolveReferences(memoryRoot, memoryFiles, true);
        if (
          !observer.current ||
          composerRef.current !== composer ||
          generation.current !== revision ||
          !composer.isEmpty ||
          images.capturing ||
          images.images.length > 0 ||
          daemon.workspaceRoot?.() !== memoryRoot
        )
          throw new Error(
            textFor(
              "文件目标确认期间现场或新稿已变化；原稿保留。",
              "The original context or new draft changed while checking files. The original draft is retained.",
            ),
          );
        await daemon.durableInputs.releaseUpload(operationId, {
          pair: observer.pair,
          sessionId: observer.sessionId,
          instanceId: observer.instanceId,
          permissionMode: daemon.state.permissionMode,
          current: () => observer.current && daemon.workspaceRoot?.() === memoryRoot,
        });
        if (memoryRepair !== undefined)
          await assertWorkspaceIdentity(memoryRoot, memoryRepair.identity);
        if (
          !observer.current ||
          composerRef.current !== composer ||
          generation.current !== revision ||
          !composer.isEmpty ||
          images.capturing ||
          images.images.length > 0 ||
          daemon.workspaceRoot?.() !== memoryRoot
        )
          throw new Error(
            textFor(
              "原上传收束期间现场或新稿已变化，完整原稿仍保留，未覆盖。",
              "The original context or new draft changed while closing the upload. The full original draft is retained and the editor was not overwritten.",
            ),
          );
        daemon.durableInputs.restore(
          operationId,
          {
            pair: observer.pair,
            sessionId: observer.sessionId,
            instanceId: observer.instanceId,
            current: () => observer.current && daemon.workspaceRoot?.() === memoryRoot,
          },
          (body, edit, delivery) => {
            if (edit !== undefined)
              body = {
                ...body,
                permissionCeiling: constrainPermissionMode(
                  edit.input.permissionCeiling,
                  body.permissionCeiling,
                ),
              };
            const composer = new Composer(body.text, INPUT_QUEUE_TEXT_BYTES);
            images.installRecovered(
              (body.images ?? []).map((image, index) => ({
                ...image,
                label: `${textFor("恢复图片", "Restored image")} ${index + 1}`,
              })),
            );
            composerRef.current = composer;
            generation.current += 1;
            mode.close();
            ordinaryMessage();
            const current = () => observer.current && daemon.workspaceRoot?.() === memoryRoot;
            setRestored({
              composer,
              body,
              delivery: restoredDelivery(
                delivery.mode,
                delivery.mode === "queue" ? undefined : delivery.target,
                current,
              ),
              ...(edit === undefined ? {} : { edit }),
              operationId,
              ...(memoryRepair === undefined
                ? {}
                : { fileValidation: { allowAbsolute: true, identity: memoryRepair.identity } }),
              workspaceRoot: memoryRoot,
              sessionId: observer.sessionId,
              instanceId: observer.instanceId,
              current,
            });
          },
        );
        onDaemonEvent({ kind: "input-notice-clear", operationId });
        report(
          textFor(
            "完整原稿已恢复，尚未发送；文件、图片、意图、初始化和原发送目标保留。",
            "Original draft restored. It has not been sent. Files, images, intent, initialization, and the original target are retained. ",
          ) +
            (memoryRepair === undefined
              ? ""
              : textFor(
                  "文件仍需核对；Ctrl+F 选择移除文件，正文 @ 请自行编辑，发送前会重新核对。内存稿关闭窗口可能丢失。",
                  "File references will be checked before sending. Ctrl+F removes a file. Edit any @ references in the text. Closing the window may lose the in-memory draft. ",
                )) +
            textFor(
              "Ctrl+T 选择发送方式；编辑稿仍指向原输入，模式固定。实际权限仍受当前会话和授权约束。",
              "Ctrl+T changes send mode. An edit stays bound to its original input and mode. Current permissions and approvals still apply.",
            ),
        );
      } catch (error) {
        const confirming = action === "restore-here" || action === "restore-edit";
        const ownsPreview = !confirming || pendingRebind.current === originalPreview;
        if (confirming && ownsPreview) pendingRebind.current = undefined;
        if (!ownsPreview || !originalScene()) return;
        if (
          daemon.durableInputs
            .list()
            .some(
              (draft) =>
                draft.operationId === operationId &&
                draft.phase === "accepted" &&
                draft.receipt?.operationId === operationId,
            )
        )
          onDaemonEvent({ kind: "input-notice-clear", operationId });
        const message = errorText(
          error,
          "恢复未确认，原稿保留。",
          "Draft recovery is unconfirmed. The draft is retained.",
        );
        const originalError = error instanceof Error ? error.message : "";
        report(
          originalError.startsWith("文件引用无法安全确认") || originalError.startsWith("文件提及")
            ? message +
                textFor(
                  `\n可用 /queue copy-edit ${operationId} 预览并复制完整保稿；明确未发送的原现场内存稿可用 /queue edit-original ${operationId} 编辑。`,
                  `\nUse /queue copy-edit ${operationId} to preview and copy the full draft. Use /queue edit-original ${operationId} to edit a confirmed unsent draft on its original connection.`,
                )
            : message,
        );
      }
    })();
    return true;
  };
  const rebase = (): void => {
    if (restored?.edit === undefined || restored.composer !== composerRef.current) return;
    const observer = daemon.inputQueue.capture(),
      original = restored,
      revision = generation.current;
    if (
      !observer?.current ||
      !original.current() ||
      observer.sessionId !== original.sessionId ||
      observer.instanceId !== original.instanceId
    ) {
      report("原编辑会话尚未确认；正文与附件保留。");
      return;
    }
    void observer.pair.client
      .get({
        view: "metadata",
        sessionId: observer.sessionId,
        inputId: restored.edit.input.inputId,
      })
      .then((value) => {
        if (
          !observer.current ||
          !original.current() ||
          composerRef.current !== original.composer ||
          revision !== generation.current
        )
          return;
        if (value.view !== "metadata") throw new Error("未取得原输入元数据。");
        if (
          value.input.sessionId !== original.edit?.input.sessionId ||
          value.input.inputId !== original.edit?.input.inputId ||
          value.input.revision !== original.edit?.input.revision ||
          value.input.mode !== original.edit?.input.mode ||
          JSON.stringify(value.input.target ?? null) !==
            JSON.stringify(original.edit?.input.target ?? null)
        )
          throw new Error(
            "原正文修订、模式或目标已变化；当前完整稿保留，请去队列读取新原稿后再编辑。",
          );
        if (
          !["queued", "paused", "waitingForStop"].includes(value.input.delivery) ||
          value.input.taskOutcome !== "none" ||
          value.input.physicalState !== "none" ||
          !["none", "pending"].includes(value.input.adoption)
        )
          throw new Error("原输入已不可编辑；当前稿保留。");
        setRestored((current) =>
          current === original
            ? {
                ...original,
                edit: { input: value.input, queueVersion: value.queueVersion },
              }
            : current,
        );
        report(
          `已明确采用修订 ${value.input.revision} / 队列版本 ${value.queueVersion} 作为编辑基点；正文与附件尚未发送。`,
        );
      })
      .catch((error: unknown) =>
        report(error instanceof Error ? error.message : "未确认编辑基点。"),
      );
  };
  const closeFileMenu = (): void => {
    fileMenu.current = undefined;
    setFileMenuOpen(false);
  };
  const removeFile = (): void => {
    const owner = restoredRef.current;
    if (!owner || owner.composer !== composerRef.current || !owner.body.files?.length) return;
    if (!owner.current()) {
      report("恢复稿的原会话或工作区已变化；未移除文件。");
      return;
    }
    mode.close();
    fileMenu.current = { owner, revision: generation.current };
    setFileMenuOpen(true);
    report(
      "选择要从当前编辑稿移除的文件（按序号，Esc 取消）：\n" +
        owner.body.files
          .map((file, index) => `${index + 1}. ${JSON.stringify(file.path)}`)
          .join("\n") +
        "\n原保稿不变；正文中的 @ 引用需自行编辑。",
    );
  };
  const chooseFile = (index: number): void => {
    const selected = fileMenu.current;
    closeFileMenu();
    const owner = restoredRef.current;
    if (
      selected === undefined ||
      owner !== selected.owner ||
      !owner.current() ||
      owner.composer !== composerRef.current ||
      generation.current !== selected.revision ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= (owner.body.files?.length ?? 0)
    ) {
      report("文件选择或当前草稿已变化；未移除文件。");
      return;
    }
    const removed = owner.body.files?.[index];
    const body = { ...owner.body },
      files = owner.body.files?.filter((_, position) => position !== index) ?? [];
    if (files.length) body.files = files;
    else delete body.files;
    generation.current += 1;
    setRestored({ ...owner, body });
    report(
      `已移除当前稿文件 ${JSON.stringify(removed?.path)}；正文里仍存在的 @文件引用会在发送时重新纳入。`,
    );
  };
  return {
    edit: (
      body: QueuedInputBody,
      selection: QueueEditSelection | undefined,
      observer: InputQueueObserver,
    ): void => {
      if (
        !observer.current ||
        !composerRef.current.isEmpty ||
        images.capturing ||
        images.images.length ||
        restored
      )
        throw new Error("当前还有草稿或附件，请先处理；不会覆盖为队列编辑。");
      if (selection === undefined)
        body = {
          text: body.text,
          intent: "message",
          ...(body.images === undefined ? {} : { images: body.images }),
          ...(body.files === undefined ? {} : { files: body.files }),
          ...(body.permissionCeiling === undefined
            ? {}
            : { permissionCeiling: body.permissionCeiling }),
        };
      const composer = new Composer(body.text, INPUT_QUEUE_TEXT_BYTES);
      const workspaceRoot = daemon.workspaceRoot?.();
      const current = () =>
        observer.current &&
        workspaceRoot !== undefined &&
        daemon.workspaceRoot?.() === workspaceRoot;
      images.installRecovered(
        (body.images ?? []).map((image, index) => ({ ...image, label: `原稿图片 ${index + 1}` })),
      );
      composerRef.current = composer;
      generation.current += 1;
      mode.close();
      ordinaryMessage();
      setRestored({
        composer,
        body,
        delivery: restoredDelivery(
          selection?.input.mode ?? "queue",
          selection?.input.target,
          current,
        ),
        ...(selection === undefined ? { copied: true as const } : { edit: selection }),
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        sessionId: observer.sessionId,
        instanceId: observer.instanceId,
        current,
      });
      if (selection === undefined) {
        report(
          "完整正文、图片和文件已复制为普通新消息，尚未发送；下一次发送使用全新身份，不沿用初始化、并行或旧任务目标。实际权限仍受当前会话和授权约束。" +
            (workspaceRoot === undefined ? " 当前工作区未确认，草稿保留，暂不能发送。" : ""),
        );
        return;
      }
      report(
        `正在编辑 ${selection.input.inputId} / 修订 ${selection.input.revision}。完整图片文件已保留；提交仅按此修订及所见队列版本，冲突保稿。实际权限仍受当前会话和授权约束。Ctrl+T复制为普通新稿，Ctrl+U刷新同修订队列版本，Ctrl+F选择移除文件，Ctrl+D移除末张图；/queue discard放弃本地编辑。${workspaceRoot === undefined ? " 当前工作区未确认，编辑稿保留，暂不能发送或复制。" : ""}`,
      );
    },
    restored,
    getRestored: () => restoredRef.current,
    editorMenuOpen: () => fileMenu.current !== undefined || mode.isOpen(),
    rebase,
    removeFile,
    fileMenuOpen,
    chooseFile,
    closeFileMenu,
    label: restored
      ? restoredLabel(restored, daemon.inputQueue.state, mode.open, ascii)
      : undefined,
    modeMenuOpen: mode.open,
    openModeMenu: () => {
      closeFileMenu();
      mode.show();
    },
    closeModeMenu: mode.close,
    chooseMode: mode.choose,
    copyEdit: mode.copyEdit,
    blockModeCommand: mode.blockCommand,
    command,
    newDraft: (expected?: RestoredQueueDraft) => {
      if (expected !== undefined && restoredRef.current !== expected) return;
      closeFileMenu();
      mode.close();
      setRestored((current) => (current === (expected ?? restored) ? undefined : current));
    },
  };
}
