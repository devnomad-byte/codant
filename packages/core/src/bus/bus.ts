import { randomUUID } from "node:crypto";
import type { PlanConfirmation, PlanOwner } from "../context/plan-confirmation.js";
import {
  collaborationEvidenceSchema,
  recoveredNoticeChildId,
} from "../context/collaboration-evidence.js";
import type {
  CollaborationAccepted,
  CollaborationEvidence,
  CollaborationReceipt,
} from "../context/collaboration-evidence.js";

import { ActionCommands } from "./action-commands.js";
import type {
  ActionIdentity,
  ActionPermit,
  ActionReceipt,
  ActionResourceConflict,
  ActionRequest,
  ApprovalDecision,
  ApprovalRequest,
  SessionGrant,
} from "./action-commands.js";
import { AgentCommands } from "./agent-commands.js";
import type { Clock } from "./clock.js";
import { BusCommands, BusStorageError } from "./command-draft.js";
import { BusEvents } from "./events.js";
import { EvidenceCommands } from "./evidence-commands.js";
import { DelegationCommands } from "./delegation-commands.js";
import { SessionSubmissionCommands } from "./session-submission-commands.js";
import type { SessionSubmission } from "./session-submission.js";
import type { TaskPermissionCeiling } from "./task-permission-ceiling.js";
import type { AbandonChildInput, DelegationRetired, RetryChildInput } from "./delegation-facts.js";
import type { AbandonChildResult, RetryChildResult } from "./delegation-commands.js";
import type { DelegationHistory } from "./delegation-history.js";
import type { EvidenceCursor, EvidencePage } from "./evidence-commands.js";
import type { ExecutionControl } from "./execution-state.js";
import type { BusEventListener, Subscription } from "./events.js";
import { LeaseCommands } from "./lease-commands.js";
import { SignalCommands } from "./signal-commands.js";
import { BusError } from "./signals.js";
import type { BusLimits, PheromoneType, Signal } from "./signals.js";
import { DEFAULT_BUS_LIMITS } from "./signals.js";
import { DEFAULT_TTL_SECONDS } from "./signals.js";
import { preparePersistentBus } from "./task-bootstrap.js";
import { signalsFromStore, taskListFromStore, taskTreeFromStore } from "./task-store-query.js";
import type { TaskStore } from "./task-store.js";
import { TERMINAL_STATUSES } from "./task.js";
import type { TaskCard } from "./task.js";
import {
  depositedTotals,
  effectiveConcentrations,
  signalSummary,
  sniffTasks,
  stateView,
  taskGetView,
  taskListView,
  taskView,
} from "./views.js";
import type {
  AgentRecord,
  BusStateView,
  LeaseView,
  SignalView,
  SniffedTask,
  TaskPublicView,
} from "./views.js";

export interface SubmitInput {
  title: string;
  acceptance?: string;
  originalDelegation?: TaskCard["originalDelegation"];
  sessionSubmission?: SessionSubmission;
  permissionCeiling?: TaskPermissionCeiling;
}

/**
 * 信息素总线（DDD 04 §4）：协调黑板——五类信号、TTL 双语义浓度、租约世代栅栏、
 * 终止性三条件、事件序号游标；可借用 SQLite 任务库，终态缓存逐出不删除持久历史。
 */
export class PheromoneBus {
  readonly limits: BusLimits;
  readonly ttl: Readonly<Record<PheromoneType, number>>;
  readonly eventLogCapacity: number;
  #clock: Clock;
  #tasks = new Map<string, TaskCard>();

  /** DDD10 空闲自退：是否存在未终态任务（claimed/running 视为活跃）；会话占位任务可排除。 */
  hasActiveWork(excludeTaskIds?: ReadonlySet<string>): boolean {
    return this.#commands.hasActiveWork(excludeTaskIds);
  }

  #signals = new Map<string, Signal[]>();
  #signalIndex = new Map<string, { taskId: string; signal: Signal }>();
  #children = new Map<string, string[]>();
  #agents = new Map<string, AgentRecord>();
  #terminatedAt = new Map<string, number>();
  #events: BusEvents;
  #commands: BusCommands;
  #leases: LeaseCommands;
  #signalCommands: SignalCommands;
  #actions: ActionCommands;
  #agentCommands: AgentCommands;
  #evidence: EvidenceCommands;
  #delegation: DelegationCommands;
  #store: TaskStore | undefined;
  readonly #recoveredUnstartedChildren: Set<string>;

  constructor(
    clock: Clock,
    options: {
      limits?: Partial<BusLimits>;
      ttl?: Partial<Record<PheromoneType, number>>;
      store?: TaskStore;
    } = {},
  ) {
    this.#clock = clock;
    this.limits = { ...DEFAULT_BUS_LIMITS, ...options.limits };
    this.ttl = { ...DEFAULT_TTL_SECONDS, ...options.ttl };
    this.eventLogCapacity = this.limits.eventLogCapacity;
    this.#store = options.store;
    let restored: ReturnType<typeof preparePersistentBus> | undefined;
    try {
      if (options.store)
        restored = preparePersistentBus(options.store, clock, this.eventLogCapacity);
      this.#events = new BusEvents(this.eventLogCapacity, restored?.seed);
    } catch (cause) {
      if (options.store) throw new BusStorageError(cause);
      throw cause;
    }
    this.#recoveredUnstartedChildren = new Set(restored?.recoveredUnstartedChildIds);
    this.#commands = new BusCommands(
      {
        tasks: this.#tasks,
        signals: this.#signals,
        signalIndex: this.#signalIndex,
        children: this.#children,
        agents: this.#agents,
        terminatedAt: this.#terminatedAt,
      },
      this.#events,
      this.#store,
    );
    if (restored)
      this.#commands.guardStorage(() => {
        for (const row of restored.projections) {
          if (row.kind === "task") {
            const task = row.value;
            this.#tasks.set(task.id, task);
            if (!this.#signals.has(task.id)) this.#signals.set(task.id, []);
            if (row.terminalRecordedAt !== undefined)
              this.#terminatedAt.set(task.id, row.terminalRecordedAt);
            if (task.parentTaskId !== undefined) {
              const children = this.#children.get(task.parentTaskId) ?? [];
              children.push(task.id);
              this.#children.set(task.parentTaskId, children);
            }
          } else if (row.kind === "signal") {
            const signal = row.value;
            const signals = this.#signals.get(signal.taskId) ?? [];
            signals.push(signal);
            this.#signals.set(signal.taskId, signals);
            this.#signalIndex.set(signal.id, { taskId: signal.taskId, signal });
          } else this.#agents.set(row.value.id, row.value);
        }
      });
    this.#leases = new LeaseCommands(this.#commands, clock, this.limits, this.ttl.intent);
    this.#signalCommands = new SignalCommands(
      this.#commands,
      this.#leases,
      clock,
      this.limits,
      this.ttl,
    );
    this.#actions = new ActionCommands(this.#commands, this.#leases, clock);
    this.#agentCommands = new AgentCommands(this.#commands, clock);
    this.#evidence = new EvidenceCommands(this.#commands, clock, this.#leases, this.#store);
    this.#delegation = new DelegationCommands(this.#commands, clock, this.#leases);
    if (this.#store) this.sweep();
  }

  requestApproval(taskId: string, request: ApprovalRequest): void {
    this.#actions.requestApproval(taskId, request);
  }

  delegationHistory(taskId: string): DelegationHistory {
    return this.#delegation.history(taskId);
  }

  retryChild(
    parentId: string,
    agentId: string,
    generation: number,
    input: RetryChildInput,
  ): RetryChildResult {
    return this.#delegation.retry(parentId, agentId, generation, input);
  }

  abandonChild(
    parentId: string,
    agentId: string,
    generation: number,
    input: AbandonChildInput,
  ): AbandonChildResult {
    return this.#delegation.abandon(parentId, agentId, generation, input);
  }

  /** Only the original physical supervisor may call this after its captured resources settle. */
  retireDelegation(
    taskId: string,
    agentId: string,
    generation: number,
  ): DelegationRetired | undefined {
    return this.#delegation.retire(taskId, agentId, generation);
  }

  decideApproval(taskId: string, decision: ApprovalDecision): void {
    this.#actions.decideApproval(taskId, decision);
  }

  recordSessionGrant(taskId: string, grant: SessionGrant): void {
    this.#actions.recordSessionGrant(taskId, grant);
  }

  beginAction(taskId: string, request: ActionRequest, permit: ActionPermit): void {
    this.#actions.begin(taskId, request, permit);
  }

  settleAction(taskId: string, receipt: ActionReceipt): void {
    this.#actions.settle(taskId, receipt);
  }

  waitForActionResource(
    conflict: ActionResourceConflict,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<void> {
    return this.#actions.waitForResource(conflict, signal, timeoutMs);
  }

  assertAction(taskId: string, identity: ActionIdentity): void {
    this.#actions.assertAction(taskId, identity);
  }

  assertExecution(taskId: string, agentId: string, generation: number): void {
    this.#actions.assertExecution(taskId, agentId, generation);
  }

  executionControl(taskId: string): ExecutionControl | undefined {
    return this.#actions.control(taskId);
  }

  executionSnapshot(taskId: string): Pick<TaskCard, "status" | "lease" | "execution"> {
    return this.#actions.snapshot(taskId);
  }

  /** Host-only generation from the committed terminal task. Zero means it was never claimed. */
  terminalTaskGeneration(taskId: string): number | undefined {
    this.#commands.assertReady();
    const row = this.#commands.authoritative("task", taskId);
    return row?.kind === "task" &&
      TERMINAL_STATUSES.has(row.value.status) &&
      row.value.lease === undefined
      ? row.value.nextGeneration
      : undefined;
  }

  /** Host-only final generation, for verification against original failure audit facts. */
  failedTaskGeneration(taskId: string): number | undefined {
    this.#commands.assertReady();
    const task = this.#requireTask(taskId);
    return task.status === "failed" && task.lease === undefined && task.nextGeneration > 0
      ? task.nextGeneration
      : undefined;
  }

  requestCancel(taskId: string, reason: string): void {
    this.#actions.requestCancel(taskId, reason);
  }

  #storedSignals(taskId: string): Signal[] {
    return this.#commands.signals(taskId);
  }

  effectiveConcentrations(taskId: string): Record<PheromoneType, number> {
    this.#commands.assertReady();
    return effectiveConcentrations(
      taskId,
      new Map([[taskId, this.#storedSignals(taskId)]]),
      this.#clock,
    );
  }

  /** 累计沉积（审计账本，单调不减）：含过期与已解决信号。 */
  depositedTotals(taskId: string): Record<PheromoneType, number> {
    this.#commands.assertReady();
    return depositedTotals(taskId, new Map([[taskId, this.#storedSignals(taskId)]]));
  }

  #requireTask(taskId: string): TaskCard {
    const row = this.#commands.read("task", taskId);
    if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
    return row.value;
  }

  #descendants(taskId: string): string[] {
    const found: string[] = [];
    const queue = [...(this.#children.get(taskId) ?? [])];
    while (queue.length > 0) {
      const id = queue.shift();
      if (id === undefined) break;
      found.push(id);
      queue.push(...(this.#children.get(id) ?? []));
    }
    return found;
  }

  #depsCompleted(task: TaskCard): boolean {
    return task.dependencies.every((id) => this.#tasks.get(id)?.status === "completed");
  }

  submit(input: SubmitInput): TaskPublicView {
    if (input.sessionSubmission !== undefined)
      return new SessionSubmissionCommands(this.#commands, this.#clock).submit({
        title: input.title,
        ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
        sessionSubmission: input.sessionSubmission,
        ...(input.permissionCeiling === undefined
          ? {}
          : { permissionCeiling: input.permissionCeiling }),
      }).task;
    const draft = this.#commands.draft("task.submit");
    const now = draft.sample(this.#clock.now());
    const id = randomUUID();
    const task: TaskCard = {
      id,
      rootTaskId: id,
      title: input.title,
      acceptance: input.acceptance ?? "Task completes without error",
      status: "pending",
      dependencies: [],
      acceptanceMet: false,
      createdAt: now,
      updatedAt: now,
      nextGeneration: 0,
      ...(input.permissionCeiling === undefined
        ? {}
        : { permissionCeiling: input.permissionCeiling }),
    };
    draft.add({ kind: "task.create", task });
    draft.emit({
      kind: "task/created",
      emittedAt: this.#clock.now(),
      taskId: id,
      rootTaskId: id,
      note: task.title,
    });
    const result = taskView(task);
    this.#commands.commit(draft);
    return result;
  }

  /** Private creation provenance only: unknown task/root fails rather than widening to live mode. */
  permissionCeilingForTask(taskId: string): TaskPermissionCeiling | undefined {
    return this.#commands.guardStorage(() => {
      const task = this.#requireTask(taskId);
      const root = this.#requireTask(task.rootTaskId);
      if (root.id !== root.rootTaskId || root.parentTaskId !== undefined)
        throw new Error("Invalid execution permission root");
      return root.permissionCeiling;
    });
  }

  findSessionSubmission(input: SessionSubmission): TaskPublicView | undefined {
    return new SessionSubmissionCommands(this.#commands, this.#clock).find(input);
  }

  /** Host-only creation provenance; never expand the public task projection. */
  sessionSubmissionForTask(taskId: string): Readonly<SessionSubmission> | undefined {
    this.#commands.assertReady();
    const source = this.#requireTask(taskId).sessionSubmission;
    return source === undefined ? undefined : Object.freeze({ ...source });
  }

  acceptSessionSubmission(input: SubmitInput & { sessionSubmission: SessionSubmission }): {
    task: TaskPublicView;
    created: boolean;
  } {
    return new SessionSubmissionCommands(this.#commands, this.#clock).submit(input);
  }

  /** 持租约分解：创建子任务并挂为父任务依赖（任务卡/工件进入黑板，母档 3.6）。 */
  decompose(
    taskId: string,
    agentId: string,
    generation: number,
    children: SubmitInput[],
  ): TaskPublicView[] {
    const created: TaskPublicView[] = [];
    this.#commands.execute("task.decompose", (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const task = row.value;
      if (task.status !== "claimed" && task.status !== "running") {
        throw new BusError("invalidTaskState", `Task '${taskId}' is not being worked on`);
      }
      this.#leases.requireLease(draft, task, agentId, generation);
      this.#leases.requireExecutionAllowed(draft, task);
      const intentIds = new Set<string>();
      if (children.some((child) => child.originalDelegation !== undefined))
        for (const existing of this.#commands.taskCards())
          if (existing.originalDelegation !== undefined)
            intentIds.add(existing.originalDelegation.intentId);
      const ids: string[] = [];
      for (const child of children) {
        const original = child.originalDelegation;
        if (original !== undefined) {
          if (
            original.parentTaskId !== taskId ||
            original.parentAgentId !== agentId ||
            original.parentGeneration !== generation ||
            intentIds.has(original.intentId)
          )
            throw new BusError(
              "invalidTaskState",
              "Delegation intent has conflicting original parent or identity",
            );
          intentIds.add(original.intentId);
        }
        const now = draft.sample(this.#clock.now());
        const id = randomUUID();
        const card: TaskCard = {
          id,
          rootTaskId: task.rootTaskId,
          parentTaskId: task.id,
          title: child.title,
          acceptance: child.acceptance ?? `Complete part of: ${task.title}`,
          status: "pending",
          dependencies: [],
          acceptanceMet: false,
          createdAt: now,
          updatedAt: now,
          nextGeneration: 0,
          ...(child.originalDelegation === undefined
            ? {}
            : { originalDelegation: child.originalDelegation }),
        };
        draft.add({ kind: "task.create", task: card });
        ids.push(id);
        draft.emit({
          kind: "task/created",
          emittedAt: this.#clock.now(),
          taskId: id,
          rootTaskId: task.rootTaskId,
          note: card.title,
        });
        created.push(taskView(card));
      }
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: {
          dependencies: [...task.dependencies, ...ids],
          updatedAt: draft.sample(this.#clock.now()),
        },
      });
    });
    return created;
  }

  cancel(taskId: string, reason?: string): void {
    this.#commands.execute("task.cancel", (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const task = row.value;
      if (TERMINAL_STATUSES.has(task.status)) {
        throw new BusError("invalidTaskState", `Task '${taskId}' is already ${task.status}`);
      }
      const children = new Map<string, string[]>();
      for (const card of this.#commands.taskCards()) {
        if (card.parentTaskId === undefined) continue;
        const siblings = children.get(card.parentTaskId) ?? [];
        siblings.push(card.id);
        children.set(card.parentTaskId, siblings);
      }
      const queue = [taskId];
      while (queue.length > 0) {
        const id = queue.shift();
        if (id === undefined) break;
        queue.push(...(children.get(id) ?? []));
        const child = draft.read("task", id);
        if (child?.kind !== "task" || TERMINAL_STATUSES.has(child.value.status)) continue;
        const card = child.value;
        draft.add({
          kind: "task.patch",
          id,
          clear: ["lease"],
          set: {
            status: "cancelled",
            updatedAt: draft.sample(this.#clock.now()),
          },
        });
        draft.sample(this.#clock.now()); // Preserve the original terminal bookkeeping clock sample.
        draft.emit({
          kind: "task/cancelled",
          emittedAt: this.#clock.now(),
          taskId: id,
          rootTaskId: card.rootTaskId,
          ...(id === taskId && reason !== undefined ? { message: reason } : {}),
        });
      }
    });
  }

  claim(taskId: string, agentId: string): LeaseView {
    return this.#leases.claim(taskId, agentId);
  }

  renew(taskId: string, agentId: string, generation: number): LeaseView {
    return this.#leases.renew(taskId, agentId, generation);
  }

  release(taskId: string, agentId: string, generation: number): void {
    this.#leases.release(taskId, agentId, generation);
  }

  /** Host shutdown only; never exposed as a task RPC. */
  retireResident(taskId: string, generation: number): void {
    this.#leases.retireResident(taskId, generation);
  }

  complete(taskId: string, agentId: string, generation: number, evidence?: string): void {
    this.#actions.complete(taskId, agentId, generation, evidence);
  }

  /** External observers cannot write to claimed or running tasks. */
  depositExternal(
    taskId: string,
    depositor: string,
    type: PheromoneType,
    amount: number,
    note?: string,
  ): SignalView {
    return this.#signalCommands.depositExternal(taskId, depositor, type, amount, note);
  }

  deposit(
    taskId: string,
    agentId: string,
    generation: number,
    type: PheromoneType,
    amount: number,
    note?: string,
  ): SignalView {
    return this.#signalCommands.deposit(taskId, agentId, generation, type, amount, note);
  }

  unresolvedAlarms(taskId: string): string[] {
    this.#commands.assertReady();
    return this.#storedSignals(taskId)
      .filter((signal) => signal.type === "alarm" && signal.resolved === undefined)
      .map((signal) => signal.id);
  }

  resolveAlarm(signalId: string, agentId: string, generation: number): void {
    this.#signalCommands.resolveAlarm(signalId, agentId, generation);
  }

  /** DDD20 C：追加原文验收证据，任务卡仅保留有界预览，不改变任务状态。 */
  appendEvidence(taskId: string, text: string): void {
    this.#evidence.append(taskId, text);
  }

  /** Descriptive host collaboration facts do not grant execution or change terminal state. */
  appendCollaborationEvidence(evidence: CollaborationEvidence): void {
    this.#evidence.appendCollaboration(evidence);
    if (this.#recoveredUnstartedChildren.size === 0) return;
    const original = collaborationEvidenceSchema.parse(JSON.parse(evidence.text));
    const id = recoveredNoticeChildId(original.fact["key"]);
    if (id === undefined || !this.#recoveredUnstartedChildren.has(id)) return;
    const task = this.#commands.authoritative("task", id);
    if (task?.kind === "task" && task.value.rootTaskId === original.taskId)
      this.#recoveredUnstartedChildren.delete(id);
  }

  /** Original recovery failures without a root notice in the verified journal. */
  recoveredUnstartedChildIds(): readonly string[] {
    this.#commands.assertReady();
    return [...this.#recoveredUnstartedChildren];
  }

  archiveRecoveredCollaboration(
    accepted: CollaborationAccepted,
    receipt: CollaborationReceipt,
  ): void {
    if (!this.#recoveredUnstartedChildren.has(accepted.senderTaskId))
      throw new BusError("invalidTaskState", "未找到原未领取子任务的恢复来源");
    this.#evidence.archiveRecoveredCollaboration(accepted, receipt);
    this.#recoveredUnstartedChildren.delete(accepted.senderTaskId);
  }

  /** Descriptive audit only; the original execution lease still governs confirmation. */
  confirmPlan(confirmation: PlanConfirmation): void {
    this.#evidence.confirmPlan(confirmation);
  }

  confirmedPlanRevision(owner: PlanOwner): number {
    return this.#evidence.confirmedPlanRevision(owner);
  }

  evidence(taskId: string, cursor?: EvidenceCursor, limit = 20): EvidencePage {
    return this.#evidence.read(taskId, cursor, limit);
  }

  setAcceptance(taskId: string, agentId: string, generation: number, evidence?: string): void {
    this.#commands.execute("task.setAcceptance", (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const task = row.value;
      if (task.status !== "claimed" && task.status !== "running") {
        throw new BusError("invalidTaskState", `Task '${taskId}' is ${task.status}`);
      }
      this.#leases.requireLease(draft, task, agentId, generation);
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: {
          acceptanceMet: true,
          acceptanceGeneration: generation,
          ...(evidence !== undefined ? { acceptanceEvidence: evidence } : {}),
          updatedAt: draft.sample(this.#clock.now()),
        },
      });
      draft.emit({
        kind: "task/accepted",
        emittedAt: this.#clock.now(),
        taskId: task.id,
        rootTaskId: task.rootTaskId,
        agentId,
        generation,
      });
    });
  }

  fail(taskId: string, agentId: string, generation: number, message?: string): void {
    this.#commands.execute("task.fail", (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const task = row.value;
      if (task.status !== "claimed" && task.status !== "running") {
        throw new BusError("invalidTaskState", `Task '${taskId}' is ${task.status}`);
      }
      this.#leases.requireLease(draft, task, agentId, generation);
      draft.add({
        kind: "task.patch",
        id: taskId,
        clear: ["lease"],
        set: {
          status: "failed",
          ...(message !== undefined ? { failure: message } : {}),
          updatedAt: draft.sample(this.#clock.now()),
        },
      });
      draft.sample(this.#clock.now()); // Preserve the original terminal bookkeeping clock sample.
      draft.emit({
        kind: "task/statusChanged",
        emittedAt: this.#clock.now(),
        taskId: task.id,
        rootTaskId: task.rootTaskId,
        status: "failed",
        ...(message !== undefined ? { message } : {}),
      });
    });
  }

  /** 感知路由（B 方案）：就绪任务按 Σ(仲裁权重×有效浓度) 排序取 Top-K，纯代码确定性。 */
  sniff(): SniffedTask[] {
    this.sweep();
    return sniffTasks(
      this.#tasks.values(),
      (task) => this.#depsCompleted(task),
      (taskId) => this.effectiveConcentrations(taskId),
      this.limits,
    );
  }

  /** 周期扫描：租约惰性过期补触发 + 终态任务保留窗口回收（F3/F7）。 */
  sweep(): void {
    this.#commands.assertReady();
    const now = this.#clock.now();
    for (const task of this.#tasks.values()) this.#leases.refresh(task.id);
    for (const root of [...this.#tasks.values()]) {
      if (root.rootTaskId !== root.id) continue;
      const tree = [root.id, ...this.#descendants(root.id)];
      const allTerminal = tree.every((id) => {
        const card = this.#tasks.get(id);
        return (
          card !== undefined &&
          TERMINAL_STATUSES.has(card.status) &&
          (this.#store !== undefined || card.execution?.activeAction === undefined)
        );
      });
      const terminatedAt = this.#terminatedAt.get(root.id);
      if (
        allTerminal &&
        terminatedAt !== undefined &&
        terminatedAt + this.limits.terminalRetentionSeconds <= now
      ) {
        for (const id of tree) {
          this.#tasks.delete(id);
          this.#evidence.forget(id);
          for (const signal of this.#signals.get(id) ?? []) this.#signalIndex.delete(signal.id);
          this.#signals.delete(id);
          this.#children.delete(id);
          this.#terminatedAt.delete(id);
        }
      }
    }
  }

  registerAgent(input: { id: string; caste: string }): void {
    this.#agentCommands.register(input);
  }

  setAgentStatus(agentId: string, status: AgentRecord["status"], currentTaskId?: string): void {
    this.#agentCommands.setStatus(agentId, status, currentTaskId);
  }

  taskGet(taskId: string): { task: TaskPublicView; lease?: LeaseView; signals: SignalView[] } {
    this.#leases.refresh(taskId);
    const task = this.#requireTask(taskId);
    return taskGetView(task, this.#storedSignals(taskId));
  }

  taskList(cursor?: string, limit = 20): { data: TaskPublicView[]; nextCursor?: string } {
    this.#commands.assertReady();
    const store = this.#store;
    if (store && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100))
      throw new BusError("invalidTaskState", "Invalid task list limit");
    this.sweep();
    if (store) return this.#commands.guardStorage(() => taskListFromStore(store, cursor, limit));
    return taskListView(this.#tasks.values(), cursor, limit);
  }

  state(taskId?: string): BusStateView {
    this.sweep();
    const store = this.#store;
    if (taskId !== undefined && store)
      return this.#commands.guardStorage(() => {
        const tasks = taskTreeFromStore(store, taskId);
        const signals = signalsFromStore(store, new Set(tasks.map((task) => task.id)));
        return stateView(
          tasks,
          (id) => signalSummary(id, signals, this.#clock),
          this.#agents,
          this.#events,
        );
      });
    let scope = [...this.#tasks.values()];
    if (taskId !== undefined) {
      const root = this.#requireTask(taskId);
      const tree = new Set([taskId, root.rootTaskId, ...this.#descendants(root.rootTaskId)]);
      scope = scope.filter((task) => tree.has(task.id));
    }
    return stateView(
      scope,
      (id) => signalSummary(id, this.#signals, this.#clock),
      this.#agents,
      this.#events,
    );
  }

  subscribe(fromSeq: number | undefined, listener: BusEventListener): Subscription {
    this.#commands.assertReady();
    return this.#events.subscribe(fromSeq, listener);
  }

  lastSeq(): number {
    this.#commands.assertReady();
    return this.#events.lastSeq();
  }
}
