import type { HookCommandExecutor, HookCommandResult, HookPayload } from "../hooks.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { ExecPolicyManager } from "../sandbox/policy-manager.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { constrainPermissionMode } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { WorkerDeps } from "./worker-types.js";
import type { WorkerExecutionRoot } from "./worker-execution-root.js";
import type { WorkerToolExecution } from "./worker-tool-execution.js";
import type { LifecycleHookSource } from "./lifecycle-hook-owner.js";
import { WorkerWriteAuthority } from "./worker-write-authority.js";
import { executeWorkerHook } from "./worker-hook-execution.js";
import { sessionInitialization } from "./session-init-owner.js";
import { workerCaste } from "./worker-role.js";

/** Same Worker capabilities, with an independent lease/authority rather than borrowed active fields. */
export class WorkerLifecycleHooks {
  constructor(
    private readonly original: WorkerDeps,
    private readonly host: {
      id: string;
      root: WorkerExecutionRoot;
      active: () => ExecutionLease | undefined;
      mode: (taskId?: string) => PermissionMode;
      policy: () => Promise<ExecPolicyManager>;
      sandbox: () => SandboxManager;
      compact: WorkerToolExecution["executeOwnedHook"];
    },
  ) {}

  source(
    sessionId: string,
    mode: PermissionMode,
    originalExecution?: ExecutionLease,
  ): LifecycleHookSource {
    const taskId = originalExecution?.taskId;
    const bound = constrainPermissionMode(
      mode,
      taskId === undefined ? undefined : this.original.bus.permissionCeilingForTask(taskId),
    );
    const provenance =
      taskId === undefined
        ? {}
        : { taskId, rootTaskId: this.original.bus.taskGet(taskId).task.rootTaskId };
    const assertCurrent = (): void => {
      this.original.signal?.throwIfAborted();
      this.host.root.assertCurrent();
      if (originalExecution !== undefined)
        originalExecution.assertFor(
          this.original.bus,
          originalExecution.taskId,
          this.host.id,
          originalExecution.generation,
        );
    };
    assertCurrent();
    const init = sessionInitialization(originalExecution);
    const signal = originalExecution?.signal ?? this.original.signal;
    const originalScopeOwner =
      originalExecution === undefined
        ? undefined
        : Object.freeze({
            taskId: originalExecution.taskId,
            generation: originalExecution.generation,
            assertCurrent: (): void => {
              assertCurrent();
              if (originalExecution.activity.unknownEffects > 0)
                throw new Error("原父执行资源未确认，不能启动通知命令");
            },
          });
    return Object.freeze({
      agentId: this.host.id,
      workspaceRoot: this.original.workspaceRoot,
      sessionId,
      mode: bound,
      ...provenance,
      ...(signal === undefined ? {} : { signal }),
      assertCurrent,
      currentMode: (): PermissionMode => {
        assertCurrent();
        return constrainPermissionMode(bound, this.host.mode(taskId));
      },
      executor: (
        execution: ExecutionLease,
        generation: number,
        jobMode: PermissionMode,
        approval: boolean,
        source: Pick<LifecycleHookSource, "assertCurrent" | "currentMode">,
      ): HookCommandExecutor => {
        const signal = execution.signal;
        const assertSource = (): void => {
          source.assertCurrent();
          execution.assertFor(this.original.bus, execution.taskId, this.host.id, generation);
        };
        const authority = new WorkerWriteAuthority(
          this.original.bus,
          this.host.id,
          signal,
          this.original.writeScope,
          this.original.writeDomain === undefined
            ? undefined
            : {
                domain: this.original.writeDomain,
                workspaceRoot: this.original.workspaceRoot,
              },
          () => execution,
          assertSource,
          this.host.root.scope,
          originalScopeOwner,
        );
        const grants = new Map<string, string>();
        return (entry, payload, options) => {
          assertSource();
          if (init !== undefined)
            return Promise.resolve({
              code: null,
              stdout: "",
              stderr: "原create-only执行不允许命令hook",
              timedOut: false,
              outcome: "failed",
            });
          return executeWorkerHook(
            {
              bus: this.original.bus,
              id: this.host.id,
              caste: workerCaste(this.original.caste),
              workspaceRoot: this.original.workspaceRoot,
              signal,
              authority,
              grants,
              bashPolicy: this.host.policy,
              sandbox: this.host.sandbox,
              approvalHandler: approval ? this.original.approvalHandler : undefined,
              proxyEnv: this.original.proxyEnv,
              ...(this.original.network === undefined ? {} : { network: this.original.network }),
              getExecution: () => execution,
              getExecutionPermissionMode: (owner) => {
                if (owner !== execution) throw new Error("原生命周期 hook 执行者已变化");
                assertSource();
                return constrainPermissionMode(jobMode, source.currentMode?.() ?? "plan");
              },
              assertCurrent: assertSource,
            },
            entry,
            payload,
            execution.taskId,
            generation,
            constrainPermissionMode(jobMode, bound),
            { ...options, signal: AbortSignal.any([options.signal, signal]) },
          );
        };
      },
    });
  }

  async compact(
    execution: ExecutionLease,
    generation: number,
    entry: Parameters<HookCommandExecutor>[0],
    payload: HookPayload,
    options: Parameters<HookCommandExecutor>[2],
    assertOriginal?: () => void,
  ): Promise<HookCommandResult> {
    let operation: Promise<HookCommandResult>;
    try {
      const signal = AbortSignal.any([
        options.signal,
        execution.signal,
        ...(this.original.signal === undefined ? [] : [this.original.signal]),
      ]);
      const assertSource = (): void => {
        signal.throwIfAborted();
        assertOriginal?.();
        execution.assertFor(this.original.bus, execution.taskId, this.host.id, generation);
        const active = this.host.active();
        if (active !== undefined && active !== execution)
          throw new Error("Compaction does not own this worker's active execution");
        this.host.root.assertCurrent();
      };
      assertSource();
      const authority = new WorkerWriteAuthority(
        this.original.bus,
        this.host.id,
        signal,
        this.original.writeScope,
        this.original.writeDomain === undefined
          ? undefined
          : { domain: this.original.writeDomain, workspaceRoot: this.original.workspaceRoot },
        () => execution,
        assertSource,
        this.host.root.scope,
      );
      operation = this.host.compact(
        {
          authority,
          getExecution: () => execution,
          getExecutionPermissionMode: (owner) => {
            if (owner !== execution) throw new Error("原压缩 hook 执行者已变化");
            assertSource();
            return this.host.mode(execution.taskId);
          },
          assertCurrent: assertSource,
        },
        entry,
        payload,
        execution.taskId,
        generation,
        this.host.mode(execution.taskId),
        { ...options, signal },
      );
    } catch (cause) {
      if (cause instanceof BusStorageError) throw cause;
      return {
        code: null,
        stdout: "",
        stderr: "压缩 hook 执行准备失败，命令未派发",
        timedOut: false,
        outcome: "failed",
        preparationFailure: { cause },
      };
    }
    // The caller checks its next business boundary; a received physical result stays intact.
    return await operation;
  }
}
