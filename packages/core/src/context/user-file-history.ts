import { z } from "zod";

import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import type { HistoryEnvelope } from "../ant/history-manager.js";
import { fileAttachmentFactSchema, sessionFileReferencesSchema } from "./file-attachment-schema.js";

type UserMessage = Extract<NeutralMessage, { role: "user" }>;
const id = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !/[\0\r\n]/u.test(value) &&
      Buffer.byteLength(value) <= 256 &&
      Buffer.from(value, "utf8").toString("utf8") === value,
  );
export const userFileAttachmentsSchema = z.array(fileAttachmentFactSchema).max(8).readonly();
const taskUserIdentity = z
  .object({
    role: z.literal("user"),
    recordId: id,
    source: z.literal("session-task-history"),
    version: z.literal(1),
    sessionId: id,
    taskId: id,
    agentId: id,
    generation: z.int().nonnegative(),
    submissionId: z.string().uuid().optional(),
  })
  .passthrough();

/** Local user metadata; a missing facts array denotes an unconfirmed original attachment batch. */
export const userFileStateSchema = z
  .strictObject({
    files: sessionFileReferencesSchema,
    fileAttachments: userFileAttachmentsSchema.optional(),
  })
  .superRefine((state, ctx) => {
    if (state.fileAttachments === undefined) return;
    const first = state.fileAttachments[0];
    if (state.files.length !== state.fileAttachments.length)
      ctx.addIssue({ code: "custom", message: "附件事实须覆盖原有序文件选择" });
    const records = new Set<string>();
    for (const [index, fact] of state.fileAttachments.entries()) {
      if (fact.requestedPath !== state.files[index]?.path || records.has(fact.recordId))
        ctx.addIssue({ code: "custom", message: "附件路径次序或记录身份不符" });
      records.add(fact.recordId);
      if (
        first !== undefined &&
        (fact.userRecordId !== first.userRecordId ||
          fact.sessionId !== first.sessionId ||
          fact.taskId !== first.taskId ||
          fact.rootTaskId !== first.rootTaskId ||
          fact.submissionId !== first.submissionId)
      )
        ctx.addIssue({ code: "custom", message: "附件须来自同原用户和执行轮次" });
    }
  })
  .readonly();

export const userFileSidecarSchema = z
  .strictObject({
    ts: z.int().nonnegative(),
    role: z.literal("system"),
    name: z.literal("codant_user_file_attachments"),
    version: z.literal(1),
    sessionId: id,
    userRecordId: id,
    files: sessionFileReferencesSchema,
    facts: userFileAttachmentsSchema,
  })
  .superRefine((record, ctx) => {
    const state = userFileStateSchema.safeParse({
      files: record.files,
      fileAttachments: record.facts,
    });
    if (!state.success) ctx.addIssue({ code: "custom", message: "附件侧记录与原选择不符" });
    for (const fact of record.facts)
      if (fact.sessionId !== record.sessionId || fact.userRecordId !== record.userRecordId)
        ctx.addIssue({ code: "custom", message: "附件侧记录的原会话或用户锚点不符" });
  })
  .readonly();

/** New metadata is strict; legacy files-free records keep their original decode behavior. */
export function readUserFileFields(
  value: unknown,
  sessionId: string,
): Pick<UserMessage, "files"> | undefined {
  if (typeof value !== "object" || value === null || !("files" in value)) return undefined;
  try {
    const record = z
      .object({
        role: z.literal("user"),
        recordId: id,
        ts: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        content: z.string(),
        files: sessionFileReferencesSchema,
        compacted: z.literal(false).optional(),
        source: z.literal("session-task-history").optional(),
        executionOrigin: z.literal("exec").optional(),
        sessionId: id.optional(),
        taskId: id.optional(),
        submissionId: z.string().uuid().optional(),
      })
      .passthrough()
      .parse(value);
    if (record.source !== undefined && taskUserIdentity.parse(record).sessionId !== sessionId)
      throw new ConfigError("文件选择的原会话身份不符");
    return { files: record.files };
  } catch (cause) {
    throw new ConfigError("原用户文件选择损坏，原历史保留，未恢复为无附件输入", { cause });
  }
}

export function isUserFileSidecar(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    value.name === "codant_user_file_attachments"
  );
}

export function assertUserFileAnchor(
  message: { readonly files?: unknown; readonly fileAttachments?: unknown },
  recordId: string,
  sessionId?: string,
): void {
  if (message.files === undefined) {
    if (message.fileAttachments !== undefined)
      throw new ConfigError("附件没有原用户文件选择，未交付模型");
    return;
  }
  const state = userFileStateSchema.parse({
    files: message.files,
    ...(message.fileAttachments === undefined ? {} : { fileAttachments: message.fileAttachments }),
  });
  for (const fact of state.fileAttachments ?? [])
    if (fact.userRecordId !== recordId || (sessionId !== undefined && fact.sessionId !== sessionId))
      throw new ConfigError("附件事实不属于原用户或会话，未交付模型");
}

/** The host sidecar is data attached to the same user, never a second user or a system instruction. */
export function restoreUserFileSidecars(
  items: readonly HistoryEnvelope[],
  records: readonly unknown[],
  sessionId: string,
): HistoryEnvelope[] {
  const result = [...items];
  const anchors = new Map<string, number>();
  const taskAnchors = new Map<string, z.infer<typeof taskUserIdentity>>();
  for (const value of records) {
    if (
      typeof value !== "object" ||
      value === null ||
      !("files" in value) ||
      !("source" in value) ||
      value.source !== "session-task-history"
    )
      continue;
    let identity: z.infer<typeof taskUserIdentity>;
    try {
      identity = taskUserIdentity.parse(value);
    } catch (cause) {
      throw new ConfigError("文件选择的原任务身份损坏，原历史保留", { cause });
    }
    if (identity.sessionId !== sessionId || taskAnchors.has(identity.recordId))
      throw new ConfigError("文件选择的原会话或用户身份不符，原历史保留");
    taskAnchors.set(identity.recordId, identity);
  }
  for (const [index, item] of result.entries()) {
    if (item.message.role !== "user" || item.message.files === undefined) continue;
    assertUserFileAnchor(item.message, item.id, sessionId);
    if (item.source !== "user" || anchors.has(item.id))
      throw new ConfigError("文件选择的原用户锚点重复或来源不符，原历史保留");
    anchors.set(item.id, index);
  }
  const attached = new Set<string>();
  for (const value of records) {
    if (!isUserFileSidecar(value)) continue;
    let sidecar: z.infer<typeof userFileSidecarSchema>;
    try {
      sidecar = userFileSidecarSchema.parse(value);
    } catch (cause) {
      throw new ConfigError("附件侧记录损坏，原历史保留，未恢复为无附件输入", { cause });
    }
    const index = anchors.get(sidecar.userRecordId);
    const item = index === undefined ? undefined : result[index];
    const identity = taskAnchors.get(sidecar.userRecordId);
    if (
      index === undefined ||
      sidecar.sessionId !== sessionId ||
      item?.message.role !== "user" ||
      item.message.files === undefined ||
      item.message.fileAttachments !== undefined ||
      attached.has(sidecar.userRecordId) ||
      JSON.stringify(item.message.files) !== JSON.stringify(sidecar.files) ||
      (identity !== undefined &&
        sidecar.facts.some(
          (fact) =>
            fact.taskId !== identity.taskId ||
            fact.rootTaskId !== identity.taskId ||
            (identity.submissionId !== undefined && fact.submissionId !== identity.submissionId),
        ))
    )
      throw new ConfigError("附件侧记录缺唯一原用户选择，原历史保留，未恢复");
    attached.add(sidecar.userRecordId);
    result[index] = {
      ...item,
      message: { ...item.message, fileAttachments: sidecar.facts },
    };
  }
  return result;
}
