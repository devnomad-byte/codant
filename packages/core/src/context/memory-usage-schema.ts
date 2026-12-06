import { z } from "zod";

const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const identity = z.string().min(1).max(512);
export const memoryUsagePhaseSchema = z.enum(["extract", "consolidate"]);
export const memoryUsageTokensSchema = z.strictObject({
  source: z.enum(["provider-raw-usage", "unknown"]),
  inputSemantics: z.enum(["inclusive", "partitioned"]),
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  uncachedInputTokens: count.nullable(),
  cacheReadTokens: count.nullable(),
  cacheWriteTokens: count.nullable(),
  reasoningTokens: count.nullable(),
});
export const memoryUsageSourceSchema = z.strictObject({
  sourceVersion: z
    .string()
    .regex(/^sha256-v1:[a-f0-9]{64}$/u)
    .exactOptional(),
  taskId: identity.exactOptional(),
  rootTaskId: identity.exactOptional(),
});
export const memoryUsageStartSchema = z.strictObject({
  version: z.literal(1),
  ticketId: z.uuid(),
  jobId: z.string().regex(/^sha256-v1:[a-f0-9]{64}$/u),
  runId: z.uuid(),
  requestId: z.uuid(),
  phase: memoryUsagePhaseSchema,
  sourceKind: z.enum(["memory-phase1", "memory-session-exit", "memory-antibody", "memory-task"]),
  ...memoryUsageSourceSchema.shape,
  attempt: count.min(1),
  provider: identity,
  model: identity,
  wire: z.enum(["openai-chat-completions", "openai-responses", "anthropic-messages"]),
  startedAt: count,
  estimate: z.strictObject({ inputTokens: count, outputLimit: count.min(1) }),
});
export const memoryUsageOutcomeSchema = z.strictObject({
  ticketId: z.uuid(),
  finishedAt: count,
  state: z.enum(["actual", "unknown"]),
  reason: z
    .enum([
      "transport-failed",
      "http-failed",
      "response-incomplete",
      "usage-incomplete",
      "cancelled",
      "recovered-unconfirmed",
      "kimi-token-unknown",
      "stream-abandoned",
    ])
    .exactOptional(),
  tokens: memoryUsageTokensSchema,
});
export const memoryUsageEntrySchema = z.strictObject({
  ...memoryUsageStartSchema.shape,
  seq: count.min(1),
  finishedAt: count.exactOptional(),
  state: z.enum(["actual", "unknown", "unconfirmed"]),
  reason: memoryUsageOutcomeSchema.shape.reason,
  tokens: memoryUsageTokensSchema,
});
export const memoryUsageParamsSchema = z.strictObject({
  runId: z.uuid().exactOptional(),
  cursor: z.string().min(1).max(1024).exactOptional(),
  limit: z.int().min(1).max(20).exactOptional(),
});
export const memoryUsageResponseSchema = z.strictObject({
  coverage: z.literal("since-enabled"),
  highwater: count,
  data: z.array(memoryUsageEntrySchema).max(20),
  nextCursor: z.string().min(1).max(1024).exactOptional(),
});
export type MemoryUsagePhase = z.infer<typeof memoryUsagePhaseSchema>;
export type MemoryUsageSource = z.infer<typeof memoryUsageSourceSchema>;
export type MemoryUsageStart = z.infer<typeof memoryUsageStartSchema>;
export type MemoryUsageOutcome = z.infer<typeof memoryUsageOutcomeSchema>;
export type MemoryUsageEntry = z.infer<typeof memoryUsageEntrySchema>;
export type MemoryUsageParams = z.infer<typeof memoryUsageParamsSchema>;
export type MemoryUsageResponse = z.infer<typeof memoryUsageResponseSchema>;
