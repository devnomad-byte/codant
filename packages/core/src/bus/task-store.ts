import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, resolve } from "node:path";
import type { DatabaseSync as SQLiteDatabase } from "node:sqlite";

import { z } from "zod";

import { SqliteRuntime } from "../sqlite-runtime.js";
import { inspectWindowsTaskStorePath } from "./task-store-path-win32.js";
import {
  inspectTaskStore,
  inspectTaskStoreLayout,
  readWatermarks,
  TASK_STORE_DDL,
} from "./task-store-schema.js";
import type { TaskStoreWatermarks } from "./task-store-schema.js";
import { parseAuditEnvelope } from "./audit-event.js";
import type { BusEvent } from "./events.js";
import { encodeFacts, parseFactBatch, projectFacts } from "./journal.js";
import type { InternalFact, ProjectionRow } from "./journal.js";
import { validateDelegationCommandFacts } from "./delegation-facts.js";
import { validateSessionSubmissionBatch } from "./session-submission.js";
import type { TaskCard } from "./task.js";
import {
  getProjection,
  projectionTables,
  readEvents,
  readJournal,
  scanProjections,
} from "./task-store-read.js";
import type { JournalEntry, ScannedProjection } from "./task-store-read.js";

const appendInput = z.strictObject({
  command: z.string().min(1),
  recordedAt: z.int().min(0),
  facts: z.array(z.unknown()),
  events: z.array(z.unknown()),
});

export interface AppendInput {
  command: string;
  recordedAt: number;
  facts: readonly InternalFact[];
  events: readonly Omit<BusEvent, "seq">[];
}

export interface CommitReceipt {
  journalSeq: number;
  lastBusSeq: number;
  projections: ProjectionRow[];
  events: BusEvent[];
}

interface TaskStorePreflight {
  readonly existing: boolean;
  /** Undefined on non-Windows; null means the Windows leaf did not exist. */
  readonly windowsFile: BigIntStats | null | undefined;
}

function sameWindowsFile(left: BigIntStats | null, right: BigIntStats | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.mode === right.mode
  );
}

function preflight(
  path: string,
  onHeaderCloseFailure?: (cause: unknown) => never,
): TaskStorePreflight {
  if (!isAbsolute(path)) throw new Error("Task store requires an absolute file path");
  const windowsFile =
    process.platform === "win32" ? (inspectWindowsTaskStorePath(path) ?? null) : undefined;
  const file = windowsFile === undefined ? statSync(path, { throwIfNoEntry: false }) : windowsFile;
  if (file && !file.isFile()) throw new Error("Task store path is not a file");
  for (const suffix of ["-wal", "-shm", ...(!file?.size ? ["-journal"] : [])]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) {
      throw new Error(`Unexpected task store sidecar '${suffix}'`);
    }
  }
  if (!file?.size) return { existing: false, windowsFile };
  if (BigInt(file.size) < 100n) throw new Error("Truncated SQLite header");
  const flags = windowsFile === undefined ? "r" : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, flags);
  let failure: unknown;
  let failed = false;
  try {
    if (windowsFile !== undefined && windowsFile !== null) {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !sameWindowsFile(windowsFile, opened))
        throw new Error("Task store file changed during header inspection");
    }
    const header = Buffer.alloc(100);
    if (
      readSync(fd, header, 0, 100, 0) !== 100 ||
      header.subarray(0, 16).toString() !== "SQLite format 3\0" ||
      header[18] !== 1 ||
      header[19] !== 1
    ) {
      throw new Error("Task store requires a SQLite rollback format database");
    }
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    closeSync(fd);
  } catch (error) {
    const unconfirmed = failed
      ? new AggregateError([failure, error], "Task store header inspection and close failed", {
          cause: failure,
        })
      : error;
    if (onHeaderCloseFailure) onHeaderCloseFailure(unconfirmed);
    throw unconfirmed;
  }
  if (failed) throw failure;
  return { existing: true, windowsFile };
}

function requireEmpty(db: SQLiteDatabase): void {
  if (db.prepare("SELECT name FROM sqlite_schema").all().length > 0) {
    throw new Error("Task store changed before initialization");
  }
}

/** The recovery path must retain the same file format gate as ordinary opening. */
export function assertExistingRollbackTaskStore(
  path: string,
  onHeaderCloseFailure: (cause: unknown) => never,
): void {
  if (!preflight(path, onHeaderCloseFailure).existing)
    throw new Error("An existing rollback-format task database is required.");
}

export function isSqliteRollbackRequired(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    "code" in cause &&
    cause.code === "ERR_SQLITE_ERROR" &&
    "errcode" in cause &&
    cause.errcode === 776
  );
}

/** The exact read-only schema probe found a hot rollback journal and closed. */
export class WindowsTaskStoreRecoveryRequired extends Error {
  constructor(cause: unknown) {
    super(
      "The task database needs SQLite rollback recovery. Run codant serve --recover-task-store.",
      { cause },
    );
  }
}

/** Keeps a partially constructed TaskStore reachable if its probe close is unknown. */
export class TaskStoreRuntimeError extends Error {
  constructor(
    readonly owner: TaskStore,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "任务库 SQLite 安全检查未确认。", { cause });
    this.name = "TaskStoreRuntimeError";
  }
}

export class TaskStore {
  readonly #runtime = new SqliteRuntime();
  #db: SQLiteDatabase | undefined;
  #claimed = false;

  constructor(sourcePath: string) {
    try {
      this.#runtime.assertAvailable();
    } catch (cause) {
      throw new TaskStoreRuntimeError(this, cause);
    }
    // Normal Win32 paths are resolved once for every check and SQLite open.
    // Extended namespace paths keep their original spelling and are checked as-is.
    const path =
      process.platform === "win32" && isAbsolute(sourcePath) && !/^\\\\[?.]\\/u.test(sourcePath)
        ? resolve(sourcePath)
        : sourcePath;
    const initial = preflight(path);
    const { existing } = initial;
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: typeof SQLiteDatabase;
    };
    let db: SQLiteDatabase | undefined;
    let hotReadonlyProbe = false;
    try {
      if (existing) {
        db = new DatabaseSync(path, { readOnly: true });
        try {
          inspectTaskStore(db);
        } catch (cause) {
          hotReadonlyProbe = process.platform === "win32" && isSqliteRollbackRequired(cause);
          throw cause;
        }
        db.close();
        db = undefined;
      }
      const checked = preflight(path);
      if (
        checked.existing !== existing ||
        (initial.windowsFile !== undefined &&
          (checked.windowsFile === undefined ||
            !sameWindowsFile(initial.windowsFile, checked.windowsFile)))
      )
        throw new Error("Task store changed during opening");
      db = new DatabaseSync(path);
      if (existing) inspectTaskStore(db);
      else requireEmpty(db);
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
      if (
        db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
        db.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
        db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1
      ) {
        throw new Error("Required SQLite durability settings are unavailable");
      }
      db.exec("BEGIN IMMEDIATE");
      if (existing) inspectTaskStore(db);
      else {
        requireEmpty(db);
        db.exec(TASK_STORE_DDL);
        db.exec("INSERT INTO meta VALUES (1, 1, 0, 0)");
        inspectTaskStore(db);
      }
      db.exec("COMMIT");
      this.#db = db;
    } catch (cause) {
      const errors = [cause];
      if (db?.isOpen) {
        if (db.isTransaction) {
          try {
            db.exec("ROLLBACK");
            if (db.isTransaction) throw new Error("Task store rollback was not confirmed");
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          db.close();
        } catch (error) {
          errors.push(error);
        }
      }
      if (hotReadonlyProbe && errors.length === 1 && db?.isOpen === false)
        throw new WindowsTaskStoreRecoveryRequired(cause);
      throw new AggregateError(errors, "Task store opening failed", { cause });
    }
  }

  get isOpen(): boolean {
    return this.#db?.isOpen ?? false;
  }

  get watermarks(): TaskStoreWatermarks {
    if (!this.#db) throw new Error("Task store is closed");
    return readWatermarks(this.#db);
  }

  /** One bus per connection; failed assembly requires closing and reopening the store. */
  claimOwnership(): void {
    this.#database();
    if (this.#claimed) throw new Error("Task store ownership is already claimed");
    this.#claimed = true;
  }

  append(input: AppendInput | (() => AppendInput)): CommitReceipt | undefined {
    const db = this.#database();
    const validate = (value: AppendInput) => {
      if (value instanceof Promise) void value.catch(() => undefined);
      const parsed = appendInput.parse(value);
      const facts = parseFactBatch({ schemaVersion: 1, facts: parsed.facts }).facts;
      const envelopes = parsed.events.map(parseAuditEnvelope);
      return { parsed, facts, envelopes, encodedFacts: encodeFacts(facts) };
    };
    const initial = typeof input === "function" ? undefined : validate(input);
    if (initial?.facts.length === 0 && initial.envelopes.length === 0) return undefined;
    let began = false;
    let preparing = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      began = true;
      preparing = true;
      const { parsed, facts, envelopes, encodedFacts } =
        initial ?? validate((input as () => AppendInput)());
      preparing = false;
      if (facts.length === 0 && envelopes.length === 0) {
        db.exec("ROLLBACK");
        if (db.isTransaction) throw new Error("Task store rollback was not confirmed");
        return undefined;
      }
      const prior = inspectTaskStoreLayout(db);
      const journalSeq = prior.lastJournalSeq + 1;
      const lastBusSeq = prior.lastBusSeq + envelopes.length;
      if (!Number.isSafeInteger(journalSeq) || !Number.isSafeInteger(lastBusSeq)) {
        throw new Error("Task store sequence exhausted");
      }
      const events = envelopes.map((event, index) => ({
        ...event,
        seq: prior.lastBusSeq + index + 1,
      }));
      const tasks = function* (store: TaskStore): Iterable<TaskCard> {
        let cursor = 0;
        for (;;) {
          const page = store.scanProjections("task", cursor, 128);
          for (const row of page) {
            cursor = row.rowid;
            if (row.projection.kind === "task") yield row.projection.value;
          }
          if (page.length < 128) return;
        }
      };
      validateSessionSubmissionBatch(facts, tasks(this));
      validateDelegationCommandFacts(
        facts,
        (id) => {
          const task = this.getProjection("task", id);
          return task?.kind === "task" ? task.value : undefined;
        },
        parsed.command,
      );
      const projections = projectFacts(
        facts,
        (kind, id) => this.getProjection(kind, id),
        parsed.recordedAt,
        parsed.command,
        journalSeq,
      );
      db.prepare("INSERT INTO journal VALUES (?, 1, ?, ?, ?)").run(
        journalSeq,
        parsed.recordedAt,
        parsed.command,
        encodedFacts,
      );
      for (const event of events) {
        db.prepare("INSERT INTO bus_events VALUES (?, ?, ?)").run(
          event.seq,
          journalSeq,
          JSON.stringify(event),
        );
      }
      for (const row of projections) {
        const payload = JSON.stringify(row.value);
        if (row.kind === "task") {
          db.prepare(
            "INSERT INTO tasks VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, terminalRecordedAt=excluded.terminalRecordedAt",
          ).run(row.value.id, payload, row.terminalRecordedAt ?? null);
        } else {
          db.prepare(
            `INSERT INTO ${projectionTables[row.kind]} VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`,
          ).run(row.value.id, payload);
        }
      }
      db.prepare("UPDATE meta SET lastJournalSeq=?, lastBusSeq=? WHERE id=1").run(
        journalSeq,
        lastBusSeq,
      );
      const receipt: CommitReceipt = { journalSeq, lastBusSeq, projections, events };
      db.exec("COMMIT");
      return receipt;
    } catch (cause) {
      const errors = [cause];
      if (began) {
        try {
          if (db.isTransaction) db.exec("ROLLBACK");
          if (db.isTransaction) throw new Error("Task store rollback was not confirmed");
        } catch (error) {
          errors.push(error);
          this.#db = undefined;
          try {
            db.close();
          } catch (closeError) {
            errors.push(closeError);
          }
        }
      }
      if (preparing && began && errors.length === 1) throw cause;
      throw new AggregateError(errors, "Task store append failed", { cause });
    }
  }

  getProjection(kind: ProjectionRow["kind"], id: string): ProjectionRow | undefined {
    return getProjection(this.#database(), kind, id);
  }

  scanProjections(
    kind: ProjectionRow["kind"],
    afterRowid: number,
    limit: number,
  ): ScannedProjection[] {
    return scanProjections(this.#database(), kind, afterRowid, limit);
  }

  readJournal(fromSeq: number, limit: number): JournalEntry[] {
    return readJournal(this.#database(), fromSeq, limit);
  }

  readEvents(fromSeq: number, limit: number): BusEvent[] {
    return readEvents(this.#database(), fromSeq, limit);
  }

  #database(): SQLiteDatabase {
    if (!this.#db) throw new Error("Task store is closed");
    return this.#db;
  }

  close(): void {
    this.#runtime.assertClosed();
    const db = this.#db;
    this.#db = undefined;
    db?.close();
  }
}
