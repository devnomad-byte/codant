import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { filesystemPathKey } from "../platform.js";
import type { PheromoneBus } from "../bus/bus.js";
import type { ActionIdentity } from "../bus/action-commands.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  captureWriteRoot,
  captureWriteTarget,
  refreshWriteDomain,
  resolveWriteTargets,
} from "./write-domain.js";
import type { WriteDomain, WriteRoot, WriteTarget } from "./write-domain.js";
import type { HuntExecutionNamespace } from "./hunt-execution-namespace.js";
import { WritePublicationScopes } from "./write-publication-scope.js";
import type { PublicationScopeInput } from "./write-publication-scope.js";

/** Strict logical target key; aliases and proven missing suffixes share one platform rule. */
export function normalizeClaimPath(workspaceRoot: string, p: string): string {
  return captureWriteTarget(workspaceRoot, p).key;
}

export interface ScopeConflict {
  readonly taskId: string;
  readonly heldPaths: readonly string[];
  readonly source?: "held" | "identity-unconfirmed" | "child-intent";
}

interface ScopeEntry {
  readonly taskId: string;
  generation: number | undefined;
  readonly paths: Set<string>;
  readonly entities: Set<string>;
  readonly candidates: Set<string>;
  readonly future: Set<string>;
  readonly roots: Map<string, { root: WriteRoot; targets: Map<string, WriteTarget> }>;
  wildcard: boolean;
  readonly wildcardRoots: Map<string, WriteRoot>;
  readonly wildcardNamespaces: Map<string, HuntExecutionNamespace>;
  unknown: boolean;
}

interface Declaration {
  readonly domain: WriteDomain;
  readonly ancestors: readonly string[];
  preparing: boolean;
}

type HandoffRecord = {
  readonly childId: string;
  readonly parent: ScopeEntry;
  readonly root: WriteRoot;
  readonly assertCurrent: () => void;
};

/** 进程级 scope 注册表（daemon 单例；经 ScoutRuntime 注入 worker——四注入点规则）。 */
export class WriteScopeRegistry {
  #entries = new Map<string, ScopeEntry>();
  readonly #handoffs = new Map<string, HandoffRecord>();
  readonly #declarations = new Map<string, Declaration>();
  #staleChecker: ((taskId: string, generation: number) => boolean) | undefined;
  readonly #publications = new WritePublicationScopes({
    declaration: (taskId) => this.#declarations.get(taskId),
    conflict: (target, taskId, parentIdentity) => {
      this.#refresh();
      const own = this.#entries.get(taskId);
      const parent =
        parentIdentity === undefined ? undefined : this.#entries.get(parentIdentity.taskId);
      if (own?.unknown || parent?.unknown)
        return {
          taskId: own?.unknown ? taskId : (parent?.taskId ?? taskId),
          heldPaths: ["(原执行写者关闭或实体未确认)"],
          source: "identity-unconfirmed",
        };
      if (parent !== undefined && parent.generation !== parentIdentity?.generation)
        throw new Error("publication不能借不同原世代的普通父持锁");
      const conflict = this.#conflict(
        [],
        true,
        taskId,
        undefined,
        target.scopeRoot,
        undefined,
        parent,
      );
      if (conflict !== undefined) return conflict;
      for (const entry of this.#entries.values()) {
        if (entry.taskId === taskId || entry === parent) continue;
        if (target.fileEntities.some((entity) => entry.entities.has(entity)))
          return { taskId: entry.taskId, heldPaths: [...entry.paths], source: "held" };
      }
      return undefined;
    },
  });

  capturePublication(
    input: PublicationScopeInput,
  ): Readonly<{ assertCurrent: () => void; finish: () => void }> {
    return this.#publications.capture(input);
  }

  /** Accepted queued intent constrains its original ancestors, never sibling reservations. */
  declare(taskId: string, domain: WriteDomain, ancestors: readonly string[]): void {
    if (this.#declarations.has(taskId) || this.#entries.has(taskId))
      throw new Error(`Task '${taskId}' already owns its original file declaration`);
    this.#declarations.set(taskId, {
      domain,
      ancestors: Object.freeze([...ancestors]),
      preparing: false,
    });
  }

  ancestorConflict(domain: WriteDomain, ancestors: readonly string[]): ScopeConflict | undefined {
    this.#refresh();
    if (domain.kind === "read-only") return undefined;
    return this.#conflict(
      refreshWriteDomain(domain),
      domain.kind === "workspace",
      undefined,
      ancestors,
      domain.root,
    );
  }

  reservationConflict(taskId: string): ScopeConflict | undefined {
    const declaration = this.#declarations.get(taskId);
    if (declaration === undefined) throw new Error("原子任务文件声明未登记");
    this.#refresh();
    if (declaration.domain.kind === "read-only") return undefined;
    return this.#conflict(
      refreshWriteDomain(declaration.domain),
      declaration.domain.kind === "workspace",
      taskId,
      undefined,
      declaration.domain.root,
    );
  }

  /** The synchronous dispatch ticket exists before TaskOwner setup or any preparation await. */
  reserve(taskId: string): ScopeConflict | undefined {
    const declaration = this.#declarations.get(taskId);
    if (declaration === undefined) throw new Error("原子任务文件声明未登记");
    if (declaration.preparing) return undefined;
    this.#refresh();
    const targets =
      declaration.domain.kind === "read-only" ? [] : refreshWriteDomain(declaration.domain);
    const conflict =
      declaration.domain.kind === "read-only"
        ? undefined
        : this.#conflict(
            targets,
            declaration.domain.kind === "workspace",
            taskId,
            undefined,
            declaration.domain.root,
          );
    if (conflict !== undefined) return conflict;
    if (declaration.domain.kind !== "read-only") {
      if (this.#entries.has(taskId)) throw new Error("不能覆盖原物理写预约");
      const entry = this.#evidence(
        taskId,
        targets,
        declaration.domain.kind === "workspace",
        declaration.domain.root,
      );
      this.#observe(entry, declaration.domain, targets);
      this.#entries.set(taskId, entry);
    }
    declaration.preparing = true;
    return undefined;
  }

  /** A real claim only binds the original preparing record; it cannot replace a live owner. */
  bindGeneration(taskId: string, generation: number): void {
    const declaration = this.#declarations.get(taskId);
    if (declaration === undefined) return; // Ordinary roots keep their existing dynamic scope.
    if (!declaration.preparing || !Number.isSafeInteger(generation) || generation < 1)
      throw new Error("原准备预约或实际执行世代未确认");
    if (declaration.domain.kind === "read-only") return;
    const entry = this.#entries.get(taskId);
    if (entry === undefined || (entry.generation !== undefined && entry.generation !== generation))
      throw new Error("不能覆盖原物理写域或执行世代");
    entry.generation = generation;
  }

  /** Called only by the queue's confirmed retirement; dispatched tickets belong to TaskOwner. */
  releaseQueued(taskId: string): void {
    if (!this.#declarations.get(taskId)?.preparing && !this.#entries.has(taskId))
      this.#declarations.delete(taskId);
  }

  /** bash 等无法精确识别写集合的工具：整个 workspace 通配（保守范围，DDD04 §12.4）。 */
  acquireWildcard(taskId: string, generation: number): void {
    this.#refresh();
    this.#holdWildcard(this.#entry(taskId, generation));
  }

  /** 声明文件集所有权（内部规范化——与 check 同坐标系）。 */
  acquire(
    taskId: string,
    generation: number,
    workspaceRoot: string,
    paths: readonly string[],
  ): void {
    const root = captureWriteRoot(workspaceRoot);
    const targets = paths.map((path) => captureWriteTarget(workspaceRoot, path));
    this.#observe(this.#entry(taskId, generation), { root, kind: "files", targets });
  }

  release(taskId: string): void {
    this.#publications.retire(taskId);
    this.#entries.delete(taskId);
    this.#declarations.delete(taskId);
  }

  /** 指定任务外的持锁冲突（先惰性清世代过期持有者）。 */
  check(
    workspaceRoot: string,
    paths: readonly string[],
    excludeTaskId?: string,
    wildcard = false,
  ): ScopeConflict | undefined {
    this.#refresh();
    const targets = paths.map((path) => captureWriteTarget(workspaceRoot, path));
    return this.#checkTargets(targets, excludeTaskId, wildcard, captureWriteRoot(workspaceRoot));
  }

  /** One synchronous resource grant consumes logical and actual-IO identity evidence together. */
  acquireTargets(
    taskId: string,
    generation: number,
    domains: readonly WriteDomain[],
    targets: readonly WriteTarget[],
    wildcard: boolean,
    executionRoot?: WriteRoot,
    executionTargets: readonly WriteTarget[] = targets,
    logicalRoot?: WriteRoot,
    namespace?: HuntExecutionNamespace,
  ): ScopeConflict | undefined {
    this.#refresh();
    if (executionRoot !== undefined) this.#assertRoot(executionRoot);
    namespace?.assertCurrent();
    // Fresh metadata alone cannot retire an earlier opaque writer or its unknown hold.
    if (wildcard && this.#entries.get(taskId)?.unknown === true) {
      executionRoot = undefined;
      namespace = undefined;
    }
    const conflict = this.#checkTargets(
      [...targets, ...executionTargets],
      taskId,
      wildcard,
      executionRoot,
      logicalRoot,
      namespace,
    );
    if (conflict !== undefined) return conflict;
    const entry = this.#entry(taskId, generation);
    for (const domain of domains) this.#observe(entry, domain, domain.targets);
    this.#append(entry, targets);
    if (wildcard) this.#holdWildcard(entry, executionRoot, namespace);
    return undefined;
  }

  /** Only an original host delegation may borrow its parent's private tree; model grants never use this. */
  captureHandoff(input: {
    bus: PheromoneBus;
    parentExecution: ExecutionLease;
    childExecution: ExecutionLease;
    parentRoot: HuntExecutionRoot;
    childRoot: HuntExecutionRoot;
    parentNamespace: HuntExecutionNamespace;
    action: Readonly<ActionIdentity>;
    changedPaths: readonly string[];
    assertOriginal: () => void;
    assertResources: () => void;
  }): Readonly<{ assertCurrent: () => void; finish: (fresh: HuntExecutionNamespace) => void }> {
    const { bus, parentRoot, childRoot, parentNamespace, action } = input;
    const childId = childRoot.identity.taskId,
      parentId = parentRoot.identity.taskId;
    const declaration = this.#declarations.get(childId);
    const originalSource = bus.delegationHistory(childId);
    const original = originalSource.task.originalDelegation;
    if (
      original === undefined ||
      declaration === undefined ||
      !declaration.preparing ||
      declaration.ancestors[0] !== parentId ||
      !isDeepStrictEqual(declaration.domain, original.writeDomain)
    )
      throw new Error("交接缺同registry原必要子声明和持久委派");
    const sourceSignature = createHash("sha256")
      .update(
        JSON.stringify({
          original,
          attempt: originalSource.task.retryAttempt,
          parent: originalSource.task.parentTaskId,
          root: originalSource.task.rootTaskId,
        }),
      )
      .digest("hex");
    const assertAuthority = (): void => {
      input.assertOriginal();
      input.parentExecution.assertFor(
        bus,
        parentId,
        parentRoot.identity.agentId,
        parentRoot.identity.generation,
      );
      input.childExecution.assertFor(
        bus,
        childId,
        childRoot.identity.agentId,
        childRoot.identity.generation,
      );
      parentRoot.assertCurrent();
      childRoot.assertCurrent();
      const current = bus.delegationHistory(childId),
        attempt = current.task.retryAttempt;
      const expectedParentAgent = attempt?.agentId ?? original.parentAgentId;
      const expectedParentGeneration = attempt?.generation ?? original.parentGeneration;
      if (
        !current.sourceComplete ||
        current.identity?.agentId !== childRoot.identity.agentId ||
        current.identity.generation !== childRoot.identity.generation ||
        current.task.parentTaskId !== parentId ||
        current.task.rootTaskId !== parentRoot.identity.rootTaskId ||
        childRoot.identity.parentTaskId !== parentId ||
        parentRoot.identity.agentId !== expectedParentAgent ||
        parentRoot.identity.generation !== expectedParentGeneration ||
        original.intentId !== childRoot.identity.intentId ||
        filesystemPathKey(resolve(childRoot.sourceExecutionRoot)) !==
          filesystemPathKey(resolve(parentRoot.executionRoot)) ||
        filesystemPathKey(resolve(childRoot.semanticRoot)) !==
          filesystemPathKey(resolve(parentRoot.semanticRoot)) ||
        !bus.taskGet(parentId).task.dependencies.includes(childId) ||
        this.#declarations.get(childId) !== declaration ||
        sourceSignature !==
          createHash("sha256")
            .update(
              JSON.stringify({
                original: current.task.originalDelegation,
                attempt,
                parent: current.task.parentTaskId,
                root: current.task.rootTaskId,
              }),
            )
            .digest("hex")
      )
        throw new Error("交接原谱系、有效attempt、声明或父子实际映射已变化");
      const active = bus.executionSnapshot(childId).execution?.activeAction;
      if (
        active?.kind !== "merge" ||
        active.actionId !== action.actionId ||
        active.agentId !== action.agentId ||
        active.generation !== action.generation ||
        active.fingerprint !== action.fingerprint ||
        !active.resources.some(
          (resource) =>
            resource.kind === "path" &&
            resource.scope === "tree" &&
            resource.key === parentNamespace.scopeRoot.key,
        ) ||
        bus.executionSnapshot(parentId).execution?.activeAction !== undefined
      )
        throw new Error("原child merge没有独占原父实际tree或父仍有在途动作");
      bus.assertAction(childId, action);
    };
    assertAuthority();
    this.#refresh();
    parentNamespace.assertCurrent();
    if (!parentNamespace.independent || parentNamespace.execution !== parentRoot)
      throw new Error("原父完整namespace未确认独立，不能借隔离区scope");
    const root = parentNamespace.scopeRoot;
    this.#assertRoot(root);
    if (declaration.domain.kind === "read-only" && input.changedPaths.length > 0)
      throw new Error("原侦察子声明只读，完整成果不能形成写入交接");
    for (const path of input.changedPaths)
      if (
        !path ||
        path.includes("\0") ||
        !this.#contains(root, resolve(root.path, path)) ||
        resolve(root.path, path) === root.path
      )
        throw new Error("原候选变化路径越出父实际执行树");
    if (declaration.domain.kind === "files")
      resolveWriteTargets(declaration.domain, root, input.changedPaths);
    let parent = this.#entries.get(parentId);
    if (parent === undefined) {
      parent = this.#entry(parentId, parentRoot.identity.generation);
      this.#holdWildcard(parent, root, parentNamespace);
    }
    if (parent.unknown || parent.generation !== parentRoot.identity.generation)
      throw new Error("原父scope或实体仍unknown，不能借用或释放");
    const conflict = this.#conflict([], true, childId, undefined, root, parentNamespace, parent);
    if (conflict !== undefined)
      throw new Error("交接实际父tree仍与其它原owner相交", { cause: conflict });
    const originalParent = parent;
    let finished = false;
    const assertCurrent = (): void => {
      if (finished || this.#entries.get(parentId) !== originalParent || originalParent.unknown)
        throw new Error("原交接scope已完成、退休或转为unknown");
      this.#assertRoot(root);
      assertAuthority();
    };
    const record: HandoffRecord = { childId, parent: originalParent, root, assertCurrent };
    if (this.#handoffs.has(childId)) throw new Error("原child交接不得重派");
    this.#handoffs.set(childId, record);
    return Object.freeze({
      assertCurrent,
      finish: (fresh: HuntExecutionNamespace): void => {
        input.assertOriginal();
        input.assertResources();
        fresh.assertCurrent();
        this.#assertRoot(root);
        const receipt = bus.executionSnapshot(childId).execution?.receipt;
        if (
          this.#handoffs.get(childId) !== record ||
          this.#entries.get(parentId) !== originalParent ||
          fresh.execution !== parentRoot ||
          !fresh.independent ||
          fresh.scopeRoot.key !== root.key ||
          fresh.scopeRoot.entity !== root.entity ||
          receipt?.actionId !== action.actionId ||
          receipt.agentId !== action.agentId ||
          receipt.generation !== action.generation ||
          receipt.fingerprint !== action.fingerprint ||
          receipt.outcome === "unknown" ||
          bus.executionSnapshot(childId).execution?.activeAction !== undefined
        )
          throw new Error("原交接关闭、receipt或新父namespace未确认，保持原scope");
        for (const [key, witness] of originalParent.wildcardNamespaces)
          if (witness.execution === parentRoot) originalParent.wildcardNamespaces.set(key, fresh);
        for (const entity of fresh.fileEntities) originalParent.entities.add(entity);
        finished = true;
        this.#handoffs.delete(childId);
      },
    });
  }

  #checkTargets(
    targets: readonly WriteTarget[],
    excludeTaskId?: string,
    wildcard = false,
    executionRoot?: WriteRoot,
    logicalRoot?: WriteRoot,
    namespace?: HuntExecutionNamespace,
  ): ScopeConflict | undefined {
    const held = this.#conflict(
      targets,
      wildcard,
      excludeTaskId,
      undefined,
      executionRoot,
      namespace,
    );
    if (held !== undefined) return held;
    for (const [taskId, declaration] of this.#declarations) {
      if (
        excludeTaskId === undefined ||
        !declaration.ancestors.includes(excludeTaskId) ||
        declaration.domain.kind === "read-only"
      )
        continue;
      let intended: readonly WriteTarget[];
      try {
        intended = refreshWriteDomain(declaration.domain);
      } catch {
        return { taskId, heldPaths: ["(必要子声明真实目标未确认)"], source: "child-intent" };
      }
      const entry = this.#evidence(
        taskId,
        intended,
        declaration.domain.kind === "workspace",
        declaration.domain.root,
      );
      // A necessary child declares semantic files, even when its parent executes privately.
      if (this.#intersects(entry, targets, wildcard, logicalRoot ?? executionRoot))
        return { taskId, heldPaths: [...entry.paths], source: "child-intent" };
    }
    return undefined;
  }

  /** 注入世代校验（scout runtime 提供：查 bus 租约持有；失配=惰性剔除）。 */
  setStaleChecker(checker: (taskId: string, generation: number) => boolean): void {
    this.#staleChecker = checker;
  }

  /** 测试/诊断：当前持有视图。 */
  snapshot(): readonly { taskId: string; wildcard: boolean; paths: readonly string[] }[] {
    return [...this.#entries.values()].map((e) => ({
      taskId: e.taskId,
      wildcard: e.wildcard,
      paths: [...e.paths],
    }));
  }

  #entry(taskId: string, generation?: number): ScopeEntry {
    let entry = this.#entries.get(taskId);
    if (entry !== undefined) {
      if (generation !== undefined && entry.generation !== generation)
        throw new Error("实际写入世代不能覆盖原准备或物理owner");
      return entry;
    }
    if (generation !== undefined && this.#declarations.has(taskId))
      throw new Error("必要子任务尚无已绑定的原物理写预约");
    entry = this.#evidence(taskId, [], false);
    entry.generation = generation;
    this.#entries.set(taskId, entry);
    return entry;
  }

  #evidence(
    taskId: string,
    targets: readonly WriteTarget[],
    wildcard: boolean,
    root?: WriteRoot,
  ): ScopeEntry {
    const entry: ScopeEntry = {
      taskId,
      generation: undefined,
      paths: new Set(),
      entities: new Set(),
      candidates: new Set(),
      future: new Set(),
      roots: new Map(),
      wildcard: false,
      wildcardRoots: new Map(),
      wildcardNamespaces: new Map(),
      unknown: false,
    };
    this.#append(entry, targets);
    // Queued intent reserves semantic names; it does not authorize opaque physical IO.
    if (wildcard) {
      entry.wildcard = true;
      if (root === undefined || root.entity === undefined) entry.unknown = true;
      else entry.wildcardRoots.set(root.path, root);
    }
    return entry;
  }

  #append(entry: ScopeEntry, targets: readonly WriteTarget[]): void {
    for (const target of targets) {
      entry.paths.add(target.key);
      for (const entity of target.entities) entry.entities.add(entity);
      for (const candidate of target.candidates) {
        entry.candidates.add(candidate);
        if (target.missing) entry.future.add(candidate);
      }
      entry.unknown ||= target.unknownEntity;
    }
  }

  #observe(entry: ScopeEntry, domain: WriteDomain, targets = refreshWriteDomain(domain)): void {
    let group = entry.roots.get(domain.root.path);
    if (group === undefined) {
      group = { root: domain.root, targets: new Map() };
      entry.roots.set(domain.root.path, group);
    }
    for (const target of domain.targets)
      for (const alias of target.aliases)
        if (!group.targets.has(alias))
          group.targets.set(alias, { ...target, path: alias, aliases: [alias] });
    this.#append(entry, targets);
  }

  #intersects(
    entry: ScopeEntry,
    targets: readonly WriteTarget[],
    wildcard: boolean,
    root?: WriteRoot,
    namespace?: HuntExecutionNamespace,
  ): boolean {
    if (
      entry.unknown ||
      targets.some((target) => target.unknownEntity) ||
      (wildcard && (root === undefined || root.entity === undefined))
    )
      return true;
    if (namespace?.fileEntities.some((entity) => entry.entities.has(entity))) return true;
    for (const held of entry.wildcardRoots.values()) {
      if (targets.some((target) => this.#contains(held, target.key))) return true;
      if (
        wildcard &&
        root !== undefined &&
        (held.entity === root.entity ||
          this.#contains(held, root.key) ||
          this.#contains(root, held.key))
      )
        return true;
    }
    if (wildcard && root !== undefined && [...entry.paths].some((key) => this.#contains(root, key)))
      return true;
    return targets.some(
      (target) =>
        entry.paths.has(target.key) ||
        target.entities.some((entity) => entry.entities.has(entity)) ||
        target.candidates.some(
          (candidate) =>
            entry.future.has(candidate) || (target.missing && entry.candidates.has(candidate)),
        ),
    );
  }

  #conflict(
    targets: readonly WriteTarget[],
    wildcard: boolean,
    exclude?: string,
    ancestors?: readonly string[],
    executionRoot?: WriteRoot,
    namespace?: HuntExecutionNamespace,
    borrowedParent?: ScopeEntry,
  ): ScopeConflict | undefined {
    for (const entry of this.#entries.values()) {
      if (
        entry.taskId === exclude ||
        entry === borrowedParent ||
        (ancestors !== undefined && !ancestors.includes(entry.taskId))
      )
        continue;
      if (this.#intersects(entry, targets, wildcard, executionRoot, namespace))
        return {
          taskId: entry.taskId,
          heldPaths: entry.unknown
            ? ["(实体未确认：所有写者排他)"]
            : entry.wildcard
              ? [...entry.wildcardRoots.values()].map((root) => `(整个执行工作区：${root.path})`)
              : [...entry.paths],
          source: entry.unknown ? "identity-unconfirmed" : "held",
        };
    }
    for (const handoff of this.#handoffs.values()) {
      if (handoff.childId === exclude) continue;
      try {
        handoff.assertCurrent();
      } catch {
        return {
          taskId: handoff.childId,
          heldPaths: ["(原交接未确认：所有写者排他)"],
          source: "identity-unconfirmed",
        };
      }
      if (
        targets.some((target) => this.#contains(handoff.root, target.key)) ||
        (wildcard &&
          (executionRoot === undefined ||
            this.#contains(handoff.root, executionRoot.key) ||
            this.#contains(executionRoot, handoff.root.key)))
      )
        return { taskId: handoff.childId, heldPaths: [handoff.root.path], source: "held" };
    }
    return this.#publications.conflict(targets, wildcard, executionRoot, exclude);
  }

  #contains(root: WriteRoot, key: string): boolean {
    const child = relative(root.key, key);
    return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
  }

  #assertRoot(root: WriteRoot): void {
    const current = captureWriteRoot(root.path);
    if (current.key !== root.key || (root.entity !== undefined && current.entity !== root.entity))
      throw new Error("原通配写域的真实执行根已变化");
  }

  #holdWildcard(entry: ScopeEntry, root?: WriteRoot, namespace?: HuntExecutionNamespace): void {
    entry.wildcard = true;
    if (root === undefined || root.entity === undefined || namespace?.independent !== true) {
      entry.unknown = true;
      return;
    }
    try {
      namespace.assertCurrent();
      this.#assertRoot(root);
      if (namespace.scopeRoot.key !== root.key || namespace.scopeRoot.entity !== root.entity)
        throw new Error("通配写域缺少同一实际执行根的原namespace证据");
    } catch (error) {
      entry.unknown = true;
      throw error;
    }
    entry.wildcardRoots.set(root.path, root);
    entry.wildcardNamespaces.set(root.path, namespace);
    for (const entity of namespace.fileEntities) entry.entities.add(entity);
  }

  /** New inode observations accumulate before a caller can receive a write/reservation grant. */
  #refresh(): void {
    this.#sweepStale();
    for (const entry of this.#entries.values()) {
      const handoff = [...this.#handoffs.values()].find((value) => value.parent === entry);
      if (handoff !== undefined) {
        try {
          handoff.assertCurrent();
        } catch {
          entry.unknown = true;
        }
      }
      for (const witness of handoff === undefined ? entry.wildcardNamespaces.values() : []) {
        try {
          witness.assertCurrent();
        } catch {
          entry.unknown = true;
        }
      }
      for (const root of entry.wildcardRoots.values()) {
        try {
          this.#assertRoot(root);
        } catch {
          entry.unknown = true;
        }
      }
      for (const group of entry.roots.values()) {
        try {
          this.#append(
            entry,
            refreshWriteDomain({
              root: group.root,
              kind: "files",
              targets: [...group.targets.values()],
            }),
          );
        } catch {
          entry.unknown = true; // Original paths/entities remain held until physical retirement.
        }
      }
    }
  }

  #sweepStale(): void {
    if (this.#staleChecker === undefined) return;
    for (const entry of [...this.#entries.values()]) {
      if (entry.generation !== undefined && this.#staleChecker(entry.taskId, entry.generation)) {
        this.#entries.delete(entry.taskId);
      }
    }
  }
}
