import { recordSessionSubmission } from "@codant/core/bus";
import { SessionUsageProjection } from "@codant/core/model";
import type { HistoricalModelBudget } from "@codant/core/model";
import { projectTaskPage } from "./task-query-projection.js";
import { TaskQueryError } from "./task-query-source.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";

/** Validate original creation and relationships, never infer Session ownership from root names. */
export async function projectSessionUsage(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  sessionId: string,
  signal?: AbortSignal,
): Promise<{
  projection: SessionUsageProjection;
  roots: number;
  storeRootsWithoutSessionProvenance: number;
}> {
  const submissions = new Map<string, string>(),
    roots = new Set<string>();
  const created = new Set<string>();
  let storeRootsWithoutSessionProvenance = 0;
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      if (fact.kind !== "task.create") continue;
      if (created.has(fact.task.id)) throw new TaskQueryError(-32044, "原用量任务创建重复。");
      created.add(fact.task.id);
      recordSessionSubmission(fact.task, submissions);
      if (fact.task.id !== fact.task.rootTaskId || fact.task.parentTaskId !== undefined) continue;
      if (fact.task.sessionSubmission === undefined) storeRootsWithoutSessionProvenance++;
      else if (fact.task.sessionSubmission.sessionId === sessionId) roots.add(fact.task.id);
    }
  const selected = new Set<string>();
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts)
      if (fact.kind === "task.create" && roots.has(fact.task.rootTaskId))
        selected.add(fact.task.id);
  const tasks = await projectTaskPage(source, prefix, [...selected], signal);
  const rootForTask = new Map<string, string>(),
    reached = new Set(roots);
  for (const taskId of selected) {
    const task = tasks.get(taskId);
    if (
      task === undefined ||
      !roots.has(task.rootTaskId) ||
      (task.id !== task.rootTaskId &&
        (task.parentTaskId === undefined ||
          tasks.get(task.parentTaskId)?.rootTaskId !== task.rootTaskId))
    )
      throw new TaskQueryError(-32044, "原 Session 用量后代与父链来源不一致。");
    const branch = new Set<string>();
    let ancestor = task;
    while (!reached.has(ancestor.id)) {
      signal?.throwIfAborted();
      if (branch.has(ancestor.id) || ancestor.parentTaskId === undefined)
        throw new TaskQueryError(-32044, "原 Session 用量父链成环或不能到达原根。");
      branch.add(ancestor.id);
      const parent = tasks.get(ancestor.parentTaskId);
      if (parent === undefined || parent.rootTaskId !== task.rootTaskId)
        throw new TaskQueryError(-32044, "原 Session 用量父链缺失或跨根。");
      ancestor = parent;
    }
    for (const id of branch) reached.add(id);
    rootForTask.set(task.id, task.rootTaskId);
  }
  const projection = new SessionUsageProjection(
    (id) => rootForTask.get(id),
    (id) => roots.has(id),
  );
  for await (const entry of source.entries(prefix, signal))
    for (const [factIndex, fact] of entry.facts.entries()) {
      const order = { journalSeq: entry.journalSeq, factIndex, recordedAt: entry.recordedAt };
      if (fact.kind === "task.evidence" && roots.has(fact.taskId))
        projection.appendEvidence({ ...fact, complete: true }, order);
      else if (
        fact.kind === "task.create" &&
        roots.has(fact.task.id) &&
        fact.task.acceptanceEvidence !== undefined
      )
        projection.appendEvidence(
          {
            taskId: fact.task.id,
            text: fact.task.acceptanceEvidence,
            source: "legacySnapshot",
            version: 0,
            complete: false,
          },
          order,
        );
    }
  return { projection, roots: roots.size, storeRootsWithoutSessionProvenance };
}
function add(total: number, value: number): number {
  const next = total + value;
  if (!Number.isSafeInteger(next)) throw new TaskQueryError(-32044, "原本地预算小计超过安全整数。");
  return next;
}
export function localUsageBudget(
  budgets: readonly HistoricalModelBudget[],
  roots: number,
): {
  source: "historical-local-root-pools";
  initializedRoots: number;
  uninitializedRoots: number;
  limit: number | null;
  confirmedTokens: number | null;
  availableTokens: number | null;
  historicalUnsettledReserved: number | null;
  unknownReserved: number | null;
  admissionClosedRoots: number;
} {
  let initializedRoots = 0,
    limit = 0,
    confirmedTokens = 0,
    availableTokens = 0,
    historicalUnsettledReserved = 0,
    unknownReserved = 0,
    admissionClosedRoots = 0;
  for (const budget of budgets) {
    if (budget.state !== "historical") continue;
    initializedRoots++;
    limit = add(limit, budget.limit);
    confirmedTokens = add(confirmedTokens, budget.confirmedTokens);
    availableTokens = add(availableTokens, budget.availableTokens);
    historicalUnsettledReserved = add(
      historicalUnsettledReserved,
      budget.historicalUnsettledReserved,
    );
    unknownReserved = add(unknownReserved, budget.unknownReserved);
    if (budget.admissionClosed) admissionClosedRoots++;
  }
  if (initializedRoots > roots) throw new TaskQueryError(-32044, "原用量预算多于核验根任务。");
  return {
    source: "historical-local-root-pools",
    initializedRoots,
    uninitializedRoots: roots - initializedRoots,
    limit: initializedRoots === 0 ? null : limit,
    confirmedTokens: initializedRoots === 0 ? null : confirmedTokens,
    availableTokens: initializedRoots === 0 ? null : availableTokens,
    historicalUnsettledReserved: initializedRoots === 0 ? null : historicalUnsettledReserved,
    unknownReserved: initializedRoots === 0 ? null : unknownReserved,
    admissionClosedRoots,
  };
}
