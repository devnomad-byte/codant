import { z } from "zod";

export const historyAttachmentGroupSchema = z.enum([
  "record",
  "contentParts",
  "images",
  "files",
  "facts",
]);
export const historyAttachmentFieldSchema = z.enum([
  "recordId",
  "userRecordId",
  "sessionId",
  "version",
  "type",
  "text",
  "path",
  "image.version",
  "image.storage",
  "image.sourceSessionId",
  "image.file",
  "image.mime",
  "image.sizeBytes",
  "image.detail",
  "image.sha256",
  "storage",
  "sourceSessionId",
  "file",
  "mime",
  "sizeBytes",
  "detail",
  "sha256",
  "kind",
  "taskId",
  "rootTaskId",
  "submissionId",
  "requestedPath",
  "status",
  "reason",
  "source.workspaceRoot",
  "source.logicalPath",
  "source.realPath",
  "source.version.size",
  "source.version.bytes",
  "source.version.digest",
  "read.startByte",
  "read.endByte",
  "read.sha256",
  "prefix.startByte",
  "prefix.endByte",
  "prefix.sha256",
  "prefix.complete",
  "projection.startByte",
  "projection.endByte",
  "projection.sha256",
]);
const position = {
  lineOffset: z.int().nonnegative(),
  group: historyAttachmentGroupSchema,
  index: z.int().nonnegative(),
};
/** Saved scalar text only; neither a filesystem locator nor a grant to fetch an asset. */
export const historyAttachmentFragmentSchema = z.strictObject({
  kind: z.literal("attachment"),
  ...position,
  field: historyAttachmentFieldSchema,
  textOffset: z.int().nonnegative(),
  text: z.string(),
});
export const historyAttachmentEndSchema = z.strictObject({
  kind: z.literal("attachmentEnd"),
  ...position,
  valid: z.boolean(),
  message: z.string().max(128).optional(),
});
export const historyAttachmentSchema = z.discriminatedUnion("kind", [
  historyAttachmentFragmentSchema,
  historyAttachmentEndSchema,
]);
export type HistoryAttachmentFragment = z.infer<typeof historyAttachmentFragmentSchema>;
export type HistoryAttachmentEnd = z.infer<typeof historyAttachmentEndSchema>;
export type HistoryAttachment = z.infer<typeof historyAttachmentSchema>;
export type HistoryAttachmentGroup = z.infer<typeof historyAttachmentGroupSchema>;
export type HistoryAttachmentField = z.infer<typeof historyAttachmentFieldSchema>;

type ScalarKind = "string" | "number" | "boolean";
const image = {
  version: "number",
  storage: "string",
  sourceSessionId: "string",
  file: "string",
  mime: "string",
  sizeBytes: "number",
  detail: "string",
  sha256: "string",
} as const;
/** Exact group/path/type allowlist shared with the streaming selector. No value packing. */
export const historyAttachmentFields: Readonly<
  Record<HistoryAttachmentGroup, Readonly<Partial<Record<HistoryAttachmentField, ScalarKind>>>>
> = {
  record: { recordId: "string", userRecordId: "string", sessionId: "string", version: "number" },
  contentParts: {
    type: "string",
    text: "string",
    "image.version": "number",
    "image.storage": "string",
    "image.sourceSessionId": "string",
    "image.file": "string",
    "image.mime": "string",
    "image.sizeBytes": "number",
    "image.detail": "string",
    "image.sha256": "string",
  },
  images: image,
  files: { path: "string" },
  facts: {
    kind: "string",
    version: "number",
    recordId: "string",
    userRecordId: "string",
    sessionId: "string",
    taskId: "string",
    rootTaskId: "string",
    submissionId: "string",
    requestedPath: "string",
    status: "string",
    reason: "string",
    text: "string",
    "source.workspaceRoot": "string",
    "source.logicalPath": "string",
    "source.realPath": "string",
    "source.version.size": "string",
    "source.version.bytes": "number",
    "source.version.digest": "string",
    "read.startByte": "number",
    "read.endByte": "number",
    "read.sha256": "string",
    "prefix.startByte": "number",
    "prefix.endByte": "number",
    "prefix.sha256": "string",
    "prefix.complete": "boolean",
    "projection.startByte": "number",
    "projection.endByte": "number",
    "projection.sha256": "string",
  },
};
