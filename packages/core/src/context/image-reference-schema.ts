import { z } from "zod";

const sourceSessionId = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      value !== "." &&
      value !== ".." &&
      !/[\0/\\:<>"|?*]/u.test(value) &&
      !value.includes(".arc-") &&
      !/^(?:con|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value),
    "图片来源会话标识无效",
  );
const fields = {
  sourceSessionId,
  mime: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  sizeBytes: z
    .number()
    .int()
    .min(1)
    .max(5 * 1024 * 1024),
  detail: z.enum(["auto", "low", "high", "original"]).optional(),
};
export const imageReferenceSchema = z
  .discriminatedUnion("version", [
    z.strictObject({
      version: z.literal(1),
      ...fields,
      file: z
        .string()
        .regex(
          /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|gif|webp)$/u,
        ),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    }),
    z.strictObject({
      version: z.literal(0),
      storage: z.literal("history").optional(),
      ...fields,
      file: z.string().regex(/^[a-f0-9]{8}\.(?:png|jpg|gif|webp)$/u),
    }),
  ])
  .refine(
    (value) =>
      value.file.endsWith(
        "." +
          {
            "image/png": "png",
            "image/jpeg": "jpg",
            "image/gif": "gif",
            "image/webp": "webp",
          }[value.mime],
      ),
    "图片文件名与MIME不符",
  );

/** Host-only ordered content; never provider input or an authority granted by model arguments. */
export const imageContentSchema = z
  .array(
    z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("text"), text: z.string().max(32 * 1024 * 1024) }),
      z.strictObject({ type: z.literal("imageRef"), image: imageReferenceSchema }),
    ]),
  )
  .min(1)
  .max(2048)
  .superRefine((parts, ctx) => {
    const images = parts.filter((part) => part.type === "imageRef");
    if (
      images.length > 64 ||
      images.reduce((sum, part) => sum + part.image.sizeBytes, 0) > 20 * 1024 * 1024
    )
      ctx.addIssue({ code: "custom", message: "有序图片引用超过64图或20MiB decoded预算" });
  });
export type ImageReference = z.infer<typeof imageReferenceSchema>;
export type ImageContentPart = z.infer<typeof imageContentSchema>[number];
