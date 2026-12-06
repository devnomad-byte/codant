import { z } from "zod";
import { memoryTaskOutcomeSchema } from "./memory-task-source-schema.js";

const pairing = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("paired"), ref: z.string().min(1).max(32) }),
  z.strictObject({ status: z.literal("counterpart_omitted") }),
  z.strictObject({ status: z.literal("unknown") }),
]);

/** Host roles are metadata; bodies and summaries remain untrusted evidence excerpts. */
export const memoryEvidenceSchema = z.strictObject({
  kind: z.literal("memory-source-excerpts-v2"),
  toolArguments: z.literal("omitted"),
  records: z
    .array(
      z.strictObject({
        index: z.number().int().nonnegative(),
        role: z.enum(["user", "assistant", "tool"]),
        contentPreview: z.string().max(2000),
        contentTruncated: z.boolean().optional(),
        name: z.string().max(256).optional(),
        toolCalls: z
          .array(z.strictObject({ name: z.string().max(256), pairing }))
          .max(32)
          .optional(),
        toolCallsTruncated: z.boolean().optional(),
        toolResult: pairing.optional(),
      }),
    )
    .max(128),
  omittedRecords: z.number().int().nonnegative(),
  summaryPreview: z.string().max(1000).optional(),
  taskOutcome: memoryTaskOutcomeSchema.optional(),
});
export type MemoryEvidenceContext = Pick<
  z.infer<typeof memoryEvidenceSchema>,
  "summaryPreview" | "taskOutcome"
>;

export const memoryEvidenceUnavailableSchema = z.strictObject({
  kind: z.literal("memory-source-unavailable-v1"),
});

export const memoryQualifiedTextSchema = z.strictObject({
  kind: z.literal("qualified-text"),
  textPreview: z.string().max(12_000),
});

/** A failed-task diagnostic is a report, not independently verified cause or repair. */
export const memoryFailureEvidenceSchema = z
  .strictObject({ title: z.string(), failure: z.string() })
  .transform(({ title, failure }) => {
    const report = {
      kind: "host-failure-report-v1" as const,
      titlePreview: title.slice(0, 120),
      failurePreview: failure.slice(0, 2000),
      titleTruncated: title.length > 120,
      failureTruncated: failure.length > 2000,
    };
    while (JSON.stringify(report).length > 12_000) {
      report.failurePreview = report.failurePreview.slice(
        0,
        Math.floor(report.failurePreview.length / 2),
      );
      report.failureTruncated = true;
    }
    return report;
  });
