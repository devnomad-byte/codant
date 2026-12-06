import { z } from "zod";

const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const amount = z.int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/[\0\r\n]/u.test(value));
const sessionId = id.max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const nullableCount = count.nullable();
const subtotal = z.strictObject({ known: count, unknownRequests: count });
const totals = z.strictObject({
  requests: count,
  settledRequests: count,
  unknownRequests: count,
  unconfirmedRequests: count,
  input: subtotal,
  output: subtotal,
  cacheRead: subtotal,
  cacheWrite: subtotal,
  reasoning: subtotal,
});
const model = z.strictObject({
  alias: id,
  provider: id,
  wire: z.enum(["openai-chat-completions", "anthropic-messages", "openai-responses"]),
  requestModel: id,
  responseModel: id.optional(),
});
const request = z.strictObject({
  ticketId: z.uuid(),
  rootTaskId: id,
  taskId: id,
  purpose: z.enum(["task", "message", "compact", "review", "kimi"]),
  provider: id,
  model: id,
  wire: model.shape.wire,
  request: z.enum(["model", "kimi-search"]),
  start: z.strictObject({ journalSeq: count.positive(), factIndex: count, recordedAt: count }),
  state: z.enum(["settled", "unknown", "unconfirmed"]),
  reason: z.string().max(2048).nullable(),
  inputEstimate: count,
  reservedInput: count,
  reservedOutput: count,
  opaqueReserved: count,
  tokens: z.strictObject({
    source: z.enum(["provider-raw-usage", "unknown"]),
    inputSemantics: z.enum(["inclusive", "partitioned"]),
    inputTokens: nullableCount,
    outputTokens: nullableCount,
    uncachedInputTokens: nullableCount,
    cacheReadTokens: nullableCount,
    cacheWriteTokens: nullableCount,
    reasoningTokens: nullableCount,
  }),
});
export const sessionUsageContextSchema = z.strictObject({
  source: z.enum(["actual-session-context", "unavailable"]),
  scene: hash,
  observedAt: count,
  taskId: id.nullable(),
  generation: nullableCount,
  messageCount: nullableCount,
  usedTokens: nullableCount,
  contextWindow: nullableCount,
  ratio: z.number().finite().nonnegative().nullable(),
  basis: z.enum(["usage", "usage-plus-estimate", "estimate", "unknown"]),
  compactCount: nullableCount,
  reason: z.string().max(2048).nullable(),
});
export const sessionUsageParamsSchema = z.strictObject({
  sessionId,
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.int().min(1).max(64).optional(),
  observedAfterSeq: count.optional(),
});
export const sessionUsageCursorSchema = z.strictObject({
  version: z.literal(1),
  sessionId,
  throughSeq: count,
  fingerprint: hash,
  observationAfterSeq: count,
  snapshotSHA256: hash,
  offset: count,
});
export const sessionUsageResponseSchema = z.union([
  z.strictObject({ status: z.literal("unsupported"), reason: z.string().max(2048) }),
  z.strictObject({
    status: z.literal("available"),
    version: z.literal(1),
    source: z.literal("original-session-usage"),
    sessionId,
    observedAt: count,
    prefix: z.strictObject({
      source: z.literal("task-store-journal"),
      version: z.literal(1),
      throughSeq: count,
      fingerprint: hash,
    }),
    observation: z.strictObject({ afterSeq: count, completeFromSessionStart: z.boolean() }),
    coverage: z.strictObject({
      status: z.enum(["verified-tickets", "partial", "unmeasured"]),
      originalRoots: count,
      missingBudgetRoots: count,
      storeRootsWithoutSessionProvenance: count,
      legacyBudgetRoots: count,
      incompleteCompactionAttempts: count,
      unclassifiedRawRows: count,
    }),
    latest: request.nullable(),
    session: totals,
    observed: totals,
    budget: z.strictObject({
      source: z.literal("historical-local-root-pools"),
      initializedRoots: count,
      uninitializedRoots: count,
      limit: nullableCount,
      confirmedTokens: nullableCount,
      availableTokens: amount.nullable(),
      historicalUnsettledReserved: nullableCount,
      unknownReserved: nullableCount,
      admissionClosedRoots: count,
    }),
    account: z.strictObject({
      source: z.literal("unavailable"),
      quota: z.null(),
      cost: z.null(),
      currency: z.null(),
    }),
    compaction: z.strictObject({
      source: z.literal("session-raw-compaction-attempts"),
      bytes: count,
      sha256: hash.nullable(),
      attempts: count,
      linkedAttempts: count,
      unlinkedAttempts: count,
      partialLinks: count,
      unclassifiedRows: count,
      unavailable: z.string().max(2048).nullable(),
      latest: z
        .strictObject({
          recordedAt: count,
          id: z.uuid(),
          attempt: z.int().min(1).max(64),
          model,
          outcome: z.enum(["returned", "failed"]),
          inputTokens: nullableCount,
          outputTokens: nullableCount,
          cache: z.literal("unknown"),
        })
        .nullable(),
    }),
    context: sessionUsageContextSchema,
    data: z.array(request).max(64),
    offset: count,
    endOffset: count,
    totalRequests: count,
    nextCursor: z.string().min(1).max(4096).optional(),
  }),
]);
export type SessionUsageParams = z.infer<typeof sessionUsageParamsSchema>;
export type SessionUsageResponse = z.infer<typeof sessionUsageResponseSchema>;
export type SessionUsageCursor = z.infer<typeof sessionUsageCursorSchema>;
export type SessionUsageContext = z.infer<typeof sessionUsageContextSchema>;
