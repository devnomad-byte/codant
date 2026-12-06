import type { DaemonHook, TuiDaemonEvent } from "./daemon-types.js";
import { originalBodyText } from "./queue-original-files.js";

interface QueueOriginalLookupOptions {
  readonly daemon: Pick<DaemonHook, "durableInputs" | "inputQueue">;
  readonly report: (text: string, kind?: "user", operationId?: string) => void;
  readonly captureMessageScene: () => () => boolean;
  readonly onDaemonEvent: (event: TuiDaemonEvent) => void;
  readonly ascii: boolean;
  readonly textFor: (zh: string, en: string) => string;
  readonly errorText: (error: unknown, zh: string, en: string) => string;
  readonly divider: string;
}

export function listQueueOriginals({
  daemon,
  report,
  captureMessageScene,
  ascii,
  textFor,
  errorText,
  divider,
}: QueueOriginalLookupOptions): void {
  const currentScene = captureMessageScene();
  const memory = daemon.durableInputs
    .list()
    .filter((draft) => draft.phase !== "accepted" && draft.phase !== "transferred");
  void daemon.durableInputs.savedDrafts().then(
    (stored) => {
      if (!currentScene()) return;
      const diskIds = new Set(stored.map((draft) => draft.operationId));
      const lines = [
        ...stored.map((draft) =>
          textFor(
            `本地已保存 · ${draft.recordedPhase}/${draft.status} · 会话 ${draft.sessionId}\n操作 ${draft.operationId} · 输入 ${draft.inputId}\n${draft.preview}`,
            `Saved locally | ${draft.recordedPhase}/${draft.status} | Session ${draft.sessionId}\nOperation ${draft.operationId} | Input ${draft.inputId}\n${draft.preview}`,
          ),
        ),
        ...memory
          .filter(
            (draft) =>
              draft.locallyUnsent ||
              draft.pendingUploadClose ||
              draft.refusalWriteUnconfirmed ||
              !diskIds.has(draft.operationId),
          )
          .map((draft) => {
            const status = draft.pendingUploadClose
              ? textFor(
                  "本次未受理，原上传待处理",
                  "Input was not accepted. Original upload pending",
                )
              : draft.refusalWriteUnconfirmed
                ? textFor(
                    "原拒绝事实落盘未确认，原稿保留",
                    "Saving the refusal is unconfirmed. Draft retained",
                  )
                : draft.locallyUnsent
                  ? textFor(
                      "内存确认未上传，可在原连接恢复",
                      "No upload was started. Restore on the original connection",
                    )
                  : draft.localSaved
                    ? textFor("本地已保存", "Saved locally")
                    : textFor("内存保存未确认", "Local saving unconfirmed");
            const restore = draft.pendingUploadClose
              ? textFor(
                  `\n使用 /queue restore ${draft.operationId} 先关闭原上传再恢复；不会自动发送。`,
                  `\nUse /queue restore ${draft.operationId} to close the original upload and restore the draft. This will not send it.`,
                )
              : "";
            return `${status}${divider}${draft.phase}${divider}${textFor("会话", "Session")} ${draft.sessionId}\n${textFor("操作", "Operation")} ${draft.operationId}\n${draft.preview}${restore}`;
          }),
      ];
      report(
        lines.length
          ? lines.join("\n\n")
          : textFor(
              "没有待处理的本地保稿；不据此推断历史请求未发送。",
              "No pending local drafts. Check the original receipt to confirm earlier submissions.",
            ),
      );
    },
    (error: unknown) => {
      if (!currentScene()) return;
      report(
        (ascii
          ? errorText(error, "不可用", "Could not confirm the read of local drafts.")
          : "本地保稿读取未确认：" + (error instanceof Error ? error.message : "不可用")) +
          "\n" +
          memory
            .map((draft) => `${draft.phase}${divider}${draft.operationId}\n${draft.preview}`)
            .join("\n"),
      );
    },
  );
  report(
    textFor(
      "/queue show <操作ID> 查看原文/附件信息 · /queue check <操作ID> 原会话只读查证 · /queue restore <操作ID> 恢复明确未受理原稿 · /queue copy <操作ID> 预览复制为普通新稿 · /queue copy-edit <操作ID> 复制并修复不可确认的文件引用；未知原稿可能重复执行，不会自动发送 · /queue discard-refused <操作ID> 仅丢弃明确拒绝的本地副本。",
      "/queue show <operation-id> View the original text and attachments\n/queue check <operation-id> Look up the original receipt\n/queue restore <operation-id> Restore a draft that was not accepted\n/queue copy <operation-id> Preview a copy as a new draft\n/queue copy-edit <operation-id> Copy and fix unconfirmed file references\n/queue discard-refused <operation-id> Remove a confirmed refused local copy\nCopies are never sent automatically. Sending a copy of an unconfirmed draft can repeat the original operation.",
    ),
  );
}

export function handleQueueOriginalLookup(
  action: string | undefined,
  operationId: string,
  {
    daemon,
    report,
    captureMessageScene,
    onDaemonEvent,
    ascii,
    textFor,
    errorText,
  }: QueueOriginalLookupOptions,
): boolean {
  if (action === "show") {
    const viewOnly = textFor(
      "仅查看；不发送、不恢复旧授权。",
      "Preview only. Viewing does not send the draft or restore prior authorization.",
    );
    const memory = daemon.durableInputs.original(operationId);
    if (memory !== undefined) {
      const summary = daemon.durableInputs
        .list()
        .find((draft) => draft.operationId === operationId);
      const status = summary?.localSaved
        ? textFor(
            "本地已保存，客户端仍保留原稿",
            "Saved locally. The client still holds the original draft.",
          )
        : textFor(
            "客户端持有完整原稿，本地保存未确认；退出可能丢失",
            "The original draft is still in memory. Local saving is unconfirmed, and exiting may lose it.",
          );
      const session =
        summary === undefined ? textFor("未记录", "unrecorded") : JSON.stringify(summary.sessionId);
      report(
        `${status}\n${textFor("会话", "Session")} ${session}\n${textFor("操作", "Operation")} ${operationId}\n${originalBodyText(memory, { ...summary, memory: true }, ascii)}\n${viewOnly}`,
      );
      return true;
    }
    const currentScene = captureMessageScene();
    void daemon.durableInputs.readSaved(operationId).then(
      (saved) => {
        if (!currentScene()) return;
        if (saved === null) {
          report(
            textFor(
              "没有该本地临时副本；请查后台队列或会话历史，不据此重发。",
              "No local copy was found. Check the shared queue or session history before resending.",
            ),
          );
          return;
        }
        const original = saved.envelope;
        const identifiers = textFor(
          `本地原稿 · ${saved.recordedPhase}/${saved.status}\n会话 ${JSON.stringify(original.sessionId)}\n操作 ${original.operationId}\n输入 ${original.inputId} · 提交 ${original.submissionId} · 修订 ${original.revision}`,
          `Local draft | ${saved.recordedPhase}/${saved.status}\nSession ${JSON.stringify(original.sessionId)}\nOperation ${original.operationId}\nInput ${original.inputId} | Submission ${original.submissionId} | Revision ${original.revision}`,
        );
        const details = {
          mode: original.mode,
          ...(original.target === undefined ? {} : { target: original.target }),
          ...(original.workspaceRoot === undefined
            ? {}
            : { workspaceRoot: original.workspaceRoot }),
          ...(original.edit === undefined
            ? {}
            : { editPermissionCeiling: original.edit.input.permissionCeiling }),
          ...(saved.attempt === undefined
            ? {}
            : { attemptPermissionCeiling: saved.attempt.permissionCeiling }),
        };
        report(
          `${identifiers}\n${originalBodyText(original.body, details, ascii)}\n${ascii ? viewOnly : "仅查看；不发送、不恢复旧权限或宿主授权。"}`,
        );
      },
      (error: unknown) => {
        if (currentScene())
          report(
            errorText(error, "读取原稿未确认。", "Could not confirm the original draft read."),
          );
      },
    );
    return true;
  }
  if (action === "discard-refused") {
    void daemon.durableInputs.discardRefused(operationId).then(
      () => {
        onDaemonEvent({ kind: "input-notice-clear", operationId });
        report("已丢弃该明确拒绝的本地临时副本；后台队列、原会话及历史未改。");
      },
      (error: unknown) => report(error instanceof Error ? error.message : "本地原稿未丢弃。"),
    );
    return true;
  }
  if (action === "check") {
    const currentScene = captureMessageScene();
    void (async () => {
      const result = await daemon.inputQueue.check(daemon.durableInputs, operationId);
      if (!currentScene() || result === undefined) return;
      if (!result.sameSession) {
        report(
          `原会话 ${JSON.stringify(result.sessionId)} 的原操作已记录；` +
            (result.notice ?? "本地临时副本已清理。") +
            "任务是否完成请查看原会话队列。",
        );
        return;
      }
      if (result.body !== undefined && result.body.operation?.kind !== "init")
        report(result.body.text, "user", operationId);
      if (!currentScene()) return;
      onDaemonEvent({ kind: "input-notice-clear", operationId });
      if (currentScene())
        report(result.notice ?? "原操作已查回确认回执；如显示查回的原输入，没有重复发送。");
    })().catch((error: unknown) => {
      if (currentScene()) report(error instanceof Error ? error.message : "原操作未确认。");
    });
    return true;
  }
  return false;
}
