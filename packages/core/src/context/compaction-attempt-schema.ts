import { z } from "zod";

const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const identity = z.string().min(1).max(512);

/** Host facts from one logical compact call; missing usage remains unknown. */
export const compactionAttemptSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  attempt: z.number().int().positive().max(64),
  model: z.strictObject({
    alias: identity,
    provider: identity,
    wire: z.enum(["openai-chat-completions", "anthropic-messages", "openai-responses"]),
    requestModel: identity,
    responseModel: identity.optional(),
  }),
  outcome: z.enum(["returned", "failed"]),
  finishReason: z.enum(["stop", "tool_use", "pause", "length", "error"]).optional(),
  usage: z.strictObject({
    inputTokens: tokens.optional(),
    outputTokens: tokens.optional(),
  }),
  cache: z.literal("unknown"),
  requests: z
    .strictObject({
      source: z.literal("root-token-budget"),
      version: z.literal(1),
      rootTaskId: identity,
      taskId: identity,
      ticketIds: z
        .array(z.uuid())
        .max(64)
        .refine((ids) => new Set(ids).size === ids.length),
      complete: z.boolean(),
    })
    .optional(),
});

export type CompactionAttempt = z.infer<typeof compactionAttemptSchema>;
