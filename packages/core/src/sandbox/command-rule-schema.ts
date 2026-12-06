import { z } from "zod";

const encoder = new TextEncoder();
const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = (bytes: number) =>
  z
    .string()
    .min(1)
    .refine((value) => !value.includes("\0") && encoder.encode(value).length <= bytes);
const path = text(4096).refine((value) => /^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(value));
export const commandRuleScopeSchema = z.strictObject({
  command: text(32768),
  workspaceRoot: path,
  physicalWorkspaceRoot: path,
  cwd: path,
});
export const commandRuleSourceSchema = z.strictObject({
  approvalId: text(512),
  ownerId: text(512),
  taskId: text(512),
  actionId: text(512),
  agentId: text(512),
  generation: count.min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
});
export const commandRuleGrantSchema = z.strictObject({
  operationId: z.uuid(),
  scope: commandRuleScopeSchema,
  source: commandRuleSourceSchema,
});
export const commandRuleRecordSchema = z
  .strictObject({
    version: z.literal(1),
    ruleId: z.uuid(),
    revision: count.min(1),
    operationId: z.uuid(),
    createdAt: count,
    scope: commandRuleScopeSchema,
    source: commandRuleSourceSchema,
  })
  .refine(
    (value) => encoder.encode(JSON.stringify(value)).length <= 40960,
    "Command rule exceeds its complete record budget",
  );
export const commandRuleRevocationSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("revoke"),
  ruleId: z.uuid(),
  revision: count.min(1),
  operationId: z.uuid(),
  createdAt: count,
});
export const commandRuleOperationSchema = z.union([
  commandRuleRecordSchema,
  commandRuleRevocationSchema,
]);
export const commandRuleCursorSchema = z.strictObject({ revision: count, after: count });
export const commandRuleListParamsSchema = z.strictObject({
  cursor: commandRuleCursorSchema.exactOptional(),
  limit: count.min(1).max(100).exactOptional(),
});
export const commandRulePageSchema = z.strictObject({
  revision: count,
  data: z.array(commandRuleRecordSchema).max(100),
  nextCursor: commandRuleCursorSchema.nullable(),
});
export type CommandRuleScope = z.infer<typeof commandRuleScopeSchema>;
export type CommandRuleSource = z.infer<typeof commandRuleSourceSchema>;
export type CommandRuleGrant = z.infer<typeof commandRuleGrantSchema>;
export type CommandRuleRecord = z.infer<typeof commandRuleRecordSchema>;
export type CommandRuleRevocation = z.infer<typeof commandRuleRevocationSchema>;
export type CommandRuleOperation = z.infer<typeof commandRuleOperationSchema>;
export type CommandRuleCursor = z.infer<typeof commandRuleCursorSchema>;
export type CommandRulePage = z.infer<typeof commandRulePageSchema>;
export type CommandRuleListParams = z.infer<typeof commandRuleListParamsSchema>;
export type CommandRuleMatch = Pick<CommandRuleRecord, "ruleId" | "revision">;
