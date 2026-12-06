import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { PheromoneBus, TaskPublicView } from "@codant/core/bus";

import type { SessionQueueDatabase } from "./session-queue-database.js";
import {
  assertQueueFactWrite,
  QueueFactReadError,
  queueProjectionSchema,
  readQueueFact,
} from "./session-queue-facts.js";
import type { QueueDispatchFact, QueueInputOrigin } from "./session-queue-facts.js";
import {
  INPUT_QUEUE_DAEMON_BYTES,
  INPUT_QUEUE_SESSION_BYTES,
  INPUT_QUEUE_SESSION_ITEMS,
  INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE,
  queuedInputSnapshotSchema,
  sessionQueueMutationResponseSchema,
} from "./session-queue-protocol.js";
import type { QueuedInputSnapshot } from "./session-queue-protocol.js";

const operationSchema = z.strictObject({
  sessionId: queuedInputSnapshotSchema.shape.sessionId,
  inputId: queuedInputSnapshotSchema.shape.inputId,
  operationId: sessionQueueMutationResponseSchema.shape.operationId,
  fingerprint: queuedInputSnapshotSchema.shape.contentSha256,
  expectedQueueVersion: z.int().min(0),
  expectedRevision: z.int().min(1).optional(),
  recordedAt: z.int().min(0),
  kind: z.enum([
    "input",
    "edit",
    "withdraw",
    "pause",
    "resume",
    "move",
    "dispatching",
    "accepted",
    "settled",
    "adoption",
    "recover",
  ]),
});
export type QueueJournalOperation = z.infer<typeof operationSchema>;
export type QueueProjection = z.infer<typeof queueProjectionSchema>;
export type QueueMutationReceipt = z.infer<typeof sessionQueueMutationResponseSchema>;

export class QueueConflictError extends Error {}
export class QueueCapacityError extends Error {}
export class QueueOrderUnconfirmedError extends QueueConflictError {
  constructor() {
    super(INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE);
  }
}

/** Check the persisted range inside the caller's queue transaction, including unreserved entries. */
export function assertQueueOrderKnown(
  db: DatabaseSync,
  sessionId: string,
  start: number,
  end: number,
  beforeInputId?: string,
): void {
  const unknown = db
    .prepare(
      `SELECT 1 FROM queue_items WHERE session_id=? AND position>=? AND
      (position<? OR (position=? AND (? IS NULL OR input_id<?))) AND (
        json_extract(snapshot_json,'$.delivery')='unknown' OR
        json_extract(snapshot_json,'$.taskOutcome')='unknown' OR
        json_extract(snapshot_json,'$.physicalState')='unknown' OR
        json_extract(snapshot_json,'$.adoption')='unknown'
      ) LIMIT 1`,
    )
    .get(sessionId, start, end, end, beforeInputId ?? null, beforeInputId ?? null);
  if (unknown !== undefined) throw new QueueOrderUnconfirmedError();
}

/** One append and its complete projection changes commit together on the original connection. */
export class SessionQueueJournal {
  #failure: Error | undefined;

  constructor(private readonly owner: SessionQueueDatabase) {}

  #database(): DatabaseSync {
    if (this.#failure !== undefined) throw this.#failure;
    return this.owner.database;
  }

  #corrupt(): never {
    this.#failure ??= new Error(
      "Original queue records are invalid; no automatic repair was attempted",
    );
    throw this.#failure;
  }

  #integer(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      return this.#corrupt();
    return value;
  }

  #snapshot(value: unknown): QueuedInputSnapshot {
    try {
      if (typeof value !== "string") return this.#corrupt();
      return queuedInputSnapshotSchema.parse(JSON.parse(value));
    } catch {
      return this.#corrupt();
    }
  }

  #receipt(value: unknown): QueueMutationReceipt {
    try {
      if (typeof value !== "string") return this.#corrupt();
      return sessionQueueMutationResponseSchema.parse(JSON.parse(value));
    } catch {
      return this.#corrupt();
    }
  }

  version(sessionId: string): number {
    const row = this.#database()
      .prepare("SELECT queue_version FROM queue_sessions WHERE session_id=?")
      .get(sessionId);
    return row === undefined ? 0 : this.#integer(row.queue_version);
  }

  operation(sessionId: string, operationId: string): QueueMutationReceipt | undefined {
    const row = this.#database()
      .prepare("SELECT receipt_json FROM input_events WHERE session_id=? AND operation_id=?")
      .get(sessionId, operationId);
    if (row === undefined) return undefined;
    const receipt = this.#receipt(row.receipt_json);
    if (receipt.operationId !== operationId || receipt.input.sessionId !== sessionId)
      return this.#corrupt();
    return receipt;
  }

  /** Host proof only: global identity, through this journal's original fail-closed owner. */
  hasOperation(operationId: string): boolean {
    try {
      return (
        this.#database()
          .prepare("SELECT 1 FROM input_events WHERE operation_id=?")
          .get(operationId) !== undefined
      );
    } catch (error) {
      this.#failure ??=
        error instanceof Error
          ? error
          : new Error("Original operation read failed", { cause: error });
      throw this.#failure;
    }
  }

  #fact(sessionId: string, inputId: string, revision?: number): QueueProjection | undefined {
    try {
      return readQueueFact(this.#database(), sessionId, inputId, revision);
    } catch (error) {
      if (error instanceof QueueFactReadError) return this.#corrupt();
      throw error;
    }
  }

  origin(sessionId: string, inputId: string): QueueInputOrigin | undefined {
    return this.#fact(sessionId, inputId)?.origin;
  }

  dispatch(sessionId: string, inputId: string, revision: number): QueueDispatchFact | undefined {
    return this.#fact(sessionId, inputId, revision)?.dispatch;
  }

  /** Exact original core lookup only; absence of provenance is not proof of an absent Task. */
  findTask(
    sessionId: string,
    inputId: string,
    revision: number,
    bus: Pick<PheromoneBus, "findSessionSubmission">,
  ): TaskPublicView | undefined {
    const dispatch = this.dispatch(sessionId, inputId, revision);
    if (dispatch === undefined)
      throw new QueueConflictError(
        "Original dispatch provenance is unavailable; task is unconfirmed",
      );
    return bus.findSessionSubmission(dispatch.submission);
  }

  current(sessionId: string, inputId: string): QueueProjection | undefined {
    const row = this.#database()
      .prepare(
        "SELECT revision,position,reserved_bytes,reserved_slots,snapshot_json FROM queue_items WHERE session_id=? AND input_id=?",
      )
      .get(sessionId, inputId);
    if (row === undefined) return undefined;
    const parsed = queueProjectionSchema.safeParse({
      snapshot: this.#snapshot(row.snapshot_json),
      position: row.position,
      reservedBytes: row.reserved_bytes,
      reservedSlots: row.reserved_slots,
    });
    if (
      !parsed.success ||
      parsed.data.snapshot.sessionId !== sessionId ||
      parsed.data.snapshot.inputId !== inputId ||
      parsed.data.snapshot.revision !== row.revision
    )
      return this.#corrupt();
    return parsed.data;
  }

  metadata(sessionId: string, inputId: string, revision?: number): QueuedInputSnapshot | undefined {
    const current = this.current(sessionId, inputId);
    if (current === undefined || revision === undefined || revision === current.snapshot.revision)
      return current?.snapshot;
    const row = this.#database()
      .prepare(
        "SELECT origin_json FROM input_revisions WHERE session_id=? AND input_id=? AND revision=?",
      )
      .get(sessionId, inputId, revision);
    if (row === undefined) return undefined;
    const snapshot = this.#snapshot(row.origin_json);
    if (
      snapshot.sessionId !== sessionId ||
      snapshot.inputId !== inputId ||
      snapshot.revision !== revision
    )
      return this.#corrupt();
    return snapshot;
  }

  list(
    sessionId: string,
    limit = 20,
    cursor?: string,
  ): { queueVersion: number; data: QueuedInputSnapshot[]; nextCursor?: string } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)
      throw new Error("Invalid queue page size");
    const queueVersion = this.version(sessionId);
    let afterPosition = -1,
      afterId = "";
    if (cursor !== undefined) {
      try {
        if (cursor.length > 2048) throw new Error("Invalid queue cursor");
        const parsed = z
          .tuple([
            z.string(),
            z.int().min(0),
            z.int().min(0),
            queuedInputSnapshotSchema.shape.inputId,
          ])
          .parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
        if (parsed[0] !== sessionId || parsed[1] !== queueVersion)
          throw new Error("Queue cursor belongs to a different snapshot");
        [, , afterPosition, afterId] = parsed;
      } catch {
        throw new QueueConflictError("Queue page changed; refresh the authoritative snapshot");
      }
    }
    const rows = this.#database()
      .prepare(
        "SELECT position,input_id,snapshot_json FROM queue_items WHERE session_id=? AND (position>? OR (position=? AND input_id>?)) ORDER BY position,input_id LIMIT ?",
      )
      .all(sessionId, afterPosition, afterPosition, afterId, limit + 1);
    const data = rows.slice(0, limit).map((row) => {
      const snapshot = this.#snapshot(row.snapshot_json);
      if (snapshot.sessionId !== sessionId || snapshot.inputId !== row.input_id)
        return this.#corrupt();
      this.#integer(row.position);
      return snapshot;
    });
    const last = rows[limit - 1];
    return {
      queueVersion,
      data,
      ...(rows.length > limit && last !== undefined
        ? {
            nextCursor: Buffer.from(
              JSON.stringify([sessionId, queueVersion, last.position, last.input_id]),
            ).toString("base64url"),
          }
        : {}),
    };
  }

  /** The callback is synchronous and may only perform transaction-local content/revision work. */
  write(
    operation: QueueJournalOperation,
    changes: (db: DatabaseSync) => readonly QueueProjection[],
  ): QueueMutationReceipt {
    const op = operationSchema.parse(operation);
    this.#database();
    let changed = false;
    const receipt = this.owner.transaction((db) => {
      const prior = db
        .prepare(
          "SELECT session_id,fingerprint,receipt_json FROM input_events WHERE operation_id=?",
        )
        .get(op.operationId);
      if (prior !== undefined) {
        if (prior.session_id !== op.sessionId || prior.fingerprint !== op.fingerprint)
          throw new QueueConflictError("Operation identity already belongs to different input");
        const receipt = this.#receipt(prior.receipt_json);
        if (receipt.input.sessionId !== op.sessionId || receipt.operationId !== op.operationId)
          return this.#corrupt();
        if (receipt.input.inputId !== op.inputId)
          throw new QueueConflictError("Operation identity already belongs to different input");
        return receipt;
      }
      const previousVersion = this.version(op.sessionId);
      if (previousVersion !== op.expectedQueueVersion)
        throw new QueueConflictError("Queue version changed");
      const current = this.current(op.sessionId, op.inputId);
      if (
        op.kind === "input"
          ? current !== undefined || op.expectedRevision !== undefined
          : current === undefined || current.snapshot.revision !== op.expectedRevision
      )
        throw new QueueConflictError("Original input revision changed");
      const queueVersion = this.#integer(previousVersion + 1);
      const seq = this.#integer(
        this.#integer(
          db.prepare("SELECT last_seq FROM queue_meta WHERE singleton=1").get()?.last_seq,
        ) + 1,
      );
      const projections = z
        .array(queueProjectionSchema)
        .min(1)
        .max(INPUT_QUEUE_SESSION_ITEMS + 1)
        .parse(changes(db));
      try {
        assertQueueFactWrite(db, op, projections);
      } catch (error) {
        if (error instanceof QueueFactReadError) return this.#corrupt();
        throw error;
      }
      const identities = new Set<string>();
      for (const projection of projections) {
        const snapshot = projection.snapshot;
        if (snapshot.sessionId !== op.sessionId || identities.has(snapshot.inputId))
          throw new Error("Queue projection scope is invalid");
        identities.add(snapshot.inputId);
        const revision = db
          .prepare(
            `SELECT r.session_id,r.submission_id,c.session_id AS content_session,c.sha256,c.expected_bytes
          FROM input_revisions r JOIN input_content c ON c.content_id=r.content_id WHERE r.input_id=? AND r.revision=?`,
          )
          .get(snapshot.inputId, snapshot.revision);
        if (
          revision === undefined ||
          revision.session_id !== op.sessionId ||
          revision.content_session !== op.sessionId ||
          revision.submission_id !== snapshot.submissionId ||
          revision.sha256 !== snapshot.contentSha256 ||
          revision.expected_bytes !== snapshot.contentBytes
        )
          throw new QueueConflictError("Input revision or content belongs to different input");
        const original = db
          .prepare("SELECT session_id,revision FROM queue_items WHERE input_id=?")
          .get(snapshot.inputId);
        if (
          original !== undefined &&
          (original.session_id !== op.sessionId ||
            this.#integer(original.revision) > snapshot.revision)
        )
          throw new QueueConflictError("Original input identity or revision changed");
        db.prepare(
          `INSERT INTO queue_items (input_id,revision,session_id,position,reserved_bytes,reserved_slots,snapshot_json) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(input_id) DO UPDATE SET revision=excluded.revision,position=excluded.position,reserved_bytes=excluded.reserved_bytes,reserved_slots=excluded.reserved_slots,snapshot_json=excluded.snapshot_json`,
        ).run(
          snapshot.inputId,
          snapshot.revision,
          snapshot.sessionId,
          projection.position,
          projection.reservedBytes,
          projection.reservedSlots,
          JSON.stringify(snapshot),
        );
      }
      assertQueueCapacity(db, op.sessionId);
      const selected = projections.find((item) => item.snapshot.inputId === op.inputId);
      if (selected === undefined)
        throw new Error("Original operation input is missing from its event");
      const receipt = sessionQueueMutationResponseSchema.parse({
        queueVersion,
        operationId: op.operationId,
        input: selected.snapshot,
      });
      db.prepare("INSERT INTO input_events VALUES (?,?,?,?,?,?,?,?,?)").run(
        seq,
        op.sessionId,
        op.operationId,
        op.fingerprint,
        op.recordedAt,
        op.kind,
        queueVersion,
        JSON.stringify(receipt),
        JSON.stringify(projections),
      );
      db.prepare(
        "INSERT INTO queue_sessions VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET queue_version=excluded.queue_version",
      ).run(op.sessionId, queueVersion);
      db.prepare("UPDATE queue_meta SET last_seq=? WHERE singleton=1").run(seq);
      changed = true;
      return receipt;
    });
    if (changed)
      this.owner.publishQueueChange({
        sessionId: op.sessionId,
        queueVersion: receipt.queueVersion,
        reason:
          op.kind === "move"
            ? "order"
            : ["input", "edit", "pause", "resume", "withdraw"].includes(op.kind)
              ? "input"
              : "activity",
      });
    return receipt;
  }
}

/** Items and an in-progress edit share one logical slot; their unconfirmed bytes count separately. */
export function assertQueueCapacity(db: DatabaseSync, sessionId: string): void {
  const session = db
    .prepare(
      `SELECT SUM(reserved_bytes) AS bytes,COUNT(DISTINCT CASE WHEN reserved_slots=1 THEN input_id END) AS slots FROM (
      SELECT input_id,reserved_bytes,reserved_slots FROM queue_items WHERE session_id=? UNION ALL
      SELECT input_id,reserved_bytes,reserved_slots FROM input_uploads WHERE session_id=?)`,
    )
    .get(sessionId, sessionId);
  const total = db
    .prepare(
      `SELECT SUM(reserved_bytes) AS bytes FROM (
      SELECT reserved_bytes FROM queue_items UNION ALL SELECT reserved_bytes FROM input_uploads)`,
    )
    .get();
  if (
    z
      .int()
      .min(0)
      .parse(session?.bytes ?? 0) > INPUT_QUEUE_SESSION_BYTES ||
    z
      .int()
      .min(0)
      .parse(session?.slots ?? 0) > INPUT_QUEUE_SESSION_ITEMS ||
    z
      .int()
      .min(0)
      .parse(total?.bytes ?? 0) > INPUT_QUEUE_DAEMON_BYTES
  )
    throw new QueueCapacityError(
      "Queue capacity is full; existing history and drafts were preserved",
    );
}
