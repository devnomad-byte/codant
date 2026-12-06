import { BusError } from "@codant/core/bus";
import { queryTaskCatalog } from "./task-catalog-query.js";
import { queryTaskHistory } from "./task-history-query.js";
import { queryTaskChangeList, queryTaskChangeRead } from "./task-change-query.js";
import type {
  TaskChangeListParams,
  TaskChangeListResponse,
  TaskChangeReadParams,
  TaskChangeReadResponse,
} from "./task-change-protocol.js";
import type {
  TaskCatalogParams,
  TaskCatalogResponse,
  TaskHistoryBrowseParams,
  TaskHistoryBrowseResponse,
} from "./task-history-protocol.js";
import type { TaskCard } from "@codant/core/bus";

import { redactEventText } from "./event-redaction.js";
import { queryTaskPlan } from "./task-plan-query.js";
import { querySessionPlan } from "./session-plan-query.js";
import { querySessionUsage } from "./session-usage-query.js";
import type { SessionUsageParams, SessionUsageResponse } from "./session-usage-protocol.js";
import type { SessionPlanParams, SessionPlanResponse } from "./session-plan-protocol.js";
import type { TaskPlanParams, TaskPlanResponse } from "./task-plan-protocol.js";
import {
  schedulerStatusResponseSchema,
  taskInspectParamsSchema,
  taskInspectResponseSchema,
  taskEvidenceParamsSchema,
  taskEvidenceResponseSchema,
} from "./scheduler-protocol.js";
import type {
  QueryTaskSummary,
  SchedulerStatusResponse,
  TaskInspectParams,
  TaskInspectResponse,
  TaskEvidenceParams,
  TaskEvidenceResponse,
  TaskQueryCursor,
} from "./scheduler-protocol.js";
import {
  assertQueryFrame,
  decodeTaskQueryCursor,
  evidenceRecordPage,
  queryFrameFits,
  recordCursor,
  validBoundary,
} from "./task-query-pages.js";
import type { RawQueryRecord } from "./task-query-pages.js";
import {
  childCreationPage,
  factTaskId,
  locateTask,
  projectHistoricalBudget,
  projectTaskPage,
} from "./task-query-projection.js";
import type { LocatedTask } from "./task-query-projection.js";
import { queryDigest, TaskQueryError } from "./task-query-source.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";

function preview(text: string, maximum: number): string {
  const clean = redactEventText(text);
  return clean.slice(
    0,
    validBoundary(clean, Math.min(maximum, clean.length)) ? maximum : maximum - 1,
  );
}
const DECISION_CATEGORIES = ["queue", "file", "threshold", "budget"] as const;
type DecisionCategory = (typeof DECISION_CATEGORIES)[number];
type LatestDecision = Extract<TaskInspectResponse, { status: "found" }>["latestDecisions"][number];
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function decisionPayload(text: string): Record<string, unknown> | undefined {
  let json = text;
  // The actual schedule producer preserves its readable note before the complete JSON fact.
  const scheduleSuffix = text.indexOf('；{"version":1,"source":"subtask-schedule",');
  if (scheduleSuffix >= 0) json = text.slice(scheduleSuffix + 1);
  try {
    const value = object(JSON.parse(json) as unknown);
    return value?.version === 1 ? value : undefined;
  } catch {
    return undefined;
  }
}
function categoriesOf(value: Record<string, unknown>): DecisionCategory[] {
  const source = value.source;
  if (source === "subtask-queue-failure" || source === "subtask-queue-cancel")
    return typeof value.reason === "string" ? ["queue"] : [];
  if (
    source !== "subtask-schedule" &&
    source !== "subtask-reservation" &&
    source !== "subtask-budget"
  )
    return [];
  const categories: DecisionCategory[] = [];
  if (value.decision === "dispatch" || value.decision === "queue" || value.decision === "reject")
    categories.push("queue");
  if (
    (source === "subtask-schedule" && object(value.fileScope)?.checked === true) ||
    (source === "subtask-reservation" && object(value.conflict) !== undefined)
  )
    categories.push("file");
  if (
    source === "subtask-schedule" &&
    typeof value.threshold === "number" &&
    typeof value.stimulus === "number" &&
    typeof value.thresholdSource === "string"
  )
    categories.push("threshold");
  const budget = source === "subtask-budget" ? value : object(value.budget);
  if (object(budget?.snapshot) !== undefined && object(budget?.requirement) !== undefined)
    categories.push("budget");
  return categories;
}
function decisionValues(
  value: Record<string, unknown>,
  category: DecisionCategory,
): Record<string, unknown> {
  if (category === "queue")
    return {
      decision: value.decision,
      capacity: value.capacity,
      runningSubAnts: value.runningSubAnts,
      alarmPause: value.alarmPause,
      reason: value.reason,
    };
  if (category === "file")
    return {
      fileScope: value.fileScope,
      conflict: value.conflict,
      decision: value.decision,
      reason: value.reason,
    };
  if (category === "threshold")
    return {
      rawStimulus: value.rawStimulus,
      waitIncrement: value.waitIncrement,
      stimulus: value.stimulus,
      threshold: value.threshold,
      thresholdSource: value.thresholdSource,
      concentrations: value.concentrations,
      alarmPause: value.alarmPause,
    };
  const budget = value.source === "subtask-budget" ? value : object(value.budget);
  return {
    snapshot: budget?.snapshot,
    requirement: budget?.requirement,
    inputEstimateSource: budget?.inputEstimateSource,
    outputSource: budget?.outputSource,
    policy: budget?.policy,
    decision: budget?.decision,
    reason: budget?.reason,
  };
}
function summary(task: TaskCard, tasks: ReadonlyMap<string, TaskCard>): QueryTaskSummary {
  const parent = task.parentTaskId === undefined ? undefined : tasks.get(task.parentTaskId);
  const logicalTaskId = task.retryAttempt?.logicalTaskId ?? task.id;
  const dependencyPosition = parent?.dependencies.findIndex(
    (id) => (tasks.get(id)?.retryAttempt?.logicalTaskId ?? id) === logicalTaskId,
  );
  return {
    id: task.id,
    rootTaskId: task.rootTaskId,
    ...(task.parentTaskId === undefined ? {} : { parentTaskId: task.parentTaskId }),
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    titlePreview: preview(task.title, 1024),
    acceptancePreview: preview(task.acceptance, 1024),
    ...(task.failure === undefined ? {} : { failurePreview: preview(task.failure, 512) }),
    logicalTaskId,
    attempt: task.retryAttempt?.ordinal ?? 0,
    effective: parent === undefined || parent.dependencies.includes(task.id),
    ...(dependencyPosition === undefined || dependencyPosition < 0 ? {} : { dependencyPosition }),
  };
}
function creationRecord(located: LocatedTask): RawQueryRecord {
  return {
    journalSeq: located.position.journalSeq,
    factIndex: located.position.factIndex,
    recordedAt: located.recordedAt,
    command: located.command,
    ownerTaskId: located.task.id,
    source: "task.create",
    version: 1,
    complete: true,
    text: JSON.stringify({ kind: "task.create", task: located.task }),
  };
}
function projectionRecord(prefix: TaskQueryPrefix, task: TaskCard): RawQueryRecord {
  return {
    journalSeq: prefix.throughSeq,
    factIndex: 0,
    recordedAt: task.updatedAt,
    command: "query.taskProjection",
    ownerTaskId: task.id,
    source: "task-projection",
    version: 1,
    complete: true,
    text: JSON.stringify(task),
  };
}

/** Read-only leaf shared by RPC, CLI and TUI; observation cancellation never controls business IO. */
export class TaskQuery {
  constructor(readonly source: TaskQuerySource) {}

  get changesSupported(): boolean {
    return this.source.deps.store !== undefined && this.source.deps.changes !== undefined;
  }
  changeList(
    input: TaskChangeListParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<TaskChangeListResponse> {
    return queryTaskChangeList(this.source, input, id, signal);
  }
  changeRead(
    input: TaskChangeReadParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<TaskChangeReadResponse> {
    return queryTaskChangeRead(this.source, input, id, signal);
  }

  get historySupported(): boolean {
    return this.source.deps.store !== undefined && this.source.deps.readTaskHistory !== undefined;
  }
  catalog(
    input: TaskCatalogParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<TaskCatalogResponse> {
    return queryTaskCatalog(this.source, input, id, signal);
  }
  history(
    input: TaskHistoryBrowseParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<TaskHistoryBrowseResponse> {
    return queryTaskHistory(this.source, input, id, signal);
  }

  get planSupported(): boolean {
    return this.source.deps.store !== undefined && this.source.deps.readTaskPlan !== undefined;
  }
  plan(input: TaskPlanParams, id: string, signal?: AbortSignal): Promise<TaskPlanResponse> {
    return queryTaskPlan(this.source, input, id, signal);
  }

  get sessionPlanSupported(): boolean {
    return this.source.deps.store !== undefined && this.source.deps.readSessionPlan !== undefined;
  }
  sessionPlan(
    input: SessionPlanParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<SessionPlanResponse> {
    return querySessionPlan(this.source, input, id, signal);
  }

  get sessionUsageSupported(): boolean {
    return (
      this.source.deps.store !== undefined &&
      this.source.deps.readSessionUsage !== undefined &&
      this.source.deps.sessionUsageContext !== undefined
    );
  }
  sessionUsage(
    input: SessionUsageParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<SessionUsageResponse> {
    return querySessionUsage(this.source, input, id, signal);
  }

  status(id: string): SchedulerStatusResponse {
    const observation = this.source.deps.scheduler();
    const result = schedulerStatusResponseSchema.parse({
      ...observation,
      source: "runtime",
      ...(observation.failure === undefined ? {} : { failure: preview(observation.failure, 1024) }),
    });
    assertQueryFrame(id, result);
    return result;
  }

  #unsupported(taskId?: string): Extract<TaskInspectResponse, { status: "unsupported" }> {
    const result: Extract<TaskInspectResponse, { status: "unsupported" }> = {
      status: "unsupported",
      source: "unavailable",
      reason:
        "宿主没有原 TaskStore，不支持完整历史任务、attempt与固定水位；不能用当前预览冒充完整结果。",
      observedAt: this.source.deps.scheduler().observedAt,
    };
    const bus = this.source.deps.bus;
    if (bus !== undefined && taskId !== undefined) {
      let card: Pick<TaskCard, "id" | "status" | "title">;
      try {
        card = bus.taskGet(taskId).task;
      } catch (error) {
        if (
          error instanceof BusError &&
          error.code === "invalidTaskState" &&
          error.message === `Unknown task '${taskId}'`
        )
          return result;
        throw error;
      }
      const evidence = bus.evidence(taskId, undefined, 3).data.map((entry) => ({
        source: entry.source,
        version: entry.version,
        complete: entry.complete,
        preview: preview(entry.text, 1024),
      }));
      return {
        ...result,
        available: {
          source: "bus-current-preview",
          consistentHistory: false,
          taskId: card.id,
          status: card.status,
          titlePreview: preview(card.title, 1024),
          evidence,
          evidencePageComplete: false,
        },
      };
    }
    return result;
  }
  #prefix(cursor: TaskQueryCursor | undefined): TaskQueryPrefix {
    return this.source.prefix(cursor?.throughSeq, cursor?.fingerprint);
  }

  async inspect(
    input: TaskInspectParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<TaskInspectResponse> {
    const params = taskInspectParamsSchema.parse(input);
    assertQueryFrame(id, {});
    if (this.source.deps.store === undefined) return this.#unsupported(params.taskId);
    const cursor = params.cursor === undefined ? undefined : decodeTaskQueryCursor(params.cursor);
    if (cursor !== undefined && cursor.scope !== "children")
      throw new TaskQueryError(-32602, "该游标是完整字段/事实位置，请使用 task/evidence。");
    const prefix = this.#prefix(cursor);
    const located = await locateTask(this.source, prefix, params, signal);
    if (located === undefined)
      return {
        status: "not-found",
        ...prefix,
        reason: "截至该水位没有已创建的原任务。提交可能仍在队列；请保留UUID查询，不自动重发。",
      };
    if (
      cursor !== undefined &&
      (cursor.taskId !== located.task.id || cursor.rootId !== located.task.rootTaskId)
    )
      throw new TaskQueryError(-32602, "游标不属于此任务或原根。");
    if (cursor !== undefined)
      await this.#validateChildCursor(prefix, located.task.id, cursor, signal);
    const page = await childCreationPage(
      this.source,
      prefix,
      located.task.id,
      cursor,
      params.limit ?? 10,
      signal,
    );
    const tasks = await projectTaskPage(
      this.source,
      prefix,
      [located.task.id, ...page.data.map((child) => child.task.id)],
      signal,
    );
    const task = tasks.get(located.task.id)!;
    const fullTaskCursor = recordCursor(
      prefix,
      task.id,
      task.rootTaskId,
      "projection",
      projectionRecord(prefix, task),
    );
    const budget = await projectHistoricalBudget(this.source, prefix, task.rootTaskId, signal);
    const latestDecisions = await this.#latestDecisions(prefix, task.id, task.rootTaskId, signal);
    const children: QueryTaskSummary[] = [];
    const base = {
      status: "found" as const,
      ...prefix,
      task: summary(task, tasks),
      children,
      fullTaskCursor,
      effectiveDependencies: task.dependencies.slice(0, 50),
      dependenciesComplete: task.dependencies.length <= 50,
      dependencyCount: task.dependencies.length,
      budget,
      live: this.source.deps.live(task.id),
      latestDecisions,
    };
    let accepted = 0;
    for (const child of page.data) {
      children.push(summary(tasks.get(child.task.id)!, tasks));
      const nextCursor = recordCursor(
        prefix,
        task.id,
        task.rootTaskId,
        "children",
        creationRecord(child),
      );
      if (!queryFrameFits(id, { ...base, childrenComplete: false, nextCursor })) {
        children.pop();
        break;
      }
      accepted += 1;
    }
    if (accepted === 0 && page.data.length > 0)
      throw new TaskQueryError(-32602, "查询元数据超过帧预算，请查询完整字段页。");
    const more = accepted < page.data.length || page.next !== undefined;
    const nextCursor = more
      ? recordCursor(
          prefix,
          task.id,
          task.rootTaskId,
          "children",
          creationRecord(page.data[accepted - 1]!),
        )
      : undefined;
    const result = taskInspectResponseSchema.parse({
      ...base,
      childrenComplete: !more,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    });
    assertQueryFrame(id, result);
    return result;
  }

  async #validateChildCursor(
    prefix: TaskQueryPrefix,
    parentId: string,
    cursor: TaskQueryCursor,
    signal?: AbortSignal,
  ): Promise<void> {
    for await (const entry of this.source.entries(prefix, signal)) {
      if (entry.journalSeq !== cursor.journalSeq) continue;
      const fact = entry.facts[cursor.factIndex];
      if (
        fact?.kind !== "task.create" ||
        fact.task.parentTaskId !== parentId ||
        cursor.offset !== 0 ||
        cursor.recordSource !== "task.create" ||
        queryDigest(
          creationRecord({
            task: fact.task,
            position: cursor,
            recordedAt: entry.recordedAt,
            command: entry.command,
          }),
        ) !== cursor.recordDigest
      )
        throw new TaskQueryError(-32602, "子任务游标原创建来源不一致。");
      return;
    }
    throw new TaskQueryError(-32602, "子任务游标不在固定前缀中。");
  }

  async *#records(
    prefix: TaskQueryPrefix,
    taskId: string,
    rootId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<RawQueryRecord> {
    const family = new Set<string>();
    if (taskId === rootId) {
      for await (const entry of this.source.entries(prefix, signal))
        for (const fact of entry.facts)
          if (fact.kind === "task.create" && fact.task.rootTaskId === rootId)
            family.add(fact.task.id);
    } else family.add(taskId);
    for await (const entry of this.source.entries(prefix, signal))
      for (const [factIndex, fact] of entry.facts.entries()) {
        const ownerTaskId = factTaskId(fact);
        if (ownerTaskId === undefined || !family.has(ownerTaskId)) continue;
        const base = {
          journalSeq: entry.journalSeq,
          factIndex,
          recordedAt: entry.recordedAt,
          command: entry.command,
          ownerTaskId,
          version: 1 as const,
          complete: true,
        };
        if (fact.kind === "task.evidence")
          yield {
            ...base,
            source: "appendEvidence",
            text: fact.text,
            observedGeneration: fact.observedGeneration,
          };
        else if (
          fact.kind === "task.create" ||
          fact.kind === "task.patch" ||
          fact.kind === "task.delegationRetired" ||
          fact.kind === "task.childDecision"
        )
          yield { ...base, source: fact.kind, text: JSON.stringify(fact) };
        if (fact.kind === "task.create" && fact.task.acceptanceEvidence !== undefined)
          yield {
            ...base,
            source: "legacySnapshot",
            version: 0,
            complete: false,
            text: fact.task.acceptanceEvidence,
          };
      }
  }

  async #latestDecisions(
    prefix: TaskQueryPrefix,
    taskId: string,
    rootId: string,
    signal?: AbortSignal,
  ): Promise<Extract<TaskInspectResponse, { status: "found" }>["latestDecisions"]> {
    const latest = new Map<DecisionCategory, LatestDecision>();
    for await (const record of this.#records(prefix, taskId, rootId, signal)) {
      if (record.source !== "appendEvidence") continue;
      const value = decisionPayload(record.text);
      if (value === undefined || typeof value.source !== "string") continue;
      for (const category of categoriesOf(value))
        latest.set(category, {
          category,
          state: "known",
          ownerTaskId: record.ownerTaskId,
          source: preview(value.source, 256),
          journalSeq: record.journalSeq,
          factIndex: record.factIndex,
          recordedAt: record.recordedAt,
          preview: preview(JSON.stringify(decisionValues(value, category)), 1024),
          cursor: recordCursor(prefix, taskId, rootId, "evidence", record),
        });
    }
    return DECISION_CATEGORIES.map(
      (category) =>
        latest.get(category) ?? {
          category,
          state: "unknown",
          reason: "固定水位内没有该类完整决策来源；未补猜数值。",
        },
    );
  }

  async evidence(
    input: TaskEvidenceParams,
    id: string,
    signal?: AbortSignal,
  ): Promise<TaskEvidenceResponse> {
    const params = taskEvidenceParamsSchema.parse(input);
    assertQueryFrame(id, {});
    if (this.source.deps.store === undefined) return this.#unsupported(params.taskId);
    const cursor = params.cursor === undefined ? undefined : decodeTaskQueryCursor(params.cursor);
    if (cursor?.scope === "children")
      throw new TaskQueryError(-32602, "该游标是子任务页，请使用 task/inspect。");
    const prefix = this.#prefix(cursor);
    const located = await locateTask(this.source, prefix, { taskId: params.taskId }, signal);
    if (located === undefined)
      return {
        status: "not-found",
        ...prefix,
        reason: "截至该水位没有原任务创建事实，不自动重发或执行。",
      };
    const rootId = located.task.rootTaskId;
    if (cursor !== undefined && (cursor.taskId !== params.taskId || cursor.rootId !== rootId))
      throw new TaskQueryError(-32602, "事实游标不属于此任务或原根。");
    const scope = cursor?.scope ?? "evidence";
    let records: AsyncIterable<RawQueryRecord>;
    if (scope === "projection") {
      const tasks = await projectTaskPage(this.source, prefix, [params.taskId], signal);
      const record = projectionRecord(prefix, tasks.get(params.taskId)!);
      records = (async function* () {
        yield record;
      })();
    } else records = this.#records(prefix, params.taskId, rootId, signal);
    const result = taskEvidenceResponseSchema.parse(
      await evidenceRecordPage(records, {
        prefix,
        taskId: params.taskId,
        rootId,
        ...(cursor === undefined ? {} : { cursor }),
        id,
        limit: params.limit ?? 20,
        scope,
      }),
    );
    assertQueryFrame(id, result);
    return result;
  }
}
