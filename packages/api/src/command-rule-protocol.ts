import { z } from "zod";
import {
  commandRuleRecordSchema,
  commandRuleScopeSchema,
  commandRuleCursorSchema,
  commandRuleRevocationSchema,
} from "@codant/core/command-rules/schema";

export const COMMAND_RULE_METHODS = [
  "approval/commandRule",
  "approval/rememberCommand",
  "commandRule/list",
  "commandRule/revoke",
  "commandRule/changed",
] as const;

/** Separate opt-in notice: the existing approval/request contract remains unchanged. */
export const commandRuleNoticeSchema = z.discriminatedUnion("available", [
  z.strictObject({
    approvalId: z.string().min(1).max(256),
    available: z.literal(true),
    candidateId: z.uuid(),
    scope: commandRuleScopeSchema,
  }),
  z.strictObject({
    approvalId: z.string().min(1).max(256),
    available: z.literal(false),
    reason: z.string().min(1).max(512),
  }),
]);
export const rememberCommandParamsSchema = z.strictObject({
  approvalId: z.string().min(1).max(256),
  candidateId: z.uuid(),
});
export const rememberCommandResponseSchema = z.strictObject({
  saved: z.literal(true),
  rule: commandRuleRecordSchema,
  /** Approval is not proof that the command ran or completed. */
  approval: z.enum(["approved", "notApproved", "unknown"]),
});
export const commandRuleListParamsSchema = z.strictObject({
  cursor: commandRuleCursorSchema.exactOptional(),
  limit: z.int().min(1).max(100).exactOptional(),
});
export const commandRuleListResponseSchema = z.strictObject({
  revision: z.int().min(0),
  data: z.array(commandRuleRecordSchema).max(100),
  nextCursor: commandRuleCursorSchema.nullable(),
});
export const commandRuleRevokeParamsSchema = z.strictObject({
  ruleId: z.uuid(),
  operationId: z.uuid(),
});
export const commandRuleRevokeResponseSchema = commandRuleRevocationSchema;
export const commandRuleChangedSchema = z.strictObject({ revision: z.int().min(0) });

export type CommandRuleNotice = z.infer<typeof commandRuleNoticeSchema>;
export type RememberCommandParams = z.infer<typeof rememberCommandParamsSchema>;
export type RememberCommandResponse = z.infer<typeof rememberCommandResponseSchema>;
export type CommandRuleListParams = z.infer<typeof commandRuleListParamsSchema>;
export type CommandRuleListResponse = z.infer<typeof commandRuleListResponseSchema>;
export type CommandRuleRevokeParams = z.infer<typeof commandRuleRevokeParamsSchema>;
export type CommandRuleRevokeResponse = z.infer<typeof commandRuleRevokeResponseSchema>;

/** Includes JSON escaping, request identity, envelope and the newline delimiter. */
export function commandRuleFrameFits(frame: unknown): boolean {
  return new TextEncoder().encode(JSON.stringify(frame) + "\n").byteLength <= 48 * 1024;
}

export const commandRuleProtocolSchemas = {
  commandRuleNotice: commandRuleNoticeSchema,
  rememberCommandParams: rememberCommandParamsSchema,
  rememberCommandResponse: rememberCommandResponseSchema,
  commandRuleListParams: commandRuleListParamsSchema,
  commandRuleListResponse: commandRuleListResponseSchema,
  commandRuleRevokeParams: commandRuleRevokeParamsSchema,
  commandRuleRevokeResponse: commandRuleRevokeResponseSchema,
  commandRuleChanged: commandRuleChangedSchema,
};
