import { resolve } from "node:path";

import { refreshWriteDomain } from "@codant/core/ant";
import type {
  AbandonSubtaskHandle,
  AntRegistry,
  DelegateBridge,
  DelegateContext,
  PermissionMode,
  RetrySubtaskHandle,
  SchedulerConfig,
  SubtaskHandle,
  WriteDomain,
  WriteScopeRegistry,
} from "@codant/core/ant";
import {
  abandonChildInputSchema,
  BusError,
  retryChildInputSchema,
  retryDescription,
  TERMINAL_STATUSES,
} from "@codant/core/bus";
import type {
  AbandonChildResult,
  DelegationHistory,
  PheromoneBus,
  RetryChildInput,
  RetryChildResult,
} from "@codant/core/bus";

import { subtaskRejection } from "./scout-subtask-admission.js";
import type { CapturedSubtaskParent } from "./scout-subtask-authority.js";
import type { ScoutSubtaskBudget } from "./scout-subtask-budget.js";
import type { ScoutSubtaskQueue } from "./scout-subtask-queue.js";
import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import { subtaskPlanEvidence } from "./scout-subtask-plan.js";

type Spawn = Parameters<DelegateBridge["spawnSubtask"]>[0];
export type SubtaskDecisionDeps = {
  bus: PheromoneBus;
  queue: ScoutSubtaskQueue;
  budget: ScoutSubtaskBudget | undefined;
  registry: AntRegistry | undefined;
  scope: WriteScopeRegistry;
  config: SchedulerConfig;
  canDispatch: () => boolean;
  capture: (context: DelegateContext) => CapturedSubtaskParent;
  descendants: (id: string) => string[];
  qualify: (
    id: string,
    source: DelegationHistory,
  ) => { replaySafe: boolean; reason: string; unconfirmed?: true };
  cancel: (id: string, reason: string) => Promise<unknown>;
  onError: (error: unknown) => void;
  planForRetry?: (taskId: string) => HuntAcceptedTaskPlan | undefined;
  accept: (
    id: string,
    input: Spawn,
    parent: CapturedSubtaskParent,
    domain: WriteDomain,
    ceiling: PermissionMode,
    reservation: NonNullable<ReturnType<ScoutSubtaskQueue["reserve"]>>,
    plan: HuntAcceptedTaskPlan,
  ) => Promise<SubtaskHandle>;
};

function required(
  input: RetryChildInput,
  context: DelegateContext,
  deps: SubtaskDecisionDeps,
): DelegationHistory {
  const parent = deps.bus.taskGet(context.parentTaskId).task;
  const original = deps.bus.delegationHistory(input.failedTaskId);
  const child = original.task;
  if (
    parent.parentTaskId !== undefined ||
    child.parentTaskId !== parent.id ||
    child.rootTaskId !== parent.rootTaskId ||
    child.status !== "failed" ||
    parent.dependencies.filter((id) => id === child.id).length !== 1
  )
    throw new BusError(
      "invalidTaskState",
      "目标须为原顶层父仍必需的直属同根failed子，旧依赖可能已替换",
    );
  return original;
}

async function finishDecision(
  target: string,
  context: DelegateContext,
  result: AbandonChildResult,
  deps: SubtaskDecisionDeps,
): Promise<AbandonSubtaskHandle> {
  let reason = result.decision.reason;
  const accepted = deps.bus.executionSnapshot(context.parentTaskId).execution?.cancel;
  if (result.created && accepted !== undefined) {
    try {
      await deps.cancel(context.parentTaskId, accepted.reason);
    } catch (error) {
      deps.onError(error);
      reason += "；原取消监督接管未确认，保留原决定/ID与owner核查";
    }
  }
  // Self cancellation revoked the original execution; acquired receipts still return, without new work.
  return {
    taskId: target,
    created: result.created,
    reason,
    cancelRequested: accepted !== undefined,
    parentStatus: deps.bus.executionSnapshot(context.parentTaskId).status,
  };
}

function queryResult(
  result: RetryChildResult,
  target: string,
  context: DelegateContext,
  deps: SubtaskDecisionDeps,
): Promise<RetrySubtaskHandle> {
  if (result.kind === "rejected")
    return finishDecision(target, context, result, deps).then((receipt) => ({
      kind: "rejected",
      ...receipt,
    }));
  if (result.created) throw new Error("重复决定查询不能创建新attempt");
  return Promise.resolve({
    kind: "accepted",
    taskId: result.task.id,
    previousTaskId: target,
    created: false,
    decision: deps.queue.has(result.task.id) ? "queue" : "dispatch",
    reason: `已提交结果查询；当前状态 ${result.task.status}，未再次派发/准备/发送模型`,
  });
}

/** Full host qualification and preparation precede the original synchronous dependency transaction. */
export async function retrySubtask(
  input: Parameters<DelegateBridge["retrySubtask"]>[0],
  context: DelegateContext,
  deps: SubtaskDecisionDeps,
): Promise<RetrySubtaskHandle> {
  const request = retryChildInputSchema.parse({
    failedTaskId: input.taskId,
    decisionId: input.decisionId,
    reason: input.reason,
    methodChange: input.methodChange,
  });
  const parent = deps.capture(context);
  const original = deps.bus.delegationHistory(request.failedTaskId);
  const parentCard = deps.bus.taskGet(context.parentTaskId).task;
  // Original command performs the complete fingerprint/identity check; the query branch never prepares.
  const committed =
    original.decisions.some((fact) => fact.decisionId === request.decisionId) ||
    parentCard.dependencies.some((id) => {
      const attempt = deps.bus.delegationHistory(id).task.retryAttempt;
      return (
        attempt?.previousTaskId === request.failedTaskId &&
        attempt.decisionId === request.decisionId
      );
    });
  if (committed)
    return queryResult(
      deps.bus.retryChild(
        context.parentTaskId,
        parent.identity.agentId,
        parent.identity.generation,
        request,
      ),
      input.taskId,
      context,
      deps,
    );
  required(request, context, deps);
  const reject = (reason: string): RetrySubtaskHandle => ({
    kind: "rejected",
    taskId: input.taskId,
    created: false,
    reason,
    cancelRequested: false,
    parentStatus: deps.bus.executionSnapshot(context.parentTaskId).status,
  });
  const permanent = async (reason: string): Promise<RetrySubtaskHandle> => {
    parent.assertCurrent();
    const decision = deps.bus.abandonChild(
      context.parentTaskId,
      parent.identity.agentId,
      parent.identity.generation,
      {
        failedTaskId: input.taskId,
        decisionId: request.decisionId,
        classification: "permanent-rejection",
        reason,
        retryRequest: { reason: request.reason, methodChange: request.methodChange },
      },
    );
    return { kind: "rejected", ...(await finishDecision(input.taskId, context, decision, deps)) };
  };
  const declaration = original.task.originalDelegation;
  const plan = deps.planForRetry?.(input.taskId);
  if (declaration === undefined || plan === undefined)
    return reject("原失败子任务缺宿主保留的检查选择；不能从历史文字或当前配置补造retry授权");
  HuntAcceptedTaskPlan.assert(plan);
  const selection = subtaskPlanEvidence(plan);
  if (
    selection.parentTaskId !== context.parentTaskId ||
    selection.permissionCeiling !== declaration.permissionCeiling
  )
    return reject("原失败子任务的检查选择与同父或权限上限不符，保留原成果");
  if (original.task.retryAttempt !== undefined)
    return queryResult(
      deps.bus.retryChild(
        context.parentTaskId,
        parent.identity.agentId,
        parent.identity.generation,
        request,
      ),
      input.taskId,
      context,
      deps,
    );
  const domain: WriteDomain = Object.freeze({
    ...declaration.writeDomain,
    root: Object.freeze({
      ...declaration.writeDomain.root,
      entity: declaration.writeDomain.root.entity,
    }),
    targets: Object.freeze(
      declaration.writeDomain.targets.map((target) =>
        Object.freeze({
          ...target,
          aliases: Object.freeze([...target.aliases]),
          entities: Object.freeze([...target.entities]),
          candidates: Object.freeze([...target.candidates]),
        }),
      ),
    ),
  });
  const qualify = (): { reason: string; unconfirmed: boolean } | undefined => {
    let refusal: string | undefined;
    let unconfirmed: string | undefined;
    for (const id of [input.taskId, ...deps.descendants(input.taskId)]) {
      const source = deps.bus.delegationHistory(id);
      const current = deps.bus.executionSnapshot(id);
      if (
        !TERMINAL_STATUSES.has(current.status) ||
        current.lease !== undefined ||
        current.execution?.activeAction !== undefined ||
        current.execution?.receipt?.outcome === "unknown"
      )
        throw new BusError("invalidTaskState", `原物理后代 ${id} 的资源/动作仍待确认`);
      if (
        deps.bus
          .taskGet(id)
          .signals.some((signal) => signal.type === "alarm" && signal.resolved === undefined)
      )
        throw new BusError(
          "invalidTaskState",
          `原物理后代 ${id} 的alarm未真实resolved，不能凭TTL替换依赖`,
        );
      const proof = deps.qualify(id, source);
      if (!proof.replaySafe) {
        if (proof.unconfirmed === true) unconfirmed ??= proof.reason;
        else refusal ??= proof.reason;
      }
      if (!source.replaySafe) refusal ??= source.reason;
    }
    if (refusal !== undefined) return { reason: refusal, unconfirmed: false };
    return unconfirmed === undefined ? undefined : { reason: unconfirmed, unconfirmed: true };
  };
  const unsafe = qualify();
  if (unsafe !== undefined)
    return unsafe.unconfirmed ? reject(unsafe.reason) : permanent(unsafe.reason);
  const task = retryDescription(declaration, request);
  const next: Spawn = {
    task,
    caste: declaration.caste,
    kind: declaration.kind,
    turns: declaration.turns,
    files: [...declaration.files],
    ...(plan.checkIds.length === 0 ? {} : { checkIds: [...plan.checkIds] }),
    workspaceRoot: declaration.workspaceRoot,
    parentTaskId: context.parentTaskId,
    parentSignal: context.parentSignal,
  };
  if (resolve(context.workspaceRoot) !== declaration.workspaceRoot)
    return reject("原逻辑工作区与当前父宿主不一致，未扩大原写域");
  const invalid = subtaskRejection(next, deps.config);
  if (invalid !== undefined) return permanent(invalid);
  if (!deps.canDispatch()) return reject("原运行时正在收束，保留失败成果与owner");
  if (
    deps.registry?.get(parent.identity.agentId) === undefined ||
    !deps.registry.capacityOf(next.caste, parent.identity.agentId).depthOk
  )
    return reject("原父Registry/谱系尚不允许新attempt，保留原ID");
  const requirement = await deps.budget?.prepare(next, parent.assertCurrent);
  parent.assertCurrent();
  try {
    refreshWriteDomain(domain);
  } catch (error) {
    return permanent(
      `原确切文件声明的真实坐标无法重新确认；保留原成果/声明原文按ID核查（${error instanceof Error ? error.name : "未知来源"}）`,
    );
  }
  const conflict = deps.scope.ancestorConflict(domain, parent.ancestors);
  if (conflict !== undefined)
    return reject(
      `原父/祖先 ${conflict.taskId} 仍持相交写域，请由当前父处理这些文件或明确放弃；不能等待自身释放`,
    );
  parent.assertCurrent();
  const budget =
    requirement === undefined ? undefined : deps.budget?.check(context.parentTaskId, requirement);
  if (budget?.decision === "reject") return permanent(budget.reason);
  const laterUnsafe = qualify();
  if (laterUnsafe !== undefined)
    return laterUnsafe.unconfirmed ? reject(laterUnsafe.reason) : permanent(laterUnsafe.reason);
  const reservation = deps.queue.reserve(next, domain, plan);
  if (reservation === undefined)
    return reject("待派容量128张/4MiB已满，未创建新attempt，原成果保留");
  let result: RetryChildResult;
  try {
    parent.assertCurrent();
    result = deps.bus.retryChild(
      context.parentTaskId,
      parent.identity.agentId,
      parent.identity.generation,
      request,
    );
  } catch (error) {
    deps.queue.releaseReservation(reservation);
    throw error;
  }
  if (result.kind !== "accepted" || !result.created) {
    deps.queue.releaseReservation(reservation);
    return queryResult(result, input.taskId, context, deps);
  }
  const handle = await deps.accept(
    result.task.id,
    next,
    parent,
    domain,
    declaration.permissionCeiling,
    reservation,
    plan,
  );
  return {
    kind: "accepted",
    taskId: result.task.id,
    previousTaskId: input.taskId,
    created: true,
    decision: handle.decision === "dispatch" ? "dispatch" : "queue",
    reason: handle.reason,
  };
}

export async function abandonSubtask(
  input: Parameters<DelegateBridge["abandonSubtask"]>[0],
  context: DelegateContext,
  deps: SubtaskDecisionDeps,
): Promise<AbandonSubtaskHandle> {
  const request = abandonChildInputSchema.parse({
    failedTaskId: input.taskId,
    decisionId: input.decisionId,
    reason: input.reason,
  });
  const parent = deps.capture(context);
  parent.assertCurrent();
  const result = deps.bus.abandonChild(
    context.parentTaskId,
    parent.identity.agentId,
    parent.identity.generation,
    request,
  );
  return finishDecision(input.taskId, context, result, deps);
}

/** The only replacement has actually failed; preserve both results and accept original cancellation. */
export async function closeFailedAttempt(
  taskId: string,
  context: DelegateContext,
  decisionId: string,
  deps: SubtaskDecisionDeps,
): Promise<boolean> {
  const original = deps.bus.delegationHistory(taskId);
  if (original.task.status !== "failed" || original.task.retryAttempt === undefined) return false;
  if (deps.bus.executionSnapshot(context.parentTaskId).execution?.cancel !== undefined) return true;
  const parent = deps.capture(context);
  parent.assertCurrent();
  const result = deps.bus.abandonChild(
    context.parentTaskId,
    parent.identity.agentId,
    parent.identity.generation,
    {
      failedTaskId: taskId,
      decisionId,
      classification: "permanent-rejection",
      reason:
        "一次明确换法后的新attempt再次失败；保留原失败/两次成果，原父任务确定收束，未第三次重放",
    },
  );
  await finishDecision(taskId, context, result, deps);
  return true;
}
