import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { constrainPermissionMode } from "@codant/core/ant";

import type { SessionQueueDatabase } from "./session-queue-database.js";
import {
  SessionQueueJournal,
  QueueConflictError,
  assertQueueOrderKnown,
} from "./session-queue-journal.js";
import type { QueueMutationReceipt, QueueProjection } from "./session-queue-journal.js";
import {
  queuedInputSnapshotSchema,
  sessionInputPauseParamsSchema,
  sessionInputResumeParamsSchema,
  sessionInputWithdrawParamsSchema,
  sessionInputMoveParamsSchema,
} from "./session-queue-protocol.js";
import type { QueuedInputSnapshot } from "./session-queue-protocol.js";

const schemas = {
  pause: sessionInputPauseParamsSchema,
  resume: sessionInputResumeParamsSchema,
  withdraw: sessionInputWithdrawParamsSchema,
  move: sessionInputMoveParamsSchema,
};

/** Persistence only. The interactive host owns authorization and freezes its matching live node. */
export class SessionQueueManagement {
  readonly journal: SessionQueueJournal;

  constructor(owner: SessionQueueDatabase) {
    this.journal = new SessionQueueJournal(owner);
  }

  manage(
    sessionId: string,
    kind: keyof typeof schemas,
    params: unknown,
    permissionCeiling: QueuedInputSnapshot["permissionCeiling"],
  ): QueueMutationReceipt {
    const input = schemas[kind].parse(params);
    if (input.sessionId !== sessionId)
      throw new QueueConflictError("Input belongs to another session");
    queuedInputSnapshotSchema.shape.permissionCeiling.parse(permissionCeiling);
    return this.journal.write(
      {
        sessionId,
        inputId: input.inputId,
        operationId: input.operationId,
        expectedQueueVersion: input.expectedQueueVersion,
        expectedRevision: input.expectedRevision,
        fingerprint: createHash("sha256")
          .update(JSON.stringify([kind, input]))
          .digest("hex"),
        recordedAt: Math.floor(Date.now() / 1000),
        kind,
      },
      (db) => {
        if (
          db.prepare("SELECT 1 FROM input_uploads WHERE transfer_id=?").get(input.operationId) !==
          undefined
        )
          throw new QueueConflictError("Operation identity already belongs to an original upload");
        const previous = this.journal.current(sessionId, input.inputId);
        if (previous === undefined) throw new QueueConflictError("Original input is unavailable");
        this.#editable(previous);
        const snapshot = { ...previous.snapshot, updatedAt: Math.floor(Date.now() / 1000) };
        if (kind === "move")
          return this.#move(
            db,
            previous,
            (input as z.infer<typeof sessionInputMoveParamsSchema>).beforeInputId,
          );
        if (kind === "withdraw") {
          snapshot.delivery = "withdrawn";
          if (snapshot.mode === "steer") snapshot.adoption = "unconsumed";
          delete snapshot.reason;
          return [{ ...previous, snapshot, reservedBytes: 0, reservedSlots: 0 }];
        }
        if (kind === "pause") {
          snapshot.delivery = "paused";
          snapshot.reason = "Paused by the user";
          return [{ ...previous, snapshot }];
        }
        // The selected schema already validated this branch; the map loses that TS correlation.
        const resume = input as z.infer<typeof sessionInputResumeParamsSchema>;
        if (resume.action === "resume" && previous.snapshot.delivery !== "paused")
          throw new QueueConflictError("Only a paused input can be resumed");
        if (resume.action === "requeue" && previous.snapshot.mode !== "interrupt-send")
          throw new QueueConflictError(
            "Only an unstarted interrupt input can be changed to an ordinary queue input",
          );
        let position = previous.position;
        if (resume.action === "requeue") {
          const last = db
            .prepare("SELECT MAX(position) AS position FROM queue_items WHERE session_id=?")
            .get(sessionId)?.position;
          if (typeof last !== "number" || !Number.isSafeInteger(last) || last < 0)
            throw new Error("Original queue position is invalid");
          position = last + 1;
        }
        if (snapshot.mode !== "steer")
          assertQueueOrderKnown(db, sessionId, 0, position, input.inputId);
        snapshot.revision += 1;
        snapshot.submissionId = resume.action === "requeue" ? resume.submissionId : randomUUID();
        snapshot.permissionCeiling = constrainPermissionMode(
          permissionCeiling,
          previous.snapshot.permissionCeiling,
        );
        snapshot.delivery = snapshot.mode === "interrupt-send" ? "waitingForStop" : "queued";
        delete snapshot.reason;
        if (resume.action === "requeue") {
          snapshot.mode = "queue";
          snapshot.delivery = "queued";
          snapshot.adoption = "none";
          delete snapshot.target;
        }
        const value = queuedInputSnapshotSchema.parse(snapshot);
        this.#revision(db, previous.snapshot, value);
        return [{ ...previous, snapshot: value, position }];
      },
    );
  }

  #editable(item: QueueProjection): void {
    const snapshot = item.snapshot;
    if (
      item.reservedSlots !== 1 ||
      !["queued", "paused", "waitingForStop"].includes(snapshot.delivery) ||
      snapshot.taskOutcome !== "none" ||
      snapshot.physicalState !== "none" ||
      !["none", "pending"].includes(snapshot.adoption)
    )
      throw new QueueConflictError("Original input has started or its outcome is unconfirmed");
  }

  #revision(db: DatabaseSync, previous: QueuedInputSnapshot, next: QueuedInputSnapshot): void {
    const original = db
      .prepare(
        `SELECT r.content_id,c.sha256,c.expected_bytes,c.session_id AS content_session
      FROM input_revisions r JOIN input_content c ON c.content_id=r.content_id
      WHERE r.input_id=? AND r.revision=? AND r.session_id=?`,
      )
      .get(previous.inputId, previous.revision, previous.sessionId);
    if (
      typeof original?.content_id !== "string" ||
      original.content_session !== previous.sessionId ||
      original.sha256 !== previous.contentSha256 ||
      original.expected_bytes !== previous.contentBytes
    )
      throw new Error("Original revision content is unavailable or inconsistent");
    db.prepare("INSERT INTO input_revisions VALUES (?,?,?,?,?,?,?)").run(
      next.inputId,
      next.revision,
      next.sessionId,
      next.submissionId,
      randomUUID(),
      original.content_id,
      JSON.stringify(next),
    );
  }

  #move(db: DatabaseSync, selected: QueueProjection, beforeInputId?: string): QueueProjection[] {
    const input = selected.snapshot;
    if (input.mode === "interrupt-send")
      throw new QueueConflictError(
        "Change the interrupt input to ordinary queue mode before moving it",
      );
    if (beforeInputId === input.inputId)
      throw new QueueConflictError("An input cannot move before itself");
    const rows = db
      .prepare(
        "SELECT input_id FROM queue_items WHERE session_id=? AND reserved_slots=1 ORDER BY position,input_id LIMIT 33",
      )
      .all(input.sessionId);
    if (rows.length > 32) throw new Error("Original queue exceeds its item budget");
    const items = rows.map((row) => {
      if (typeof row.input_id !== "string")
        throw new Error("Original queued input identity is invalid");
      const item = this.journal.current(input.sessionId, row.input_id);
      if (item === undefined) throw new Error("Original queued input is unavailable");
      return item;
    });
    const from = items.findIndex((item) => item.snapshot.inputId === input.inputId);
    if (from < 0) throw new QueueConflictError("Original queued input changed");
    const positions = items.map((item) => item.position);
    if (positions.some((position, index) => position === positions[index - 1]))
      throw new QueueConflictError("Original queued input positions are ambiguous");
    const moved = items.splice(from, 1)[0];
    if (moved === undefined) throw new Error("Original queued input is unavailable");
    const to =
      beforeInputId === undefined
        ? items.length
        : items.findIndex((item) => item.snapshot.inputId === beforeInputId);
    if (to < 0) throw new QueueConflictError("Requested queue position is unavailable");
    const first = Math.min(from, to);
    const last = Math.max(from, to);
    for (const item of items.slice(first, last)) {
      if (item.snapshot.mode === "interrupt-send")
        throw new QueueConflictError("An interrupt input retains its priority barrier");
      this.#editable(item);
    }
    // Inserting directly before a priority item also crosses that item's protected boundary.
    if (items[to]?.snapshot.mode === "interrupt-send")
      throw new QueueConflictError("An interrupt input retains its priority barrier");
    const start = positions[first];
    const end = positions[last];
    if (start === undefined || end === undefined)
      throw new Error("Original position is unavailable");
    if (from !== to) assertQueueOrderKnown(db, input.sessionId, start, end);
    items.splice(to, 0, moved);
    const now = Math.floor(Date.now() / 1000);
    // Leave the positions of retained historical rows in the same order.
    return positions.map((position, index) => {
      const item = items[index];
      if (item === undefined) throw new Error("Original queued input is unavailable");
      return { ...item, position, snapshot: { ...item.snapshot, updatedAt: now } };
    });
  }
}
