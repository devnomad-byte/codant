/**
 * 记忆调度器（DDD19 D 组）：statary 周期的"发现/执行"两职责分离——
 * 发现=enqueue（未处理会话文件入队）；执行=claim→pipeline.processOne→complete/fail/defer。
 * 崩溃恢复：running+lease 过期（600s）的作业下个 tick 自动复跑；processed 表防重复抽取。
 * codex state/runtime/memories.rs（try_claim/heartbeat/watermark）的 TS 对应。
 */
import { randomInt, randomUUID } from "node:crypto";
import { join } from "node:path";

import { BusStorageError } from "../bus/command-draft.js";
import type { JobQueue } from "./jobs.js";
import { MemoryBatchOwner } from "./scheduler-batch.js";
import type { MemoryBatchPass } from "./scheduler-batch.js";
import type { MemoryStore } from "./store.js";
import { MemoryUsageStorageError, memoryUsageRunRequests } from "./usage-ledger.js";
import { MemoryPhase1StorageError } from "./phase1-checkpoint.js";
import { MemorySourceChangedError } from "./session-source.js";
import { MemoryCommitDeferredError } from "./commit-engine.js";
import { MemoryModelResponseError } from "./model-response-error.js";
import type { ModelAttemptAccounting } from "../model/attempt-accounting.js";
import type { MemoryUsageRun } from "./usage-ledger.js";
import type { JobRow } from "./jobs.js";
import { parseMemoryAntibodySource } from "./antibody-source.js";
import type { MemoryAntibodySource } from "./antibody-source.js";
import { memoryTaskSourceSchema } from "../context/memory-task-source-schema.js";
import type { MemoryTaskSource } from "../context/memory-task-source-schema.js";
import { exitSource, notificationReport } from "./scheduler-contracts.js";
import type {
  MemoryProcessor,
  MemoryJobControl,
  MemorySchedulerDeps,
  MemoryNurseCapacity,
  MemoryJobFailure,
  TickReport,
} from "./scheduler-contracts.js";

export type {
  MemoryProcessor,
  MemoryJobControl,
  MemorySchedulerDeps,
  MemoryNurseCapacity,
  MemorySchedulerNotice,
  MemoryJobCounts,
  MemoryJobFailure,
  TickReport,
} from "./scheduler-contracts.js";

export const MEMORY_JOB_KIND = "memory-phase1";
const EXIT_JOB_KIND = "memory-session-exit";
const ANTIBODY_JOB_KIND = "memory-antibody";
const TASK_JOB_KIND = "memory-task";

export class MemoryScheduler {
  readonly #queue: JobQueue;
  readonly #processor: MemoryProcessor;
  readonly #store: MemoryStore;
  readonly #maxJobs: number;
  readonly #signal: AbortSignal | undefined;
  readonly #registry: MemorySchedulerDeps["registry"];
  #tickTail: Promise<void> = Promise.resolve();
  #nextKind = 0;
  #lastReport: TickReport | undefined;
  #nurse: { id: string } | undefined;
  #cleanupFailure: unknown;
  #cleanupBlocked = false;
  #drainRequested = false;
  #shutdownDrainConfirmed = false;
  #shutdownCandidate: { job: JobRow; run: MemoryUsageRun } | undefined;
  #draining: Promise<void> | undefined;
  readonly #onDegraded: MemorySchedulerDeps["onDegraded"];
  readonly #onRetryReady: MemorySchedulerDeps["onRetryReady"];
  readonly #onRetryScheduleFailure: MemorySchedulerDeps["onRetryScheduleFailure"];
  readonly #onBatchScheduleFailure: MemorySchedulerDeps["onBatchScheduleFailure"];
  #retryTimer: NodeJS.Timeout | undefined;
  #retryAt: number | undefined;
  #retryGeneration = 0;
  #retryScheduleFailure: unknown;
  #batchScheduleFailure: unknown;
  readonly #batch: MemoryBatchOwner;
  readonly #cancelOnAbort = (): void => {
    this.#cancelRetry();
    this.#batch.stop();
  };

  constructor(deps: MemorySchedulerDeps) {
    this.#queue = deps.queue;
    this.#processor = deps.processor;
    this.#store = deps.store;
    this.#maxJobs = deps.maxJobsPerTick ?? 20;
    this.#signal = deps.signal;
    this.#registry = deps.registry;
    this.#onDegraded = deps.onDegraded;
    this.#onRetryReady = deps.onRetryReady;
    this.#onRetryScheduleFailure = deps.onRetryScheduleFailure;
    this.#onBatchScheduleFailure = deps.onBatchScheduleFailure;
    this.#batch = new MemoryBatchOwner({
      maxJobs: this.#maxJobs,
      allowed: () => !this.#drainRequested && !this.#cleanupBlocked && !this.#signal?.aborted,
      onReady: deps.onBatchReady,
      onFailure: (error) => this.#batchFailed(error),
      onScheduled: () => {
        this.#batchScheduleFailure = undefined;
      },
      run: (sessionsDir, pass, isCurrent) => this.#runBatch(sessionsDir, pass, isCurrent),
    });
    this.#signal?.addEventListener("abort", this.#cancelOnAbort, { once: true });
  }

  get lastReport(): TickReport | undefined {
    return this.#lastReport;
  }

  get hasResources(): boolean {
    return this.#nurse !== undefined || this.#draining !== undefined;
  }

  get cleanupFailure(): unknown {
    return this.#cleanupFailure;
  }

  get retryScheduleFailure(): unknown {
    return this.#retryScheduleFailure;
  }

  get batchScheduleFailure(): unknown {
    return this.#batchScheduleFailure;
  }

  #cancelRetry(): void {
    this.#retryGeneration += 1;
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryAt = undefined;
  }

  #retryFailed(error: unknown): void {
    this.#retryScheduleFailure = error;
    try {
      this.#onRetryScheduleFailure?.(error);
    } catch (notification) {
      this.#retryScheduleFailure = new AggregateError(
        [error, notification],
        "记忆重试唤醒和降级反馈均未确认",
        { cause: error },
      );
    }
  }

  #batchFailed(error: unknown): void {
    this.#batchScheduleFailure = error;
    try {
      this.#onBatchScheduleFailure?.(error);
    } catch (notification) {
      this.#batchScheduleFailure = new AggregateError(
        [error, notification],
        "记忆续批唤醒和降级反馈均未确认",
        { cause: error },
      );
    }
  }

  #armRetry(sessionsDir: string, preserveEarlier = false): void {
    let replacing = !preserveEarlier;
    if (!preserveEarlier) this.#cancelRetry();
    if (
      this.#onRetryReady === undefined ||
      this.#drainRequested ||
      this.#cleanupBlocked ||
      this.#signal?.aborted
    )
      return;
    try {
      const at = this.#queue.nextRetryAt(
        [EXIT_JOB_KIND, MEMORY_JOB_KIND, ANTIBODY_JOB_KIND, TASK_JOB_KIND],
        true,
      );
      this.#retryScheduleFailure = undefined;
      if (at === undefined) return;
      // Node clamps oversized timeouts to 1ms; cap and re-read at the next wake.
      const delay = Math.max(1_000, Math.min(2_147_483_647, at - Date.now()));
      const scheduledAt = Date.now() + delay;
      if (
        preserveEarlier &&
        this.#retryTimer !== undefined &&
        this.#retryAt !== undefined &&
        this.#retryAt <= scheduledAt
      )
        return;
      if (preserveEarlier) {
        this.#cancelRetry();
        replacing = true;
      }
      const generation = this.#retryGeneration;
      this.#retryTimer = setTimeout(() => {
        if (
          generation !== this.#retryGeneration ||
          this.#drainRequested ||
          this.#cleanupBlocked ||
          this.#signal?.aborted
        )
          return;
        this.#retryTimer = undefined;
        this.#retryAt = undefined;
        try {
          this.#onRetryReady?.(sessionsDir);
        } catch (error) {
          this.#retryFailed(error);
        }
      }, delay);
      this.#retryAt = scheduledAt;
      this.#retryTimer.unref();
    } catch (error) {
      if (replacing) this.#cancelRetry();
      this.#retryFailed(error);
    }
  }

  #runBatch(
    sessionsDir: string,
    pass: MemoryBatchPass,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const pending = this.#tickTail.then(async () => {
      if (!isCurrent() || this.#drainRequested || this.#cleanupBlocked || this.#signal?.aborted)
        return false;
      const generation = this.#retryGeneration;
      await this.#runTick(sessionsDir, false, pass);
      if (!isCurrent() || this.#drainRequested || this.#cleanupBlocked || this.#signal?.aborted)
        return false;
      if (generation === this.#retryGeneration) this.#armRetry(sessionsDir, true);
      return true;
    });
    this.#tickTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  /** Retry only original storage cleanup/unregister, never discovery or model work. */
  drain(): Promise<void> {
    this.#drainRequested = true;
    this.#cancelRetry();
    this.#batch.stop();
    this.#signal?.removeEventListener("abort", this.#cancelOnAbort);
    if (this.#draining !== undefined) return this.#draining;
    const pending = this.#tickTail.then(async () => {
      await this.#closeOriginal("closed");
      this.#shutdownDrainConfirmed = true;
    });
    this.#draining = pending;
    void pending.then(
      () => {
        if (this.#draining === pending) this.#draining = undefined;
      },
      () => {
        if (this.#draining === pending) this.#draining = undefined;
      },
    );
    return pending;
  }

  /** Called only after the original model client has physically drained. */
  async settleShutdownUnsent(
    confirms: (accounting: ModelAttemptAccounting, signal: AbortSignal) => boolean,
    stillNormal: () => boolean,
  ): Promise<boolean> {
    const candidate = this.#shutdownCandidate,
      shutdown = this.#signal;
    if (
      !candidate ||
      !shutdown?.aborted ||
      !this.#shutdownDrainConfirmed ||
      this.#cleanupBlocked ||
      this.#nurse !== undefined
    )
      return false;
    if (
      !memoryUsageRunRequests(candidate.run)?.some(
        (accounting) =>
          accounting.source.jobId === candidate.run.jobId &&
          accounting.source.runId === candidate.run.runId &&
          confirms(accounting, shutdown),
      )
    )
      return false;
    const released = await this.#queue.deferShutdownUnsent(
      candidate.job,
      candidate.run,
      stillNormal,
    );
    if (released) this.#shutdownCandidate = undefined;
    return released;
  }
  /** 周期入口：发现→执行→清理（daemon sweepTimer 每 30 分钟调用）。
   * The registered nurse remains owned until original storage and unregister both confirm. */
  tick(sessionsDir: string, pruneUsage = true): Promise<TickReport> {
    this.#cancelRetry();
    this.#batch.externalStarted();
    const generation = this.#retryGeneration;
    const pass: MemoryBatchPass = { cursors: new Map(), afterCursor: false, count: 0 };
    const pending = this.#tickTail.then(async () => {
      const report = await this.#runTick(sessionsDir, pruneUsage, pass);
      this.#batch.externalSettled(sessionsDir, pass);
      if (generation === this.#retryGeneration) this.#armRetry(sessionsDir);
      return report;
    });
    this.#tickTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async #runTick(
    sessionsDir: string,
    pruneUsage: boolean,
    pass: MemoryBatchPass,
  ): Promise<TickReport> {
    this.#guard();
    let failure: { error: unknown } | undefined;
    try {
      const nanny = this.#registerNanny();
      const report = await this.#tickInner(sessionsDir, pruneUsage, pass);
      this.#guard();
      if (nanny !== undefined) {
        this.#registry?.setDetail(
          nanny.id,
          "整理完成（抽取 " +
            report.jobs.phase1.done +
            "/会话退出 " +
            report.jobs.sessionExit.done +
            "/抗体 " +
            report.jobs.antibody.done +
            "/任务轨迹 " +
            report.jobs.task.done +
            "/失败尝试 " +
            report.failed +
            "/延期 " +
            report.deferred +
            "/归档已确认 " +
            report.pruned +
            "，归档状态 " +
            report.archive.state +
            "）",
        );
      }
      this.#guard();
      return report;
    } catch (error) {
      if (error instanceof MemoryPhase1StorageError) {
        this.#cleanupBlocked = true;
        this.#cleanupFailure ??= error;
      }
      failure = { error };
      throw error;
    } finally {
      if (this.#nurse !== undefined)
        await this.#closeOriginal(failure ? "failed" : "completed", failure);
    }
  }

  /** Durable acceptance only; model work belongs to a separately owned tick. */
  enqueueExit(name: string, workspaceRoot: string): void {
    this.#guard();
    const source = exitSource({ version: 1, requestId: randomUUID(), name, workspaceRoot });
    this.#queue.enqueue(EXIT_JOB_KIND, JSON.stringify(source));
  }

  enqueueAntibody(input: MemoryAntibodySource): void {
    this.#guard();
    const source = parseMemoryAntibodySource(input);
    if (this.#queue.antibodyWorkspace(source.taskId) !== source.workspaceRoot)
      throw new Error("抗体作业没有匹配的持久项目绑定，未受理");
    this.#queue.enqueue(ANTIBODY_JOB_KIND, JSON.stringify(source));
  }

  enqueueTask(input: MemoryTaskSource): void {
    this.#guard();
    const source = memoryTaskSourceSchema.parse(input);
    if (this.#queue.antibodyWorkspace(source.taskId) !== source.workspaceRoot)
      throw new Error("Task记忆作业没有匹配的持久项目绑定，未受理");
    this.#queue.enqueue(TASK_JOB_KIND, JSON.stringify(source));
  }

  #guard(): void {
    this.#signal?.throwIfAborted();
    if (this.#drainRequested || this.#cleanupBlocked)
      throw new Error("原记忆owner关闭或排空未确认，未派发新整理作业。", {
        cause: this.#cleanupFailure,
      });
  }

  #rethrowCritical(error: unknown): void {
    if (error instanceof BusStorageError || this.#signal?.aborted) throw error;
  }

  async #closeOriginal(reason: string, failure?: { error: unknown }): Promise<void> {
    try {
      await this.#processor.drain?.();
      await this.#store.drain();
      const nurse = this.#nurse;
      if (nurse !== undefined) {
        this.#registry?.unregister(nurse.id, reason);
        this.#nurse = undefined;
      }
    } catch (cleanup) {
      this.#cleanupBlocked = true;
      this.#cleanupFailure ??= cleanup;
      let reportedFailure = cleanup;
      try {
        this.#onDegraded?.({
          reason: "cleanup_unconfirmed",
          message: "原记忆存储或保育蚁注销未确认；已保留原owner并停止派发，只能重试资源排空。",
          cause: cleanup,
          ...(this.#lastReport !== undefined
            ? { report: notificationReport(this.#lastReport) }
            : {}),
        });
      } catch (notification) {
        reportedFailure = new AggregateError(
          [cleanup, notification],
          "Memory cleanup and host feedback failed",
          { cause: cleanup },
        );
      }
      if (failure?.error instanceof BusStorageError) throw failure.error;
      if (cleanup instanceof BusStorageError) throw cleanup;
      if (failure !== undefined)
        throw new AggregateError([failure.error, reportedFailure], "Memory nurse cleanup failed", {
          cause: failure.error,
        });
      throw reportedFailure;
    }
  }

  #registerNanny(): { id: string } {
    const registry = this.#registry;
    if (registry === undefined) {
      const error = new Error("保育蚁注册表不可用，记忆整理未派发。");
      this.#onDegraded?.({ reason: "registry_unavailable", message: error.message, cause: error });
      throw error;
    }
    let capacity: MemoryNurseCapacity | undefined;
    try {
      const current = registry.capacityOf?.("nurse");
      if (current !== undefined) capacity = Object.freeze({ ...current });
      const handle = registry.register("nurse");
      this.#nurse = handle;
      this.#guard();
      registry.setStatus(handle.id, "running");
      this.#guard();
      registry.setDetail(handle.id, "整理记忆");
      this.#guard();
      return handle;
    } catch (error) {
      try {
        this.#onDegraded?.({
          reason: "registration_failed",
          message: "保育蚁未完成登记，本次记忆整理未派发；请检查实际蚁群容量和原owner。",
          cause: error,
          ...(capacity !== undefined ? { capacity } : {}),
        });
      } catch (notification) {
        this.#rethrowCritical(error);
        throw new AggregateError(
          [error, notification],
          "Memory nurse admission and host feedback failed",
          { cause: error },
        );
      }
      throw error;
    }
  }
  async #runJob(
    job: NonNullable<ReturnType<JobQueue["claim"]>>,
    sessionsDir: string,
    recordFailure: (failure: MemoryJobFailure) => void,
  ): Promise<"done" | "failed" | "deferred"> {
    const controller = new AbortController();
    const signal = this.#signal
      ? AbortSignal.any([this.#signal, controller.signal])
      : controller.signal;
    const original: MemoryJobControl = {
      signal,
      assertCurrent: () => {
        signal.throwIfAborted();
        try {
          if (!this.#queue.isCurrent(job.kind, job.job_key, job.ownership_token))
            throw new Error("记忆作业归属已失效，未确认完成");
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      },
      recordWatermark: (watermark) => {
        control.assertCurrent();
        try {
          if (!this.#queue.setWatermark(job.kind, job.job_key, watermark, job.ownership_token))
            throw new Error("记忆作业成功水位未确认");
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      },
    };
    const usage = this.#queue.usageRun(job, original.assertCurrent, this.#signal);
    const extractionJob =
      job.kind === MEMORY_JOB_KIND || job.kind === EXIT_JOB_KIND || job.kind === TASK_JOB_KIND;
    const extractionCheckpoint = extractionJob
      ? this.#queue.extractionCheckpoint(job, original.assertCurrent)
      : undefined;
    const control: MemoryJobControl = {
      ...original,
      usage,
      ...(extractionCheckpoint === undefined ? {} : { extractionCheckpoint }),
    };
    const heartbeat = setInterval(
      () => {
        if (signal.aborted) return;
        try {
          if (!this.#queue.heartbeat(job.kind, job.job_key, job.ownership_token))
            throw new Error("记忆作业续租失败，未确认完成");
        } catch (error) {
          controller.abort(error);
        }
      },
      Math.max(1, Math.floor((job.lease_until - job.updated_at) / 2)),
    );
    heartbeat.unref();
    try {
      try {
        control.assertCurrent();
        if (job.kind === EXIT_JOB_KIND) {
          const source = exitSource(JSON.parse(job.job_key));
          if (this.#processor.runForSession === undefined)
            throw new Error("记忆退出作业处理器不可用");
          await this.#processor.runForSession(
            join(sessionsDir, source.name),
            source.workspaceRoot,
            control,
          );
        } else if (job.kind === TASK_JOB_KIND) {
          const source = memoryTaskSourceSchema.parse(JSON.parse(job.job_key));
          if (this.#queue.antibodyWorkspace(source.taskId) !== source.workspaceRoot)
            throw new Error("Task记忆作业的持久项目绑定不匹配，未处理");
          if (this.#processor.runTask === undefined) throw new Error("Task记忆作业处理器不可用");
          await this.#processor.runTask(source, {
            ...control,
            expectedWatermark: source.watermark,
          });
        } else if (job.kind === ANTIBODY_JOB_KIND) {
          const source = parseMemoryAntibodySource(JSON.parse(job.job_key));
          if (this.#queue.antibodyWorkspace(source.taskId) !== source.workspaceRoot)
            throw new Error("抗体作业的持久项目绑定不匹配，未处理");
          if (this.#processor.runAntibody === undefined) throw new Error("抗体作业处理器不可用");
          await this.#processor.runAntibody(source, {
            ...control,
            expectedWatermark: source.watermark,
          });
        } else {
          let name = job.job_key;
          let watermark: string | undefined;
          if (!name.endsWith(".jsonl")) {
            const input: unknown = JSON.parse(name);
            if (typeof input !== "object" || input === null || Array.isArray(input))
              throw new Error("记忆作业内容代次无效");
            const source = input as Record<string, unknown>;
            if (
              source.version !== 1 ||
              typeof source.name !== "string" ||
              typeof source.watermark !== "string" ||
              !/^sha256-v1:[a-f0-9]{64}$/u.test(source.watermark)
            )
              throw new Error("记忆作业内容代次无效");
            name = source.name;
            watermark = source.watermark;
          }
          if (
            name === ".jsonl" ||
            name !== name.trim() ||
            !name.endsWith(".jsonl") ||
            /[\0\r\n/\\:]/u.test(name)
          )
            throw new Error("记忆作业会话文件名无效");
          await this.#processor.processOne(
            name,
            sessionsDir,
            undefined,
            watermark === undefined ? control : { ...control, expectedWatermark: watermark },
          );
        }
      } catch (error) {
        if (
          this.#signal?.aborted &&
          signal.reason === this.#signal.reason &&
          !controller.signal.aborted &&
          !(error instanceof BusStorageError) &&
          !(error instanceof MemoryPhase1StorageError) &&
          !(error instanceof MemoryUsageStorageError)
        )
          this.#shutdownCandidate = { job, run: usage };
        this.#rethrowCritical(error);
        if (error instanceof MemoryPhase1StorageError) throw error;
        if (error instanceof MemoryUsageStorageError) {
          try {
            control.assertCurrent();
            if (!this.#queue.fail(job.kind, job.job_key, job.ownership_token, false))
              throw new Error("后台用量失败作业的终态未确认");
          } catch (settlement) {
            throw new AggregateError([error, settlement], "后台用量和作业状态均未确认", {
              cause: error,
            });
          }
          // Stop this tick: the ledger is sealed; unrelated jobs must stay pending.
          throw error;
        }
        control.assertCurrent();
        if (error instanceof MemoryCommitDeferredError) {
          if (!this.#queue.defer(job.kind, job.job_key, job.ownership_token))
            throw new Error("记忆作业延期状态未确认");
          return "deferred";
        }
        const retryable = !(error instanceof MemorySourceChangedError);
        const retryDelayMs = !retryable
          ? 0
          : job.retry_remaining >= 3
            ? 30_000 + randomInt(10_001)
            : job.retry_remaining === 2
              ? 60_000 + randomInt(20_001)
              : 0;
        if (!this.#queue.fail(job.kind, job.job_key, job.ownership_token, retryable, retryDelayMs))
          throw new Error("记忆作业失败状态未确认");
        recordFailure(
          Object.freeze({
            kind: job.kind,
            jobId: usage.jobId,
            runId: usage.runId,
            reason: error instanceof MemoryModelResponseError ? error.code : "processing_failed",
            cause: error,
          }),
        );
        return "failed";
      }
      control.assertCurrent();
      if (!this.#queue.complete(job.kind, job.job_key, job.ownership_token, extractionJob))
        throw new Error("记忆作业完成状态未确认");
      return "done";
    } finally {
      clearInterval(heartbeat);
    }
  }

  async #tickInner(
    sessionsDir: string,
    pruneUsage: boolean,
    pass: MemoryBatchPass,
  ): Promise<TickReport> {
    let enqueued = 0,
      pruned = 0;
    const jobs = {
      phase1: { done: 0, failed: 0, deferred: 0 },
      sessionExit: { done: 0, failed: 0, deferred: 0 },
      antibody: { done: 0, failed: 0, deferred: 0 },
      task: { done: 0, failed: 0, deferred: 0 },
    };
    let archive: TickReport["archive"] = { state: "not_attempted", confirmed: 0 };
    const failures: MemoryJobFailure[] = [];
    let failuresOmitted = 0;
    let report!: TickReport;
    try {
      for (const name of await this.#processor.listPending(sessionsDir)) {
        this.#guard();
        this.#queue.enqueue(MEMORY_JOB_KIND, name);
        enqueued += 1;
      }
      const exitDeferred = new Set<string>();
      const memoryDeferred = new Set<string>();
      const antibodyDeferred = new Set<string>();
      const taskDeferred = new Set<string>();
      for (let i = 0; i < this.#maxJobs; i += 1) {
        this.#guard();
        this.#queue.assertUsageAvailable();
        let job: ReturnType<JobQueue["claim"]> = null;
        {
          const kinds = [EXIT_JOB_KIND, MEMORY_JOB_KIND, ANTIBODY_JOB_KIND, TASK_JOB_KIND];
          for (let turn = 0; turn < kinds.length; turn += 1) {
            const index = (this.#nextKind + turn) % kinds.length;
            const kind = kinds[index];
            if (kind === undefined) throw new Error("记忆调度种类游标无效");
            job = this.#queue.claim(
              kind,
              [
                ...(kind === EXIT_JOB_KIND
                  ? exitDeferred
                  : kind === MEMORY_JOB_KIND
                    ? memoryDeferred
                    : kind === TASK_JOB_KIND
                      ? taskDeferred
                      : antibodyDeferred),
              ],
              pass.afterCursor ? pass.cursors.get(kind) : undefined,
            );
            if (job !== null) {
              this.#nextKind = (index + 1) % kinds.length;
              break;
            }
          }
        }
        this.#guard();
        if (job === null) break;
        const current: { failure?: MemoryJobFailure } = {};
        const outcome = await this.#runJob(job, sessionsDir, (failure) => {
          current.failure = failure;
          if (failures.length < 20) failures.push(failure);
          else failuresOmitted++;
        });
        if (!Number.isSafeInteger(job.created_at) || typeof job.job_key !== "string")
          throw new Error("记忆续批原作业游标无效");
        const cursor = { created_at: job.created_at, job_key: job.job_key };
        const previous = pass.cursors.get(job.kind);
        pass.cursors.set(
          job.kind,
          previous === undefined || pass.afterCursor
            ? cursor
            : this.#queue.laterCursor(previous, cursor),
        );
        pass.count += 1;
        const counts =
          job.kind === EXIT_JOB_KIND
            ? jobs.sessionExit
            : job.kind === MEMORY_JOB_KIND
              ? jobs.phase1
              : job.kind === TASK_JOB_KIND
                ? jobs.task
                : jobs.antibody;
        counts[outcome] += 1;
        const failure = current.failure;
        if (failure !== undefined) {
          const model =
            failure.cause instanceof MemoryModelResponseError ? failure.cause : undefined;
          const finishDetail =
            model?.finishReason === "length"
              ? "模型报告输出因长度未完成；"
              : model?.finishReason === "tool_use"
                ? "模型以工具调用状态结束；"
                : model?.finishReason === "pause"
                  ? "模型以暂停状态结束；"
                  : model?.finishReason === "error" || model?.finishReason === "unknown"
                    ? "模型结束状态异常；"
                    : "";
          const toolDetail = model?.observedToolCalls ? "响应包含未授权的工具调用；" : "";
          try {
            this.#onDegraded?.({
              reason: "job_failed",
              failure: {
                kind: failure.kind,
                jobId: failure.jobId,
                runId: failure.runId,
                reason: failure.reason,
                ...(model === undefined
                  ? {}
                  : {
                      modelDetail: {
                        phase: model.phase,
                        finishReason: model.finishReason ?? null,
                        observedToolCalls: model.observedToolCalls ?? null,
                      },
                    }),
              },
              message: `记忆作业处理失败（${failure.reason}，${failure.kind}）；${finishDetail}${toolDetail}未确认本次记忆成功，按原队列策略处理。job=${failure.jobId} run=${failure.runId}；可用 memory usage --run ${failure.runId} 查阅后台用量。`,
            });
          } catch (notification) {
            throw new AggregateError([failure.cause, notification], "记忆作业失败反馈未确认", {
              cause: failure.cause,
            });
          }
        }
        if (outcome === "deferred")
          (job.kind === EXIT_JOB_KIND
            ? exitDeferred
            : job.kind === MEMORY_JOB_KIND
              ? memoryDeferred
              : job.kind === TASK_JOB_KIND
                ? taskDeferred
                : antibodyDeferred
          ).add(job.job_key);
      }
      this.#guard();
      if (pruneUsage) {
        try {
          await this.#store.pruneByUsage(30, () => {
            pruned += 1;
          });
          archive = { state: "confirmed", confirmed: pruned };
        } catch (error) {
          archive = { state: "failed", confirmed: pruned, failure: error };
          this.#rethrowCritical(error);
        }
      }
      this.#guard();
    } finally {
      Object.freeze(jobs.phase1);
      Object.freeze(jobs.sessionExit);
      Object.freeze(jobs.antibody);
      Object.freeze(jobs.task);
      report = Object.freeze({
        enqueued,
        done: jobs.phase1.done + jobs.sessionExit.done + jobs.antibody.done + jobs.task.done,
        failed:
          jobs.phase1.failed + jobs.sessionExit.failed + jobs.antibody.failed + jobs.task.failed,
        deferred:
          jobs.phase1.deferred +
          jobs.sessionExit.deferred +
          jobs.antibody.deferred +
          jobs.task.deferred,
        pruned,
        ...(failures.length === 0 ? {} : { failures: Object.freeze(failures) }),
        ...(failuresOmitted === 0 ? {} : { failuresOmitted }),
        jobs: Object.freeze(jobs),
        archive: Object.freeze(archive),
      });
      this.#lastReport = report;
      if (archive.state === "failed")
        this.#onDegraded?.({
          reason: "archive_failed",
          message: "闲置自动记忆归档未完成；已确认部分数量保留，原内容及失败原因可查。",
          cause: archive.failure,
          report: notificationReport(report),
        });
    }
    return report;
  }
}
