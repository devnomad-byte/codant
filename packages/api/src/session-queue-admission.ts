import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { constrainPermissionMode } from "@codant/core/ant";

import type { SessionQueueDatabase } from "./session-queue-database.js";
import { QueueBodyDecoder } from "./session-queue-body-decoder.js";
import type { QueueBodyBudget, QueueBodyLease } from "./session-queue-body-budget.js";
import {
  SessionQueueJournal,
  QueueConflictError,
  assertQueueOrderKnown,
} from "./session-queue-journal.js";
import type { QueueMutationReceipt, QueueProjection } from "./session-queue-journal.js";
import { assertSameQueueOrigin, queueInputOriginSchema } from "./session-queue-facts.js";
import type { QueueInputOrigin } from "./session-queue-facts.js";
import { SessionQueueUploads } from "./session-queue-uploads.js";
import type { QueueUpload } from "./session-queue-uploads.js";
import { queuedInputSnapshotSchema, queueUploadTargetSchema } from "./session-queue-protocol.js";
import type {
  QueuedInputBody,
  QueuedInputSnapshot,
  QueueUploadTarget,
} from "./session-queue-protocol.js";

/** Host-only persistence. Session access, live target control and original root checks precede this. */
export class SessionQueueAdmission {
  readonly journal: SessionQueueJournal;
  readonly uploads: SessionQueueUploads;

  constructor(
    private readonly owner: SessionQueueDatabase,
    private readonly budget: QueueBodyBudget,
  ) {
    this.journal = new SessionQueueJournal(owner);
    this.uploads = new SessionQueueUploads(owner);
  }

  async commitUpload(
    sessionId: string,
    rawTarget: QueueUploadTarget,
    source: QueuedInputSnapshot["source"],
    permissionCeiling: QueuedInputSnapshot["permissionCeiling"],
    sourceOrigin?: QueueInputOrigin,
    onBodyRetention?: (retained: boolean) => void,
    isOriginalRunning?: (previous: QueueProjection) => boolean,
  ): Promise<QueueMutationReceipt> {
    const target = queueUploadTargetSchema.parse(rawTarget);
    const command = target.kind === "submit" ? target.command : target;
    if (command.sessionId !== sessionId)
      throw new QueueConflictError("Input belongs to another session");
    queuedInputSnapshotSchema.shape.source.parse(source);
    queuedInputSnapshotSchema.shape.permissionCeiling.parse(permissionCeiling);
    const origin =
      sourceOrigin === undefined ? undefined : queueInputOriginSchema.parse(sourceOrigin);
    if (origin !== undefined && origin.source.sessionId !== sessionId)
      throw new QueueConflictError("Input source belongs to another session");
    const upload = this.uploads.inspect(sessionId, command.operationId);
    if (JSON.stringify(upload.target) !== JSON.stringify(target))
      throw new QueueConflictError("Input target differs from its original upload");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([target, upload.bytes, upload.sha256]))
      .digest("hex");
    let lease: QueueBodyLease | undefined,
      decoder: QueueBodyDecoder | undefined,
      body: QueuedInputBody | undefined;
    const clear = (): void => {
      decoder?.dispose();
      decoder = undefined;
      body = undefined;
    };
    let receipt: QueueMutationReceipt;
    try {
      receipt = this.journal.write(
        {
          sessionId,
          inputId: command.inputId,
          operationId: command.operationId,
          fingerprint,
          expectedQueueVersion: command.expectedQueueVersion,
          ...(target.kind === "edit" ? { expectedRevision: target.expectedRevision } : {}),
          recordedAt: Math.floor(Date.now() / 1000),
          kind: target.kind === "submit" ? "input" : "edit",
        },
        (db) => {
          if (upload.state !== "complete")
            throw new QueueConflictError("Original upload is not complete");
          if (target.kind === "edit" && origin !== undefined)
            assertSameQueueOrigin(this.journal.origin(sessionId, command.inputId), origin);
          lease = this.budget.acquire(upload.bytes);
          onBodyRetention?.(true);
          decoder = new QueueBodyDecoder(upload.bytes, upload.sha256);
          let offset = 0,
            chunks = 0;
          for (const row of db
            .prepare(
              "SELECT byte_offset,data FROM input_chunks WHERE content_id=? ORDER BY byte_offset",
            )
            .iterate(upload.contentId)) {
            if (++chunks > 4096 || row.byte_offset !== offset || !(row.data instanceof Uint8Array))
              throw new Error("Original input chunks are inconsistent");
            decoder.push(row.data);
            offset += row.data.byteLength;
          }
          body = decoder.finish();
          const projections = this.#projections(
            db,
            target,
            upload,
            body,
            source,
            permissionCeiling,
            isOriginalRunning,
          );
          const current = projections.find((value) => value.snapshot.inputId === command.inputId);
          if (current === undefined) throw new Error("Original input projection is missing");
          if (target.kind === "submit") {
            if (origin !== undefined) current.origin = origin;
            if (origin?.source.entity === undefined) {
              current.snapshot.delivery = "paused";
              current.snapshot.reason =
                "Original workspace entity is unconfirmed; input remains paused";
            }
          }
          this.uploads.consume(db, sessionId, upload.transferId, target);
          const snapshot = current.snapshot;
          db.prepare("INSERT INTO input_revisions VALUES (?,?,?,?,?,?,?)").run(
            snapshot.inputId,
            snapshot.revision,
            sessionId,
            snapshot.submissionId,
            randomUUID(),
            upload.contentId,
            JSON.stringify(snapshot),
          );
          return projections;
        },
      );
    } catch (error) {
      if (lease !== undefined) {
        const physicalDone =
          this.owner.status === "ready" ? Promise.resolve() : Promise.reject(error);
        try {
          await lease.releaseAfter(physicalDone, clear);
          if (lease.state === "released") onBodyRetention?.(false);
        } catch (releaseError) {
          if (releaseError !== error)
            throw new AggregateError(
              [error, releaseError],
              "Input outcome or body release remains unconfirmed",
            );
        }
      } else clear();
      throw error;
    }
    if (lease !== undefined) {
      await lease.releaseAfter(Promise.resolve(), clear);
      if (lease.state === "released") onBodyRetention?.(false);
    }
    return receipt;
  }

  #projections(
    db: DatabaseSync,
    target: QueueUploadTarget,
    upload: QueueUpload,
    body: QueuedInputBody,
    source: QueuedInputSnapshot["source"],
    permissionCeiling: QueuedInputSnapshot["permissionCeiling"],
    isOriginalRunning?: (previous: QueueProjection) => boolean,
  ): QueueProjection[] {
    const command = target.kind === "submit" ? target.command : target;
    const mode =
      target.kind === "submit"
        ? target.command.mode
        : this.journal.current(command.sessionId, command.inputId)?.snapshot.mode;
    if (
      mode === "steer" &&
      ((body.intent ?? "message") !== "message" || body.operation !== undefined)
    )
      throw new QueueConflictError(
        "Guidance supplements the original Task; parallel submission and session initialization require a new input",
      );
    const now = Math.floor(Date.now() / 1000);
    const summary = {
      contentSha256: upload.sha256,
      contentBytes: upload.bytes,
      textBytes: Buffer.byteLength(body.text, "utf8"),
      imageCount: body.images?.length ?? 0,
      fileCount: body.files?.length ?? 0,
      // A sliced V8 string can retain the full body. Copy only this bounded UTF-16 preview.
      preview: Buffer.from(body.text.slice(0, 200), "utf16le")
        .toString("utf16le")
        .replace(/\s/gu, " "),
      updatedAt: now,
    };
    const ceiling = constrainPermissionMode(permissionCeiling, body.permissionCeiling);
    if (target.kind === "edit") {
      const previous = this.journal.current(command.sessionId, command.inputId);
      if (
        previous === undefined ||
        previous.snapshot.revision !== target.expectedRevision ||
        !["queued", "paused", "waitingForStop"].includes(previous.snapshot.delivery) ||
        previous.snapshot.taskOutcome !== "none" ||
        previous.snapshot.physicalState !== "none" ||
        !["none", "pending"].includes(previous.snapshot.adoption)
      )
        throw new QueueConflictError("Original input is no longer editable");
      const snapshot = queuedInputSnapshotSchema.parse({
        ...previous.snapshot,
        ...summary,
        revision: target.expectedRevision + 1,
        submissionId: target.submissionId,
        permissionCeiling: constrainPermissionMode(ceiling, previous.snapshot.permissionCeiling),
      });
      return [{ ...previous, snapshot, reservedBytes: upload.bytes, reservedSlots: 1 }];
    }
    const input = target.command;
    const pending: QueueProjection[] = [];
    let running: QueueProjection | undefined;
    let position = 0;
    if (input.mode === "interrupt-send") {
      assertQueueOrderKnown(db, input.sessionId, 0, Number.MAX_SAFE_INTEGER);
      const rows = db
        .prepare(
          "SELECT input_id FROM queue_items WHERE session_id=? AND reserved_slots=1 ORDER BY position,input_id LIMIT 33",
        )
        .all(input.sessionId);
      if (rows.length > 32) throw new Error("Original queue exceeds its item budget");
      for (const row of rows) {
        if (typeof row.input_id !== "string")
          throw new Error("Original queued input identity is invalid");
        const previous = this.journal.current(input.sessionId, row.input_id);
        if (previous === undefined) throw new Error("Original queued input is unavailable");
        if (
          previous.snapshot.delivery === "accepted" &&
          previous.snapshot.physicalState === "pending" &&
          ["pending", "running"].includes(previous.snapshot.taskOutcome) &&
          isOriginalRunning?.(previous) === true
        ) {
          if (running !== undefined || pending.length !== 0)
            throw new QueueConflictError("Original running input is not the unique queue head");
          running = previous;
          continue;
        }
        if (previous.snapshot.mode === "interrupt-send")
          throw new QueueConflictError("An earlier interrupt input must be resolved first");
        if (
          ["dispatching", "unknown"].includes(previous.snapshot.delivery) ||
          ["pending", "unknown"].includes(previous.snapshot.physicalState)
        )
          throw new QueueConflictError("An earlier input has an unconfirmed execution outcome");
        pending.push(previous);
      }
      if (running !== undefined) position = running.position + 1;
      if (!Number.isSafeInteger(position + pending.length))
        throw new QueueConflictError("Original queue position cannot be extended");
    } else {
      const last = db
        .prepare("SELECT MAX(position) AS position FROM queue_items WHERE session_id=?")
        .get(input.sessionId)?.position;
      if (last !== null && last !== undefined) {
        if (typeof last !== "number" || !Number.isSafeInteger(last) || last < 0)
          throw new Error("Original queue position is invalid");
        position = last + 1;
      }
    }
    const snapshot = queuedInputSnapshotSchema.parse({
      ...summary,
      sessionId: input.sessionId,
      inputId: input.inputId,
      revision: 1,
      submissionId: input.submissionId,
      mode: input.mode,
      source,
      delivery: input.mode === "interrupt-send" ? "waitingForStop" : "queued",
      taskOutcome: "none",
      physicalState: "none",
      adoption: input.mode === "steer" ? "pending" : "none",
      ...(input.mode === "queue" ? {} : { target: input.target }),
      permissionCeiling: ceiling,
      createdAt: now,
    });
    return [
      { snapshot, position, reservedBytes: upload.bytes, reservedSlots: 1 },
      ...pending.map((previous, index) => ({ ...previous, position: position + index + 1 })),
    ];
  }
}
