import { z } from "zod";
import { historyAttachmentSchema } from "@codant/core/history-attachment";
import {
  sessionHistoryReadParamsSchema,
  sessionHistoryReadResponseSchema,
} from "./session-history-protocol.js";
import type { SessionHistoryReadResponse } from "./session-history-protocol.js";

/** Explicit read opt-in keeps the original strict request and response unchanged. */
export const sessionHistoryAttachmentReadParamsSchema = sessionHistoryReadParamsSchema.extend({
  includeAttachments: z.literal(true),
});
export const sessionHistoryAttachmentReadResponseSchema = sessionHistoryReadResponseSchema
  .omit({ fragments: true })
  .extend({
    attachments: z.literal(true),
    fragments: z
      .array(
        z.union([
          sessionHistoryReadResponseSchema.shape.fragments.element,
          historyAttachmentSchema,
        ]),
      )
      .max(64),
  });
export type SessionHistoryAttachmentReadParams = z.infer<
  typeof sessionHistoryAttachmentReadParamsSchema
>;
export type SessionHistoryAttachmentReadResponse = z.infer<
  typeof sessionHistoryAttachmentReadResponseSchema
>;

const sourceText = {
  kind: z.literal("zhipuSource"),
  lineOffset: z.int().nonnegative(),
  textOffset: z.int().nonnegative(),
  text: z.string(),
};
const absentIndex = z.never().optional();
const sourceFragment = z.union([
  z.strictObject({
    ...sourceText,
    batchIndex: absentIndex,
    entryIndex: absentIndex,
    issueIndex: absentIndex,
    field: z.enum(["version", "state", "responseComplete", "omittedBatches"]),
  }),
  z.strictObject({
    ...sourceText,
    batchIndex: z.int().min(0).max(7),
    entryIndex: absentIndex,
    issueIndex: absentIndex,
    field: z.enum(["batch.kind", "batch.omittedEntries"]),
  }),
  z.strictObject({
    ...sourceText,
    batchIndex: z.int().min(0).max(7),
    entryIndex: z.int().min(0).max(49),
    issueIndex: absentIndex,
    field: z.enum(["entry.kind", "refer", "link", "title", "media", "publish_date", "icon"]),
  }),
  z.strictObject({
    ...sourceText,
    batchIndex: z.int().min(0).max(7),
    entryIndex: z.int().min(0).max(49),
    issueIndex: z.int().min(0).max(6),
    field: z.enum(["issue.field", "issue.reason"]),
  }),
]);
const sourceEnd = z.strictObject({
  kind: z.literal("zhipuSourceEnd"),
  lineOffset: z.int().nonnegative(),
  valid: z.boolean(),
  message: z.string().max(128).optional(),
});
/** Source observations require an explicit opt-in; older strict clients see the old page. */
export const sessionHistorySourceReadParamsSchema = sessionHistoryAttachmentReadParamsSchema.extend(
  {
    includeSearchSources: z.literal(true),
  },
);
export const sessionHistorySourceReadResponseSchema = sessionHistoryAttachmentReadResponseSchema
  .omit({ fragments: true })
  .extend({
    sourceDetails: z.literal(true),
    fragments: z
      .array(
        z.union([
          sessionHistoryReadResponseSchema.shape.fragments.element,
          historyAttachmentSchema,
          sourceFragment,
          sourceEnd,
        ]),
      )
      .max(64),
  });
export type SessionHistorySourceReadResponse = z.infer<
  typeof sessionHistorySourceReadResponseSchema
>;
export type SessionHistoryBrowseResponse =
  | SessionHistoryReadResponse
  | SessionHistoryAttachmentReadResponse
  | SessionHistorySourceReadResponse;

export const HISTORY_IMAGE_CHUNK_BYTES = 8 * 1024;
export const HISTORY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const historyImageHandle = z.string().min(1).max(128);
const historyImagePosition = {
  lineOffset: z.int().nonnegative(),
  partIndex: z.int().min(0).max(2047),
};
const historyImagePreview = {
  handle: historyImageHandle,
  previewId: z.uuid(),
};

/** Separate opt-in. No change to older strict negotiation or ordinary history pages. */
export const sessionHistoryImageParamsSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("probe"), handle: historyImageHandle }),
  z.strictObject({
    action: z.literal("open"),
    handle: historyImageHandle,
    ...historyImagePosition,
  }),
  z.strictObject({
    action: z.literal("read"),
    ...historyImagePreview,
    offset: z
      .int()
      .min(0)
      .max(HISTORY_IMAGE_MAX_BYTES - 1),
  }),
  z.strictObject({ action: z.literal("close"), ...historyImagePreview }),
]);

export const sessionHistoryImageResponseSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("probe"), handle: historyImageHandle }),
  z.strictObject({
    action: z.literal("open"),
    ...historyImagePreview,
    ...historyImagePosition,
    mime: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
    bytes: z.int().min(1).max(HISTORY_IMAGE_MAX_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  z.strictObject({
    action: z.literal("read"),
    ...historyImagePreview,
    offset: z
      .int()
      .min(0)
      .max(HISTORY_IMAGE_MAX_BYTES - 1),
    dataB64: z
      .string()
      .min(4)
      .max(4 * Math.ceil(HISTORY_IMAGE_CHUNK_BYTES / 3)),
  }),
  z.strictObject({ action: z.literal("close"), ...historyImagePreview }),
]);
export type SessionHistoryImageParams = z.infer<typeof sessionHistoryImageParamsSchema>;
