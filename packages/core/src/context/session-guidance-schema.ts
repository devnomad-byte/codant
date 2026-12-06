import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));
const hash = z.string().regex(/^[a-f0-9]{64}$/u);

/** Audit provenance carried by the first user record itself; never an authorization grant. */
export const sessionGuidanceSourceSchema = z.strictObject({
  kind: z.literal("codant-guidance"),
  version: z.literal(1),
  inputId: z.uuid(),
  revision: z.int().positive(),
  contentSha256: hash,
  userRecordId: z.uuid(),
  activity: z.strictObject({
    sessionId: id,
    taskId: id,
    agentId: id,
    generation: z.int().positive(),
  }),
});

/** Exact confirmed raw prefix, including the last adopted model-view reference and its tail. */
export const sessionHistoryCheckpointSchema = z.strictObject({
  sessionId: id,
  bytes: z.int().nonnegative(),
  sha256: hash,
});

/** Persisted before touching the new user or its attachments. */
export const sessionGuidancePreparedSchema = z
  .strictObject({ source: sessionGuidanceSourceSchema, base: sessionHistoryCheckpointSchema })
  .refine((value) => value.base.sessionId === value.source.activity.sessionId);

/** A deterministic append result, not an intent or proof that a model has sampled it. */
export const sessionGuidanceAdoptionSchema = z
  .strictObject({
    ts: z.int().nonnegative(),
    role: z.literal("system"),
    name: z.literal("codant_guidance_adoption"),
    version: z.literal(1),
    source: sessionGuidanceSourceSchema,
    base: sessionHistoryCheckpointSchema,
    result: z.strictObject({
      algorithm: z.literal("append-guidance-v1"),
      userRecordSha256: hash,
      attachmentSha256: hash.optional(),
    }),
  })
  .refine((value) => value.base.sessionId === value.source.activity.sessionId);

export type SessionGuidanceSource = z.infer<typeof sessionGuidanceSourceSchema>;
export type SessionGuidanceAdoption = z.infer<typeof sessionGuidanceAdoptionSchema>;
export type SessionHistoryCheckpoint = z.infer<typeof sessionHistoryCheckpointSchema>;
export type SessionGuidancePrepared = z.infer<typeof sessionGuidancePreparedSchema>;
export type SessionGuidanceRecovery =
  | { readonly state: "absent" | "historySaved" }
  | { readonly state: "viewAdopted"; readonly adoption: SessionGuidanceAdoption };

// This host-only identity is reconstructed from the existing envelope, never model text.
const nonInitialUserMessages = new WeakSet<object>();
export function setNonInitialUserMessage(message: object, value: boolean): void {
  if (value) nonInitialUserMessages.add(message);
  else nonInitialUserMessages.delete(message);
}
export function isNonInitialUserMessage(message: object): boolean {
  return nonInitialUserMessages.has(message);
}
export function copyNonInitialUserMessage<T extends object>(source: object, target: T): T {
  setNonInitialUserMessage(target, isNonInitialUserMessage(source));
  return target;
}
