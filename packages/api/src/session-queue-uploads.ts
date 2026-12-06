import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import type { SessionQueueDatabase } from "./session-queue-database.js";
import {
  appendQueueContent,
  insertQueueContent,
  verifyQueueContent,
} from "./session-queue-content.js";
import { assertQueueCapacity, QueueConflictError } from "./session-queue-journal.js";
import { SESSION_INPUT_TIMEOUT_MS } from "./session-input-protocol.js";
import {
  queuedInputSnapshotSchema,
  queueUploadTargetSchema,
  sessionQueueUploadOpenParamsSchema,
  sessionQueueUploadAppendParamsSchema,
  sessionQueueUploadCloseParamsSchema,
  sessionQueueUploadRecoveryParamsSchema,
  sessionQueueMutationResponseSchema,
} from "./session-queue-protocol.js";
import type { QueueUploadTarget } from "./session-queue-protocol.js";

const uploadSchema = z.strictObject({
  transferId: sessionQueueUploadCloseParamsSchema.shape.transferId,
  sessionId: queuedInputSnapshotSchema.shape.sessionId,
  inputId: queuedInputSnapshotSchema.shape.inputId,
  contentId: queuedInputSnapshotSchema.shape.sessionId,
  target: queueUploadTargetSchema,
  state: z.enum(["uploading", "complete", "consumed", "unknown", "expired"]),
  offset: z
    .int()
    .min(0)
    .max(32 * 1024 * 1024),
  bytes: queuedInputSnapshotSchema.shape.contentBytes,
  sha256: queuedInputSnapshotSchema.shape.contentSha256,
  updatedAt: z.int().min(0),
});
export type QueueUpload = z.infer<typeof uploadSchema>;

function command(target: QueueUploadTarget) {
  return target.kind === "submit" ? target.command : target;
}
function now(): number {
  return Math.floor(Date.now() / 1000);
}
const RECOVERABLE_UPLOADS = 8192;
function recoveryFingerprint(target: QueueUploadTarget, bytes: number, sha256: string): string {
  return createHash("sha256")
    .update(JSON.stringify([target, bytes, sha256]))
    .digest("hex");
}

/** Durable bytes only. The host must authorize the session and management capability first. */
export class SessionQueueUploads {
  /** Process-local proof: only this owner's newly committed upload can be sealed for recovery. */
  readonly #createdHere = new Map<string, string>();
  constructor(private readonly owner: SessionQueueDatabase) {}

  #read(db: DatabaseSync, sessionId: string, transferId: string): QueueUpload | undefined {
    queuedInputSnapshotSchema.shape.sessionId.parse(sessionId);
    sessionQueueUploadCloseParamsSchema.shape.transferId.parse(transferId);
    const row = db
      .prepare(
        `SELECT u.*,c.expected_bytes,c.sha256,c.session_id AS content_session
      FROM input_uploads u JOIN input_content c ON c.content_id=u.content_id WHERE u.transfer_id=?`,
      )
      .get(transferId);
    if (row === undefined) return undefined;
    if (row.session_id !== sessionId || row.content_session !== sessionId)
      throw new QueueConflictError("Original upload belongs to another session");
    if (typeof row.target_json !== "string") throw new Error("Original upload target is invalid");
    const upload = uploadSchema.parse({
      transferId: row.transfer_id,
      sessionId: row.session_id,
      inputId: row.input_id,
      contentId: row.content_id,
      target: JSON.parse(row.target_json),
      state: row.state,
      offset: row.received_bytes,
      bytes: row.expected_bytes,
      sha256: row.sha256,
      updatedAt: row.updated_at,
    });
    const original = command(upload.target);
    const reserved = upload.state !== "consumed" && upload.state !== "expired";
    if (
      original.sessionId !== sessionId ||
      original.inputId !== upload.inputId ||
      original.operationId !== transferId ||
      row.reserved_bytes !== (reserved ? upload.bytes : 0) ||
      row.reserved_slots !== (reserved ? 1 : 0) ||
      upload.offset > upload.bytes ||
      ((upload.state === "complete" || upload.state === "consumed") &&
        upload.offset !== upload.bytes)
    )
      throw new Error("Original upload identity or byte count is inconsistent");
    return upload;
  }

  #live(upload: QueueUpload): void {
    if (
      (upload.state !== "uploading" && upload.state !== "complete") ||
      now() - upload.updatedAt >= SESSION_INPUT_TIMEOUT_MS / 1000
    )
      throw new QueueConflictError(
        "Original upload is closed, expired or unconfirmed; inspect its original operation",
      );
  }

  #admit(db: DatabaseSync, target: QueueUploadTarget): void {
    const input = command(target);
    const version =
      db.prepare("SELECT queue_version FROM queue_sessions WHERE session_id=?").get(input.sessionId)
        ?.queue_version ?? 0;
    if (version !== input.expectedQueueVersion)
      throw new QueueConflictError("Queue version changed");
    const row = db
      .prepare("SELECT session_id,revision,snapshot_json FROM queue_items WHERE input_id=?")
      .get(input.inputId);
    if (target.kind === "submit") {
      if (row !== undefined) throw new QueueConflictError("Input identity already exists");
    } else {
      if (
        row === undefined ||
        row.session_id !== input.sessionId ||
        row.revision !== target.expectedRevision ||
        typeof row.snapshot_json !== "string"
      )
        throw new QueueConflictError("Original editable input revision changed");
      const snapshot = queuedInputSnapshotSchema.parse(JSON.parse(row.snapshot_json));
      if (
        snapshot.inputId !== input.inputId ||
        snapshot.sessionId !== input.sessionId ||
        snapshot.revision !== target.expectedRevision ||
        !["queued", "paused", "waitingForStop"].includes(snapshot.delivery) ||
        snapshot.taskOutcome !== "none" ||
        snapshot.physicalState !== "none" ||
        !["none", "pending"].includes(snapshot.adoption)
      )
        throw new QueueConflictError("Original input can no longer be edited");
    }
    if (
      db.prepare("SELECT 1 FROM input_events WHERE operation_id=?").get(input.operationId) !==
      undefined
    )
      throw new QueueConflictError("Original operation was already recorded; query its receipt");
    if (
      db
        .prepare(
          "SELECT 1 FROM input_uploads WHERE input_id=? AND state IN ('uploading','complete','unknown') LIMIT 1",
        )
        .get(input.inputId) !== undefined
    )
      throw new QueueConflictError("This input already has an unfinished upload");
  }

  open(sessionId: string, params: unknown): { transferId: string; offset: number } {
    const input = sessionQueueUploadOpenParamsSchema.parse(params);
    const target = command(input.target);
    if (target.sessionId !== sessionId)
      throw new QueueConflictError("Upload target belongs to another session");
    const opened = this.owner.transaction((db) => {
      const original = this.#read(db, sessionId, target.operationId);
      if (original !== undefined) {
        if (
          original.bytes !== input.bytes ||
          original.sha256 !== input.sha256 ||
          JSON.stringify(original.target) !== JSON.stringify(input.target)
        )
          throw new QueueConflictError("Upload retry differs from its immutable original");
        // A lost final ACK must not resurrect a consumed upload or reserve another body.
        if (original.state !== "consumed") this.#live(original);
        return { transferId: original.transferId, offset: original.offset, created: false };
      }
      this.#admit(db, input.target);
      const contentId = randomUUID(),
        recordedAt = now();
      insertQueueContent(db, { contentId, sessionId, bytes: input.bytes, sha256: input.sha256 });
      db.prepare(
        `INSERT INTO input_uploads
        (transfer_id,session_id,input_id,content_id,target_json,state,received_bytes,reserved_bytes,reserved_slots,created_at,updated_at)
        VALUES (?,?,?,?,?,'uploading',0,?,1,?,?)`,
      ).run(
        target.operationId,
        sessionId,
        target.inputId,
        contentId,
        JSON.stringify(input.target),
        input.bytes,
        recordedAt,
        recordedAt,
      );
      assertQueueCapacity(db, sessionId);
      return { transferId: target.operationId, offset: 0, created: true };
    });
    // Transaction returned only after its COMMIT was confirmed. Existing rows, including open
    // retries after a daemon restart, never acquire evidence for this owner.
    if (opened.created) {
      if (this.#createdHere.size >= RECOVERABLE_UPLOADS) {
        const oldest = this.#createdHere.keys().next().value;
        if (oldest !== undefined) this.#createdHere.delete(oldest);
      }
      this.#createdHere.set(
        opened.transferId,
        recoveryFingerprint(input.target, input.bytes, input.sha256),
      );
    }
    return { transferId: opened.transferId, offset: opened.offset };
  }

  inspect(sessionId: string, transferId: string): QueueUpload {
    const upload = this.#read(this.owner.database, sessionId, transferId);
    if (upload === undefined) throw new QueueConflictError("Original upload is unavailable");
    return upload;
  }

  /** Resolve metadata only; the connection must authorize this original session before mutation. */
  sessionForTransfer(transferId: string): string {
    sessionQueueUploadCloseParamsSchema.shape.transferId.parse(transferId);
    const row = this.owner.database
      .prepare("SELECT session_id FROM input_uploads WHERE transfer_id=?")
      .get(transferId);
    return queuedInputSnapshotSchema.shape.sessionId.parse(row?.session_id);
  }

  append(sessionId: string, params: unknown): { transferId: string; offset: number } {
    const input = sessionQueueUploadAppendParamsSchema.parse(params);
    const chunk = Buffer.from(input.dataB64, "base64");
    if (chunk.toString("base64") !== input.dataB64)
      throw new Error("Queue chunk is not canonical Base64");
    return this.owner.transaction((db) => {
      const upload = this.#read(db, sessionId, input.transferId);
      if (upload === undefined) throw new QueueConflictError("Original upload is unavailable");
      this.#live(upload);
      if (input.offset > upload.offset)
        throw new QueueConflictError("Queue chunk is beyond the original upload offset");
      const offset = appendQueueContent(db, sessionId, upload.contentId, input.offset, chunk);
      if (offset !== Math.max(upload.offset, input.offset + chunk.byteLength))
        throw new Error("Original upload byte count is inconsistent with its chunks");
      if (offset === upload.bytes) verifyQueueContent(db, sessionId, upload.contentId);
      db.prepare(
        "UPDATE input_uploads SET received_bytes=?,state=?,updated_at=? WHERE transfer_id=?",
      ).run(offset, offset === upload.bytes ? "complete" : "uploading", now(), upload.transferId);
      return { transferId: upload.transferId, offset };
    });
  }

  /** Called only within the original journal transaction that also appends the input revision. */
  consume(
    db: DatabaseSync,
    sessionId: string,
    transferId: string,
    target: QueueUploadTarget,
  ): QueueUpload {
    if (db !== this.owner.database || !db.isTransaction)
      throw new Error("Upload consumption requires its original transaction");
    const upload = this.#read(db, sessionId, transferId);
    if (upload === undefined) throw new QueueConflictError("Original upload is unavailable");
    this.#live(upload);
    if (
      upload.state !== "complete" ||
      JSON.stringify(upload.target) !== JSON.stringify(queueUploadTargetSchema.parse(target))
    )
      throw new QueueConflictError("Original upload target or completion changed");
    verifyQueueContent(db, sessionId, upload.contentId);
    db.prepare(
      "UPDATE input_uploads SET state='consumed',reserved_bytes=0,reserved_slots=0,updated_at=? WHERE transfer_id=?",
    ).run(now(), transferId);
    return upload;
  }

  close(sessionId: string, transferId: string): void {
    this.owner.transaction((db) => {
      const upload = this.#read(db, sessionId, transferId);
      if (upload === undefined) throw new QueueConflictError("Original upload is unavailable");
      if (upload.state === "unknown")
        throw new QueueConflictError("Original upload outcome remains unknown");
      if (upload.state === "expired" || upload.state === "consumed") return;
      db.prepare(
        "UPDATE input_uploads SET state='expired',reserved_bytes=0,reserved_slots=0,updated_at=? WHERE transfer_id=?",
      ).run(now(), transferId);
    });
  }

  /** Only the session decision owner may call this; all proof and sealing share one transaction. */
  recover(sessionId: string, params: unknown, maySeal: () => boolean) {
    const input = sessionQueueUploadRecoveryParamsSchema.parse(params);
    const original = command(input.target);
    if (original.sessionId !== sessionId) throw new QueueConflictError("Original session differs");
    return this.owner.transaction((db) => {
      const event = db
        .prepare(
          "SELECT session_id,event_kind,fingerprint,receipt_json FROM input_events WHERE operation_id=?",
        )
        .get(original.operationId);
      if (event !== undefined) {
        const fingerprint = recoveryFingerprint(input.target, input.bytes, input.sha256);
        if (
          event.session_id !== sessionId ||
          event.event_kind !== (input.target.kind === "submit" ? "input" : "edit") ||
          event.fingerprint !== fingerprint ||
          typeof event.receipt_json !== "string"
        )
          throw new QueueConflictError("Original operation event identity differs");
        const receipt = sessionQueueMutationResponseSchema.parse(JSON.parse(event.receipt_json));
        if (
          receipt.operationId !== original.operationId ||
          receipt.input.sessionId !== sessionId ||
          receipt.input.inputId !== original.inputId ||
          receipt.input.submissionId !== original.submissionId ||
          receipt.input.revision !==
            (input.target.kind === "submit"
              ? input.target.command.revision
              : input.target.expectedRevision + 1) ||
          receipt.input.contentBytes !== input.bytes ||
          receipt.input.contentSha256 !== input.sha256 ||
          (input.target.kind === "submit" &&
            (receipt.input.mode !== input.target.command.mode ||
              JSON.stringify(receipt.input.target ?? null) !==
                JSON.stringify(
                  "target" in input.target.command ? input.target.command.target : null,
                )))
        )
          throw new QueueConflictError("Original operation receipt differs");
        return { status: "recorded" as const, receipt };
      }
      if (
        !maySeal() ||
        this.#createdHere.get(original.operationId) !==
          recoveryFingerprint(input.target, input.bytes, input.sha256)
      )
        throw new QueueConflictError("Original upload owner or body ownership is unconfirmed");
      const upload = this.#read(db, sessionId, original.operationId);
      if (
        upload === undefined ||
        upload.inputId !== original.inputId ||
        upload.bytes !== input.bytes ||
        upload.sha256 !== input.sha256 ||
        JSON.stringify(upload.target) !== JSON.stringify(input.target) ||
        !["uploading", "complete", "expired"].includes(upload.state)
      )
        throw new QueueConflictError("Original upload identity or outcome is unconfirmed");
      if (upload.state !== "expired") {
        const result = db
          .prepare(
            "UPDATE input_uploads SET state='expired',reserved_bytes=0,reserved_slots=0,updated_at=? WHERE transfer_id=? AND state=?",
          )
          .run(now(), upload.transferId, upload.state);
        if (Number(result.changes) !== 1) throw new QueueConflictError("Original upload changed");
      }
      return { status: "sealed" as const };
    });
  }

  /** Bounded housekeeping changes admission state only; it never deletes original bytes/history. */
  expire(): number {
    return this.owner.transaction((db) => {
      const expiredAt = now();
      const rows = db
        .prepare(
          "SELECT transfer_id,session_id FROM input_uploads WHERE state IN ('uploading','complete') AND updated_at<=? ORDER BY updated_at,transfer_id LIMIT 64",
        )
        .all(expiredAt - SESSION_INPUT_TIMEOUT_MS / 1000);
      for (const row of rows) {
        if (typeof row.session_id !== "string" || typeof row.transfer_id !== "string")
          throw new Error("Original expired upload identity is invalid");
        const original = this.#read(db, row.session_id, row.transfer_id);
        if (original === undefined) throw new Error("Original expired upload is unavailable");
        db.prepare(
          "UPDATE input_uploads SET state='expired',reserved_bytes=0,reserved_slots=0,updated_at=? WHERE transfer_id=?",
        ).run(expiredAt, original.transferId);
      }
      return rows.length;
    });
  }
}
