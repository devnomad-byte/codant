import { z } from "zod";

// DDD11 S3: 0.4 read-only history. Core/handler checks source/cursor and archive-ID agreement.
const historySourceSchema = z.enum(["sessions", "archives"]);
// Zod 4.6.5 int() accepts only safe integers; offsets and byte counts are nonnegative.
const historyIntegerSchema = z.number().int().min(0);
const historyRoleSchema = z.enum(["user", "assistant", "tool", "system"]);
const historyIdSchema = z
  .string()
  .min(1)
  .regex(
    /^(?!\.{1,2}$)(?!(?:[cC][oO][nN]|[pP][rR][nN]|[aA][uU][xX]|[nN][uU][lL]|[cC][oO][mM][1-9]|[lL][pP][tT][1-9])(?:\.|$))[^\u0000/\\:]+$/,
  );
const historyCatalogCursorSchema = z.strictObject({
  source: historySourceSchema,
  id: historyIdSchema,
  mtimeMs: z.number().finite(),
});
const historyFragmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("text"),
    lineOffset: historyIntegerSchema,
    field: z.enum([
      "content",
      "toolCallId",
      "name",
      "toolCalls.callId",
      "toolCalls.name",
      "toolCalls.arguments",
    ]),
    toolIndex: historyIntegerSchema.optional(),
    // UTF-16 code units, matching the actual filter's emittedText.length accumulation.
    textOffset: historyIntegerSchema,
    text: z.string(),
    role: historyRoleSchema.optional(),
    // Server hints are capped at 128 code points; full names/IDs remain text fragments.
    toolName: z.string().optional(),
    callId: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal("record"),
    lineOffset: historyIntegerSchema,
    role: historyRoleSchema.optional(),
    compacted: z.boolean(),
    valid: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("notice"),
    lineOffset: historyIntegerSchema,
    // The actual filter caps notices at 128 code points, including paired emoji.
    message: z.string(),
  }),
]);
export const sessionCatalogParamsSchema = z.strictObject({
  source: historySourceSchema.default("sessions"),
  limit: z.number().int().min(1).max(20).default(20),
  direction: z.enum(["older", "newer"]).default("older"),
  cursor: historyCatalogCursorSchema.optional(),
});
export const sessionCatalogResponseSchema = z.strictObject({
  data: z
    .array(
      z.strictObject({
        id: historyIdSchema,
        messages: z.number().int().min(-1),
        size: historyIntegerSchema,
        updatedAt: z.number().int(), // Integer Unix seconds; legacy session/list stays milliseconds.
        firstUserMessage: z.string().optional(),
      }),
    )
    .max(20),
  nextCursor: historyCatalogCursorSchema.optional(),
  previousCursor: historyCatalogCursorSchema.optional(),
});
export const sessionHistoryOpenParamsSchema = z.strictObject({
  id: historyIdSchema,
  source: historySourceSchema.default("sessions"),
});
export const sessionHistoryOpenResponseSchema = z.strictObject({
  handle: z.string().min(1),
  id: historyIdSchema,
  source: historySourceSchema,
  size: historyIntegerSchema,
  capturedAt: historyIntegerSchema,
});
export const sessionHistoryReadParamsSchema = z.strictObject({
  handle: z.string().min(1),
  cursor: historyIntegerSchema,
});
export const sessionHistoryReadResponseSchema = z.strictObject({
  cursor: historyIntegerSchema,
  nextCursor: historyIntegerSchema.optional(),
  done: z.boolean(),
  progress: z.strictObject({ readBytes: historyIntegerSchema, totalBytes: historyIntegerSchema }),
  fragments: z.array(historyFragmentSchema).max(64),
});
export const sessionHistoryCloseParamsSchema = z.strictObject({ handle: z.string().min(1) });
export const sessionHistoryCloseResponseSchema = z.strictObject({ ok: z.literal(true) });
export type SessionCatalogParams = z.input<typeof sessionCatalogParamsSchema>;
export type SessionCatalogResponse = z.infer<typeof sessionCatalogResponseSchema>;
export type SessionHistoryOpenResponse = z.infer<typeof sessionHistoryOpenResponseSchema>;
export type SessionHistoryReadResponse = z.infer<typeof sessionHistoryReadResponseSchema>;
export type SessionHistoryCloseResponse = z.infer<typeof sessionHistoryCloseResponseSchema>;
