import { resolve } from "node:path";

import type { PheromoneBus } from "../bus/bus.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { ExecutionEffect, ExecutionLease } from "./execution-lease.js";
import type { WriteScopeRegistry } from "./write-scope.js";
import { captureWriteRoot, captureWritableTargets, resolveWriteTargets } from "./write-domain.js";
import type { WriteDomain, WriteRoot } from "./write-domain.js";
import type { WriteDomainContext } from "../context/write-domain-context.js";
import type { WorkerExecutionScope } from "./worker-execution-root.js";
import type { HuntExecutionNamespace } from "./hunt-execution-namespace.js";

export class WorkerWriteAuthority {
  readonly #bus: PheromoneBus;
  readonly id: string;
  readonly #signal: AbortSignal | (() => AbortSignal | undefined) | undefined;
  readonly #writeScope: WriteScopeRegistry | undefined;
  readonly #domain: WriteDomain | undefined;
  readonly #executionRoot: WriteRoot | undefined;
  #scopeWitness: HuntExecutionNamespace | undefined;

  constructor(
    bus: PheromoneBus,
    id: string,
    signal: AbortSignal | (() => AbortSignal | undefined) | undefined,
    writeScope: WriteScopeRegistry | undefined,
    declaration?: { domain: WriteDomain; workspaceRoot: string },
    private readonly getExecution?: () => ExecutionLease | undefined,
    private readonly assertExecutionRoot?: () => void,
    private readonly executionScope?: WorkerExecutionScope,
    private readonly originalScopeOwner?: Readonly<{
      taskId: string;
      generation: number;
      assertCurrent(): void;
    }>,
  ) {
    this.#bus = bus;
    this.id = id;
    this.#signal = signal;
    this.#writeScope = writeScope;
    if (declaration !== undefined && writeScope === undefined)
      throw new Error("子任务声明缺少原写域监督，不能开始执行");
    this.#domain = declaration?.domain;
    this.#executionRoot =
      declaration === undefined ? undefined : captureWriteRoot(declaration.workspaceRoot);
  }

  beginToolActivity(
    taskId: string,
    generation: number,
    captureLease?: (execution: ExecutionLease) => void,
  ): number | undefined {
    this.assertExecutionRoot?.();
    const execution = this.getExecution?.();
    if (execution === undefined) return undefined;
    execution.assertFor(this.#bus, taskId, this.id, generation);
    const token = execution.beginToolActivity();
    captureLease?.(execution);
    return token;
  }

  recordSafeActivity(
    taskId: string,
    generation: number,
    token: number | undefined,
    kind: "read-only" | "local",
  ): void {
    const execution = this.getExecution?.();
    execution?.assertFor(this.#bus, taskId, this.id, generation);
    if (token !== undefined) execution?.recordSafeActivity(token, kind);
  }

  recordEffect(
    taskId: string,
    generation: number,
    kind: ExecutionEffect,
    actionId: string,
    token?: number,
  ): void {
    const execution = this.getExecution?.();
    execution?.assertFor(this.#bus, taskId, this.id, generation);
    execution?.recordEffect(kind, actionId, token);
  }

  recordApprovalDenied(): void {
    this.getExecution?.()?.recordApprovalDenied();
  }

  recordEffectOutcome(actionId: string, outcome: "succeeded" | "failed" | "unknown"): void {
    this.getExecution?.()?.recordEffectOutcome(actionId, outcome);
  }

  modelContext(taskId: string): WriteDomainContext | undefined {
    return this.#domain === undefined ? undefined : { taskId, domain: this.#domain };
  }

  ownsHuntBackupDirectory(workspaceRoot: string, backupRoot: string): boolean {
    const original = this.executionScope?.execution;
    if (
      original === undefined ||
      original.executionRoot !== workspaceRoot ||
      original.backupRoot !== backupRoot
    )
      return false;
    original.assertCurrent();
    return true;
  }

  /** Host declaration is checked before approval or any command hook, without reserving IO. */
  declarationGate(
    workspaceRoot: string,
    paths: readonly string[],
    wildcard: boolean,
  ): string | undefined {
    try {
      this.#targets(workspaceRoot, paths, wildcard);
      return undefined;
    } catch (error) {
      return `文件声明拒绝：${String(error)}`;
    }
  }

  #targets(workspaceRoot: string, paths: readonly string[], wildcard: boolean) {
    this.assertExecutionRoot?.();
    const domain = this.#domain;
    if (domain?.kind === "read-only") throw new Error("侦察蚁仅只读，不能写入或执行opaque工具");
    if (wildcard && domain?.kind === "files")
      throw new Error("确切文件声明不能执行Bash、MCP或命令hook；请使用文件工具处理原声明目标");
    const root = this.#executionRoot ?? captureWriteRoot(workspaceRoot);
    if (resolve(workspaceRoot) !== root.path) throw new Error("实际执行工作区与原声明执行根不一致");
    const actual = captureWritableTargets(root, paths);
    const targets = domain === undefined ? actual : resolveWriteTargets(domain, root, paths);
    return {
      targets,
      actual,
      root,
      domains: [
        ...(domain === undefined ? [] : [domain]),
        { root, kind: "files" as const, targets: actual },
      ],
    };
  }

  /** Same admitted action preflights mutable namespace only for actually confined opaque IO. */
  async prepareScope(
    taskId?: string,
    generation?: number,
    locality: "workspace" | "global" = "global",
  ): Promise<void> {
    this.#scopeWitness = undefined;
    const assert = () => {
      this.assertExecutionRoot?.();
      const refusal = this.fence(taskId, generation);
      if (refusal !== undefined) throw new Error(refusal);
      if (taskId !== undefined && generation !== undefined)
        this.getExecution?.()?.assertFor(this.#bus, taskId, this.id, generation);
    };
    assert();
    if (locality === "workspace" && this.executionScope !== undefined) {
      const witness = await this.executionScope.preflight();
      assert();
      this.executionScope.assert(witness);
      if (witness.execution !== this.executionScope.execution)
        throw new Error("通配写域namespace不是原围猎实际执行根签发");
      this.#scopeWitness = witness;
    }
    assert();
  }

  /** Mutable IO cannot keep using its old namespace version; physical holds remain retained. */
  invalidateScope(): void {
    this.#scopeWitness = undefined;
    this.executionScope?.invalidate();
  }

  /**
   * DDD29 C2：写前栅栏（资源端 fencing——Kleppmann）：signal 中断 ∨ 租约世代失配 → 拒写。
   * 在每个写类工具执行前与文件提交前调用；失败返回错误文案（模型看到后自然收尾）。
   */
  fence(taskId: string | undefined, generation: number | undefined): string | undefined {
    const signal = typeof this.#signal === "function" ? this.#signal() : this.#signal;
    if (signal?.aborted === true) {
      return "任务已中断（取消/用户中断）：未执行写入。请直接结束，不要再尝试任何写入。";
    }
    if (taskId === undefined || generation === undefined) return undefined;
    try {
      this.assertExecutionRoot?.();
      this.#bus.assertExecution(taskId, this.id, generation);
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      return "租约已失效或任务被阻断（取消/超时/重新认领/祖先不可执行）：未执行写入。请直接结束本轮。";
    }
    return undefined;
  }

  /**
   * DDD29 B2：写所有权校验+登记：冲突→结构化错误（含持锁方）；通过→登记自身 scope。
   * bash 等无法精确识别写集合的工具走 wildcard（整个工作区——保守范围）。
   */
  scopeGate(
    taskId: string | undefined,
    generation: number | undefined,
    workspaceRoot: string,
    paths: readonly string[],
    wildcard: boolean,
    locality: "workspace" | "global" = "global",
  ): string | undefined {
    try {
      if (this.originalScopeOwner !== undefined) {
        const execution = this.getExecution?.();
        if (execution === undefined || taskId === undefined || generation === undefined)
          throw new Error("原写域能力缺少当前hook job租约，未取得写授权");
        execution.assertFor(this.#bus, taskId, this.id, generation);
        this.originalScopeOwner.assertCurrent();
      }
      const resolved = this.#targets(workspaceRoot, paths, wildcard);
      let witness: HuntExecutionNamespace | undefined;
      if (wildcard && locality === "workspace" && this.executionScope !== undefined) {
        witness = this.#scopeWitness;
        if (witness === undefined) throw new Error("原通配写域namespace尚未完成本次实际准入");
        this.executionScope.assert(witness);
        if (
          witness.execution !== this.executionScope.execution ||
          witness.scopeRoot.key !== resolved.root.key ||
          witness.scopeRoot.entity !== resolved.root.entity
        )
          throw new Error("本次通配写域与原实际执行根不一致");
        // Only an original closed preflight with independent facts can narrow the hold.
        if (!witness.independent) witness = undefined;
      }
      if (this.#domain !== undefined && (taskId === undefined || generation === undefined))
        return "子任务缺少原任务身份或执行世代，未取得文件写授权。";
      if (this.#writeScope === undefined || taskId === undefined || generation === undefined)
        return undefined;
      const conflict = this.#writeScope.acquireTargets(
        this.originalScopeOwner?.taskId ?? taskId,
        this.originalScopeOwner?.generation ?? generation,
        resolved.domains,
        resolved.targets,
        wildcard,
        witness?.scopeRoot,
        resolved.actual,
        this.#domain?.root ?? resolved.root,
        witness,
      );
      if (conflict !== undefined) {
        const followup =
          conflict.source === "child-intent"
            ? "请由已受理的必要子任务处理这些文件，当前父任务可处理其它文件。"
            : "请处理其它文件，或等待该任务的原物理资源确认退休。";
        return `文件所有权冲突：与任务 ${conflict.taskId} 持有的 ${conflict.heldPaths.join("、")} 冲突。${followup}`;
      }
      return undefined;
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      return `文件写域无法确认，未授权写入：${String(error)}`;
    }
  }
}
