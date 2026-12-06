import { z } from "zod";

const id = z.string().min(1).max(256);
const time = z.int().min(0);
const message = z.string().max(4000);
const identity = {
  actionId: id,
  agentId: id,
  generation: z.int().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
};
const resource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("path"),
    key: z.string().min(1).max(32768),
    scope: z.enum(["file", "tree"]),
  }),
  z.strictObject({ kind: z.literal("global") }),
]);
const policySource = z.strictObject({
  kind: z.literal("commandRule"),
  ruleId: id,
  revision: z.int().min(1),
});
const activeAction = z
  .strictObject({
    ...identity,
    kind: z.enum(["file", "patch", "bash", "mcp", "hook", "merge"]),
    resources: z.array(resource).min(1).max(256),
    startedAt: time,
    policySource: policySource.exactOptional(),
  })
  .superRefine((value, ctx) => {
    if (value.policySource !== undefined && value.kind !== "bash")
      ctx.addIssue("Only bash actions can carry a remembered command source");
  });
const receipt = z.strictObject({
  ...identity,
  settledAt: time,
  outcome: z.enum(["succeeded", "failed", "notDispatched", "unknown"]),
  message: message.exactOptional(),
  policySource: policySource.exactOptional(),
  process: z
    .strictObject({
      exitCode: z.int().nullable(),
      timedOut: z.boolean(),
      denied: z.boolean(),
      assemblyFailure: z.boolean(),
    })
    .exactOptional(),
});
// Settlement inherits the original active action's source; callers cannot supply one.
export const actionReceiptSchema = receipt.omit({ settledAt: true, policySource: true });
const approvalIdentity = { ...identity, approvalId: id, ownerId: id, createdAt: time };
const approval = z.discriminatedUnion("state", [
  z.strictObject({ ...approvalIdentity, state: z.literal("pending"), expiresAt: time }),
  z
    .strictObject({
      ...approvalIdentity,
      state: z.literal("decided"),
      decidedAt: time,
      decision: z.enum(["approved", "approved_for_session", "denied", "abort"]),
      source: z.enum(["interactive", "sessionGrant"]),
      grantId: id.exactOptional(),
    })
    .superRefine((value, ctx) => {
      if (value.source === "interactive" && value.grantId !== undefined)
        ctx.addIssue("Interactive approval cannot carry a session grant");
      if (
        value.source === "sessionGrant" &&
        (value.grantId === undefined ||
          !["approved", "approved_for_session"].includes(value.decision))
      )
        ctx.addIssue("A session grant requires its identity and an approval decision");
    }),
]);

/** Optional on legacy cards; new facts never supply defaults or erase prior control state. */
export const executionControlSchema = z.strictObject({
  version: z.literal(1),
  blocked: z
    .strictObject({
      reason: z.enum(["cancelled", "leaseLost", "interrupted", "unknown"]),
      at: time,
      message,
    })
    .exactOptional(),
  cancel: z.strictObject({ requestedAt: time, reason: message }).exactOptional(),
  activeAction: activeAction.exactOptional(),
  receipt: receipt.exactOptional(),
  approval: approval.exactOptional(),
});

export type ExecutionControl = z.infer<typeof executionControlSchema>;
