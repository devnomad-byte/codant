import { LifecycleHookOwner } from "@codant/core/ant";
import type {
  ApprovalRequest,
  ExecutionLease,
  LifecycleHookSource,
  WriteScopeRegistry,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type { HookDiagnostic, HookEngine, HookEvent, HookPayload } from "@codant/core/hooks";

/** Runtime-local authority for original hunt executions and their independent configured jobs. */
export class ScoutLifecycleHooks {
  readonly #sources = new Map<
    string,
    { execution: ExecutionLease; generation: number; source: LifecycleHookSource }
  >();
  readonly #owner: LifecycleHookOwner;

  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      hooks: HookEngine;
      writeScope: WriteScopeRegistry;
      onFatal: (error: Error) => void;
      sessionSource: (
        identity: NonNullable<ApprovalRequest["execution"]>,
      ) => LifecycleHookSource | undefined;
    },
  ) {
    this.#owner = new LifecycleHookOwner({ ...deps, bindSource: this.bind });
  }

  readonly bind = (
    execution: ExecutionLease,
    generation: number,
    source: LifecycleHookSource,
  ): (() => void) => {
    execution.assertFor(this.deps.bus, execution.taskId, source.agentId, generation);
    if (this.#sources.has(execution.taskId) || this.#sources.size >= 128)
      throw new Error("原hook执行来源不可替换或已达到受理上限");
    const assertCurrent = (): void => {
      source.assertCurrent();
      execution.assertFor(this.deps.bus, execution.taskId, source.agentId, generation);
    };
    const captured = { execution, generation, source: Object.freeze({ ...source, assertCurrent }) };
    this.#sources.set(execution.taskId, captured);
    return () => {
      if (this.#sources.get(execution.taskId) === captured) this.#sources.delete(execution.taskId);
    };
  };

  approval = (request: ApprovalRequest): void => {
    if (this.deps.hooks.entriesFor("approval_request").length === 0) return;
    const identity = request.execution;
    let source: LifecycleHookSource | undefined;
    try {
      if (identity === undefined) throw new Error("原审批没有执行身份");
      const captured = this.#sources.get(identity.taskId);
      if (captured !== undefined) {
        captured.execution.assertFor(
          this.deps.bus,
          identity.taskId,
          identity.agentId,
          identity.generation,
        );
        if (captured.generation !== identity.generation) throw new Error("原审批执行世代已变化");
        source = captured.source;
      } else source = this.deps.sessionSource(identity);
      if (source === undefined) throw new Error("原审批执行来源不可用");
      source.assertCurrent();
      const originalSource = source;
      const operation = this.#owner.run("approval_request", originalSource, {
        tool_name: request.tool,
      });
      void operation.catch(() =>
        this.deps.hooks.diagnose(
          "unknown",
          "审批观测hook未确认；原审批决定和资源归属保留",
          this.payload("approval_request", originalSource),
        ),
      );
    } catch {
      this.deps.hooks.diagnose(
        "rejected",
        "审批观测缺少有效原执行来源，命令未启动",
        source === undefined ? undefined : this.payload("approval_request", source),
      );
    }
  };

  payload(event: HookEvent, source: LifecycleHookSource): HookPayload {
    return {
      hook_event_name: event,
      session_id: source.sessionId,
      cwd: source.workspaceRoot,
      at: Date.now(),
      ...(source.taskId === undefined ? {} : { source_task_id: source.taskId }),
      ...(source.rootTaskId === undefined ? {} : { root_task_id: source.rootTaskId }),
    };
  }

  run(
    event: HookEvent,
    source: LifecycleHookSource,
    fields: Partial<HookPayload> = {},
  ): Promise<void> {
    return this.#owner.run(event, source, fields);
  }
  assertSettled(taskId: string): void {
    this.#owner.assertSettledFor({ taskId });
  }
  interrupted(source: LifecycleHookSource): void {
    this.deps.hooks.diagnose("rejected", "原轮已中断、失租或hook未确认，未启动终态命令", {
      ...this.payload("turn_end", source),
      status: "interrupted",
    });
  }
  get hasActiveWork(): boolean {
    return this.#owner.hasActiveWork;
  }
  snapshot = (): readonly HookDiagnostic[] => this.deps.hooks.snapshot().diagnostics;
  observe = (observer: (value: HookDiagnostic) => void): (() => void) =>
    this.deps.hooks.observe(observer);
  stop(): void {
    this.#owner.stop();
  }
  drain(shutdown?: AbortSignal): Promise<void> {
    return shutdown?.aborted === false ? this.#owner.settleAccepted() : this.#owner.drain();
  }
}
