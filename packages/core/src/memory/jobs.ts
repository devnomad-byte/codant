/**
 * SQLite jobs 队列+迁移框架（DDD14 §2.5）：
 * H5 jobs 表（kind+job_key 主键、lease/watermark/retry）
 * H6 schema_version 迁移框架（v1 基础表→v2 jobs→v3 cards 新列）
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { encodeCompactionTrace } from "./compaction-trace.js";
import type { TraceViewInfo } from "./compaction-trace.js";
import { modelViewReferenceSchema } from "../context/model-view-schema.js";
import { MemoryAntibodyBindingError, memoryAntibodyTask } from "./antibody-source.js";
import { parseMemoryHistorySource } from "./history-binding.js";
import type { MemoryHistoryBinding, MemoryHistorySource } from "./history-binding.js";
import type { AdoptedModelViewReference } from "../context/model-view-schema.js";
import { MemoryUsageLedger, memoryUsageRunRequests } from "./usage-ledger.js";
import type { MemoryUsageRun } from "./usage-ledger.js";
import {
  clearCompletedMemoryPhase1Checkpoints,
  MemoryPhase1Checkpoint,
  MemoryPhase1StorageError,
} from "./phase1-checkpoint.js";
import type { MemoryExtractionCheckpoint } from "./pipeline-extract.js";
export { TRACE_MAX_CHARS } from "./compaction-trace.js";

// 惰性加载 node:sqlite（experimental 警告会污染 stdio ready 流）
let sqliteCtor: (new (path: string) => DatabaseSync) | undefined;
function loadSqlite(): new (path: string) => DatabaseSync {
  sqliteCtor ??= createRequire(import.meta.url)("node:sqlite").DatabaseSync as new (
    path: string,
  ) => DatabaseSync;
  return sqliteCtor;
}

// ── 迁移框架 ──
export interface Migration {
  readonly version: number;
  readonly sql: string;
}

const V3_CARD_COLUMNS = [
  ["status", "TEXT NOT NULL DEFAULT 'active'"],
  ["replaced_by", "TEXT"],
  ["usage_count", "INTEGER NOT NULL DEFAULT 0"],
] as const;
const CARD_STATUS_INDEX = "CREATE INDEX IF NOT EXISTS idx_cards_status ON cards(status)";
const V5_COMPACTION_COLUMNS = [
  ["compaction_checkpoints", "adoption_id"],
  ["compaction_checkpoints", "adoption_hash"],
  ["compaction_trace", "adoption_id"],
] as const;
const ADOPTION_INDEXES = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_compaction_checkpoint_adoption ON compaction_checkpoints(adoption_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_compaction_trace_adoption ON compaction_trace(adoption_id);
`;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, topic TEXT NOT NULL,
        type TEXT NOT NULL, title TEXT NOT NULL,
        importance INTEGER NOT NULL, strength INTEGER NOT NULL,
        created TEXT NOT NULL, modified TEXT NOT NULL,
        origin_session TEXT, manual INTEGER NOT NULL DEFAULT 0,
        path TEXT NOT NULL UNIQUE, last_used INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cards_scope ON cards(scope);
      CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(title, content, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS processed (
        session_file TEXT PRIMARY KEY, processed_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS jobs (
        kind TEXT NOT NULL,
        job_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed')),
        ownership_token TEXT,
        lease_until INTEGER,
        retry_remaining INTEGER NOT NULL DEFAULT 3,
        input_watermark TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kind, job_key)
      );
      CREATE TABLE IF NOT EXISTS compaction_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        original_tokens INTEGER, original_messages INTEGER,
        compacted_tokens INTEGER, compacted_messages INTEGER,
        summary_tokens INTEGER,
        duration_ms INTEGER, model_used TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compaction_trace (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        input_history TEXT NOT NULL,
        replacement_history TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      ${V3_CARD_COLUMNS.map(([name, definition]) => `ALTER TABLE cards ADD COLUMN ${name} ${definition};`).join("\n")}
      ${CARD_STATUS_INDEX};
    `,
  },
  {
    version: 4,
    sql: "ALTER TABLE processed ADD COLUMN source_watermark TEXT",
  },
  {
    version: 5,
    sql:
      V5_COMPACTION_COLUMNS.map(
        ([table, column]) => `ALTER TABLE ${table} ADD COLUMN ${column} TEXT;`,
      ).join("\n") + ADOPTION_INDEXES,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS memory_commit_sources (
        batch_id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
        source_key TEXT NOT NULL, source_version TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('registered','accepting','accepted','complete')),
        plan_hash TEXT, issued_at INTEGER,
        CHECK((state = 'registered' AND plan_hash IS NULL AND issued_at IS NULL) OR
          (state != 'registered' AND plan_hash IS NOT NULL AND issued_at IS NOT NULL)),
        UNIQUE(kind, scope, source_key, source_version)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_commit_producer
        ON memory_commit_sources(kind, scope, source_key, state);
    `,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE IF NOT EXISTS memory_antibody_tasks (
        task_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL,
        scan_order INTEGER NOT NULL DEFAULT 0 CHECK(scan_order >= 0 AND scan_order <= 9007199254740991)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_antibody_scan
        ON memory_antibody_tasks(scan_order, task_id);
    `,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE memory_usage_starts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL UNIQUE, job_id TEXT NOT NULL, run_id TEXT NOT NULL,
        request_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt > 0),
        record_json TEXT NOT NULL, UNIQUE(request_id, attempt)
      );
      CREATE INDEX idx_memory_usage_job ON memory_usage_starts(job_id, seq);
      CREATE INDEX idx_memory_usage_run ON memory_usage_starts(run_id, seq);
      CREATE TABLE memory_usage_outcomes (
        ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES memory_usage_starts(ticket_id),
        record_json TEXT NOT NULL
      );
    `,
  },
  { version: 9, sql: "ALTER TABLE memory_antibody_tasks ADD COLUMN history_source TEXT;" },
];

/** 结构与版本同事务提交；兼容旧多行版本和误标完成的已知部分升级。 */
export function runMigrations(db: DatabaseSync): void {
  // BEGIN failure owns no transaction: never roll back a caller's existing transaction.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    const rows = db.prepare("SELECT version FROM schema_version").all() as { version: number }[];
    const supported = MIGRATIONS.at(-1)?.version ?? 0;
    if (
      rows.some(
        (row) => !Number.isSafeInteger(row.version) || row.version < 0 || row.version > supported,
      )
    )
      throw new Error("记忆数据库版本损坏或高于当前支持版本，未迁移");
    const current = rows.reduce((latest, row) => Math.max(latest, row.version), 0);
    for (const migration of MIGRATIONS) {
      if (migration.version === 3) {
        const columns = new Set(
          (db.prepare("PRAGMA table_info(cards)").all() as { name: string }[]).map((row) =>
            row.name.toLowerCase(),
          ),
        );
        for (const [name, definition] of V3_CARD_COLUMNS) {
          if (!columns.has(name)) db.exec(`ALTER TABLE cards ADD COLUMN ${name} ${definition}`);
        }
        db.exec(CARD_STATUS_INDEX);
      } else if (migration.version === 4) {
        const columns = db.prepare("PRAGMA table_info(processed)").all() as { name: string }[];
        if (!columns.some((column) => column.name.toLowerCase() === "source_watermark"))
          db.exec(migration.sql);
      } else if (migration.version === 5) {
        for (const [table, column] of V5_COMPACTION_COLUMNS) {
          const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
          if (!columns.some((item) => item.name.toLowerCase() === column))
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
        db.exec(ADOPTION_INDEXES);
      } else if (migration.version <= 2 || migration.version > current) {
        // These two existing migrations use IF NOT EXISTS, also repairing false old versions.
        db.exec(migration.sql);
      }
      if (migration.version > current)
        db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(migration.version);
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_memory_commit_origin " +
        "ON memory_commit_sources(kind, source_key)",
    );
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Memory migration and rollback failed", {
        cause: error,
      });
    }
    throw error;
  }
}

// ── jobs 队列操作 ──
export type JobStatus = "pending" | "running" | "done" | "failed";
const JOB_LEASE_MS = 600_000;
const CURRENT_JOB =
  "kind=? AND job_key=? AND status='running' AND ownership_token=? AND lease_until>?";

export interface JobRow {
  readonly kind: string;
  readonly job_key: string;
  readonly status: JobStatus;
  readonly ownership_token: string | null;
  readonly lease_until: number | null;
  readonly retry_remaining: number;
  readonly input_watermark: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export class JobQueue {
  readonly #connection: DatabaseSync;
  readonly #usage: MemoryUsageLedger;
  #privateRoot: string | undefined;
  #privateOrigin: Readonly<{ root: BigIntStats; database: BigIntStats }> | undefined;
  #checkpointFailure: MemoryPhase1StorageError | undefined;
  #owned = false;
  #closed = false;
  readonly #usageOwners = new WeakMap<
    MemoryUsageRun,
    Readonly<{ kind: string; key: string; token: string }>
  >();

  constructor(db: DatabaseSync) {
    this.#connection = db;
    this.#usage = new MemoryUsageLedger(() => this.#db);
  }

  extractionCheckpoint(
    job: JobRow,
    assertCurrent: () => void,
  ): MemoryExtractionCheckpoint | undefined {
    const root = this.#privateRoot;
    if (root === undefined) return undefined;
    const original = this.#privateOrigin;
    if (original === undefined) throw new Error("记忆抽取检查点原数据库身份未确认，未继续");
    if (job.ownership_token === null || job.status !== "running")
      throw new Error("记忆抽取检查点没有原作业认领");
    const owner = new MemoryPhase1Checkpoint(this.#db, {
      kind: job.kind,
      key: job.job_key,
      token: job.ownership_token,
    });
    const use = async <T>(operation: () => T): Promise<T> => {
      const { inspectPrivateMemoryDatabase, samePrivateMemoryDatabase } =
        await import("./private-database.js");
      assertCurrent();
      const before = await inspectPrivateMemoryDatabase(root);
      if (!samePrivateMemoryDatabase(original, before))
        throw new Error("记忆抽取检查点不属于原数据库，未继续");
      assertCurrent();
      let result: T;
      try {
        result = operation();
      } catch (error) {
        if (error instanceof MemoryPhase1StorageError) this.#checkpointFailure ??= error;
        throw error;
      }
      assertCurrent();
      const after = await inspectPrivateMemoryDatabase(root);
      if (!samePrivateMemoryDatabase(original, after))
        throw new Error("记忆抽取检查点原数据库已变化，未继续");
      assertCurrent();
      return result;
    };
    return Object.freeze({
      read: (identityHash: string) => use(() => owner.read(identityHash)),
      record: (identityHash: string, payload: string) =>
        use(() => owner.record(identityHash, payload)),
    });
  }

  usageRun(job: JobRow, assertCurrent: () => void, shutdownSignal?: AbortSignal): MemoryUsageRun {
    const token = job.ownership_token;
    if (token === null || job.status !== "running") throw new Error("后台用量没有原作业认领");
    const guard = (): void => {
      assertCurrent();
      if (!this.isCurrent(job.kind, job.job_key, token)) throw new Error("后台用量原作业已失权");
    };
    guard();
    const run = this.#usage.run(job.kind, job.job_key, guard, shutdownSignal);
    this.#usageOwners.set(run, { kind: job.kind, key: job.job_key, token });
    return run;
  }

  assertUsageAvailable(): void {
    this.#usage.assertAvailable();
  }

  get #db(): DatabaseSync {
    if (this.#checkpointFailure !== undefined) throw this.#checkpointFailure;
    if (this.#closed || !this.#connection.isOpen) throw new Error("Job queue is closed");
    return this.#connection;
  }

  /** Persist original project provenance before the host starts this task's work. */
  registerAntibodyTask(
    taskId: string,
    workspaceRoot: string,
    historySource?: MemoryHistorySource,
  ): void {
    const task = memoryAntibodyTask(taskId, workspaceRoot);
    const expected =
      historySource === undefined ? undefined : parseMemoryHistorySource(historySource);
    this.#db
      .prepare(
        "INSERT INTO memory_antibody_tasks(task_id, workspace_root, history_source) VALUES (?, ?, ?) ON CONFLICT(task_id) DO NOTHING",
      )
      .run(
        task.taskId,
        task.workspaceRoot,
        expected === undefined ? null : JSON.stringify(expected),
      );
    const before = this.antibodyBinding(task.taskId);
    if (before?.workspaceRoot !== task.workspaceRoot) throw new MemoryAntibodyBindingError();
    if (expected !== undefined && before.historySource === undefined)
      this.#db
        .prepare(
          "UPDATE memory_antibody_tasks SET history_source=? WHERE task_id=? AND workspace_root=? AND history_source IS NULL",
        )
        .run(JSON.stringify(expected), task.taskId, task.workspaceRoot);
    const current = this.antibodyBinding(task.taskId);
    if (
      current?.workspaceRoot !== task.workspaceRoot ||
      (expected !== undefined && JSON.stringify(current.historySource) !== JSON.stringify(expected))
    )
      throw new MemoryAntibodyBindingError("记忆历史来源或项目绑定冲突，未覆盖");
  }

  antibodyWorkspace(taskId: string): string | undefined {
    return this.antibodyBinding(taskId)?.workspaceRoot;
  }

  antibodyBinding(taskId: string): MemoryHistoryBinding | undefined {
    const row = this.#db
      .prepare(
        "SELECT task_id, workspace_root, history_source FROM memory_antibody_tasks WHERE task_id=?",
      )
      .get(taskId) as
      { task_id: string; workspace_root: string; history_source: string | null } | undefined;
    if (row === undefined) return undefined;
    const task = memoryAntibodyTask(row.task_id, row.workspace_root);
    if (task.taskId !== taskId || task.workspaceRoot !== row.workspace_root)
      throw new MemoryAntibodyBindingError("抗体项目绑定记录无效，未处理");
    let historySource: MemoryHistorySource | undefined;
    if (row.history_source !== null) {
      let value: unknown;
      try {
        value = JSON.parse(row.history_source);
      } catch {
        throw new MemoryAntibodyBindingError("记忆历史来源记录损坏，未处理");
      }
      historySource = parseMemoryHistorySource(value);
    }
    return { ...task, ...(historySource === undefined ? {} : { historySource }) };
  }

  /** Ordered, bounded discovery; running or reclaimed tasks must not monopolize the first page. */
  listAntibodyTasks(): readonly MemoryHistoryBinding[] {
    const rows = this.#db
      .prepare(
        "SELECT task_id, workspace_root FROM memory_antibody_tasks ORDER BY scan_order, task_id LIMIT 20",
      )
      .all() as { task_id: string; workspace_root: string }[];
    return rows.map((row) => {
      const task = memoryAntibodyTask(row.task_id, row.workspace_root);
      if (task.workspaceRoot !== row.workspace_root)
        throw new MemoryAntibodyBindingError("抗体项目绑定记录无效，未处理");
      const binding = this.antibodyBinding(task.taskId);
      if (binding === undefined)
        throw new MemoryAntibodyBindingError("记忆历史来源记录消失，未处理");
      return binding;
    });
  }

  rotateAntibodyTask(taskId: string, workspaceRoot: string): void {
    const task = memoryAntibodyTask(taskId, workspaceRoot);
    const updated = this.#db
      .prepare(
        `UPDATE memory_antibody_tasks
       SET scan_order=(SELECT COALESCE(MAX(scan_order), 0)+1 FROM memory_antibody_tasks)
       WHERE task_id=? AND workspace_root=?
       AND (SELECT COALESCE(MAX(scan_order), 0) FROM memory_antibody_tasks) < ?`,
      )
      .run(task.taskId, task.workspaceRoot, Number.MAX_SAFE_INTEGER);
    if (Number(updated.changes) !== 1)
      throw new MemoryAntibodyBindingError("抗体发现轮转未确认或容量已满，未继续");
  }

  /** 提交任务（幂等：kind+job_key 已存在且非 done/failed 则跳过）。 */
  enqueue(kind: string, jobKey: string): void {
    const existing = this.#db
      .prepare("SELECT status FROM jobs WHERE kind = ? AND job_key = ?")
      .get(kind, jobKey) as { status: string } | undefined;
    if (existing !== undefined) return; // 已存在（任何状态）不重复入队
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO jobs (kind, job_key, status, retry_remaining, created_at, updated_at) VALUES (?, ?, 'pending', 3, ?, ?)",
      )
      .run(kind, jobKey, Date.now(), Date.now());
  }

  status(kind: string, jobKey: string): JobStatus | undefined {
    const row = this.#db
      .prepare("SELECT status FROM jobs WHERE kind = ? AND job_key = ?")
      .get(kind, jobKey) as { status: JobStatus } | undefined;
    return row?.status;
  }

  /** Earliest delayed pending job; the scheduler can also include running lease expiry. */
  nextRetryAt(kinds: readonly string[], includeRunning = false): number | undefined {
    if (kinds.length === 0) return undefined;
    const row = this.#db
      .prepare(
        `SELECT MIN(lease_until) AS next FROM jobs
         WHERE (status='pending' OR (? = 1 AND status='running')) AND lease_until IS NOT NULL
           AND kind IN (${kinds.map(() => "?").join(",")})`,
      )
      .get(includeRunning ? 1 : 0, ...kinds) as { next: number | null };
    if (row.next === null) return undefined;
    if (!Number.isSafeInteger(row.next) || row.next < 0) throw new Error("记忆作业重试时间损坏");
    return row.next;
  }

  /** Match the jobs table's SQLite FIFO ordering, including its BINARY text collation. */
  laterCursor(
    left: Readonly<Pick<JobRow, "created_at" | "job_key">>,
    right: Readonly<Pick<JobRow, "created_at" | "job_key">>,
  ): Readonly<Pick<JobRow, "created_at" | "job_key">> {
    if (
      !Number.isSafeInteger(left.created_at) ||
      !Number.isSafeInteger(right.created_at) ||
      typeof left.job_key !== "string" ||
      typeof right.job_key !== "string"
    )
      throw new Error("记忆续批游标无效");
    const row = this.#db
      .prepare("SELECT (? > ?) OR (? = ? AND ? COLLATE BINARY > ? COLLATE BINARY) AS later")
      .get(
        right.created_at,
        left.created_at,
        right.created_at,
        left.created_at,
        right.job_key,
        left.job_key,
      ) as { later: number };
    return row.later === 1 ? right : left;
  }

  /** 认领（设 ownership+lease 600s）。返回 null=无可认领任务。 */
  claim(
    kind: string,
    excludedKeys: readonly string[] = [],
    after?: Readonly<Pick<JobRow, "created_at" | "job_key">>,
  ): (JobRow & { ownership_token: string; lease_until: number }) | null {
    const now = Date.now();
    if (
      after !== undefined &&
      (!Number.isSafeInteger(after.created_at) || typeof after.job_key !== "string")
    )
      throw new Error("记忆续批游标无效，未领取作业");
    const cursor =
      after === undefined ? "" : "AND (created_at > ? OR (created_at = ? AND job_key > ?))";
    const exclusions =
      excludedKeys.length === 0
        ? ""
        : `AND job_key NOT IN (${excludedKeys.map(() => "?").join(",")})`;
    const row = this.#db
      .prepare(
        `UPDATE jobs SET status='running', ownership_token=?, lease_until=?, updated_at=?
         WHERE kind=? AND job_key=(
           SELECT job_key FROM jobs WHERE kind=?
           AND ((status='pending' AND (lease_until IS NULL OR lease_until<=?))
             OR (status='running' AND lease_until<=?))
           ${cursor}
           ${exclusions}
           ORDER BY created_at ASC, job_key ASC LIMIT 1
         ) RETURNING *`,
      )
      .get(
        randomUUID(),
        now + JOB_LEASE_MS,
        now,
        kind,
        kind,
        now,
        now,
        ...(after === undefined ? [] : [after.created_at, after.created_at, after.job_key]),
        ...excludedKeys,
      ) as (JobRow & { ownership_token: string; lease_until: number }) | undefined;
    return row ?? null;
  }

  isCurrent(kind: string, jobKey: string, token: string): boolean {
    return (
      this.#db
        .prepare(`SELECT 1 FROM jobs WHERE ${CURRENT_JOB}`)
        .get(kind, jobKey, token, Date.now()) !== undefined
    );
  }

  /** 不复活已过期或已转交的作业。 */
  heartbeat(kind: string, jobKey: string, token: string): boolean {
    const now = Date.now();
    return (
      Number(
        this.#db
          .prepare(`UPDATE jobs SET lease_until=?, updated_at=? WHERE ${CURRENT_JOB}`)
          .run(now + JOB_LEASE_MS, now, kind, jobKey, token, now).changes,
      ) === 1
    );
  }

  /** 只有当前认领者能确认完成。 */
  complete(kind: string, jobKey: string, token: string, clearExtraction = false): boolean {
    const db = this.#db;
    const update = (now: number): boolean =>
      Number(
        db
          .prepare(
            `UPDATE jobs SET status='done', ownership_token=NULL, lease_until=NULL, updated_at=? WHERE ${CURRENT_JOB}`,
          )
          .run(now, kind, jobKey, token, now).changes,
      ) === 1;
    if (!clearExtraction) return update(Date.now());
    if (db.isTransaction) {
      const failure = new MemoryPhase1StorageError("记忆作业完成遇到未归属事务", undefined);
      this.#checkpointFailure ??= failure;
      throw failure;
    }
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (cause) {
      if (db.isTransaction) {
        const failure = new MemoryPhase1StorageError("记忆作业完成事务启动未确认", cause);
        this.#checkpointFailure ??= failure;
        throw failure;
      }
      throw cause;
    }
    try {
      const original = db
        .prepare(`SELECT lease_until FROM jobs WHERE ${CURRENT_JOB}`)
        .get(kind, jobKey, token, Date.now()) as { lease_until: number } | undefined;
      const completed = original !== undefined && update(Date.now());
      if (completed) {
        clearCompletedMemoryPhase1Checkpoints(db, { kind, key: jobKey });
        if (!Number.isSafeInteger(original.lease_until) || original.lease_until <= Date.now())
          throw new Error("记忆作业完成前租约已过期，未确认完成");
      }
      db.exec("COMMIT");
      if (db.isTransaction) throw new Error("记忆作业完成提交后事务仍未关闭");
      return completed;
    } catch (cause) {
      if (!db.isTransaction) {
        const failure = new MemoryPhase1StorageError("记忆作业完成事务结果未确认", cause);
        this.#checkpointFailure ??= failure;
        throw failure;
      }
      try {
        db.exec("ROLLBACK");
        if (db.isTransaction) throw new Error("记忆作业完成事务回滚未确认");
      } catch (rollback) {
        const failure = new MemoryPhase1StorageError("记忆作业完成及回滚未确认", cause, rollback);
        this.#checkpointFailure ??= failure;
        throw failure;
      }
      throw cause;
    }
  }

  /** A positive delay makes pending ineligible until its persisted not-before time. */
  fail(kind: string, jobKey: string, token: string, retryable = true, retryDelayMs = 0): boolean {
    const now = Date.now();
    if (
      !Number.isSafeInteger(retryDelayMs) ||
      retryDelayMs < 0 ||
      !Number.isSafeInteger(now + retryDelayMs)
    )
      throw new Error("记忆作业重试时间无效");
    return (
      Number(
        this.#db
          .prepare(
            `UPDATE jobs SET
           status = CASE WHEN ? AND retry_remaining > 1 THEN 'pending' ELSE 'failed' END,
           retry_remaining = CASE WHEN ? THEN MAX(0, retry_remaining - 1) ELSE 0 END,
           ownership_token = NULL,
           lease_until = CASE WHEN ? AND retry_remaining > 1 AND ? > 0 THEN ? ELSE NULL END,
           updated_at = ?
         WHERE ${CURRENT_JOB}`,
          )
          .run(
            retryable ? 1 : 0,
            retryable ? 1 : 0,
            retryable ? 1 : 0,
            retryDelayMs,
            now + retryDelayMs,
            now,
            kind,
            jobKey,
            token,
            now,
          ).changes,
      ) === 1
    );
  }

  /** 已结清旧代次：释放当前作业，保原重试额度和水位以便后续 tick。 */
  defer(kind: string, jobKey: string, token: string): boolean {
    const now = Date.now();
    return (
      Number(
        this.#db
          .prepare(
            `UPDATE jobs SET status='pending', ownership_token=NULL, lease_until=NULL, updated_at=? WHERE ${CURRENT_JOB}`,
          )
          .run(now, kind, jobKey, token, now).changes,
      ) === 1
    );
  }

  /** Only the original private queue may return an unsent shutdown claim. */
  async deferShutdownUnsent(
    job: JobRow,
    run: MemoryUsageRun,
    stillNormal: () => boolean,
  ): Promise<boolean> {
    const owner = this.#usageOwners.get(run),
      root = this.#privateRoot,
      origin = this.#privateOrigin;
    if (
      owner === undefined ||
      root === undefined ||
      origin === undefined ||
      owner.kind !== job.kind ||
      owner.key !== job.job_key ||
      owner.token !== job.ownership_token ||
      !memoryUsageRunRequests(run)?.length ||
      !stillNormal()
    )
      return false;
    const { inspectPrivateMemoryDatabase, samePrivateMemoryDatabase } =
      await import("./private-database.js");
    const before = await inspectPrivateMemoryDatabase(root);
    if (!samePrivateMemoryDatabase(origin, before)) throw new Error("记忆作业不属于原私有数据库");
    if (!stillNormal()) return false;
    const db = this.#db;
    this.#usage.assertAvailable();
    if (db.isTransaction) {
      const failure = new MemoryPhase1StorageError("记忆归还遇到未归属事务", undefined);
      this.#checkpointFailure ??= failure;
      throw failure;
    }
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (cause) {
      if (db.isTransaction) {
        const failure = new MemoryPhase1StorageError("记忆归还事务启动未确认", cause);
        this.#checkpointFailure ??= failure;
        throw failure;
      }
      throw cause;
    }
    if (!db.isTransaction) {
      const failure = new MemoryPhase1StorageError("记忆归还事务启动结果未确认", undefined);
      this.#checkpointFailure ??= failure;
      throw failure;
    }
    try {
      this.#usage.assertAvailable();
      const started = db
        .prepare("SELECT 1 AS present FROM memory_usage_starts WHERE run_id=? LIMIT 1")
        .get(run.runId);
      const unsettled = db
        .prepare(
          `SELECT 1 AS present FROM memory_usage_starts s WHERE s.job_id=? AND NOT EXISTS (SELECT 1 FROM memory_usage_outcomes o WHERE o.ticket_id=s.ticket_id) LIMIT 1`,
        )
        .get(run.jobId);
      const lease = db
        .prepare(`SELECT lease_until FROM jobs WHERE ${CURRENT_JOB}`)
        .get(job.kind, job.job_key, owner.token, Date.now()) as { lease_until: number } | undefined;
      const released =
        started === undefined &&
        unsettled === undefined &&
        lease !== undefined &&
        this.defer(job.kind, job.job_key, owner.token);
      const after = await inspectPrivateMemoryDatabase(root);
      if (!samePrivateMemoryDatabase(origin, after)) throw new Error("记忆作业原数据库已变化");
      if (!stillNormal()) throw new Error("记忆归还期间正常关闭状态变化");
      if (
        released &&
        (lease === undefined ||
          !Number.isSafeInteger(lease.lease_until) ||
          lease.lease_until <= Date.now())
      )
        throw new Error("记忆归还前租约已过期");
      db.exec("COMMIT");
      if (db.isTransaction) throw new Error("记忆归还提交未确认");
      if (released) this.#usageOwners.delete(run);
      return released;
    } catch (cause) {
      if (!db.isTransaction) {
        const failure = new MemoryPhase1StorageError("记忆归还事务结果未确认", cause);
        this.#checkpointFailure ??= failure;
        throw failure;
      }
      try {
        db.exec("ROLLBACK");
        if (db.isTransaction) throw new Error("记忆归还事务回滚未确认");
      } catch (rollback) {
        const failure = new MemoryPhase1StorageError("记忆归还及回滚未确认", cause, rollback);
        this.#checkpointFailure ??= failure;
        throw failure;
      }
      throw cause;
    }
  }

  /** 更新水位（增量续跑）。 */
  setWatermark(kind: string, jobKey: string, watermark: string, token: string): boolean {
    const now = Date.now();
    return (
      Number(
        this.#db
          .prepare(`UPDATE jobs SET input_watermark=?, updated_at=? WHERE ${CURRENT_JOB}`)
          .run(watermark, now, kind, jobKey, token, now).changes,
      ) === 1
    );
  }

  close(): void {
    if (this.#closed) return;
    if (this.#owned && this.#connection.isOpen) this.#connection.close();
    this.#closed = true;
  }

  /** 列 pending 或过期 running 的任务数（诊断用）。 */
  pendingCount(): number {
    const now = Date.now();
    const row = this.#db
      .prepare(
        "SELECT COUNT(*) AS n FROM jobs WHERE status='pending' OR (status='running' AND lease_until <= ?)",
      )
      .get(now) as { n: number };
    return row.n;
  }

  /** 从文件路径打开队列（含迁移）。 */
  static open(dataDirectory?: string): JobQueue {
    const base = resolve(dataDirectory ?? process.env.CODANT_DATA_DIR ?? `${homedir()}/.codant`);
    if (!existsSync(base)) mkdirSync(base, { recursive: true });
    const path = join(base, "memory.db");
    const originalRoot = lstatSync(base, { bigint: true });
    let originalDatabase: BigIntStats | undefined;
    try {
      originalDatabase = lstatSync(path, { bigint: true });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const db = new (loadSqlite())(path);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      runMigrations(db);
      const currentRoot = lstatSync(base, { bigint: true });
      const currentDatabase = lstatSync(path, { bigint: true });
      const queue = new JobQueue(db);
      queue.#owned = true;
      queue.#privateRoot = base;
      if (
        sameFileObject(originalRoot, currentRoot) &&
        (originalDatabase === undefined || sameFileObject(originalDatabase, currentDatabase))
      )
        queue.#privateOrigin = {
          root: originalRoot,
          database: originalDatabase ?? currentDatabase,
        };
      return queue;
    } catch (error) {
      try {
        db.close();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Job queue initialization and cleanup failed", {
          cause: error,
        });
      }
      throw error;
    }
  }
}

function sameFileObject(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.nlink === right.nlink
  );
}

// ── DDD19 B 组：压缩审计落库（compaction_checkpoints/trace 表的写入面） ──

export interface CompactionCheckpointRow {
  readonly sessionId: string;
  readonly trigger: string;
  readonly originalTokens: number;
  readonly originalMessages: number;
  readonly compactedTokens: number;
  readonly compactedMessages: number;
  readonly summaryTokens: number;
  readonly durationMs: number;
  readonly modelUsed: string;
}

export interface CompactionTraceRow {
  readonly sessionId: string;
  readonly inputHistory: string;
  readonly replacementHistory: string;
  readonly diagnostic?: {
    readonly sourceSnapshot: string;
    readonly input: TraceViewInfo;
    readonly replacement: TraceViewInfo;
  };
}

export class CompactionAudit {
  readonly #connection: DatabaseSync;
  #owned = false;
  #closed = false;

  constructor(db: DatabaseSync) {
    this.#connection = db;
  }

  get #db(): DatabaseSync {
    if (this.#closed || !this.#connection.isOpen) throw new Error("Compaction audit is closed");
    return this.#connection;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#owned && this.#connection.isOpen) this.#connection.close();
  }

  /** Project one confirmed host reference atomically; a retry never adds another adoption. */
  adopt(value: AdoptedModelViewReference): void {
    const reference = modelViewReferenceSchema.parse(value);
    if (reference.version !== 2) throw new Error("压缩采用投影需要version2引用");
    const id = `${reference.sessionId}/${reference.file}/${reference.hash}`;
    const digest = createHash("sha256").update(JSON.stringify(reference)).digest("hex");
    const { acceptedAt, checkpoint: row, trace } = reference.adoption;
    const db = this.#db;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO compaction_checkpoints
        (session_id, trigger, original_tokens, original_messages, compacted_tokens,
         compacted_messages, summary_tokens, duration_ms, model_used, created_at, adoption_id, adoption_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(adoption_id) DO NOTHING`,
      ).run(
        reference.sessionId,
        row.trigger,
        row.originalTokens,
        row.originalMessages,
        row.compactedTokens,
        row.compactedMessages,
        row.summaryTokens,
        row.durationMs,
        row.modelUsed,
        acceptedAt,
        id,
        digest,
      );
      const expected = {
        session_id: reference.sessionId,
        trigger: row.trigger,
        original_tokens: row.originalTokens,
        original_messages: row.originalMessages,
        compacted_tokens: row.compactedTokens,
        compacted_messages: row.compactedMessages,
        summary_tokens: row.summaryTokens,
        duration_ms: row.durationMs,
        model_used: row.modelUsed,
        created_at: acceptedAt,
        adoption_hash: digest,
      };
      const known = db
        .prepare(
          `SELECT ${Object.keys(expected).join(",")} FROM compaction_checkpoints WHERE adoption_id=?`,
        )
        .get(id) as Record<string, unknown> | undefined;
      if (Object.entries(expected).some(([key, value]) => known?.[key] !== value))
        throw new Error("同一压缩采用引用的冻结内容不一致，未覆盖审计");
      db.prepare(
        `INSERT INTO compaction_trace
        (session_id, input_history, replacement_history, created_at, adoption_id)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(adoption_id) DO NOTHING`,
      ).run(reference.sessionId, trace.input, trace.replacement, acceptedAt, id);
      const saved = db
        .prepare(
          `SELECT session_id, input_history, replacement_history, created_at
        FROM compaction_trace WHERE adoption_id=?`,
        )
        .get(id) as
        | {
            session_id: string;
            input_history: string;
            replacement_history: string;
            created_at: number;
          }
        | undefined;
      if (
        saved?.session_id !== reference.sessionId ||
        saved.input_history !== trace.input ||
        saved.replacement_history !== trace.replacement ||
        saved.created_at !== acceptedAt
      )
        throw new Error("同一压缩采用诊断的冻结内容不一致，未覆盖审计");
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch (rollback) {
        throw new AggregateError([error, rollback], "压缩采用审计与回滚均失败", { cause: error });
      }
      throw error;
    }
  }

  checkpoint(row: CompactionCheckpointRow): void {
    this.#db
      .prepare(
        `INSERT INTO compaction_checkpoints
         (session_id, trigger, original_tokens, original_messages, compacted_tokens,
          compacted_messages, summary_tokens, duration_ms, model_used, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.sessionId,
        row.trigger,
        row.originalTokens,
        row.originalMessages,
        row.compactedTokens,
        row.compactedMessages,
        row.summaryTokens,
        row.durationMs,
        row.modelUsed,
        Date.now(),
      );
  }

  trace(row: CompactionTraceRow): void {
    const input = encodeCompactionTrace(
      row.inputHistory,
      row.diagnostic === undefined
        ? undefined
        : {
            sourceSnapshot: row.diagnostic.sourceSnapshot,
            view: row.diagnostic.input,
          },
    );
    const replacement = encodeCompactionTrace(
      row.replacementHistory,
      row.diagnostic === undefined
        ? undefined
        : {
            sourceSnapshot: row.diagnostic.sourceSnapshot,
            view: row.diagnostic.replacement,
          },
    );
    this.#db
      .prepare(
        `INSERT INTO compaction_trace (session_id, input_history, replacement_history, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(row.sessionId, input, replacement, Date.now());
  }

  /** 该会话成功压缩次数（/context 计数的唯一事实源——DDD19 B3）。 */
  count(sessionId: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS n FROM compaction_checkpoints WHERE session_id = ?")
      .get(sessionId) as { n: number };
    return row.n;
  }

  /** 从文件路径打开（与 JobQueue/MemoryStore 同库 memory.db，含迁移）。 */
  static open(dataDirectory?: string): CompactionAudit {
    const base = resolve(dataDirectory ?? process.env.CODANT_DATA_DIR ?? `${homedir()}/.codant`);
    if (!existsSync(base)) mkdirSync(base, { recursive: true });
    const db = new (loadSqlite())(join(base, "memory.db"));
    try {
      db.exec("PRAGMA journal_mode=WAL");
      runMigrations(db);
      const audit = new CompactionAudit(db);
      audit.#owned = true;
      return audit;
    } catch (error) {
      try {
        db.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          "Compaction audit initialization and cleanup failed",
          { cause: error },
        );
      }
      throw error;
    }
  }
}
