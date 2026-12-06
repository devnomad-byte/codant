import {
  constrainPermissionMode,
  SessionManager,
  ToolReadOwner,
  WriteScopeRegistry,
  DEFAULT_SCHEDULER_CONFIG,
} from "@codant/core/ant";
import { dataRoot } from "@codant/core/platform";
import type { AntRegistry, Mailbox, PermissionMode, SchedulerConfig } from "@codant/core/ant";
import type { DelegateBridge, SubtaskHandle, SubtaskResult } from "@codant/core/ant";
import { hookEngine } from "@codant/core/hooks";
import { BusStorageError, type PheromoneBus } from "@codant/core/bus";
import type { ApprovalDecision, ApprovalRequest } from "@codant/core/ant";
import type { MemoryStore } from "@codant/core/memory";
import { SCOUT_EXECUTION_GUIDANCE } from "@codant/core/memory";
import { ConfigError, ModelBudgetOwner } from "@codant/core/model";
import type { ModelClient } from "@codant/core/model";

import type { ScoutRuntimeDeps } from "./scout-types.js";
export type { ScoutRuntimeDeps, ApprovalNotifier } from "./scout-types.js";

import { ScoutApprovals } from "./scout-approvals.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { ScoutMemory } from "./scout-memory.js";
import { ScoutSkills } from "./scout-skills.js";
import { ScoutSubtasks } from "./scout-subtasks.js";
import { ScoutSubtaskBudget } from "./scout-subtask-budget.js";
import type { SubtaskMeta } from "./scout-subtask-types.js";
import { ScoutReview } from "./scout-review.js";
import { ExecCompletion } from "./exec-completion.js";
import { ScoutExecution } from "./scout-execution.js";
import { ScoutRootDispatch } from "./scout-root-dispatch.js";
import { ScoutPublication } from "./scout-publication.js";
import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import { ScoutTaskOwner, scoutForeground, scoutTaskFailure } from "./scout-task-owner.js";
import { ScoutCancellation } from "./scout-cancellation.js";
import { ScoutTaskHistory } from "./scout-task-history.js";
import { ScoutWorkerFactory } from "./scout-worker.js";
import type { ScoutBegin } from "./scout-preparation.js";
import { ScoutLifecycleHooks } from "./scout-lifecycle-hooks.js";
import { ScoutAntRegistration } from "./scout-ant-registration.js";
import { ScoutDelegationRetirement } from "./scout-delegation-retirement.js";
import { createScoutDelegateBridge } from "./scout-delegate-bridge.js";
import { captureScoutParentSource } from "./scout-source-parent.js";
import { ScoutCollaboration } from "./scout-collaboration.js";
import type { SchedulerObservation, LiveTaskObservation } from "./task-query-source.js";

/** 真围猎+会话运行时：daemon 内持有。 */
export class ScoutRuntime {
  readonly sessions: SessionManager;
  readonly desktop: DesktopRuntime;
  get supportsPermissionCeiling(): boolean {
    return this.sessions.supportsPermissionCeiling;
  }
  readonly #shutdown = new AbortController();
  readonly #ownedAnts = new Set<string>();
  readonly #toolReads = new ToolReadOwner();
  #draining: Promise<void> | undefined;
  #storageFailure: BusStorageError | undefined;
  readonly #outcomeFailures: unknown[] = [];
  readonly #onFatal: ((error: Error) => void) | undefined;
  readonly #bus: PheromoneBus;
  readonly budgetOwner: ModelBudgetOwner;
  readonly #workerConfig: ScoutRuntimeDeps;
  readonly #registry: AntRegistry | undefined;
  readonly #antRegistration: ScoutAntRegistration;
  readonly #mailbox: Mailbox | undefined;
  readonly #approvals: ScoutApprovals;
  readonly #memories: ScoutMemory;
  readonly #skills: ScoutSkills;
  readonly #hooks: ReturnType<typeof hookEngine>;
  readonly #lifecycle: ScoutLifecycleHooks;
  readonly snapshotHookDiagnostics: ScoutLifecycleHooks["snapshot"];
  readonly observeHookDiagnostics: ScoutLifecycleHooks["observe"];
  readonly #newWorker: ScoutWorkerFactory["create"];
  readonly #taskHistory: ScoutTaskHistory;
  readonly #retirement: ScoutDelegationRetirement;
  readonly #collaboration: ScoutCollaboration;

  constructor(deps: ScoutRuntimeDeps) {
    const { assertLegacySessionInput, createGuidanceConsumer } = deps;
    const guidanceDrain = deps.drainGuidanceResources;
    this.#hooks = deps.hooks ?? hookEngine();
    this.#bus = deps.bus;
    this.budgetOwner = deps.budgetOwner ?? new ModelBudgetOwner(deps.bus);
    this.#onFatal = deps.onFatal;
    this.#lifecycle = new ScoutLifecycleHooks({
      bus: deps.bus,
      hooks: this.#hooks,
      writeScope: this.#writeScope,
      onFatal: this.#handleStorageFailure,
      sessionSource: (identity) => this.sessions.approvalHookSource(identity),
    });
    this.snapshotHookDiagnostics = this.#lifecycle.snapshot;
    this.observeHookDiagnostics = this.#lifecycle.observe;
    this.#approvals = new ScoutApprovals(
      deps.bus,
      this.#handleStorageFailure,
      this.#lifecycle.approval,
      deps.commandRules,
    );
    const skillsConfig = deps.skillsConfig && {
      ...deps.skillsConfig,
      dataDirectory: dataRoot(deps.dataDir),
    };
    this.#skills = new ScoutSkills(skillsConfig, {
      readResources: this.#toolReads,
      signal: this.#shutdown.signal,
      dataDirectory: dataRoot(deps.dataDir),
    });
    this.#workerConfig = {
      ...deps,
      budgetOwner: this.budgetOwner,
      ...(skillsConfig === undefined ? {} : { skillsConfig }),
      ...this.#skills.workerHost,
    };
    this.#registry = deps.registry;
    this.#antRegistration = new ScoutAntRegistration({
      registry: deps.registry,
      queen: deps.queen,
      tasks: this.#tasks,
      ownedAnts: this.#ownedAnts,
      shutdown: this.#shutdown.signal,
      onError: this.#handleStorageFailure,
    });
    this.#mailbox = deps.mailbox;
    this.#taskHistory =
      deps.taskHistory ?? new ScoutTaskHistory(deps.bus, deps.mailbox, deps.dataDir);
    this.#schedulerConfigValue = deps.schedulerConfig ?? DEFAULT_SCHEDULER_CONFIG;
    this.#proxyEnv = deps.proxyEnv;
    this.#subtasks = new ScoutSubtasks({
      tasks: this.#tasks,
      budget: new ScoutSubtaskBudget(deps.modelClient, this.budgetOwner),
      readCheckConfig: () => deps.modelClient.readHuntCheckConfig(),
      permissionForParent: (id) =>
        constrainPermissionMode(
          this.sessions?.permissionModeForTask(this.#bus.taskGet(id).task.rootTaskId) ?? "confirm",
          this.#bus.permissionCeilingForTask(id),
        ),
      qualify: (id, source) => this.#retirement.qualification(id, source),
      bus: deps.bus,
      writeScope: this.#writeScope,
      registry: deps.registry,
      canDispatch: () => this.#draining === undefined && !this.#shutdown.signal.aborted,
      parentOwner: (taskId) => this.#tasks.capture(taskId) ?? this.sessions?.captureTask(taskId),
      sourceForParent: (taskId) =>
        captureScoutParentSource(taskId, {
          bus: this.#bus,
          tasks: this.#tasks,
          sessions: this.sessions,
        }),
      config: this.#schedulerConfigValue,
      ...(deps.dataDir === undefined ? {} : { dataDir: deps.dataDir }),
      cancel: (taskId, reason) => this.cancelHunt(taskId, reason),
      dispatch: (taskId, meta, opts) => this.#dispatchSubtask(taskId, meta, opts),
      onError: (error) => {
        this.#handleStorageFailure(error);
        if (!(error instanceof BusStorageError)) this.#outcomeFailures.push(error);
      },
    });
    this.#reservedFiles = this.#subtasks.reservedFiles;
    this.#subtaskMeta = this.#subtasks.meta;
    this.#subtaskAnts = this.#subtasks.ants;
    this.#retirement = new ScoutDelegationRetirement({
      bus: this.#bus,
      tasks: this.#tasks,
      history: this.#taskHistory,
      registration: this.#antRegistration,
      roots: this.#rootAnts,
      subtasks: this.#subtasks,
      scope: this.#writeScope,
      budget: this.budgetOwner,
      shutdown: this.#shutdown.signal,
      parentDone: (id) => this.#tasks.capture(id)?.done ?? this.sessions?.captureTask(id)?.done,
    });
    this.#review = new ScoutReview(deps.bus, deps.modelClient, deps.registry, this.budgetOwner);
    this.#writeScope.setStaleChecker((taskId, generation) => {
      if (
        this.#tasks.capture(taskId) !== undefined ||
        this.sessions?.captureTask(taskId) !== undefined
      )
        return false;
      try {
        const { task, lease } = this.#bus.taskGet(taskId);
        const active = task.status === "claimed" || task.status === "running";
        return !active || lease === undefined || lease.generation !== generation;
      } catch (error) {
        this.#rethrowStorageFailure(error);
        return true;
      }
    });
    this.#requests = createScoutDelegateBridge(
      this.#subtasks,
      this.#bus,
      (id) => this.sessions?.permissionModeForTask(id),
      this.#handleStorageFailure,
    );
    this.#delegateBridge = this.delegateBridge();
    const execCompletion = new ExecCompletion(deps.bus, this.#review, deps.changes);
    this.sessions = new SessionManager({
      gitMetadataPolicy: deps.gitMetadataPolicy,
      ...(deps.changes === undefined ? {} : { changes: deps.changes }),
      ...(assertLegacySessionInput === undefined ? {} : { assertLegacySessionInput }),
      ...(createGuidanceConsumer === undefined ? {} : { createGuidanceConsumer }),
      drainGuidanceResources: () => guidanceDrain?.() ?? Promise.resolve(),
      workspaceDiffDataDirectory: dataRoot(deps.dataDir),
      ...this.#skills.workerHost,
      ...(deps.network === undefined ? {} : { network: deps.network }),
      ...(deps.sandbox === undefined ? {} : { sandbox: deps.sandbox }),
      ...(deps.commandRules === undefined ? {} : { commandRules: deps.commandRules }),
      ...(deps.skillGithubImporterHost === undefined
        ? {}
        : { skillGithubImporterHost: deps.skillGithubImporterHost }),
      assertParallelSubmission: () => {
        this.assertTaskAdmission();
        if (this.#draining !== undefined) throw new ConfigError("运行时正在收束，任务未受理。");
        if (!this.#schedulerConfigValue.enabled || this.#schedulerConfigValue.maxParallelAnts < 1)
          throw new ConfigError("并行调度已关闭或并发限额为0；任务未受理，描述已保留。");
      },
      budgetOwner: this.budgetOwner,
      hooks: this.#hooks,
      bindLifecycleHook: this.#lifecycle.bind,
      onFatal: this.#handleStorageFailure,
      onTaskCancel: (taskId, reason) => {
        void this.cancelHunt(taskId, reason).catch(this.#handleStorageFailure);
      },
      onMemoryTaskStarted: (taskId, workspaceRoot, sessionId) =>
        this.#memories.recordAntibodyTask(taskId, workspaceRoot, {
          version: 1,
          kind: "session",
          sessionId,
        }),
      beforeTaskComplete: async (taskId, execution) => {
        if (!(await this.#subtasks.completionGate(taskId, () => execution.assertCurrent())))
          throw new ConfigError("子任务完成门未满足，未提交会话成功。");
      },
      beforeHeadlessComplete: (context) => execCompletion.beforeComplete(context),
      onTaskFailure: async (taskId, execution) => {
        const original = this.sessions.captureTask(taskId);
        if (original === undefined) throw new ConfigError("原会话父监督者未确认。");
        void original.done.then(() => this.#subtasks.releaseParent(taskId));
        await this.#subtasks.closeDescendants(taskId, () => execution.assertCurrent());
      },
      assertTaskResources: (taskId) => this.#subtasks.assertDescendantsSettled(taskId),
      writeScope: this.#writeScope,
      bus: deps.bus,
      modelClient: deps.modelClient,
      ...(deps.createSink !== undefined ? { createSink: deps.createSink } : {}),
      ...(deps.isSessionAttached === undefined
        ? {}
        : { isSessionAttached: deps.isSessionAttached }),
      ...(deps.memory !== undefined ? { memory: deps.memory } : {}),
      getMode: () => this.permissionMode,
      approvalHandler: (request) => this.requestApproval(request),
      ...(deps.registry !== undefined ? { registry: deps.registry } : {}),
      ...(deps.queen !== undefined ? { queen: deps.queen } : {}),
      ...(deps.mailbox !== undefined ? { mailbox: deps.mailbox } : {}),
      ...(deps.compactionAudit !== undefined ? { compactionAudit: deps.compactionAudit } : {}),
      ...(deps.memory !== undefined
        ? {
            onCompacted: (summary: string, workspaceRoot: string, sourcePath?: string) => {
              return this.#memories?.onCompacted(summary, workspaceRoot, sourcePath);
            },
          }
        : {}),
    });
    this.desktop = new DesktopRuntime(deps.bus, this.sessions);
    this.#memories = new ScoutMemory({ ...deps, onFatal: this.#handleStorageFailure });
    this.#collaboration = new ScoutCollaboration({
      bus: this.#bus,
      tasks: this.#tasks,
      sessions: this.sessions,
      registry: this.#registry,
      mailbox: this.#mailbox,
      closed: () => this.#shutdown.signal.aborted,
      onError: this.#handleStorageFailure,
    });
    this.#hunt = new ScoutExecution({
      gitMetadataPolicy: deps.gitMetadataPolicy,
      ...(deps.changes === undefined ? {} : { changes: deps.changes }),
      bus: deps.bus,
      writeScope: this.#writeScope,
      tasks: this.#tasks,
      subtasks: this.#subtasks,
      review: this.#review,
      memories: this.#memories,
      history: this.#taskHistory,
      lifecycle: this.#lifecycle,
      ...(deps.createTaskSink === undefined ? {} : { createTaskSink: deps.createTaskSink }),
      ...(deps.dataDir === undefined ? {} : { dataDir: deps.dataDir }),
      ...(deps.taskStorePath === undefined ? {} : { taskStorePath: deps.taskStorePath }),
      onFatal: this.#handleStorageFailure,
    });
    this.#cancellation = new ScoutCancellation({
      bus: deps.bus,
      tasks: this.#tasks,
      sessions: this.sessions,
      shutdown: this.#shutdown.signal,
      registry: deps.registry,
      meta: this.#subtaskMeta,
      antOf: (taskId) => this.#rootAnts.get(taskId) ?? this.#subtaskAnts.get(taskId),
      hasStorageFailure: () => this.#storageFailure !== undefined,
      onError: this.#handleStorageFailure,
      onTailFailure: (_taskId, error) => this.#outcomeFailures.push(error),
    });
    this.#publication = new ScoutPublication({
      bus: this.#bus,
      scope: this.#writeScope,
      inventory: deps.artifactInventory,
    });
    const workers = new ScoutWorkerFactory(
      {
        config: this.#workerConfig,
        readResources: this.#toolReads,
        hooks: this.#hooks,
        onFatal: this.#handleStorageFailure,
        approvalHandler: this.requestApproval,
        writeScope: this.#writeScope,
      },
      (taskId) => ({
        meta: this.#subtaskMeta.get(taskId),
        memory: this.memory,
        proxyEnv: this.#proxyEnv,
        delegate: this.#delegateBridge,
        collaboration: this.#collaboration,
      }),
      this.#taskHistory,
    );
    this.#newWorker = workers.create.bind(workers);
    this.#rootDispatch = new ScoutRootDispatch({
      bus: this.#bus,
      shutdown: this.#shutdown.signal,
      memories: this.#memories,
      cancellation: this.#cancellation,
      registration: this.#antRegistration,
      roots: this.#rootAnts,
      registry: this.#registry,
      mailbox: this.#mailbox,
      getMode: () => this.permissionMode,
      execution: this.#hunt,
      publish: async (preparation) => {
        await this.#publication.publish(preparation);
        this.#publication.assertDelivered(preparation.publicationSource().candidate);
      },
      createWorker: (...args) => this.#newWorker(...args),
    });
  }

  readonly #schedulerConfigValue: SchedulerConfig;
  #proxyEnv: Readonly<Record<string, string>> | undefined;
  readonly #delegateBridge: DelegateBridge | undefined;
  readonly #requests: DelegateBridge;
  readonly #subtasks: ScoutSubtasks;
  readonly #reservedFiles: ScoutSubtasks["reservedFiles"];
  readonly #subtaskMeta: ScoutSubtasks["meta"];
  readonly #subtaskAnts: ScoutSubtasks["ants"];
  readonly #review: ScoutReview;
  readonly #hunt: ScoutExecution;
  readonly #rootDispatch: ScoutRootDispatch;
  readonly #publication: ScoutPublication;
  readonly #cancellation: ScoutCancellation;
  readonly #rootAnts = new Map<string, string>();
  readonly #writeScope = new WriteScopeRegistry();

  readonly #handleStorageFailure = (error: unknown): void => {
    if (!(error instanceof BusStorageError) || this.#storageFailure) return;
    this.#storageFailure = error;
    for (const action of [() => this.stop(), () => this.#onFatal?.(error)]) {
      try {
        action();
      } catch (failure) {
        try {
          process.stderr.write(`Scout storage shutdown failed: ${String(failure)}\n`);
        } catch {
          // A broken diagnostic stream must not interrupt remaining cleanup.
        }
      }
    }
  };

  readonly #tasks = new ScoutTaskOwner(
    this.#handleStorageFailure,
    (taskId) => this.#retirement.settle(taskId),
    () => {
      for (const error of this.sessions?.settleResources() ?? []) this.#handleStorageFailure(error);
      if (this.#draining === undefined && !this.#shutdown.signal.aborted)
        this.#subtasks.drainPending();
    },
    (taskId) => scoutForeground(this.#workerConfig.modelClient, taskId).release,
  );

  #rethrowStorageFailure(error: unknown): void {
    if (!(error instanceof BusStorageError)) return;
    this.#handleStorageFailure(error);
    throw error;
  }

  assertTaskAdmission(): void {
    if (this.#storageFailure !== undefined) throw this.#storageFailure;
    this.#shutdown.signal.throwIfAborted();
    this.#approvals.assertOwner();
  }

  recoverInterruptedNotices(): void {
    this.#shutdown.signal.throwIfAborted();
    this.#collaboration.recoverInterruptedNotices();
  }

  stop(): void {
    this.budgetOwner.close();
    this.#taskHistory.sealAll();
    if (this.#shutdown.signal.aborted) return;
    this.#lifecycle.stop();
    this.sessions.sealMailboxes();
    const errors: unknown[] = [];
    if (this.#storageFailure === undefined) {
      try {
        errors.push(...this.#cancellation.stopOwned("运行时停止，收束原任务树"));
      } catch (error) {
        errors.push(error);
        this.#handleStorageFailure(error);
      }
    }
    const owned = [...this.#ownedAnts];
    this.#shutdown.abort(new Error("Scout runtime is stopped"));
    this.#tasks.stop();
    for (const dispose of [
      () => this.desktop.stop(),
      () => this.sessions.stop(),
      () => this.#approvals.stop(),
      () => this.#memories.stop(),
      () => this.#skills.stop(),
      () => this.#subtasks.stop(),
      () => this.#review.stop(),
      ...owned.map((id) => () => {
        this.#registry?.get(id)?.abortController.abort();
      }),
    ]) {
      try {
        dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Scout shutdown failed");
  }

  drain(): Promise<void> {
    if (this.#draining !== undefined) return this.#draining;
    const draining = (this.#draining = Promise.resolve().then(async () => {
      const settled = await Promise.allSettled([
        this.#tasks.drainBusiness(),
        Promise.resolve().then(() => this.sessions.drainBusiness()),
      ]);
      // Only already accepted tails precede original resource confirmation.
      settled.push(
        ...(await Promise.allSettled([
          this.#tasks.drainBusiness(),
          this.#memories.drain(),
          this.#skills.drain(),
          this.desktop.drain(),
          this.#subtasks.drain(),
        ])),
      );
      settled.push(...(await Promise.allSettled([this.#taskHistory.drain()])));
      settled.push(...(await Promise.allSettled([this.#lifecycle.drain(this.#shutdown.signal)])));
      const readFailures = await this.#toolReads.drain();
      const resourceFailures = this.#tasks.settleResources();
      settled.push(...(await Promise.allSettled([this.sessions.drain()])));
      const errors = settled
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason as unknown);
      errors.push(...readFailures, ...resourceFailures, ...this.#outcomeFailures.splice(0));
      if (errors.length > 0) {
        const cause = new AggregateError(errors, "Scout drain failed");
        throw errors.some((error) => error instanceof BusStorageError)
          ? new BusStorageError(cause)
          : cause;
      }
      // Cancellation finishers may wait for physical done, never the other way around.
      await this.#tasks.drain();
      await this.#subtasks.drain(); // Observe queued terminals confirmed by those original finishers.
      await this.#collaboration.notifications.drain();
      if (this.#shutdown.signal.aborted) this.#collaboration.dispose();
      const tails = this.#outcomeFailures.splice(0);
      if (tails.length > 0) {
        const cause = new AggregateError(tails, "Scout cancellation tail failed");
        throw tails.some((error) => error instanceof BusStorageError)
          ? new BusStorageError(cause)
          : cause;
      }
    }));
    const clear = (): void => {
      if (this.#draining === draining) this.#draining = undefined;
    };
    void draining.then(clear, clear);
    return draining;
  }

  hasActiveWork(): boolean {
    return (
      this.#tasks.hasActiveWork ||
      this.desktop.hasActiveWork ||
      this.#lifecycle.hasActiveWork ||
      this.#taskHistory.hasActiveWork ||
      this.sessions.hasActiveWork ||
      this.#toolReads.hasActiveWork ||
      this.#skills.hasActiveWork ||
      this.#memories.hasActiveWork ||
      this.#collaboration.notifications.hasActiveWork ||
      this.#subtasks.hasActiveWork
    );
  }

  ownsAnt(antId: string): boolean {
    return this.#ownedAnts.has(antId);
  }

  schedulerObservation(): SchedulerObservation {
    return {
      ...this.#schedulerConfigValue,
      stopped: this.#shutdown.signal.aborted || this.#draining !== undefined,
      failed: this.#storageFailure !== undefined,
      ...(this.#storageFailure === undefined ? {} : { failure: String(this.#storageFailure) }),
      observedAt: Math.floor(Date.now() / 1000),
      threshold: this.#subtasks.thresholdObservation,
    };
  }

  liveObservation(taskId: string): LiveTaskObservation {
    const task = this.#tasks.capture(taskId),
      session = this.sessions.captureTask(taskId);
    const original = task ?? session,
      observedAt = Math.floor(Date.now() / 1000);
    if (original === undefined) return { source: "cold-unknown", observedAt, owned: false };
    const budget = this.budgetOwner.peek(this.#bus.delegationHistory(taskId).task.rootTaskId);
    return {
      source: "live-owner",
      observedAt,
      owned: true,
      ...(task === undefined ? {} : { returned: task.returned }),
      cancelRequested: original.controller.signal.aborted,
      ...(budget === undefined ? {} : { activeBudget: budget }),
    };
  }

  get memory(): MemoryStore | undefined {
    return this.#memories.memory;
  }
  setMemoryEnabled(write?: boolean, read?: boolean): Promise<void> {
    return this.#memories.setEnabled(write, read);
  }
  sweepMemories(sessionsDir: string, pruneUsage = true): Promise<void> {
    return this.#memories.sweepMemories(sessionsDir, pruneUsage);
  }
  settleMemoryShutdownUnsent(
    modelClient: ModelClient,
    stillNormal: () => boolean,
  ): Promise<boolean> {
    return this.#memories.settleShutdownUnsent(modelClient, stillNormal);
  }
  scheduleConsolidation(sessionId: string, workspaceRoot: string): Promise<void> {
    return this.#memories.scheduleConsolidation(sessionId, workspaceRoot);
  }
  scheduleExecConsolidation(sessionId: string, workspaceRoot: string): Promise<void> {
    return this.#memories.scheduleExecConsolidation(sessionId, workspaceRoot);
  }
  get approvals(): ScoutApprovals {
    return this.#approvals;
  }
  get permissionMode(): PermissionMode {
    return this.#approvals.permissionMode;
  }

  setPermissionMode(mode: string, sessionId?: string): void {
    if (sessionId === undefined) this.#approvals.setPermissionMode(mode);
    else if (mode === "plan" || mode === "confirm" || mode === "auto" || mode === "full")
      this.sessions.setPermissionMode(sessionId, mode);
    else throw new ConfigError("无效权限模式");
  }

  requestApproval = (request: ApprovalRequest): Promise<ApprovalDecision> =>
    this.#approvals.requestApproval(request);

  settlePendingApprovals(): number {
    return this.#approvals.settlePendingApprovals();
  }

  // ── DDD21 C：调度管线（DelegateBridge 实现+派发+终态钩子+失败策略） ──

  setProxyEnv(proxyEnv: Readonly<Record<string, string>>): void {
    if (this.#shutdown.signal.aborted) return;
    this.#proxyEnv = proxyEnv;
    this.sessions.setProxyEnv(proxyEnv);
  }

  listSkills(workspaceRoot: string): ReturnType<ScoutSkills["listSkills"]> {
    return this.#skills.listSkills(workspaceRoot);
  }

  listSkillsView(workspaceRoot: string): ReturnType<ScoutSkills["listSkillsView"]> {
    return this.#skills.listSkillsView(workspaceRoot);
  }
  catalogSkills(
    input: Parameters<ScoutSkills["catalogSkills"]>[0],
  ): ReturnType<ScoutSkills["catalogSkills"]> {
    return this.#skills.catalogSkills(input);
  }
  setSkill(input: Parameters<ScoutSkills["setSkill"]>[0]): ReturnType<ScoutSkills["setSkill"]> {
    return this.#skills.setSkill(input);
  }

  /** 委派桥（daemon 注入会话工蚁；scheduler.enabled=false 时工具不注入）。 */
  delegateBridge(): DelegateBridge | undefined {
    if (!this.#schedulerConfigValue.enabled) return undefined;
    return this.#requests;
  }

  async spawnSubtask(input: Parameters<ScoutSubtasks["spawnSubtask"]>[0]): Promise<SubtaskHandle> {
    return this.#requests.spawnSubtask(input);
  }

  async #dispatchSubtask(
    taskId: string,
    meta: SubtaskMeta,
    opts: { initialMessage?: string } = {},
  ): Promise<void> {
    return this.#hunt.start(taskId, meta.workspaceRoot, (signal, begin) =>
      this.#runSubtask(taskId, meta, opts, signal, begin),
    );
  }

  async #runSubtask(
    taskId: string,
    meta: SubtaskMeta,
    opts: { initialMessage?: string },
    signal: AbortSignal,
    begin: ScoutBegin,
  ): Promise<void> {
    let taskSignal = AbortSignal.any([
      signal,
      this.#shutdown.signal,
      ...(meta.parentSignal !== undefined ? [meta.parentSignal] : []),
    ]);
    if (this.#cancellation.revoked(taskId, taskSignal)) return;
    this.#subtasks.assertSubmission(meta);
    const caste = meta.caste;
    if (caste !== "worker" && caste !== "scout")
      throw new ConfigError("执行蚁种必须是 worker 或 scout");
    const handle = this.#antRegistration.register(taskId, caste, meta.parentAntId);
    if (handle === undefined) return;
    const antId = handle.id;
    this.#subtaskAnts.set(taskId, antId);
    taskSignal = AbortSignal.any([taskSignal, handle.abortController.signal]);
    if (this.#cancellation.revoked(taskId, taskSignal)) return;
    const preparation = begin(antId, taskSignal);
    meta.parentSource.assertCurrent();
    await preparation.prepareArtifact(
      meta.workspaceRoot,
      meta.parentSource.sourceExecutionRoot,
      () => this.#subtasks.assertSubmission(meta),
      await meta.parentSource.borrowGitObjects?.(preparation.execution),
    );
    this.#subtasks.assertSubmission(meta);
    const executionRoot = preparation.describeExecution();
    preparation.assertExecution(executionRoot);
    await this.#memories.recordAntibodyTask(taskId, meta.workspaceRoot, {
      version: 1,
      kind: "task",
    });
    preparation.execution.assertCurrent();
    if (this.#cancellation.revoked(taskId, taskSignal)) return;
    this.#subtasks.assertSubmission(meta);
    const childWorkspace = executionRoot.executionRoot;
    if (this.#cancellation.revoked(taskId, taskSignal)) return;
    this.#subtasks.assertSubmission(meta);
    this.#antRegistration.running(handle);
    if (this.#cancellation.revoked(taskId, taskSignal)) return;
    this.#subtasks.assertSubmission(meta);
    const worker = this.#newWorker(
      taskId,
      childWorkspace,
      taskSignal,
      antId,
      () => {
        if (meta.sessionRootTaskId === undefined) return "confirm";
        const mode = this.sessions.permissionModeForTask(meta.sessionRootTaskId);
        if (mode === undefined) throw new ConfigError("子任务所属会话已退出");
        return mode;
      },
      caste,
      preparation,
      meta.huntPlan,
    );
    if (this.#cancellation.revoked(taskId, taskSignal)) return;
    const childMemorySource = this.#subtasks.childMemorySource(meta, executionRoot);
    if (this.#mailbox !== undefined && antId !== undefined) {
      const path = this.#registry?.get(antId)?.agentPath;
      if (path !== undefined) {
        worker.attachMailbox(this.#mailbox, path);
        const parts: string[] = [];
        if (childMemorySource === undefined) parts.push(SCOUT_EXECUTION_GUIDANCE);
        if (opts.initialMessage !== undefined) parts.push(opts.initialMessage);
        if (parts.length > 0) {
          this.#mailbox.send("/queen", path, parts.join("\n"), "queue");
        }
      }
    }
    this.#reservedFiles.set(taskId, meta.files);
    let failure: unknown;
    let failed = false;
    try {
      if (this.#cancellation.revoked(taskId, taskSignal)) return;
      this.#subtasks.assertSubmission(meta);
      await this.#hunt.run(
        taskId,
        childWorkspace,
        worker,
        preparation,
        async (execution) => {
          const candidate = await this.#subtasks.prepareHandoff(
            taskId,
            meta,
            execution,
            executionRoot,
          );
          preparation.assertCandidate(candidate);
          await this.#subtasks.installHandoff(
            taskId,
            candidate,
            () => preparation.checkValidatedCandidate(candidate),
            async (parent) => {
              await this.#publication.publish(preparation, parent);
              this.#publication.assertDelivered(candidate);
            },
          );
        },
        this.#registry?.get(worker.id)?.agentPath,
        undefined,
        childMemorySource,
      );
    } catch (error) {
      failed = true;
      failure = error;
    }
    try {
      worker.readResources.assertSettled(worker);
      this.#taskHistory.assertSettled(taskId);
      if (!this.#cancellation.revoked(taskId, taskSignal))
        await this.#subtasks.finalize(
          taskId,
          meta,
          () => !this.#cancellation.revoked(taskId, taskSignal),
        );
    } catch (tail) {
      failure = failed ? scoutTaskFailure(failure, tail, "子执行及其收尾均未确认") : tail;
      this.#outcomeFailures.push(failure);
      failed = true;
    }
    if (failed) throw failure;
  }

  waitSubtasks(...args: Parameters<DelegateBridge["waitSubtasks"]>): Promise<SubtaskResult[]> {
    return this.#subtasks.waitSubtasks(...args).catch((error: unknown) => {
      this.#handleStorageFailure(error);
      throw error;
    });
  }

  /** 真围猎（侦察模式）：同步认领+异步跑。 */
  runHunt(taskId: string, workspaceRoot: string): void {
    void this.#hunt.start(taskId, workspaceRoot, (signal, begin) =>
      this.#rootDispatch.run(taskId, workspaceRoot, signal, "scout", begin),
    );
  }

  prepareHuntReuse(plan: HuntAcceptedTaskPlan, semanticRoot: string): Promise<void> {
    return this.#rootDispatch.prepareReuse(plan, semanticRoot, this.#workerConfig, () =>
      this.assertTaskAdmission(),
    );
  }
  /** 工蚁围猎：写入+审批。 */
  runWorkerHunt(
    taskId: string,
    workspaceRoot: string,
    newlySubmitted = false,
    acceptedPlan?: HuntAcceptedTaskPlan,
  ): void {
    if (acceptedPlan !== undefined) HuntAcceptedTaskPlan.assert(acceptedPlan);
    const input = acceptedPlan === undefined ? undefined : HuntAcceptedTaskPlan.reuse(acceptedPlan);
    void this.#hunt.start(taskId, workspaceRoot, async (signal, begin) => {
      let failure: unknown;
      let primaryFailed = false;
      try {
        if (newlySubmitted) this.budgetOwner.initialize(taskId);
        await this.#rootDispatch.run(taskId, workspaceRoot, signal, "worker", begin, acceptedPlan);
      } catch (error) {
        primaryFailed = true;
        failure = error;
        throw error;
      } finally {
        if (input !== undefined)
          try {
            await input.finish();
          } catch (close) {
            throw primaryFailed
              ? scoutTaskFailure(failure, close, "新任务执行与旧只读输入关闭均失败")
              : close;
          }
      }
    });
  }

  /** Accept durable cancellation now; terminal bookkeeping waits for physical owners. */
  cancelHunt(taskId: string, reason: string): Promise<{ ok: boolean; converged: boolean }> {
    return this.#cancellation.cancel(taskId, reason);
  }
}
