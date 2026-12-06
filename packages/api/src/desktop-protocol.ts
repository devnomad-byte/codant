import { z } from "zod";
import {
  desktopGrantRequestSchema,
  desktopGrantStatusSchema,
  desktopTargetSchema,
} from "@codant/core/desktop/grant-schema";
import { sessionSendV6ParamsSchema } from "./submission-protocol.js";

export const DESKTOP_METHODS = [
  "desktop/targets",
  "desktop/grant",
  "desktop/status",
  "desktop/revoke",
  "desktop/changed",
] as const;

// Session IDs are the original opaque wire IDs, including retained chat/exec histories.
const sessionId = sessionSendV6ParamsSchema.shape.sessionId;
/** Selection is performed by the original helper; an opaque ID alone never grants access. */
export const desktopTargetsParamsSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    sessionId,
    operation: z.literal("list"),
    targetKind: desktopTargetSchema.shape.kind,
  }),
  z.strictObject({
    sessionId,
    operation: z.literal("select"),
    targetKind: desktopTargetSchema.shape.kind,
    targetId: z.uuid().optional(),
  }),
]);
export const desktopTargetsResponseSchema = z.strictObject({
  sessionId,
  targets: z.array(desktopTargetSchema).max(64),
  truncated: z.boolean(),
  selected: z.boolean(),
});
export const desktopGrantParamsSchema = z.strictObject({
  sessionId,
  request: desktopGrantRequestSchema,
});
export const desktopStatusParamsSchema = z.strictObject({ sessionId });
export const desktopAccessStatusSchema = z.strictObject({
  sessionId,
  accessId: z.uuid(),
  owned: z.boolean(),
  grant: desktopGrantStatusSchema,
});
export const desktopStatusResponseSchema = z.strictObject({
  sessionId,
  accesses: z.array(desktopAccessStatusSchema).max(64),
});
export const desktopRevokeParamsSchema = z.strictObject({
  sessionId,
  accessId: z.uuid().optional(),
  /** Both seal admission immediately; stop also awaits the original physical owner. */
  waitForClose: z.boolean().default(false),
});
export type DesktopTargetsParams = z.infer<typeof desktopTargetsParamsSchema>;
export type DesktopAccessStatus = z.infer<typeof desktopAccessStatusSchema>;
export type DesktopStatusResponse = z.infer<typeof desktopStatusResponseSchema>;
