import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      value === value.trim() &&
      value !== "." &&
      value !== ".." &&
      !/[\0\r\n/\\:]/u.test(value) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value),
  );

/** Host terminal provenance. This is neither a Session nor model-generated authority. */
export const memoryTaskIdentitySchema = z.strictObject({
  version: z.literal(1),
  taskId: id,
  rootTaskId: id,
  agentId: id,
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  workspaceRoot: z
    .string()
    .min(1)
    .refine((value) => isAbsolute(value) && !value.includes("\0") && resolve(value) === value),
  status: z.enum(["completed", "failed"]),
  title: z.string().max(16_384),
  failure: z.string().max(1_048_576).optional(),
});
export const memoryTaskSourceSchema = memoryTaskIdentitySchema.extend({
  watermark: z.string().regex(/^sha256-v1:[a-f0-9]{64}$/u),
});
export const memoryTaskCaptureSchema = memoryTaskIdentitySchema.extend({
  agentId: id.optional(),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type MemoryTaskIdentity = z.infer<typeof memoryTaskIdentitySchema>;
export type MemoryTaskSource = z.infer<typeof memoryTaskSourceSchema>;
export type MemoryTaskCapture = z.infer<typeof memoryTaskCaptureSchema>;

/** Bounded host facts accompany the raw transcript without impersonating a user turn. */
export const memoryTaskOutcomeSchema = z.strictObject({
  kind: z.literal("host-task-result"),
  taskId: id,
  status: z.enum(["completed", "failed"]),
  titlePreview: z.string().max(120),
  failurePreview: z.string().max(300).optional(),
});
