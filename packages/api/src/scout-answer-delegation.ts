import type { DelegateContext, SubtaskHandle, SubtaskResult } from "@codant/core/ant";
import { BusStorageError } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";

import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";
import { assertScoutParentContext } from "./scout-source-parent.js";
import type { ScoutParentSource } from "./scout-source-parent.js";
import type { CapturedSubtaskParent } from "./scout-subtask-authority.js";
import { assertSubtaskPlanSource } from "./scout-subtask-plan.js";
import type { SubtaskMeta } from "./scout-subtask-types.js";

type Proof = Readonly<{
  parent: CapturedSubtaskParent;
  source: ScoutParentSource;
  ids: readonly string[];
  metas: readonly SubtaskMeta[];
}>;

/** Process-local observation, never a persisted authorization or a child completion receipt. */
export class ScoutAnswerDelegation {
  readonly #proofs = new WeakMap<object, Proof>();

  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      meta: ReadonlyMap<string, SubtaskMeta>;
      assertSubmission: (meta: SubtaskMeta) => void;
      dispatchBlocked: (id: string) => boolean;
    },
  ) {}

  rememberSpawn(
    receipt: SubtaskHandle,
    parent: CapturedSubtaskParent,
    source: ScoutParentSource,
  ): void {
    if (receipt.decision === "reject" || receipt.taskId === undefined) return;
    this.#remember(receipt, parent, source, [receipt.taskId]);
  }

  rememberWait(
    receipt: SubtaskResult[],
    parent: CapturedSubtaskParent,
    source: ScoutParentSource,
    ids: readonly string[],
  ): void {
    if (
      receipt.length !== ids.length ||
      receipt.some(
        (row, index) =>
          row.taskId !== ids[index] ||
          row.cancelRequested ||
          !["pending", "claimed", "running", "completed"].includes(row.status),
      )
    )
      return;
    this.#remember(receipt, parent, source, ids);
  }

  consume(receipt: object, context: DelegateContext): boolean {
    const proof = this.#proofs.get(receipt);
    this.#proofs.delete(receipt);
    return proof !== undefined && this.#valid(proof, context);
  }

  #remember(
    receipt: object,
    parent: CapturedSubtaskParent,
    source: ScoutParentSource,
    ids: readonly string[],
  ): void {
    const metas = ids.map((id) => this.deps.meta.get(id));
    if (metas.some((meta) => meta === undefined)) return;
    const proof: Proof = {
      parent,
      source,
      ids: [...ids],
      metas: metas as SubtaskMeta[],
    };
    // Admission already returned: defer all fallible host reads until the consumer
    // has formatted the original receipt and can retain it alongside any failure.
    this.#proofs.set(receipt, proof);
  }

  #valid(proof: Proof, context: DelegateContext): boolean {
    try {
      const { parent, source } = proof;
      const root = source.huntExecutionRoot;
      if (
        source.kind !== "hunt" ||
        source.huntPlan === undefined ||
        source.huntPlan.deliverable !== "answer" ||
        root === undefined ||
        context.sourceKind !== "hunt" ||
        context.execution !== source.execution ||
        context.huntExecutionRoot !== root ||
        root.identity.taskId !== source.taskId ||
        root.identity.agentId !== parent.identity.agentId ||
        root.identity.generation !== parent.identity.generation ||
        source.execution.taskId !== source.taskId ||
        source.execution.generation !== parent.identity.generation
      )
        return false;
      HuntAcceptedTaskPlan.assert(source.huntPlan);
      parent.assertCurrent();
      assertScoutParentContext(source, context);
      for (const [index, id] of proof.ids.entries()) {
        const meta = proof.metas[index];
        if (meta === undefined || this.deps.meta.get(id) !== meta || this.deps.dispatchBlocked(id))
          return false;
        const history = this.deps.bus.delegationHistory(id);
        const task = history.task;
        const original = task.originalDelegation;
        const plan = meta.huntPlan;
        if (
          !history.sourceComplete ||
          task.parentTaskId !== source.taskId ||
          task.rootTaskId !== root.identity.rootTaskId ||
          original?.parentTaskId !== source.taskId ||
          original.parentAgentId !== parent.identity.agentId ||
          original.parentGeneration !== parent.identity.generation ||
          original.caste !== "scout" ||
          meta.caste !== "scout" ||
          meta.parentTaskId !== source.taskId ||
          meta.parentAntId !== parent.identity.agentId ||
          meta.parentSource.execution !== source.execution ||
          meta.parentSource.huntExecutionRoot !== root ||
          meta.parentSource.huntPlan !== source.huntPlan ||
          meta.writeDomain.kind !== "read-only" ||
          meta.writeDomain.targets.length !== 0 ||
          plan === undefined ||
          plan.deliverable !== "answer" ||
          plan.checkIds.length !== 0
        )
          return false;
        assertSubtaskPlanSource(plan, meta.parentSource, meta.permissionCeiling);
        this.deps.assertSubmission(meta);
        const current = this.deps.bus.executionSnapshot(id);
        const control = current.execution;
        if (
          current.status === "failed" ||
          current.status === "cancelled" ||
          control?.cancel !== undefined ||
          control?.blocked !== undefined ||
          control?.receipt?.outcome === "unknown"
        )
          return false;
      }
      parent.assertCurrent();
      return true;
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      return false;
    }
  }
}
