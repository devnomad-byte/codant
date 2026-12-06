import { ConfigError } from "../model/types.js";
import { appendSessionHistory } from "./history-manager.js";
import { sessionsDir } from "./session-history.js";
import type { SessionManagerDeps, SessionEntry } from "./session-types.js";
import type { SessionFileSuggestionAccess } from "./session-file-suggestion-access.js";
import type { SessionResidency } from "./session-residency.js";
import type { SessionTurnSupervisor } from "./session-turn-supervisor.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { ImageFiles } from "./image-files.js";
import type { SessionHistoryPersistence } from "./session-history-persistence.js";
import type { SessionCompaction } from "./session-compaction.js";
import type { SessionLifecycleHooks } from "./session-lifecycle-hooks.js";
import type { SessionOperations } from "./session-operations.js";

/** Original exit confirmation, including a separately owned terminal notification. */
export class SessionExit {
  constructor(
    private readonly deps: SessionManagerDeps,
    private readonly host: {
      signal: AbortSignal;
      entries: Map<string, SessionEntry>;
      fileSuggestions: SessionFileSuggestionAccess;
      residency: SessionResidency;
      turns: SessionTurnSupervisor;
      toolReads: ToolReadOwner;
      imageFiles: ImageFiles;
      history: SessionHistoryPersistence;
      compaction: SessionCompaction;
      lifecycle: SessionLifecycleHooks;
      ownedAnts: Set<string>;
      pendingAnts: Set<string>;
    },
  ) {}

  stopWorkers(ownedAnts: readonly string[]): unknown[] {
    const failures: unknown[] = [];
    for (const entry of this.host.entries.values()) {
      try {
        entry.scout.stopSandbox?.();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const id of ownedAnts) {
      try {
        this.deps.registry?.get(id)?.abortController.abort();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  async drainWorkers(): Promise<unknown[]> {
    const results = await Promise.allSettled(
      [...this.host.entries.values()].map(async (entry) => {
        await entry.scout.drainSandbox?.();
        entry.scout.assertSandboxSettled?.();
      }),
    );
    return results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
  }

  releaseAll(): void {
    const h = this.host,
      failures: unknown[] = [];
    for (const entry of h.entries.values()) entry.scout.assertSandboxSettled?.();
    for (const id of [...h.ownedAnts]) {
      try {
        this.deps.registry?.unregister(id, "shutdown");
        h.ownedAnts.delete(id);
        h.pendingAnts.delete(id);
      } catch (error) {
        h.pendingAnts.add(id);
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "Session unregister failed");
    for (const entry of h.entries.values()) h.residency.release(entry);
    h.entries.clear();
    h.compaction.clear();
  }

  enqueue(
    operations: SessionOperations,
    sessionId: string,
    canClose?: () => boolean,
  ): Promise<void> {
    const entry = this.host.entries.get(sessionId);
    const closing = operations.admit(sessionId, () => this.close(sessionId, canClose));
    if (canClose !== undefined || entry === undefined) return closing.result;
    return operations
      .recoverBefore(sessionId, closing, async () => {
        this.host.signal.throwIfAborted();
        if (this.host.entries.get(sessionId) !== entry)
          throw new ConfigError("原退出会话已变化，未恢复其它会话。");
        // A settled turn can still have an unconfirmed closing save from a previous exit attempt.
        await this.host.residency.save(entry);
        if (this.host.compaction.hasUnconfirmedRead(entry)) {
          await this.host.compaction.confirmReadClosesFor(entry);
          this.host.signal.throwIfAborted();
          if (this.host.entries.get(sessionId) !== entry)
            throw new ConfigError("原退出会话已变化，未恢复其它会话。");
        }
        const failures = this.host.turns.settleReturned(entry);
        if (failures.length > 0) throw new AggregateError(failures, "原退出轮次恢复未确认");
      })
      .then(
        () => closing.result,
        (error: unknown) => {
          closing.withdraw(error);
          throw error;
        },
      );
  }

  async close(sessionId: string, canClose?: () => boolean): Promise<void> {
    const h = this.host;
    h.signal.throwIfAborted();
    const entry = h.entries.get(sessionId);
    if (entry === undefined) return;
    if (canClose?.() === false) return;
    await h.fileSuggestions.releaseAll(sessionId);
    if (canClose === undefined) {
      await h.residency.save(entry);
      const failures = h.turns.settleReturned(entry);
      if (failures.length > 0) throw new AggregateError(failures, "原关闭轮次未收束");
    }
    h.turns.assertReady(entry);
    h.toolReads.assertSettled(entry.scout);
    h.imageFiles.assertSettled(entry.scout);
    h.lifecycle.assertReady(entry);
    await h.lifecycle.ended(entry);
    if (canClose !== undefined)
      await appendSessionHistory(
        entry.session.historyDirectory ?? sessionsDir(),
        sessionId,
        entry,
        h.signal,
      );
    h.signal.throwIfAborted();
    await h.history.release(sessionId, async () => {
      h.signal.throwIfAborted();
      if (canClose?.() === false) return false;
      h.turns.assertReady(entry);
      h.toolReads.assertSettled(entry.scout);
      h.imageFiles.assertSettled(entry.scout);
      h.lifecycle.assertReady(entry);
      if (canClose !== undefined) entry.scout.assertSandboxSettled?.();
      if (
        h.history.views.hasUnconfirmedCloseFor(sessionId) ||
        h.compaction.hasUnconfirmedRead(entry)
      )
        throw new ConfigError("会话资源关闭尚未确认，原登记保留。");
      h.residency.seal(entry);
      // The final close decision is now committed; an earlier cancelled eviction never stops it.
      entry.scout.stopSandbox?.();
      await entry.scout.drainSandbox?.();
      entry.scout.assertSandboxSettled?.();
      if (entry.antId !== undefined) {
        try {
          this.deps.registry?.unregister(entry.antId, "completed");
        } catch (error) {
          h.pendingAnts.add(entry.antId);
          throw error;
        }
        h.ownedAnts.delete(entry.antId);
        h.pendingAnts.delete(entry.antId);
      }
      h.residency.release(entry);
      h.entries.delete(sessionId);
      return true;
    });
  }
}
