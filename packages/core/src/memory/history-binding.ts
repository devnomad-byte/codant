import { z } from "zod";
import { memoryTaskIdentitySchema } from "../context/memory-task-source-schema.js";
import { MemoryAntibodyBindingError } from "./antibody-source.js";

/** History namespace only; the original reader still proves the full execution identity. */
const source = z.discriminatedUnion("kind", [
  z.strictObject({
    version: z.literal(1),
    kind: z.literal("session"),
    sessionId: memoryTaskIdentitySchema.shape.taskId,
  }),
  z.strictObject({ version: z.literal(1), kind: z.literal("task") }),
]);
export type MemoryHistorySource = z.infer<typeof source>;
export interface MemoryHistoryBinding {
  readonly taskId: string;
  readonly workspaceRoot: string;
  readonly historySource?: MemoryHistorySource;
}
export function parseMemoryHistorySource(input: unknown): MemoryHistorySource {
  const result = source.safeParse(input);
  if (!result.success) throw new MemoryAntibodyBindingError("记忆历史来源记录无效，未处理");
  return Object.freeze(result.data);
}
