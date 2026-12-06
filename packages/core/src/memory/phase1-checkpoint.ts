import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** The checkpoint is a bounded derived value, never an original history or audit record. */
export const MEMORY_PHASE1_CHECKPOINT_BYTES = 128 * 1024;

const TABLE = "memory_phase1_checkpoints_v1";
const TABLE_SQL = `CREATE TABLE memory_phase1_checkpoints_v1 (
  job_hash TEXT NOT NULL CHECK(length(job_hash) = 74),
  identity_hash TEXT NOT NULL CHECK(length(identity_hash) = 64),
  payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 1 AND 131072),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64),
  PRIMARY KEY (job_hash, identity_hash)
) WITHOUT ROWID`;

/** The queue owner must stop using this connection until its original state is resolved. */
export class MemoryPhase1StorageError extends Error {
  readonly rollbackFailure?: unknown;

  constructor(message: string, cause: unknown, rollbackFailure?: unknown) {
    super(message, { cause });
    this.name = "MemoryPhase1StorageError";
    if (rollbackFailure !== undefined) this.rollbackFailure = rollbackFailure;
  }
}

export interface MemoryPhase1Job {
  readonly kind: string;
  readonly key: string;
}

export interface MemoryPhase1Owner extends MemoryPhase1Job {
  readonly token: string;
}

function validateJob(job: MemoryPhase1Job): void {
  if (
    typeof job.kind !== "string" ||
    job.kind.length === 0 ||
    typeof job.key !== "string" ||
    job.key.length === 0
  )
    throw new Error("记忆候选检查点缺少原作业身份");
}

/** The same non-reversible job identity used by the existing memory usage ledger. */
function jobHash(job: MemoryPhase1Job): string {
  validateJob(job);
  return (
    "sha256-v1:" +
    createHash("sha256")
      .update(JSON.stringify([1, job.kind, job.key]))
      .digest("hex")
  );
}

function digest(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function identity(value: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value))
    throw new Error("记忆候选检查点身份无效");
}

function payloadBytes(value: string): number {
  if (typeof value !== "string") throw new Error("记忆候选检查点内容无效");
  const bytes = Buffer.byteLength(value, "utf8");
  if (
    bytes === 0 ||
    bytes > MEMORY_PHASE1_CHECKPOINT_BYTES ||
    Buffer.from(value, "utf8").toString("utf8") !== value
  )
    throw new Error("记忆候选检查点内容为空、超过预算或不是完整 UTF-8");
  return bytes;
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/gu, "").replace(/;$/u, "").toLowerCase();
}

/** Refuse collisions and unknown triggers before any checkpoint statement. */
function assertSchema(db: DatabaseSync): void {
  const object = db
    .prepare("SELECT type, name, sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE")
    .get(TABLE) as { type: unknown; name: unknown; sql: unknown } | undefined;
  if (
    object === undefined ||
    object.type !== "table" ||
    object.name !== TABLE ||
    typeof object.sql !== "string" ||
    normalizeSql(object.sql) !== normalizeSql(TABLE_SQL)
  )
    throw new Error("记忆候选检查点表结构缺失或不兼容，保留原数据");
  const temporaryObject = db
    .prepare("SELECT 1 FROM temp.sqlite_schema WHERE name = ? COLLATE NOCASE LIMIT 1")
    .get(TABLE);
  const mainTrigger = db
    .prepare(
      "SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE LIMIT 1",
    )
    .get(TABLE);
  const temporaryTrigger = db
    .prepare(
      "SELECT 1 FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE LIMIT 1",
    )
    .get(TABLE);
  if (temporaryObject !== undefined || mainTrigger !== undefined || temporaryTrigger !== undefined)
    throw new Error("记忆候选检查点存在未知临时对象或触发器，保留原数据");
}

/** Must run inside the owning job's transaction; base schema_version is unchanged. */
export function installMemoryPhase1Schema(db: DatabaseSync): void {
  if (!db.isTransaction) throw new Error("记忆候选检查点表必须在原作业事务内安装");
  const previous = db
    .prepare("SELECT type FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE")
    .get(TABLE);
  if (previous === undefined) db.exec(TABLE_SQL);
  assertSchema(db);
}

/** Never roll back a transaction that the checkpoint did not begin. */
function transaction<T>(db: DatabaseSync, operation: () => T): T {
  if (db.isTransaction)
    throw new MemoryPhase1StorageError(
      "记忆候选检查点发现未归属事务，未改动原事务",
      new Error("记忆候选检查点不能借用未归属事务"),
    );
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (cause) {
    if (!db.isTransaction) throw cause;
    rollback(db, cause);
  }
  try {
    const value = operation();
    db.exec("COMMIT");
    if (db.isTransaction) throw new Error("记忆候选检查点提交后事务仍未关闭");
    return value;
  } catch (cause) {
    rollback(db, cause);
  }
}

function rollback(db: DatabaseSync, cause: unknown): never {
  if (!db.isTransaction) throw new MemoryPhase1StorageError("记忆候选检查点事务结果未确认", cause);
  try {
    db.exec("ROLLBACK");
    if (db.isTransaction) throw new Error("记忆候选检查点回滚后事务仍未关闭");
  } catch (failure) {
    throw new MemoryPhase1StorageError("记忆候选检查点回滚未确认", cause, failure);
  }
  throw cause;
}

interface StoredPayload {
  readonly payload: unknown;
  readonly payload_hash: unknown;
}

function readStored(db: DatabaseSync, job: string, key: string): string | undefined {
  // Avoid materializing an oversized or non-text body from a damaged table.
  const row = db
    .prepare(
      `SELECT
       CASE WHEN typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) BETWEEN 1 AND ?
         THEN payload ELSE NULL END AS payload,
       CASE WHEN typeof(payload_hash) = 'text' AND length(payload_hash) = 64
         THEN payload_hash ELSE NULL END AS payload_hash
       FROM main.memory_phase1_checkpoints_v1 WHERE job_hash = ? AND identity_hash = ?`,
    )
    .get(MEMORY_PHASE1_CHECKPOINT_BYTES, job, key) as StoredPayload | undefined;
  if (row === undefined) return undefined;
  if (typeof row.payload !== "string" || typeof row.payload_hash !== "string")
    throw new Error("记忆候选检查点内容损坏或超过预算，保留原数据");
  payloadBytes(row.payload);
  if (!/^[a-f0-9]{64}$/u.test(row.payload_hash) || digest(row.payload) !== row.payload_hash)
    throw new Error("记忆候选检查点摘要不符，保留原数据");
  return row.payload;
}

/** The caller validates and redacts the candidate JSON; this store never interprets its contents. */
export class MemoryPhase1Checkpoint {
  readonly #jobHash: string;
  readonly #job: MemoryPhase1Owner;

  constructor(
    private readonly db: DatabaseSync,
    job: MemoryPhase1Owner,
  ) {
    validateJob(job);
    if (typeof job.token !== "string" || job.token.length === 0)
      throw new Error("记忆候选检查点缺少原作业租约");
    this.#job = Object.freeze({ kind: job.kind, key: job.key, token: job.token });
    this.#jobHash = jobHash(this.#job);
  }

  #assertCurrent(): void {
    const row = this.db
      .prepare(
        `SELECT 1 FROM main.jobs
        WHERE kind = ? AND job_key = ? AND status = 'running'
          AND ownership_token = ? AND lease_until > ?`,
      )
      .get(this.#job.kind, this.#job.key, this.#job.token, Date.now());
    if (row === undefined) throw new Error("记忆候选检查点原作业已失权，未继续");
  }

  read(identityHash: string): string | undefined {
    identity(identityHash);
    return transaction(this.db, () => {
      this.#assertCurrent();
      installMemoryPhase1Schema(this.db);
      const value = readStored(this.db, this.#jobHash, identityHash);
      this.#assertCurrent();
      return value;
    });
  }

  record(identityHash: string, payload: string): string {
    identity(identityHash);
    payloadBytes(payload);
    return transaction(this.db, () => {
      this.#assertCurrent();
      installMemoryPhase1Schema(this.db);
      const original = readStored(this.db, this.#jobHash, identityHash);
      if (original !== undefined) {
        this.#assertCurrent();
        return original;
      }
      this.db
        .prepare(
          `INSERT INTO main.memory_phase1_checkpoints_v1
          (job_hash, identity_hash, payload, payload_hash) VALUES (?, ?, ?, ?)`,
        )
        .run(this.#jobHash, identityHash, payload, digest(payload));
      const confirmed = readStored(this.db, this.#jobHash, identityHash);
      if (confirmed !== payload) throw new Error("记忆候选检查点保存未确认，保留原数据");
      this.#assertCurrent();
      return confirmed;
    });
  }
}

/** Called only inside the job owner's transaction after that exact job was set to done. */
export function clearCompletedMemoryPhase1Checkpoints(
  db: DatabaseSync,
  job: MemoryPhase1Job,
): void {
  if (!db.isTransaction) throw new Error("记忆候选检查点清理缺少原作业完成事务");
  const hash = jobHash(job);
  const row = db
    .prepare("SELECT 1 FROM main.jobs WHERE kind = ? AND job_key = ? AND status = 'done'")
    .get(job.kind, job.key);
  if (row === undefined) throw new Error("记忆候选检查点原作业完成未确认，未清理");
  const object = db
    .prepare("SELECT 1 FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE")
    .get(TABLE);
  if (object === undefined) return;
  assertSchema(db);
  db.prepare("DELETE FROM main.memory_phase1_checkpoints_v1 WHERE job_hash = ?").run(hash);
}
