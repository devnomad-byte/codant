import { randomUUID } from "node:crypto";
import { useCallback, type RefObject } from "react";
import { sessionSendV6ParamsSchema } from "@codant/api/protocol";
import {
  sessionInitOperationSchema,
  sessionSendV13ParamsSchema,
} from "@codant/api/daily-input-protocol";
import { assertSkillSubmissionBudget, TuiNotSentError } from "./connection-frame.js";
import type { DaemonHook, SubmissionFeedback } from "./daemon-types.js";
import type {
  DaemonSenderState,
  QueuedInput,
  SenderOptions,
  SendInput,
  VolatileInputWarnings,
} from "./daemon-sender-state.js";
import type { TuiQueueSubmissions } from "./queue-submissions.js";
import { submitSharedQueueInput } from "./daemon-submit-shared.js";

interface SubmitOptions {
  options: SenderOptions;
  sendNow: SendInput;
  hasHeld: DaemonSenderState["hasHeld"];
  durableInputs: TuiQueueSubmissions;
  volatileRequestsRef: RefObject<VolatileInputWarnings>;
  submitQueueRef: RefObject<QueuedInput[]>;
  requestInFlightRef: RefObject<boolean>;
}

/** Routes a new input to the shared queue or the original connection's local sender. */
export function useDaemonSubmit({
  options,
  sendNow,
  hasHeld,
  durableInputs,
  volatileRequestsRef,
  submitQueueRef,
  requestInFlightRef,
}: SubmitOptions): DaemonHook["submit"] {
  const {
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    recoveryRef,
    busyRef,
    compactingRef,
    onEventRef,
  } = options;
  return useCallback(
    async (
      text: string,
      images?: Parameters<DaemonHook["submit"]>[1],
      onAccepted?: () => void,
      intent: "message" | "parallel" = "message",
      onSubmission?: (value: SubmissionFeedback) => void,
      files?: Parameters<DaemonHook["submit"]>[5],
      operation?: Parameters<DaemonHook["submit"]>[6],
      delivery?: Parameters<DaemonHook["submit"]>[7],
      edit?: Parameters<DaemonHook["submit"]>[8],
      reserved?: Parameters<DaemonHook["submit"]>[9],
      permissionCeiling?: Parameters<DaemonHook["submit"]>[10],
    ): Promise<void> => {
      const client = clientRef.current;
      const sessionId = sessionIdRef.current;
      if (
        reserved &&
        (!reserved.current() ||
          intent === "parallel" ||
          operation !== undefined ||
          edit !== undefined ||
          delivery?.mode === "steer" ||
          !client?.supportsSubmissions)
      ) {
        onSubmission?.({ phase: "refused", reason: "宿主授权原提交归属失效，未发送；草稿保留。" });
        return;
      }
      if (intent === "parallel" && !client?.supportsSubmissions) {
        onEventRef.current({
          kind: "system",
          text: "并行任务需要完整受理回执，请升级 daemon 并重新连接；草稿已保留。",
        });
        return;
      }
      if (operation !== undefined) {
        const checkedOperation = sessionInitOperationSchema.safeParse(operation);
        if (!checkedOperation.success || intent !== "message") {
          const reason = "初始化操作无效或不是普通提交，内容未发送，原稿保留。";
          onSubmission?.({ phase: "refused", reason });
          onEventRef.current({ kind: "system", text: reason });
          return;
        }
        operation = checkedOperation.data;
      }
      const pair = client?.inputQueue;
      if (
        client !== undefined &&
        sessionId !== undefined &&
        pair?.client.supported &&
        hasHeld(client, sessionId)
      ) {
        const reason = "原请求或历史收束尚未确认；新输入留在草稿，未转交共享队列。";
        onSubmission?.({ phase: "refused", reason });
        onEventRef.current({ kind: "system", text: reason });
        return;
      }
      if (
        permissionCeiling !== undefined &&
        !(client !== undefined && sessionId !== undefined && pair?.client.supported)
      ) {
        const reason = "当前连接不支持原稿权限上限的共享队列；内容未发送，草稿保留。";
        onSubmission?.({ phase: "refused", reason });
        onEventRef.current({ kind: "system", text: reason });
        return;
      }
      if (client !== undefined && sessionId !== undefined && pair?.client.supported) {
        await submitSharedQueueInput({
          client,
          sessionId,
          pair,
          hasHeld,
          durableInputs,
          options,
          clientRef,
          sessionIdRef,
          sessionChangeRef,
          onEventRef,
          text,
          images,
          onAccepted,
          intent,
          onSubmission,
          files,
          operation,
          delivery,
          edit,
          reserved,
          permissionCeiling,
        });
        return;
      }
      if (edit !== undefined || (delivery !== undefined && delivery.mode !== "queue")) {
        const reason = "当前连接不支持共享输入编辑、指导或中断后发送，原稿保留，不改为普通发送。";
        onSubmission?.({ phase: "refused", reason });
        onEventRef.current({ kind: "system", text: reason });
        return;
      }
      const submissionId =
        reserved?.submissionId ?? (client?.supportsSubmissions ? randomUUID() : undefined);
      const scene = sessionChangeRef.current;
      const feedback = onSubmission
        ? (value: SubmissionFeedback): void => {
            if (
              clientRef.current === client &&
              sessionIdRef.current === sessionId &&
              sessionChangeRef.current === scene
            )
              onSubmission(value);
          }
        : undefined;
      if (
        (feedback && client?.supportsSubmissions) ||
        (images?.length ?? 0) > 0 ||
        files !== undefined ||
        operation !== undefined
      ) {
        if (
          !client?.connected ||
          sessionId === undefined ||
          !client.supportsSubmissions ||
          ((images?.length ?? 0) > 0 && !client.supportsImageInput) ||
          (files !== undefined && !client.supportsFileInput) ||
          (operation !== undefined && !client.supportsInit)
        ) {
          const reason =
            "提交需要就绪的原会话及对应操作/附件受理能力，请升级daemon并重新连接，草稿及附件保留";
          feedback?.({
            phase: "refused",
            reason,
          });
          onEventRef.current({ kind: "system", text: reason });
          return;
        }
        const checked = (
          files === undefined && operation === undefined
            ? sessionSendV6ParamsSchema
            : sessionSendV13ParamsSchema
        ).safeParse({
          sessionId,
          text,
          intent,
          submissionId,
          ...(images === undefined ? {} : { images }),
          ...(files === undefined ? {} : { files }),
          ...(operation === undefined ? {} : { operation }),
        });
        try {
          if (!checked.success)
            throw new TuiNotSentError("任务输入无效，内容未发送，草稿及附件保留");
          assertSkillSubmissionBudget(checked.data, client.supportsImageInput);
        } catch (error) {
          if (!(error instanceof TuiNotSentError)) throw error;
          feedback?.({ phase: "refused", reason: error.message });
          onEventRef.current({ kind: "system", text: error.message });
          return;
        }
      }
      if (
        !volatileRequestsRef.current.canRetain(submitQueueRef.current, {
          text,
          images,
          files,
          operation,
          intent,
        })
      ) {
        const reason = "本地待发及未确认原稿已达32条或64MiB，未发送，当前草稿保留。";
        feedback?.({ phase: "refused", reason });
        onEventRef.current({ kind: "system", text: reason });
        return;
      }
      const owned = submitQueueRef.current.filter(
        (item) => item.client === client && item.sessionId === sessionId,
      );
      const recovering =
        recoveryRef.current?.client === client &&
        recoveryRef.current?.sessionId === sessionId &&
        recoveryRef.current?.status !== "idle";
      const held = client !== undefined && sessionId !== undefined && hasHeld(client, sessionId);
      const paused =
        held || client?.connected !== true || recovering || owned.some((item) => item.paused);
      if (
        client !== undefined &&
        sessionId !== undefined &&
        (busyRef.current || requestInFlightRef.current || paused)
      ) {
        // The shared local budget above includes all FIFO and unconfirmed originals, not only images.
        submitQueueRef.current.push({
          client,
          sessionId,
          text,
          images: images?.map((image) => ({ ...image })),
          files: files?.map((file) => Object.freeze({ ...file })),
          operation,
          paused,
          intent,
          submissionId,
          ...(feedback ? { feedback } : {}),
        });
        if (submissionId)
          feedback?.({
            phase: "queued",
            submissionId,
            sessionId,
            ...(client.instanceId === undefined ? {} : { instanceId: client.instanceId }),
          });
        onAccepted?.();
        const count = owned.length + 1;
        onEventRef.current({
          kind: "system",
          text: held
            ? "请求收尾未确认，消息已保留（第 " + count + " 条）；输入 /resume 查看现场"
            : paused
              ? "等待会话连接恢复，消息已保留（第 " + count + " 条）"
              : sessionChangeRef.current !== undefined
                ? "会话切换中，消息已保留（第 " + count + " 条，归属当前会话）"
                : compactingRef.current
                  ? "正在压缩上下文，消息已排队（第 " + count + " 条，压缩完成后自动发送）"
                  : "蚁群工作中，已排队（第 " + count + " 条，当前轮完成后自动发送）",
          asciiText:
            (held
              ? "Input kept locally pending confirmation. Check with /resume. Position: "
              : paused
                ? "Input kept locally while waiting for session recovery. Position: "
                : sessionChangeRef.current !== undefined
                  ? "Input kept locally in the original session while switching. Position: "
                  : compactingRef.current
                    ? "Input queued locally until context compaction ends. Position: "
                    : "Input queued locally until the current turn ends. Position: ") + count,
        });
        if (submissionId !== undefined)
          onEventRef.current({
            kind: "system",
            text: "本地待发（后台尚未受理）\n提交：" + submissionId,
            asciiText:
              "Queued locally. Daemon has not accepted it yet.\nSubmission: " + submissionId,
          });
        return;
      }
      await sendNow(text, images, onAccepted, intent, submissionId, feedback, files, operation);
    },
    [sendNow, hasHeld, durableInputs, options.permissionMode],
  );
}
