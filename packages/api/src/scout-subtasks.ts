import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import {
  CIRCUIT_ALARM_THRESHOLD,
  THRESHOLD_MAX,
  createWriteDomain,
  schedule,
  stimulusOf,
} from "@codant/core/ant";
import type {
  AntKind,
  AntRegistry,
  DelegateBridge,
  HuntWorktree,
  PermissionMode,
  SchedulerConfig,
  SubtaskHandle,
  SubtaskResult,
  ThresholdTable,
  WriteDomain,
  WriteScopeRegistry,
} from "@codant/core/ant";
import { BusError, TERMINAL_STATUSES, originalDelegationSchema } from "@codant/core/bus";
import type { DelegationHistory, PheromoneBus } from "@codant/core/bus";
import { consumeProjectMemoryDelegation, projectMemoryScopes } from "@codant/core/memory";

import { finalizeSubtask } from "./scout-subtask-finalization.js";
import { scoutTaskFailure } from "./scout-task-owner.js";
import { subtaskRejection } from "./scout-subtask-admission.js";
import { waitForSubtasks } from "./scout-subtask-wait.js";
import { captureSubtaskParent, SubtaskParentRevoked } from "./scout-subtask-authority.js";
import type {
  CapturedSubtaskParent,
  SubtaskParentOwner as ParentOwner,
} from "./scout-subtask-authority.js";
import { ScoutThresholdState } from "./scout-threshold-state.js";
import { ScoutSubtaskQueue } from "./scout-subtask-queue.js";
import type { ScoutSubtaskBudget } from "./scout-subtask-budget.js";
import { subtaskCompletionGate, subtaskDescendants } from "./scout-subtask-completion.js";
import { abandonSubtask, retrySubtask, closeFailedAttempt } from "./scout-subtask-decisions.js";
import type { SubtaskDecisionDeps } from "./scout-subtask-decisions.js";
import { ScoutHandoff } from "./scout-handoff.js";
import { ScoutHandoffQueue } from "./scout-handoff-queue.js";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import type { ExecutionLease, HuntExecutionRoot } from "@codant/core/ant";
import { assertScoutParentContext } from "./scout-source-parent.js";
import type { ScoutParentSource } from "./scout-source-parent.js";
import type { ResolvedConfig } from "@codant/core/model";
import { assertSubtaskPlanSource, selectSubtaskPlan } from "./scout-subtask-plan.js";
import type { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import { ScoutAnswerDelegation } from "./scout-answer-delegation.js";

export type { SubtaskMeta } from "./scout-subtask-types.js";
import type {
  ChildProjectMemorySource,
  SubtaskMeta,
  SubtaskContext,
} from "./scout-subtask-types.js";

export class ScoutSubtasks {
  #closed = false;
  readonly #closingParents = new Set<string>();

  stop(): void {
    this.#closed = true;
    this.#queue.stop();
    this.#thresholdState.stop();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Scout runtime is stopped");
  }
  readonly #bus: PheromoneBus;
  readonly #tasks: ScoutTaskOwner;
  readonly #handoffs = new Map<string, ScoutHandoff>();
  readonly #handoffQueue = new ScoutHandoffQueue();
  readonly #writeScope: WriteScopeRegistry;
  readonly #onError: (error: unknown) => void;
  readonly #cancel: (taskId: string, reason: string) => Promise<unknown>;
  readonly #registry: AntRegistry | undefined;
  readonly #canDispatch: () => boolean;
  readonly #parentOwner: ((taskId: string) => ParentOwner | undefined) | undefined;
  readonly #schedulerConfigValue: SchedulerConfig;
  readonly #dispatchSubtask: (
    taskId: string,
    meta: SubtaskMeta,
    opts?: { initialMessage?: string },
  ) => Promise<void>;
  readonly #dispatchContexts = new WeakMap<SubtaskMeta, SubtaskContext>();
  readonly #childMemorySources = new WeakMap<SubtaskMeta, ChildProjectMemorySource>();
  readonly #parentBindings = new WeakMap<
    CapturedSubtaskParent,
    Readonly<{ source: ScoutParentSource; assertCurrent: () => void }>
  >();
  readonly ants = new Map<string, string>();
  readonly #thresholdState: ScoutThresholdState;
  readonly reservedFiles = new Map<string, string[]>();
  readonly meta = new Map<string, SubtaskMeta>();
  readonly #completedAnswers = new WeakMap<
    SubtaskMeta,
    Readonly<{ generation: number; preview: NonNullable<SubtaskResult["answerPreview"]> }>
  >();
  readonly #queue: ScoutSubtaskQueue;
  readonly #budget: ScoutSubtaskBudget | undefined;
  readonly #permissionForParent: (taskId: string) => PermissionMode;
  readonly #sourceForParent: (taskId: string) => ScoutParentSource;
  readonly #qualify: SubtaskDecisionDeps["qualify"];
  readonly #readCheckConfig: () => Promise<ResolvedConfig>;
  readonly #answerDelegation: ScoutAnswerDelegation;

  constructor(deps: {
    bus: PheromoneBus;
    tasks: ScoutTaskOwner;
    readCheckConfig?: () => Promise<ResolvedConfig>;
    budget?: ScoutSubtaskBudget;
    permissionForParent?: (taskId: string) => PermissionMode;
    qualify?: (
      id: string,
      source: DelegationHistory,
    ) => { replaySafe: boolean; reason: string; unconfirmed?: true };
    writeScope: WriteScopeRegistry;
    registry: AntRegistry | undefined;
    canDispatch?: () => boolean;
    parentOwner?: (taskId: string) => ParentOwner | undefined;
    sourceForParent?: (taskId: string) => ScoutParentSource;
    config: SchedulerConfig;
    dataDir?: string;
    cancel: (taskId: string, reason: string) => Promise<unknown>;
    onError?: (error: unknown) => void;
    dispatch: (
      taskId: string,
      meta: SubtaskMeta,
      opts?: { initialMessage?: string },
    ) => Promise<void>;
  }) {
    this.#bus = deps.bus;
    this.#tasks = deps.tasks;
    this.#readCheckConfig =
      deps.readCheckConfig ?? (() => Promise.reject(new Error("原可信检查配置读取入口未装配")));
    this.#budget = deps.budget;
    this.#permissionForParent = deps.permissionForParent ?? (() => "confirm");
    this.#qualify =
      deps.qualify ??
      (() => {
        throw new BusError("invalidTaskState", "原宿主工具历史/物理done证明未装配，不能重试");
      });
    this.#writeScope = deps.writeScope;
    this.#onError = deps.onError ?? (() => undefined);
    this.#cancel = (id, reason) => this.#queue.cancelPending(id, reason) ?? deps.cancel(id, reason);
    this.#registry = deps.registry;
    this.#canDispatch = deps.canDispatch ?? (() => true);
    this.#parentOwner = deps.parentOwner;
    this.#sourceForParent =
      deps.sourceForParent ??
      (() => {
        throw new Error("原宿主父执行现场issuer未装配");
      });
    this.#schedulerConfigValue = deps.config;
    this.#dispatchSubtask = deps.dispatch;
    this.#thresholdState = new ScoutThresholdState({
      ...(deps.dataDir === undefined ? {} : { dataDir: deps.dataDir }),
      persist: deps.config.thresholdPersist,
      onError: this.#onError,
    });
    this.#queue = new ScoutSubtaskQueue({
      bus: deps.bus,
      budgetOwner: deps.budget?.owner,
      registry: deps.registry,
      canRun: () => !this.#closed && this.#canDispatch(),
      assertCurrent: (meta) => this.assertSubmission(meta),
      evaluate: (id, meta) => this.evaluateAndDispatch(id, meta),
      cancel: deps.cancel,
      onError: this.#onError,
      onRetire: (id) => {
        this.#writeScope.releaseQueued(id);
        this.#retireMeta(id);
      },
    });
    this.#answerDelegation = new ScoutAnswerDelegation({
      bus: this.#bus,
      meta: this.meta,
      assertSubmission: (meta) => this.assertSubmission(meta),
      dispatchBlocked: (id) => this.#queue.dispatchBlocked(id),
    });
  }

  ensureThresholds(): Promise<ThresholdTable> {
    return this.#thresholdState.ensure();
  }

  subtaskTurnLimit(): number {
    return this.#schedulerConfigValue.maxTurnsPerSubtask;
  }

  get hasActiveWork(): boolean {
    return this.#queue.hasActiveWork || this.#thresholdState.hasActiveWork;
  }

  async drain(): Promise<void> {
    await this.#queue.drain();
    await this.#thresholdState.drain();
  }

  #dispatchFor(meta: SubtaskMeta): SubtaskContext {
    const dispatch = this.#dispatchContexts.get(meta);
    if (dispatch === undefined) throw new Error("Subtask has no submission context");
    return dispatch;
  }

  assertSubmission(meta: SubtaskMeta): void {
    this.#dispatchFor(meta).assertCurrent();
  }

  acquireHandoff(
    taskId: string,
    child: HuntExecutionRoot,
    execution: ExecutionLease,
    assertResourcesSettled: () => void,
  ): Promise<() => void> {
    const meta = this.meta.get(taskId);
    const source = meta?.parentSource;
    const root = source?.huntExecutionRoot;
    if (meta === undefined || source?.kind !== "hunt" || root === undefined)
      throw new Error("同父交接缺原子委派和父执行根");
    const parent = this.#captureParent(meta.parentTaskId, meta.parentSignal);
    return this.#handoffQueue.acquire({
      root,
      signal: AbortSignal.any([execution.signal, source.execution.signal, ...parent.signals]),
      assertCurrent: () => {
        parent.assertCurrent();
        source.assertCurrent();
        if (
          this.meta.get(taskId) !== meta ||
          this.#tasks.executionFor(taskId) !== execution ||
          this.#tasks.captureExecutionRoot(taskId) !== child ||
          this.#tasks.captureExecutionRoot(meta.parentTaskId) !== root
        )
          throw new Error("同父交接原任务、租约或执行根已变化");
        this.assertSubmission(meta);
        execution.assertFor(this.#bus, taskId, child.identity.agentId, child.identity.generation);
      },
      assertSettled: () => {
        this.assertHandoffSettled(taskId);
        assertResourcesSettled();
        const control = this.#bus.executionSnapshot(taskId).execution;
        if (control?.activeAction !== undefined || control?.receipt?.outcome === "unknown")
          throw new Error("原子任务仍持未结算的动作");
      },
    });
  }

  /** Actual result-stage hook; keeps the same accepted meta/owner and never copies user cwd. */
  prepareHandoff(
    taskId: string,
    meta: SubtaskMeta,
    execution: ExecutionLease,
    root: HuntExecutionRoot,
  ): ReturnType<ScoutHandoff["prepare"]> {
    if (
      this.meta.get(taskId) !== meta ||
      this.#tasks.executionFor(taskId) !== execution ||
      this.#tasks.captureExecutionRoot(taskId) !== root
    )
      throw new Error("成果交接不是同原已派发子任务、lease和executionRoot");
    this.assertSubmission(meta);
    let original = this.#handoffs.get(taskId);
    if (original === undefined) {
      original = new ScoutHandoff({
        bus: this.#bus,
        tasks: this.#tasks,
        scope: this.#writeScope,
        taskId,
        meta,
        execution,
        root,
        parentOwner: () => this.#parentOwner?.(meta.parentTaskId),
        assertSubmission: () => {
          if (this.meta.get(taskId) !== meta) throw new Error("原子meta已替换或退休");
          this.assertSubmission(meta);
        },
      });
      this.#handoffs.set(taskId, original);
    }
    return original.prepare();
  }

  /** Consumed after S4 validates this original complete candidate; this method grants no acceptance. */
  installHandoff(taskId: string, ...install: Parameters<ScoutHandoff["install"]>): Promise<void> {
    const original = this.#handoffs.get(taskId);
    if (original === undefined) throw new Error("原子完整candidate producer未登记");
    return original.install(...install);
  }

  assertHandoffDelivered(taskId: string, candidate: Parameters<ScoutHandoff["install"]>[0]): void {
    const original = this.#handoffs.get(taskId);
    if (original === undefined) throw new Error("原子交付owner不存在，不能宣称已交付");
    original.assertDelivered(candidate);
  }

  assertHandoffSettled(taskId: string): void {
    this.#handoffs.get(taskId)?.assertSettled();
  }

  persistThresholds(): Promise<void> {
    return this.#thresholdState.save();
  }

  get thresholdObservation(): ScoutThresholdState["observation"] {
    return this.#thresholdState.observation;
  }

  descendants(taskId: string): string[] {
    return subtaskDescendants(taskId, this.#bus, this.meta);
  }

  #captureParent(parentTaskId: string, signal: AbortSignal | undefined): CapturedSubtaskParent {
    const parent = captureSubtaskParent(parentTaskId, signal, {
      bus: this.#bus,
      ownerOf: this.#parentOwner,
      assertOpen: () => this.#assertOpen(),
      closingParents: this.#closingParents,
    });
    const source = this.#sourceForParent(parentTaskId),
      originalGuard = parent.assertCurrent;
    const assertCurrent = (): void => {
      originalGuard();
      source.assertCurrent();
    };
    parent.assertCurrent = assertCurrent;
    this.#parentBindings.set(parent, Object.freeze({ source, assertCurrent }));
    assertCurrent();
    return parent;
  }
  releaseParent(taskId: string, wake = true): void {
    this.assertHandoffSettled(taskId);
    this.#handoffs.delete(taskId);
    this.#closingParents.delete(taskId);
    this.#retireMeta(taskId);
    for (const [id, meta] of this.meta) {
      if (meta.parentTaskId === taskId && !this.reservedFiles.has(id) && !this.#queue.has(id))
        this.meta.delete(id);
    }
    if (wake) this.drainPending();
  }

  #retireMeta(id: string): void {
    const meta = this.meta.get(id);
    if (
      meta !== undefined &&
      !this.reservedFiles.has(id) &&
      !this.#queue.has(id) &&
      this.#parentOwner?.(meta.parentTaskId) === undefined
    )
      this.meta.delete(id);
  }

  assertDescendantsSettled(taskId: string): void {
    const ids = this.descendants(taskId);
    if (ids.length > 0 && this.#parentOwner === undefined)
      throw new Error("后代物理监督未装配，不能确认父资源收束");
    if (ids.some((id) => this.#parentOwner?.(id) !== undefined))
      throw new Error("原后代仍持有物理资源，父监督者须继续保有");
    const owner = this.#parentOwner?.(taskId);
    const identity = owner?.identity;
    if (!this.#closingParents.has(taskId) || owner?.controller.signal.aborted || !identity) return;
    const parent = this.#bus.executionSnapshot(taskId);
    if (
      TERMINAL_STATUSES.has(parent.status) ||
      parent.lease?.agentId !== identity.agentId ||
      parent.lease.generation !== identity.generation ||
      parent.execution?.cancel !== undefined ||
      parent.execution?.blocked !== undefined
    )
      return; // An accepted tree cancellation waits for physical done before logical cancellation.
    try {
      this.#bus.assertExecution(taskId, identity.agentId, parent.lease.generation);
    } catch (error) {
      if (error instanceof BusError) return; // Lost original authority owns no logical terminal work.
      throw error; // Storage and unknown failures cannot prove that the original resources settled.
    }
    if (ids.some((id) => !TERMINAL_STATUSES.has(this.#bus.executionSnapshot(id).status)))
      throw new Error("原后代取消终态尚未确认，保留原父失败记账");
  }

  async closeDescendants(taskId: string, assertCurrent: () => void): Promise<void> {
    this.#assertOpen();
    assertCurrent();
    this.#closingParents.add(taskId);
    const errors: unknown[] = [];
    for (const id of this.descendants(taskId)) {
      try {
        this.#assertOpen();
        assertCurrent();
        const current = this.#bus.executionSnapshot(id);
        if (TERMINAL_STATUSES.has(current.status) || current.execution?.cancel !== undefined)
          continue;
        await this.#cancel(id, "父执行失败，停止未完成后代");
      } catch (error) {
        errors.push(error);
      }
    }
    this.#throwFailures(errors, "父失败的原后代取消请求存在未确认项");
  }

  /** 四门评估+条件派发（spawnSubtask 与 drain 共用）。 */
  async evaluateAndDispatch(taskId: string, meta: SubtaskMeta): Promise<SubtaskHandle> {
    let existing = this.#dispatchGuard(taskId);
    if (existing !== undefined) return existing;
    this.assertSubmission(meta);
    const thresholds = await this.ensureThresholds();
    existing = this.#dispatchGuard(taskId);
    if (existing !== undefined) return existing;
    this.assertSubmission(meta);
    const requirement = await this.#budget?.prepare(
      {
        workspaceRoot: meta.workspaceRoot,
        caste: meta.caste,
        task: this.#bus.taskGet(taskId).task.title,
      },
      () => this.assertSubmission(meta),
    );
    this.assertSubmission(meta);
    existing = this.#dispatchGuard(taskId);
    if (existing !== undefined) return existing;
    if (requirement !== undefined) {
      const budget = this.#budget?.gate(taskId, requirement, this.#queue);
      if (budget !== undefined) return budget;
    }
    const conc = this.#bus.effectiveConcentrations(meta.parentTaskId);
    const now = Date.now();
    this.#thresholdState.observeAlarm(this.#bus, meta.parentTaskId, conc.alarm, now);
    const rawStimulus = stimulusOf({
      trailConcentration: conc.trail,
      doubtConcentration: conc.doubt,
    });
    const waitIncrement = Math.min(
      THRESHOLD_MAX - rawStimulus,
      Math.floor(this.#queue.waitMs(taskId) / 10_000),
    );
    const threshold = thresholds.threshold(meta.caste, meta.kind);
    const capacity = this.#registry?.capacityOf(meta.caste, meta.parentAntId) ?? {
      slotsFree: false,
      totalFree: false,
      depthOk: false,
    };
    const fileConflict = this.#writeScope.reservationConflict(taskId);
    const decision = schedule({
      caste: meta.caste,
      kind: meta.kind,
      files: meta.files,
      turns: meta.turns,
      threshold,
      capacity,
      running: [...this.reservedFiles.entries()].map(([id, files]) => ({ taskId: id, files })),
      fileScope: { conflict: fileConflict },
      runningSubAnts: this.reservedFiles.size,
      stimulus: rawStimulus + waitIncrement,
      alarm: conc.alarm, // DDD29 G：raid 形态调制
      circuitOpenUntil: this.#thresholdState.circuitOpenUntil,
      config: this.#schedulerConfigValue,
      now,
    });
    const fact = JSON.stringify({
      version: 1,
      source: "subtask-schedule",
      decision: decision.decision,
      reason: decision.reason,
      concentrations: conc,
      rawStimulus,
      waitIncrement,
      stimulus: rawStimulus + waitIncrement,
      threshold,
      thresholdSource: this.#thresholdState.source,
      capacity,
      ...(requirement === undefined ? {} : { budget: this.#budget?.check(taskId, requirement) }),
      fileScope: { checked: true, conflict: fileConflict ?? null },
      running: [...this.reservedFiles.keys()],
      runningSubAnts: this.reservedFiles.size,
      ...(this.#thresholdState.alarmSource === undefined
        ? {}
        : {
            alarmPause: {
              ...this.#thresholdState.alarmSource,
              until: this.#thresholdState.circuitOpenUntil,
              scope: "runtime-scheduler",
            },
          }),
    });
    try {
      this.#queue.recordDecision(taskId, fact, `${decision.note}；${fact}`);
    } catch (error) {
      if (!(error instanceof BusError)) throw error;
      // 任务可能已终态——best-effort
    }
    this.assertSubmission(meta);
    existing = this.#dispatchGuard(taskId);
    if (existing !== undefined) return existing;
    if (decision.decision === "dispatch") {
      const { dispatch } = this.#dispatchFor(meta);
      const budget =
        requirement === undefined
          ? undefined
          : this.#budget?.gate(taskId, requirement, this.#queue);
      if (budget !== undefined) return budget;
      const conflict = this.#writeScope.reserve(taskId);
      if (conflict !== undefined) {
        const reason = `派发前真实文件目标与任务 ${conflict.taskId} 相交，保留原卡排队`;
        const finalFact = JSON.stringify({
          version: 1,
          source: "subtask-reservation",
          decision: "queue",
          reason,
          conflict,
        });
        this.#queue.recordDecision(taskId, finalFact, finalFact);
        return { taskId, decision: "queue", reason };
      }
      // Original preparing reservation precedes TaskOwner setup and its first await.
      this.reservedFiles.set(taskId, meta.files);
      this.#queue.dispatched(taskId);
      void dispatch(taskId, meta).catch(this.#onError);
    }
    return { taskId, decision: decision.decision, reason: decision.reason };
  }

  #dispatchGuard(taskId: string): SubtaskHandle | undefined {
    if (this.reservedFiles.has(taskId))
      return { taskId, decision: "dispatch", reason: "原物理执行已预约" };
    const current = this.#bus.executionSnapshot(taskId);
    if (current.status !== "pending" || current.execution?.cancel !== undefined)
      return { taskId, decision: "reject", reason: "原子卡已开始、终止或持久取消" };
    if (this.#queue.dispatchBlocked(taskId))
      return { taskId, decision: "queue", reason: "原待派取消或错误未确认，保留原卡待查" };
    if (this.#closed || !this.#canDispatch())
      return { taskId, decision: "queue", reason: "运行时正在收束，保留原排队卡" };
    return undefined;
  }

  async spawnSubtask(
    input: Parameters<DelegateBridge["spawnSubtask"]>[0],
    sessionRootTaskId?: string,
  ): Promise<SubtaskHandle> {
    this.#assertOpen();
    const rejection = subtaskRejection(input, this.#schedulerConfigValue);
    if (rejection !== undefined) return { decision: "reject", reason: rejection };
    if (!this.#canDispatch()) return { decision: "reject", reason: "运行时正在收束" };
    const parent = this.#captureParent(input.parentTaskId, input.parentSignal);
    assertScoutParentContext(this.#sourceForParent(input.parentTaskId), input);
    if (this.#registry?.get(parent.identity.agentId) === undefined)
      return { decision: "reject", reason: "原父蚁未注册，不能建立子谱系" };
    if (!this.#registry.capacityOf(input.caste, parent.identity.agentId).depthOk)
      return { decision: "reject", reason: "原父蚁谱系深度不允许委派" };
    const ceiling = this.#permissionForParent(input.parentTaskId);
    const selected = await selectSubtaskPlan(
      input,
      this.#sourceForParent(input.parentTaskId),
      ceiling,
      this.#readCheckConfig,
    );
    parent.assertCurrent();
    if ("reason" in selected) return { decision: "reject", reason: selected.reason };
    const requirement = await this.#budget?.prepare(input, parent.assertCurrent);
    parent.assertCurrent();
    let writeDomain: WriteDomain;
    try {
      writeDomain = createWriteDomain(
        input.workspaceRoot,
        input.files,
        input.caste as "worker" | "scout",
      );
    } catch (error) {
      return { decision: "reject", reason: `文件声明的真实目标无法确认：${String(error)}` };
    }
    const ancestorConflict = this.#writeScope.ancestorConflict(writeDomain, parent.ancestors);
    if (ancestorConflict !== undefined)
      return {
        decision: "reject",
        reason: `原父或祖先 ${ancestorConflict.taskId} 仍持有相交写域；请由当前父任务处理这些文件，或委派尚未占用的其它文件`,
      };
    parent.assertCurrent();
    const budget =
      requirement === undefined ? undefined : this.#budget?.check(input.parentTaskId, requirement);
    if (budget?.decision === "reject") return { decision: "reject", reason: budget.reason };
    const originalDelegation = originalDelegationSchema.parse({
      version: 1,
      intentId: randomUUID(),
      parentTaskId: input.parentTaskId,
      parentAgentId: parent.identity.agentId,
      parentGeneration: parent.identity.generation,
      task: input.task,
      caste: input.caste,
      kind: input.kind,
      turns: input.turns,
      workspaceRoot: writeDomain.root.path,
      files: input.files,
      writeDomain: JSON.parse(JSON.stringify(writeDomain)) as unknown,
      permissionCeiling: ceiling,
    });
    const reservation = this.#queue.reserve(input, writeDomain, selected.plan);
    if (reservation === undefined)
      return { decision: "reject", reason: "待派容量已满（128张/4MiB）" };
    // DDD29 D1：真子卡——bus.decompose（共享 rootTaskId+parentTaskId：级联取消/树收束/终止性生效）。
    const submitInput = {
      title: input.task,
      acceptance: "完成子任务描述中的验收标准",
      originalDelegation,
    };
    const card = (() => {
      try {
        const [created] = this.#bus.decompose(
          input.parentTaskId,
          parent.identity.agentId,
          parent.identity.generation,
          [submitInput],
        );
        if (created === undefined) throw new Error("decompose 空返回");
        return created;
      } catch (error) {
        this.#queue.releaseReservation(reservation);
        throw error;
      }
    })();
    const receipt = await this.#accept(
      card.id,
      input,
      parent,
      writeDomain,
      originalDelegation.permissionCeiling,
      reservation,
      selected.plan,
      sessionRootTaskId,
      originalDelegation.intentId,
    );
    const binding = this.#parentBindings.get(parent);
    if (binding !== undefined && receipt.taskId === card.id)
      this.#answerDelegation.rememberSpawn(receipt, parent, binding.source);
    return receipt;
  }

  #accept(
    taskId: string,
    input: Parameters<DelegateBridge["spawnSubtask"]>[0],
    parent: CapturedSubtaskParent,
    writeDomain: WriteDomain,
    permissionCeiling: PermissionMode,
    reservation: NonNullable<ReturnType<ScoutSubtaskQueue["reserve"]>>,
    huntPlan: HuntAcceptedTaskPlan,
    sessionRootTaskId?: string,
    originalIntentId?: string,
  ): Promise<SubtaskHandle> {
    const binding = this.#parentBindings.get(parent);
    if (binding === undefined) throw new Error("子派发缺同原父现场捕获，不能重建来源或守卫");
    binding.assertCurrent();
    const parentSource = binding.source;
    assertScoutParentContext(parentSource, input);
    assertSubtaskPlanSource(huntPlan, parentSource, permissionCeiling);
    const meta = {
      parentSource,
      huntPlan,
      turns: input.turns,
      parentAntId: parent.identity.agentId,
      parentTaskId: input.parentTaskId,
      ...(sessionRootTaskId !== undefined ? { sessionRootTaskId } : {}),
      caste: input.caste,
      kind: input.kind,
      files: [...input.files],
      workspaceRoot: input.workspaceRoot,
      writeDomain,
      permissionCeiling,
      parentSignal: input.parentSignal,
    };
    Object.defineProperty(meta, "huntPlan", {
      value: huntPlan,
      writable: false,
      configurable: false,
    });
    for (const key of ["caste", "parentTaskId", "parentSource", "writeDomain"] as const)
      Object.defineProperty(meta, key, { value: meta[key], writable: false, configurable: false });
    const memorySource = this.#bindChildMemorySource(taskId, input, meta, originalIntentId);
    if (memorySource !== undefined) this.#childMemorySources.set(meta, memorySource);
    this.#dispatchContexts.set(meta, {
      dispatch: AsyncLocalStorage.bind(this.#dispatchSubtask),
      assertCurrent: binding.assertCurrent,
    });
    this.meta.set(taskId, meta);
    return this.#queue.enqueue(taskId, meta, reservation, () =>
      this.#writeScope.declare(taskId, writeDomain, parent.ancestors),
    );
  }

  #bindChildMemorySource(
    taskId: string,
    input: Parameters<DelegateBridge["spawnSubtask"]>[0],
    meta: SubtaskMeta,
    intentId?: string,
  ): ChildProjectMemorySource | undefined {
    const source = meta.parentSource;
    const parent = source.huntExecutionRoot;
    const witness = input.projectMemoryDelegation;
    if (
      witness === undefined ||
      intentId === undefined ||
      parent === undefined ||
      parent.identity.taskId !== parent.identity.rootTaskId ||
      parent.identity.parentTaskId !== null ||
      source.huntPlan?.deliverable !== "answer" ||
      meta.huntPlan?.deliverable !== "answer" ||
      meta.caste !== "scout" ||
      meta.files.length !== 0 ||
      input.execution !== source.execution
    )
      return undefined;
    const proof = consumeProjectMemoryDelegation(
      witness.token,
      source.execution,
      witness.arguments,
      input.task,
    );
    if (proof === undefined || proof.scope !== projectMemoryScopes(source.semanticRoot)[0])
      return undefined;
    return Object.freeze({
      ...proof,
      version: 1,
      parentTaskId: source.taskId,
      parentAgentId: parent.identity.agentId,
      parentGeneration: parent.identity.generation,
      parentArtifactId: parent.artifactId,
      childTaskId: taskId,
      intentId,
    });
  }

  childMemorySource(
    meta: SubtaskMeta,
    root: HuntExecutionRoot,
  ): ChildProjectMemorySource | undefined {
    const proof = this.#childMemorySources.get(meta);
    const { identity } = root;
    if (
      proof === undefined ||
      this.meta.get(identity.taskId) !== meta ||
      identity.taskId !== proof.childTaskId ||
      identity.parentTaskId !== proof.parentTaskId ||
      identity.rootTaskId !== proof.parentTaskId ||
      identity.intentId !== proof.intentId ||
      identity.attempt.ordinal !== 0 ||
      !identity.ledger.sourceComplete ||
      root.semanticRoot !== meta.parentSource.semanticRoot ||
      root.sourceExecutionRoot !== meta.parentSource.sourceExecutionRoot ||
      projectMemoryScopes(root.semanticRoot)[0] !== proof.scope
    )
      return undefined;
    return proof;
  }

  #decisionDeps(sessionRootTaskId?: string): SubtaskDecisionDeps {
    return {
      bus: this.#bus,
      queue: this.#queue,
      budget: this.#budget,
      registry: this.#registry,
      scope: this.#writeScope,
      config: this.#schedulerConfigValue,
      canDispatch: () => !this.#closed && this.#canDispatch(),
      capture: (context) => {
        assertScoutParentContext(this.#sourceForParent(context.parentTaskId), context);
        return this.#captureParent(context.parentTaskId, context.parentSignal);
      },
      descendants: (id) => this.descendants(id),
      qualify: this.#qualify,
      planForRetry: (id) => {
        const meta = this.meta.get(id);
        if (meta !== undefined) this.assertSubmission(meta);
        return meta?.huntPlan;
      },
      cancel: this.#cancel,
      onError: this.#onError,
      accept: (id, input, parent, domain, ceiling, reservation, plan) =>
        this.#accept(id, input, parent, domain, ceiling, reservation, plan, sessionRootTaskId),
    };
  }

  retrySubtask(
    input: Parameters<DelegateBridge["retrySubtask"]>[0],
    context: Parameters<DelegateBridge["retrySubtask"]>[1],
    sessionRootTaskId?: string,
  ): ReturnType<DelegateBridge["retrySubtask"]> {
    return retrySubtask(input, context, this.#decisionDeps(sessionRootTaskId));
  }

  abandonSubtask(
    ...[input, context]: Parameters<DelegateBridge["abandonSubtask"]>
  ): ReturnType<DelegateBridge["abandonSubtask"]> {
    return abandonSubtask(input, context, this.#decisionDeps());
  }
  /** Observe the known child result once; an observation cannot suppress the other tails. */
  finalize(taskId: string, meta: SubtaskMeta, isCurrent: () => boolean): Promise<void> {
    return finalizeSubtask(taskId, meta, isCurrent, {
      closed: () => this.#closed,
      bus: this.#bus,
      thresholdState: this.#thresholdState,
      parentOwner: this.#parentOwner,
      ensureThresholds: () => this.ensureThresholds(),
      drainPending: () => this.drainPending(),
      persistThresholds: () => this.persistThresholds(),
      handleSubtaskFailure: (id, child) => this.handleSubtaskFailure(id, child),
      throwFailures: (errors, message) => this.#throwFailures(errors, message),
    });
  }

  #throwFailures(errors: unknown[], message: string): void {
    if (errors.length > 0)
      throw errors.reduce((primary, secondary) => scoutTaskFailure(primary, secondary, message));
  }

  /** 保留失败原卡；重试必须经明确决定建立新 attempt 和有效父依赖。 */
  async handleSubtaskFailure(
    taskId: string,
    meta: {
      parentTaskId: string;
      caste: string;
      kind: AntKind;
      files: string[];
      workspaceRoot: string;
      parentSignal: AbortSignal | undefined;
      worktree?: HuntWorktree;
    },
  ): Promise<void> {
    if (this.#closed) return;
    try {
      if (
        await closeFailedAttempt(
          taskId,
          {
            parentTaskId: meta.parentTaskId,
            parentSignal: meta.parentSignal,
            workspaceRoot: meta.workspaceRoot,
          },
          randomUUID(),
          this.#decisionDeps(),
        )
      )
        return;
    } catch (error) {
      if (error instanceof SubtaskParentRevoked) return;
      throw error;
    }
    const parentConc = this.#bus.effectiveConcentrations(meta.parentTaskId);
    this.#thresholdState.observeAlarm(this.#bus, meta.parentTaskId, parentConc.alarm, Date.now());
    if (parentConc.alarm >= CIRCUIT_ALARM_THRESHOLD) {
      await this.#rejectSiblings(meta.parentTaskId, "全局告警熔断");
      return;
    }
    this.#bus.appendEvidence(taskId, "执行失败；等待明确重试决定，未自动重放。");
  }

  /** Pending siblings may still own worktree preparation; only request cancellation here. */
  async #rejectSiblings(parentTaskId: string, reason: string): Promise<void> {
    const errors: unknown[] = [];
    for (const [id, meta] of [...this.meta]) {
      if (meta.parentTaskId !== parentTaskId) continue;
      try {
        if (this.#bus.taskGet(id).task.status !== "pending") continue;
      } catch (error) {
        errors.push(error);
        continue;
      }
      try {
        this.#bus.appendEvidence(id, "调度：兄弟任务失败 → 取消派发（" + reason + "）");
      } catch (error) {
        errors.push(error);
      }
      try {
        await this.#cancel(id, reason);
      } catch (error) {
        errors.push(error);
      }
    }
    this.#throwFailures(errors, "兄弟取消请求存在未确认项");
  }

  /** Physical release wakes one sequential scan; concurrent wakeups coalesce. */
  drainPending(): void {
    void this.#queue.wake();
  }

  /**
   * DDD29 D3：完成门——根收尾前校验子树全终态（DDD04"父成功需完整依赖+无活跃执行"）。
   * 有未终态子 → 有界等待 → 超时请求取消，禁止下游审查；实际收束另由 owner 等待。
   */
  async completionGate(rootTaskId: string, assertCurrent: () => void): Promise<boolean> {
    return subtaskCompletionGate(rootTaskId, assertCurrent, {
      bus: this.#bus,
      closed: () => this.#closed,
      descendants: (id) => this.descendants(id),
      ownerOf: this.#parentOwner,
      cancel: this.#cancel,
      onRequiredFailure: (id) => {
        const meta = this.meta.get(id);
        if (meta === undefined) return;
        void closeFailedAttempt(
          id,
          {
            parentTaskId: meta.parentTaskId,
            parentSignal: meta.parentSignal,
            workspaceRoot: meta.workspaceRoot,
          },
          randomUUID(),
          this.#decisionDeps(),
        ).catch(this.#onError);
      },
    });
  }
  /** Keep only the committed reply preview for the lifetime of the original live admission. */
  rememberCompletedAnswer(taskId: string, generation: number, reply: string): void {
    const meta = this.meta.get(taskId);
    if (meta === undefined) return;
    try {
      const text = reply.slice(0, 300).replace(/[\uD800-\uDBFF]$/u, "");
      this.#completedAnswers.set(meta, {
        generation,
        preview: Object.freeze({ text, truncated: text.length < reply.length }),
      });
    } catch {
      // A missing preview must not put an already committed task into failure handling.
      this.#completedAnswers.delete(meta);
    }
  }

  /** wait_ants remains bound to its original host parent, including queued children. */
  async waitSubtasks(
    ...[taskIds, timeoutS, context]: Parameters<DelegateBridge["waitSubtasks"]>
  ): Promise<SubtaskResult[]> {
    if (
      context === undefined ||
      context === null ||
      typeof context.parentTaskId !== "string" ||
      context.parentTaskId.length === 0
    )
      throw new Error("wait_ants缺少原父宿主上下文");
    const parent = this.#captureParent(context.parentTaskId, context.parentSignal);
    assertScoutParentContext(this.#sourceForParent(context.parentTaskId), context);
    const originals = new Map<string, SubtaskMeta>();
    let observed: SubtaskResult[] | undefined;
    const result = await waitForSubtasks(taskIds, timeoutS, context, {
      bus: this.#bus,
      ...parent,
      assertChild: (id) => {
        const meta = this.meta.get(id);
        const original = originals.get(id);
        if (
          meta === undefined ||
          meta.parentTaskId !== context.parentTaskId ||
          (original !== undefined && original !== meta)
        )
          throw new Error(`任务 '${id}' 缺少原父提交依据`);
        this.assertSubmission(meta);
        if (original === undefined) originals.set(id, meta);
      },
      completedAnswer: (id, generation) => {
        const meta = originals.get(id);
        const answer = meta === undefined ? undefined : this.#completedAnswers.get(meta);
        return answer?.generation === generation ? answer.preview : undefined;
      },
      ownerOf: (id) => this.#parentOwner?.(id),
      cancel: this.#cancel,
      observeWithoutCancellation: (value) => {
        observed = value;
      },
    });
    const binding = this.#parentBindings.get(parent);
    if (result === observed && binding !== undefined)
      this.#answerDelegation.rememberWait(result, parent, binding.source, [...new Set(taskIds)]);
    return result;
  }

  consumeSafeAnswerCoordination(
    receipt: object,
    context: Parameters<DelegateBridge["waitSubtasks"]>[2],
  ): boolean {
    return this.#answerDelegation.consume(receipt, context);
  }
}
