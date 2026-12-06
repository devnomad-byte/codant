import { z } from "zod";
import { taskChangeListResultSchema, taskChangeReadResultSchema } from "@codant/core/task-change";

export const TASK_CHANGE_METHODS = ["taskChanges", "task/changeList", "task/changeRead"] as const;
const cursor = z.string().min(1).max(8192);
const journal = z
  .strictObject({
    source: z.literal("task-store-journal"),
    version: z.literal(1),
    throughSeq: z.int().nonnegative(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .nullable();
export const taskChangeListParamsSchema = z.strictObject({
  taskId: z.uuid(),
  generation: z.int().positive().optional(),
  turnId: z.string().min(1).max(256).optional(),
  source: z.enum(["writes", "candidate", "delivered"]).optional(),
  cursor: cursor.optional(),
  limit: z.int().min(1).max(16).optional(),
});
export const taskChangeReadParamsSchema = z.strictObject({
  taskId: z.uuid(),
  entryId: z.uuid(),
  part: z.enum(["diff", "before", "after"]),
  cursor: cursor.optional(),
});
export const taskChangeListResponseSchema = taskChangeListResultSchema.extend({
  rootTaskId: z.uuid().nullable(),
  journal,
});
export const taskChangeReadResponseSchema = taskChangeReadResultSchema.extend({
  rootTaskId: z.uuid().nullable(),
  journal,
});
export type TaskChangeListParams = z.infer<typeof taskChangeListParamsSchema>;
export type TaskChangeReadParams = z.infer<typeof taskChangeReadParamsSchema>;
export type TaskChangeListResponse = z.infer<typeof taskChangeListResponseSchema>;
export type TaskChangeReadResponse = z.infer<typeof taskChangeReadResponseSchema>;
export type TaskChangeEntry = TaskChangeListResponse["data"][number];
export const taskChangeProtocolSchemas = {
  taskChangeListParams: taskChangeListParamsSchema,
  taskChangeReadParams: taskChangeReadParamsSchema,
  taskChangeListResponse: taskChangeListResponseSchema,
  taskChangeReadResponse: taskChangeReadResponseSchema,
};
