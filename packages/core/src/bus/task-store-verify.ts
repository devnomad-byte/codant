import { isDeepStrictEqual } from "node:util";

import {
  collaborationEvidenceSchema,
  recoveredNoticeChildId,
} from "../context/collaboration-evidence.js";
import { projectFacts } from "./journal.js";
import { recordSessionSubmission } from "./session-submission.js";
import {
  recordDelegationFact,
  validateDelegationCommandFacts,
  validateDelegationTree,
} from "./delegation-facts.js";
import type { ProjectionRow } from "./journal.js";
import type { TaskCard } from "./task.js";
import { isRecoveredUnstartedChild, unstartedChildRecovery } from "./task-recovery.js";
import type { UnstartedChildRecovery } from "./task-recovery.js";
import type { TaskStoreWatermarks } from "./task-store-schema.js";
import type { TaskStore } from "./task-store.js";

export interface VerifiedTaskStore {
  watermarks: TaskStoreWatermarks;
  projections: ProjectionRow[];
  recoveredUnstartedChildIds: readonly string[];
}

export function verifyTaskStore(
  store: Pick<TaskStore, "watermarks" | "readJournal" | "readEvents" | "scanProjections">,
): VerifiedTaskStore {
  const watermarks = store.watermarks;
  const rebuilt = new Map<string, ProjectionRow>();
  const key = (kind: ProjectionRow["kind"], id: string): string => JSON.stringify([kind, id]);
  let journalSeq = 0;
  const delegationFacts = new Set<string>();
  const submissions = new Map<string, string>();
  const originalLeases = new Map<string, { agentId: string; generation: number }>();
  const recovered = new Map<string, UnstartedChildRecovery>();
  const recoveredByRoot = new Map<string, Set<string>>();
  const retireCandidate = (candidate: UnstartedChildRecovery): void => {
    recovered.delete(candidate.taskId);
    const ids = recoveredByRoot.get(candidate.rootTaskId);
    ids?.delete(candidate.taskId);
    if (ids?.size === 0) recoveredByRoot.delete(candidate.rootTaskId);
  };
  const retireRoot = (rootTaskId: string): void => {
    for (const taskId of recoveredByRoot.get(rootTaskId) ?? []) recovered.delete(taskId);
    recoveredByRoot.delete(rootTaskId);
  };
  // Even a zero watermark must check the first page for unexpected records.
  for (;;) {
    const page = store.readJournal(journalSeq + 1, 1);
    for (const entry of page) {
      validateDelegationCommandFacts(
        entry.facts,
        (id) => {
          const task = rebuilt.get(key("task", id));
          return task?.kind === "task" ? task.value : undefined;
        },
        entry.command,
      );
      for (const fact of entry.facts) {
        if (
          entry.command === "daemon.recoverInterrupted" &&
          fact.kind === "task.patch" &&
          fact.set.status === "failed"
        ) {
          const original = rebuilt.get(key("task", fact.id));
          const candidate = unstartedChildRecovery(
            original?.kind === "task" ? original.value : undefined,
          );
          if (candidate !== undefined && !recovered.has(candidate.taskId)) {
            recovered.set(candidate.taskId, candidate);
            const ids = recoveredByRoot.get(candidate.rootTaskId) ?? new Set<string>();
            ids.add(candidate.taskId);
            recoveredByRoot.set(candidate.rootTaskId, ids);
          }
        }
        if (
          entry.command === "task.collaborationEvidence" &&
          fact.kind === "task.evidence" &&
          fact.source === "appendEvidence" &&
          recoveredByRoot.has(fact.taskId)
        ) {
          let value: unknown;
          try {
            value = JSON.parse(fact.text) as unknown;
          } catch {
            // The root's original record cannot be classified, so no candidate
            // from that root may be newly archived on the basis of this scan.
            retireRoot(fact.taskId);
            continue;
          }
          const envelope = collaborationEvidenceSchema.safeParse(value);
          if (!envelope.success || envelope.data.taskId !== fact.taskId) {
            retireRoot(fact.taskId);
            continue;
          }
          const taskId = recoveredNoticeChildId(envelope.data.fact["key"]);
          const candidate = taskId === undefined ? undefined : recovered.get(taskId);
          // A claimed root key blocks another notice even when the original
          // record conflicts or no later delivery receipt was confirmed.
          if (candidate !== undefined && candidate.rootTaskId === fact.taskId)
            retireCandidate(candidate);
        }
        if (fact.kind === "task.create") recordSessionSubmission(fact.task, submissions);
        if (fact.kind === "task.patch" && fact.set.lease !== undefined)
          originalLeases.set(fact.id, fact.set.lease);
        if (fact.kind === "task.create" && fact.task.lease !== undefined)
          originalLeases.set(fact.task.id, fact.task.lease);
        if (fact.kind === "task.delegationRetired") {
          const identity = originalLeases.get(fact.taskId);
          if (identity?.agentId !== fact.agentId || identity.generation !== fact.generation)
            throw new Error("Retirement identity has no matching original claim");
        }
        if (fact.kind === "task.delegationRetired" || fact.kind === "task.childDecision")
          recordDelegationFact(fact, delegationFacts);
      }
      for (const row of projectFacts(
        entry.facts,
        (kind, id) => rebuilt.get(key(kind, id)),
        entry.recordedAt,
        entry.command,
        entry.journalSeq,
      )) {
        rebuilt.set(key(row.kind, row.value.id), row);
      }
      journalSeq = entry.journalSeq;
    }
    if (page.length < 1) break;
    if (journalSeq === Number.MAX_SAFE_INTEGER) {
      throw new Error("Cannot verify task journal tail beyond the safe sequence range");
    }
  }
  let busSeq = 0;
  for (;;) {
    // readEvents also checks the actual journal owner and the payload's sequence.
    const page = store.readEvents(busSeq + 1, 128);
    busSeq = page.at(-1)?.seq ?? busSeq;
    if (page.length < 128) break;
    if (busSeq === Number.MAX_SAFE_INTEGER) {
      throw new Error("Cannot verify task event tail beyond the safe sequence range");
    }
  }
  if (journalSeq !== watermarks.lastJournalSeq || busSeq !== watermarks.lastBusSeq) {
    throw new Error("Task store history changed during verification");
  }

  const projections: ProjectionRow[] = [];
  for (const kind of ["task", "signal", "agent"] as const) {
    let afterRowid = 0;
    for (;;) {
      const page = store.scanProjections(kind, afterRowid, 128);
      for (const { rowid, projection } of page) {
        const identity = key(kind, projection.value.id);
        if (!isDeepStrictEqual(rebuilt.get(identity), projection)) {
          throw new Error(`Task store projection mismatch for ${kind} '${projection.value.id}'`);
        }
        rebuilt.delete(identity);
        projections.push(projection);
        afterRowid = rowid;
      }
      if (page.length < 128) break;
    }
  }
  if (rebuilt.size > 0) throw new Error("Task store is missing projections from its journal");
  if (!isDeepStrictEqual(watermarks, store.watermarks)) {
    throw new Error("Task store changed during verification");
  }

  // Journal agreement does not establish a valid forest; check it before recovery or traversal.
  const tasks = new Map<string, TaskCard>();
  for (const row of projections) {
    if (row.kind === "task") tasks.set(row.value.id, row.value);
  }
  const children = new Map<string, string[]>();
  validateDelegationTree(tasks);
  const pending: string[] = [];
  for (const task of tasks.values()) {
    const root = tasks.get(task.rootTaskId);
    if (!root || root.rootTaskId !== root.id || root.parentTaskId !== undefined) {
      throw new Error(`Invalid task tree root '${task.rootTaskId}'`);
    }
    if (task.id === root.id) {
      pending.push(task.id);
      continue;
    }
    const parent = task.parentTaskId === undefined ? undefined : tasks.get(task.parentTaskId);
    if (!parent || parent.rootTaskId !== task.rootTaskId) {
      throw new Error(`Invalid task tree parent for '${task.id}'`);
    }
    const siblings = children.get(parent.id) ?? [];
    siblings.push(task.id);
    children.set(parent.id, siblings);
  }
  const reached = new Set<string>();
  for (const id of pending) {
    if (reached.has(id)) throw new Error("Cyclic task tree");
    reached.add(id);
    for (const child of children.get(id) ?? []) pending.push(child);
  }
  if (reached.size !== tasks.size) throw new Error("Disconnected or cyclic task tree");
  const recoveredUnstartedChildIds = [...recovered.values()]
    .filter((candidate) => isRecoveredUnstartedChild(candidate, tasks.get(candidate.taskId)))
    .map((candidate) => candidate.taskId);
  return { watermarks, projections, recoveredUnstartedChildIds };
}
