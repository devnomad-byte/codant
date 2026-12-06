import type { BusEvent } from "./events.js";
import { parseProjectionRow } from "./journal.js";
import type { InternalFact, ProjectionRow } from "./journal.js";
import { TERMINAL_STATUSES } from "./task.js";
import type { TaskCard } from "./task.js";
import type { AppendInput } from "./task-store.js";

export interface UnstartedChildRecovery {
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly parentTaskId: string;
}

/** Capture the verified physical task before an interrupted-daemon recovery. */
export function unstartedChildRecovery(
  task: TaskCard | undefined,
): UnstartedChildRecovery | undefined {
  if (
    task === undefined ||
    task.status !== "pending" ||
    task.parentTaskId === undefined ||
    task.parentTaskId === task.id ||
    task.rootTaskId === task.id ||
    task.nextGeneration !== 0 ||
    task.lease !== undefined ||
    task.execution !== undefined
  )
    return undefined;
  return { taskId: task.id, rootTaskId: task.rootTaskId, parentTaskId: task.parentTaskId };
}

/** A later projection must still have the exact recovered identity and no original resources. */
export function isRecoveredUnstartedChild(
  candidate: UnstartedChildRecovery,
  task: TaskCard | undefined,
): boolean {
  return (
    task !== undefined &&
    task.id === candidate.taskId &&
    task.rootTaskId === candidate.rootTaskId &&
    task.parentTaskId === candidate.parentTaskId &&
    task.status === "failed" &&
    task.nextGeneration === 0 &&
    task.lease === undefined &&
    task.execution === undefined
  );
}

/** Plan one restart transaction without replaying execution or mutating recovered state. */
export function planTaskRecovery(
  projections: readonly ProjectionRow[],
  now: number,
): AppendInput | undefined {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RangeError("Recovery time must be a nonnegative safe integer");
  }
  const facts: InternalFact[] = [];
  const events: Omit<BusEvent, "seq">[] = [];
  for (const row of projections.map(parseProjectionRow)) {
    if (row.kind === "task") {
      const task = row.value;
      const failure = "进程中断，结果待核查";
      const execution = task.execution;
      let executionChanged = false;
      if (execution?.approval !== undefined) {
        delete execution.approval;
        executionChanged = true;
      }
      const action = execution?.activeAction;
      if (execution && action) {
        const receipt = execution.receipt;
        if (
          receipt?.outcome !== "unknown" ||
          receipt.actionId !== action.actionId ||
          receipt.agentId !== action.agentId ||
          receipt.generation !== action.generation ||
          receipt.fingerprint !== action.fingerprint
        ) {
          execution.receipt = {
            actionId: action.actionId,
            agentId: action.agentId,
            generation: action.generation,
            fingerprint: action.fingerprint,
            settledAt: now,
            outcome: "unknown",
            message: failure,
          };
          executionChanged = true;
        }
        if (execution.blocked?.reason !== "unknown") {
          execution.blocked = { reason: "unknown", at: now, message: failure };
          executionChanged = true;
        }
      } else if (execution && !TERMINAL_STATUSES.has(task.status) && !execution.blocked) {
        execution.blocked = { reason: "interrupted", at: now, message: failure };
        executionChanged = true;
      }
      const control = executionChanged && execution !== undefined ? { execution } : {};
      if (!TERMINAL_STATUSES.has(task.status)) {
        facts.push({
          kind: "task.patch",
          id: task.id,
          set: { status: "failed", failure, updatedAt: now, ...control },
          clear: ["lease"],
        });
        events.push({
          kind: "task/statusChanged",
          emittedAt: now,
          taskId: task.id,
          rootTaskId: task.rootTaskId,
          status: "failed",
          message: failure,
        });
      } else if (task.lease !== undefined || executionChanged) {
        facts.push({
          kind: "task.patch",
          id: task.id,
          set: control,
          ...(task.lease !== undefined ? { clear: ["lease" as const] } : {}),
        });
      }
    } else if (row.kind === "agent") {
      const agent = row.value;
      if (agent.status !== "stopped" || agent.currentTaskId !== undefined) {
        facts.push({
          kind: "agent.patch",
          id: agent.id,
          set: { status: "stopped", heartbeatAt: now },
          clear: ["currentTaskId"],
        });
        events.push({
          kind: "agent/statusChanged",
          emittedAt: now,
          agentId: agent.id,
          note: "stopped",
        });
      }
    }
  }
  return facts.length === 0
    ? undefined
    : {
        command: "daemon.recoverInterrupted",
        recordedAt: now,
        facts,
        events,
      };
}
