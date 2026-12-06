import { z } from "zod";
import { taskHistoryKindSchema, taskHistoryReadResultSchema } from "@codant/core/task-history";

export const TASK_HISTORY_METHODS = ["taskHistory", "task/catalog", "task/history"] as const;
const id = z.string().min(1).max(256);
const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cursor = z.string().min(1).max(8192);
const status = z.enum(["pending", "claimed", "running", "completed", "failed", "cancelled"]);
export const taskCatalogParamsSchema = z.strictObject({
  rootTaskId: id.optional(),
  parentTaskId: id.optional(),
  status: status.optional(),
  query: z.string().min(1).max(256).optional(),
  cursor: cursor.optional(),
  limit: z.int().min(1).max(50).optional(),
});
export const taskCatalogEntrySchema = z.strictObject({
  id,
  rootTaskId: id,
  parentTaskId: id.optional(),
  status,
  titlePreview: z.string().max(1024),
  createdAt: count,
  updatedAt: count,
  logicalTaskId: id,
  attempt: count,
  live: z.strictObject({
    source: z.enum(["live-owner", "cold-unknown"]),
    observedAt: count,
    owned: z.boolean(),
    returned: z.boolean().optional(),
    cancelRequested: z.boolean().optional(),
  }),
});
const unsupported = z.strictObject({
  status: z.literal("unsupported"),
  reason: z.string().max(2048),
});
export const taskCatalogResponseSchema = z.discriminatedUnion("status", [
  unsupported,
  z.strictObject({
    status: z.literal("found"),
    source: z.literal("task-store-journal"),
    version: z.literal(1),
    throughSeq: count,
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    data: z.array(taskCatalogEntrySchema).max(50),
    nextCursor: cursor.optional(),
    complete: z.boolean(),
  }),
]);
const taskHistoryParamsBase = z.strictObject({
  taskId: id,
  kind: taskHistoryKindSchema.optional(),
  source: z.enum(["raw", "context-view"]).optional(),
  viewId: z.uuid().optional(),
  cursor: z.string().min(1).max(4096).optional(),
});
const matchesHistoryView = (value: { source?: string | undefined; viewId?: string | undefined }) =>
  (value.source === "context-view") === (value.viewId !== undefined);
export const taskHistoryParamsSchema = taskHistoryParamsBase.refine(
  matchesHistoryView,
  "A context view requires its adopted viewId",
);
export const taskHistorySourceParamsSchema = taskHistoryParamsBase
  .extend({ includeSearchSources: z.literal(true) })
  .refine(matchesHistoryView, "A context view requires its adopted viewId");
const taskHistoryNotFound = z.strictObject({
  status: z.literal("not-found"),
  taskId: id,
  reason: z.string().max(2048),
});
const taskHistoryFound = z.strictObject({
  status: z.literal("found"),
  taskId: id,
  rootTaskId: id,
  source: z.literal("task-store-journal"),
  version: z.literal(1),
  throughSeq: count,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  history: taskHistoryReadResultSchema,
  sessionSource: z
    .strictObject({ sessionId: id, scope: z.literal("session"), reason: z.string().max(2048) })
    .optional(),
});
export const taskHistoryResponseSchema = z.discriminatedUnion("status", [
  unsupported,
  taskHistoryNotFound,
  taskHistoryFound,
]);
/** Only an opted-in request can receive this marker, including absent/unsupported tasks. */
export const taskHistorySourceResponseSchema = z.discriminatedUnion("status", [
  unsupported.extend({ sourceDetails: z.literal(true) }),
  taskHistoryNotFound.extend({ sourceDetails: z.literal(true) }),
  taskHistoryFound.extend({ sourceDetails: z.literal(true) }),
]);
export type TaskCatalogParams = z.infer<typeof taskCatalogParamsSchema>;
export type TaskCatalogResponse = z.infer<typeof taskCatalogResponseSchema>;
export type TaskCatalogEntry = z.infer<typeof taskCatalogEntrySchema>;
export type TaskHistoryParams = z.infer<typeof taskHistoryParamsSchema>;
export type TaskHistoryResponse = z.infer<typeof taskHistoryResponseSchema>;
export type TaskHistorySourceParams = z.infer<typeof taskHistorySourceParamsSchema>;
export type TaskHistorySourceResponse = z.infer<typeof taskHistorySourceResponseSchema>;
export type TaskHistoryBrowseParams = TaskHistoryParams | TaskHistorySourceParams;
export type TaskHistoryBrowseResponse = TaskHistoryResponse | TaskHistorySourceResponse;
export const taskHistoryProtocolSchemas = {
  taskCatalogParams: taskCatalogParamsSchema,
  taskCatalogResponse: taskCatalogResponseSchema,
  taskHistoryParams: taskHistoryParamsSchema,
  taskHistoryResponse: taskHistoryResponseSchema,
  taskHistorySourceParams: taskHistorySourceParamsSchema,
  taskHistorySourceResponse: taskHistorySourceResponseSchema,
};
