import { z } from "zod";
import { imageReferenceSchema } from "./image-reference-schema.js";
import type { NeutralMessage } from "../model/types.js";

export const DESKTOP_IMAGE_ASSEMBLY_RECORD = "codant_desktop_image_assembled";

/** Historical provenance only: this record never grants a new host action or image read. */
export const desktopImageFactSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal("host-desktop-image"),
  phase: z.enum(["captured", "assembled"]),
  actionId: z.uuid(),
  grantId: z.uuid(),
  targetId: z.uuid(),
  taskId: z.string().min(1).max(256),
  generation: z.number().int().nonnegative(),
  toolCallId: z.string().min(1).max(256),
  turnId: z.string().min(1).max(256),
  image: imageReferenceSchema,
  width: z.number().int().positive().max(16384),
  height: z.number().int().positive().max(16384),
  model: z.string().min(1).max(256).optional(),
  recordedAt: z.number().int().nonnegative(),
});
export type DesktopImageFact = z.infer<typeof desktopImageFactSchema>;

const assemblies = new WeakMap<NeutralMessage, DesktopImageFact>();

/** A host-only entry in the original history batch, with no content for model replay. */
export function desktopImageAssembly(captured: DesktopImageFact, model: string): NeutralMessage {
  const fact = desktopImageFactSchema.parse({
    ...captured,
    phase: "assembled",
    model,
    recordedAt: Math.floor(Date.now() / 1000),
  });
  const message = Object.freeze({ role: "system" as const, content: "" });
  Object.freeze(fact.image);
  assemblies.set(message, Object.freeze(fact));
  return message;
}

export function desktopImageAssemblyOf(message: NeutralMessage): DesktopImageFact | undefined {
  return assemblies.get(message);
}
