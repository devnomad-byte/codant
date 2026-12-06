import { z } from "zod";

const id = z.string().min(1).max(512);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const taskContextSourceSchema = z
  .strictObject({
    taskId: id,
    rootTaskId: id,
    agentId: id,
    generation: count,
    rawCount: count.positive(),
    lastRecordId: id,
    sourceSnapshot: z.string().min(1),
  })
  .refine((value) => {
    const prefix = `${value.taskId}.arc-`;
    const suffix = value.sourceSnapshot.slice(prefix.length, -6);
    return (
      value.sourceSnapshot.startsWith(prefix) &&
      value.sourceSnapshot.endsWith(".jsonl") &&
      /^[1-9]\d*$/u.test(suffix) &&
      Number.isSafeInteger(Number(suffix)) &&
      !/[\0/\\:]/u.test(value.sourceSnapshot)
    );
  }, "Task context snapshot does not belong to its original task");

/** A model view references original raw records; its summary is never an execution fact. */
export const taskContextViewSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal("codant-task-context-view"),
    viewId: z.uuid(),
    previousViewId: z.uuid().optional(),
    source: taskContextSourceSchema,
    inputHash: z.string().regex(/^[a-f0-9]{64}$/u),
    hashAlgorithm: z.literal("sha256-json-v1"),
    createdAt: count,
    summary: z.string().min(1).max(1200),
    modelUsed: z.string().min(1).max(512),
    keptRecordIds: z
      .array(id)
      .max(2048)
      .refine((ids) => new Set(ids).size === ids.length),
    beforeTokens: count,
    afterTokens: count,
  })
  .refine((value) => value.afterTokens < value.beforeTokens, "Task context did not shrink");

export type TaskContextSource = z.infer<typeof taskContextSourceSchema>;
export type TaskContextView = z.infer<typeof taskContextViewSchema>;
