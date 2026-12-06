import { z } from "zod";
import { WIRES } from "./types.js";

const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const label = z.string().min(1).max(512);
const token = count.nullable();
export const modelRequestLogEventSchema = z
  .strictObject({
    version: z.literal(1),
    source: z.literal("model-request"),
    runtimeId: z.uuid(),
    requestId: label,
    phase: z.enum([
      "request",
      "queued",
      "admitted",
      "sent",
      "response",
      "usage",
      "protocol",
      "failure",
      "finished",
      "cancelled",
      "logical-finished",
    ]),
    atMs: count,
    attempt: count.exactOptional(),
    purpose: z.enum([
      "conversation",
      "subtask",
      "review",
      "compaction",
      "memory",
      "search",
      "probe",
      "discovery",
      "mcp",
    ]),
    provider: label.exactOptional(),
    model: label.exactOptional(),
    wire: z.enum(WIRES).exactOptional(),
    rootTaskId: label.exactOptional(),
    taskId: label.exactOptional(),
    sessionId: label.exactOptional(),
    memory: z
      .strictObject({
        jobId: z.string().regex(/^sha256-v1:[a-f0-9]{64}$/u),
        runId: z.uuid(),
        requestId: z.uuid(),
        phase: z.enum(["extract", "consolidate"]),
      })
      .exactOptional(),
    queuedMs: count.exactOptional(),
    durationMs: count.exactOptional(),
    sent: z.boolean(),
    resourcesClosed: z.boolean().nullable(),
    status: z.int().min(100).max(599).exactOptional(),
    failureCode: z
      .enum(["AUTH", "QUOTA", "RATE_LIMIT", "INVALID", "SERVER", "TIMEOUT", "TRANSPORT"])
      .exactOptional(),
    failureReason: z
      .enum(["authentication", "balance", "quota", "expired", "rate-limit", "overloaded"])
      .exactOptional(),
    outcome: z.enum(["succeeded", "failed", "cancelled", "unknown"]).exactOptional(),
    usage: z
      .strictObject({
        state: z.enum(["actual", "unknown"]),
        tokens: z.strictObject({
          source: z.enum(["provider-raw-usage", "unknown"]),
          inputSemantics: z.enum(["inclusive", "partitioned"]),
          inputTokens: token,
          outputTokens: token,
          uncachedInputTokens: token,
          cacheReadTokens: token,
          cacheWriteTokens: token,
          reasoningTokens: token,
        }),
      })
      .exactOptional(),
    estimate: z.strictObject({ inputTokens: count, outputLimit: count }).exactOptional(),
  })
  .refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 8192);

export type ModelRequestLogEvent = z.infer<typeof modelRequestLogEventSchema>;
/** Synchronous bounded admission only. The host retains asynchronous IO and failure state. */
export interface ModelRequestLogObserver {
  readonly runtimeId: string;
  emit(event: Readonly<ModelRequestLogEvent>): void;
}
/** Host-selected aliases, never endpoint URLs, credentials or vendor response data. */
export type ModelRequestLogMetadata = Pick<
  ModelRequestLogEvent,
  "provider" | "model" | "wire" | "memory"
>;
