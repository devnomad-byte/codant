import { z } from "zod";

const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !/[\\/:\0\r\n]/u.test(value) &&
      ![".", ".."].includes(value) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value),
    "Invalid history identifier",
  );
export const taskHistoryKindSchema = z.enum(["all", "model", "tool", "message", "compact"]);
export const taskHistoryReadInputSchema = z
  .object({
    taskId: identifier,
    rootTaskId: identifier,
    kind: taskHistoryKindSchema,
    source: z.enum(["raw", "context-view"]),
    includeSearchSources: z.literal(true).optional(),
    viewId: z.string().uuid().optional(),
    cursor: z.string().min(1).max(4096).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.source === "context-view") !== (value.viewId !== undefined))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A context view requires its adopted viewId",
      });
  });
export type TaskHistoryReadInput = z.infer<typeof taskHistoryReadInputSchema>;

export const taskHistoryFragmentSchema = z
  .object({
    kind: z.enum(["model", "tool", "message", "compact", "notice"]),
    lineOffset: z.number().int().nonnegative(),
    recordId: z.string().max(256).optional(),
    generation: z.number().int().nonnegative().optional(),
    role: z.enum(["user", "assistant", "tool", "system"]).optional(),
    callId: z.string().max(256).optional(),
    toolIndex: z.number().int().nonnegative().optional(),
    field: z.string().max(256),
    /** UTF-16 offset in the redacted public field; raw file bytes are a separate watermark. */
    textOffset: z.number().int().nonnegative(),
    text: z.string(),
    end: z.boolean(),
    viewId: z.string().uuid().optional(),
    status: z.string().max(64).optional(),
    valid: z.boolean().optional(),
  })
  .strict();
export type TaskHistoryFragment = z.infer<typeof taskHistoryFragmentSchema>;

export const taskHistoryReadResultSchema = z
  .object({
    state: z.enum(["readable", "missing", "empty", "source-changed"]),
    taskId: identifier,
    rootTaskId: identifier,
    source: z.enum(["raw", "context-view"]),
    capturedBytes: z.number().int().nonnegative(),
    sourceSHA256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    data: z.array(taskHistoryFragmentSchema).max(64),
    nextCursor: z.string().max(4096).optional(),
    progress: z
      .object({
        readBytes: z.number().int().nonnegative(),
        totalBytes: z.number().int().nonnegative(),
      })
      .strict(),
    complete: z.boolean(),
    reason: z.string().max(512).optional(),
    sessionId: identifier.optional(),
    scope: z.enum(["task", "session-wide"]).optional(),
  })
  .strict();
export type TaskHistoryReadResult = z.infer<typeof taskHistoryReadResultSchema>;
