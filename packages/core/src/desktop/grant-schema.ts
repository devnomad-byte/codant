import { z } from "zod";

export const desktopCapabilitySchema = z.enum([
  "observe",
  "windowAction",
  "desktopInput",
  "clipboardRead",
  "clipboardWrite",
]);
export type DesktopCapability = z.infer<typeof desktopCapabilitySchema>;

/** Public descriptions identify host-owned targets; they are never OS handles or authority. */
export const desktopTargetSchema = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(["window", "application", "region", "display", "desktop", "clipboard"]),
  label: z.string().min(1).max(256),
});
export type DesktopTarget = z.infer<typeof desktopTargetSchema>;

const permissionSchema = z.strictObject({
  capability: desktopCapabilitySchema,
  targetId: z.uuid(),
});
const permissionsSchema = z
  .array(permissionSchema)
  .min(1)
  .max(5)
  .refine(
    (permissions) =>
      new Set(permissions.map((permission) => permission.capability)).size === permissions.length,
    "Each desktop capability needs one explicit target scope",
  );
const requestFields = {
  permissions: permissionsSchema,
  durationSeconds: z.number().int().min(1).max(3600).default(900),
};

/** Wire input cannot supply confirmation, connection identity, a task, or a lease. */
export const desktopGrantRequestSchema = z.discriminatedUnion("scope", [
  z.strictObject({ ...requestFields, scope: z.literal("turn"), submissionId: z.uuid() }),
  z.strictObject({ ...requestFields, scope: z.literal("session") }),
]);
export type DesktopGrantRequest = z.infer<typeof desktopGrantRequestSchema>;

export const desktopActionOutcomeSchema = z.enum(["accepted", "rejected", "unknown"]);
export type DesktopActionOutcome = z.infer<typeof desktopActionOutcomeSchema>;
export const desktopGrantReasonSchema = z.enum([
  "revoked",
  "expired",
  "disconnected",
  "target-changed",
  "turn-ended",
  "execution-ended",
  "failure",
]);
export type DesktopGrantReason = z.infer<typeof desktopGrantReasonSchema>;

export const desktopGrantStatusSchema = z.strictObject({
  grantId: z.uuid().nullable(),
  state: z.enum(["idle", "selecting", "active", "closing", "closed"]),
  reason: desktopGrantReasonSchema.nullable(),
  expiresAt: z.number().int().nonnegative().nullable(),
  remainingSeconds: z.number().int().nonnegative(),
  permissions: z.array(permissionSchema).max(5),
  targets: z.array(desktopTargetSchema).max(5),
  inFlight: z
    .strictObject({
      actionId: z.uuid(),
      dispatched: z.boolean(),
      outcome: desktopActionOutcomeSchema.nullable(),
    })
    .nullable(),
});
export type DesktopGrantStatus = z.infer<typeof desktopGrantStatusSchema>;

/** A target selection never expands a different category of grant. */
export function desktopTargetSupports(
  capability: DesktopCapability,
  target: DesktopTarget,
): boolean {
  switch (capability) {
    case "observe":
      return ["window", "application", "region", "display"].includes(target.kind);
    case "windowAction":
      return target.kind === "window" || target.kind === "application";
    case "desktopInput":
      return target.kind === "desktop";
    case "clipboardRead":
    case "clipboardWrite":
      return target.kind === "clipboard";
  }
}
