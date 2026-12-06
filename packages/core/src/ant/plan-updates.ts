import type { PheromoneBus } from "../bus/bus.js";
import { planFactSchema } from "../context/plan-fact-schema.js";
import type { PlanFact } from "../context/plan-fact-schema.js";
import { planOwnerKey, preparePlanConfirmation } from "../context/plan-confirmation.js";
import type { PlanConfirmation } from "../context/plan-confirmation.js";
import type { TurnEmitter, SessionEvent } from "./events.js";
import { parsePlanArgs, renderPlan } from "./plan.js";
import { confirmPlanFact } from "./plan-audit.js";
import type { TaskToolCapture } from "./tool-step.js";
import type { ToolResult } from "./tools.js";

/** A Worker's confirmed revision; the actual plan remains in its original audit records. */
export class PlanUpdates {
  readonly #revisions = new Map<string, number>();

  async update(
    args: string,
    context: {
      readonly bus: PheromoneBus;
      readonly taskId: string;
      readonly agentId: string;
      readonly generation: number;
      readonly emitter: TurnEmitter | undefined;
      readonly capture: TaskToolCapture | undefined;
      readonly assertCurrent: () => void;
      readonly recordActivity: () => void;
    },
  ): Promise<ToolResult> {
    const parsed = parsePlanArgs(args);
    if (!parsed.ok || parsed.state === undefined)
      return { output: `错误：${parsed.error ?? "参数无效"}`, isError: true };
    const { capture, emitter } = context;
    if (capture?.planSource === undefined || emitter === undefined)
      return { output: "错误：计划缺少原工具审计或事件来源，原计划未修改。", isError: true };
    context.assertCurrent();
    const task = context.bus.delegationHistory(context.taskId).task;
    const owner = emitter.planOwner();
    const key = planOwnerKey(owner);
    const previousRevision = this.#revisions.get(key) ?? context.bus.confirmedPlanRevision(owner);
    let fact: PlanFact;
    let event: SessionEvent;
    let confirmation: PlanConfirmation;
    try {
      fact = planFactSchema.parse({
        schemaVersion: 1,
        revision: Math.max(previousRevision, capture.planSource.previousRevision) + 1,
        taskId: context.taskId,
        rootTaskId: task.rootTaskId,
        attempt: task.retryAttempt?.ordinal ?? 0,
        agentId: context.agentId,
        generation: context.generation,
        sourceRecord: {
          recordId: capture.planSource.recordId,
          toolCallId: capture.planSource.toolCallId,
        },
        plan: parsed.state.items,
        ...(parsed.state.explanation === undefined
          ? {}
          : { explanation: parsed.state.explanation }),
      });
      event = emitter.preparePlan({
        plan: fact.plan,
        ...(fact.explanation === undefined ? {} : { planExplanation: fact.explanation }),
        planFact: fact,
      });
      confirmation = preparePlanConfirmation(owner, fact, event);
    } catch (cause) {
      return {
        output: `错误：计划身份或完整事件封包不合法（${cause instanceof Error ? cause.message : String(cause)}），原计划未修改。`,
        isError: true,
      };
    }
    context.assertCurrent();
    const result: ToolResult = { output: renderPlan(parsed.state), isError: false, planFact: fact };
    capture.capture(result);
    await capture.persist(); // Preserve the original storage failure; no revision or success event.
    context.assertCurrent();
    context.bus.confirmPlan(confirmation); // Same lease, append-only host confirmation after raw audit.
    confirmPlanFact(fact);
    this.#revisions.set(key, fact.revision);
    context.assertCurrent();
    context.recordActivity();
    emitter.emitPreparedPlan(event);
    return result;
  }
}
