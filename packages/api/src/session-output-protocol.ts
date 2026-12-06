import { z } from "zod";

import { EXEC_CHUNK_BYTES, EXEC_REPLY_BYTES } from "./exec-protocol.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import { sessionEventNotificationSchema } from "./session-event-protocol.js";
import { sessionTaskAcceptedNotificationSchema } from "./submission-protocol.js";

export const SESSION_OUTPUT_CHUNK_BYTES = EXEC_CHUNK_BYTES;
export const SESSION_OUTPUT_MAX_BYTES = EXEC_REPLY_BYTES;
export const SESSION_OUTPUT_UNAVAILABLE = "session-output-unavailable";
export const SESSION_OUTPUT_UNAVAILABLE_CODE = -32061;
export const SESSION_OUTPUT_NOTICE =
  "Codant could not deliver the full reply. Check session history for the original.";

const rpc = z.literal("2.0");
const version = z.literal(1);
const token = z.uuid();
const offset = z
  .int()
  .min(0)
  .max(SESSION_OUTPUT_MAX_BYTES - 1);

export const sessionOutputEnableParamsSchema = z.strictObject({ version });
export const sessionOutputEnableResponseSchema = sessionOutputEnableParamsSchema;
export const sessionOutputReadParamsSchema = z.strictObject({ token, offset });
export const sessionOutputReadResponseSchema = sessionOutputReadParamsSchema.extend({
  dataB64: z
    .string()
    .min(4)
    .max(4 * Math.ceil(SESSION_OUTPUT_CHUNK_BYTES / 3)),
});

const fallback = z.union([
  z.strictObject({
    jsonrpc: rpc,
    method: z.literal("session/event"),
    params: sessionEventNotificationSchema
      .pick({ sessionId: true, turnId: true, seq: true, at: true, durationMs: true, antId: true })
      .extend({
        type: z.literal("turn/completed"),
        summary: z.literal(SESSION_OUTPUT_UNAVAILABLE),
      }),
  }),
  z.strictObject({
    jsonrpc: rpc,
    id: z.string(),
    error: z.strictObject({
      code: z.literal(SESSION_OUTPUT_UNAVAILABLE_CODE),
      message: z.literal(SESSION_OUTPUT_NOTICE),
      data: z.strictObject({ receipt: sessionTaskAcceptedNotificationSchema }).optional(),
    }),
  }),
]);
export type SessionOutputFallback = z.infer<typeof fallback>;
export const sessionOutputReadyNotificationSchema = z.strictObject({
  jsonrpc: rpc,
  method: z.literal("session/outputReady"),
  params: z.strictObject({
    token,
    bytes: z
      .int()
      .min(MAX_FRAME_BYTES + 1)
      .max(SESSION_OUTPUT_MAX_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    fallback,
  }),
});

/** The original dispatcher still validates the reconstructed notification or response. */
export function matchesSessionOutput(value: unknown, expected: SessionOutputFallback): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const envelope = value as Record<string, unknown>;
  if (envelope.jsonrpc !== "2.0") return false;
  if ("id" in expected) {
    const result = envelope.result;
    if (
      envelope.id !== expected.id ||
      envelope.method !== undefined ||
      envelope.error !== undefined ||
      result === null ||
      typeof result !== "object" ||
      !("reply" in result) ||
      typeof result.reply !== "string"
    )
      return false;
    const receipt = expected.error.data?.receipt;
    if (receipt === undefined) return true;
    if (!("status" in result) || result.status !== "completed" || !("receipt" in result))
      return false;
    const parsed = sessionTaskAcceptedNotificationSchema.safeParse(result.receipt);
    return (
      parsed.success &&
      parsed.data.sessionId === receipt.sessionId &&
      parsed.data.submissionId === receipt.submissionId &&
      parsed.data.taskId === receipt.taskId &&
      parsed.data.rootTaskId === receipt.rootTaskId &&
      parsed.data.createdAt === receipt.createdAt
    );
  }
  const event = sessionEventNotificationSchema.safeParse(envelope.params);
  return (
    envelope.method === "session/event" &&
    envelope.id === undefined &&
    event.success &&
    event.data.type === "turn/completed" &&
    event.data.reply !== undefined &&
    event.data.sessionId === expected.params.sessionId &&
    event.data.turnId === expected.params.turnId &&
    event.data.seq === expected.params.seq
  );
}
