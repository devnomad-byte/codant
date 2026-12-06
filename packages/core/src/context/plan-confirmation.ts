import { createHash } from "node:crypto";
import { z } from "zod";

import { planFactSchema } from "./plan-fact-schema.js";
import type { PlanFact } from "./plan-fact-schema.js";

const identity = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
export const planOwnerSchema = z
  .strictObject({ kind: z.enum(["session", "task"]), id: identity })
  .readonly();
export type PlanOwner = z.infer<typeof planOwnerSchema>;
export const planConfirmationSchema = z
  .strictObject({
    kind: z.literal("codant.plan-confirmed"),
    version: z.literal(1),
    owner: planOwnerSchema,
    fact: planFactSchema,
    factSHA256: z.string().regex(/^[a-f0-9]{64}$/u),
    event: z
      .strictObject({
        turnId: identity,
        seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      })
      .readonly(),
  })
  .superRefine((value, ctx) => {
    if (value.owner.kind === "task" && value.owner.id !== value.fact.taskId)
      ctx.addIssue({ code: "custom", message: "任务计划须属于原任务观察来源" });
    if (value.factSHA256 !== planFactDigest(value.fact))
      ctx.addIssue({ code: "custom", message: "计划事实与原确认哈希不一致" });
  })
  .readonly();
export type PlanConfirmation = z.infer<typeof planConfirmationSchema>;
const issued = new WeakSet<PlanConfirmation>();

export function planFactDigest(fact: PlanFact): string {
  return createHash("sha256")
    .update(JSON.stringify(planFactSchema.parse(fact)), "utf8")
    .digest("hex");
}
export function planOwnerKey(owner: PlanOwner): string {
  return JSON.stringify(planOwnerSchema.parse(owner));
}

/** Prepared before raw capture; only the original successful writer may then confirm it. */
export function preparePlanConfirmation(
  owner: PlanOwner,
  fact: PlanFact,
  event: { readonly turnId: string; readonly seq: number; readonly at: number },
): PlanConfirmation {
  const confirmation = planConfirmationSchema.parse({
    kind: "codant.plan-confirmed",
    version: 1,
    owner,
    fact,
    factSHA256: planFactDigest(fact),
    event: { turnId: event.turnId, seq: event.seq, at: event.at },
  });
  issued.add(confirmation);
  return confirmation;
}
export function assertIssuedPlanConfirmation(confirmation: PlanConfirmation): void {
  if (!issued.has(confirmation)) throw new Error("计划确认不是原宿主准备的凭据");
  planConfirmationSchema.parse(confirmation);
}

/** Ordinary evidence cannot impersonate the reserved host confirmation source. */
export function isPlanConfirmationText(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "kind" in value &&
    value.kind === "codant.plan-confirmed"
  );
}
export function readPlanConfirmation(text: string): PlanConfirmation | undefined {
  if (!isPlanConfirmationText(text)) return undefined;
  // A malformed reserved record is corruption, never a legacy success or a guessed plan.
  return planConfirmationSchema.parse(JSON.parse(text));
}
