import { z } from "zod";

export const MODEL_CAPACITY_METHODS = [
  "model/capacity",
  "model/capacityProbe",
  "model/capacityProbeStatus",
  "model/capacityChanged",
] as const;

const count = z.number().int().nonnegative().safe();
const decimal = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/u)
  .max(128);
const id = z.string().min(1).max(512);
const timestamp = count.nullable();
const context = z.strictObject({
  purpose: z.enum([
    "conversation",
    "subtask",
    "review",
    "compaction",
    "memory",
    "search",
    "probe",
    "mcp",
    "discovery",
  ]),
  rootTaskId: id.optional(),
  sessionId: id.optional(),
  taskId: id.optional(),
});
const configuration = z.strictObject({
  maxConcurrency: count.min(1).max(64),
  rpm: count.positive().nullable(),
  tpm: count.positive().nullable(),
  inputTpm: count.positive().nullable(),
  outputTpm: count.positive().nullable(),
  sourceKind: z.enum(["user", "provider-doc", "provider-console", "local-policy"]),
  source: z.string().max(512).nullable(),
  observedAt: z.string().length(10).nullable(),
});
export const modelCapacityGroupSchema = z.strictObject({
  kind: z.literal("group"),
  id,
  scope: z.enum(["account", "product", "model", "endpoint"]),
  metadata: z.enum(["current", "retired", "restored"]),
  configuration: configuration.nullable(),
  effectiveConcurrency: count.min(1).max(64),
  blockedReason: z.enum(["authentication", "balance", "quota", "expired"]).nullable(),
  blockRevision: decimal.nullable(),
  cooldown: z
    .strictObject({
      reason: z.enum(["rate-limit", "overloaded", "transient-failures"]),
      phase: z.enum(["cooling", "half-open"]),
      notBeforeAt: timestamp,
      probeActive: z.boolean(),
    })
    .nullable(),
  counts: z.strictObject({ held: count, sent: count, queued: count, closing: count }),
  window: z.strictObject({
    rpmUsed: decimal,
    inputTokens: decimal,
    outputTokens: decimal,
    unknownRequests: decimal,
    nextChangeAt: timestamp,
  }),
});
export const modelCapacityRequestSchema = z.strictObject({
  kind: z.literal("request"),
  requestId: decimal,
  context,
  groupIds: z.array(id).min(1).max(16),
  phase: z.enum(["queued", "held", "sent", "closing"]),
  deadlineAt: timestamp,
  demand: z.enum(["tokens", "unknown", "token-free"]),
});
export const modelCapacityParamsSchema = z.strictObject({
  cursor: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(20).default(20),
});
export const modelCapacityResponseSchema = z.strictObject({
  instanceId: id,
  snapshotId: z.uuid(),
  seq: decimal,
  configRevision: count,
  observedAt: count,
  startupUntilAt: timestamp,
  status: z.enum(["unconfigured", "restoring", "saving", "ready", "sealed", "closing", "closed"]),
  totals: z.strictObject({ groups: count.max(128), requests: count.max(1088) }),
  bodies: z.strictObject({ count: count.max(1088), bytes: count.max(128 * 1024 * 1024) }),
  data: z
    .array(z.discriminatedUnion("kind", [modelCapacityGroupSchema, modelCapacityRequestSchema]))
    .max(20),
  nextCursor: z.string().min(1).max(128).nullable(),
});
export const modelCapacityChangedSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.literal("model/capacityChanged"),
  params: z.strictObject({
    instanceId: id,
    seq: decimal,
    activity: z
      .strictObject({
        sessionId: id,
        taskId: id.optional(),
        phase: z.enum(["queued", "cooling", "blocked", "active", "idle"]),
        reason: z
          .enum([
            "authentication",
            "balance",
            "quota",
            "expired",
            "rate-limit",
            "overloaded",
            "transient-failures",
          ])
          .optional(),
        untilAt: timestamp,
      })
      .nullable()
      .optional(),
  }),
});
export type ModelCapacityActivity = NonNullable<
  z.infer<typeof modelCapacityChangedSchema>["params"]["activity"]
>;
export type ModelCapacityParams = z.infer<typeof modelCapacityParamsSchema>;
export type ModelCapacityResponse = z.infer<typeof modelCapacityResponseSchema>;
export type ModelCapacityGroup = z.infer<typeof modelCapacityGroupSchema>;
export type ModelCapacityRequest = z.infer<typeof modelCapacityRequestSchema>;

export const modelCapacityProbeParamsSchema = z.strictObject({
  instanceId: id,
  operationId: z.uuid(),
  alias: id,
  groupId: id,
  configRevision: count.positive(),
  blockRevision: decimal,
});
export const modelCapacityProbeStatusParamsSchema = z.strictObject({
  instanceId: id,
  operationId: z.uuid(),
});
export const modelCapacityProbeReceiptSchema = modelCapacityProbeParamsSchema.extend({
  status: z.enum(["pending", "recovered", "failed", "unknown", "stale"]),
  physicalSettled: z.boolean(),
  failureCode: z
    .enum(["AUTH", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "QUOTA", "INVALID"])
    .optional(),
});
export const modelCapacityProbeResponseSchema = z.union([
  modelCapacityProbeReceiptSchema,
  z.strictObject({
    instanceId: id,
    operationId: z.uuid(),
    status: z.literal("unknown"),
    reason: z.enum(["operation-not-found", "instance-changed", "transport-unconfirmed"]),
  }),
]);
export type ModelCapacityProbeParams = z.infer<typeof modelCapacityProbeParamsSchema>;
export type ModelCapacityProbeReceipt = z.infer<typeof modelCapacityProbeReceiptSchema>;
export type ModelCapacityProbeResponse = z.infer<typeof modelCapacityProbeResponseSchema>;

export const modelCapacityProtocolSchemas = {
  modelCapacityParams: modelCapacityParamsSchema,
  modelCapacityResponse: modelCapacityResponseSchema,
  modelCapacityChanged: modelCapacityChangedSchema,
  modelCapacityProbeParams: modelCapacityProbeParamsSchema,
  modelCapacityProbeStatusParams: modelCapacityProbeStatusParamsSchema,
  modelCapacityProbeResponse: modelCapacityProbeResponseSchema,
};
