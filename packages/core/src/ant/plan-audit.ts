import { randomUUID } from "node:crypto";

import type { NeutralMessage, ToolCallBlock } from "../model/types.js";
import type { PlanFact } from "../context/plan-fact-schema.js";

export interface PlanCaptureSource {
  readonly recordId: string;
  readonly toolCallId: string;
  readonly createdAt: number;
  readonly previousRevision: number;
}
const plans = new WeakMap<NeutralMessage, PlanFact>();
const confirmed = new WeakSet<PlanFact>();

/** Allocate the actual result record before the shared tool checks its complete event. */
export function planSourceFor(
  call: ToolCallBlock,
  history: readonly NeutralMessage[],
): PlanCaptureSource | undefined {
  if (call.name !== "update_plan") return undefined;
  let previousRevision = 0;
  for (const message of history) {
    const fact = plans.get(message);
    if (fact !== undefined && confirmed.has(fact))
      previousRevision = Math.max(previousRevision, fact.revision);
  }
  return Object.freeze({
    recordId: randomUUID(),
    toolCallId: call.callId,
    createdAt: Date.now(),
    previousRevision,
  });
}

/** Only the original tool-result capture attaches host facts, never provider message fields. */
export function attachPlanFact(
  message: NeutralMessage,
  fact: PlanFact,
  source: PlanCaptureSource,
): void {
  if (
    message.role !== "tool" ||
    message.name !== "update_plan" ||
    message.toolCallId !== source.toolCallId ||
    fact.sourceRecord.toolCallId !== source.toolCallId ||
    fact.sourceRecord.recordId !== source.recordId
  )
    throw new Error("计划事实缺同原工具结果记录，未附着");
  const known = plans.get(message);
  if (known !== undefined && known !== fact) throw new Error("原工具计划事实不能替换");
  plans.set(message, fact);
}

/** Called only after the original capture's persist promise confirms the saved result. */
export function confirmPlanFact(fact: PlanFact): void {
  confirmed.add(fact);
}

export function readPlanFact(message: NeutralMessage): PlanFact | undefined {
  return plans.get(message);
}
