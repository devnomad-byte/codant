import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import {
  attemptFor,
  clientOutboxAttemptSchema,
  clientOutboxEnvelopeSchema,
  clientOutboxOperationIdSchema,
  outboxOriginalFingerprint,
  verifyOutboxReceipt,
} from "./client-outbox-schema.js";
import type { ClientOutboxAttempt, ClientOutboxEnvelope } from "./client-outbox-schema.js";
import {
  INPUT_QUEUE_WORKING_BYTES,
  sessionActivityIdentitySchema,
} from "./session-queue-protocol.js";
import { SqliteOutboxError } from "./sqlite-outbox-contract.js";
import type {
  SqliteOutboxCommand,
  SqliteOutboxRecovery,
  SqliteOutboxSummary,
} from "./sqlite-outbox-contract.js";
import {
  ensureSqliteOutboxDirectory,
  inspectSqliteOutbox,
  sameSqliteOutbox,
  sqliteOutboxPaths,
} from "./sqlite-outbox-privacy.js";
import type { SqliteOutboxFacts, SqliteOutboxPaths } from "./sqlite-outbox-privacy.js";
import { inspectSqliteOutboxSchema } from "./sqlite-outbox-schema.js";
import { SqliteOutboxRuntime } from "./sqlite-outbox-runtime.js";

const MAX_ITEMS = 32;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENVELOPE = INPUT_QUEUE_WORKING_BYTES + 64 * 1024;
const summarySchema = z.strictObject({
  operationId: clientOutboxOperationIdSchema,
  sessionId: z.string().min(1).max(256),
  instanceId: z.string().min(1).max(256),
  inputId: clientOutboxOperationIdSchema,
  submissionId: clientOutboxOperationIdSchema,
  revision: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(["queue", "interrupt-send", "steer"]),
  target: sessionActivityIdentitySchema.optional(),
  preview: z.string().max(200),
  imageCount: z.int().min(0).max(4),
  fileCount: z.int().min(0).max(8),
});

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
function json(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new SqliteOutboxError("storage", "本地保稿内容损坏，原数据保留。");
  }
}
function summary(envelope: ClientOutboxEnvelope): z.infer<typeof summarySchema> {
  return summarySchema.parse({
    operationId: envelope.operationId,
    sessionId: envelope.sessionId,
    instanceId: envelope.instanceId,
    inputId: envelope.inputId,
    submissionId: envelope.submissionId,
    revision: envelope.revision,
    mode: envelope.mode,
    ...(envelope.target === undefined ? {} : { target: envelope.target }),
    preview: envelope.body.text.slice(0, 200),
    imageCount: envelope.body.images?.length ?? 0,
    fileCount: envelope.body.files?.length ?? 0,
  });
}

interface Row {
  envelope: ClientOutboxEnvelope;
  phase: "saved" | "attempted" | "refused";
  attempt?: ClientOutboxAttempt;
  refusal?: "not_sent" | "rejected";
}

/** Runs only inside the dedicated worker. This object owns its original SQLite connection. */
export class SqliteOutboxStore {
  readonly #paths: SqliteOutboxPaths;
  readonly #runtime = new SqliteOutboxRuntime();
  #facts: SqliteOutboxFacts | undefined;
  #db: DatabaseSync | undefined;
  #unknown: unknown;
  #closed = false;

  constructor(root: string) {
    this.#paths = sqliteOutboxPaths(root);
  }

  async open(): Promise<void> {
    this.#runtime.assertAvailable();
    await ensureSqliteOutboxDirectory(this.#paths);
    const before = await inspectSqliteOutbox(this.#paths, true);
    const Database = createRequire(import.meta.url)("node:sqlite")
      .DatabaseSync as typeof DatabaseSync;
    this.#db = new Database(this.#paths.database, {
      open: false,
      allowExtension: false,
      enableDoubleQuotedStringLiterals: false,
      enableForeignKeyConstraints: true,
    });
    try {
      this.#db.open();
    } catch (cause) {
      this.#unknown = cause;
      throw new SqliteOutboxError("unknown", "本地保稿数据库打开未确认。", cause);
    }
    const after = await inspectSqliteOutbox(this.#paths, false);
    const comparable =
      before.database === undefined
        ? { ...after, root: before.root, directory: before.directory }
        : before;
    if (!sameSqliteOutbox(comparable, after))
      throw new SqliteOutboxError("storage", "本地保稿数据库身份已变化。");
    this.#facts = after;
    this.#db.exec("PRAGMA busy_timeout=2000");
    this.#db.exec("PRAGMA trusted_schema=OFF");
    this.#db.exec("PRAGMA temp_store=MEMORY");
    this.#db.exec("PRAGMA synchronous=EXTRA");
    const pageSize = this.#db.prepare("PRAGMA page_size").get()?.page_size;
    if (
      typeof pageSize !== "number" ||
      !Number.isInteger(pageSize) ||
      pageSize < 512 ||
      pageSize > 65536
    )
      throw new SqliteOutboxError("storage", "本地保稿库页大小无法确认。");
    // SQLite reuses freed pages; every connection limits the main database's high-water size.
    const maxPages = Math.floor((96 * 1024 * 1024) / pageSize);
    if (this.#db.prepare(`PRAGMA max_page_count=${maxPages}`).get()?.max_page_count !== maxPages)
      throw new SqliteOutboxError("storage", "本地保稿库已超过主文件空间预算，原库保留。");
    if (
      this.#db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
      this.#db.prepare("PRAGMA synchronous").get()?.synchronous !== 3 ||
      this.#db.prepare("PRAGMA trusted_schema").get()?.trusted_schema !== 0
    )
      throw new SqliteOutboxError("storage", "本地保稿库日志或同步模式不可确认。");
    await this.#transaction((db) => inspectSqliteOutboxSchema(db));
  }

  async #check(): Promise<void> {
    const original = this.#facts;
    if (
      original === undefined ||
      this.#unknown !== undefined ||
      this.#closed ||
      this.#db === undefined
    )
      throw new SqliteOutboxError("unknown", "本地保稿原数据库不可用或状态未确认。");
    try {
      const current = await inspectSqliteOutbox(this.#paths, false);
      if (!sameSqliteOutbox(original, current)) throw new Error("本地保稿原数据库身份已变化。");
    } catch (cause) {
      this.#unknown = cause;
      throw new SqliteOutboxError("unknown", "本地保稿原数据库或权限未确认。", cause);
    }
  }

  async #transaction<T>(action: (db: DatabaseSync) => T): Promise<T> {
    const db = this.#db;
    if (db === undefined) throw new SqliteOutboxError("storage", "本地保稿库未打开。");
    await this.#check();
    if (db.isTransaction) {
      this.#unknown = new Error("发现未归属的保稿事务。");
      throw new SqliteOutboxError("unknown", "本地保稿事务状态未确认。", this.#unknown);
    }
    let began = false;
    let committing = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      began = true;
      if (!db.isTransaction) throw new SqliteOutboxError("unknown", "保稿事务开始未确认。");
      await this.#check();
      const value = action(db);
      if (!db.isTransaction) throw new SqliteOutboxError("unknown", "保稿事务被提前结束。");
      await this.#check();
      committing = true;
      db.exec("COMMIT");
      if (db.isTransaction) throw new Error("保稿事务提交后仍未关闭。");
      await this.#check();
      return value;
    } catch (cause) {
      let rollback: unknown;
      try {
        if (began && db.isTransaction) db.exec("ROLLBACK");
        if (db.isTransaction) throw new Error("保稿事务回滚后仍未关闭。");
      } catch (error) {
        rollback = error;
      }
      if (
        committing ||
        rollback !== undefined ||
        (cause instanceof SqliteOutboxError && cause.kind === "unknown")
      ) {
        this.#unknown = rollback === undefined ? cause : new AggregateError([cause, rollback]);
        throw new SqliteOutboxError(
          "unknown",
          "本地保稿事务结果未确认；不要自动重发。",
          this.#unknown,
        );
      }
      if (cause instanceof SqliteOutboxError) throw cause;
      throw new SqliteOutboxError("storage", "本地保稿事务未完成；原稿保留。", cause);
    }
  }

  #row(db: DatabaseSync, operationId: string): Row {
    const id = clientOutboxOperationIdSchema.parse(operationId);
    const raw = db
      .prepare(
        `SELECT phase,bytes,envelope_sha256,attempt_json,refusal,
      CASE WHEN bytes BETWEEN 1 AND ? AND length(CAST(envelope_json AS BLOB))=bytes THEN envelope_json ELSE NULL END AS envelope_json
      FROM outbox_items WHERE operation_id=?`,
      )
      .get(MAX_ENVELOPE, id);
    if (raw === undefined)
      throw new SqliteOutboxError("conflict", "原保稿不存在或已受理；不能自动重发。");
    if (
      typeof raw.envelope_json !== "string" ||
      typeof raw.envelope_sha256 !== "string" ||
      sha256(raw.envelope_json) !== raw.envelope_sha256
    )
      throw new SqliteOutboxError("storage", "本地保稿正文损坏，原数据保留。");
    const envelope = clientOutboxEnvelopeSchema.parse(json(raw.envelope_json));
    if (envelope.operationId !== id || JSON.stringify(envelope) !== raw.envelope_json)
      throw new SqliteOutboxError("storage", "本地保稿身份或格式不符，原数据保留。");
    if (raw.phase !== "saved" && raw.phase !== "attempted" && raw.phase !== "refused")
      throw new SqliteOutboxError("storage", "本地保稿状态不明。");
    const attempt =
      raw.attempt_json === null
        ? undefined
        : typeof raw.attempt_json === "string" && Buffer.byteLength(raw.attempt_json) <= 65536
          ? clientOutboxAttemptSchema.parse(json(raw.attempt_json))
          : undefined;
    if (
      (raw.attempt_json !== null && attempt === undefined) ||
      (raw.phase === "saved" && attempt !== undefined) ||
      (raw.phase === "attempted" && attempt === undefined) ||
      (raw.refusal !== null && raw.refusal !== "not_sent" && raw.refusal !== "rejected") ||
      (raw.phase === "refused") !== (raw.refusal !== null)
    )
      throw new SqliteOutboxError("storage", "本地保稿状态或发送事实损坏，原数据保留。");
    if (attempt !== undefined) {
      const expected = attemptFor(envelope, attempt.target, {
        ...envelope.body,
        permissionCeiling: attempt.permissionCeiling,
      });
      if (JSON.stringify(expected) !== JSON.stringify(attempt))
        throw new SqliteOutboxError("storage", "本地保稿发送指纹不符，原数据保留。");
    }
    return {
      envelope,
      phase: raw.phase,
      ...(attempt === undefined ? {} : { attempt }),
      ...(raw.refusal === null ? {} : { refusal: raw.refusal as "not_sent" | "rejected" }),
    };
  }

  async execute(command: Exclude<SqliteOutboxCommand, { kind: "close" }>): Promise<unknown> {
    if (command.kind === "save") {
      const envelope = clientOutboxEnvelopeSchema.parse(command.envelope);
      if (Buffer.byteLength(JSON.stringify(envelope.body), "utf8") > INPUT_QUEUE_WORKING_BYTES)
        throw new SqliteOutboxError("capacity", "原稿超过单条大小限制。");
      const encoded = JSON.stringify(envelope);
      const bytes = Buffer.byteLength(encoded, "utf8");
      if (bytes > MAX_ENVELOPE) throw new SqliteOutboxError("capacity", "原稿超过单条大小限制。");
      const meta = JSON.stringify(summary(envelope));
      return this.#transaction((db) => {
        const count = db
          .prepare("SELECT COUNT(*) AS n,COALESCE(SUM(bytes),0) AS total FROM outbox_items")
          .get();
        if (
          count === undefined ||
          !Number.isSafeInteger(count.n) ||
          !Number.isSafeInteger(count.total)
        )
          throw new SqliteOutboxError("storage", "本地保稿额度无法确认。");
        if (Number(count.n) >= MAX_ITEMS || Number(count.total) + bytes > MAX_BYTES)
          throw new SqliteOutboxError("capacity", "本地保稿已达32份或64MiB；原稿保留。");
        if (
          db
            .prepare("SELECT 1 FROM outbox_items WHERE operation_id=?")
            .get(envelope.operationId) !== undefined
        )
          throw new SqliteOutboxError("conflict", "原操作 ID 已存在，未覆盖原稿。");
        db.prepare("INSERT INTO outbox_items VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
          envelope.operationId,
          envelope.sessionId,
          envelope.instanceId,
          envelope.createdAt,
          "saved",
          bytes,
          encoded,
          sha256(encoded),
          meta,
          null,
          null,
        );
      });
    }
    if (command.kind === "list")
      return this.#transaction((db) => {
        const rows =
          command.sessionId === undefined
            ? db
                .prepare(
                  "SELECT phase,summary_json FROM outbox_items ORDER BY created_at,operation_id LIMIT 33",
                )
                .all()
            : db
                .prepare(
                  "SELECT phase,summary_json FROM outbox_items WHERE session_id=? ORDER BY created_at,operation_id LIMIT 33",
                )
                .all(command.sessionId);
        if (rows.length > MAX_ITEMS)
          throw new SqliteOutboxError("storage", "本地保稿数量超过预算，原库保留。");
        return rows.map((row): SqliteOutboxSummary => {
          if (
            typeof row.summary_json !== "string" ||
            Buffer.byteLength(row.summary_json) > 8192 ||
            (row.phase !== "saved" && row.phase !== "attempted" && row.phase !== "refused")
          )
            throw new SqliteOutboxError("storage", "本地保稿摘要损坏，原库保留。");
          return {
            ...summarySchema.parse(json(row.summary_json)),
            recordedPhase: row.phase,
            status: row.phase === "refused" ? "refused" : "unknown",
          };
        });
      });
    return this.#transaction((db) => {
      if (
        command.kind === "read" &&
        db
          .prepare("SELECT 1 FROM outbox_items WHERE operation_id=?")
          .get(clientOutboxOperationIdSchema.parse(command.operationId)) === undefined
      )
        return null;
      const row = this.#row(db, command.operationId);
      if (command.kind === "read") {
        const result: SqliteOutboxRecovery = {
          status: row.phase === "refused" ? "refused" : "unknown",
          recordedPhase: row.phase,
          envelope: row.envelope,
          ...(row.attempt === undefined ? {} : { attempt: row.attempt }),
          ...(row.refusal === undefined ? {} : { refusal: row.refusal }),
        };
        return result;
      }
      if (command.kind === "discard-refused") {
        if (row.phase !== "refused")
          throw new SqliteOutboxError("conflict", "原稿发送状态未知，不能丢弃。");
        const deleted = db
          .prepare("DELETE FROM outbox_items WHERE operation_id=? AND phase='refused'")
          .run(command.operationId);
        if (Number(deleted.changes) !== 1)
          throw new SqliteOutboxError("unknown", "本地草稿丢弃状态未确认。");
        return;
      }
      if (command.kind === "attempt") {
        if (row.phase !== "saved")
          throw new SqliteOutboxError("conflict", "原稿已尝试或拒绝，不能自动重发。");
        const attempted = attemptFor(row.envelope, command.target, command.body);
        const result = db
          .prepare(
            "UPDATE outbox_items SET phase='attempted',attempt_json=? WHERE operation_id=? AND phase='saved'",
          )
          .run(JSON.stringify(attempted), command.operationId);
        if (Number(result.changes) !== 1)
          throw new SqliteOutboxError("unknown", "原保稿发送状态未确认。");
        return;
      }
      if (
        command.kind === "not-sent" ||
        command.kind === "refuse" ||
        command.kind === "refuse-exact"
      ) {
        const reason = command.kind === "not-sent" ? "not_sent" : command.reason;
        if (
          (command.kind === "not-sent" && row.phase !== "saved") ||
          (command.kind !== "not-sent" && row.phase !== "attempted")
        )
          throw new SqliteOutboxError("conflict", "原发送状态不符，原稿保留。");
        if (
          command.kind === "refuse-exact" &&
          (row.attempt === undefined ||
            !/^[0-9a-f]{64}$/u.test(command.fingerprint) ||
            outboxOriginalFingerprint({
              status: "unknown",
              recordedPhase: "attempted",
              envelope: row.envelope,
              attempt: row.attempt,
            }) !== command.fingerprint)
        )
          throw new SqliteOutboxError("conflict", "原保稿已变化，拒绝状态未写入。");
        const result = db
          .prepare(
            "UPDATE outbox_items SET phase='refused',refusal=? WHERE operation_id=? AND phase=?",
          )
          .run(reason, command.operationId, row.phase);
        if (Number(result.changes) !== 1)
          throw new SqliteOutboxError("unknown", "原保稿拒绝状态未确认。");
        return;
      }
      if (row.phase !== "attempted" || row.attempt === undefined)
        throw new SqliteOutboxError("conflict", "没有原发送事实，不能回收保稿。");
      if (
        command.kind === "confirm-exact" &&
        (!/^[0-9a-f]{64}$/u.test(command.fingerprint) ||
          outboxOriginalFingerprint({
            status: "unknown",
            recordedPhase: row.phase,
            envelope: row.envelope,
            attempt: row.attempt,
          }) !== command.fingerprint)
      )
        throw new SqliteOutboxError("conflict", "原保稿已变化，未清理。");
      verifyOutboxReceipt(row.envelope, row.attempt, command.receipt);
      const deleted = db
        .prepare("DELETE FROM outbox_items WHERE operation_id=? AND phase='attempted'")
        .run(command.operationId);
      if (Number(deleted.changes) !== 1)
        throw new SqliteOutboxError("unknown", "原保稿回收状态未确认。");
    });
  }

  close(): void {
    this.#closed = true;
    this.#runtime.assertClosed();
    const db = this.#db;
    if (db === undefined) return;
    db.close();
    if (db.isOpen) throw new Error("本地保稿原数据库关闭未确认。");
    this.#db = undefined;
  }
}
