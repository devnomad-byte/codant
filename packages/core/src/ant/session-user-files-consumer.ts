import { ConfigError } from "../model/types.js";
import { userFileStateSchema } from "../context/user-file-history.js";
import { envelopesOf } from "./history-manager.js";
import type { WorkerMessageInput } from "./worker-types.js";

/** Reuse exactly the original confirmed host user; never append a second human input. */
export function adoptRecordedSessionUser(input: WorkerMessageInput): boolean {
  const recordId = input.recordedUserRecordId;
  if (recordId === undefined) return false;
  const matching = envelopesOf(input.history).filter((item) => item.id === recordId);
  const item = matching[0];
  if (
    input.mailboxOnly ||
    matching.length !== 1 ||
    item?.source !== "user" ||
    item.message.role !== "user" ||
    input.history.at(-1) !== item.message
  )
    throw new ConfigError("原附件用户记录身份不符，未派模型");
  const state = userFileStateSchema.parse({
    files: item.message.files,
    fileAttachments: item.message.fileAttachments,
  });
  if (
    state.fileAttachments === undefined ||
    state.fileAttachments.some(
      (fact) =>
        fact.userRecordId !== recordId ||
        fact.sessionId !== input.sessionId ||
        fact.taskId !== input.taskId ||
        fact.rootTaskId !== input.taskId,
    )
  )
    throw new ConfigError("原附件事实尚未保存或执行归属不符，未派模型");
  return true;
}
