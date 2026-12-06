import { z } from "zod";
import { planIdentitySchema } from "./session-event-protocol.js";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const taskPlanParamsSchema = z.strictObject({
  taskId: id,
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.int().min(1).max(64).optional(),
});
export const taskPlanCursorSchema = z.strictObject({
  version: z.literal(1),
  taskId: id,
  throughSeq: count,
  fingerprint: hash,
  factSHA256: hash,
  offset: count,
  explanationOffset: count,
});
const step = z.strictObject({
  step: z.string().min(1),
  status: z.enum(["pending", "in_progress", "completed"]),
});
export const taskPlanResponseSchema = z.union([
  z.strictObject({ status: z.literal("unsupported"), reason: z.string() }),
  z.strictObject({
    status: z.literal("not-found"),
    taskId: id,
    throughSeq: count,
    fingerprint: hash,
  }),
  z.strictObject({
    status: z.literal("found"),
    taskId: id,
    rootTaskId: id,
    source: z.literal("task-store-journal"),
    version: z.literal(1),
    throughSeq: count,
    fingerprint: hash,
    rawBytes: count,
    state: z.enum(["confirmed", "pending", "legacy", "none", "unavailable"]),
    reason: z.string().optional(),
    confirmed: z
      .strictObject({
        identity: planIdentitySchema,
        factSHA256: hash,
        relation: z.enum(["current", "historical", "unknown"]),
        event: z.strictObject({ turnId: id, seq: count, at: count }),
        data: z.array(step).max(64),
        offset: count,
        endOffset: count,
        totalSteps: count,
        explanation: z.strictObject({
          text: z.string(),
          offset: count,
          endOffset: count,
          totalLength: count,
          complete: z.boolean(),
        }),
        redacted: z.boolean(),
        nextCursor: z.string().max(4096).optional(),
      })
      .optional(),
    pending: z
      .strictObject({
        identity: planIdentitySchema,
        source: z.literal("unconfirmed-raw-tool-result"),
        reason: z.string(),
      })
      .optional(),
    legacy: z
      .strictObject({
        recordId: id.optional(),
        toolCallId: z.string(),
        text: z.string(),
        truncated: z.boolean(),
        source: z.literal("historical-tool-text"),
      })
      .optional(),
  }),
]);
export type TaskPlanParams = z.infer<typeof taskPlanParamsSchema>;
export type TaskPlanResponse = z.infer<typeof taskPlanResponseSchema>;

export type TaskPlanCursor = z.infer<typeof taskPlanCursorSchema>;
