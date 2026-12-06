import { z } from "zod";

export const IMAGE_PROTOCOL_VERSION = "0.10";
export const SESSION_INPUT_BYTES = 32 * 1024 * 1024;
export const SESSION_INPUT_CHUNK_BYTES = 32 * 1024;
export const SESSION_INPUT_CHUNKS = 1024;
export const SESSION_INPUT_POOL_BYTES = 64 * 1024 * 1024;
export const SESSION_INPUT_DRAFTS = 64;
export const SESSION_INPUT_TIMEOUT_MS = 120_000;
export const SESSION_INPUT_IO_TIMEOUT_MS = 30_000;
export const SESSION_INPUT_METHODS = [
  "session/input/open",
  "session/input/append",
  "session/input/close",
] as const;

const sessionId = z.string().min(1).max(256);
const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const offset = z.int().min(0).max(SESSION_INPUT_BYTES);
export const sessionInputOpenParamsSchema = z.strictObject({
  sessionId,
  submissionId: uuid,
  bytes: z.int().min(1).max(SESSION_INPUT_BYTES),
  sha256: digest,
});
export const sessionInputOpenResponseSchema = z.strictObject({ transferId: uuid, offset });
export const sessionInputAppendParamsSchema = z.strictObject({
  transferId: uuid,
  offset,
  dataB64: z
    .string()
    .min(4)
    .max(4 * Math.ceil(SESSION_INPUT_CHUNK_BYTES / 3))
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((text) => text.length % 4 === 0, "Padded Base64 length must be divisible by four"),
});
export const sessionInputAppendResponseSchema = sessionInputOpenResponseSchema;
export const sessionInputCloseParamsSchema = z.strictObject({ transferId: uuid });
export const sessionInputCloseResponseSchema = z.strictObject({ ok: z.literal(true) });
/** The final small frame consumes exactly one draft of the original session and submission. */
export const sessionSendTransferParamsSchema = z.strictObject({
  sessionId,
  submissionId: uuid,
  transferId: uuid,
});
export type SessionSendTransferParams = z.infer<typeof sessionSendTransferParamsSchema>;
export const sessionInputProtocolSchemas = {
  sessionInputOpenParams: sessionInputOpenParamsSchema,
  sessionInputOpenResponse: sessionInputOpenResponseSchema,
  sessionInputAppendParams: sessionInputAppendParamsSchema,
  sessionInputAppendResponse: sessionInputAppendResponseSchema,
  sessionInputCloseParams: sessionInputCloseParamsSchema,
  sessionInputCloseResponse: sessionInputCloseResponseSchema,
  sessionSendTransferParams: sessionSendTransferParamsSchema,
};
