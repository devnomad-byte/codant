import { z } from "zod";
import { imageContentSchema } from "./image-reference-schema.js";
import { nativeSearchSchema } from "./native-search-schema.js";
import { unknownPrivateToolMarker } from "../model/tool-continuation.js";
import { chatReasoningSchema } from "./chat-reasoning-schema.js";
import { compactionAdoptionSchema } from "./compaction-adoption-schema.js";
import { sessionFileReferencesSchema } from "./file-attachment-schema.js";
import { assertUserFileAnchor, userFileAttachmentsSchema } from "./user-file-history.js";
import { sessionGuidanceSourceSchema } from "./session-guidance-schema.js";

const textPart = z.strictObject({ type: z.literal("text"), text: z.string() });
const imagePart = z.strictObject({
  type: z.literal("image"),
  mime: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  dataB64: z.string(),
  detail: z.enum(["auto", "low", "high", "original"]).optional(),
});
const toolCall = z.strictObject({ callId: z.string(), name: z.string(), arguments: z.string() });
const searchCall = z.strictObject({
  callId: z.string(),
  wire: z.enum(["openai-chat-completions", "anthropic-messages", "openai-responses"]),
  status: z.enum(["in_progress", "searching", "completed", "failed", "incomplete", "unknown"]),
  action: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("search"),
      query: z.string().optional(),
      queries: z.array(z.string()).optional(),
    }),
    z.strictObject({ type: z.literal("open_page"), url: z.string().nullable().optional() }),
    z.strictObject({ type: z.literal("find_in_page"), url: z.string(), pattern: z.string() }),
    z.strictObject({ type: z.literal("unknown") }),
  ]),
  results: z
    .array(
      z.strictObject({
        url: z.string(),
        title: z.string(),
        snippet: z.string().optional(),
        pageAge: z.string().optional(),
        encryptedContent: z.string().optional(),
      }),
    )
    .optional(),
  error: z.string().optional(),
});
const message = (inline: boolean) =>
  z.discriminatedUnion("role", [
    z.strictObject({ role: z.literal("system"), content: z.string() }),
    z.strictObject({
      role: z.literal("user"),
      content: inline
        ? z.union([z.string(), z.array(z.discriminatedUnion("type", [textPart, imagePart]))])
        : z.string(),
      ...(!inline ? { contentParts: imageContentSchema.optional() } : {}),
      files: sessionFileReferencesSchema.optional(),
      fileAttachments: userFileAttachmentsSchema.optional(),
    }),
    z.strictObject({
      role: z.literal("assistant"),
      content: z.string(),
      toolCalls: z.array(toolCall).optional(),
      searchCalls: z.array(searchCall).optional(),
      // 旧记录缺省仍兼容；存在但损坏时保留不可续接事实，不能默默脱壳。
      nativeSearch: nativeSearchSchema
        .optional()
        .catch(() => nativeSearchSchema.parse(unknownPrivateToolMarker())),
      chatReasoning: chatReasoningSchema.optional().catch(undefined),
    }),
    z.strictObject({
      role: z.literal("tool"),
      content: z.string(),
      toolCallId: z.string(),
      name: z.string(),
      ...(!inline ? { contentParts: imageContentSchema.optional() } : {}),
    }),
  ]);
const item = (inline: boolean) =>
  z
    .strictObject({
      id: z.string().min(1),
      createdAt: z.number().int().nonnegative(),
      source: z.enum([
        "user",
        "assistant",
        "tool",
        "system",
        "compaction-summary",
        "retained-injection",
        "model-repair",
      ]),
      message: message(inline),
      guidance: sessionGuidanceSourceSchema.optional(),
    })
    .refine(
      (value) =>
        value.message.role ===
        (value.source === "compaction-summary"
          ? "user"
          : value.source === "retained-injection"
            ? "system"
            : value.source === "model-repair"
              ? "tool"
              : value.source),
      "模型视图来源与消息角色不符",
    )
    .refine((value) => {
      if (
        value.guidance !== undefined &&
        (value.source !== "user" || value.guidance.userRecordId !== value.id)
      )
        return false;
      if (value.message.role !== "user") return true;
      try {
        assertUserFileAnchor(value.message, value.id);
        return value.message.files === undefined || value.source === "user";
      } catch {
        return false;
      }
    }, "模型视图附件须属于原用户记录");

const sessionId = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value !== "." &&
      value !== ".." &&
      !/[\0/\\:<>"|?*]/u.test(value) &&
      !value.includes(".arc-") &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value),
  );
const hash = z.string().regex(/^[a-f0-9]{64}$/u);

const viewFields = {
  kind: z.literal("codant-model-view"),
  sessionId,
  createdAt: z.number().int().nonnegative(),
  sourceSnapshot: z.string(),
  input: z.strictObject({
    algorithm: z.literal("sha256-json-v1"),
    hash,
    messageCount: z.number().int().positive(),
  }),
};
export const modelViewSchema = z
  .discriminatedUnion("version", [
    z.strictObject({ version: z.literal(1), ...viewFields, history: z.array(item(true)).min(1) }),
    z.strictObject({ version: z.literal(2), ...viewFields, history: z.array(item(false)).min(1) }),
  ])
  .refine(
    (value) =>
      value.history.every(
        (item) =>
          (item.guidance === undefined || item.guidance.activity.sessionId === value.sessionId) &&
          (item.message.role !== "user" ||
            (item.message.fileAttachments ?? []).every(
              (fact) => fact.sessionId === value.sessionId,
            )),
      ),
    "模型视图附件不属于本会话",
  )
  .refine((value) => {
    const prefix = `${value.sessionId}.arc-`;
    const suffix = value.sourceSnapshot.slice(prefix.length, -6);
    return (
      value.sourceSnapshot.startsWith(prefix) &&
      value.sourceSnapshot.endsWith(".jsonl") &&
      /^[1-9]\d*$/u.test(suffix) &&
      Number.isSafeInteger(Number(suffix))
    );
  }, "原始快照定位不属于本会话");

const referenceFields = {
  sessionId,
  file: z.string(),
  hashAlgorithm: z.literal("sha256-utf8-v1"),
  hash,
  bytes: z.number().int().positive(),
};
export const modelViewReferenceSchema = z
  .discriminatedUnion("version", [
    z.strictObject({ version: z.literal(1), ...referenceFields }),
    z.strictObject({
      version: z.literal(2),
      ...referenceFields,
      adoption: compactionAdoptionSchema,
    }),
  ])
  .refine(
    (value) =>
      value.file.startsWith(`${value.sessionId}.`) &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/u.test(
        value.file.slice(value.sessionId.length + 1),
      ),
    "模型视图文件名不属于本会话",
  )
  .refine((value) => {
    if (value.version === 1) return true;
    const prefix = `${value.sessionId}.arc-`;
    const snapshot = value.adoption.sourceSnapshot;
    const suffix = snapshot.slice(prefix.length, -6);
    return (
      snapshot.startsWith(prefix) &&
      snapshot.endsWith(".jsonl") &&
      /^[1-9]\d*$/u.test(suffix) &&
      Number.isSafeInteger(Number(suffix))
    );
  }, "采用快照不属于本会话");

export type ModelView = z.infer<typeof modelViewSchema>;
export type ModelViewReference = z.infer<typeof modelViewReferenceSchema>;
export type AdoptedModelViewReference = Extract<ModelViewReference, { version: 2 }>;
