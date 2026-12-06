import { join } from "node:path";

import { workerRequestMinimum } from "@codant/core/ant";
import type { DelegateBridge, SubtaskHandle } from "@codant/core/ant";
import { loadProjectConfig, ModelBudgetError } from "@codant/core/model";
import type { ModelBudgetOwner, ModelClient } from "@codant/core/model";

import type { ScoutSubtaskQueue } from "./scout-subtask-queue.js";

type Input = Pick<
  Parameters<DelegateBridge["spawnSubtask"]>[0],
  "workspaceRoot" | "caste" | "task"
>;
type Requirement = ReturnType<typeof workerRequestMinimum> & {
  alias: string;
  provider: string;
  model: string;
  wire: string;
  clientSearchReservation: number;
};

/** The two real admission gates share current model facts, never credentials or an estimated bill. */
export class ScoutSubtaskBudget {
  constructor(
    private readonly client: ModelClient,
    readonly owner: ModelBudgetOwner,
  ) {}

  async prepare(input: Input, assertCurrent: () => void): Promise<Requirement> {
    assertCurrent();
    const project = await loadProjectConfig(join(input.workspaceRoot, "codant.toml"));
    assertCurrent();
    const bound = await this.client.bind(project.castes?.[input.caste]);
    assertCurrent();
    const plan =
      input.caste === "scout"
        ? { mode: "none" as const }
        : await this.client.resolveWebSearch(bound);
    assertCurrent();
    return {
      ...workerRequestMinimum(bound, input.task, plan.mode === "hosted"),
      alias: bound.alias,
      provider: bound.provider,
      model: bound.model,
      wire: bound.wire,
      clientSearchReservation: plan.mode === "client-kimi" ? 16_384 : 0,
    };
  }

  check(
    taskId: string,
    requirement: Requirement,
  ): {
    decision: "dispatch" | "queue" | "reject";
    reason: string;
    snapshot: ReturnType<ModelBudgetOwner["snapshot"]>;
    requirement: Requirement;
    inputEstimateSource: "original-task-title-only";
    outputSource: "current-worker-request-view";
    policy: "local-2x-plus-1024";
  } {
    const snapshot = this.owner.snapshot(taskId);
    const recoverable = snapshot.availableTokens + snapshot.activeReserved;
    const decision =
      snapshot.admissionClosed || recoverable < requirement.requiredTokens
        ? "reject"
        : snapshot.availableTokens < requirement.requiredTokens
          ? "queue"
          : "dispatch";
    const reason =
      decision === "dispatch"
        ? "当前最低请求可准入；实际完整请求仍须同步预约，可选Kimi调用另须预约"
        : `${new ModelBudgetError(snapshot, requirement.requiredTokens).message}${
            decision === "queue"
              ? "暂被活动票据占用，原队列等待确认结算。"
              : "当前模型已永久不足或预算准入已关闭，不能自动追加额度；保留原任务结果。"
          }`;
    return {
      decision,
      reason,
      snapshot,
      requirement,
      inputEstimateSource: "original-task-title-only",
      outputSource: "current-worker-request-view",
      policy: "local-2x-plus-1024",
    };
  }

  /** Recheck synchronously before preparing; durable cancellation keeps its original owner. */
  gate(
    taskId: string,
    requirement: Requirement,
    queue: ScoutSubtaskQueue,
  ): SubtaskHandle | undefined {
    const fact = this.check(taskId, requirement);
    if (fact.decision === "dispatch") return undefined;
    const text = JSON.stringify({ version: 1, source: "subtask-budget", ...fact });
    queue.recordDecision(taskId, text, text);
    if (fact.decision === "reject") {
      if (queue.cancelPending(taskId, fact.reason) === undefined)
        throw new Error("原预算拒绝卡缺少待派取消owner，未派发");
    }
    return { taskId, decision: fact.decision, reason: fact.reason };
  }
}
