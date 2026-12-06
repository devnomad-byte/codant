import { TERMINAL_STATUSES } from "@codant/core/bus";
import { scoutTaskFailure } from "./scout-task-owner.js";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import type { ScoutSubtasks } from "./scout-subtasks.js";
import type { ScoutMemory } from "./scout-memory.js";
import type { ScoutPreparation } from "./scout-preparation.js";
import type { ExecutionLease, LifecycleHookSource, TurnEmitter, WorkerAnt } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { BusStorageError } from "@codant/core/bus";
import { appendScoutEvidence } from "./scout-evidence.js";
import type { ScoutLifecycleHooks } from "./scout-lifecycle-hooks.js";
import type { ScoutTaskHistory } from "./scout-task-history.js";
import { summarizeScoutFailure } from "./scout-failure-detail.js";
import type { ProjectMemoryEvidence } from "@codant/core/memory";

/** One original runTask admission, before its supervisor completes or closes its lease/root. */
export class ScoutTaskHooks {
  readonly #source: LifecycleHookSource;
  readonly #release: () => void;
  readonly #startedAt = Date.now();
  #ended = false;

  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      lifecycle: ScoutLifecycleHooks;
      history: ScoutTaskHistory;
      taskId: string;
      worker: WorkerAnt;
      execution: ExecutionLease;
      generation: number;
    },
  ) {
    this.#source = deps.worker.lifecycleHookSource("", undefined, deps.execution);
    this.#release = deps.lifecycle.bind(deps.execution, deps.generation, this.#source);
  }

  async run(
    history: ReturnType<ScoutTaskHistory["begin"]>,
    emitter: TurnEmitter,
  ): Promise<Awaited<ReturnType<WorkerAnt["runTask"]>>> {
    const { bus, lifecycle, taskId, worker, execution, generation } = this.deps;
    await lifecycle.run("turn_start", this.#source);
    execution.assertCurrent();
    const result = await worker.runTask(taskId, true, { execution, emitter, ...history });
    this.deps.history.seal(taskId);
    await this.deps.history.close(taskId);
    // Preserve the complete acquired answer/exhaustion fact before any terminal command.
    appendScoutEvidence(
      bus,
      taskId,
      JSON.stringify({
        version: 1,
        source: "worker-task-result",
        agentId: worker.id,
        generation,
        kind: result.kind,
        hadToolActivity: result.hadToolActivity,
        ...(result.kind === "answer" ? { reply: result.reply } : { reason: result.reason }),
      }),
      execution,
    );
    this.#ended = true;
    await lifecycle.run("turn_end", this.#source, {
      status: result.kind === "answer" ? "completed" : "failed",
      ...(result.kind === "answer" ? { reply: result.reply.slice(0, 1000) } : {}),
      duration_ms: Date.now() - this.#startedAt,
    });
    return result;
  }

  /** Caller has first persisted the original failure; cancellation/lost authority never starts a command. */
  async failedAfterAudit(): Promise<void> {
    if (this.#ended) return;
    this.#ended = true;
    try {
      this.#source.assertCurrent();
      this.deps.lifecycle.assertSettled(this.deps.taskId);
    } catch (cause) {
      if (cause instanceof BusStorageError) throw cause;
      this.deps.lifecycle.interrupted(this.#source);
      return;
    }
    await this.deps.lifecycle.run("turn_end", this.#source, {
      status: "failed",
      duration_ms: Date.now() - this.#startedAt,
    });
  }

  releaseIfSettled(): void {
    try {
      this.deps.lifecycle.assertSettled(this.deps.taskId);
    } catch {
      return;
    } // Original resource callback keeps this unknown job/root/lease owned.
    this.#release();
  }

  /** Original failure/audit/physical retirement family, moved without changing task semantics. */
  static async finishFailure(
    deps: {
      bus: PheromoneBus;
      history: ScoutTaskHistory;
      tasks: ScoutTaskOwner;
      subtasks: ScoutSubtasks;
      memories: ScoutMemory;
      onFatal(error: unknown): void;
    },
    original: {
      taskId: string;
      worker: WorkerAnt;
      preparation: ScoutPreparation;
      owned: ExecutionLease;
      generation: number | undefined;
      executionRoot: ReturnType<ScoutPreparation["describeExecution"]>;
      signal: AbortSignal;
      exhaustedMemoryEvidence?: ProjectMemoryEvidence;
    },
    error: unknown,
    lifecycle?: ScoutTaskHooks,
  ): Promise<never> {
    const { taskId, worker, preparation, owned, generation, executionRoot, signal } = original;
    let failure = error;
    let failureRecorded = false;
    try {
      deps.history.seal(taskId);
      deps.history.recordFailure(taskId, failure);
      await deps.history.close(taskId);
      failureRecorded = true;
    } catch (storage) {
      failure = scoutTaskFailure(failure, storage, "执行及原始轨迹关闭均未确认");
    }
    if (failureRecorded && !(failure instanceof BusStorageError)) {
      try {
        await lifecycle?.failedAfterAudit();
      } catch (notification) {
        failure = scoutTaskFailure(failure, notification, "原失败已记录，生命周期通知未确认");
      }
    }
    try {
      await preparation.finishChecks();
    } catch (tail) {
      failure = scoutTaskFailure(failure, tail, "执行及原检查关闭均未确认");
    }
    try {
      await preparation.finishArtifact();
    } catch (tail) {
      failure = scoutTaskFailure(failure, tail, "执行及原工件关闭均未确认");
    }
    if (failure instanceof BusStorageError) {
      deps.onFatal(failure);
      throw failure;
    }
    try {
      const detail = summarizeScoutFailure(failure);
      appendScoutEvidence(
        deps.bus,
        taskId,
        `执行未完成：${detail.summary}${detail.truncated ? "\n[诊断已省略]" : ""}`,
      );
      deps.history.note(taskId);
    } catch (observation) {
      failure = scoutTaskFailure(failure, observation, "执行及失败记录均未确认");
    }
    let settled = true;
    try {
      deps.tasks.assertResources(taskId);
    } catch (resource) {
      settled = false;
      failure = scoutTaskFailure(failure, resource, "执行失败且读取资源未收束");
    }
    if (!(failure instanceof BusStorageError) && generation !== undefined) {
      const originalExecution = owned;
      const originalGeneration = generation;
      try {
        await deps.subtasks.closeDescendants(taskId, () => originalExecution.assertCurrent());
      } catch (tail) {
        failure = scoutTaskFailure(failure, tail, "执行及原后代关闭请求均未确认");
      }
      try {
        deps.subtasks.assertDescendantsSettled(taskId);
      } catch (resource) {
        settled = false;
        failure = scoutTaskFailure(failure, resource, "执行失败且原后代资源未收束");
      }
      const canFailAsOwner = (): boolean => {
        deps.history.assertSettled(taskId);
        const { lease } = deps.bus.taskGet(taskId);
        const current = deps.bus.executionSnapshot(taskId);
        if (
          signal.aborted ||
          TERMINAL_STATUSES.has(current.status) ||
          lease?.agentId !== worker.id ||
          lease.generation !== originalGeneration ||
          current.execution?.cancel !== undefined ||
          current.execution?.blocked !== undefined ||
          current.execution?.activeAction !== undefined
        )
          return false;
        const childrenActive = deps.subtasks
          .descendants(taskId)
          .some(
            (id) =>
              deps.tasks.capture(id) !== undefined ||
              !TERMINAL_STATUSES.has(deps.bus.executionSnapshot(id).status),
          );
        if (childrenActive) return false;
        originalExecution.assertCurrent();
        return true;
      };
      const failIfOwned = (confirmedDiagnostic?: string): boolean => {
        if (!canFailAsOwner()) return false;
        const detail = summarizeScoutFailure(failure);
        deps.bus.fail(
          taskId,
          worker.id,
          originalGeneration,
          confirmedDiagnostic ?? `${detail.summary}${detail.truncated ? "\n[诊断已省略]" : ""}`,
        );
        return true;
      };
      let confirmedDiagnostic: string | undefined;
      if (settled && failure === error && original.exhaustedMemoryEvidence !== undefined) {
        try {
          const detail = summarizeScoutFailure(error);
          if (!detail.truncated && canFailAsOwner()) {
            await deps.history.confirmFailureScope(
              taskId,
              original.exhaustedMemoryEvidence,
              detail.summary,
            );
            confirmedDiagnostic = detail.summary;
          }
        } catch (receiptError) {
          failure = scoutTaskFailure(failure, receiptError, "执行及记忆失败凭证写入均未确认");
          try {
            deps.history.assertSettled(taskId);
          } catch {
            settled = false;
          }
        }
      }
      if (failure instanceof BusStorageError) {
        deps.onFatal(failure);
      } else if (settled) {
        try {
          if (failIfOwned(confirmedDiagnostic)) {
            await deps.memories.scheduleTaskMemory(taskId, executionRoot.semanticRoot);
            await deps.memories.extractAntibodyOnFailure(taskId, executionRoot.semanticRoot);
          }
        } catch (tail) {
          failure = scoutTaskFailure(failure, tail, "执行及终态收尾均未确认");
        }
      } else {
        deps.tasks.deferFailure(taskId, () => {
          try {
            failIfOwned(); // The original failure fact is already durable; no new drain observation.
          } catch (tail) {
            // Original synchronous bookkeeping only; no model or memory work during drain.
            const finalFailure = scoutTaskFailure(failure, tail, "执行及延迟终态收尾均未确认");
            deps.onFatal(finalFailure);
            throw finalFailure;
          }
        });
      }
    }
    deps.onFatal(failure);
    throw failure;
  }
}
