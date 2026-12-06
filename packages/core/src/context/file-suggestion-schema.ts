import { z } from "zod";
import { sessionFileReferenceSchema } from "./file-attachment-schema.js";

export const FILE_SUGGESTION_PAGE_ITEMS = 32;
export const FILE_SUGGESTION_PAGE_BYTES = 16 * 1024;
export const FILE_SUGGESTION_ENTRIES = 10_000;
export const FILE_SUGGESTION_PATH_BYTES = 1024 * 1024;
export const FILE_SUGGESTION_SCAN_MS = 2000;
export const FILE_SUGGESTION_QUERIES = 16;

export const fileSuggestionParamsSchema = z
  .strictObject({
    query: z.union([z.literal(""), sessionFileReferenceSchema.unwrap().shape.path]),
    revision: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    cursor: z.uuid().optional(),
  })
  .readonly();

export const fileSuggestionItemSchema = z
  .strictObject({
    path: sessionFileReferenceSchema.unwrap().shape.path,
    kind: z.enum(["file", "directory", "symlink"]),
  })
  .readonly();

export const fileSuggestionReasonSchema = z.enum([
  "entry_budget",
  "path_budget",
  "time_budget",
  "read_failed",
  "path_unrepresentable",
  "item_page_budget",
  "excluded_prefix",
]);

export const fileSuggestionPageSchema = z
  .strictObject({
    sessionId: z.string().min(1).max(256),
    queryId: z.uuid(),
    revision: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    items: z.array(fileSuggestionItemSchema).max(FILE_SUGGESTION_PAGE_ITEMS).readonly(),
    nextCursor: z.uuid().optional(),
    complete: z.boolean(),
    reasons: z.array(fileSuggestionReasonSchema).max(7).readonly(),
    visitedEntries: z.int().min(0).max(FILE_SUGGESTION_ENTRIES),
    accountedPathBytes: z.int().min(0).max(FILE_SUGGESTION_PATH_BYTES),
    scanMilliseconds: z.number().min(0),
    excludedDirectoryNames: z.array(z.string().max(64)).max(32).readonly(),
    excludesHostDataRoots: z.literal(true),
  })
  .readonly();

export type FileSuggestionParams = z.infer<typeof fileSuggestionParamsSchema>;
export type FileSuggestionItem = z.infer<typeof fileSuggestionItemSchema>;
export type FileSuggestionPage = z.infer<typeof fileSuggestionPageSchema>;
export type FileSuggestionReason = z.infer<typeof fileSuggestionReasonSchema>;
