import { z } from "zod";
import { sessionEventV13NotificationSchema } from "./session-event-protocol.js";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
export const taskObserveParamsSchema = z.strictObject({ taskId: id });
export const taskObserveResponseSchema = z.strictObject({
  taskId: id,
  status: z.literal("observing"),
  recovery: z.literal("task/plan"),
});
export const taskUnobserveResponseSchema = z.strictObject({ taskId: id, ok: z.boolean() });
export const taskEventNotificationSchema = z
  .strictObject({
    taskId: id,
    event: sessionEventV13NotificationSchema,
  })
  .superRefine((value, ctx) => {
    if (
      value.event.sessionId !== value.taskId ||
      (value.event.planIdentity !== undefined && value.event.planIdentity.taskId !== value.taskId)
    )
      ctx.addIssue({ code: "custom", message: "Task event original emitter identity changed" });
  });
export type TaskObserveParams = z.infer<typeof taskObserveParamsSchema>;
export type TaskObserveResponse = z.infer<typeof taskObserveResponseSchema>;
export type TaskEventNotification = z.infer<typeof taskEventNotificationSchema>;
