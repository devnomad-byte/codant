import { z } from "zod";

const fields = {
  kind: z.enum(["memory-phase1", "memory-session-exit", "memory-antibody", "memory-task"]),
  jobId: z.string().regex(/^sha256-v1:[a-f0-9]{64}$/u),
  runId: z.uuid().refine((value) => value === value.toLowerCase()),
  phase: z.enum(["extract", "consolidate"]),
  reason: z.enum(["extract_response_invalid", "consolidate_response_invalid"]),
  finishReason: z.enum(["stop", "length", "pause", "tool_use", "error", "unknown"]).nullable(),
  observedToolCalls: z.boolean().nullable(),
};

const matchesPhase = (value: { phase: string; reason: string }): boolean =>
  value.reason === `${value.phase}_response_invalid`;

export const memoryDetailSchema = z.strictObject(fields).refine(matchesPhase);
export const memoryDetailRecordSchema = z
  .strictObject({
    version: z.literal(1),
    source: z.literal("memory-detail"),
    runtimeId: z.uuid(),
    atMs: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    ...fields,
  })
  .refine(matchesPhase);
export type MemoryDetail = z.infer<typeof memoryDetailSchema>;
export type MemoryDetailRecord = z.infer<typeof memoryDetailRecordSchema>;
