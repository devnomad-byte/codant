import { z } from "zod";

/** Private opt-in .13 contract; presence bounds a new root, never grants a mode. */
export const permissionCeilingSchema = z.enum(["plan", "confirm", "auto", "full"]);
export type PermissionCeiling = z.infer<typeof permissionCeilingSchema>;
export const permissionCeilingFeatureSchema = z.strictObject({ version: z.literal(1) });
export const PERMISSION_CEILING_FIELDS = Object.freeze({ version: 1 } as const);

/** Presence matters: absent original requests keep the exact old wire and fingerprint. */
export function hasPermissionCeiling(input: unknown): boolean {
  return input !== null && typeof input === "object" && Object.hasOwn(input, "permissionCeiling");
}
