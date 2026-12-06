import { DatabaseSync } from "node:sqlite";
import { isAsyncFunction, isPromise } from "node:util/types";

import { SessionQueueFile } from "./session-queue-file.js";
import {
  assertEmptyQueueStore,
  initializeQueueStore,
  inspectQueueStore,
} from "./session-queue-store-schema.js";

export interface QueueChange {
  readonly sessionId: string;
  readonly queueVersion: number;
  readonly reason: "input" | "order" | "activity";
}

function emptySchema(db: DatabaseSync): boolean {
  return db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get() === undefined;
}

function inspectOriginal(db: DatabaseSync, empty: boolean): void {
  if (emptySchema(db) !== empty) throw new Error("Queue database changed during admission");
  if (empty) assertEmptyQueueStore(db);
  else inspectQueueStore(db);
}

/** Retain this owner before open, including after rejected admission or unknown native close. */
export class SessionQueueDatabase {
  readonly #file: SessionQueueFile;
  #db: DatabaseSync | undefined;
  #originalClose: Promise<void> | undefined;
  #opening: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #openingPending = false;
  #closePending = false;
  #ready = false;
  #transactionRunning = false;
  #stopped = false;
  #unknown = false;
  #failure: Error | undefined;
  readonly #observers = new Set<(change: QueueChange) => void>();
  readonly #unavailableObservers = new Set<() => void>();
  #unavailableNotified = false;

  constructor(dataDirectory?: string) {
    this.#file = new SessionQueueFile(dataDirectory);
  }

  get status(): "new" | "opening" | "ready" | "failed" | "closing" | "closed" | "unknown" {
    if (this.#closePending) return "closing";
    if (this.#unknown) return "unknown";
    if (this.#stopped && this.physicallyClosed) return "closed";
    if (this.#failure !== undefined) return "failed";
    if (this.#openingPending) return "opening";
    return this.#ready ? "ready" : "new";
  }

  get failure(): Error | undefined {
    return this.#failure;
  }

  /** Connection callbacks only enqueue bounded notifications; they never own queue mutations. */
  observeQueueChanges(observer: (change: QueueChange) => void): () => void {
    this.#assertRunning();
    this.#observers.add(observer);
    return () => {
      this.#observers.delete(observer);
    };
  }

  /** Owner invalidation is not a durable queue change or a claim that COMMIT failed. */
  observeUnavailable(observer: () => void): () => void {
    this.#assertRunning();
    this.#unavailableObservers.add(observer);
    return () => {
      this.#unavailableObservers.delete(observer);
    };
  }

  #notifyUnavailable(): void {
    if (this.#unavailableNotified) return;
    this.#unavailableNotified = true;
    for (const observer of [...this.#unavailableObservers]) {
      try {
        void Promise.resolve(observer()).catch(() => undefined);
      } catch {
        /* A disconnected reader cannot change the original storage outcome. */
      }
    }
  }

  /** Journal calls this only after its original COMMIT is confirmed, never for receipt replay. */
  publishQueueChange(change: QueueChange): void {
    const notification: QueueChange = Object.freeze({
      sessionId: change.sessionId,
      queueVersion: change.queueVersion,
      reason: change.reason,
    });
    for (const observer of [...this.#observers]) {
      try {
        void Promise.resolve(observer(notification)).catch(() => undefined);
      } catch {
        // Notification delivery cannot undo or poison the already confirmed durable operation.
      }
    }
  }

  get physicallyClosed(): boolean {
    return (
      this.#db === undefined &&
      this.#file.physicallyClosed &&
      !this.#openingPending &&
      !this.#closePending
    );
  }

  /** Internal store code may use only this admitted connection, never reopen its path. */
  get database(): DatabaseSync {
    this.#assertRunning();
    if (!this.#ready || this.#db === undefined)
      throw new Error("Queue database admission is not confirmed");
    return this.#db;
  }

  /** Callback owns synchronous statements only; it must not manage or defer the transaction. */
  transaction<T>(operation: (db: DatabaseSync) => T): T {
    const db = this.database;
    if (this.#transactionRunning || db.isTransaction)
      throw new Error("Queue database already has an active transaction");
    if (isAsyncFunction(operation))
      throw new TypeError("Queue database transactions require a synchronous callback");
    this.#transactionRunning = true;
    let committing = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      if (!db.isTransaction) {
        this.#unknown = true;
        throw new Error("Queue transaction begin was not confirmed");
      }
      const value = operation(db);
      if (isPromise(value)) {
        this.#unknown = true;
        void value.catch(() => undefined);
        throw new TypeError("Queue database transaction returned a Promise");
      }
      if (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        "then" in value &&
        typeof value.then === "function"
      ) {
        this.#unknown = true;
        throw new TypeError("Queue database transaction returned a thenable");
      }
      if (!db.isTransaction) {
        this.#unknown = true;
        throw new Error("Queue callback ended its owned transaction");
      }
      this.#assertRunning();
      committing = true;
      db.exec("COMMIT");
      if (db.isTransaction) throw new Error("Queue transaction commit was not confirmed");
      return value;
    } catch (error) {
      if (committing) this.#unknown = true;
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
        if (db.isTransaction) throw new Error("Queue transaction rollback was not confirmed");
      } catch (rollback) {
        this.#unknown = true;
        throw this.#record(
          new AggregateError([error, rollback], "Queue transaction outcome is unknown", {
            cause: error,
          }),
        );
      }
      if (this.#unknown) throw this.#record(error);
      throw error;
    } finally {
      this.#transactionRunning = false;
    }
  }

  open(): Promise<void> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure);
    if (this.#stopped) return Promise.reject(new Error("Queue database owner is closed"));
    if (this.#opening === undefined) {
      this.#openingPending = true;
      this.#opening = Promise.resolve()
        .then(() => this.#open())
        .catch((error: unknown) => {
          throw this.#record(error);
        })
        .finally(() => {
          this.#openingPending = false;
        });
      void this.#opening.catch(() => undefined);
    }
    return this.#opening;
  }

  #assertRunning(): void {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#stopped) throw new Error("Queue database owner stopped during admission");
  }

  #record(error: unknown): Error {
    this.#ready = false;
    const next =
      error instanceof Error ? error : new Error("Queue database failed", { cause: error });
    if (this.#failure === undefined) this.#failure = next;
    else if (this.#failure !== next)
      this.#failure = new AggregateError([this.#failure, next], "Queue database cleanup failed", {
        cause: this.#failure,
      });
    this.#notifyUnavailable();
    return this.#failure;
  }

  async #connect(readOnly: boolean): Promise<DatabaseSync> {
    this.#assertRunning();
    await this.#file.verify();
    this.#assertRunning();
    if (this.#db !== undefined) throw new Error("Original queue connection is still owned");
    // open:false ensures native opening cannot fail before the instance is retained here.
    const db = new DatabaseSync(this.#file.path, {
      open: false,
      readOnly,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    });
    this.#db = db;
    try {
      db.open();
    } catch (error) {
      this.#unknown = true;
      throw error;
    }
    await this.#file.verify();
    this.#assertRunning();
    return db;
  }

  async #open(): Promise<void> {
    this.#assertRunning();
    await this.#file.open();
    const reader = await this.#connect(true);
    const empty = emptySchema(reader);
    inspectOriginal(reader, empty);
    await this.#file.verify();
    await this.#closeOriginal();
    const db = await this.#connect(false);
    inspectOriginal(db, empty);
    try {
      db.exec(
        "PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON",
      );
    } catch (error) {
      this.#unknown = true;
      throw error;
    }
    if (
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
      db.prepare("PRAGMA synchronous").get()?.synchronous !== 3 ||
      db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1 ||
      db.prepare("PRAGMA trusted_schema").get()?.trusted_schema !== 0 ||
      db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers !== 1
    )
      throw new Error("Required queue SQLite durability settings are unavailable");
    await this.#file.verify();
    this.#assertRunning();
    let committing = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      inspectOriginal(db, empty);
      if (empty) initializeQueueStore(db);
      inspectQueueStore(db);
      committing = true;
      db.exec("COMMIT");
      if (db.isTransaction) throw new Error("Queue schema commit was not confirmed");
    } catch (error) {
      // A failed COMMIT can have taken effect. Never repeat it or release the unknown owner.
      if (committing) this.#unknown = true;
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
        if (db.isTransaction) throw new Error("Queue schema rollback was not confirmed");
      } catch (rollback) {
        this.#unknown = true;
        throw new AggregateError([error, rollback], "Queue schema outcome is unknown", {
          cause: error,
        });
      }
      throw error;
    }
    await this.#file.verify();
    this.#assertRunning();
    this.#ready = true;
  }

  async #closeOriginal(): Promise<void> {
    const db = this.#db;
    if (db === undefined) return;
    this.#originalClose ??= Promise.resolve().then(() => {
      db.close();
      if (db.isOpen) throw new Error("Original queue connection close was not confirmed");
    });
    try {
      await this.#originalClose;
    } catch (error) {
      this.#unknown = true;
      throw error;
    }
    this.#db = undefined;
    this.#originalClose = undefined;
  }

  close(): Promise<void> {
    this.#stopped = true;
    this.#ready = false;
    this.#notifyUnavailable();
    if (this.#closing === undefined) {
      this.#closePending = true;
      this.#closing = this.#finishClose().finally(() => {
        this.#closePending = false;
      });
      void this.#closing.catch(() => undefined);
    }
    return this.#closing;
  }

  drain(): Promise<void> {
    return this.close();
  }

  async #finishClose(): Promise<void> {
    try {
      await this.#opening;
    } catch {
      // Admission already retained its original failure and any unfinished native instance.
    }
    if (this.#unknown)
      throw this.#failure ?? new Error("Original queue database outcome remains unknown");
    try {
      await this.#closeOriginal();
      await this.#file.close();
    } catch (error) {
      if (!this.#file.physicallyClosed || this.#db !== undefined) this.#unknown = true;
      throw this.#record(error);
    }
    this.#observers.clear();
    this.#unavailableObservers.clear();
    if (this.#failure !== undefined) throw this.#failure;
  }
}
