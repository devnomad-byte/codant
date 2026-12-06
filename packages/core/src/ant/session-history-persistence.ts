import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { ConfigError } from "../model/types.js";
import { SessionHistoryWriter } from "./session-history-writer.js";
import type { SessionEntry } from "./session-types.js";
import { ModelViewFiles } from "./model-view.js";
import { confirmPendingCompaction } from "./session-compaction-persistence.js";
import { hasPendingSessionGuidance, settleSessionGuidance } from "./session-guidance-history.js";
import {
  assertPendingSessionFileAttachments,
  confirmPendingSessionFileAttachments,
  prepareFailedSessionFileAttachments,
  hasPendingSessionFileInput,
} from "./session-file-history.js";

/** Host-only guards for recent selection; original active writers are never recovered here. */
export interface PendingHistorySelection {
  readonly assertCurrent: () => void;
  readonly resident: (id: string, entry: SessionEntry, writer: SessionHistoryWriter) => boolean;
  readonly busy: (id: string) => boolean;
  readonly recover: (id: string, writer: SessionHistoryWriter) => Promise<void>;
}

/** Writer ownership outlives SessionEntry removal and accepted operation cancellation. */
export class SessionHistoryPersistence {
  readonly views = new ModelViewFiles();
  readonly #writers = new Map<string, SessionHistoryWriter>();
  readonly #entries = new Map<string, SessionEntry>();

  get hasActiveWork(): boolean {
    return (
      this.views.hasUnconfirmedClose ||
      [...this.#writers.values()].some((writer) => writer.hasUnconfirmedWork) ||
      [...this.#entries.values()].some(
        (entry) =>
          hasPendingSessionFileInput(entry) ||
          hasPendingSessionGuidance(entry) ||
          entry.pendingHistory !== undefined ||
          (entry.pendingCompaction !== undefined && !entry.pendingCompaction.applied),
      )
    );
  }

  writer(dir: string, id: string, entry?: SessionEntry): SessionHistoryWriter {
    const owned = this.#entries.get(id);
    if (
      entry !== undefined &&
      (entry.session.id !== id || (owned !== undefined && owned !== entry))
    )
      throw new ConfigError("历史结算entry身份不符，未重绑原owner");
    const known = this.#writers.get(id);
    if (known !== undefined && known.dir !== resolve(dir))
      throw new ConfigError("历史追加owner目录已变化，未重绑");
    const writer = known ?? new SessionHistoryWriter(dir, id, { segmented: true });
    this.#writers.set(id, writer);
    if (entry !== undefined) this.#entries.set(id, entry);
    return writer;
  }

  ownsWriter(dir: string, id: string, entry: SessionEntry, writer: SessionHistoryWriter): boolean {
    return (
      this.#entries.get(id) === entry &&
      this.#writers.get(id) === writer &&
      writer.dir === resolve(dir) &&
      writer.sessionId === id
    );
  }

  assertColdSelectionSource(dir: string, id: string): void {
    const writer = this.#writers.get(id);
    if (
      this.#entries.has(id) ||
      (writer !== undefined && (writer.dir !== resolve(dir) || writer.hasUnconfirmedWork))
    )
      throw new ConfigError("原历史写入 owner 未确认，未恢复其它来源。");
  }

  /** Default resume discovers accepted unfinished batches before choosing the latest raw file. */
  async recoverPending(
    dir: string,
    signal?: AbortSignal,
    verifyComplete = false,
    selection?: PendingHistorySelection,
  ): Promise<void> {
    signal?.throwIfAborted();
    const assertSelection = (): void => {
      if (selection === undefined) return;
      selection.assertCurrent();
      if (this.views.hasUnconfirmedClose)
        throw new ConfigError("原历史读取来源关闭未确认，未选择另一会话。");
      for (const [id, writer] of this.#writers) {
        if (writer.dir !== resolve(dir)) continue;
        const entry = this.#entries.get(id);
        if (entry !== undefined && selection.resident(id, entry, writer)) continue;
        if (entry !== undefined || selection.busy(id) || writer.hasUnconfirmedWork)
          throw new ConfigError("原历史写入来源未确认，未选择另一会话。");
      }
    };
    assertSelection();
    const root = join(resolve(dir), ".writes");
    let info;
    try {
      info = await lstat(root);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        assertSelection();
        return;
      }
      throw error;
    }
    assertSelection();
    if (!info.isDirectory() || info.isSymbolicLink()) throw new ConfigError("历史意图目录来源不符");
    const canonical = await realpath(root);
    assertSelection();
    for (const id of await readdir(canonical)) {
      assertSelection();
      signal?.throwIfAborted();
      const path = join(canonical, id),
        bucket = await lstat(path);
      assertSelection();
      if (!bucket.isDirectory() || bucket.isSymbolicLink())
        throw new ConfigError("历史意图会话来源不符");
      const known = this.#writers.has(id),
        writer = this.writer(dir, id);
      try {
        const entry = this.#entries.get(id);
        if (selection !== undefined && entry !== undefined && selection.resident(id, entry, writer))
          continue;
        assertSelection();
        const pending = await writer.hasPending();
        assertSelection();
        if (pending || verifyComplete) {
          if (selection === undefined) await writer.recover();
          else await selection.recover(id, writer);
          assertSelection();
        }
        if (!known && !this.#entries.has(id) && !writer.hasUnconfirmedWork)
          this.#writers.delete(id);
      } catch (cause) {
        throw new ConfigError("历史意图发现或恢复失败，原来源与待写批次保留，未回退其它会话", {
          cause,
        });
      }
    }
    assertSelection();
    signal?.throwIfAborted();
  }

  async release(id: string, onConfirmed?: () => boolean | Promise<boolean>): Promise<void> {
    const writer = this.#writers.get(id);
    if (writer === undefined) {
      await onConfirmed?.();
      return;
    }
    const entry = this.#entries.get(id);
    if (entry !== undefined) {
      await confirmPendingCompaction(entry);
      prepareFailedSessionFileAttachments(entry);
    }
    let pending = entry?.pendingHistory;
    while (entry !== undefined && pending !== undefined) {
      if (
        entry.session.id !== id ||
        entry.historyWriter !== writer ||
        !Number.isSafeInteger(entry.persistedMessages) ||
        entry.persistedMessages < 0 ||
        !Number.isSafeInteger(pending.end) ||
        pending.end < entry.persistedMessages ||
        pending.end > entry.session.history.length
      )
        throw new ConfigError("历史结算owner或冻结游标不符，原批次保留，未追加");
      assertPendingSessionFileAttachments(entry, pending);
      if (pending.payload.length > 0) await writer.append(pending.payload);
      confirmPendingSessionFileAttachments(entry, pending);
      entry.persistedMessages = pending.end;
      if (pending.context) entry.persistedContext = true;
      delete entry.pendingHistory;
      prepareFailedSessionFileAttachments(entry);
      pending = entry.pendingHistory;
    }
    await writer.drain();
    if (entry !== undefined) await settleSessionGuidance(entry);
    if (this.#writers.get(id) === writer) {
      if ((await onConfirmed?.()) === false) return;
      this.#writers.delete(id);
      this.#entries.delete(id);
    }
  }

  async drain(): Promise<unknown[]> {
    const owned = [...this.#writers.keys()];
    const results = await Promise.allSettled(owned.map((id) => this.release(id)));
    return [
      ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      ...(await this.views.drain()),
    ];
  }
}
