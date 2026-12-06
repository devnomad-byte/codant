import { z } from "zod";

export const IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_B64_CHARS = 4 * Math.ceil(IMAGE_BYTES / 3);
export const IMAGE_COUNT = 4;

/** Transport syntax only; the original image owner also verifies decoded bytes and format. */
export const inputImageSchema = z.strictObject({
  mime: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  dataB64: z
    .string()
    .min(4)
    .max(IMAGE_B64_CHARS)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((text) => text.length % 4 === 0, "Padded Base64 length must be divisible by four")
    .describe("Canonical padded Base64; decoded image bytes are verified before dispatch."),
  detail: z.enum(["auto", "low", "high", "original"]).optional(),
});
export type InputImage = z.infer<typeof inputImageSchema>;
