import { createHash } from "node:crypto";
import type { GitMetadataPolicy } from "@codant/core/sandbox";
import { resolve } from "node:path";
import { filesystemPathKey } from "@codant/core/platform";
import { ExecutionLease, HuntChecks, TurnEmitter } from "@codant/core/ant";
import type {
  TurnEventSink,
  WorkerAnt,
  WriteScopeRegistry,
  HuntRetainedTree,
  HuntColdArtifactInput,
  TaskChangeStore,
  HuntCheckerHostRegistration,
  HuntCheckerHost,
} from "@codant/core/ant";
import { BusError, BusStorageError, TERMINAL_STATUSES } from "@codant/core/bus";
import type { PheromoneBus, TaskPublicView } from "@codant/core/bus";
import { scoutTaskFailure } from "./scout-task-owner.js";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import type { ScoutSubtasks } from "./scout-subtasks.js";
import type { ScoutReview } from "./scout-review.js";
import type { ScoutMemory } from "./scout-memory.js";
import { appendScoutEvidence } from "./scout-evidence.js";
import type { ScoutTaskHistory } from "./scout-task-history.js";
import { ScoutArtifact } from "./scout-artifact.js";
import type { FrozenHuntCheckPlan } from "@codant/core/ant";
import type { ScoutBegin, ScoutPreparation, ScoutHuntCheckContext } from "./scout-preparation.js";
import type { ScoutLifecycleHooks } from "./scout-lifecycle-hooks.js";
import { ScoutTaskHooks } from "./scout-task-hooks.js";
import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import { summarizeScoutFailure } from "./scout-failure-detail.js";
import type { ProjectMemoryEvidence } from "@codant/core/memory";
import type { ChildProjectMemorySource } from "./scout-subtask-types.js";

/** Original execution authority and result consumption for the two roots and actual child. */
export class ScoutExecution {
  constructor(
    private readonly deps: {
      gitMetadataPolicy?: GitMetadataPolicy | undefined;
      bus: PheromoneBus;
      writeScope: WriteScopeRegistry;
      tasks: ScoutTaskOwner;
      subtasks: ScoutSubtasks;
      review: ScoutReview;
      memories: ScoutMemory;
      history: ScoutTaskHistory;
      lifecycle: ScoutLifecycleHooks;
      taskStorePath?: string;
      createTaskSink?: (taskId: string) => TurnEventSink;
      dataDir?: string;
      changes?: TaskChangeStore;
      onFatal: (error: unknown) => void;
    },
  ) {}

  start(
    taskId: string,
    workspaceRoot: string,
    setup: (signal: AbortSignal, begin: ScoutBegin) => Promise<unknown>,
  ): Promise<void> {
    return this.deps.tasks.start(taskId, async (signal) => {
      const original = this.deps.tasks.capture(taskId);
      let preparation: ScoutPreparation | undefined;
      let preparationSignal = signal;
      let result: unknown;
      try {
        result = await setup(signal, (agentId, combinedSignal) => {
          preparationSignal = combinedSignal;
          return (preparation = this.#begin(taskId, agentId, combinedSignal));
        });
      } catch (error) {
        if (preparation?.started) throw error;
        let failure = error;
        try {
          await preparation?.finishArtifact();
        } catch (tail) {
          failure = scoutTaskFailure(failure, tail, "准备及原工件关闭均未确认");
        }
        try {
          this.#startupFailed(taskId, workspaceRoot, original, failure);
        } catch (tail) {
          throw scoutTaskFailure(failure, tail, "启动失败及原事实/终态收束均未确认");
        }
        throw failure;
      }
      if (!preparation?.started) {
        let failure: unknown = new Error(
          preparationSignal.aborted ? "准备已中断，未开始执行" : "准备未完成，未开始执行",
        );
        try {
          await preparation?.finishArtifact();
        } catch (tail) {
          failure = scoutTaskFailure(failure, tail, "未执行准备与原工件关闭均未确认");
        }
        this.#startupFailed(taskId, workspaceRoot, original, failure);
      }
      return result;
    });
  }

  #begin(taskId: string, agentId: string, signal: AbortSignal): ScoutPreparation {
    const original = this.deps.tasks.capture(taskId);
    if (original === undefined || original.identity !== undefined)
      throw new Error("准备不能替换原任务执行身份");
    let worker: WorkerAnt | undefined;
    let artifact: ScoutArtifact | undefined;
    let checkContext: ScoutHuntCheckContext | undefined;
    let checks: HuntChecks | undefined;
    let checkerHostRegistration: HuntCheckerHostRegistration | undefined;
    let checksFreeze: Promise<FrozenHuntCheckPlan> | undefined;
    let frozenChecks: FrozenHuntCheckPlan | undefined;
    let checksClose: Promise<void> | undefined;
    let checkCloseObservation: Promise<void> | undefined;
    const checkPending = new Set<Promise<unknown>>();
    let predecessorInput: HuntColdArtifactInput | undefined;
    let predecessorPending: Promise<void> | undefined;
    let artifactPrepared = false;
    let started = false;
    const assertChecksSettled = (): void => {
      if (checkPending.size !== 0) throw new Error("原检查准备/关闭Promise仍未返回");
      checks?.assertPhysicalSettled();
      checkerHostRegistration?.assertClosed();
    };
    this.deps.tasks.bindResources(taskId, () => {
      this.deps.lifecycle.assertSettled(taskId);
      artifact?.assertSettled();
      predecessorInput?.assertPhysicalSettled();
      if (predecessorPending !== undefined) throw new Error("seed原accepted Promise尚未返回");
      assertChecksSettled();
      this.deps.subtasks.assertHandoffSettled(taskId);
      worker?.readResources.assertSettled(worker);
      worker?.imageFiles.assertSettled(worker);
      worker?.assertSandboxSettled();
      this.deps.history.assertSettled(taskId);
      const identity = original.identity;
      if (identity !== undefined) {
        const control = this.deps.bus.executionSnapshot(taskId).execution;
        const action = control?.activeAction;
        const receipt = control?.receipt;
        if (
          (action?.agentId === identity.agentId && action.generation === identity.generation) ||
          (receipt?.outcome === "unknown" &&
            receipt.agentId === identity.agentId &&
            receipt.generation === identity.generation)
        )
          throw new Error("原执行动作仍未确认，物理资源尚未收束");
      }
      this.deps.subtasks.assertDescendantsSettled(taskId);
    });
    const generation = this.deps.bus.claim(taskId, agentId).generation;
    this.deps.tasks.bindLease(taskId, { agentId, generation });
    this.deps.writeScope.bindGeneration(taskId, generation);
    const execution = new ExecutionLease({
      bus: this.deps.bus,
      taskId,
      agentId,
      generation,
      signal,
      onFatal: this.deps.onFatal,
    });
    if (!this.deps.tasks.holdExecution(taskId, execution))
      throw new Error("原执行租约缺少物理 owner");
    return {
      execution,
      get started() {
        return started;
      },

      get huntPlan() {
        if (checkContext === undefined) throw new Error("原Worker的宿主交付计划未登记");
        return checkContext.plan;
      },
      freezeChecks: () => {
        if (checksFreeze !== undefined) return checksFreeze;
        if (checkContext === undefined || worker === undefined || artifact === undefined)
          throw new Error("冻结检查缺同原Worker/工件/宿主配置");
        const context = checkContext,
          instance = worker,
          retained = artifact;
        const originalFreeze = (async () => {
          execution.assertFor(this.deps.bus, taskId, instance.id, generation);
          const config = await context.readConfig();
          execution.assertFor(this.deps.bus, taskId, instance.id, generation);
          if (
            worker !== instance ||
            artifact !== retained ||
            this.deps.tasks.capture(taskId) !== original
          )
            throw new Error("宿主配置读取期间原准备实体变化");
          const ids = context.plan.checkIds;
          if (ids.some((id) => !config.huntChecks?.some((check) => check.id === id)))
            throw new Error("可信用户配置缺所选检查，未启动checker代码准备");
          let checkerHost: HuntCheckerHost | undefined;
          if (context.plan.checkIds.length !== 0 && context.checkerHostSource !== undefined) {
            checkerHostRegistration = context.checkerHostSource.acquire({
              configSource: config.configSource,
              signal,
              assertCurrent: () =>
                execution.assertFor(this.deps.bus, taskId, instance.id, generation),
              progress: () => this.deps.tasks.settleResources(),
            });
            checkerHost = await checkerHostRegistration.ready;
            execution.assertFor(this.deps.bus, taskId, instance.id, generation);
            if (
              worker !== instance ||
              artifact !== retained ||
              this.deps.tasks.capture(taskId) !== original
            )
              throw new Error("checker来源准备期间原Worker/工件/任务发生变化");
          }
          checks = new HuntChecks({
            bus: this.deps.bus,
            artifact: retained.retained,
            execution,
            config,
            ...(checkerHost === undefined ? {} : { checkerHost }),
            checkIds: context.plan.checkIds,
            executionRoot: retained.describeExecution(),
            getMode: context.getMode,
            policy: context.policy,
            declaration: context.declaration,
            approvalHandler: context.approvalHandler,
            writeScope: this.deps.writeScope,
            ...(context.network === undefined ? {} : { network: context.network }),
            ...(context.sandbox === undefined ? {} : { sandbox: context.sandbox }),
            assertCandidate: (candidate) => retained.assertCandidate(candidate),
            assertCandidateCheck: (root) => retained.assertCandidateCheck(root),
            appendEvidence: (text) => appendScoutEvidence(this.deps.bus, taskId, text, execution),
            progress: () => this.deps.tasks.settleResources(),
          });
          const plan = await checks.freeze();
          frozenChecks = plan;
          return plan;
        })();
        checksFreeze = originalFreeze;
        checkPending.add(originalFreeze);
        const settled = (): void => {
          checkPending.delete(originalFreeze);
          this.deps.tasks.settleResources();
        };
        void originalFreeze
          .then(settled, settled)
          .catch((error: unknown) => this.deps.onFatal(error));
        return originalFreeze;
      },
      reviewCandidate: async (candidate) => {
        if (
          artifact === undefined ||
          worker === undefined ||
          checks === undefined ||
          frozenChecks === undefined
        )
          throw new Error("完整候选审查缺本次真实冻结检查issuer");
        await this.deps.review.review(
          taskId,
          artifact,
          candidate,
          worker,
          execution,
          generation,
          checks,
          frozenChecks,
        );
        await this.deps.review.checkValidatedCandidate(taskId, artifact, candidate);
      },
      checkValidatedCandidate: async (candidate) => {
        if (artifact === undefined) throw new Error("验证采用缺同原工件");
        await this.deps.review.checkValidatedCandidate(taskId, artifact, candidate);
      },
      checkCandidateRetained: async (candidate) => {
        if (artifact === undefined || this.deps.tasks.capture(taskId) !== original)
          throw new Error("交付后核验缺同原Task/工件issuer");
        await artifact.checkCandidateRetained(candidate);
      },
      assertHandoffResourcesSettled: () => {
        artifact?.assertHandoffSettled();
        assertChecksSettled();
      },
      publicationSource: () => {
        if (
          !artifactPrepared ||
          artifact === undefined ||
          checkContext === undefined ||
          frozenChecks === undefined ||
          worker === undefined ||
          checks === undefined
        )
          throw new Error("发布缺同原工件/Worker/真实冻结检查与实际宿主context");
        const currentArtifact = artifact,
          candidate = artifact.describeCandidate(),
          plan = frozenChecks,
          context = checkContext,
          instance = worker,
          originalChecks = checks;
        const assertOriginal = (): void => {
          execution.assertFor(this.deps.bus, taskId, agentId, generation);
          if (
            this.deps.tasks.capture(taskId) !== original ||
            artifact !== currentArtifact ||
            frozenChecks !== plan ||
            checkContext !== context ||
            worker !== instance ||
            checks !== originalChecks
          )
            throw new Error("发布原准备、检查或物理TaskOwner被替换");
          currentArtifact.assertValidatedCandidate(candidate);
        };
        const assertResources = (): void => {
          currentArtifact.assertHandoffSettled();
          originalChecks.assertPhysicalSettled();
          if (checkPending.size !== 0) throw new Error("发布仍有原检查准备或关闭Promise");
          instance.readResources.assertSettled(instance);
          instance.imageFiles.assertSettled(instance);
        };
        assertOriginal();
        return Object.freeze({
          artifact: currentArtifact,
          candidate,
          plan,
          context,
          assertOriginal,
          assertResources,
        });
      },
      finishChecks: () => {
        if (checkCloseObservation !== undefined) return checkCloseObservation;
        checksClose ??= Promise.resolve().then(async () => {
          if (checksFreeze !== undefined) await Promise.allSettled([checksFreeze]);
          await checks?.finish();
          checks?.assertPhysicalSettled();
          await checkerHostRegistration?.close();
          checkerHostRegistration?.assertClosed();
        });
        const originalClose = checksClose;
        checkPending.add(originalClose);
        const settled = (): void => {
          checkPending.delete(originalClose);
          this.deps.tasks.settleResources();
        };
        void originalClose
          .then(settled, settled)
          .catch((error: unknown) => this.deps.onFatal(error));
        checkCloseObservation = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("原检查关闭观察到期，原Promise/实体仍持有，勿重发任务")),
            2000,
          );
          void originalClose.then(
            () => {
              clearTimeout(timer);
              resolve();
            },
            (error: unknown) => {
              clearTimeout(timer);
              reject(error);
            },
          );
        });
        return checkCloseObservation;
      },

      prepareArtifact: async (
        semanticRoot,
        sourceExecutionRoot,
        assertSourceCurrent,
        parentGitObjects,
      ) => {
        if (artifact !== undefined || started || this.deps.tasks.capture(taskId) !== original)
          throw new Error("工件不能替换原准备实体");
        artifact = new ScoutArtifact({
          gitMetadataPolicy: this.deps.gitMetadataPolicy,
          ...(this.deps.changes === undefined ? {} : { changes: this.deps.changes }),
          bus: this.deps.bus,
          taskId,
          agentId,
          generation,
          execution,
          semanticRoot,
          sourceExecutionRoot,
          ...(assertSourceCurrent === undefined ? {} : { assertSourceCurrent }),
          ...(parentGitObjects === undefined ? {} : { parentGitObjects }),
          dataDir: this.deps.dataDir,
          candidateValidation: (currentArtifact, candidate) =>
            this.deps.review.assertValidatedCandidate(taskId, currentArtifact, candidate),
          progress: () => {
            this.deps.tasks.settleResources();
          },
        });
        this.deps.tasks.holdArtifact(taskId, execution, artifact);
        await artifact.prepare();
        artifactPrepared = true;
      },
      preparePredecessor: (input) => {
        if (
          !artifactPrepared ||
          artifact === undefined ||
          started ||
          predecessorInput !== undefined ||
          this.deps.tasks.capture(taskId) !== original
        )
          throw new Error("seed不能替换新Task原工件/资源或已消费Worker");
        execution.assertFor(this.deps.bus, taskId, agentId, generation);
        predecessorInput = input;
        const originalSeed = artifact.preparePredecessor(input);
        predecessorPending = originalSeed;
        const settled = (): void => {
          if (predecessorPending === originalSeed) predecessorPending = undefined;
          this.deps.tasks.settleResources();
        };
        void originalSeed
          .then(settled, settled)
          .catch((error: unknown) => this.deps.onFatal(error));
        return originalSeed;
      },
      finishArtifact: async () => {
        worker?.stopSandbox();
        await worker?.drainSandbox();
        await artifact?.finish();
      },
      captureResult: () => {
        if (!artifactPrepared || artifact === undefined) throw new Error("原成果缺同已准备工件");
        return artifact.captureResult();
      },
      prepareCandidate: () => {
        if (!artifactPrepared || artifact === undefined) throw new Error("原候选缺同已准备工件");
        return artifact.prepareCandidate();
      },
      assertCandidate: (candidate) => {
        if (
          !artifactPrepared ||
          artifact === undefined ||
          this.deps.tasks.capture(taskId) !== original
        )
          throw new Error("候选原owner已变化");
        artifact.assertCandidate(candidate);
      },
      describeExecution: () => {
        if (!artifactPrepared || artifact === undefined) throw new Error("原隔离执行根尚未完成");
        return artifact.describeExecution();
      },
      assertExecution: (root) => {
        if (
          !artifactPrepared ||
          artifact === undefined ||
          this.deps.tasks.capture(taskId) !== original
        )
          throw new Error("原隔离准备实体已变化");
        artifact.assertExecution(root);
        execution.assertFor(this.deps.bus, taskId, root.identity.agentId, root.identity.generation);
      },
      preflightExecutionNamespace: async (root) => {
        if (
          !artifactPrepared ||
          artifact === undefined ||
          this.deps.tasks.capture(taskId) !== original
        )
          throw new Error("原namespace准备实体已变化");
        const captured = artifact;
        const witness = await captured.preflightExecutionNamespace(root);
        if (artifact !== captured || this.deps.tasks.capture(taskId) !== original)
          throw new Error("原TaskRecord在namespace准入期间变化");
        captured.assertExecutionNamespace(witness);
        return witness;
      },
      assertExecutionNamespace: (witness) => {
        if (
          !artifactPrepared ||
          artifact === undefined ||
          this.deps.tasks.capture(taskId) !== original
        )
          throw new Error("原namespace任务/准备实体已变化");
        artifact.assertExecutionNamespace(witness);
      },
      invalidateExecutionNamespace: (root) => {
        if (artifact === undefined) throw new Error("namespace失效缺原工件holder");
        artifact.invalidateExecutionNamespace(root);
      },
      registerWorker: (instance, context) => {
        if (worker !== undefined || this.deps.tasks.capture(taskId) !== original)
          throw new Error("Worker 不能替换原准备资源或执行身份");
        worker = instance;
        if (!artifactPrepared || artifact === undefined)
          throw new Error("原工件准备未确认，不派发Worker");
        const root = artifact.describeExecution();
        artifact.assertExecution(root);
        instance.assertHuntExecutionRoot(root);
        execution.assertFor(this.deps.bus, taskId, instance.id, generation);
        if (context.plan instanceof HuntAcceptedTaskPlan)
          this.deps.tasks.bindHuntPlan(taskId, context.plan);
        checkContext = Object.freeze({
          ...context,
          plan: Object.freeze({
            deliverable: context.plan.deliverable,
            checkIds: Object.freeze([...context.plan.checkIds]),
          }),
        });
      },
      consumeWorker: (instance) => {
        if (started || worker !== instance || this.deps.tasks.capture(taskId) !== original)
          throw new Error("执行必须消费原准备 Worker 一次");
        execution.assertFor(this.deps.bus, taskId, instance.id, generation);
        started = true;
      },
    };
  }

  #pendingLeaf(taskId: string, original: ReturnType<ScoutTaskOwner["capture"]>): boolean {
    if (original === undefined || this.deps.tasks.capture(taskId) !== original) return false;
    const leaf = !this.deps.bus.state(taskId).tasks.some((task) => task.parentTaskId === taskId);
    const current = this.deps.bus.executionSnapshot(taskId);
    return (
      this.deps.tasks.capture(taskId) === original &&
      original.identity === undefined &&
      leaf &&
      current.status === "pending" &&
      current.lease === undefined &&
      current.execution?.activeAction === undefined &&
      current.execution?.blocked === undefined &&
      current.execution?.cancel === undefined
    );
  }

  #startupFailed(
    taskId: string,
    workspaceRoot: string,
    original: ReturnType<ScoutTaskOwner["capture"]>,
    error: unknown,
  ): void {
    if (original === undefined || this.deps.tasks.capture(taskId) !== original) return;
    if (error instanceof BusStorageError) {
      this.deps.tasks.holdStartupFailure(taskId, error);
      throw error;
    }
    try {
      if (original.identity === undefined && !this.#pendingLeaf(taskId, original)) return;
    } catch (authority) {
      const failure = scoutTaskFailure(error, authority, "原启动归属未确认");
      if (this.deps.tasks.capture(taskId) === original)
        this.deps.tasks.holdStartupFailure(taskId, failure);
      throw failure;
    }
    const receipt = this.deps.tasks.holdStartupFailure(taskId, error);
    const diagnostic = summarizeScoutFailure(error);
    try {
      const { task } = this.deps.bus.taskGet(taskId);
      appendScoutEvidence(
        this.deps.bus,
        taskId,
        JSON.stringify({
          version: 1,
          source: "task-startup-failure",
          taskId,
          rootTaskId: task.rootTaskId,
          workspaceRoot,
          ...(original.identity === undefined ? {} : original.identity),
          error: diagnostic.summary,
          errorTruncated: diagnostic.truncated,
        }),
      );
      appendScoutEvidence(
        this.deps.bus,
        taskId,
        [
          original.identity === undefined
            ? "启动失败，未开始执行；未取得执行租约。"
            : "准备失败，未开始执行；原执行租约及资源由原监督者持有。",
          `任务完整ID：${taskId}`,
          `原因预览：${diagnostic.summary.slice(0, 350)}`,
          this.deps.taskStorePath === undefined
            ? "宿主未提供任务库来源定位；完整启动事实由原总线持有。"
            : `完整启动事实：${this.deps.taskStorePath}，按原任务ID定位task-startup-failure；大记录保留scout-evidence-chunk来源。`,
          "原因诊断已脱敏并按节点、深度及字符预算保留；errorTruncated标明省略，请勿重发任务。",
        ].join("\n"),
      );
      receipt.factConfirmed = true;
      this.deps.tasks.deferFailure(taskId, () => {
        try {
          const identity = original.identity;
          const current = this.deps.bus.executionSnapshot(taskId);
          const owns =
            identity === undefined
              ? this.#pendingLeaf(taskId, original)
              : this.deps.tasks.capture(taskId) === original &&
                !TERMINAL_STATUSES.has(current.status) &&
                current.lease?.agentId === identity.agentId &&
                current.lease.generation === identity.generation &&
                current.execution?.cancel === undefined &&
                current.execution?.blocked === undefined &&
                current.execution?.activeAction === undefined;
          if (!owns) {
            receipt.terminal = "superseded";
            return;
          }
          if (identity === undefined)
            this.deps.bus.cancel(
              taskId,
              `启动失败，未开始执行：${diagnostic.summary.slice(0, 350)}`,
            );
          else {
            const cancellationTaken = (): boolean => {
              let id: string | undefined = taskId;
              let cancelled = false;
              const visited = new Set<string>();
              while (id !== undefined) {
                if (visited.has(id)) throw new Error("原启动取消祖先成环，不能确认接管");
                visited.add(id);
                const task: TaskPublicView = this.deps.bus.taskGet(id).task;
                cancelled ||= this.deps.bus.executionSnapshot(id).execution?.cancel !== undefined;
                id = task.parentTaskId;
              }
              const local = this.deps.bus.executionSnapshot(taskId);
              return (
                cancelled &&
                receipt.factConfirmed &&
                this.deps.tasks.capture(taskId) === original &&
                original.identity === identity &&
                !TERMINAL_STATUSES.has(local.status) &&
                local.lease?.agentId === identity.agentId &&
                local.lease.generation === identity.generation &&
                local.execution?.activeAction === undefined &&
                local.execution?.blocked === undefined &&
                local.execution?.receipt?.outcome !== "unknown"
              );
            };
            if (cancellationTaken()) {
              receipt.terminal = "superseded";
              return;
            }
            try {
              this.deps.bus.assertExecution(taskId, identity.agentId, identity.generation);
            } catch (authority) {
              if (authority instanceof BusStorageError) throw authority;
              let taken = false;
              try {
                taken =
                  authority instanceof BusError &&
                  authority.code === "invalidTaskState" &&
                  cancellationTaken();
              } catch (check) {
                throw scoutTaskFailure(authority, check, "原启动取消接管复核未确认");
              }
              if (!taken) throw authority;
              receipt.terminal = "superseded";
              return;
            }
            this.deps.bus.fail(taskId, identity.agentId, identity.generation, diagnostic.summary);
          }
          receipt.terminal = "confirmed";
        } catch (terminal) {
          receipt.failure = scoutTaskFailure(error, terminal, "原未启动任务终态提交未确认");
          throw receipt.failure;
        }
      });
    } catch (storage) {
      receipt.failure = scoutTaskFailure(error, storage, "原启动事实或终态登记未确认");
      throw receipt.failure;
    }
  }

  async run(
    taskId: string,
    workspaceRoot: string,
    worker: WorkerAnt,
    preparation: ScoutPreparation,
    beforeComplete?: (execution: ExecutionLease) => Promise<void>,
    mailboxPath?: string,
    projectMemoryEvidence?: ProjectMemoryEvidence,
    childProjectMemorySource?: ChildProjectMemorySource,
  ): Promise<void> {
    const owned = preparation.execution;
    const executionRoot = preparation.describeExecution();
    preparation.assertExecution(executionRoot);
    if (
      filesystemPathKey(resolve(workspaceRoot)) !==
      filesystemPathKey(resolve(executionRoot.executionRoot))
    )
      throw new Error("真实执行调用未消费同原隔离执行根");
    preparation.consumeWorker(worker);
    const signal = owned.signal;
    const generation = this.deps.tasks.capture(taskId)?.identity?.generation;
    let lifecycle: ScoutTaskHooks | undefined;
    let releaseHandoff: (() => void) | undefined;
    let exhaustedMemory:
      { readonly error: Error; readonly evidence: ProjectMemoryEvidence } | undefined;
    try {
      if (generation === undefined) throw new Error("原准备执行世代未确认");
      const frozenPlan = await preparation.freezeChecks();
      owned.assertCurrent();
      const history = this.deps.history.begin(
        taskId,
        executionRoot.semanticRoot,
        owned,
        worker.id,
        generation,
        mailboxPath,
        projectMemoryEvidence,
        childProjectMemorySource,
      );
      const sink = this.deps.createTaskSink?.(taskId);
      const emitter = TurnEmitter.forTask(taskId, generation, worker.id, sink);
      lifecycle = new ScoutTaskHooks({
        bus: this.deps.bus,
        lifecycle: this.deps.lifecycle,
        history: this.deps.history,
        taskId,
        worker,
        execution: owned,
        generation,
      });
      const result = await lifecycle.run(history, emitter);
      if (result.kind === "exhausted") {
        const error = new Error(result.reason);
        if (history.projectMemoryEvidence !== undefined)
          exhaustedMemory = { error, evidence: history.projectMemoryEvidence };
        throw error;
      }
      if (result.reply.trim().length === 0) throw new Error("执行返回空回答，未形成任务结果");
      const taskPlan = preparation.huntPlan;
      const hasHuntParent =
        taskPlan.deliverable === "workspace" &&
        executionRoot.identity.parentTaskId !== null &&
        this.deps.subtasks.meta.get(taskId)?.parentSource.kind === "hunt";
      if (hasHuntParent)
        if (!(await this.deps.subtasks.completionGate(taskId, () => owned.assertCurrent())))
          throw new Error("子任务完成门未满足，未提交任务成功");
      await preparation.captureResult();
      if (hasHuntParent)
        releaseHandoff = await this.deps.subtasks.acquireHandoff(
          taskId,
          executionRoot,
          owned,
          preparation.assertHandoffResourcesSettled,
        );
      const candidate = await preparation.prepareCandidate();
      preparation.assertCandidate(candidate);
      if (candidate.status !== "clean" || !candidate.complete)
        throw new Error("完整三方候选有真实冲突/失败；原stage/graph保留，未获准交接");

      if (taskPlan.deliverable === "answer") {
        const activity = owned.activity;
        const rows = (tree: HuntRetainedTree): string =>
          JSON.stringify(
            tree.entries
              .map((entry) =>
                JSON.stringify([
                  entry.path,
                  entry.type,
                  String(BigInt(entry.mode) & 0o777n),
                  entry.comparisonSHA256,
                ]),
              )
              .sort(),
          );
        if (
          activity.approvalDenied ||
          activity.effects.length !== 0 ||
          activity.failedEffects !== 0 ||
          activity.unknownEffects !== 0 ||
          activity.unclassifiedCalls !== 0 ||
          candidate.changedPaths.length !== 0 ||
          rows(candidate.base) !== rows(candidate.theirs)
        )
          throw new Error("回答计划存在副作用、未知活动或实际改码，保留成果但不能降级为纯回答交付");
        await candidate.check();
        owned.assertCurrent();
        if (frozenPlan.checks.length !== 0) await preparation.reviewCandidate(candidate);
      } else {
        await preparation.reviewCandidate(candidate);
      }
      if (
        !hasHuntParent &&
        !(await this.deps.subtasks.completionGate(taskId, () => owned.assertCurrent()))
      )
        throw new Error("子任务完成门未满足，未提交任务成功");
      if (taskPlan.deliverable === "workspace" || frozenPlan.checks.length !== 0)
        await preparation.checkValidatedCandidate(candidate);
      else await candidate.check();
      owned.assertCurrent();
      if (taskPlan.deliverable === "workspace") {
        if (beforeComplete === undefined)
          throw new Error(
            "完整候选已审查验证；本次根/子集成处理者未接通，成果保留，不能声明已交付",
          );
        await beforeComplete(owned);
        owned.assertCurrent();
        if (candidate.identity.parentTaskId !== null)
          this.deps.subtasks.assertHandoffDelivered(taskId, candidate);
        // The actual installer and original handoff owner confirm the delivered target.
        // Original pre-install source versions remain audit evidence; do not compare them to a legitimately installed target.
        await preparation.checkCandidateRetained(candidate);
      }
      owned.assertCurrent();
      const answerSHA256 =
        childProjectMemorySource !== undefined && taskPlan.deliverable === "answer"
          ? createHash("sha256").update(result.reply).digest("hex")
          : undefined;
      appendScoutEvidence(
        this.deps.bus,
        taskId,
        JSON.stringify({
          version: 1,
          source: "hunt-delivery-confirmed",
          taskId,
          rootTaskId: executionRoot.identity.rootTaskId,
          parentTaskId: executionRoot.identity.parentTaskId,
          artifactId: candidate.artifactId,
          agentId: worker.id,
          generation,
          deliverable: taskPlan.deliverable,
          candidateSHA256: candidate.sha256,
          checkPlanSHA256: frozenPlan.sha256,
          ...(answerSHA256 === undefined ? {} : { answerSHA256 }),
          validation:
            taskPlan.deliverable === "answer" && frozenPlan.checks.length === 0
              ? "actual-safe-answer"
              : "actual-candidate-review-and-host-checks",
          activity: owned.activity,
        }),
        owned,
      );
      await preparation.finishChecks();
      await preparation.finishArtifact();
      this.deps.tasks.assertResources(taskId);
      owned.assertCurrent();
      this.deps.bus.complete(
        taskId,
        worker.id,
        generation,
        JSON.stringify({
          source: "hunt-delivery-confirmed",
          artifactId: candidate.artifactId,
          candidateSHA256: candidate.sha256,
          checkPlanSHA256: frozenPlan.sha256,
          deliverable: taskPlan.deliverable,
          ...(answerSHA256 === undefined ? {} : { answerSHA256 }),
        }),
      );
      if (executionRoot.identity.parentTaskId !== null)
        this.deps.subtasks.rememberCompletedAnswer(taskId, generation, result.reply);
      await this.deps.memories.scheduleTaskMemory(taskId, executionRoot.semanticRoot);
    } catch (error) {
      await ScoutTaskHooks.finishFailure(
        this.deps,
        {
          taskId,
          worker,
          preparation,
          owned,
          generation,
          executionRoot,
          signal,
          ...(exhaustedMemory !== undefined && exhaustedMemory.error === error
            ? { exhaustedMemoryEvidence: exhaustedMemory.evidence }
            : {}),
        },
        error,
        lifecycle,
      );
    } finally {
      releaseHandoff?.();
      lifecycle?.releaseIfSettled();
    }
  }
}
