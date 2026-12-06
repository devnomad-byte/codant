import { z } from "zod";

const identity = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
const counter = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const textBytes = (limit: number) =>
  z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value, "utf8") <= limit);

/** Host-only descriptive facts; parsing grants no execution or task acceptance. */
export const planFactSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    revision: counter,
    taskId: identity,
    rootTaskId: identity,
    attempt: z.number().int().min(0).max(1),
    agentId: identity,
    generation: counter,
    sourceRecord: z
      .strictObject({
        recordId: z.uuid(),
        toolCallId: identity,
      })
      .readonly(),
    plan: z
      .array(
        z
          .strictObject({
            step: textBytes(512),
            status: z.enum(["pending", "in_progress", "completed"]),
          })
          .readonly(),
      )
      .min(1)
      .max(64)
      .readonly(),
    explanation: textBytes(4 * 1024).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.plan.filter((item) => item.status === "in_progress").length > 1)
      ctx.addIssue({ code: "custom", message: "宿主计划事实只能有一个进行中步骤" });
  })
  .readonly();

export type PlanFact = z.infer<typeof planFactSchema>;
