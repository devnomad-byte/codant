import { z } from "zod";

import { IMAGE_COUNT, inputImageSchema } from "./image-input-protocol.js";

const id = z.string().min(1).max(256);
const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const sessionTaskAcceptedNotificationSchema = z.strictObject({
  version: z.literal(1),
  status: z.literal("accepted"),
  sessionId: id,
  submissionId: uuid,
  taskId: id,
  rootTaskId: id,
  createdAt: z.int().min(0),
});
export const sessionSendV6ParamsSchema = z.strictObject({
  sessionId: id,
  text: z.string().min(1),
  submissionId: uuid,
  intent: z.enum(["message", "parallel"]).optional(),
  images: z.array(inputImageSchema).max(IMAGE_COUNT).optional(),
});
export const sessionSendV6ResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("completed"),
    reply: z.string(),
    receipt: sessionTaskAcceptedNotificationSchema,
    pressure: z
      .strictObject({ ratio: z.number(), source: z.enum(["usage", "estimate"]) })
      .optional(),
  }),
  z.strictObject({
    status: z.literal("alreadyAccepted"),
    receipt: sessionTaskAcceptedNotificationSchema,
  }),
  z.strictObject({ status: z.literal("pending"), sessionId: id, submissionId: uuid }),
]);
export type SessionSendV6Params = z.infer<typeof sessionSendV6ParamsSchema>;
export type SessionSendV6Response = z.infer<typeof sessionSendV6ResponseSchema>;
export type SessionTaskAcceptedNotification = z.infer<typeof sessionTaskAcceptedNotificationSchema>;
