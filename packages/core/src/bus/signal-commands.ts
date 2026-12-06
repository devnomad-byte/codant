import { randomUUID } from "node:crypto";

import type { Clock } from "./clock.js";
import type { BusCommands, CommandDraft } from "./command-draft.js";
import type { LeaseCommands } from "./lease-commands.js";
import { BusError, validateSignalCapacity } from "./signals.js";
import type { BusErrorCode, BusLimits, PheromoneType, Signal } from "./signals.js";
import type { TaskCard } from "./task.js";
import { signalView } from "./views.js";
import type { SignalView } from "./views.js";

/** Signal writes preserve their command-local clocks, audit events and result views. */
export class SignalCommands {
  constructor(
    private readonly commands: BusCommands,
    private readonly leases: LeaseCommands,
    private readonly clock: Clock,
    private readonly limits: BusLimits,
    private readonly ttl: Readonly<Record<PheromoneType, number>>,
  ) {}

  #rejectDeposit(
    draft: CommandDraft,
    task: TaskCard,
    agentId: string,
    type: PheromoneType,
    amount: number,
    reason: BusErrorCode,
    message: string,
  ): BusError {
    draft.emit({
      kind: "signal/rejected",
      emittedAt: this.clock.now(),
      taskId: task.id,
      rootTaskId: task.rootTaskId,
      agentId,
      signalType: type,
      ...(Number.isFinite(amount)
        ? { amount }
        : { message: `${message}; attempted amount: ${amount}` }),
      reason,
    });
    return new BusError(reason, message);
  }

  /**
   * DDD20：外部观测性写入（兵蚁审查等不持租约的独立观测者）——
   * 仅终态/pending 任务可写（claimed/running 必须走持租 deposit，防绕过写入纪律）；
   * 同受 perWriteAmount/stored/effective 三限额约束；不改任务状态。
   */
  depositExternal(
    taskId: string,
    depositor: string,
    type: PheromoneType,
    amount: number,
    note?: string,
  ): SignalView {
    let result!: SignalView;
    this.commands.execute("signal.depositExternal", (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const task = row.value;
      if (task.status === "claimed" || task.status === "running") {
        throw new BusError(
          "invalidTaskState",
          `Task '${taskId}' is ${task.status}（进行中任务必须由持租约者写入）`,
        );
      }
      const stored = this.commands.signals(taskId);
      validateSignalCapacity(taskId, amount, stored, this.limits, () => {
        const now = draft.sample(this.clock.now());
        return stored.reduce(
          (total, signal) =>
            total +
            (signal.type === type && signal.expiresAt > now && signal.resolved === undefined
              ? signal.amount
              : 0),
          0,
        );
      });
      const now = draft.sample(this.clock.now());
      const signal: Signal = {
        id: randomUUID(),
        type,
        taskId: task.id,
        depositor,
        amount,
        depositedAt: now,
        expiresAt: now + this.ttl[type],
        ...(note !== undefined ? { note } : {}),
      };
      draft.add({ kind: "signal.add", signal });
      draft.emit({
        kind: "signal/deposited",
        emittedAt: this.clock.now(),
        taskId: task.id,
        rootTaskId: task.rootTaskId,
        agentId: depositor,
        signalId: signal.id,
        signalType: type,
        amount,
      });
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: { updatedAt: draft.sample(this.clock.now()) },
      });
      result = {
        id: signal.id,
        depositor,
        type,
        amount,
        depositedAt: now,
        expiresAt: signal.expiresAt,
      };
    });
    return result;
  }

  deposit(
    taskId: string,
    agentId: string,
    generation: number,
    type: PheromoneType,
    amount: number,
    note?: string,
  ): SignalView {
    let result!: SignalView;
    let rejection: BusError | undefined;
    this.commands.execute("signal.deposit", (draft) => {
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const task = row.value;
      try {
        this.leases.requireLease(draft, task, agentId, generation);
      } catch (error) {
        if (!(error instanceof BusError) || error.code !== "staleLease") throw error;
        rejection = this.#rejectDeposit(
          draft,
          task,
          agentId,
          type,
          amount,
          error.code,
          error.message,
        );
        return;
      }
      if (task.status !== "claimed" && task.status !== "running") {
        throw new BusError("invalidTaskState", `Task '${taskId}' is ${task.status}`);
      }
      const stored = this.commands.signals(taskId);
      try {
        validateSignalCapacity(taskId, amount, stored, this.limits, () => {
          const now = draft.sample(this.clock.now());
          return stored.reduce(
            (total, signal) =>
              total +
              (signal.type === type && signal.expiresAt > now && signal.resolved === undefined
                ? signal.amount
                : 0),
            0,
          );
        });
      } catch (error) {
        if (!(error instanceof BusError) || error.code !== "depositLimit") throw error;
        rejection = this.#rejectDeposit(
          draft,
          task,
          agentId,
          type,
          amount,
          error.code,
          error.message,
        );
        return;
      }
      const now = draft.sample(this.clock.now());
      const signal: Signal = {
        id: randomUUID(),
        type,
        taskId: task.id,
        depositor: agentId,
        amount,
        depositedAt: now,
        expiresAt: now + this.ttl[type],
        ...(note !== undefined ? { note } : {}),
      };
      draft.add({ kind: "signal.add", signal });
      if (task.status === "claimed") {
        draft.add({ kind: "task.patch", id: taskId, set: { status: "running" } });
        draft.emit({
          kind: "task/statusChanged",
          emittedAt: this.clock.now(),
          taskId: task.id,
          rootTaskId: task.rootTaskId,
          status: "running",
        });
      }
      draft.add({
        kind: "task.patch",
        id: taskId,
        set: { updatedAt: draft.sample(this.clock.now()) },
      });
      draft.emit({
        kind: "signal/deposited",
        emittedAt: this.clock.now(),
        taskId: task.id,
        rootTaskId: task.rootTaskId,
        agentId,
        signalId: signal.id,
        signalType: type,
        amount,
        ...(note !== undefined ? { note } : {}),
      });
      result = signalView(signal);
    });
    // A durable rejection audit must commit before reporting the business error.
    if (rejection) throw rejection;
    return result;
  }

  resolveAlarm(signalId: string, agentId: string, generation: number): void {
    this.commands.execute("signal.resolve", (draft) => {
      const signal = draft.read("signal", signalId);
      if (
        signal?.kind !== "signal" ||
        signal.value.type !== "alarm" ||
        signal.value.resolved !== undefined
      ) {
        throw new BusError("invalidTaskState", `Signal '${signalId}' is not an unresolved alarm`);
      }
      const taskId = signal.value.taskId;
      const row = draft.read("task", taskId);
      if (row?.kind !== "task") throw new BusError("invalidTaskState", `Unknown task '${taskId}'`);
      const task = row.value;
      if (task.status !== "claimed" && task.status !== "running") {
        throw new BusError("invalidTaskState", `Task '${taskId}' is ${task.status}`);
      }
      this.leases.requireLease(draft, task, agentId, generation);
      draft.add({
        kind: "signal.resolve",
        id: signalId,
        resolved: { by: agentId, at: draft.sample(this.clock.now()) },
      });
      draft.emit({
        kind: "signal/resolved",
        emittedAt: this.clock.now(),
        taskId: task.id,
        rootTaskId: task.rootTaskId,
        agentId,
        signalId,
        signalType: "alarm",
      });
      this.leases.stageCompletion(draft, task.id);
      const root = draft.read("task", task.rootTaskId);
      if (root?.kind === "task") this.leases.stageCompletion(draft, root.value.id);
    });
  }
}
