import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { estimateMessage } from "../context/estimate.js";
import { normalizeHistory } from "../context/history-view.js";
import { hasAntMailData, isCompleteAntMailProjection } from "../context/ant-mail-context.js";
import { buildRequestView } from "../context/request-view.js";
import type { RequestContext } from "../context/request-view.js";
import { taskContextViewSchema } from "../context/task-context-schema.js";
import type { TaskContextSource, TaskContextView } from "../context/task-context-schema.js";
import { readUserFileProjection, withUserFileProjection } from "../context/user-file-projection.js";
import type { CompactionAttempt } from "../context/compaction-attempt-schema.js";
import type { ModelClient } from "../model/client.js";
import type { ModelBudgetOwner } from "../model/token-budget.js";
import type { BoundModel, NeutralMessage, NeutralResult } from "../model/types.js";
import {
  activePrivateToolMessages,
  assertNativeContinuationAvailable,
} from "../model/native-search.js";
import { stripSearchCalls } from "../model/types.js";
import { contextPressure, COMPACT_THRESHOLD_RATIO } from "./context-budget.js";
import { runCompact, summaryAsMessage } from "./compact-session.js";
import { envelopesOf, envelope } from "./history-manager.js";
import type { TurnEmitter } from "./events.js";

export interface TaskContextStore {
  snapshot(rawCount: number): Promise<TaskContextSource>;
  attempt(fact: CompactionAttempt): Promise<void>;
  adopt(view: TaskContextView): Promise<void>;
  failed(reason: string): Promise<void>;
}

function retainedHistoryIsComplete(
  history: readonly NeutralMessage[],
  view: ReturnType<typeof buildRequestView>,
): boolean {
  if (view.dropped > 0 || view.repaired > 0) return false;
  const messages = new Set(view.request.messages);
  return history.every((message) => {
    if (messages.has(message)) return true;
    if (hasAntMailData(message))
      return view.request.messages.some((projected) =>
        isCompleteAntMailProjection(message, projected),
      );
    if (message.role !== "user" || message.fileAttachments === undefined) return false;
    // File delivery always projects a new message, including when it keeps every byte.
    const complete = withUserFileProjection(message, message.fileAttachments);
    return view.request.messages.some(
      (projected) =>
        readUserFileProjection(projected) !== undefined && isDeepStrictEqual(projected, complete),
    );
  });
}

/** Independent request history; the host's append-only raw array is never replaced. */
export class TaskContext {
  #base: readonly NeutralMessage[] = [];
  #rawEnd = 0;
  #viewId: string | undefined;
  #attemptedEnd = -1;
  #failures = 0;
  #usage: { inputTokens: number; outputTokens: number } | undefined;
  #usageCount = -1;

  constructor(
    private readonly deps: {
      history: NeutralMessage[];
      modelClient: ModelClient;
      bound: BoundModel;
      budgetOwner: ModelBudgetOwner | undefined;
      taskId: string;
      rootTaskId: string;
      store: TaskContextStore | undefined;
      signal: AbortSignal | undefined;
      assertCurrent(): void;
      project(history: readonly NeutralMessage[]): NeutralMessage[];
      emitter: TurnEmitter;
    },
  ) {}

  #history(): NeutralMessage[] {
    return [...this.#base, ...this.deps.history.slice(this.#rawEnd)];
  }

  #project(history: readonly NeutralMessage[], boundary = false): NeutralMessage[] {
    // Keep raw object identity for the next checkpoint; only model projection sheds wire state.
    return this.deps.project(
      history.map((message) =>
        boundary || this.#base.includes(message) ? stripSearchCalls(message) : message,
      ),
    );
  }

  observe(result: NeutralResult, complete: boolean): void {
    const { inputTokens, outputTokens } = result.usage;
    if (complete && inputTokens !== undefined && outputTokens !== undefined) {
      this.#usage = { inputTokens, outputTokens };
      // The Worker records this response immediately after observing it.
      this.#usageCount = this.#history().length + 1;
    } else {
      this.#usage = undefined;
      this.#usageCount = -1;
    }
  }

  async prepare(input: Omit<RequestContext, "history">): Promise<{
    view: ReturnType<typeof buildRequestView>;
    adopted: boolean;
    historyComplete: boolean;
  }> {
    const original = this.#history();
    assertNativeContinuationAvailable(original);
    const history = this.#project(original);
    const view = buildRequestView({ ...input, history });
    const historyComplete = history.every((message) => view.request.messages.includes(message));
    const pressure = contextPressure({
      ...(this.#usage === undefined ? {} : { lastUsage: this.#usage }),
      lastUsageMessageCount: this.#usageCount,
      messages: history,
      contextWindow: this.deps.bound.contextWindow,
      estimator: (message) => estimateMessage(message as NeutralMessage),
    });
    const store = this.deps.store;
    const rawEnd = this.deps.history.length;
    if (
      store === undefined ||
      activePrivateToolMessages(original).length > 0 ||
      this.#failures >= 3 ||
      this.#attemptedEnd === rawEnd ||
      (pressure.ratio < COMPACT_THRESHOLD_RATIO && view.dropped === 0)
    )
      return { view, adopted: false, historyComplete };
    this.#attemptedEnd = rawEnd;
    this.deps.assertCurrent();
    this.deps.signal?.throwIfAborted();
    const source = await store.snapshot(rawEnd);
    this.deps.assertCurrent();
    const beforeTokens = history.reduce((sum, message) => sum + estimateMessage(message), 0);
    this.deps.emitter.emit("compact/started", {
      reason: "auto",
      beforeMessages: history.length,
      beforeTokens,
      contextWindow: this.deps.bound.contextWindow,
    });
    let storageFailure: { cause: unknown } | undefined;
    let outcome: Awaited<ReturnType<typeof runCompact>>;
    try {
      outcome = await runCompact(
        {
          modelClient: this.deps.modelClient,
          boundModel: this.deps.bound,
          capacityContext: { taskId: this.deps.taskId, rootTaskId: this.deps.rootTaskId },
          ...(this.deps.budgetOwner === undefined
            ? {}
            : {
                budgetScope: this.deps.budgetOwner.scope(this.deps.taskId, "compact"),
              }),
          ...(this.deps.signal === undefined ? {} : { signal: this.deps.signal }),
          assertCurrent: this.deps.assertCurrent,
          snapshot: async () => undefined,
          onAttempt: async (fact) => {
            try {
              await this.#writeCompactionRecord(() => store.attempt(fact));
            } catch (error) {
              storageFailure = { cause: error };
              throw error;
            }
          },
        },
        history,
      );
    } catch (error) {
      this.deps.assertCurrent();
      this.deps.signal?.throwIfAborted();
      if (storageFailure !== undefined) throw storageFailure.cause;
      return this.#failed(view, String(error));
    }
    this.deps.assertCurrent();
    const summary = envelope(summaryAsMessage(outcome.summary), "compaction-summary").message;
    const batches = normalizeHistory(original);
    const latest = original.findLastIndex(
      (message) => message.role === "user" && !hasAntMailData(message),
    );
    const selected = new Set<number>();
    const originalIds = new Map(
      envelopesOf(this.deps.history).map((item) => [item.message, item.id]),
    );
    let used = 0;
    const budget = Math.min(8000, view.limits.history);
    for (let index = batches.length - 1; index >= 0; index--) {
      const batch = batches[index];
      if (
        batch === undefined ||
        batch.repaired > 0 ||
        batch.messages.some((message) => !originalIds.has(message))
      )
        continue;
      const cost = batch.messages.reduce((sum, message) => sum + estimateMessage(message), 0);
      if (batch.sourceIndex !== latest && used + cost > budget) continue;
      selected.add(index);
      used += cost;
    }
    let kept = batches.flatMap((batch, index) => (selected.has(index) ? batch.messages : []));
    let next = [summary, ...kept];
    let candidate = this.#project(next, true);
    let nextView = buildRequestView({ ...input, history: candidate });
    let complete = retainedHistoryIsComplete(candidate, nextView);
    while (!complete) {
      const remove = [...selected]
        .sort((a, b) => a - b)
        .find((index) => batches[index]?.sourceIndex !== latest);
      if (remove === undefined) break;
      selected.delete(remove);
      kept = batches.flatMap((batch, index) => (selected.has(index) ? batch.messages : []));
      next = [summary, ...kept];
      candidate = this.#project(next, true);
      nextView = buildRequestView({ ...input, history: candidate });
      complete = retainedHistoryIsComplete(candidate, nextView);
    }
    if (!complete) return this.#failed(view, "摘要和完整尾部不适配当前模型预算，原视图保留");
    const afterTokens = candidate.reduce((sum, message) => sum + estimateMessage(message), 0);
    if (afterTokens >= beforeTokens)
      return this.#failed(view, "摘要和完整尾部没有缩减上下文，原视图保留");
    const record = taskContextViewSchema.parse({
      version: 1,
      kind: "codant-task-context-view",
      viewId: randomUUID(),
      ...(this.#viewId === undefined ? {} : { previousViewId: this.#viewId }),
      source,
      inputHash: createHash("sha256").update(JSON.stringify(history)).digest("hex"),
      hashAlgorithm: "sha256-json-v1",
      createdAt: Date.now(),
      summary: outcome.summary,
      modelUsed: outcome.modelUsed,
      keptRecordIds: kept.map((message) => originalIds.get(message)),
      beforeTokens,
      afterTokens,
    });
    await this.#writeCompactionRecord(() => store.adopt(record));
    this.deps.assertCurrent();
    this.deps.signal?.throwIfAborted();
    this.#base = next;
    this.#rawEnd = rawEnd;
    this.#viewId = record.viewId;
    this.#usage = undefined;
    this.#usageCount = -1;
    this.#failures = 0;
    this.deps.emitter.emit("compact/completed", {
      reason: "auto",
      beforeMessages: history.length,
      keptMessages: next.length,
      beforeTokens,
      pressureAfter: afterTokens / this.deps.bound.contextWindow,
      summaryPreview: outcome.summary.slice(0, 200),
    });
    const currentHistory = this.#project(this.#history());
    const currentView = buildRequestView({ ...input, history: currentHistory });
    return {
      view: currentView,
      adopted: true,
      historyComplete: currentHistory.every((message) =>
        currentView.request.messages.includes(message),
      ),
    };
  }

  async #writeCompactionRecord(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      try {
        this.deps.assertCurrent();
        this.deps.signal?.throwIfAborted();
        this.deps.emitter.emit("compact/failed", {
          reason: "auto",
          error: "子任务压缩记录的持久写入或关闭未确认，本轮未继续后续模型请求。请查看原任务证据。",
        });
      } catch {
        // A stale owner or a failed observer must not replace the original storage error.
      }
      throw error;
    }
  }

  async #failed(
    view: ReturnType<typeof buildRequestView>,
    error: string,
  ): Promise<{
    view: ReturnType<typeof buildRequestView>;
    adopted: false;
    historyComplete: false;
  }> {
    this.#failures++;
    const reason = error.slice(0, 300);
    const store = this.deps.store;
    if (store !== undefined) await this.#writeCompactionRecord(() => store.failed(reason));
    this.deps.emitter.emit("compact/failed", {
      reason: "auto",
      error: reason,
      consecutiveFailures: this.#failures,
      circuitOpen: this.#failures >= 3,
    });
    return { view, adopted: false, historyComplete: false };
  }
}
