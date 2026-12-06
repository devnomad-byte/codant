import { z } from "zod";

/** Model arguments contain no caller, path, lease, permission or delivery-mode authority. */
export const collaboratorListInputSchema = z.strictObject({
  cursor: z.string().max(512).optional(),
});
export const collaborationSendInputSchema = z.strictObject({
  targetTaskId: z.string().min(1).max(512),
  requestId: z.string().uuid(),
  content: z
    .string()
    .min(1)
    .refine(
      (value) => value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 4096,
      "消息正文必须非空且不超过 4KiB",
    ),
});
export const collaborationReceiptInputSchema = z.strictObject({ requestId: z.string().uuid() });
