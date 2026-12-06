import { z } from "zod";

/** Internal append-only layout facts; these are never model messages. */
export const historySegmentSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("segment"),
  sequence: z.int().nonnegative(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  offset: z.int().nonnegative(),
  bytes: z.int().nonnegative(),
  dev: z.string().regex(/^\d+$/u),
  ino: z.string().regex(/^\d+$/u),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type HistorySegment = z.infer<typeof historySegmentSchema>;
export const historySealSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("sealed"),
  bytes: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
