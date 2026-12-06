import { projectFacts, recordSessionSubmission } from "@codant/core/bus";
import type { InternalFact, ProjectionRow, TaskCard } from "@codant/core/bus";
import { ModelBudgetProjection } from "@codant/core/model";
import type { HistoricalModelBudget } from "@codant/core/model";

import { TaskQueryError } from "./task-query-source.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";

export interface QueryPosition {
  readonly journalSeq: number;
  readonly factIndex: number;
}
export interface LocatedTask {
  readonly task: TaskCard;
  readonly position: QueryPosition;
  readonly recordedAt: number;
  readonly command: string;
}
export interface TaskSelection {
  readonly taskId?: string | undefined;
  readonly submissionId?: string | undefined;
  readonly sessionId?: string | undefined;
}

/** Scan creation provenance, including global UUID uniqueness, without caching all task cards. */
export async function locateTask(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  selection: TaskSelection,
  signal?: AbortSignal,
): Promise<LocatedTask | undefined> {
  const submissions = new Map<string, string>();
  let found: LocatedTask | undefined;
  for await (const entry of source.entries(prefix, signal)) {
    for (const [factIndex, fact] of entry.facts.entries()) {
      if (fact.kind !== "task.create") continue;
      recordSessionSubmission(fact.task, submissions);
      if (
        (selection.taskId !== undefined && fact.task.id === selection.taskId) ||
        (selection.submissionId !== undefined &&
          fact.task.sessionSubmission?.submissionId === selection.submissionId)
      ) {
        if (found !== undefined)
          throw new TaskQueryError(-32044, "原任务创建定位重复，拒绝选择其中一张卡。");
        found = {
          task: fact.task,
          position: { journalSeq: entry.journalSeq, factIndex },
          recordedAt: entry.recordedAt,
          command: entry.command,
        };
      }
    }
  }
  if (
    found !== undefined &&
    selection.sessionId !== undefined &&
    found.task.sessionSubmission?.sessionId !== selection.sessionId
  )
    throw new TaskQueryError(-32602, "提交所属原会话与查询身份不一致。");
  return found;
}

function factTaskId(fact: InternalFact): string | undefined {
  if (fact.kind === "task.create") return fact.task.id;
  if (fact.kind === "task.patch") return fact.id;
  if (
    fact.kind === "task.evidence" ||
    fact.kind === "task.childDecision" ||
    fact.kind === "task.delegationRetired"
  )
    return fact.taskId;
  return undefined;
}
function addRelations(task: TaskCard, needed: Set<string>): void {
  needed.add(task.rootTaskId);
  if (task.parentTaskId !== undefined) needed.add(task.parentTaskId);
  for (const id of task.dependencies) needed.add(id);
  if (task.retryAttempt !== undefined) {
    needed.add(task.retryAttempt.logicalTaskId);
    needed.add(task.retryAttempt.previousTaskId);
  }
}

/** Rebuild only selected cards and the relationships required by the original pure validator. */
export async function projectTaskPage(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  selected: readonly string[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, TaskCard>> {
  const needed = new Set(selected);
  let previousSize: number;
  do {
    previousSize = needed.size;
    for await (const entry of source.entries(prefix, signal))
      for (const fact of entry.facts) {
        const id = factTaskId(fact);
        if (id === undefined || !needed.has(id)) continue;
        if (fact.kind === "task.create") addRelations(fact.task, needed);
        if (fact.kind === "task.patch")
          for (const dependency of fact.set.dependencies ?? []) needed.add(dependency);
        if (fact.kind === "task.childDecision") needed.add(fact.parentTaskId);
      }
  } while (needed.size !== previousSize);
  const rows = new Map<string, ProjectionRow>();
  for await (const entry of source.entries(prefix, signal)) {
    const facts = entry.facts.filter((fact) => {
      const id = factTaskId(fact);
      return id !== undefined && needed.has(id);
    });
    if (facts.length === 0) continue;
    for (const row of projectFacts(
      facts,
      (kind, id) => (kind === "task" ? rows.get(id) : undefined),
      entry.recordedAt,
      entry.command,
      entry.journalSeq,
    ))
      if (row.kind === "task") rows.set(row.value.id, row);
  }
  const tasks = new Map<string, TaskCard>();
  for (const [id, row] of rows) if (row.kind === "task") tasks.set(id, row.value);
  if (selected.some((id) => !tasks.has(id)))
    throw new TaskQueryError(-32044, "原任务前缀缺少所选卡，不能用实时投影补齐。");
  return tasks;
}

export async function childCreationPage(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  parentId: string,
  after: QueryPosition | undefined,
  limit: number,
  signal?: AbortSignal,
): Promise<{ data: LocatedTask[]; next?: QueryPosition }> {
  const data: LocatedTask[] = [];
  for await (const entry of source.entries(prefix, signal))
    for (const [factIndex, fact] of entry.facts.entries()) {
      if (
        fact.kind !== "task.create" ||
        fact.task.parentTaskId !== parentId ||
        (after !== undefined &&
          (entry.journalSeq < after.journalSeq ||
            (entry.journalSeq === after.journalSeq && factIndex <= after.factIndex)))
      )
        continue;
      data.push({
        task: fact.task,
        position: { journalSeq: entry.journalSeq, factIndex },
        recordedAt: entry.recordedAt,
        command: entry.command,
      });
      if (data.length > limit)
        return { data: data.slice(0, limit), next: data[limit - 1]!.position };
    }
  return { data };
}

export async function projectHistoricalBudget(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  rootId: string,
  signal?: AbortSignal,
): Promise<HistoricalModelBudget> {
  const lineage = new Set<string>();
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts)
      if (fact.kind === "task.create" && fact.task.rootTaskId === rootId) lineage.add(fact.task.id);
  const budget = new ModelBudgetProjection(rootId, (id) => (lineage.has(id) ? rootId : undefined));
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      if (fact.kind === "task.evidence" && fact.taskId === rootId)
        budget.appendEvidence({
          text: fact.text,
          source: fact.source,
          version: fact.version,
          complete: true,
        });
      if (
        fact.kind === "task.create" &&
        fact.task.id === rootId &&
        fact.task.acceptanceEvidence !== undefined
      )
        budget.appendEvidence({
          text: fact.task.acceptanceEvidence,
          source: "legacySnapshot",
          version: 0,
          complete: false,
        });
    }
  return budget.snapshot();
}

export { factTaskId };
