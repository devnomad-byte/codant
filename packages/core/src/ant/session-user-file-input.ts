import { randomUUID } from "node:crypto";
import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import { fileAttachmentFactSchema } from "../context/file-attachment-schema.js";
import { appendSessionHistory, envelopesOf } from "./history-manager.js";
import {
  appendSessionFileAttachments,
  captureSessionFileInput,
  failSessionFileInput,
} from "./session-file-history.js";
import { readSessionFileReferences } from "./session-file-reader.js";
import type { SessionFileReadContext } from "./session-file-reader.js";
import type { SessionEntry } from "./session-types.js";

/** Original user/read/sidecar path, also preserving a host-assigned guidance user identity. */
export async function recordSessionUserFiles(
  entry: SessionEntry,
  user: Extract<NeutralMessage, { role: "user" }>,
  directory: string,
  context: SessionFileReadContext,
): Promise<{ userRecordId: string; attachmentSha256: string }> {
  const { execution, turn, readOwner, scope } = context;
  execution.assertCurrent();
  turn.assertSourceCurrent();
  const session = entry.session;
  const history = session.history;
  const submissionId = session.submissionId;
  if (
    user.files === undefined ||
    user.fileAttachments !== undefined ||
    entry.execution !== execution ||
    turn.execution !== execution ||
    session.taskId !== execution.taskId ||
    submissionId === undefined ||
    entry.scout.readResources !== readOwner ||
    scope !== entry.scout
  )
    throw new ConfigError("原文件输入缺完整宿主轮次归属，未读取，未派模型");
  const original = envelopesOf([user])[0];
  if (original === undefined) throw new ConfigError("原用户输入缺历史锚点");
  history.push(user);
  const captured = captureSessionFileInput(
    directory,
    entry,
    execution,
    original.id,
    readOwner,
    scope,
  );
  try {
    execution.assertCurrent();
    await appendSessionHistory(directory, session.id, entry, execution.signal);
    execution.assertCurrent();
    turn.assertSourceCurrent();
    if (
      entry.session !== session ||
      session.history !== history ||
      entry.persistedMessages !== history.length ||
      entry.pendingHistory !== undefined ||
      entry.historyWriter?.hasUnconfirmedWork !== false
    )
      throw new ConfigError("原用户输入保存未确认，未读取文件，未派模型");
    const evidence = await readSessionFileReferences(user.files, context);
    execution.assertCurrent();
    turn.assertSourceCurrent();
    if (
      entry.session !== session ||
      session.history !== history ||
      session.submissionId !== submissionId ||
      history.at(-1) !== user
    )
      throw new ConfigError("文件读取后原用户现场变化，原历史保留，未派模型");
    const facts = evidence.map((item) =>
      fileAttachmentFactSchema.parse({
        ...item,
        kind: "file-attachment",
        version: 1,
        recordId: randomUUID(),
        userRecordId: original.id,
        sessionId: session.id,
        taskId: execution.taskId,
        rootTaskId: execution.taskId,
        submissionId,
      }),
    );
    const attachmentSha256 = await appendSessionFileAttachments(
      directory,
      entry,
      execution,
      original.id,
      facts,
    );
    execution.assertCurrent();
    turn.assertSourceCurrent();
    return { userRecordId: original.id, attachmentSha256 };
  } catch (cause) {
    failSessionFileInput(captured, cause);
  }
}
