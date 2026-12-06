import { z } from "zod";
import { desktopActionReplySchema } from "./action-protocol.js";
import type { DesktopActionReply } from "./action-protocol.js";
import { desktopActionSchema, desktopActionRequirement } from "./action-schema.js";
import type { DesktopAction } from "./action-schema.js";
import { desktopActionOutcomeSchema, desktopTargetSchema } from "./grant-schema.js";
import type { DesktopActionOutcome, DesktopTarget } from "./grant-schema.js";
import type { DesktopToolInvocation, DesktopTurnContext } from "./turn.js";

const identifier = z.string().min(1).max(256);
export const desktopToolAuditSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal("host-desktop"),
  sessionId: identifier,
  submissionId: identifier,
  taskId: identifier,
  agentId: identifier,
  generation: z.number().int().nonnegative(),
  grantId: z.uuid(),
  actionId: z.uuid(),
  callId: identifier,
  turnId: identifier,
  action: z.string().min(1).max(32),
  capability: z.enum([
    "observe",
    "windowAction",
    "desktopInput",
    "clipboardRead",
    "clipboardWrite",
  ]),
  target: desktopTargetSchema,
  outcome: desktopActionOutcomeSchema,
  resourcesSettled: z.boolean(),
  recordedAt: z.number().int().nonnegative(),
});
export type DesktopToolAudit = z.infer<typeof desktopToolAuditSchema>;
export interface DesktopToolReceipt {
  readonly audit: DesktopToolAudit;
  readonly reply: DesktopActionReply | undefined;
  /** Only the original ticket can permit a newly acquired image to enter history/model context. */
  canDeliver(): boolean;
}
const issued = new WeakSet<DesktopToolReceipt>();

/** Trusted host only. A model-written object or historical JSON cannot issue this capability. */
export function issueDesktopToolReceipt(input: {
  readonly context: DesktopTurnContext;
  readonly invocation: DesktopToolInvocation;
  readonly grantId: string;
  readonly actionId: string;
  readonly action: DesktopAction;
  readonly target: DesktopTarget;
  readonly outcome: DesktopActionOutcome;
  readonly resourcesSettled: boolean;
  readonly reply?: DesktopActionReply;
  readonly canDeliver: () => boolean;
}): DesktopToolReceipt {
  const action = desktopActionSchema.parse(input.action);
  const requirement = desktopActionRequirement(action);
  const target = desktopTargetSchema.parse(input.target);
  if (target.id !== action.targetId || !requirement.kinds.includes(target.kind))
    throw new Error("宿主回执不是原动作目标。");
  const reply = input.reply === undefined ? undefined : desktopActionReplySchema.parse(input.reply);
  if (
    (reply !== undefined &&
      (reply.actionId !== input.actionId ||
        reply.targetId !== target.id ||
        reply.outcome !== input.outcome)) ||
    (input.outcome === "accepted" && reply === undefined)
  )
    throw new Error("宿主回执与原实际结果不符。");
  const audit = desktopToolAuditSchema.parse({
    version: 1,
    source: "host-desktop",
    sessionId: input.context.sessionId,
    submissionId: input.context.submissionId,
    taskId: input.context.taskId,
    agentId: input.context.agentId,
    generation: input.context.generation,
    grantId: input.grantId,
    actionId: input.actionId,
    ...input.invocation,
    action: action.kind,
    capability: requirement.capability,
    target,
    outcome: input.outcome,
    resourcesSettled: input.resourcesSettled,
    recordedAt: Math.floor(Date.now() / 1000),
  });
  Object.freeze(audit.target);
  Object.freeze(audit);
  const { resourcesSettled, outcome, canDeliver } = input;
  const receipt = Object.freeze({
    audit,
    reply,
    canDeliver: () => resourcesSettled && outcome === "accepted" && canDeliver(),
  });
  issued.add(receipt);
  return receipt;
}

export function assertDesktopToolReceipt(receipt: DesktopToolReceipt): void {
  if (!issued.has(receipt)) throw new Error("缺少原宿主签发的工具回执。");
}
