import { z } from "zod";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";

/** DDD31: public notice projects existing execution identity; it never grants approval. */
export const approvalNoticeLegacySchema = z.strictObject({
  approvalId: z.string().min(1),
  tool: z.string(),
  path: z.string(),
  preview: z.string().optional(),
});
export const approvalNoticeSchema = approvalNoticeLegacySchema.extend({
  executionIdentity: z
    .strictObject({
      taskId: z.string().min(1),
      actionId: z.string().min(1),
      agentId: z.string().min(1),
      generation: z.number().int().nonnegative(),
    })
    .optional(),
});
export type ApprovalNotice = z.infer<typeof approvalNoticeSchema>;

/** Observation of the original approval only; it does not certify tool execution. */
export const approvalClosedNotificationSchema = z.discriminatedUnion("status", [
  z.strictObject({
    approvalId: z.string().min(1),
    status: z.literal("settled"),
    decision: z.enum(["approved", "approved_for_session", "denied", "abort"]),
  }),
  z.strictObject({
    approvalId: z.string().min(1),
    status: z.literal("unconfirmed"),
  }),
]);
export type ApprovalClosedNotification = z.infer<typeof approvalClosedNotificationSchema>;

/** Additive opt-in: legacy clients keep receiving only their original notification methods. */
export const approvalSubscribeParamsSchema = z.strictObject({});
export const approvalSubscribeResponseSchema = z.strictObject({ subscribed: z.literal(true) });

/** The original connection projects its negotiated version without exposing private authority. */
export function approvalNotifierForVersion(
  version: () => string,
  send: (notification: {
    jsonrpc: "2.0";
    method: "approval/request";
    params: ApprovalNotice;
  }) => void,
): (request: ApprovalNotice) => void {
  return (value) => {
    const notice = approvalNoticeSchema.parse(value);
    const params =
      version() === DAILY_PROTOCOL_VERSION
        ? notice
        : approvalNoticeLegacySchema.parse({
            approvalId: notice.approvalId,
            tool: notice.tool,
            path: notice.path,
            ...(notice.preview === undefined ? {} : { preview: notice.preview }),
          });
    send({ jsonrpc: "2.0", method: "approval/request", params });
  };
}
