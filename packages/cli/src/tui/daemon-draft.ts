import {
  sessionFileReferencesSchema,
  sessionInitOperationSchema,
} from "@codant/api/daily-input-protocol";
import { useCallback, useEffect, useRef, type RefObject } from "react";

import type { Composer } from "./composer.js";
import { normalizeDraftText } from "./composer.js";
import { asciiSubmissionDetail } from "./daemon-submission.js";
import type { DaemonHook, SubmissionFeedback, UserInputIdentity } from "./daemon-types.js";
import type { DraftImage, ImageDraft } from "./image-draft.js";
import { parseFileMentions } from "./file-mention-syntax.js";
import { resolveRestoredReferences } from "./queue-original-files.js";
import type { RestoredQueueDraft } from "./queue-originals.js";

interface DraftOptions {
  ascii?: boolean;
  daemon: DaemonHook;
  composerRef: RefObject<Composer>;
  pendingImages: readonly DraftImage[];
  clearImages: (images: readonly DraftImage[]) => void;
  draftGenerationRef: RefObject<number>;
  capturing: boolean;
  addMessage: (
    text: string,
    kind?: "user",
    operationId?: string,
    identity?: UserInputIdentity,
  ) => void;
  delivery?: Parameters<DaemonHook["submit"]>[7];
  newDraft?: (expected?: RestoredQueueDraft) => void;
  restored?: RestoredQueueDraft | undefined;
  /** Synchronous owners avoid a React render gap while an editor or image draft changes. */
  getRestored?: () => RestoredQueueDraft | undefined;
  imageOwner?: ImageDraft;
}

interface OriginalDraft {
  composer: Composer;
  text: string;
  images: readonly DraftImage[];
  files: Parameters<DaemonHook["submit"]>[5];
  operation: Parameters<DaemonHook["submit"]>[6];
  submittedText: string;
  intent: "message" | "parallel";
  phase: "preparing" | SubmissionFeedback["phase"];
  submissionId?: string;
  operationId?: string;
  instanceId?: string;
  sessionId?: string;
}

export function useDaemonDraft(
  options: DraftOptions,
): ((
  textOverride?: string,
  intent?: "message" | "parallel",
  operation?: Parameters<DaemonHook["submit"]>[6],
) => void) & { hasPending(): boolean } {
  const {
    ascii = false,
    daemon,
    composerRef,
    pendingImages,
    clearImages,
    draftGenerationRef,
    capturing,
    addMessage,
  } = options;
  const originals = useRef<OriginalDraft[]>([]);
  const latest = useRef(options);
  latest.current = options;
  const validations = useRef(new Map<Composer, object>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      validations.current.clear();
    };
  }, []);
  const submitDraft = useCallback(
    (
      textOverride?: string,
      intent: "message" | "parallel" = "message",
      operation?: Parameters<DaemonHook["submit"]>[6],
    ): void => {
      const label = (english: string, chinese: string): string => (ascii ? english : chinese);
      const detail = (error: unknown, fallback?: string): string => {
        const message = error instanceof Error ? error.message : (fallback ?? String(error));
        return ascii ? asciiSubmissionDetail(message) : message;
      };
      if (options.imageOwner?.capturing ?? capturing) {
        addMessage(
          label(
            "Image capture is still running. Wait before sending. Draft kept.",
            "图片仍在采集，请完成后再发送，原稿保留。",
          ),
        );
        return;
      }
      if (options.imageOwner !== undefined && options.imageOwner.images !== pendingImages) {
        addMessage(
          label(
            "The draft attachments just changed. Review them before sending.",
            "待发附件刚刚更新，请查看后再发送。",
          ),
        );
        return;
      }
      if (daemon.state.status !== "connected") {
        addMessage(
          label(
            "Daemon is disconnected. Message not sent. Draft kept.",
            "daemon 未连接，内容未发送，草稿已保留。",
          ),
        );
        return;
      }
      const composer = composerRef.current,
        rawText = composer.text;
      const selected = options.getRestored === undefined ? options.restored : options.getRestored();
      const restored = selected?.composer === composer ? selected : undefined;
      if (restored && !restored.current()) {
        addMessage(
          label(
            "The restored draft's original session changed. Return to that session to check it. The draft was not transferred.",
            "恢复稿的原会话已变化；请回原现场确认，未转交其它会话。",
          ),
        );
        return;
      }
      if (restored) {
        intent = restored.body.intent ?? "message";
        operation ??= restored.body.operation;
      }
      const delivery = restored?.delivery ?? options.delivery;
      const generation = draftGenerationRef.current;
      const attached = [
        ...(restored?.fileValidation && options.imageOwner
          ? options.imageOwner.images
          : pendingImages),
      ];
      const text =
        textOverride ??
        (restored && rawText === normalizeDraftText(restored.body.text)
          ? restored.body.text
          : rawText.trim().length === 0 && attached.length > 0
            ? "请描述并分析这些图片。"
            : rawText);
      let files: Parameters<DaemonHook["submit"]>[5];
      let ownedOperation: Parameters<DaemonHook["submit"]>[6];
      try {
        ownedOperation =
          operation === undefined ? undefined : sessionInitOperationSchema.parse(operation);
        if (ownedOperation !== undefined && intent !== "message")
          throw new Error(
            label(
              "Initialization requires a normal session submission.",
              "初始化只能作为普通会话提交",
            ),
          );
        const references = [...(restored?.body.files ?? [])];
        for (const reference of parseFileMentions(text))
          if (!references.some((old) => JSON.stringify(old) === JSON.stringify(reference)))
            references.push(reference);
        files = references.length === 0 ? undefined : sessionFileReferencesSchema.parse(references);
      } catch (error) {
        addMessage(
          label("Invalid submission. Draft kept. Details: ", "提交内容无效，原稿保留：") +
            detail(error, label("Invalid file reference.", "文件引用无效")),
        );
        return;
      }
      const continueSubmission = (): void => {
        const activeDaemon = restored?.fileValidation ? latest.current.daemon : daemon;
        let reserved: Parameters<DaemonHook["submit"]>[9];
        try {
          reserved = activeDaemon.computer.submission(
            composer,
            restored !== undefined,
            delivery?.mode ?? "queue",
          );
          if (reserved && (intent === "parallel" || ownedOperation !== undefined))
            throw new Error(
              label(
                "Host access applies to this original message. Send it normally or use /computer revoke first.",
                "本次宿主 turn 授权仅用于原普通任务，不继承给并行子任务或初始化；请普通发送，或先 /computer revoke。",
              ),
            );
        } catch (error) {
          addMessage(
            (ascii ? "Host access check stopped submission. Draft kept. " : "") +
              detail(error, label("Host access is unconfirmed.", "宿主原授权未确认；草稿保留。")),
          );
          return;
        }
        if (restored && (!restored.current() || delivery?.current?.() === false)) {
          addMessage(
            label(
              "The restored draft's session or workspace changed. The draft was not transferred.",
              "恢复稿的原会话或工作区已变化；原稿未转交。",
            ),
          );
          return;
        }
        const unresolved = originals.current.find(
          (draft) =>
            draft.composer === composer &&
            draft.text === rawText &&
            draft.submittedText === text &&
            draft.intent === intent &&
            draft.operation?.kind === ownedOperation?.kind &&
            draft.images.length === attached.length &&
            draft.images.every((image, i) => image === attached[i]),
        );
        if (unresolved) {
          addMessage(
            unresolved.submissionId
              ? label(
                  "Previous submission is unconfirmed. It will not be resent.\nCheck: /ants --submission ",
                  "原提交结果尚未确认；不会重发。查看：/ants --submission ",
                ) + unresolved.submissionId
              : label(
                  "Submission is in progress. No duplicate will be sent. Draft kept.",
                  "内容正在提交；不会重复发送，原稿保留。",
                ),
          );
          return;
        }
        const retainedBytes = originals.current.reduce(
          (sum, draft) =>
            sum +
            Buffer.byteLength(draft.text, "utf8") +
            draft.images.reduce((bytes, image) => bytes + image.dataB64.length, 0) +
            Buffer.byteLength(JSON.stringify(draft.files ?? []), "utf8") +
            Buffer.byteLength(JSON.stringify(draft.operation ?? null), "utf8"),
          0,
        );
        const currentBytes =
          Buffer.byteLength(text, "utf8") +
          attached.reduce((sum, image) => sum + image.dataB64.length, 0) +
          Buffer.byteLength(JSON.stringify(files ?? []), "utf8") +
          Buffer.byteLength(JSON.stringify(ownedOperation ?? null), "utf8");
        if (originals.current.length >= 32 || retainedBytes + currentBytes > 64 * 1024 * 1024) {
          addMessage(
            label(
              "Unconfirmed drafts reached the local limit of 32 items or 64 MiB. Check the original submission IDs first. This draft is kept.",
              "未确认提交草稿已达本地32条或64MiB保留预算；请先按原UUID查询，当前草稿保留。",
            ),
          );
          return;
        }
        const images =
          attached.length > 0
            ? attached.map(({ mime, dataB64, detail }) => ({
                mime,
                dataB64,
                ...(detail === undefined ? {} : { detail }),
              }))
            : undefined;
        const original: OriginalDraft = {
          composer,
          text: rawText,
          images: attached,
          files,
          operation: ownedOperation,
          submittedText: text,
          intent,
          phase: "preparing",
        };
        originals.current.push(original);
        const repairImages =
            restored?.fileValidation === undefined ? undefined : options.imageOwner,
          repairImageList = repairImages?.images,
          repairImageGeneration = repairImages?.generation;
        const ownsSubmittedRepair = (): boolean => {
          if (restored?.fileValidation === undefined) return true;
          const currentOptions = latest.current;
          return (
            mounted.current &&
            currentOptions.getRestored?.() === restored &&
            currentOptions.composerRef === composerRef &&
            composerRef.current === composer &&
            composer.text === rawText &&
            currentOptions.draftGenerationRef === draftGenerationRef &&
            draftGenerationRef.current === generation &&
            repairImages !== undefined &&
            currentOptions.imageOwner === repairImages &&
            repairImages.images === repairImageList &&
            repairImages.generation === repairImageGeneration &&
            !repairImages.capturing &&
            repairImages.images.length === attached.length &&
            repairImages.images.every((image, index) => image === attached[index]) &&
            currentOptions.daemon.state.status === "connected" &&
            currentOptions.daemon.workspaceRoot?.() === restored.workspaceRoot &&
            restored.current()
          );
        };
        let detached = false;
        const detach = (): boolean => {
          if (detached) return false;
          detached = true;
          activeDaemon.computer.handedOff(composer, reserved);
          if (!ownsSubmittedRepair()) return false;
          if (
            composerRef.current === composer &&
            composer.text === rawText &&
            draftGenerationRef.current === generation
          ) {
            composer.clear();
            draftGenerationRef.current += 1;
          }
          clearImages(attached);
          return true;
        };
        let handedOff = false;
        const handoff = (): void => {
          if (handedOff) return;
          handedOff = true;
          originals.current = originals.current.filter((draft) => draft !== original);
          addMessage(
            ownedOperation?.kind === "init" ? rawText : text,
            "user",
            original.operationId,
            original.instanceId !== undefined &&
              original.sessionId !== undefined &&
              original.submissionId !== undefined
              ? {
                  instanceId: original.instanceId,
                  sessionId: original.sessionId,
                  submissionId: original.submissionId,
                }
              : undefined,
          );
          if (detach() && restored?.fileValidation !== undefined) options.newDraft?.(restored);
        };
        const feedback = (value: SubmissionFeedback): void => {
          original.phase = value.phase;
          if (value.submissionId !== undefined) original.submissionId = value.submissionId;
          if (value.operationId !== undefined) original.operationId = value.operationId;
          if (value.instanceId !== undefined) original.instanceId = value.instanceId;
          if (value.sessionId !== undefined) original.sessionId = value.sessionId;
          if (
            (value.phase === "saving" || value.phase === "saved") &&
            value.operationId !== undefined
          ) {
            // The durable sender now owns the full immutable packet; this editor becomes a new draft.
            originals.current = originals.current.filter((draft) => draft !== original);
            if (detach()) options.newDraft?.(restored);
          } else if (value.phase === "queued" || value.phase === "accepted") handoff();
          else if (value.phase === "refused")
            originals.current = originals.current.filter((draft) => draft !== original);
          else if (
            value.phase === "unconfirmed" &&
            value.operationId === undefined &&
            value.receipt === undefined &&
            value.daemonPending !== true
          )
            addMessage(
              label(
                "Submission result unknown. Draft and attachments kept. No automatic resend.",
                "提交结果未知；草稿及附件保留，不会自动重发。",
              ) +
                (value.submissionId
                  ? label("\nCheck: /ants --submission ", "查看：/ants --submission ") +
                    value.submissionId
                  : label("\nCheck the current session.", "请确认当前会话状态。")),
            );
        };
        const submit =
          intent === "parallel" && restored?.edit === undefined
            ? activeDaemon.submitParallel
            : activeDaemon.submit;
        void submit(
          text,
          images,
          handoff,
          intent,
          feedback,
          files,
          ownedOperation,
          delivery,
          restored?.edit,
          reserved,
          restored?.body.permissionCeiling,
        ).catch((error: unknown) => {
          original.phase = "unconfirmed";
          addMessage(
            label("Send not confirmed. Draft kept. Details: ", "发送未确认，草稿保留：") +
              detail(error),
          );
        });
      };

      if (restored?.fileValidation === undefined) {
        continueSubmission();
        return;
      }
      const validation = restored.fileValidation,
        imageOwner = options.imageOwner,
        getRestored = options.getRestored,
        root = restored.workspaceRoot;
      if (imageOwner === undefined || getRestored === undefined || root === undefined) {
        addMessage(
          label(
            "The restored draft's files or images could not be verified. Message not sent. Draft kept.",
            "恢复稿的文件或图片现场未确认，内容未发送；原稿保留。",
          ),
        );
        return;
      }
      if (validations.current.has(composer)) {
        addMessage(
          label(
            "Checking the restored draft's file references. Please wait. Draft kept.",
            "正在确认恢复稿的文件引用；请稍候，原稿保留。",
          ),
        );
        return;
      }
      const selectedImages = imageOwner.images,
        imageGeneration = imageOwner.generation,
        owner = {};
      const current = (): boolean => {
        const currentOptions = latest.current;
        return (
          mounted.current &&
          validations.current.get(composer) === owner &&
          currentOptions.getRestored?.() === restored &&
          currentOptions.composerRef === composerRef &&
          composerRef.current === composer &&
          composer.text === rawText &&
          currentOptions.draftGenerationRef === draftGenerationRef &&
          draftGenerationRef.current === generation &&
          currentOptions.imageOwner === imageOwner &&
          imageOwner.images === selectedImages &&
          imageOwner.generation === imageGeneration &&
          !imageOwner.capturing &&
          selectedImages.length === attached.length &&
          selectedImages.every((image, index) => image === attached[index]) &&
          currentOptions.daemon.state.status === "connected" &&
          currentOptions.daemon.workspaceRoot?.() === root &&
          restored.current() &&
          delivery?.current?.() !== false
        );
      };
      validations.current.set(composer, owner);
      if (!current()) {
        validations.current.delete(composer);
        addMessage(
          label(
            "The restored draft's context, text, or attachments changed. Message not sent. Draft kept.",
            "恢复稿的现场、正文或附件已变化，内容未发送；原稿保留。",
          ),
        );
        return;
      }
      void resolveRestoredReferences(
        root,
        files ?? [],
        validation.allowAbsolute,
        validation.identity,
      )
        .then(
          () => {
            if (!current()) {
              if (
                mounted.current &&
                composerRef.current === composer &&
                restored.current() &&
                latest.current.daemon.workspaceRoot?.() === root
              )
                addMessage(
                  label(
                    "The context, text, or attachments changed during file verification. Message not sent. Draft kept.",
                    "文件确认期间现场、正文或附件已变化；未发送，原稿保留。",
                  ),
                );
              return;
            }
            continueSubmission();
          },
          (error: unknown) => {
            if (!current()) return;
            addMessage(
              label(
                "File references could not be verified. Message not sent. Use Ctrl+F to remove included files and edit @ references in the draft. Draft kept. Details: ",
                "恢复稿的文件引用未确认，未发送；可用 Ctrl+F 移除显式文件，并编辑正文中的 @ 引用。原稿保留：",
              ) + detail(error, label("File check failed.", "文件检查失败")),
            );
          },
        )
        .finally(() => {
          if (validations.current.get(composer) === owner) validations.current.delete(composer);
        })
        .catch((error: unknown) => {
          if (mounted.current && composerRef.current === composer)
            addMessage(
              label(
                "Draft verification or submission is unconfirmed. Draft kept. Details: ",
                "恢复稿检查或提交未确认，原稿保留：",
              ) + detail(error, label("Unknown error.", "未知错误")),
            );
        });
    },
    [
      ascii,
      daemon,
      composerRef,
      pendingImages,
      clearImages,
      draftGenerationRef,
      capturing,
      addMessage,
      options.delivery,
      options.newDraft,
      options.restored,
      options.getRestored,
      options.imageOwner,
    ],
  );
  return Object.assign(submitDraft, {
    hasPending: () => originals.current.length > 0 || validations.current.size > 0,
  });
}
