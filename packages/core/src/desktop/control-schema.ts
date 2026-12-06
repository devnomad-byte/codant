import { z } from "zod";
import { desktopGrantRequestSchema, desktopTargetSchema } from "./grant-schema.js";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const through = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const envelope = { version: z.literal(1), id };
const targetKind = desktopTargetSchema.shape.kind;
const targets = z
  .array(desktopTargetSchema)
  .max(64)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length);
const list = z.strictObject({ kind: z.literal("targets"), targetKind });
const select = z.strictObject({
  kind: z.literal("select"),
  purpose: z.enum(["attachment", "modelAccess"]),
  targetKind,
  targetId: z.uuid().optional(),
});
const confirm = z.strictObject({
  kind: z.literal("confirm"),
  grantId: z.uuid(),
  request: desktopGrantRequestSchema,
  targets: targets.min(1).max(5),
});

/** Only the host sends these fixed controls to its verified helper, never arbitrary OS calls. */
export const desktopControlInputSchema = z.discriminatedUnion("kind", [list, select, confirm]);
export const desktopControlRequestSchema = z.discriminatedUnion("kind", [
  list.extend(envelope),
  select.extend(envelope),
  confirm.extend(envelope),
]);
export type DesktopControlInput = z.infer<typeof desktopControlInputSchema>;
export type DesktopControlRequest = z.infer<typeof desktopControlRequestSchema>;

export const desktopControlReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...envelope, kind: z.literal("targets"), targets, truncated: z.boolean() }),
  z.strictObject({
    ...envelope,
    kind: z.literal("selected"),
    target: desktopTargetSchema,
    selectionId: z.uuid(),
    purpose: z.enum(["attachment", "modelAccess"]),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal("confirmed"),
    grantId: z.uuid(),
    approved: z.boolean(),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal("rejected"),
    reason: z.enum(["cancelled", "denied", "unavailable", "unsupported", "invalidTarget", "busy"]),
  }),
]);
export type DesktopControlReply = z.infer<typeof desktopControlReplySchema>;

/** Separate from the existing A2 result: closure of THIS call, not of persistent selections. */
export const desktopActionSettledSchema = z.strictObject({
  ...envelope,
  kind: z.literal("actionSettled"),
  actionId: z.uuid(),
  actionClosed: z.boolean(),
  inputsReleased: z.boolean(),
});
export const desktopStopRequestSchema = z.strictObject({
  ...envelope,
  kind: z.literal("stop"),
  throughId: through,
});
export const desktopStoppedSchema = z.strictObject({
  ...envelope,
  kind: z.literal("stopped"),
  throughId: through,
  resourcesClosed: z.boolean(),
  inputsReleased: z.boolean(),
});
