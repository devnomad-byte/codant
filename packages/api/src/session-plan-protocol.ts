import { z } from "zod";
import { taskPlanResponseSchema } from "./task-plan-protocol.js";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const sessionPlanParamsSchema = z.strictObject({
  sessionId: id,
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.int().min(1).max(64).optional(),
});
export const sessionPlanCursorSchema = z.strictObject({
  version: z.literal(1),
  sessionId: id,
  throughSeq: count,
  fingerprint: hash,
  factSHA256: hash,
  offset: count,
  explanationOffset: count,
});
/** Exact same confirmed/pending/legacy plan DTO fields as Task queries, with original Session owner. */
export const sessionPlanResponseSchema = z.union([
  taskPlanResponseSchema.options[0],
  taskPlanResponseSchema.options[1].omit({ taskId: true }).extend({ sessionId: id }),
  taskPlanResponseSchema.options[2]
    .omit({ taskId: true, rootTaskId: true })
    .extend({ sessionId: id, taskId: id.optional(), rootTaskId: id.optional() }),
]);
export type SessionPlanParams = z.infer<typeof sessionPlanParamsSchema>;
export type SessionPlanResponse = z.infer<typeof sessionPlanResponseSchema>;
export type SessionPlanCursor = z.infer<typeof sessionPlanCursorSchema>;
