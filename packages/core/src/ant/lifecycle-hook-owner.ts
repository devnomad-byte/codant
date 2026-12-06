import type { PheromoneBus } from "../bus/bus.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { HookCommandExecutor, HookEngine, HookEvent, HookPayload } from "../hooks.js";
import { ExecutionLease } from "./execution-lease.js";
import { constrainPermissionMode } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import type { WriteScopeRegistry } from "./write-scope.js";

/** Host capability captured from the original Worker/Session, never a model or hook payload. */
export interface LifecycleHookSource {
  readonly agentId: string;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly rootTaskId?: string;
  readonly mode: PermissionMode;
  readonly signal?: AbortSignal;
  assertCurrent(): void;
  /** The original Worker command executor treats a missing live reader as plan. */
  currentMode?(): PermissionMode;
  executor(
    execution: ExecutionLease,
    generation: number,
    mode: PermissionMode,
    approval: boolean,
    source: Pick<LifecycleHookSource, "assertCurrent" | "currentMode">,
  ): HookCommandExecutor;
}

interface HookJob {
  readonly taskId: string;
  readonly source: LifecycleHookSource;
  readonly payload: HookPayload;
  readonly controller: AbortController;
  operation: Promise<void>;
  execution?: ExecutionLease;
  generation?: number;
  failure?: unknown;
  releaseSource?: () => void;
}

/** Configured notifications are genuine independent bus executions, with no model turn. */
export class LifecycleHookOwner {
  readonly #jobs = new Map<string, HookJob>();
  readonly #stop = new AbortController();
  #tail: Promise<void> = Promise.resolve();
  #draining: Promise<void> | undefined;

  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      hooks: HookEngine;
      writeScope?: WriteScopeRegistry;
      onFatal?: (error: Error) => void;
      bindSource?: (
        execution: ExecutionLease,
        generation: number,
        source: LifecycleHookSource,
      ) => () => void;
    },
  ) {}

  get hasActiveWork(): boolean {
    return this.#jobs.size > 0;
  }

  assertSettledFor(source: { sessionId?: string; taskId?: string }): void {
    const job = [...this.#jobs.values()].find(
      (value) =>
        (source.sessionId !== undefined && value.source.sessionId === source.sessionId) ||
        (source.taskId !== undefined && value.source.taskId === source.taskId),
    );
    if (job !== undefined)
      throw new Error("原生命周期hook尚未收束，所有权保留", { cause: job.failure });
  }

  run(
    event: HookEvent,
    source: LifecycleHookSource,
    fields: Partial<HookPayload> = {},
  ): Promise<void> {
    if (this.deps.hooks.entriesFor(event).length === 0) return Promise.resolve();
    this.#stop.signal.throwIfAborted();
    source.assertCurrent();
    source.signal?.throwIfAborted();
    if (this.#jobs.size >= 32) throw new Error("生命周期hook受理队列已满");
    const mode = constrainPermissionMode(
      source.mode,
      source.taskId === undefined
        ? undefined
        : this.deps.bus.permissionCeilingForTask(source.taskId),
    );
    const payload: HookPayload = Object.freeze({
      ...fields,
      hook_event_name: event,
      session_id: source.sessionId,
      cwd: source.workspaceRoot,
      at: Date.now(),
      workspace_root: source.workspaceRoot,
      agent_id: source.agentId,
      ...(source.taskId === undefined ? {} : { source_task_id: source.taskId }),
      ...(source.rootTaskId === undefined ? {} : { root_task_id: source.rootTaskId }),
    });
    if (
      this.deps.hooks.matching(
        event,
        event === "pre_compact" || event === "post_compact" ? payload.trigger : payload.tool_name,
      ).length === 0
    )
      return Promise.resolve();
    const taskId = this.deps.bus.submit({
      title: `Lifecycle hook: ${event}`,
      acceptance: "原配置事件已结算，执行动作及物理资源已确认",
      permissionCeiling: mode,
    }).id;
    const job: HookJob = {
      taskId,
      source,
      payload,
      controller: new AbortController(),
      operation: Promise.resolve(),
    };
    this.#jobs.set(taskId, job);
    // Approval observation cannot wait behind its own parent awaiting a human decision.
    const operation =
      event === "approval_request"
        ? Promise.resolve().then(() => this.#execute(job, mode))
        : this.#tail.then(() => this.#execute(job, mode));
    job.operation = operation;
    if (event !== "approval_request") this.#tail = operation.catch(() => undefined);
    void operation.catch(() => undefined);
    return operation;
  }

  async #execute(job: HookJob, mode: PermissionMode): Promise<void> {
    const { bus, hooks } = this.deps;
    let failed = false;
    try {
      this.#stop.signal.throwIfAborted();
      job.source.signal?.throwIfAborted();
      job.source.assertCurrent();
      this.assertOtherSettled(job);
      bus.appendEvidence(
        job.taskId,
        JSON.stringify({
          source: "lifecycle-hook",
          version: 1,
          event: job.payload.hook_event_name,
          sessionId: job.source.sessionId,
          sourceTaskId: job.source.taskId ?? null,
          sourceRootTaskId: job.source.rootTaskId ?? null,
          workspaceRoot: job.source.workspaceRoot,
          permissionCeiling: mode,
          terminal: job.payload.status ?? null,
        }),
      );
      const generation = bus.claim(job.taskId, job.source.agentId).generation;
      job.generation = generation;
      this.deps.writeScope?.bindGeneration(job.taskId, generation);
      const signal = AbortSignal.any([
        this.#stop.signal,
        job.controller.signal,
        ...(job.source.signal === undefined ? [] : [job.source.signal]),
      ]);
      const execution = new ExecutionLease({
        bus,
        taskId: job.taskId,
        agentId: job.source.agentId,
        generation,
        signal,
        ...(this.deps.onFatal === undefined ? {} : { onFatal: this.deps.onFatal }),
      });
      job.execution = execution;
      const releaseSource = this.deps.bindSource?.(execution, generation, job.source);
      if (releaseSource !== undefined) job.releaseSource = releaseSource;
      const execute = job.source.executor(
        execution,
        generation,
        mode,
        job.payload.hook_event_name !== "approval_request",
        job.source,
      );
      await hooks.emit(job.payload.hook_event_name, job.payload, async (...args) => {
        execution.assertCurrent();
        job.source.assertCurrent();
        const result = await execute(...args);
        if (result.outcome !== "succeeded" || result.code !== 0 || result.timedOut) failed = true;
        return result;
      });
    } catch (error) {
      job.failure = error;
      failed = true;
      if (error instanceof BusStorageError) this.deps.onFatal?.(error);
    }
    this.#settle(job, failed);
  }

  private assertOtherSettled(job: HookJob): void {
    const unknown = [...this.#jobs.values()].find(
      (other) =>
        other !== job &&
        other.failure !== undefined &&
        other.source.workspaceRoot === job.source.workspaceRoot,
    );
    if (unknown !== undefined)
      throw new Error("同工作区原hook仍未确认，未派发后续命令", { cause: unknown.failure });
  }

  #settle(job: HookJob, failed: boolean): void {
    const { bus, hooks } = this.deps;
    try {
      const original = bus.executionSnapshot(job.taskId);
      if (
        original.execution?.activeAction !== undefined ||
        original.execution?.receipt?.outcome === "unknown" ||
        (job.execution?.activity.unknownEffects ?? 0) > 0
      )
        throw new Error("原hook动作/物理结果仍未确认", { cause: job.failure });
      if (job.generation === undefined) {
        if (original.status !== "pending" || original.lease !== undefined)
          throw new Error("原未派发hook任务的身份已改变");
        bus.cancel(job.taskId, "原生命周期hook未派发");
      } else {
        if (
          original.lease?.agentId !== job.source.agentId ||
          original.lease.generation !== job.generation
        )
          throw new Error("原hook租约身份已改变");
        bus.appendEvidence(
          job.taskId,
          JSON.stringify({
            source: "lifecycle-hook-result",
            version: 1,
            event: job.payload.hook_event_name,
            outcome: failed ? "failed" : "succeeded",
          }),
        );
        if (failed || job.execution?.signal.aborted)
          bus.fail(
            job.taskId,
            job.source.agentId,
            job.generation,
            "原生命周期通知未成功；原业务结果不回滚",
          );
        else bus.complete(job.taskId, job.source.agentId, job.generation, "配置hook已确认完成");
      }
      job.execution?.close();
      this.deps.writeScope?.release(job.taskId);
      job.releaseSource?.();
      this.#jobs.delete(job.taskId);
      if (failed) hooks.diagnose("failed", "生命周期通知未成功；原业务结果保留", job.payload);
    } catch (error) {
      job.failure = error;
      hooks.diagnose("unknown", "生命周期hook原资源未确认，任务和租约所有权保留", job.payload);
      if (error instanceof BusStorageError) this.deps.onFatal?.(error);
      throw error;
    }
  }

  stop(): void {
    this.#stop.abort(new Error("Lifecycle hook owner stopped"));
    for (const job of this.#jobs.values()) job.controller.abort(this.#stop.signal.reason);
  }

  /** Confirm accepted operations without withdrawing admission or retrying an unknown job. */
  async settleAccepted(): Promise<void> {
    await Promise.allSettled([...this.#jobs.values()].map((job) => job.operation));
    if (this.#jobs.size > 0)
      throw new Error("原生命周期hook资源未确认，保留登记", {
        cause: this.#jobs.values().next().value?.failure,
      });
  }

  drain(): Promise<void> {
    if (!this.#stop.signal.aborted)
      return Promise.reject(new Error("Stop lifecycle hooks before drain"));
    return (this.#draining ??= this.settleAccepted());
  }
}
