import { sessionTaskAcceptedNotificationSchema } from "@codant/api/protocol";

import type { PendingHistoryRequest, TuiDaemonEvent } from "./daemon-types.js";
import type { HeldQueue } from "./daemon-sender-state.js";

export function asciiSubmissionDetail(message: string): string {
  let output = "";
  for (const character of message) {
    const visible = character.replace(
      /[^ -~]/g,
      (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
    );
    if (output.length + visible.length > 256) return output + "...";
    output += visible;
  }
  return output;
}

/** Only the original correlated request may acquire or display a daemon receipt. */
export function receiveSubmission(
  request: PendingHistoryRequest,
  value: unknown,
  notify: (event: TuiDaemonEvent) => void,
): boolean {
  const result = sessionTaskAcceptedNotificationSchema.safeParse(value);
  if (
    !result.success ||
    result.data.sessionId !== request.sessionId ||
    result.data.submissionId !== request.submissionId ||
    result.data.taskId !== result.data.rootTaskId
  )
    return false;
  if (request.receipt !== undefined) {
    if (
      request.receipt.taskId !== result.data.taskId ||
      request.receipt.createdAt !== result.data.createdAt
    )
      throw new Error("原提交收到冲突的受理定位；请按原 UUID 查询。");
    return true;
  }
  request.receipt = result.data;
  notify({
    kind: "system",
    text:
      "已受理（执行状态由后台确认）\n任务：" +
      result.data.taskId +
      "\n根任务：" +
      result.data.rootTaskId +
      "\n提交：" +
      result.data.submissionId +
      "\n查看：/ants " +
      result.data.taskId,
    asciiText:
      "Accepted by daemon.\nTask: " +
      result.data.taskId +
      "\nRoot task: " +
      result.data.rootTaskId +
      "\nSubmission: " +
      result.data.submissionId +
      "\nView: /ants " +
      result.data.taskId,
  });
  return true;
}

export function submissionLookup(request: PendingHistoryRequest): string {
  return request.receipt === undefined
    ? "/ants --submission " + request.submissionId
    : "/ants " + request.receipt.taskId;
}

export function reportHeldSubmission(
  hold: HeldQueue,
  count: number,
  notify: (event: TuiDaemonEvent) => void,
): void {
  notify({
    kind: "system",
    text:
      "请求收尾未确认：" +
      hold.reason +
      (hold.reason.endsWith("。") ? "" : "。") +
      "已显示回答保留，后续发送已暂停；已保留 " +
      count +
      " 条未发送消息。输入 /resume 查看当前现场；原请求和历史收束确认前保持暂停（不会重发已尝试的输入）。",
    asciiText:
      (hold.asciiReason ??
        "Request or history completion is unconfirmed. Details: " +
          asciiSubmissionDetail(hold.reason)) +
      "\nReplies stay visible. Unsent inputs paused: " +
      count +
      ". Check with /resume. Previously attempted inputs are not resent.",
  });
  const request = hold.request;
  if (request?.submissionId === undefined) return;
  const lookup = submissionLookup(request);
  notify({
    kind: "system",
    text:
      (request.receipt !== undefined
        ? "已受理任务的收尾尚未确认，不会重发。"
        : hold.daemonPending === true
          ? "后台尚未返回任务 ID；不会自动重发。"
          : "受理结果未知；查询不到仅表示尚无已建根任务，不会自动重发。") +
      "\n补查：" +
      lookup,
    asciiText:
      (request.receipt !== undefined
        ? "Task accepted. Final status is unconfirmed."
        : hold.daemonPending === true
          ? "The daemon has not returned a task ID yet."
          : "Daemon acceptance is unknown. An empty lookup does not confirm failure.") +
      "\nCheck: " +
      lookup,
  });
}
