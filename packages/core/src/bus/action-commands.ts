import type { Clock } from "./clock.js";
import type { BusCommands, CommandDraft } from "./command-draft.js";
import { actionReceiptSchema, type ExecutionControl } from "./execution-state.js";
import type { LeaseCommands } from "./lease-commands.js";
import { BusError } from "./signals.js";
import { TERMINAL_STATUSES } from "./task.js";
import type { TaskCard } from "./task.js";

type ActiveAction = NonNullable<ExecutionControl["activeAction"]>;
type Resource = ActiveAction["resources"][number];
export type ActionRequest = Omit<ActiveAction, "startedAt">;
export type ActionReceipt = Omit<
  NonNullable<ExecutionControl["receipt"]>,
  "settledAt" | "policySource"
>;
type Approval = NonNullable<ExecutionControl["approval"]>;
export type ApprovalRequest = Omit<
  Extract<Approval, { state: "pending" }>,
  "state" | "createdAt" | "expiresAt"
>;
export type ApprovalDecision = ApprovalRequest & {
  decision: Extract<Approval, { state: "decided" }>["decision"];
};
export type SessionGrant = ApprovalRequest & { grantId: string };
export type ActionPermit = { kind: "policy" } | { kind: "approval"; approvalId: string };
export type ActionIdentity = Pick<
  ActiveAction,
  "actionId" | "agentId" | "generation" | "fingerprint"
>;

export class ActionResourceConflict extends BusError {
  readonly holder: Readonly<ActionIdentity>;

  constructor(
    readonly holderTaskId: string,
    active: ActionIdentity,
  ) {
    super("invalidTaskState", `Resources remain occupied by task '${holderTaskId}'`);
    const { actionId, agentId, generation, fingerprint } = active;
    this.holder = Object.freeze({ actionId, agentId, generation, fingerprint });
  }
}

function sameIdentity(left: ActionIdentity | undefined, right: ActionIdentity): boolean {
  return (
    left !== undefined &&
    left.actionId === right.actionId &&
    left.agentId === right.agentId &&
    left.generation === right.generation &&
    left.fingerprint === right.fingerprint
  );
}

function intersects(left: Resource, right: Resource): boolean {
  if (left.kind === "global" || right.kind === "global") return true;
  const contains = (parent: string, child: string) =>
    child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
  return (
    left.key === right.key ||
    (left.scope === "tree" && contains(left.key, right.key)) ||
    (right.scope === "tree" && contains(right.key, left.key))
  );
}

/** Durable execution authority. All checks and action facts share the same write transaction. */
export class ActionCommands {
  readonly #settlementWaiters = new Map<string, Set<(receipt: ActionReceipt) => void>>();

  constructor(
    private readonly commands: BusCommands,
    private readonly leases: LeaseCommands,
    private readonly clock: Clock,
  ) {}

  #task(draft: CommandDraft, id: string): TaskCard {
    const row = draft.read("task", id);
    if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${id}'`);
    return row.value;
  }

  #requireExecution(
    draft: CommandDraft,
    taskId: string,
    agentId: string,
    generation: number,
  ): TaskCard {
    const task = this.#task(draft, taskId);
    if (task.status !== "claimed" && task.status !== "running")
      throw new BusError("invalidTaskState", `Task '${taskId}' has no active execution`);
    this.leases.requireLease(draft, task, agentId, generation);
    this.leases.requireExecutionAllowed(draft, task);
    return task;
  }

  assertExecution(taskId: string, agentId: string, generation: number): void {
    this.commands.execute("execution.check", (draft) => {
      this.#requireExecution(draft, taskId, agentId, generation);
    });
  }

  control(taskId: string): ExecutionControl | undefined {
    return this.snapshot(taskId).execution;
  }

  snapshot(taskId: string): Pick<TaskCard, "status" | "lease" | "execution"> {
    let snapshot!: Pick<TaskCard, "status" | "lease" | "execution">;
    this.commands.execute("execution.snapshot", (draft) => {
      draft.sample(this.clock.now());
      const task = this.#task(draft, taskId);
      snapshot = {
        status: task.status,
        ...(task.lease !== undefined ? { lease: task.lease } : {}),
        ...(task.execution !== undefined ? { execution: task.execution } : {}),
      };
    });
    return structuredClone(snapshot);
  }

  requestCancel(taskId: string, reason: string): void {
    this.commands.execute("execution.cancel", (draft) => {
      const task = this.#task(draft, taskId);
      if (TERMINAL_STATUSES.has(task.status))
        throw new BusError("invalidTaskState", `Task '${taskId}' is already ${task.status}`);
      const requestedAt = draft.sample(this.clock.now());
      if (task.execution?.cancel !== undefined) return;
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: { execution: { ...task.execution, version: 1, cancel: { requestedAt, reason } } },
      });
    });
  }

  /** A supervisor's final acceptance and lease release have no observable intermediate state. */
  complete(taskId: string, agentId: string, generation: number, evidence?: string): void {
    this.commands.execute("task.complete", (draft) => {
      const task = this.#requireExecution(draft, taskId, agentId, generation);
      draft.add({
        kind: "task.patch",
        id: taskId,
        clear: ["lease"],
        set: {
          status: "pending",
          acceptanceMet: true,
          acceptanceGeneration: generation,
          ...(evidence !== undefined ? { acceptanceEvidence: evidence } : {}),
          updatedAt: draft.sample(this.clock.now()),
        },
      });
      draft.emit({
        kind: "task/accepted",
        emittedAt: this.clock.now(),
        taskId,
        rootTaskId: task.rootTaskId,
        agentId,
        generation,
      });
      draft.emit({
        kind: "lease/released",
        emittedAt: this.clock.now(),
        taskId,
        rootTaskId: task.rootTaskId,
        agentId,
        generation,
      });
      if (!this.leases.stageCompletion(draft, taskId))
        throw new BusError("invalidTaskState", `Task '${taskId}' is not ready for completion`);
    });
  }

  assertAction(taskId: string, identity: ActionIdentity): void {
    this.commands.execute("action.check", (draft) => {
      const task = this.#requireExecution(draft, taskId, identity.agentId, identity.generation);
      const active = task.execution?.activeAction;
      if (!sameIdentity(active, identity))
        throw new BusError("invalidTaskState", "Action identity is no longer active");
    });
  }

  /** A receipt records what actually settled; it never restores execution authority. */
  settle(taskId: string, input: ActionReceipt): void {
    let settled: ActionReceipt | undefined;
    this.commands.execute("action.settle", (draft) => {
      const result = actionReceiptSchema.parse(input);
      settled = result;
      const task = this.#task(draft, taskId);
      const now = draft.sample(this.clock.now());
      const control = task.execution;
      if (!control) throw new BusError("invalidTaskState", "No action to settle");
      const previous = control.receipt;
      const duplicate =
        sameIdentity(previous, result) &&
        previous?.outcome === result.outcome &&
        previous.message === result.message;
      if (
        duplicate &&
        ((previous?.process === undefined) !== (result.process === undefined) ||
          previous?.process?.exitCode !== result.process?.exitCode ||
          previous?.process?.timedOut !== result.process?.timedOut ||
          previous?.process?.denied !== result.process?.denied ||
          previous?.process?.assemblyFailure !== result.process?.assemblyFailure)
      )
        throw new BusError("invalidTaskState", "Conflicting process receipt for the same action");
      if (!control.activeAction) {
        if (duplicate) return;
        throw new BusError("invalidTaskState", "No matching active action to settle");
      }
      if (!sameIdentity(control.activeAction, result))
        throw new BusError("invalidTaskState", "Receipt does not match the active action");
      if (duplicate && result.outcome === "unknown" && control.blocked?.reason === "unknown")
        return;
      control.receipt = {
        ...result,
        settledAt: now,
        ...(control.activeAction.policySource === undefined
          ? {}
          : { policySource: control.activeAction.policySource }),
      };
      if (result.outcome === "unknown") {
        control.blocked = {
          reason: "unknown",
          at: now,
          message: result.message ?? "动作结果待核查",
        };
      } else {
        delete control.activeAction;
      }
      if (sameIdentity(control.approval, result)) delete control.approval;
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: {
          execution: control,
          ...(!TERMINAL_STATUSES.has(task.status) ? { updatedAt: now } : {}),
        },
      });
    });
    if (settled)
      for (const listener of this.#settlementWaiters.get(taskId) ?? []) listener(settled);
  }

  async waitForResource(
    conflict: ActionResourceConflict,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<void> {
    signal.throwIfAborted();
    const { holderTaskId, holder } = conflict;
    const listeners = this.#settlementWaiters.get(holderTaskId) ?? new Set();
    this.#settlementWaiters.set(holderTaskId, listeners);
    let listener: ((receipt: ActionReceipt) => void) | undefined;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const observe = (receipt: ActionReceipt): void => {
          if (!sameIdentity(holder, receipt)) return;
          if (receipt.outcome === "unknown") reject(conflict);
          else resolve();
        };
        listener = observe;
        listeners.add(observe);
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => reject(conflict), timeoutMs);
        const control = this.control(holderTaskId);
        if (sameIdentity(control?.activeAction, holder)) {
          if (
            control?.blocked?.reason === "unknown" ||
            (sameIdentity(control?.receipt, holder) && control?.receipt?.outcome === "unknown")
          )
            reject(conflict);
        } else if (control?.receipt && sameIdentity(control.receipt, holder)) {
          observe(control.receipt);
        } else reject(conflict);
      });
    } finally {
      if (listener) listeners.delete(listener);
      if (listeners.size === 0) this.#settlementWaiters.delete(holderTaskId);
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  #prepareApproval(draft: CommandDraft, taskId: string, request: ApprovalRequest): TaskCard {
    const task = this.#requireExecution(draft, taskId, request.agentId, request.generation);
    if (
      task.execution?.activeAction ||
      task.execution?.approval?.state === "pending" ||
      task.execution?.approval?.actionId === request.actionId ||
      task.execution?.receipt?.actionId === request.actionId
    )
      throw new BusError("invalidTaskState", "Action approval cannot be replaced");
    return task;
  }

  #saveApproval(draft: CommandDraft, task: TaskCard, approval: Approval, now: number): void {
    draft.add({
      kind: "task.patch",
      id: task.id,
      set: {
        execution: { ...task.execution, version: 1, approval },
        ...(!TERMINAL_STATUSES.has(task.status) ? { updatedAt: now } : {}),
      },
    });
  }

  requestApproval(taskId: string, request: ApprovalRequest): void {
    this.commands.execute("approval.request", (draft) => {
      const task = this.#prepareApproval(draft, taskId, request);
      const now = draft.sample(this.clock.now());
      this.#saveApproval(
        draft,
        task,
        { ...request, state: "pending", createdAt: now, expiresAt: now + 120 },
        now,
      );
    });
  }

  decideApproval(taskId: string, decision: ApprovalDecision): void {
    this.commands.execute("approval.decide", (draft) => {
      const task = this.#task(draft, taskId);
      const approval = task.execution?.approval;
      const now = draft.sample(this.clock.now());
      if (
        approval?.state !== "pending" ||
        !sameIdentity(approval, decision) ||
        approval.ownerId !== decision.ownerId ||
        approval.approvalId !== decision.approvalId
      )
        throw new BusError("invalidTaskState", "Approval does not match its owner and action");
      // Revocation records no authority and remains possible after loss of execution.
      if (decision.decision !== "abort") {
        this.#requireExecution(draft, taskId, decision.agentId, decision.generation);
        if (now >= approval.expiresAt)
          throw new BusError("invalidTaskState", "Approval has expired");
      }
      this.#saveApproval(
        draft,
        task,
        {
          ...decision,
          state: "decided",
          createdAt: approval.createdAt,
          decidedAt: now,
          source: "interactive",
        },
        now,
      );
    });
  }

  /** Caller must first match a grant held by the same live worker; this does not restore grants. */
  recordSessionGrant(taskId: string, grant: SessionGrant): void {
    this.commands.execute("approval.sessionGrant", (draft) => {
      const task = this.#prepareApproval(draft, taskId, grant);
      const now = draft.sample(this.clock.now());
      this.#saveApproval(
        draft,
        task,
        {
          ...grant,
          state: "decided",
          createdAt: now,
          decidedAt: now,
          source: "sessionGrant",
          decision: "approved_for_session",
        },
        now,
      );
    });
  }

  begin(taskId: string, request: ActionRequest, permit: ActionPermit): void {
    this.commands.execute("action.begin", (draft) => {
      const task = this.#requireExecution(draft, taskId, request.agentId, request.generation);
      const approval = task.execution?.approval;
      if (permit?.kind !== "policy" && permit?.kind !== "approval")
        throw new BusError("invalidTaskState", "Action requires an explicit permission decision");
      if (permit.kind === "approval") {
        if (
          approval?.state !== "decided" ||
          !sameIdentity(approval, request) ||
          approval.approvalId !== permit.approvalId ||
          (approval.decision !== "approved" && approval.decision !== "approved_for_session")
        )
          throw new BusError("invalidTaskState", "Action has no matching approval");
      } else if (approval?.state === "pending" || approval?.actionId === request.actionId) {
        throw new BusError(
          "invalidTaskState",
          "Policy permission cannot bypass an approval decision",
        );
      }
      if (task.execution?.activeAction || task.execution?.receipt?.actionId === request.actionId)
        throw new BusError("invalidTaskState", "Action is already active or settled");
      const now = draft.sample(this.clock.now());
      // Validate and detach the entire bounded control record before reading resources.
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: {
          execution: {
            ...task.execution,
            version: 1,
            activeAction: { ...request, startedAt: now },
          },
          updatedAt: now,
        },
      });
      const active = this.#task(draft, taskId).execution?.activeAction;
      if (!active) throw new Error("Missing prepared action");
      for (const other of this.commands.taskCards()) {
        const held = other.execution?.activeAction;
        if (!held) continue;
        if (
          active.resources.some((resource) =>
            held.resources.some((existing) => intersects(resource, existing)),
          )
        )
          throw new ActionResourceConflict(other.id, held);
      }
      this.#requireExecution(draft, taskId, request.agentId, request.generation);
    });
  }
}
