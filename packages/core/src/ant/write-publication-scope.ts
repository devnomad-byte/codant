import { isDeepStrictEqual } from "node:util";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { filesystemPathKey } from "../platform.js";
import type { PheromoneBus } from "../bus/bus.js";
import type { ActionIdentity } from "../bus/action-commands.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { HuntPublicationTarget } from "./hunt-publication-target.js";
import type { HuntPublicationPlan } from "./hunt-publication-plan.js";
import type { WriteDomain, WriteRoot, WriteTarget } from "./write-domain.js";
import type { ScopeConflict } from "./write-scope.js";

export type PublicationScopeInput = {
  bus: PheromoneBus;
  execution: ExecutionLease;
  target: HuntPublicationTarget;
  plan: HuntPublicationPlan;
  action: Readonly<ActionIdentity>;
  declaration: WriteDomain;
  parent?: { taskId: string; execution: ExecutionLease; assertCurrent: () => void };
  assertOriginal: () => void;
  assertResources: () => void;
};
type HeldPublication = {
  input: PublicationScopeInput;
  assertCurrent: () => void;
};

/** Exact user-target holds supplement the existing registry; they do not grant Worker tool access. */
export class WritePublicationScopes {
  readonly #held = new Map<string, HeldPublication>();
  constructor(
    private readonly registry: {
      declaration: (
        taskId: string,
      ) => { domain: WriteDomain; ancestors: readonly string[]; preparing: boolean } | undefined;
      conflict: (
        target: HuntPublicationTarget,
        taskId: string,
        parent?: { taskId: string; generation: number },
      ) => ScopeConflict | undefined;
    },
  ) {}

  capture(
    input: PublicationScopeInput,
  ): Readonly<{ assertCurrent: () => void; finish: () => void }> {
    const { target, plan, bus, execution, action, declaration } = input;
    const candidate = plan.candidate,
      identity = candidate.identity,
      taskId = identity.taskId;
    const original = bus.delegationHistory(taskId);
    const registered = this.registry.declaration(taskId);
    const parent = input.parent;
    if (
      target.purpose !== "publication" ||
      target.candidate !== candidate ||
      filesystemPathKey(plan.semanticRoot) !== target.scopeRoot.key ||
      declaration.root.key !== target.scopeRoot.key ||
      this.#held.has(taskId)
    )
      throw new Error("本次publication缺同候选/原semantic root或原scope已持有");
    if (
      filesystemPathKey(plan.backupParent.path) !== filesystemPathKey(dirname(plan.semanticRoot)) ||
      filesystemPathKey(dirname(plan.backupRoot)) !== filesystemPathKey(plan.backupParent.path) ||
      basename(plan.backupRoot) !== ".codant-publication-" + plan.publicationId ||
      !isDeepStrictEqual(plan.backupParent.version, target.backupParent.version) ||
      plan.backupParent.namesSHA256 !== target.backupParent.namesSHA256
    )
      throw new Error("publication保留目录缺同已批准精确外parent位置/版本");
    if (identity.parentTaskId !== null) {
      if (
        parent?.taskId !== identity.parentTaskId ||
        original.task.originalDelegation === undefined ||
        registered === undefined ||
        !registered.preparing ||
        registered.ancestors[0] !== parent.taskId ||
        !isDeepStrictEqual(registered.domain, declaration) ||
        !isDeepStrictEqual(original.task.originalDelegation.writeDomain, declaration)
      )
        throw new Error("普通父publication缺同持久委派、原声明和真实父owner");
    } else if (parent !== undefined) throw new Error("根publication不能借另一任务的父scope");
    if (declaration.kind === "read-only" && plan.operations.length !== 0)
      throw new Error("原只读声明不能借新集成审批扩大为写任务");
    const authorized = new Set(declaration.targets.map((value) => value.key));
    for (const operation of plan.operations) {
      const path = resolve(target.scopeRoot.path, operation.path);
      const rel = relative(target.scopeRoot.path, path);
      if (
        rel === ".." ||
        rel.startsWith(".." + sep) ||
        isAbsolute(rel) ||
        (rel === "" && !(operation.kind === "mode" && operation.next?.type === "directory"))
      )
        throw new Error("publication操作越出原用户现场或替换root");
      if (declaration.kind !== "files") continue;
      const key = filesystemPathKey(path);
      // Only new ancestors needed by the exact declared leaves are implicit directory creation.
      const newAncestor =
        operation.kind === "add" &&
        operation.next?.type === "directory" &&
        declaration.targets.some((leaf) => leaf.key.startsWith(key + "/"));
      if (
        !newAncestor &&
        (!authorized.has(key) ||
          operation.original?.type === "directory" ||
          operation.next?.type === "directory")
      )
        throw new Error("publication变化不在原子任务确切文件声明中");
    }
    const sourceSignature = JSON.stringify({
      original: original.task.originalDelegation,
      attempt: original.task.retryAttempt,
      parent: original.task.parentTaskId,
      root: original.task.rootTaskId,
    });
    let borrowedParent: { taskId: string; generation: number } | undefined;
    if (parent !== undefined) {
      const agentId =
        original.task.retryAttempt?.agentId ?? original.task.originalDelegation?.parentAgentId;
      const generation =
        original.task.retryAttempt?.generation ??
        original.task.originalDelegation?.parentGeneration;
      if (agentId === undefined || generation === undefined)
        throw new Error("publication原普通父缺同委派实际世代身份");
      parent.execution.assertFor(bus, parent.taskId, agentId, generation);
      borrowedParent = { taskId: parent.taskId, generation };
    }
    const assertCurrent = (): void => {
      input.assertOriginal();
      target.assertCurrent();
      execution.assertFor(bus, taskId, identity.agentId, identity.generation);
      const now = bus.delegationHistory(taskId);
      if (
        !now.sourceComplete ||
        now.identity?.agentId !== identity.agentId ||
        now.identity.generation !== identity.generation ||
        sourceSignature !==
          JSON.stringify({
            original: now.task.originalDelegation,
            attempt: now.task.retryAttempt,
            parent: now.task.parentTaskId,
            root: now.task.rootTaskId,
          }) ||
        this.registry.declaration(taskId) !== registered
      )
        throw new Error("本次publication原谱系、世代或委派声明变化");
      if (parent !== undefined) {
        parent.assertCurrent();
        parent.execution.assertCurrent();
        if (bus.executionSnapshot(parent.taskId).execution?.activeAction !== undefined)
          throw new Error("原普通父仍有在途动作，不能发布子成果");
      }
      const active = bus.executionSnapshot(taskId).execution?.activeAction;
      if (
        active?.kind !== "merge" ||
        active.actionId !== action.actionId ||
        active.fingerprint !== plan.fingerprint ||
        action.fingerprint !== plan.fingerprint ||
        !active.resources.some(
          (resource) =>
            resource.kind === "path" &&
            resource.scope === "tree" &&
            resource.key === target.scopeRoot.key,
        ) ||
        !active.resources.some(
          (resource) =>
            resource.kind === "path" &&
            resource.scope === "tree" &&
            resource.key === filesystemPathKey(plan.backupRoot),
        )
      )
        throw new Error("publication缺本次获准merge对原target的独占动作");
      bus.assertAction(taskId, action);
    };
    assertCurrent();
    const conflict = this.registry.conflict(target, taskId, borrowedParent);
    if (conflict !== undefined)
      throw new Error("原用户现场或真实文件实体仍被另一owner持有", { cause: conflict });
    const held: HeldPublication = { input, assertCurrent };
    this.#held.set(taskId, held);
    return Object.freeze({
      assertCurrent: () => {
        if (this.#held.get(taskId) !== held) throw new Error("原publication scope已退休或替换");
        assertCurrent();
      },
      finish: () => {
        input.assertOriginal();
        input.assertResources();
        target.assertCurrent();
        const receipt = bus.executionSnapshot(taskId).execution?.receipt;
        if (
          this.#held.get(taskId) !== held ||
          receipt?.actionId !== action.actionId ||
          receipt.agentId !== identity.agentId ||
          receipt.generation !== identity.generation ||
          receipt.fingerprint !== plan.fingerprint ||
          receipt.outcome !== "succeeded" ||
          bus.executionSnapshot(taskId).execution?.activeAction !== undefined
        )
          throw new Error("本次publication物理关闭或成功receipt缺失，保原scope");
        this.#held.delete(taskId);
      },
    });
  }

  conflict(
    targets: readonly WriteTarget[],
    wildcard: boolean,
    root?: WriteRoot,
    exclude?: string,
  ): ScopeConflict | undefined {
    for (const [taskId, held] of this.#held) {
      if (taskId === exclude) continue;
      const target = held.input.target,
        key = target.scopeRoot.key;
      const contains = (parent: string, child: string): boolean =>
        child === parent || child.startsWith(parent + "/");
      if (
        targets.some(
          (value) =>
            contains(key, value.key) ||
            value.entities.some((entity) => target.fileEntities.includes(entity)),
        ) ||
        (wildcard && (root === undefined || contains(key, root.key) || contains(root.key, key)))
      )
        return { taskId, heldPaths: [target.scopeRoot.path], source: "held" };
    }
    return undefined;
  }
  retire(taskId: string): void {
    // Caller is the same TaskOwner retirement, after its original action/resources converge.
    this.#held.delete(taskId);
  }
}
