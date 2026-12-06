import { z } from "zod";
import { permissionCeilingSchema } from "./permission-ceiling-protocol.js";

export const HUNT_PROTOCOL_VERSION = "0.12";
export const huntUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
export const huntCheckIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
export const huntPlanCapabilitySchema = z.strictObject({
  deliverable: z.literal(true),
  checkIds: z.literal(true),
  fromTaskId: z.literal(true),
  fromArtifactId: z.literal(true),
});
export const HUNT_PLAN_CAPABILITY = "task/hunt-plan";
export const HUNT_PLAN_FIELDS = Object.freeze({
  deliverable: true,
  checkIds: true,
  fromTaskId: true,
  fromArtifactId: true,
} as const);

/** The 0.12 request is separate from all preserved legacy strict schemas. */
export const huntSubmitParamsSchema = z
  .strictObject({
    title: z.string().min(1),
    acceptance: z.string().optional(),
    real: z.literal(true),
    cwd: z.string().min(1).optional(),
    deliverable: z.enum(["workspace", "answer"]).optional(),
    checkIds: z.array(huntCheckIdSchema).min(1).max(32).optional(),
    fromTaskId: huntUuidSchema.optional(),
    fromArtifactId: huntUuidSchema.optional(),
  })
  .superRefine((input, context) => {
    if (input.checkIds !== undefined && new Set(input.checkIds).size !== input.checkIds.length)
      context.addIssue({ code: "custom", path: ["checkIds"], message: "检查ID不能重复" });
    if (input.fromArtifactId !== undefined && input.fromTaskId === undefined)
      context.addIssue({
        code: "custom",
        path: ["fromArtifactId"],
        message: "工件选择需要原任务完整ID",
      });
    if (input.deliverable === "answer" && input.fromTaskId !== undefined)
      context.addIssue({
        code: "custom",
        path: ["deliverable"],
        message: "回答计划不能同时复用工作区成果",
      });
  });
export type HuntSubmitParams = z.infer<typeof huntSubmitParamsSchema>;
/** safeExtend preserves every original plan refinement; the old strict schema still rejects this extra field. */
export const huntSubmitCeilingParamsSchema = huntSubmitParamsSchema.safeExtend({
  permissionCeiling: permissionCeilingSchema.optional(),
});
export type HuntSubmitCeilingParams = z.infer<typeof huntSubmitCeilingParamsSchema>;

export const huntProtocolSchemas = {
  huntSubmitParams: huntSubmitParamsSchema,
  huntSubmitCeilingParams: huntSubmitCeilingParamsSchema,
  huntPlanCapability: huntPlanCapabilitySchema,
};
