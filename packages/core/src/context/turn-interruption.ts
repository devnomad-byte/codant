import { z } from "zod";

import type { NeutralMessage } from "../model/types.js";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));

/** Host-only provenance, never an authorization or an inference from message text. */
export const turnInterruptionFactSchema = z.strictObject({
  sessionId: id,
  taskId: id,
  generation: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  agentId: id,
  caste: z.enum(["worker", "scout"]),
});

export type TurnInterruptionFact = Readonly<z.infer<typeof turnInterruptionFactSchema>>;

export const TURN_INTERRUPTION_NOTICE =
  "[中断标记] 此前有一轮曾中断。该轮操作可能已部分执行或仍在执行；若结果未确认，请先核查，勿盲目重试。";

const facts = new WeakMap<NeutralMessage, TurnInterruptionFact>();

/** The caller must first establish the original turn or validate its persisted record. */
export function createTurnInterruption(
  fact: TurnInterruptionFact,
): Extract<NeutralMessage, { role: "system" }> {
  const checked = Object.freeze(turnInterruptionFactSchema.parse(fact));
  const message = Object.freeze({ role: "system" as const, content: TURN_INTERRUPTION_NOTICE });
  facts.set(message, checked);
  return message;
}

/** Only the original object can carry this host fact; equal text is not evidence. */
export function readTurnInterruption(message: NeutralMessage): TurnInterruptionFact | undefined {
  return facts.get(message);
}
