import type { Clock } from "./clock.js";
import type { BusEvent, EventLogSeed } from "./events.js";
import type { ProjectionRow } from "./journal.js";
import {
  isRecoveredUnstartedChild,
  planTaskRecovery,
  unstartedChildRecovery,
} from "./task-recovery.js";
import type { UnstartedChildRecovery } from "./task-recovery.js";
import { verifyTaskStore } from "./task-store-verify.js";
import type { TaskStore } from "./task-store.js";

export interface PersistentBusState {
  projections: ProjectionRow[];
  seed: EventLogSeed;
  recoveredUnstartedChildIds: readonly string[];
}

export function preparePersistentBus(
  store: TaskStore,
  clock: Clock,
  eventLogCapacity: number,
): PersistentBusState {
  if (!Number.isSafeInteger(eventLogCapacity) || eventLogCapacity < 1) {
    throw new Error("Event log capacity must be a positive safe integer");
  }
  store.claimOwnership();
  const verified = verifyTaskStore(store);
  const recovery = planTaskRecovery(verified.projections, clock.now());
  const rows = new Map(
    verified.projections.map((row) => [JSON.stringify([row.kind, row.value.id]), row]),
  );
  const candidates = new Map<string, UnstartedChildRecovery>();
  for (const taskId of verified.recoveredUnstartedChildIds) {
    const row = rows.get(JSON.stringify(["task", taskId]));
    if (row?.kind === "task" && row.value.parentTaskId !== undefined) {
      candidates.set(taskId, {
        taskId,
        rootTaskId: row.value.rootTaskId,
        parentTaskId: row.value.parentTaskId,
      });
    }
  }
  let lastSeq = verified.watermarks.lastBusSeq;
  if (recovery) {
    const current: UnstartedChildRecovery[] = [];
    for (const fact of recovery.facts) {
      if (fact.kind !== "task.patch" || fact.set.status !== "failed") continue;
      const row = rows.get(JSON.stringify(["task", fact.id]));
      const candidate = unstartedChildRecovery(row?.kind === "task" ? row.value : undefined);
      if (candidate !== undefined) current.push(candidate);
    }
    const receipt = store.append(recovery);
    if (!receipt) throw new Error("Task recovery did not produce a commit receipt");
    for (const row of receipt.projections) rows.set(JSON.stringify([row.kind, row.value.id]), row);
    for (const candidate of current) {
      const row = rows.get(JSON.stringify(["task", candidate.taskId]));
      if (isRecoveredUnstartedChild(candidate, row?.kind === "task" ? row.value : undefined))
        candidates.set(candidate.taskId, candidate);
    }
    lastSeq = receipt.lastBusSeq;
  }
  const events: BusEvent[] = [];
  // Keep only the event window, and avoid computing lastSeq + 1 at exhaustion.
  for (let remaining = Math.min(eventLogCapacity, lastSeq); remaining > 0;) {
    const limit = Math.min(1024, remaining);
    events.push(...store.readEvents(lastSeq - remaining + 1, limit));
    remaining -= limit;
  }
  const recoveredUnstartedChildIds = [...candidates.values()]
    .filter((candidate) => {
      const row = rows.get(JSON.stringify(["task", candidate.taskId]));
      return isRecoveredUnstartedChild(candidate, row?.kind === "task" ? row.value : undefined);
    })
    .map((candidate) => candidate.taskId);
  return { projections: [...rows.values()], seed: { lastSeq, events }, recoveredUnstartedChildIds };
}
