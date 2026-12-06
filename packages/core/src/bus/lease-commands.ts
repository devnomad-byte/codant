import { randomUUID } from "node:crypto";

import type { Clock } from "./clock.js";
import type { BusCommands, CommandDraft } from "./command-draft.js";
import { BusError, validateSignalCapacity } from "./signals.js";
import type { BusLimits, Signal } from "./signals.js";
import { TERMINAL_STATUSES } from "./task.js";
import type { TaskCard } from "./task.js";
import type { LeaseView } from "./views.js";

/** Lease commands read detached projections and stage all changes before publication. */
export class LeaseCommands {
  constructor(
    private readonly commands: BusCommands,
    private readonly clock: Clock,
    private readonly limits: BusLimits,
    private readonly intentTtl: number,
  ) {}

  #task(draft: CommandDraft, taskId: string): TaskCard {
    const row = draft.read("task", taskId);
    if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
    return row.value;
  }

  requireExecutionAllowed(draft: CommandDraft, task: TaskCard): void {
    const visited = new Set<string>();
    let ancestor: TaskCard | undefined = task;
    while (ancestor) {
      if (visited.has(ancestor.id))
        throw new BusError("invalidTaskState", "Task ancestry contains a cycle");
      visited.add(ancestor.id);
      if (
        ancestor.execution?.cancel ||
        ancestor.execution?.blocked ||
        TERMINAL_STATUSES.has(ancestor.status)
      )
        throw new BusError("invalidTaskState", `Execution is blocked by task '${ancestor.id}'`);
      ancestor =
        ancestor.parentTaskId === undefined ? undefined : this.#task(draft, ancestor.parentTaskId);
    }
  }

  requireLease(draft: CommandDraft, task: TaskCard, agentId: string, generation: number): void {
    const lease = task.lease;
    if (
      !lease ||
      lease.agentId !== agentId ||
      lease.generation !== generation ||
      lease.expiresAt <= draft.sample(this.clock.now())
    ) {
      throw new BusError(
        "staleLease",
        `Agent '${agentId}' does not hold generation ${generation} of task '${task.id}'`,
      );
    }
  }

  renew(taskId: string, agentId: string, generation: number): LeaseView {
    this.refresh(taskId);
    let result!: LeaseView;
    this.commands.execute("lease.renew", (draft) => {
      const task = this.#task(draft, taskId);
      this.requireLease(draft, task, agentId, generation);
      const expiresAt = draft.sample(this.clock.now()) + this.limits.leaseTtlSeconds;
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: {
          lease: { agentId, generation, expiresAt },
          updatedAt: draft.sample(this.clock.now()),
        },
      });
      draft.emit({
        kind: "lease/renewed",
        emittedAt: this.clock.now(),
        taskId,
        rootTaskId: task.rootTaskId,
        agentId,
        generation,
      });
      result = { taskId, agentId, generation, expiresAt };
    });
    return result;
  }

  release(taskId: string, agentId: string, generation: number): void {
    this.refresh(taskId);
    this.commands.execute("lease.release", (draft) => {
      const task = this.#task(draft, taskId);
      this.requireLease(draft, task, agentId, generation);
      draft.add({
        kind: "task.patch",
        id: taskId,
        clear: ["lease"],
        set: {
          ...(task.status === "claimed" || task.status === "running"
            ? { status: "pending" as const }
            : {}),
          updatedAt: draft.sample(this.clock.now()),
        },
      });
      draft.emit({
        kind: "lease/released",
        emittedAt: this.clock.now(),
        taskId,
        rootTaskId: task.rootTaskId,
        agentId,
        generation,
      });
      this.stageCompletion(draft, taskId);
    });
  }

  /** Retire only the original host-owned resident; never cascade to another task. */
  retireResident(taskId: string, generation: number): void {
    this.commands.execute("resident.retire", (draft) => {
      const task = this.#task(draft, taskId);
      if (
        task.rootTaskId !== task.id ||
        task.parentTaskId !== undefined ||
        task.sessionSubmission !== undefined ||
        task.originalDelegation !== undefined ||
        task.retryAttempt !== undefined ||
        task.permissionCeiling !== undefined ||
        task.execution !== undefined ||
        task.dependencies.length !== 0 ||
        task.acceptanceMet ||
        task.acceptanceEvidence !== undefined ||
        task.acceptanceGeneration !== undefined ||
        task.failure !== undefined ||
        task.nextGeneration !== generation ||
        (task.status !== "claimed" && task.status !== "running") ||
        this.commands.descendantIds(taskId).length !== 0
      )
        throw new BusError("invalidTaskState", "原蚁后常驻任务已变化，未改写任务。");
      this.requireLease(draft, task, "queen", generation);
      const now = draft.sample(this.clock.now());
      draft.add({
        kind: "task.patch",
        id: taskId,
        clear: ["lease"],
        set: { status: "cancelled", updatedAt: now },
      });
      draft.emit({
        kind: "lease/released",
        emittedAt: now,
        taskId,
        rootTaskId: task.rootTaskId,
        agentId: "queen",
        generation,
      });
      draft.emit({
        kind: "task/cancelled",
        emittedAt: now,
        taskId,
        rootTaskId: task.rootTaskId,
        message: "蚁后常驻服务已停止",
      });
    });
  }

  /** The completion decision shares its caller's overlay, including a staged lease release. */
  stageCompletion(draft: CommandDraft, taskId: string): boolean {
    const task = this.#task(draft, taskId);
    if (
      !task.acceptanceMet ||
      task.acceptanceGeneration !== task.nextGeneration ||
      task.execution?.cancel !== undefined ||
      task.execution?.blocked !== undefined ||
      task.execution?.activeAction !== undefined ||
      task.lease !== undefined ||
      !["pending", "claimed", "running"].includes(task.status)
    )
      return false;
    for (const id of task.dependencies) {
      const row = draft.read("task", id);
      if (row?.kind !== "task" || row.value.status !== "completed") return false;
    }
    for (const id of [taskId, ...this.commands.descendantIds(taskId)]) {
      for (const { id: signalId } of this.commands.signals(id)) {
        const row = draft.read("signal", signalId);
        if (row?.kind !== "signal") throw new Error(`Missing signal '${signalId}'`);
        if (row.value.type === "alarm" && row.value.resolved === undefined) return false;
      }
    }
    draft.add({
      kind: "task.patch",
      id: taskId,
      set: {
        status: "completed",
        updatedAt: draft.sample(this.clock.now()),
      },
    });
    draft.sample(this.clock.now()); // Preserve the original terminal bookkeeping clock sample.
    draft.emit({
      kind: "task/statusChanged",
      emittedAt: this.clock.now(),
      taskId,
      rootTaskId: task.rootTaskId,
      status: "completed",
    });
    return true;
  }

  /** Expiry is its own command; an observer may change the task before the caller resumes. */
  refresh(taskId: string): void {
    this.commands.execute("lease.expire", (draft) => {
      const task = this.#task(draft, taskId);
      const lease = task.lease;
      if (!lease) {
        draft.sample(0); // A validated empty transaction needs a timestamp, not a clock read.
        return;
      }
      if (lease.expiresAt > draft.sample(this.clock.now())) return;
      const set =
        task.status === "claimed" || task.status === "running"
          ? { status: "pending" as const, updatedAt: draft.sample(this.clock.now()) }
          : {};
      draft.add({ kind: "task.patch", id: taskId, set, clear: ["lease"] });
      draft.emit({
        kind: "lease/expired",
        emittedAt: this.clock.now(),
        taskId,
        rootTaskId: task.rootTaskId,
        agentId: lease.agentId,
        generation: lease.generation,
      });
    });
  }

  claim(taskId: string, agentId: string): LeaseView {
    this.refresh(taskId);
    let result!: LeaseView;
    this.commands.execute("lease.claim", (draft) => {
      const task = this.#task(draft, taskId);
      if (task.status !== "pending") {
        throw new BusError("invalidTaskState", `Task '${taskId}' is ${task.status}, not claimable`);
      }
      this.requireExecutionAllowed(draft, task);
      if (
        !task.dependencies.every((id) => {
          const row = draft.read("task", id);
          return row?.kind === "task" && row.value.status === "completed";
        })
      )
        throw new BusError("dependencyNotMet", `Task '${taskId}' has unmet dependencies`);
      const stored = this.commands.signals(taskId).map(({ id }) => {
        const row = draft.read("signal", id);
        if (row?.kind !== "signal") throw new Error(`Missing signal '${id}'`);
        return row.value;
      });
      validateSignalCapacity(taskId, 1, stored, this.limits, () => {
        const now = draft.sample(this.clock.now());
        return stored.reduce(
          (total, signal) =>
            total +
            (signal.type === "intent" && signal.expiresAt > now && signal.resolved === undefined
              ? signal.amount
              : 0),
          0,
        );
      });
      const generation = task.nextGeneration + 1;
      const expiresAt = draft.sample(this.clock.now()) + this.limits.leaseTtlSeconds;
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: {
          nextGeneration: generation,
          acceptanceMet: false,
          lease: { agentId, generation, expiresAt },
          status: "claimed",
          updatedAt: draft.sample(this.clock.now()),
        },
        clear: ["acceptanceGeneration"],
      });
      const signal: Signal = {
        id: randomUUID(),
        type: "intent",
        taskId,
        depositor: agentId,
        amount: 1,
        depositedAt: draft.sample(this.clock.now()),
        expiresAt: draft.sample(this.clock.now()) + this.intentTtl,
      };
      draft.add({ kind: "signal.add", signal });
      draft.emit({
        kind: "lease/claimed",
        emittedAt: this.clock.now(),
        taskId,
        rootTaskId: task.rootTaskId,
        agentId,
        generation,
      });
      draft.emit({
        kind: "signal/deposited",
        emittedAt: this.clock.now(),
        taskId,
        rootTaskId: task.rootTaskId,
        agentId,
        signalId: signal.id,
        signalType: "intent",
        amount: 1,
      });
      result = { taskId, agentId, generation, expiresAt };
    });
    return result;
  }
}
