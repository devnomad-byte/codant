import { createHash } from "node:crypto";
import { setImmediate as yieldQuery } from "node:timers/promises";

import type { JournalEntry, PheromoneBus, TaskStore } from "@codant/core/bus";
import type { ModelBudgetSnapshot } from "@codant/core/model";
import type {
  PlanConfirmation,
  PlanHistoryResult,
  CompactionUsageHistory,
  CompactionTicketMatch,
  TaskHistoryReadInput,
  TaskHistoryReadResult,
  TaskChangeStore,
} from "@codant/core/ant";
import type { SessionUsageContext } from "./session-usage-protocol.js";

export interface SchedulerObservation {
  readonly enabled: boolean;
  readonly maxParallelAnts: number;
  readonly maxTurnsPerSubtask: number;
  readonly thresholdPersist: boolean;
  readonly stopped: boolean;
  readonly failed: boolean;
  readonly failure?: string;
  readonly observedAt: number;
  readonly threshold: {
    readonly loaded: boolean;
    readonly source: string;
    readonly unsaved: boolean;
    readonly pendingSaves: number;
    readonly saveFailed: boolean;
    readonly circuit?: {
      readonly parentTaskId: string;
      readonly until: number;
      readonly alarm: number;
    };
  };
}
export interface LiveTaskObservation {
  readonly source: "live-owner" | "cold-unknown";
  readonly observedAt: number;
  readonly owned: boolean;
  readonly returned?: boolean;
  readonly cancelRequested?: boolean;
  readonly activeBudget?: ModelBudgetSnapshot;
}
export interface TaskQueryPrefix {
  readonly source: "task-store-journal";
  readonly version: 1;
  readonly throughSeq: number;
  readonly fingerprint: string;
}
export interface TaskQuerySourceDeps {
  readonly changes?: Pick<TaskChangeStore, "list" | "read">;
  readonly readTaskHistory?: (
    input: TaskHistoryReadInput,
    signal?: AbortSignal,
  ) => Promise<TaskHistoryReadResult>;
  readonly readSessionTaskHistory?: (
    sessionId: string,
    input: TaskHistoryReadInput,
    signal?: AbortSignal,
  ) => Promise<TaskHistoryReadResult>;
  readonly store?: Pick<TaskStore, "readJournal" | "watermarks">;
  readonly bus?: PheromoneBus;
  readonly readTaskPlan?: (
    taskId: string,
    confirmation: PlanConfirmation | undefined,
    signal?: AbortSignal,
  ) => Promise<PlanHistoryResult>;
  readonly readSessionPlan?: (
    sessionId: string,
    confirmation: PlanConfirmation | undefined,
    signal?: AbortSignal,
  ) => Promise<PlanHistoryResult & { readonly sessionAttached: boolean }>;
  readonly readSessionUsage?: (
    sessionId: string,
    matches: CompactionTicketMatch,
    signal?: AbortSignal,
  ) => Promise<CompactionUsageHistory>;
  readonly sessionUsageContext?: (sessionId: string) => SessionUsageContext;
  readonly scheduler: () => SchedulerObservation;
  readonly live: (taskId: string) => LiveTaskObservation;
}
export class TaskQueryError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
export function queryDigest(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TaskQueryError(-32602, "查询来源不能规范编码。");
  return createHash("sha256").update(encoded).digest("hex");
}

/** The default factory supplies its already verified original store, never a second database. */
export class TaskQuerySource {
  constructor(readonly deps: TaskQuerySourceDeps) {}

  prefix(throughSeq?: number, fingerprint?: string): TaskQueryPrefix {
    const store = this.deps.store;
    if (store === undefined)
      throw new TaskQueryError(-32042, "宿主没有原 TaskStore，不支持完整历史任务/attempt查询。");
    const current = store.watermarks.lastJournalSeq;
    const fixed = throughSeq ?? current;
    if (!Number.isSafeInteger(fixed) || fixed < 0 || fixed > current)
      throw new TaskQueryError(-32602, "查询水位无效或来自未来。");
    const first = fixed === 0 ? [] : store.readJournal(1, Math.min(32, fixed));
    const actual = queryDigest({ source: "task-store-journal", version: 1, first });
    if (fingerprint !== undefined && fingerprint !== actual)
      throw new TaskQueryError(-32602, "查询来源已改变，原游标不能用于这个存储。");
    return { source: "task-store-journal", version: 1, throughSeq: fixed, fingerprint: actual };
  }

  async *entries(prefix: TaskQueryPrefix, signal?: AbortSignal): AsyncGenerator<JournalEntry> {
    const store = this.deps.store;
    if (store === undefined) throw new TaskQueryError(-32042, "原完整历史来源不可用。");
    for (let next = 1; next <= prefix.throughSeq;) {
      if (signal?.aborted)
        throw new TaskQueryError(-32800, "查询已取消；原业务任务继续由宿主监督。");
      const page = store.readJournal(next, Math.min(128, prefix.throughSeq - next + 1));
      if (
        page.length !== Math.min(128, prefix.throughSeq - next + 1) ||
        page.some((entry, index) => entry.journalSeq !== next + index)
      )
        throw new TaskQueryError(-32044, "原任务历史前缀不完整，不能猜测结果。");
      for (const entry of page) yield entry;
      next += page.length;
      await yieldQuery();
    }
  }
}
