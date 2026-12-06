import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { ConfigError } from "../model/types.js";
import type { FileAttachmentFact } from "../context/file-attachment-schema.js";
import { userFileSidecarSchema } from "../context/user-file-history.js";
import type { SessionEntry } from "./session-types.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { ToolReadOwner } from "./tool-read.js";
import { envelopesOf, messageOfEnvelope } from "./history-manager.js";
import type { HistoryEnvelope } from "./history-manager.js";
import { SESSION_GUIDANCE_RECORD_BYTES } from "./session-guidance-reader.js";

type Pending = NonNullable<SessionEntry["pendingHistory"]>;
interface IssuedAttachments {
  readonly entry: SessionEntry;
  readonly session: SessionEntry["session"];
  readonly history: SessionEntry["session"]["history"];
  readonly writer: NonNullable<SessionEntry["historyWriter"]>;
  readonly execution: ExecutionLease;
  readonly item: HistoryEnvelope;
  readonly index: number;
  readonly user: Extract<HistoryEnvelope["message"], { role: "user" }>;
  readonly content: HistoryEnvelope["message"]["content"];
  readonly directory: string;
  readonly workspaceRoot: string;
  readonly submissionId: string;
  readonly bytes: string;
  readonly payload: ReturnType<typeof userFileSidecarSchema.parse>;
}
const issuedAttachments = new WeakMap<Pending, IssuedAttachments>();

interface CapturedFileInput extends Omit<IssuedAttachments, "bytes" | "payload"> {
  readonly readOwner: ToolReadOwner;
  readonly scope: object;
  readonly filesJSON: string;
}
const capturedInputs = new WeakMap<object, CapturedFileInput>();
const failedInputs = new WeakMap<SessionEntry, CapturedFileInput>();

export function hasPendingSessionFileInput(entry: SessionEntry): boolean {
  return failedInputs.has(entry);
}

function assertCapturedInput(input: CapturedFileInput): void {
  const { entry, session, history, writer, execution, item, index } = input;
  const anchors = envelopesOf(history).filter((record) => record.id === item.id);
  if (
    entry.session !== session ||
    session.history !== history ||
    entry.historyWriter !== writer ||
    entry.execution !== execution ||
    session.taskId !== execution.taskId ||
    session.submissionId !== input.submissionId ||
    writer.sessionId !== session.id ||
    writer.dir !== input.directory ||
    resolve(session.workspaceRoot) !== input.workspaceRoot ||
    entry.scout !== input.scope ||
    entry.scout.readResources !== input.readOwner ||
    history[index] !== item.message ||
    item.message.content !== input.content ||
    anchors.length !== 1 ||
    anchors[0]?.source !== "user" ||
    anchors[0]?.message !== input.user ||
    item.message !== input.user ||
    JSON.stringify(input.user.files) !== input.filesJSON
  )
    throw new ConfigError("失败附件的原用户、顺序或宿主owner已变化，原历史保留");
}

/** Host token is captured before raw persistence; it carries no new read or replay authority. */
export function captureSessionFileInput(
  directory: string,
  entry: SessionEntry,
  execution: ExecutionLease,
  userRecordId: string,
  readOwner: ToolReadOwner,
  scope: object,
): object {
  const session = entry.session,
    history = session.history,
    writer = entry.historyWriter;
  const anchors = envelopesOf(history).filter((record) => record.id === userRecordId);
  const item = anchors[0];
  if (
    anchors.length !== 1 ||
    item?.source !== "user" ||
    item.message.role !== "user" ||
    item.message.files === undefined ||
    item.message.fileAttachments !== undefined ||
    writer === undefined ||
    session.submissionId === undefined ||
    failedInputs.has(entry) ||
    entry.pendingHistory !== undefined ||
    entry.persistedMessages !== history.length - 1 ||
    writer.hasUnconfirmedWork
  )
    throw new ConfigError("失败附件恢复缺原用户或保存owner，未读取，未派模型");
  const input: CapturedFileInput = {
    entry,
    session,
    history,
    writer,
    execution,
    item,
    index: history.indexOf(item.message),
    user: item.message,
    content: item.message.content,
    directory: resolve(directory),
    workspaceRoot: resolve(session.workspaceRoot),
    submissionId: session.submissionId,
    readOwner,
    scope,
    filesJSON: JSON.stringify(item.message.files),
  };
  assertCapturedInput(input);
  const token = Object.freeze({});
  capturedInputs.set(token, input);
  return token;
}

/** Preserve the original failure and only accepted storage; never rerun the former submission. */
export function failSessionFileInput(token: object, cause: unknown): never {
  try {
    const input = capturedInputs.get(token);
    capturedInputs.delete(token);
    if (input === undefined) throw new ConfigError("失败附件恢复缺原宿主token");
    const current = input.history[input.index];
    if (!(
      current?.role === "user" &&
      current.fileAttachments !== undefined &&
      envelopesOf([current])[0]?.id === input.item.id
    )) {
      assertCapturedInput(input);
      const pending = input.entry.pendingHistory;
      if (pending === undefined || !issuedAttachments.has(pending)) {
        failedInputs.set(input.entry, input);
        prepareFailedSessionFileAttachments(input.entry);
      }
    }
  } catch (failure) {
    throw new AggregateError([cause, failure], "原附件失败及保存归属均未确认", { cause });
  }
  throw cause;
}

/** After the original raw and read owner settle, issue empty failed facts rather than reread. */
export function prepareFailedSessionFileAttachments(entry: SessionEntry): void {
  const input = failedInputs.get(entry);
  if (input === undefined) return;
  assertCapturedInput(input);
  if (entry.pendingHistory !== undefined || entry.persistedMessages < input.history.length) return;
  if (
    entry.persistedMessages !== input.history.length ||
    input.writer.hasUnconfirmedWork ||
    input.user.fileAttachments !== undefined ||
    entry.pendingCompaction?.applied === false
  )
    throw new ConfigError("失败附件的原保存尚未确认，未补写事实");
  input.readOwner.assertSettled(input.scope);
  const files = input.user.files;
  if (files === undefined) throw new ConfigError("失败附件原路径已变化，未补写事实");
  const payload = userFileSidecarSchema.parse({
    ts: Date.now(),
    role: "system",
    name: "codant_user_file_attachments",
    version: 1,
    sessionId: input.session.id,
    userRecordId: input.item.id,
    files,
    facts: files.map((file) => ({
      kind: "file-attachment",
      version: 1,
      recordId: randomUUID(),
      userRecordId: input.item.id,
      sessionId: input.session.id,
      taskId: input.execution.taskId,
      rootTaskId: input.execution.taskId,
      submissionId: input.submissionId,
      requestedPath: file.path,
      status: "failed",
      text: "",
      reason: "本轮附件读取或保存未确认，正文未交付模型；原资源现已收束，未重新读取旧文件。",
    })),
  });
  const pending = {
    end: entry.persistedMessages,
    context: false,
    payload: JSON.stringify(payload) + "\n",
  };
  issuedAttachments.set(pending, { ...input, bytes: pending.payload, payload });
  entry.pendingHistory = pending;
  assertPendingSessionFileAttachments(entry, pending);
  failedInputs.delete(entry);
}

/** No generic 64MiB batch parsing: only this host's issued sidecar has recovery metadata. */
export function assertPendingSessionFileAttachments(entry: SessionEntry, pending: Pending): void {
  const issued = issuedAttachments.get(pending);
  if (issued === undefined) return;
  const { session, history, writer, execution, item, payload, index } = issued;
  const anchors = envelopesOf(history).filter((record) => record.id === payload.userRecordId);
  if (
    issued.entry !== entry ||
    entry.pendingHistory !== pending ||
    entry.session !== session ||
    session.history !== history ||
    entry.historyWriter !== writer ||
    entry.execution !== execution ||
    writer.sessionId !== payload.sessionId ||
    session.id !== payload.sessionId ||
    session.taskId !== execution.taskId ||
    session.submissionId !== issued.submissionId ||
    writer.dir !== issued.directory ||
    resolve(session.workspaceRoot) !== issued.workspaceRoot ||
    entry.persistedMessages !== pending.end ||
    pending.context ||
    pending.end > history.length ||
    pending.payload !== issued.bytes ||
    history[index] !== item.message ||
    item.message.content !== issued.content ||
    anchors.length !== 1 ||
    anchors[0]?.source !== "user" ||
    anchors[0]?.message !== item.message ||
    item.message.role !== "user" ||
    item.message.fileAttachments !== undefined ||
    JSON.stringify(item.message.files) !== JSON.stringify(payload.files)
  )
    throw new ConfigError("附件恢复的原批次、用户锚点或owner变化，原批次保留，未恢复模型");
}

/** Called only after the same writer has confirmed its original bytes, including cancellation. */
export function confirmPendingSessionFileAttachments(entry: SessionEntry, pending: Pending): void {
  const issued = issuedAttachments.get(pending);
  if (issued === undefined) return;
  assertPendingSessionFileAttachments(entry, pending);
  if (issued.writer.hasUnconfirmedWork)
    throw new ConfigError("附件原追加尚未确认，原批次保留，未回贴事实");
  issued.history[issued.index] = messageOfEnvelope(issued.item, {
    ...issued.user,
    fileAttachments: issued.payload.facts,
  });
  issuedAttachments.delete(pending);
}

/** Confirm one original host batch; ordinary raw history is never overwritten or backfilled. */
export async function appendSessionFileAttachments(
  directory: string,
  entry: SessionEntry,
  execution: ExecutionLease,
  userRecordId: string,
  facts: readonly FileAttachmentFact[],
): Promise<string> {
  execution.assertCurrent();
  const session = entry.session;
  const history = session.history;
  const matching = envelopesOf(history).filter((item) => item.id === userRecordId);
  const item = matching[0];
  const writer = entry.historyWriter;
  if (
    matching.length !== 1 ||
    item?.source !== "user" ||
    item.message.role !== "user" ||
    item.message.files === undefined ||
    item.message.fileAttachments !== undefined ||
    writer === undefined ||
    writer.dir !== resolve(directory) ||
    writer.sessionId !== session.id ||
    entry.execution !== execution ||
    session.taskId !== execution.taskId ||
    session.submissionId === undefined ||
    entry.pendingHistory !== undefined ||
    entry.pendingCompaction?.applied === false ||
    entry.persistedMessages !== history.length ||
    writer.hasUnconfirmedWork
  )
    throw new ConfigError("原用户输入或追加owner尚未确认，附件未保存，未派模型");
  const payload = userFileSidecarSchema.parse({
    ts: Date.now(),
    role: "system",
    name: "codant_user_file_attachments",
    version: 1,
    sessionId: session.id,
    userRecordId,
    files: item.message.files,
    facts,
  });
  if (
    payload.facts.some(
      (fact) =>
        fact.taskId !== execution.taskId ||
        fact.rootTaskId !== execution.taskId ||
        fact.submissionId !== session.submissionId ||
        (fact.source !== undefined && fact.source.workspaceRoot !== resolve(session.workspaceRoot)),
    )
  )
    throw new ConfigError("附件事实不属于原执行轮次或工作区，未保存，未派模型");
  const pending = {
    end: entry.persistedMessages,
    context: false,
    payload: JSON.stringify(payload) + "\n",
  };
  if (
    item.guidance !== undefined &&
    Buffer.byteLength(pending.payload) > SESSION_GUIDANCE_RECORD_BYTES
  )
    throw new ConfigError("原指导附件审计超查回界限，未接受截断记录");
  issuedAttachments.set(pending, {
    entry,
    session,
    history,
    writer,
    execution,
    item,
    index: history.indexOf(item.message),
    user: item.message,
    content: item.message.content,
    payload,
    directory: resolve(directory),
    workspaceRoot: resolve(session.workspaceRoot),
    submissionId: session.submissionId,
    bytes: pending.payload,
  });
  entry.pendingHistory = pending;
  assertPendingSessionFileAttachments(entry, pending);
  await writer.append(pending.payload);
  confirmPendingSessionFileAttachments(entry, pending);
  delete entry.pendingHistory;
  execution.assertCurrent();
  return createHash("sha256").update(pending.payload).digest("hex");
}
