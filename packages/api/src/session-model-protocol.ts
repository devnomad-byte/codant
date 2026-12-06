import { z } from "zod";
import {
  sessionModelChoiceSchema,
  sessionModelRecordSchema,
  sessionModelTargetSchema,
} from "@codant/core/session-model/schema";

export const SESSION_MODEL_METHODS = [
  "session/modelQuery",
  "session/modelSelect",
  "session/modelTarget",
  "session/modelChanged",
] as const;

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0\r\n]+$/u);
const [requested, applied, failed] = sessionModelRecordSchema.unwrap().options;

export const sessionModelQueryParamsSchema = z.strictObject({
  sessionId: id,
  selectionId: id.optional(),
});
export const sessionModelSelectParamsSchema = z.strictObject({
  sessionId: id,
  selectionId: id,
  expectedCurrentId: id.nullable(),
  choice: sessionModelChoiceSchema,
});
export const sessionModelTargetParamsSchema = z.strictObject({
  sessionId: id,
  alias: id.optional(),
});

/** A receipt reports the original control state; queued never means applied. */
export const sessionModelQueryResponseSchema = z
  .strictObject({
    sessionId: id,
    current: applied.readonly().nullable(),
    pending: z
      .strictObject({
        status: z.enum(["queued", "unconfirmed"]),
        record: requested.readonly(),
      })
      .nullable(),
    failure: failed.readonly().nullable(),
    selection: z
      .strictObject({
        status: z.enum(["queued", "applied", "failed", "unconfirmed"]),
        record: sessionModelRecordSchema,
      })
      .optional(),
  })
  .superRefine((value, context) => {
    const records = [value.current, value.pending?.record, value.failure, value.selection?.record];
    if (records.some((record) => record != null && record.sessionId !== value.sessionId))
      context.addIssue({ code: "custom", message: "模型选择回执包含其它会话记录。" });
    const selection = value.selection;
    if (
      selection !== undefined &&
      selection.record.phase !==
        (selection.status === "queued" || selection.status === "unconfirmed"
          ? "requested"
          : selection.status)
    )
      context.addIssue({ code: "custom", message: "模型选择阶段与原记录不一致。" });
  });
export const sessionModelSelectResponseSchema = sessionModelQueryResponseSchema;
export const sessionModelChangedNotificationSchema = sessionModelQueryResponseSchema;
export const sessionModelTargetResponseSchema = z.strictObject({
  sessionId: id,
  target: sessionModelTargetSchema,
  source: z.enum(["session", "project", "global", "configured"]),
});

export type SessionModelQueryParams = z.infer<typeof sessionModelQueryParamsSchema>;
export type SessionModelSelectParams = z.infer<typeof sessionModelSelectParamsSchema>;
export type SessionModelTargetParams = z.infer<typeof sessionModelTargetParamsSchema>;
export type SessionModelQueryResponse = z.infer<typeof sessionModelQueryResponseSchema>;
export type SessionModelSelectResponse = z.infer<typeof sessionModelSelectResponseSchema>;
export type SessionModelTargetResponse = z.infer<typeof sessionModelTargetResponseSchema>;
export type SessionModelChangedNotification = z.infer<typeof sessionModelChangedNotificationSchema>;

export const sessionModelProtocolSchemas = {
  sessionModelQueryParams: sessionModelQueryParamsSchema,
  sessionModelQueryResponse: sessionModelQueryResponseSchema,
  sessionModelSelectParams: sessionModelSelectParamsSchema,
  sessionModelSelectResponse: sessionModelSelectResponseSchema,
  sessionModelTargetParams: sessionModelTargetParamsSchema,
  sessionModelTargetResponse: sessionModelTargetResponseSchema,
  sessionModelChangedNotification: sessionModelChangedNotificationSchema,
};
