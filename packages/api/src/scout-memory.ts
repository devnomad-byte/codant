import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { lstat } from "node:fs/promises";

import type { AntRegistry } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { BusStorageError } from "@codant/core/bus";
import type {
  JobQueue,
  MemoryStore,
  MemoryProcessor,
  MemoryAntibodyFailure,
  MemorySchedulerNotice,
  MemoryNurseCapacity,
  TickReport,
  MemoryTaskCapture,
  MemoryHistorySource,
} from "@codant/core/memory";
import {
  MemoryPipeline,
  MemoryScheduler,
  MEMORY_JOB_KIND,
  MemoryAntibodyBindingError,
  memoryAntibodyWatermark,
  memoryTaskCaptureSchema,
} from "@codant/core/memory";
import type { ModelClient } from "@codant/core/model";
import type { HuntArtifactInventory } from "./hunt-artifact-inventory.js";
import { scoutChildMemoryVerifier } from "./scout-memory-child.js";
import type { VerifyChildMemorySource } from "@codant/core/memory";

export interface MemoryDegradedNotice {
  readonly reason:
    | MemorySchedulerNotice["reason"]
    | "queue_unavailable"
    | "sweep_failed"
    | "task_source_unavailable"
    | "task_source_unclassified";
  readonly message: string;
  readonly cause?: unknown;
  readonly report?: TickReport;
  readonly capacity?: MemoryNurseCapacity;
  readonly failure?: MemorySchedulerNotice["failure"];
}
export class ScoutMemory {
  readonly #shutdown = new AbortController();
  #closed = false;
  #draining: Promise<void> | undefined;
  readonly #jobs = new Set<Promise<void>>();
  #settingsTail: Promise<void> = Promise.resolve();
  readonly #errors: unknown[] = [];
  #failure: BusStorageError | undefined;
  readonly #onFatal: ((error: BusStorageError) => void) | undefined;
  readonly #onDegraded: ((notice: MemoryDegradedNotice) => void) | undefined;
  readonly #bus: PheromoneBus;
  readonly #registry: AntRegistry | undefined;
  readonly #memory: MemoryStore | undefined;
  readonly #modelClient: ModelClient;
  /** DDD19 D 组：jobs 队列（可恢复调度）。 */
  readonly #jobQueue: JobQueue | undefined;
  #schedulerInstance: MemoryScheduler | undefined;
  readonly #pipeline: MemoryPipeline | undefined;
  readonly #verifyChild: VerifyChildMemorySource | undefined;

  constructor(deps: {
    bus: PheromoneBus;
    modelClient: ModelClient;
    registry?: AntRegistry;
    memory?: MemoryStore;
    jobQueue?: JobQueue;
    artifactInventory?: HuntArtifactInventory;
    extractModelAlias?: string;
    onFatal?: (error: BusStorageError) => void;
    onDegraded?: (notice: MemoryDegradedNotice) => void;
  }) {
    this.#onFatal = deps.onFatal;
    this.#onDegraded = deps.onDegraded;
    this.#bus = deps.bus;
    this.#registry = deps.registry;
    this.#jobQueue = deps.jobQueue;
    this.#memory = deps.memory;
    this.#modelClient = deps.modelClient;
    if (deps.artifactInventory !== undefined && deps.memory !== undefined) {
      this.#verifyChild = scoutChildMemoryVerifier(
        deps.bus,
        deps.artifactInventory,
        join(resolve(deps.memory.root, ".."), "task-history"),
      );
    }
    this.#pipeline =
      deps.memory !== undefined && deps.modelClient !== undefined
        ? new MemoryPipeline({
            store: deps.memory,
            modelClient: deps.modelClient,
            signal: this.#shutdown.signal,
            ...(deps.extractModelAlias !== undefined
              ? { extractModelAlias: deps.extractModelAlias }
              : {}),
          })
        : undefined;
  }

  /** Confirm the original arc's durable queue acceptance; model work belongs to the owned sweep. */
  onCompacted(_summary: string, workspaceRoot: string, sourcePath?: string): Promise<void> {
    if (this.#pipeline === undefined || this.#memory === undefined) return Promise.resolve();
    if (this.#closed) return Promise.reject(this.#shutdown.signal.reason);
    const sessionsDir = join(resolve(this.#memory.root, ".."), "sessions");
    return this.#own(async () => {
      if (
        sourcePath === undefined ||
        !isAbsolute(sourcePath) ||
        sourcePath.includes("\0") ||
        resolve(dirname(sourcePath)) !== sessionsDir
      )
        throw new Error("压缩原始快照来源无效，记忆整理未受理");
      const source = await lstat(sourcePath);
      this.#shutdown.signal.throwIfAborted();
      if (!this.#memory?.writeEnabled) throw new Error("记忆写入已关闭，未受理");
      if (!source.isFile()) throw new Error("压缩原始快照必须为普通文件，记忆整理未受理");
      this.#requireQueue();
      this.#scheduler().enqueueExit(basename(sourcePath), workspaceRoot);
      void this.sweepMemories(sessionsDir, false).catch(() => undefined);
    });
  }

  /** ACK only a confirmed immutable project binding; an optional disabled feature accepts nothing. */
  recordAntibodyTask(
    taskId: string,
    workspaceRoot: string,
    historySource?: MemoryHistorySource,
  ): Promise<boolean> {
    if (this.#pipeline === undefined || this.#memory === undefined) return Promise.resolve(false);
    if (this.#closed) return Promise.reject(this.#shutdown.signal.reason);
    let accepted = false;
    return this.#own(async () => {
      this.#requireQueue().registerAntibodyTask(taskId, workspaceRoot, historySource);
      accepted = true;
    }).then(() => accepted);
  }

  /** Shared by the actual child and two existing library setup paths before any Worker/worktree. */
  async prepareAntibodyTask(
    taskId: string,
    workspaceRoot: string,
    canContinue: () => boolean,
  ): Promise<boolean> {
    try {
      await this.recordAntibodyTask(taskId, workspaceRoot);
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      if (this.#closed || !canContinue()) return false;
      const before = this.#bus.executionSnapshot(taskId);
      if (
        before.status !== "pending" ||
        before.lease !== undefined ||
        before.execution?.activeAction !== undefined ||
        before.execution?.blocked !== undefined ||
        before.execution?.cancel !== undefined
      )
        return false;
      this.#bus.appendEvidence(taskId, ("抗体触发未持久确认：" + String(error)).slice(0, 1000));
      if (error instanceof MemoryAntibodyBindingError) {
        if (!canContinue()) return false;
        const leaf = !this.#bus.state(taskId).tasks.some((task) => task.parentTaskId === taskId);
        const current = this.#bus.executionSnapshot(taskId);
        if (
          canContinue() &&
          leaf &&
          current.status === "pending" &&
          current.lease === undefined &&
          current.execution?.activeAction === undefined &&
          current.execution?.blocked === undefined &&
          current.execution?.cancel === undefined
        )
          this.#bus.cancel(
            taskId,
            ("抗体任务来源冲突，未开始执行：" + String(error)).slice(0, 1000),
          );
        return false;
      }
    }
    return !this.#closed && canContinue();
  }

  #failedTask(taskId: string, workspaceRoot: string): MemoryAntibodyFailure | undefined {
    this.#shutdown.signal.throwIfAborted();
    if (this.#jobQueue?.antibodyWorkspace(taskId) !== workspaceRoot)
      throw new MemoryAntibodyBindingError();
    try {
      const { task } = this.#bus.taskGet(taskId);
      return task.status === "failed" &&
        task.failure !== undefined &&
        task.failure.trim().length > 0
        ? Object.freeze({ title: task.title, failure: task.failure })
        : undefined;
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      return undefined; // Reclaimed source: accepted after-facts may still be confirmed by Pipeline.
    }
  }

  async #failedTaskScope(
    taskId: string,
    workspaceRoot: string,
    failure: MemoryAntibodyFailure,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const pipeline = this.#pipeline;
    const memory = this.#memory;
    if (pipeline === undefined || memory === undefined) return undefined;
    if (this.#requireQueue().antibodyBinding(taskId)?.historySource?.kind !== "task")
      return undefined;
    const capture = this.#taskCapture(taskId, workspaceRoot);
    if (
      capture?.status !== "failed" ||
      capture.rootTaskId !== taskId ||
      capture.title !== failure.title ||
      capture.failure !== failure.failure
    )
      return undefined;
    const generation = this.#bus.failedTaskGeneration(taskId);
    if (generation === undefined) return undefined;
    const scope = await pipeline.taskFailureScope(
      join(resolve(memory.root, ".."), "task-history"),
      { ...capture, generation },
      signal,
    );
    if (
      scope === undefined ||
      this.#bus.failedTaskGeneration(taskId) !== generation ||
      JSON.stringify(this.#taskCapture(taskId, workspaceRoot)) !== JSON.stringify(capture)
    )
      return undefined;
    return scope;
  }

  async #discoverAntibodies(): Promise<void> {
    const queue = this.#requireQueue();
    for (const task of queue.listAntibodyTasks()) {
      this.#shutdown.signal.throwIfAborted();
      if (!this.#memory?.writeEnabled) throw new Error("记忆写入已关闭，未发现抗体作业");
      const failure = this.#failedTask(task.taskId, task.workspaceRoot);
      if (failure !== undefined)
        this.#scheduler().enqueueAntibody({
          version: 1,
          ...task,
          watermark: memoryAntibodyWatermark(failure),
        });
      try {
        await this.#enqueueTask(task.taskId, task.workspaceRoot);
      } catch (error) {
        if (error instanceof BusStorageError || this.#shutdown.signal.aborted) throw error;
        this.#degraded({
          reason: "task_source_unavailable",
          message: `任务 ${task.taskId} 的原轨迹尚未受理记忆；保留来源待核查。`,
          cause: error,
        });
      }
      queue.rotateAntibodyTask(task.taskId, task.workspaceRoot);
    }
  }

  #own(operation: () => Promise<unknown>, waitForSettings = true): Promise<void> {
    const boundary = this.#settingsTail;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const owned = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    this.#jobs.add(owned);
    void owned.then(
      () => {
        this.#jobs.delete(owned);
      },
      (error: unknown) => {
        try {
          this.#record(error);
        } finally {
          this.#jobs.delete(owned);
        }
      },
    );
    try {
      const start = async (): Promise<void> => {
        if (waitForSettings) {
          await boundary;
          this.#shutdown.signal.throwIfAborted();
          if (!this.#memory?.writeEnabled) return;
        }
        await operation();
      };
      void start().then(() => resolve(), reject);
    } catch (error) {
      reject(error);
    }
    return owned;
  }

  #record(error: unknown): void {
    if (
      !(error instanceof BusStorageError) &&
      this.#shutdown.signal.aborted &&
      error === this.#shutdown.signal.reason
    )
      return;
    if (this.#errors.length < 32 && !this.#errors.includes(error)) this.#errors.push(error);
    if (!(error instanceof BusStorageError) || this.#failure) return;
    this.#failure = error;
    this.stop();
    try {
      this.#onFatal?.(error);
    } catch (failure) {
      if (this.#errors.length < 32) this.#errors.push(failure);
    }
  }

  #degraded(notice: MemoryDegradedNotice): void {
    if (notice.cause !== undefined) this.#record(notice.cause);
    try {
      this.#onDegraded?.(notice);
    } catch (error) {
      this.#record(error);
    }
  }

  #requireQueue(): JobQueue {
    const queue = this.#jobQueue;
    if (queue !== undefined) return queue;
    const error = new Error("记忆持久整理队列不可用，未派发模型；请恢复原存储队列后检查。");
    this.#degraded({ reason: "queue_unavailable", message: error.message, cause: error });
    throw error;
  }

  get lastReport(): TickReport | undefined {
    return this.#schedulerInstance?.lastReport;
  }
  get hasActiveWork(): boolean {
    return (
      this.#jobs.size > 0 ||
      this.#schedulerInstance?.hasResources === true ||
      this.#pipeline?.hasActiveWork === true
    );
  }

  /** The default owner calls this after both scout and the original model client drain. */
  async settleShutdownUnsent(
    modelClient: ModelClient,
    stillNormal: () => boolean,
  ): Promise<boolean> {
    if (
      modelClient !== this.#modelClient ||
      !this.#closed ||
      !this.#shutdown.signal.aborted ||
      this.#draining === undefined ||
      this.#failure
    )
      return false;
    await this.#draining;
    if (this.hasActiveWork) return false;
    return (
      (await this.#schedulerInstance?.settleShutdownUnsent(
        (accounting, signal) => modelClient.confirmsShutdownUnsent(accounting, signal),
        stillNormal,
      )) ?? false
    );
  }

  drain(): Promise<void> {
    if (this.#draining) return this.#draining;
    this.stop();
    const pending = Promise.resolve().then(async () => {
      while (this.#jobs.size > 0) await Promise.allSettled([...this.#jobs]);
      const cleanupErrors: unknown[] = [];
      try {
        if (this.#schedulerInstance !== undefined) await this.#schedulerInstance.drain();
        else {
          await this.#pipeline?.drain();
          await this.#memory?.drain();
        }
      } catch (error) {
        this.#record(error);
        cleanupErrors.push(error);
      }
      if (this.hasActiveWork) cleanupErrors.push(new Error("原记忆资源尚未排空，保留原owner。"));
      if (cleanupErrors.length > 0 || this.#failure) {
        const errors = [...this.#errors];
        for (const error of cleanupErrors) if (!errors.includes(error)) errors.push(error);
        if (this.#failure && !errors.includes(this.#failure)) errors.unshift(this.#failure);
        throw new AggregateError(
          errors,
          "Memory drain failed",
          this.#failure ? { cause: this.#failure } : undefined,
        );
      }
    });
    this.#draining = pending;
    void pending.then(
      () => undefined,
      () => {
        if (this.#draining === pending) this.#draining = undefined;
      },
    );
    return pending;
  }
  /** DDD12：记忆命令面（connection 层调用）。 */
  get memory(): MemoryStore | undefined {
    return this.#memory;
  }

  /** Preserve accepted automatic writes, then publish persisted global preferences. */
  setEnabled(write?: boolean, read?: boolean): Promise<void> {
    const store = this.#memory;
    if (this.#closed || store === undefined)
      return Promise.reject(new Error("Memory is unavailable or stopped"));
    const previous = this.#settingsTail;
    const accepted = write === undefined ? [] : [...this.#jobs];
    let resumed = false;
    const pending = this.#own(async () => {
      await previous;
      await Promise.allSettled(accepted);
      this.#shutdown.signal.throwIfAborted();
      const wasEnabled = store.writeEnabled;
      await store.setEnabled(write, read);
      resumed = write === true && !wasEnabled && store.writeEnabled;
    }, false);
    this.#settingsTail = pending.then(
      () => undefined,
      () => undefined,
    );
    void pending.then(
      () => {
        if (!resumed || this.#closed) return;
        const sessionsDir = join(resolve(store.root, ".."), "sessions");
        void this.sweepMemories(sessionsDir, false).catch(() => undefined);
      },
      () => undefined,
    );
    return pending;
  }

  /** DDD13 D3：睡眠整理入口（周期调度与会话退出钩子共用）。 */
  async sweepMemories(sessionsDir: string, pruneUsage = true): Promise<void> {
    const pipeline = this.#pipeline;
    if (this.#closed || this.#memory === undefined || pipeline === undefined) return;
    try {
      await this.#own(() => {
        this.#requireQueue();
        return this.#scheduler().tick(sessionsDir, pruneUsage);
      });
    } catch (error) {
      if (!(error instanceof BusStorageError) && !this.#shutdown.signal.aborted)
        this.#degraded({
          reason: "sweep_failed",
          message: "本次记忆整理未完成；保留原来源与作业记录，请检查记忆状态。",
          cause: error,
        });
      throw error;
    }
  }

  #scheduler(): MemoryScheduler {
    if (this.#schedulerInstance !== undefined) return this.#schedulerInstance;
    const pipeline = this.#pipeline as MemoryPipeline;
    const processor: MemoryProcessor = {
      processOne: (...args) => pipeline.processOne(...args),
      runForSession: (...args) => pipeline.runForSession(...args),
      listPending: async (sessionsDir) => {
        await this.#discoverAntibodies();
        return pipeline.listPending(sessionsDir);
      },
      runTask: (source, job) =>
        pipeline.runForTask(
          join(resolve((this.#memory as MemoryStore).root, ".."), "task-history"),
          source,
          job,
          this.#verifyChild,
        ),
      drain: () => pipeline.drain(),
      runAntibody: (source, job) =>
        pipeline.runAntibody(
          source.taskId,
          source.workspaceRoot,
          async () => this.#failedTask(source.taskId, source.workspaceRoot),
          job,
          (failure) =>
            this.#failedTaskScope(source.taskId, source.workspaceRoot, failure, job.signal),
        ),
    };
    this.#schedulerInstance = new MemoryScheduler({
      queue: this.#requireQueue(),
      processor,
      store: this.#memory as MemoryStore,
      signal: this.#shutdown.signal,
      onDegraded: (notice) => this.#degraded(notice),
      onRetryReady: (sessionsDir) => {
        if (!this.#closed) void this.sweepMemories(sessionsDir, false).catch(() => undefined);
      },
      onBatchReady: (_sessionsDir, run) =>
        this.#closed ? Promise.resolve() : this.#own(async () => await run()),
      onRetryScheduleFailure: (cause) =>
        this.#degraded({
          reason: "sweep_failed",
          message: "本次记忆整理结果已保留，重试唤醒未安排；将等待周期或后续任务。",
          cause,
        }),
      onBatchScheduleFailure: (cause) =>
        this.#degraded({
          reason: "sweep_failed",
          message: "本次记忆整理结果已保留，续批唤醒未安排；将等待周期或后续任务。",
          cause,
        }),
      // DDD24 B：保育蚁登记（registry 与蚁后/会话同一个——面板五蚁种可见）
      ...(() => {
        const registry = this.#registry;
        if (registry === undefined) return {};
        return {
          registry: {
            register: (caste: string) => registry.register(caste),
            setStatus: (id: string, status: string) =>
              registry.setStatus(id as never, status as never),
            setDetail: (id: string, detail: string) => registry.setDetail(id, detail),
            unregister: (id: string, reason?: string) => registry.unregister(id, reason),
            capacityOf: (caste: string) => registry.capacityOf(caste),
          },
        };
      })(),
    });
    return this.#schedulerInstance;
  }

  /** DDD12: persist an exited source before ACK, then own background processing. */
  scheduleConsolidation(sessionId: string, workspaceRoot: string): Promise<void> {
    if (this.#pipeline === undefined || this.#memory === undefined) return Promise.resolve();
    if (this.#closed) return Promise.reject(this.#shutdown.signal.reason);
    const sessionsDir = join(resolve(this.#memory.root, ".."), "sessions");
    return this.#own(async () => {
      this.#requireQueue();
      this.#scheduler().enqueueExit(`${sessionId}.jsonl`, workspaceRoot);
      void this.sweepMemories(sessionsDir, false).catch(() => undefined);
    });
  }

  /** Exec recovery must not assign an unowned legacy prefix to the current project. */
  scheduleExecConsolidation(sessionId: string, workspaceRoot: string): Promise<void> {
    const pipeline = this.#pipeline,
      memory = this.#memory;
    if (pipeline === undefined || memory === undefined) return Promise.resolve();
    if (this.#closed) return Promise.reject(this.#shutdown.signal.reason);
    const sessionsDir = join(resolve(memory.root, ".."), "sessions");
    const name = `${sessionId}.jsonl`;
    return this.#own(async () => {
      const watermark = await pipeline.sessionGeneration(join(sessionsDir, name), workspaceRoot);
      this.#shutdown.signal.throwIfAborted();
      if (watermark === undefined) return;
      const queue = this.#requireQueue(),
        key = JSON.stringify({ version: 1, name, watermark });
      queue.enqueue(MEMORY_JOB_KIND, key);
      const status = queue.status(MEMORY_JOB_KIND, key);
      if (
        status !== "pending" &&
        status !== "running" &&
        !(status === "done" && memory.hasProcessed(name, watermark))
      )
        throw new Error("本代次记忆受理或结算未确认，保留原队列状态。");
      if (status !== "done") void this.sweepMemories(sessionsDir, false).catch(() => undefined);
    });
  }

  #taskCapture(taskId: string, workspaceRoot: string): MemoryTaskCapture | undefined {
    this.#shutdown.signal.throwIfAborted();
    if (this.#requireQueue().antibodyWorkspace(taskId) !== workspaceRoot)
      throw new MemoryAntibodyBindingError();
    let task;
    try {
      task = this.#bus.taskGet(taskId).task;
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      return undefined;
    }
    const current = this.#bus.executionSnapshot(taskId);
    if (
      (task.status !== "completed" && task.status !== "failed") ||
      current.lease !== undefined ||
      current.execution?.activeAction !== undefined ||
      current.execution?.blocked !== undefined ||
      current.execution?.cancel !== undefined ||
      current.execution?.receipt?.outcome === "unknown"
    )
      return undefined;
    return {
      version: 1,
      taskId,
      rootTaskId: task.rootTaskId,
      workspaceRoot,
      status: task.status,
      title: task.title,
      ...(task.failure === undefined ? {} : { failure: task.failure }),
    };
  }

  async #enqueueTask(taskId: string, workspaceRoot: string): Promise<boolean> {
    const pipeline = this.#pipeline,
      memory = this.#memory;
    if (pipeline === undefined || memory === undefined || !memory.writeEnabled) return false;
    const queue = this.#requireQueue(),
      binding = queue.antibodyBinding(taskId);
    if (binding?.workspaceRoot !== workspaceRoot) throw new MemoryAntibodyBindingError();
    if (binding.historySource?.kind === "session") return false;
    if (binding.historySource === undefined) {
      let submission;
      try {
        submission = this.#bus.sessionSubmissionForTask(taskId);
      } catch (error) {
        if (error instanceof BusStorageError) throw error;
      }
      if (submission !== undefined) {
        queue.registerAntibodyTask(taskId, workspaceRoot, {
          version: 1,
          kind: "session",
          sessionId: submission.sessionId,
        });
        return false;
      }
    }
    const candidate = this.#taskCapture(taskId, workspaceRoot);
    if (candidate === undefined) return false;
    const capture = memoryTaskCaptureSchema.parse(candidate);
    const directory = join(resolve(memory.root, ".."), "task-history");
    if (binding.historySource === undefined) {
      try {
        await lstat(join(directory, capture.taskId + ".jsonl"));
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          this.#degraded({
            reason: "task_source_unclassified",
            message: `任务 ${capture.taskId} 的历史来源未分类、未受理；原绑定保留等待确证。`,
          });
          return false;
        }
        throw error;
      }
    }
    const source = await pipeline.taskSource(directory, capture);
    this.#shutdown.signal.throwIfAborted();
    if (
      !memory.writeEnabled ||
      JSON.stringify(this.#taskCapture(taskId, workspaceRoot)) !== JSON.stringify(capture)
    )
      throw new Error("Task记忆读取期间终态或写入设置变化，未受理");
    queue.registerAntibodyTask(taskId, workspaceRoot, { version: 1, kind: "task" });
    this.#scheduler().enqueueTask(source);
    return true;
  }

  /** Optional post-terminal work cannot turn an already completed Task into a failure. */
  async scheduleTaskMemory(taskId: string, workspaceRoot: string): Promise<void> {
    if (this.#closed || this.#pipeline === undefined || this.#memory === undefined) return;
    const sessionsDir = join(resolve(this.#memory.root, ".."), "sessions");
    try {
      await this.#own(async () => {
        if (!(await this.#enqueueTask(taskId, resolve(workspaceRoot)))) return;
        this.#bus.appendEvidence(
          taskId,
          "Task原始轨迹记忆整理已持久受理；整理结果不代表任务新增验收。",
        );
        void this.sweepMemories(sessionsDir, false).catch(() => undefined);
      });
    } catch (error) {
      this.#degraded({
        reason: "task_source_unavailable",
        message: `任务 ${taskId} 的记忆整理未受理；任务终态与原始轨迹保留，周期发现将复核。`,
        cause: error,
      });
    }
  }

  async extractAntibodyOnFailure(taskId: string, workspaceRoot: string): Promise<void> {
    const memory = this.#memory;
    if (this.#closed || this.#pipeline === undefined || memory === undefined) return;
    const sessionsDir = join(resolve(memory.root, ".."), "sessions");
    if (!(await this.recordAntibodyTask(taskId, workspaceRoot))) return;
    await this.#own(async () => {
      const failure = this.#failedTask(taskId, resolve(workspaceRoot));
      if (failure === undefined) return;
      this.#scheduler().enqueueAntibody({
        version: 1,
        taskId,
        workspaceRoot: resolve(workspaceRoot),
        watermark: memoryAntibodyWatermark(failure),
      });
      void this.sweepMemories(sessionsDir, false).catch(() => undefined);
    }).catch((error: unknown) => {
      if (error instanceof BusStorageError) throw error;
      // Business failure stays diagnostic; original resource drains still confirm shutdown.
    });
  }

  stop(): void {
    this.#closed = true;
    this.#shutdown.abort(new Error("Memory pipeline is stopped"));
  }
}
