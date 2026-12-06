import type { TuiDaemonClient } from "./connection.js";
import type { TuiInputQueue } from "./connection-input-queue.js";
import type { DaemonHook, SubmissionFeedback } from "./daemon-types.js";
import type { DaemonSenderState, SenderOptions } from "./daemon-sender-state.js";
import { asciiSubmissionDetail } from "./daemon-submission.js";
import type { TuiQueueSubmissions } from "./queue-submissions.js";

interface SharedQueueSubmitOptions extends Pick<
  SenderOptions,
  "clientRef" | "sessionIdRef" | "sessionChangeRef" | "onEventRef"
> {
  client: TuiDaemonClient;
  sessionId: string;
  pair: TuiInputQueue;
  hasHeld: DaemonSenderState["hasHeld"];
  durableInputs: TuiQueueSubmissions;
  options: Pick<SenderOptions, "permissionMode" | "workspaceBindingRef">;
  text: string;
  images: Parameters<DaemonHook["submit"]>[1];
  onAccepted: Parameters<DaemonHook["submit"]>[2];
  intent: "message" | "parallel";
  onSubmission: Parameters<DaemonHook["submit"]>[4];
  files: Parameters<DaemonHook["submit"]>[5];
  operation: Parameters<DaemonHook["submit"]>[6];
  delivery: Parameters<DaemonHook["submit"]>[7];
  edit: Parameters<DaemonHook["submit"]>[8];
  reserved: Parameters<DaemonHook["submit"]>[9];
  permissionCeiling: Parameters<DaemonHook["submit"]>[10];
}

/** Saves a shared-queue original and projects receipts for its original connection and session. */
export async function submitSharedQueueInput({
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
}: SharedQueueSubmitOptions): Promise<void> {
  const scene = sessionChangeRef.current;
  const current = (): boolean =>
    clientRef.current === client &&
    client.inputQueue === pair &&
    sessionIdRef.current === sessionId &&
    !hasHeld(client, sessionId) &&
    sessionChangeRef.current === scene &&
    scene === undefined;
  let pending:
    | {
        readonly operationId: string;
        readonly inputId: string;
        readonly submissionId: string;
      }
    | undefined;
  const feedback = (value: SubmissionFeedback): void => {
    if (
      value.phase === "saved" &&
      pending !== undefined &&
      clientRef.current === client &&
      sessionIdRef.current === sessionId &&
      sessionChangeRef.current === scene
    ) {
      if (current()) onSubmission?.(value);
      onEventRef.current({
        kind: "input-notice",
        operationId: pending.operationId,
        text: "原稿已保存到本地，尚未确认后台入队。操作：" + pending.operationId,
        asciiText:
          "Draft saved locally. Daemon enqueue is unconfirmed. Operation: " + pending.operationId,
      });
      return;
    }
    if (!current()) return;
    onSubmission?.(value);
    if (!current()) return;
    if ((value.phase === "saving" || value.phase === "saved") && value.operationId !== undefined) {
      if (value.inputId !== undefined && value.submissionId !== undefined)
        pending = {
          operationId: value.operationId,
          inputId: value.inputId,
          submissionId: value.submissionId,
        };
      onEventRef.current({
        kind: "input-notice",
        operationId: value.operationId,
        text:
          "原稿已移交客户端内存，正在保存到本地；保存确认前退出可能丢失。操作：" +
          value.operationId,
        asciiText:
          "Saving the draft locally. It is in memory and may be lost if you exit before saving completes. Operation: " +
          value.operationId,
      });
    } else if (value.phase === "accepted" && value.queueReceipt !== undefined) {
      const receipt = value.queueReceipt;
      if (
        pending !== undefined &&
        value.operationId === pending.operationId &&
        value.inputId === pending.inputId &&
        value.submissionId === pending.submissionId &&
        receipt.operationId === pending.operationId &&
        receipt.input?.sessionId === sessionId &&
        receipt.input.inputId === pending.inputId &&
        receipt.input.submissionId === pending.submissionId
      ) {
        onEventRef.current({ kind: "input-notice-clear", operationId: pending.operationId });
        if (current())
          onEventRef.current({
            kind: "system",
            text: "输入已保存到共享队列：" + value.inputId,
            asciiText: "Input saved to the shared queue: " + value.inputId,
          });
        if (current() && value.reason)
          onEventRef.current({
            kind: "system",
            text: value.reason,
            asciiText: value.asciiReason ?? asciiSubmissionDetail(value.reason),
          });
      } else {
        onEventRef.current({
          kind: "system",
          text: "输入回执身份未确认，请按原操作查询；不会自动重发。",
          asciiText:
            "The input receipt could not be verified. Check the original operation. The input will not be resent automatically.",
        });
      }
    } else if (value.phase === "refused" || value.phase === "unconfirmed") {
      const text =
        (value.pendingUploadClose
          ? "本次输入未受理；原上传待处理。"
          : value.refusalWriteUnconfirmed
            ? "原拒绝事实落盘未确认；不会自动重发。"
            : value.phase === "unconfirmed"
              ? "提交结果未知；不会自动重发。"
              : "原输入未被接受。") +
        (value.reason === undefined ? "" : "\n" + value.reason) +
        "\n原稿与操作ID保留：" +
        value.operationId +
        (value.pendingUploadClose && value.operationId !== undefined
          ? "\n使用 /queue restore " + value.operationId + " 先关闭原上传再恢复；不会自动发送。"
          : value.phase === "unconfirmed" &&
              !value.refusalWriteUnconfirmed &&
              value.operationId !== undefined
            ? "\n使用 /queue check " + value.operationId + " 查询原回执。"
            : "");
      const asciiText = [
        value.pendingUploadClose
          ? "Input was not accepted. The original upload is pending."
          : value.refusalWriteUnconfirmed
            ? "Saving the refusal is unconfirmed. The input will not be resent automatically."
            : value.phase === "unconfirmed"
              ? "The submission outcome is unknown. The input will not be resent automatically."
              : "The input was not accepted.",
        value.operationId === undefined
          ? undefined
          : "Draft retained. Operation: " + value.operationId,
        value.operationId === undefined
          ? undefined
          : value.pendingUploadClose
            ? `Use /queue restore ${value.operationId} to close the original upload before restoring it. This will not send the input.`
            : value.phase === "unconfirmed" && !value.refusalWriteUnconfirmed
              ? `Use /queue check ${value.operationId} to look up the original receipt.`
              : undefined,
        value.asciiReason ??
          (value.reason === undefined ? undefined : asciiSubmissionDetail(value.reason)),
      ]
        .filter((line) => line !== undefined)
        .join("\n");
      if (pending !== undefined && value.operationId === pending.operationId)
        onEventRef.current({
          kind: "input-notice",
          operationId: pending.operationId,
          text,
          asciiText,
        });
      else
        onEventRef.current({
          kind: "system",
          text,
          asciiText,
        });
    }
  };
  try {
    if (
      ((images?.length ?? 0) > 0 && !client.supportsImageInput) ||
      (files !== undefined && !client.supportsFileInput) ||
      (operation !== undefined && !client.supportsInit)
    )
      throw new Error("原连接未提供对应附件或初始化能力，原稿保留。");
    await durableInputs.submit(
      {
        client,
        pair,
        sessionId,
        current,
        permissionMode: options.permissionMode,
        ...(options.workspaceBindingRef?.current?.current()
          ? { workspaceRoot: options.workspaceBindingRef.current.root }
          : {}),
      },
      {
        text,
        intent,
        ...(images === undefined ? {} : { images: [...images] }),
        ...(files === undefined ? {} : { files: [...files] }),
        ...(operation === undefined ? {} : { operation }),
        ...(permissionCeiling === undefined ? {} : { permissionCeiling }),
      },
      feedback,
      () => onAccepted?.(),
      delivery,
      edit,
      reserved,
    );
  } catch (error) {
    if (current()) {
      const reason = error instanceof Error ? error.message : "原输入未转交。";
      onSubmission?.({ phase: "refused", reason });
      onEventRef.current({ kind: "system", text: reason });
    }
  }
}
