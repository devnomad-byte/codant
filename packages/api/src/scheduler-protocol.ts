import { z } from "zod";

const id = z.string().min(1).max(256);
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const cursor = z.string().min(1).max(4096);
const limit = z.int().min(1).max(50).optional();
const prefix = {
  source: z.literal("task-store-journal"),
  version: z.literal(1),
  throughSeq: count,
  fingerprint,
};
export const schedulerStatusParamsSchema = z.strictObject({});
export const taskInspectParamsSchema = z
  .strictObject({
    taskId: id.optional(),
    submissionId: z.uuid().optional(),
    sessionId: id.optional(),
    cursor: cursor.optional(),
    limit,
  })
  .refine(
    (value) => (value.taskId === undefined) !== (value.submissionId === undefined),
    "Supply exactly one taskId or submissionId",
  );
export const taskEvidenceParamsSchema = z.strictObject({
  taskId: id,
  cursor: cursor.optional(),
  limit,
});
export const taskQueryCursorSchema = z.strictObject({
  version: z.literal(1),
  projectionVersion: z.literal(1),
  scope: z.enum(["children", "evidence", "projection"]),
  taskId: id,
  rootId: id,
  throughSeq: count,
  fingerprint,
  journalSeq: count,
  factIndex: count,
  recordSource: z.enum([
    "task.create",
    "task.patch",
    "task.delegationRetired",
    "task.childDecision",
    "appendEvidence",
    "legacySnapshot",
    "task-projection",
  ]),
  recordDigest: fingerprint,
  offset: count,
});
const budgetSnapshot = {
  rootId: id,
  limit: count,
  coverage: z.enum(["from-init", "legacy-unmeasured"]),
  effectiveAt: count,
  confirmedTokens: count,
  unknownReserved: count,
  availableTokens: z.int(),
  admissionClosed: z.boolean(),
};
const historicalBudget = z.union([
  z.strictObject({
    state: z.literal("uninitialized"),
    rootId: id,
    source: z.literal("root-token-budget"),
    version: z.literal(1),
  }),
  z.strictObject({
    ...budgetSnapshot,
    state: z.literal("historical"),
    source: z.literal("root-token-budget"),
    version: z.literal(1),
    historicalUnsettledReserved: count,
  }),
]);
const liveObservation = z
  .strictObject({
    source: z.enum(["live-owner", "cold-unknown"]),
    observedAt: count,
    owned: z.boolean(),
    returned: z.boolean().optional(),
    cancelRequested: z.boolean().optional(),
    activeBudget: z.strictObject({ ...budgetSnapshot, activeReserved: count }).optional(),
  })
  .refine(
    (value) =>
      value.source !== "cold-unknown" ||
      (!value.owned && value.returned === undefined && value.cancelRequested === undefined),
    "Cold absence is not physical completion",
  );
export const schedulerStatusResponseSchema = z.strictObject({
  source: z.literal("runtime"),
  enabled: z.boolean(),
  maxParallelAnts: count,
  maxTurnsPerSubtask: count,
  thresholdPersist: z.boolean(),
  stopped: z.boolean(),
  failed: z.boolean(),
  failure: z.string().max(1024).optional(),
  observedAt: count,
  threshold: z.strictObject({
    loaded: z.boolean(),
    source: z.string().min(1).max(256),
    unsaved: z.boolean(),
    pendingSaves: count,
    saveFailed: z.boolean(),
    circuit: z
      .strictObject({ parentTaskId: id, until: count, alarm: z.number().min(0) })
      .optional(),
  }),
});
const summary = z.strictObject({
  id,
  rootTaskId: id,
  parentTaskId: id.optional(),
  status: z.enum(["pending", "claimed", "running", "completed", "failed", "cancelled"]),
  createdAt: count,
  updatedAt: count,
  titlePreview: z.string().max(1024),
  acceptancePreview: z.string().max(1024),
  failurePreview: z.string().max(512).optional(),
  logicalTaskId: id,
  attempt: z.union([z.literal(0), z.literal(1)]),
  effective: z.boolean(),
  dependencyPosition: count.optional(),
});
const queryRecord = z.strictObject({
  journalSeq: count,
  factIndex: count,
  recordedAt: count,
  command: z.string().min(1).max(256),
  ownerTaskId: id,
  observedGeneration: count.optional(),
  source: z.enum([
    "task.create",
    "task.patch",
    "task.delegationRetired",
    "task.childDecision",
    "appendEvidence",
    "legacySnapshot",
    "task-projection",
  ]),
  version: z.union([z.literal(0), z.literal(1)]),
  complete: z.boolean(),
  recordDigest: fingerprint,
  offset: count,
  endOffset: count,
  recordLength: count,
  fragmentComplete: z.boolean(),
  text: z.string(),
});
const unavailable = z.strictObject({
  status: z.literal("unsupported"),
  source: z.literal("unavailable"),
  reason: z.string().max(1024),
  observedAt: count,
  available: z
    .strictObject({
      source: z.literal("bus-current-preview"),
      consistentHistory: z.literal(false),
      taskId: id,
      status: z.enum(["pending", "claimed", "running", "completed", "failed", "cancelled"]),
      titlePreview: z.string().max(1024),
      evidence: z
        .array(
          z.strictObject({
            source: z.enum(["appendEvidence", "legacySnapshot"]),
            version: z.union([z.literal(0), z.literal(1)]),
            complete: z.boolean(),
            preview: z.string().max(1024),
          }),
        )
        .max(3),
      evidencePageComplete: z.literal(false),
    })
    .optional(),
});
const decisionCategory = z.enum(["queue", "file", "threshold", "budget"]);
const latestDecision = z.union([
  z.strictObject({
    category: decisionCategory,
    state: z.literal("unknown"),
    reason: z.string().max(256),
  }),
  z.strictObject({
    category: decisionCategory,
    state: z.literal("known"),
    ownerTaskId: id,
    source: z.string().min(1).max(256),
    journalSeq: count,
    factIndex: count,
    recordedAt: count,
    preview: z.string().max(1024),
    cursor,
  }),
]);
export const taskInspectResponseSchema = z.union([
  unavailable,
  z.strictObject({ status: z.literal("not-found"), ...prefix, reason: z.string().max(1024) }),
  z.strictObject({
    status: z.literal("found"),
    ...prefix,
    task: summary,
    children: z.array(summary).max(50),
    childrenComplete: z.boolean(),
    nextCursor: cursor.optional(),
    fullTaskCursor: cursor,
    effectiveDependencies: z.array(id).max(50),
    dependenciesComplete: z.boolean(),
    dependencyCount: count,
    budget: historicalBudget,
    live: liveObservation,
    latestDecisions: z.array(latestDecision).min(4).max(4),
  }),
]);
export const taskEvidenceResponseSchema = z.union([
  unavailable,
  z.strictObject({ status: z.literal("not-found"), ...prefix, reason: z.string().max(1024) }),
  z.strictObject({
    status: z.literal("found"),
    ...prefix,
    taskId: id,
    rootId: id,
    projectionVersion: z.literal(1),
    data: z.array(queryRecord).max(50),
    nextCursor: cursor.optional(),
    completePage: z.boolean(),
  }),
]);
export type SchedulerStatusParams = z.infer<typeof schedulerStatusParamsSchema>;
export type SchedulerStatusResponse = z.infer<typeof schedulerStatusResponseSchema>;
export type TaskInspectParams = z.infer<typeof taskInspectParamsSchema>;
export type TaskInspectResponse = z.infer<typeof taskInspectResponseSchema>;
export type TaskEvidenceParams = z.infer<typeof taskEvidenceParamsSchema>;
export type TaskEvidenceResponse = z.infer<typeof taskEvidenceResponseSchema>;
export type TaskQueryCursor = z.infer<typeof taskQueryCursorSchema>;
export type TaskQueryRecord = z.infer<typeof queryRecord>;
export type QueryTaskSummary = z.infer<typeof summary>;
