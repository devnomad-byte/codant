import { z } from "zod";

/** Fixed display-only text; original Git errors and paths never enter this event. */
export const GIT_CONTEXT_UNAVAILABLE_SUMMARY = "本次未取得 Git 状态，不能据此判断工作区是否干净。";

// —— DDD 09：会话轮次过程事件通知（turn/model/delta/tool 最小集；终态权威、delta 可丢）。 ——
export const sessionEventTypeSchema = z.enum([
  "turn/started",
  "model/started",
  "model/text-delta",
  "model/reasoning-delta",
  "model/completed",
  "tool/started",
  "tool/completed",
  "search/started",
  "search/completed",
  "turn/completed",
  "turn/interrupted",
  "turn/failed",
  "compact/started",
  "microcompact/completed",
  "compact/completed",
  "compact/failed",
  "plan/updated",
]);
export const sessionEventNotificationSchema = z.strictObject({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  seq: z.number().int().min(1),
  type: sessionEventTypeSchema,
  at: z.number().int(),
  delta: z.string().optional(),
  tool: z.string().optional(),
  summary: z.string().optional(),
  preview: z.string().optional(),
  isError: z.boolean().optional(),
  reply: z.string().optional(),
  error: z.string().optional(),
  usage: z
    .strictObject({ inputTokens: z.number().int(), outputTokens: z.number().int() })
    .optional(),
  durationMs: z.number().int().optional(),
  /* DDD17：蚁归属与压缩字段 */
  antId: z.string().min(1).optional(),
  reason: z.enum(["auto", "manual"]).optional(),
  beforeMessages: z.number().int().optional(),
  beforeTokens: z.number().int().optional(),
  contextWindow: z.number().int().optional(),
  keptMessages: z.number().int().optional(),
  summaryPreview: z.string().optional(),
  pressureAfter: z.number().optional(),
  consecutiveFailures: z.number().int().optional(),
  circuitOpen: z.boolean().optional(),
  clearedRounds: z.number().int().optional(),
  savedTokensEst: z.number().int().optional(),
  /* DDD18：厂商原生搜索字段（query 已截断展示；searchCalls 永不出 wire） */
  query: z.string().optional(),
  resultCount: z.number().int().optional(),
  searchStatus: z.enum(["ok", "failed"]).optional(),
  /* DDD30 A：计划清单字段（plan/updated 渲染态） */
  plan: z
    .array(
      z.strictObject({
        step: z.string().min(1),
        status: z.enum(["pending", "in_progress", "completed"]),
      }),
    )
    .optional(),
  planExplanation: z.string().optional(),
});
const planId = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
const planCounter = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const planIdentitySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    revision: planCounter,
    taskId: planId,
    rootTaskId: planId,
    attempt: z.number().int().min(0).max(1),
    agentId: planId,
    generation: planCounter,
    sourceRecord: z.strictObject({ recordId: z.uuid(), toolCallId: planId }).readonly(),
  })
  .readonly();

export const sessionEventV13Fields = { planIdentity: planIdentitySchema.optional() };

export function checkPlanIdentity(
  event: z.infer<typeof sessionEventNotificationSchema> & {
    planIdentity?: z.infer<typeof planIdentitySchema> | undefined;
  },
  ctx: { addIssue(issue: { code: "custom"; message: string }): void },
): void {
  if (
    event.planIdentity !== undefined &&
    (event.type !== "plan/updated" ||
      event.plan === undefined ||
      event.plan.length === 0 ||
      (event.antId !== undefined && event.antId !== event.planIdentity.agentId))
  )
    ctx.addIssue({ code: "custom", message: "计划身份须属于同原计划与码蚁事件" });
}

export const sessionEventV13NotificationSchema = sessionEventNotificationSchema
  .extend(sessionEventV13Fields)
  .superRefine(checkPlanIdentity);
export type PlanIdentityWire = z.infer<typeof planIdentitySchema>;
export type SessionEventWire = z.infer<typeof sessionEventV13NotificationSchema>;

/** Freeze the exact projected values retained between preflight and publication. */
export function freezeSessionEventWire(event: SessionEventWire): SessionEventWire {
  const wire = { ...event };
  if (wire.plan !== undefined) {
    wire.plan = wire.plan.map((item) => Object.freeze({ ...item }));
    Object.freeze(wire.plan);
  }
  if (wire.usage !== undefined) wire.usage = Object.freeze({ ...wire.usage });
  if (wire.planIdentity !== undefined)
    wire.planIdentity = Object.freeze({
      ...wire.planIdentity,
      sourceRecord: Object.freeze({ ...wire.planIdentity.sourceRecord }),
    });
  return Object.freeze(wire);
}
