import { randomUUID } from "node:crypto";

import type { Clock } from "./clock.js";
import type { BusCommands, CommandDraft } from "./command-draft.js";
import {
  abandonChildInputSchema,
  childDecisionFingerprint,
  childDecisionSchema,
  delegationRetiredSchema,
  retryAttemptSchema,
  retryChildInputSchema,
  retryDescription,
  retryFingerprint,
} from "./delegation-facts.js";
import type {
  AbandonChildInput,
  ChildDecision,
  DelegationRetired,
  RetryChildInput,
} from "./delegation-facts.js";
import { readDelegationHistory } from "./delegation-history.js";
import type { DelegationHistory } from "./delegation-history.js";
import type { LeaseCommands } from "./lease-commands.js";
import { BusError } from "./signals.js";
import { TERMINAL_STATUSES } from "./task.js";
import type { TaskCard, TaskStatus } from "./task.js";
import { taskView } from "./views.js";
import type { TaskPublicView } from "./views.js";

export interface AbandonChildResult {
  created: boolean;
  decision: ChildDecision;
  parentStatus: TaskStatus;
}
export type RetryChildResult =
  | { kind: "accepted"; created: boolean; task: TaskPublicView }
  | ({ kind: "rejected" } & AbandonChildResult);
class PermanentRetryRefusal extends BusError {
  constructor(reason: string) {
    super("invalidTaskState", reason);
  }
}

/** Host-owned retirement and explicit child decisions share the original command transaction. */
export class DelegationCommands {
  constructor(
    private readonly commands: BusCommands,
    private readonly clock: Clock,
    private readonly leases: LeaseCommands,
  ) {}

  history(taskId: string): DelegationHistory {
    return readDelegationHistory(this.commands, taskId);
  }

  #task(draft: CommandDraft, taskId: string): TaskCard {
    const row = draft.read("task", taskId);
    if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
    return row.value;
  }

  #association(parent: TaskCard, child: TaskCard): void {
    if (
      parent.parentTaskId !== undefined ||
      child.parentTaskId !== parent.id ||
      child.rootTaskId !== parent.rootTaskId
    )
      throw new BusError("invalidTaskState", "只能由原顶层父任务决定直属同根的失败子任务");
  }

  #required(
    draft: CommandDraft,
    parent: TaskCard,
    child: TaskCard,
    agentId: string,
    generation: number,
  ): void {
    this.#association(parent, child);
    if (
      parent.dependencies.filter((id) => id === child.id).length !== 1 ||
      child.status !== "failed" ||
      !["claimed", "running"].includes(parent.status)
    )
      throw new BusError(
        "invalidTaskState",
        "目标须为当前仍必需的 failed 子任务，原依赖可能已被另一决定替换",
      );
    this.leases.requireLease(draft, parent, agentId, generation);
    this.leases.requireExecutionAllowed(draft, parent);
  }

  #queryActor(
    parent: TaskCard,
    agentId: string,
    generation: number,
    original: { agentId: string; generation: number },
  ): void {
    if (
      original.agentId !== agentId ||
      original.generation !== generation ||
      parent.nextGeneration !== generation ||
      (parent.lease !== undefined && parent.lease.agentId !== agentId)
    )
      throw new BusError("staleLease", "已提交决定只可按其原身份查询，旧世代不能取得新权限");
  }

  #attempt(parent: TaskCard, logicalTaskId: string): TaskCard | undefined {
    let found: TaskCard | undefined;
    this.commands.guardStorage(() => {
      for (const task of this.commands.taskCards()) {
        if (
          task.parentTaskId !== parent.id ||
          task.rootTaskId !== parent.rootTaskId ||
          task.retryAttempt?.logicalTaskId !== logicalTaskId
        )
          continue;
        if (found !== undefined) throw new Error("A logical child has conflicting retry attempts");
        found = task;
      }
    });
    return found;
  }

  #qualification(draft: CommandDraft, child: TaskCard, history: DelegationHistory): void {
    if (!history.sourceComplete) throw new BusError("invalidTaskState", history.reason);
    if (child.retryAttempt !== undefined)
      throw new PermanentRetryRefusal("一次换法后的子任务再次失败；保留两次成果并收束原父任务");
    if (child.originalDelegation === undefined)
      throw new PermanentRetryRefusal("旧任务缺完整原委派，不能补猜权限或安全重放；保留原失败成果");
    for (const id of [child.id, ...this.commands.descendantIds(child.id)]) {
      const current = this.#task(draft, id);
      if (
        !TERMINAL_STATUSES.has(current.status) ||
        current.lease !== undefined ||
        current.execution?.activeAction !== undefined ||
        current.execution?.receipt?.outcome === "unknown"
      )
        throw new BusError(
          "invalidTaskState",
          `原任务 ${id} 的资源/租约仍待确认；保留原 owner，可按原ID查询`,
        );
      for (const signal of this.commands.signals(id))
        if (signal.type === "alarm" && signal.resolved === undefined)
          throw new BusError(
            "invalidTaskState",
            `原任务 ${id} 的 alarm ${signal.id} 尚未真实 resolved；TTL 过期不能解警`,
          );
      const original = id === child.id ? history : this.history(id);
      if (!original.sourceComplete || current.originalDelegation === undefined)
        throw new PermanentRetryRefusal(
          `旧物理后代 ${id} 缺完整委派/关闭来源，不能通过依赖替换隐藏；保留原成果核查`,
        );
      if (original.retirement === undefined)
        throw new BusError(
          "invalidTaskState",
          `原任务 ${id} 的宿主退休尚未确认；保留原 owner，可按原ID查询`,
        );
      if (!original.replaySafe) throw new PermanentRetryRefusal(original.reason);
    }
  }

  retry(
    parentId: string,
    agentId: string,
    generation: number,
    input: RetryChildInput,
  ): RetryChildResult {
    const request = retryChildInputSchema.parse(input); // Parameter failures never poison storage or cancel a parent.
    let result!: RetryChildResult;
    try {
      this.commands.execute("task.retryChild", (draft) => {
        const parent = this.#task(draft, parentId);
        const child = this.#task(draft, request.failedTaskId);
        this.#association(parent, child);
        const history = this.history(child.id);
        const logicalTaskId = child.retryAttempt?.logicalTaskId ?? child.id;
        const existing = this.#attempt(parent, logicalTaskId);
        if (existing?.retryAttempt?.decisionId === request.decisionId) {
          const original = child.originalDelegation;
          const retry = existing.retryAttempt;
          if (
            original === undefined ||
            retry.previousTaskId !== child.id ||
            retry.reason !== request.reason ||
            retry.methodChange !== request.methodChange ||
            retry.requestFingerprint !==
              retryFingerprint(original, { ...retry, agentId, generation })
          )
            throw new BusError("invalidTaskState", "同一 retry 决定ID对应不同完整请求");
          this.#queryActor(parent, agentId, generation, retry);
          if (
            !this.history(existing.id).sourceComplete ||
            !parent.dependencies.includes(existing.id)
          )
            throw new BusError(
              "invalidTaskState",
              "已提交 retry 缺其原来源或有效依赖，不能再次受理",
            );
          draft.sample(this.clock.now());
          result = { kind: "accepted", created: false, task: taskView(existing) };
          return;
        }
        const previousDecision = history.decisions.find(
          (fact) => fact.decisionId === request.decisionId,
        );
        if (previousDecision !== undefined) {
          if (
            previousDecision.classification !== "permanent-rejection" ||
            previousDecision.retryRequest?.reason !== request.reason ||
            previousDecision.retryRequest.methodChange !== request.methodChange
          )
            throw new BusError("invalidTaskState", "同一子任务决定ID对应不同请求");
          this.#queryActor(parent, agentId, generation, previousDecision);
          draft.sample(this.clock.now());
          result = {
            kind: "rejected",
            created: false,
            decision: previousDecision,
            parentStatus: parent.status,
          };
          return;
        }
        this.#required(draft, parent, child, agentId, generation);
        if (existing !== undefined && child.retryAttempt === undefined)
          throw new BusError(
            "invalidTaskState",
            "原逻辑子任务已有一次 retry，不能再创建第二张 attempt",
          );
        if (child.originalDelegation !== undefined)
          retryDescription(child.originalDelegation, request); // Oversized complete requests only reject this call.
        this.#qualification(draft, child, history);
        const original = child.originalDelegation;
        if (!original) throw new Error("Qualified child lost its original intent");
        const details = {
          version: 1 as const,
          logicalTaskId,
          previousTaskId: child.id,
          ordinal: 1 as const,
          decisionId: request.decisionId,
          agentId,
          generation,
          reason: request.reason,
          methodChange: request.methodChange,
        };
        const retryAttempt = retryAttemptSchema.parse({
          ...details,
          requestFingerprint: retryFingerprint(original, details),
        });
        const now = draft.sample(this.clock.now());
        const task: TaskCard = {
          id: randomUUID(),
          rootTaskId: parent.rootTaskId,
          parentTaskId: parent.id,
          title: retryDescription(original, request),
          acceptance: child.acceptance,
          status: "pending",
          dependencies: [],
          acceptanceMet: false,
          createdAt: now,
          updatedAt: now,
          nextGeneration: 0,
          originalDelegation: original,
          retryAttempt,
        };
        draft.add({ kind: "task.create", task });
        draft.add({
          kind: "task.patch",
          id: parent.id,
          set: {
            dependencies: parent.dependencies.map((id) => (id === child.id ? task.id : id)),
            updatedAt: now,
          },
        });
        draft.emit({
          kind: "task/created",
          emittedAt: this.clock.now(),
          taskId: task.id,
          rootTaskId: task.rootTaskId,
          note: task.title,
        });
        result = { kind: "accepted", created: true, task: taskView(task) };
      });
    } catch (error) {
      if (!(error instanceof PermanentRetryRefusal)) throw error;
      // The rejected preparation committed nothing; the original abandon transaction rechecks authority and membership afresh.
      result = {
        kind: "rejected",
        ...this.abandon(parentId, agentId, generation, {
          failedTaskId: request.failedTaskId,
          decisionId: request.decisionId,
          reason: error.message,
          classification: "permanent-rejection",
          retryRequest: { reason: request.reason, methodChange: request.methodChange },
        }),
      };
    }
    return result;
  }

  abandon(
    parentId: string,
    agentId: string,
    generation: number,
    input: AbandonChildInput,
  ): AbandonChildResult {
    const request = abandonChildInputSchema.parse(input);
    let result!: AbandonChildResult;
    this.commands.execute("task.abandonChild", (draft) => {
      const parent = this.#task(draft, parentId);
      const child = this.#task(draft, request.failedTaskId);
      this.#association(parent, child);
      const history = this.history(child.id);
      if (!history.sourceComplete) throw new BusError("invalidTaskState", history.reason);
      const details = {
        kind: "task.childDecision" as const,
        source: "host-delegation" as const,
        version: 1 as const,
        parentTaskId: parent.id,
        taskId: child.id,
        logicalTaskId: child.retryAttempt?.logicalTaskId ?? child.id,
        agentId,
        generation,
        decisionId: request.decisionId,
        classification: request.classification,
        reason: request.reason,
        ...(request.retryRequest === undefined ? {} : { retryRequest: request.retryRequest }),
      };
      const decision = childDecisionSchema.parse({
        ...details,
        requestFingerprint: childDecisionFingerprint(details),
      });
      const previous = history.decisions.find((fact) => fact.decisionId === request.decisionId);
      if (previous !== undefined) {
        if (previous.requestFingerprint !== decision.requestFingerprint)
          throw new BusError("invalidTaskState", "同一放弃/拒绝决定ID对应不同完整请求");
        this.#queryActor(parent, agentId, generation, previous);
        draft.sample(this.clock.now());
        result = { created: false, decision: previous, parentStatus: parent.status };
        return;
      }
      if (
        this.#attempt(parent, details.logicalTaskId)?.retryAttempt?.decisionId ===
        request.decisionId
      )
        throw new BusError("invalidTaskState", "该决定ID已用于 retry，不能改为放弃请求");
      this.#required(draft, parent, child, agentId, generation);
      const requestedAt = draft.sample(this.clock.now());
      draft.add(decision);
      draft.add({
        kind: "task.patch",
        id: parent.id,
        set: {
          execution: {
            ...parent.execution,
            version: 1,
            cancel: {
              requestedAt,
              reason: `子任务决定 ${decision.decisionId}：${decision.classification}；任务 ${child.id}`,
            },
          },
        },
      });
      result = { created: true, decision, parentStatus: parent.status };
    });
    return result;
  }

  retire(taskId: string, agentId: string, generation: number): DelegationRetired | undefined {
    let result: DelegationRetired | undefined;
    this.commands.execute("task.delegationRetired", (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const original = row.value.originalDelegation;
      if (original === undefined) {
        draft.sample(this.clock.now());
        return;
      }
      const history = this.history(taskId);
      if (history.retirement !== undefined) {
        if (
          history.retirement.agentId !== agentId ||
          history.retirement.generation !== generation ||
          history.retirement.intentId !== original.intentId ||
          row.value.nextGeneration !== generation ||
          row.value.lease !== undefined ||
          row.value.execution?.activeAction !== undefined
        )
          throw new BusError("invalidTaskState", "原退休身份冲突，不能签发新证明");
        draft.sample(this.clock.now());
        result = history.retirement;
        return;
      }
      if (history.identity?.agentId !== agentId || history.identity.generation !== generation)
        throw new BusError("invalidTaskState", "原退休缺实际 claim 身份，保留原 owner");
      const confirmedAt = draft.sample(this.clock.now());
      const fact = delegationRetiredSchema.parse({
        kind: "task.delegationRetired",
        source: "task-owner",
        version: 1,
        taskId,
        intentId: original.intentId,
        agentId,
        generation,
        confirmedAt,
        actionThroughSeq: history.throughSeq,
      });
      draft.add(fact);
      result = fact;
    });
    return result;
  }
}
