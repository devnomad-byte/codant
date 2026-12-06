import { z } from "zod";
import { TRACE_MAX_CHARS } from "../memory/compaction-trace.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const diagnostic = z.strictObject({
  version: z.literal(1),
  kind: z.literal("diagnostic-preview"),
  replayable: z.literal(false),
  previewFormat: z.literal("json-prefix"),
  previewOriginalChars: count,
  sourceSnapshot: z.string().max(512),
  view: z.strictObject({
    algorithm: z.literal("sha256-json-v1"),
    hash: z.string().regex(/^[a-f0-9]{64}$/u),
    messageCount: count,
  }),
  fieldOmissions: z.strictObject({
    truncatedText: count,
    imageParts: count,
    searchCalls: count,
    toolArguments: count,
    toolResults: count,
  }),
  storageTruncated: z.boolean(),
  preview: z.string().max(TRACE_MAX_CHARS),
});
const trace = z
  .string()
  .max(TRACE_MAX_CHARS)
  .refine((value) => {
    try {
      return diagnostic.safeParse(JSON.parse(value)).success;
    } catch {
      return false;
    }
  }, "压缩诊断必须是有界、不可回放的完整JSON");

/** Frozen host adoption facts; neither diagnostic is a replayable model history. */
export const compactionAdoptionSchema = z
  .strictObject({
    acceptedAt: count,
    confirmedCount: count.refine((value) => value > 0),
    sourceSnapshot: z.string().max(512),
    checkpoint: z.strictObject({
      trigger: z.enum(["user-requested", "context-limit"]),
      originalTokens: count,
      originalMessages: count,
      compactedTokens: count,
      compactedMessages: count,
      summaryTokens: count,
      durationMs: count,
      modelUsed: z.string().max(512),
    }),
    trace: z.strictObject({ input: trace, replacement: trace }),
  })
  .refine((value) => {
    try {
      return [value.trace.input, value.trace.replacement].every(
        (raw) =>
          (JSON.parse(raw) as { sourceSnapshot: string }).sourceSnapshot === value.sourceSnapshot,
      );
    } catch {
      return false;
    }
  }, "压缩诊断来源与采用事实不符");

export type CompactionAdoption = z.infer<typeof compactionAdoptionSchema>;
