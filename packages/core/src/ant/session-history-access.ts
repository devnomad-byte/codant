import { ConfigError } from "../model/types.js";
import { readHistoryCatalog } from "./history-catalog.js";
import type {
  SavedHistoryKind,
  HistoryCatalogOptions,
  HistoryCatalogPage,
} from "./history-catalog.js";
import { listSavedSessions, sessionsDir } from "./session-history.js";
import type { SessionEntry, SessionUsageCapture } from "./session-types.js";
import type { ModelViewFiles } from "./model-view.js";
import type { PlanConfirmation } from "../context/plan-confirmation.js";
import { readPlanHistory } from "./plan-history.js";
import type { PlanHistoryResult } from "./plan-history.js";
import { readCompactionHistory } from "./compaction-history.js";
import type { CompactionUsageHistory, CompactionTicketMatch } from "./compaction-history.js";
import { SessionHistoryReader } from "./session-history-reader.js";
import type { HistoryReadPage } from "./session-history-reader.js";
import type { SessionOperations } from "./session-operations.js";
import { TaskHistoryReader } from "./task-history-reader.js";
import type {
  TaskHistoryReadInput,
  TaskHistoryReadResult,
} from "../context/task-history-schema.js";

export interface SessionPlanSource {
  readonly views: ModelViewFiles;
  readonly entries: ReadonlyMap<string, SessionEntry>;
  readonly exits: ReadonlyMap<string, Promise<void>>;
}
export interface SessionPlanHistoryResult extends PlanHistoryResult {
  /** Original Session binding only; API separately checks the original task/lease/live owner. */
  readonly sessionAttached: boolean;
}

/** Own read handles through stop, failed close and later drain without changing accepted work. */
export class SessionHistoryAccess {
  readonly #historyReaders = new Set<SessionHistoryReader>();
  readonly #releasedHistoryReaders = new WeakSet<SessionHistoryReader>();
  readonly #historyClosing = new Map<SessionHistoryReader, Promise<void>>();
  readonly #failedCaptures = new Map<
    () => Promise<void>,
    {
      id: string;
      source: SavedHistoryKind;
      failure: unknown;
    }
  >();
  #draining: Promise<unknown[]> | undefined;
  #taskHistoryReader: TaskHistoryReader | undefined;

  constructor(
    private readonly operations: SessionOperations,
    private readonly signal: AbortSignal,
    private readonly planSource?: SessionPlanSource,
  ) {}

  get hasActiveWork(): boolean {
    return this.#historyReaders.size > 0 || this.#failedCaptures.size > 0;
  }

  listSaved(): ReturnType<typeof listSavedSessions> {
    return this.operations.own(() => listSavedSessions(this.signal));
  }

  historyCatalog(options: HistoryCatalogOptions = {}): Promise<HistoryCatalogPage> {
    return this.operations.own(() =>
      readHistoryCatalog(sessionsDir(), { ...options, signal: this.signal }),
    );
  }

  /** Task-bound rows use the original Session file and its original read/close owner. */
  readTaskHistory(
    sessionId: string,
    input: TaskHistoryReadInput,
    observer?: AbortSignal,
  ): Promise<TaskHistoryReadResult> {
    return this.operations.own(async () => {
      const source = this.planSource;
      if (source === undefined)
        throw new ConfigError("Original Session history owner is unavailable");
      const signal =
        observer === undefined ? this.signal : AbortSignal.any([this.signal, observer]);
      signal.throwIfAborted();
      if (source.exits.has(sessionId))
        throw new ConfigError("Original Session is exiting; history query unavailable");
      const entry = source.entries.get(sessionId);
      const reader = (this.#taskHistoryReader ??= new TaskHistoryReader(source.views));
      const result = await reader.read(
        entry?.session.historyDirectory ?? sessionsDir(),
        input,
        signal,
        sessionId,
      );
      signal.throwIfAborted();
      if (source.exits.has(sessionId) || source.entries.get(sessionId) !== entry)
        throw new ConfigError("Original Session owner changed while reading history");
      return result;
    });
  }

  /** Same original read admission/views; no resume, writer recovery or model task. */
  readPlan(
    sessionId: string,
    confirmation: PlanConfirmation | undefined,
    observer?: AbortSignal,
  ): Promise<SessionPlanHistoryResult> {
    return this.operations.own(async () => {
      const source = this.planSource;
      if (source === undefined)
        throw new ConfigError("Original Session plan history owner is unavailable");
      const signal =
        observer === undefined ? this.signal : AbortSignal.any([this.signal, observer]);
      signal.throwIfAborted();
      if (source.exits.has(sessionId))
        throw new ConfigError("Original Session is exiting; plan query source is unavailable");
      const entry = source.entries.get(sessionId);
      const writer = entry?.historyWriter;
      const pristine = (): boolean =>
        entry?.createdAsNewChat === true &&
        source.entries.get(sessionId) === entry &&
        !source.exits.has(sessionId) &&
        confirmation === undefined &&
        entry.rootTaskIds.size === 0 &&
        entry.session.history.length === 0 &&
        entry.persistedMessages === 0 &&
        entry.persistedContext !== true &&
        entry.pendingHistory === undefined &&
        entry.pendingCompaction === undefined &&
        entry.execution === undefined &&
        entry.turnController === undefined &&
        writer !== undefined &&
        entry.historyWriter === writer &&
        !writer.hasUnconfirmedWork;
      const unstarted = pristine();
      const result = await readPlanHistory(
        entry?.session.historyDirectory ?? sessionsDir(),
        { kind: "session", id: sessionId },
        confirmation,
        source.views,
        signal,
      );
      signal.throwIfAborted();
      if (
        source.exits.has(sessionId) ||
        (entry !== undefined && source.entries.get(sessionId) !== entry)
      )
        throw new ConfigError("Original Session owner changed while reading plan history");
      if (unstarted && result.originalMissing === true && pristine())
        return { bytes: 0, sessionAttached: false };
      const fact = result.confirmed;
      const attached =
        entry !== undefined &&
        fact !== undefined &&
        entry.session.taskId === fact.taskId &&
        entry.session.generation === fact.generation &&
        entry.scout.id === fact.agentId &&
        entry.execution?.taskId === fact.taskId &&
        entry.execution.signal.aborted === false &&
        entry.turnController?.signal.aborted === false;
      return { ...result, sessionAttached: attached };
    });
  }

  /** Same read admission/views; the caller supplies verified original ticket identities, never model work. */
  readUsage(
    sessionId: string,
    matches: CompactionTicketMatch,
    observer?: AbortSignal,
  ): Promise<CompactionUsageHistory> {
    return this.operations.own(async () => {
      const source = this.planSource;
      if (source === undefined)
        throw new ConfigError("Original Session usage history owner is unavailable");
      const signal =
        observer === undefined ? this.signal : AbortSignal.any([this.signal, observer]);
      signal.throwIfAborted();
      if (source.exits.has(sessionId))
        throw new ConfigError("Original Session is exiting; usage source unavailable");
      const entry = source.entries.get(sessionId);
      const result = await readCompactionHistory(
        entry?.session.historyDirectory ?? sessionsDir(),
        sessionId,
        source.views,
        matches,
        signal,
      );
      signal.throwIfAborted();
      if (source.exits.has(sessionId) || source.entries.get(sessionId) !== entry)
        throw new ConfigError("Original Session owner changed while reading usage history");
      return result;
    });
  }

  /** Read-only original identity and adopted count; no legacy audit fallback becomes a fact. */
  usageContext(sessionId: string): SessionUsageCapture | undefined {
    const source = this.planSource;
    const entry = source?.entries.get(sessionId);
    if (entry === undefined || source?.exits.has(sessionId) === true || this.signal.aborted) return;
    return {
      identity: entry,
      session: entry.session,
      compactCount: entry.confirmedCompactCount ?? null,
    };
  }

  open(id: string, source: SavedHistoryKind): Promise<SessionHistoryReader> {
    return this.operations.own(async () => {
      const reader = await SessionHistoryReader.open(
        sessionsDir(),
        id,
        source,
        this.signal,
        (close, failure) => this.#failedCaptures.set(close, { id, source, failure }),
      );
      this.#historyReaders.add(reader);
      if (this.signal.aborted) {
        await this.close(reader);
        throw this.signal.reason;
      }
      return reader;
    });
  }

  read(
    reader: SessionHistoryReader,
    cursor: number,
    includeSearchSources = false,
  ): Promise<HistoryReadPage> {
    if (!this.#historyReaders.has(reader))
      return Promise.reject(new ConfigError("历史读取不属于当前管理器或已关闭。"));
    return this.operations.own(() => reader.read(cursor, includeSearchSources));
  }

  readImage(
    reader: SessionHistoryReader,
    lineOffset: number,
    partIndex: number,
  ): ReturnType<SessionHistoryReader["readImage"]> {
    if (!this.#historyReaders.has(reader))
      return Promise.reject(new ConfigError("历史图片读取不属于当前管理器或已关闭。"));
    return this.operations.own(() => reader.readImage(lineOffset, partIndex));
  }

  /** Release remains accepted after stop; failed release keeps a Manager owner for drain/retry. */
  close(reader: SessionHistoryReader): Promise<void> {
    if (this.#releasedHistoryReaders.has(reader)) return Promise.resolve();
    const pending = this.#historyClosing.get(reader);
    if (pending) return pending;
    if (!this.#historyReaders.has(reader))
      return Promise.reject(new ConfigError("历史读取不属于当前管理器或已关闭。"));
    const closing = reader.close().then(() => {
      this.#releasedHistoryReaders.add(reader);
      this.#historyReaders.delete(reader);
    });
    this.#historyClosing.set(reader, closing);
    const clear = (): void => {
      if (this.#historyClosing.get(reader) === closing) this.#historyClosing.delete(reader);
    };
    void closing.then(clear, clear);
    return closing;
  }

  drain(): Promise<unknown[]> {
    if (this.#draining) return this.#draining;
    const draining = (this.#draining = Promise.resolve().then(async () => {
      const released = await Promise.allSettled([
        ...[...this.#historyReaders].map((reader) => this.close(reader)),
        ...[...this.#failedCaptures].map(async ([close, captured]) => {
          try {
            await close();
            if (this.#failedCaptures.get(close) === captured) this.#failedCaptures.delete(close);
          } catch (error) {
            throw new AggregateError([captured.failure, error], "历史初始捕获关闭仍未确认", {
              cause: captured.failure,
            });
          }
        }),
      ]);
      return released.filter((item) => item.status === "rejected").map((item) => item.reason);
    }));
    const clear = (): void => {
      if (this.#draining === draining) this.#draining = undefined;
    };
    void draining.then(clear, clear);
    return draining;
  }
}
