import { createHash, randomUUID } from "node:crypto";

import type { SessionQueueDatabase } from "./session-queue-database.js";
import { SessionQueueJournal, QueueConflictError } from "./session-queue-journal.js";
import type { QueuedInputSnapshot } from "./session-queue-protocol.js";

/** Preserve confirmed facts while removing permission to resume an old execution implicitly. */
function recoveredSnapshot(original: QueuedInputSnapshot): QueuedInputSnapshot | undefined {
  const snapshot = { ...original };
  const terminal = ["completed", "failed", "cancelled"].includes(original.taskOutcome);
  // A steer owns adoption resources, not another Task. Its target Task remains independently owned.
  if (
    original.mode === "steer" &&
    original.delivery === "accepted" &&
    original.adoption === "adopted" &&
    original.taskOutcome === "none" &&
    original.physicalState === "settled"
  )
    return undefined;
  if (["prepared", "historySaved", "viewAdopted", "unknown"].includes(original.adoption)) {
    snapshot.delivery = "unknown";
    snapshot.physicalState = "unknown";
    if (!terminal) snapshot.taskOutcome = original.mode === "steer" ? "none" : "unknown";
    // Keep the original adoption watermark: neither replay nor infer another history/view write.
    snapshot.reason = "Cold recovery requires original history and model adoption confirmation";
  } else if (terminal) {
    // Persisted settled remains a historical fact, not a replacement for the host's resource scan.
    if (original.physicalState === "settled") return undefined;
    snapshot.physicalState = "unknown";
    if (["queued", "paused", "waitingForStop", "dispatching"].includes(original.delivery))
      snapshot.delivery = "unknown";
    snapshot.reason = "Original task outcome is recorded; cold physical completion is unconfirmed";
  } else if (original.delivery === "withdrawn" || original.adoption === "unconsumed") {
    return undefined;
  } else if (original.delivery === "accepted") {
    snapshot.taskOutcome = "unknown";
    snapshot.physicalState = "unknown";
    snapshot.reason =
      "Original task receipt is retained; cold execution and resources are unconfirmed";
  } else if (
    ["dispatching", "unknown"].includes(original.delivery) ||
    original.taskOutcome !== "none" ||
    original.physicalState !== "none" ||
    original.receipt !== undefined ||
    original.adoption === "adopted"
  ) {
    snapshot.delivery = "unknown";
    snapshot.taskOutcome = "unknown";
    snapshot.physicalState = "unknown";
    snapshot.reason = "Original dispatch provenance and physical outcome require confirmation";
  } else {
    snapshot.delivery = "paused";
    snapshot.reason =
      "Paused after daemon restart; explicit current session authorization is required";
  }
  if (JSON.stringify(snapshot) === JSON.stringify(original)) return undefined;
  return { ...snapshot, updatedAt: Math.floor(Date.now() / 1000) };
}

/**
 * Cold-start persistence only. The host excludes admission/dispatch until this scan completes.
 * No Task lookup can establish an association until the original full submission provenance is
 * persisted by dispatch. This module never recreates a Task, lease, approval, cancel or model call.
 */
export class SessionQueueRecovery {
  readonly #journal: SessionQueueJournal;
  #after = 0;
  #through: number | undefined;

  constructor(private readonly owner: SessionQueueDatabase) {
    this.#journal = new SessionQueueJournal(owner);
  }

  advance(limit = 20): { scanned: number; changed: number; done: boolean } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)
      throw new Error("Cold queue recovery page size must be between 1 and 20");
    const db = this.owner.database;
    if (this.#through === undefined) {
      const last = db.prepare("SELECT COALESCE(MAX(rowid),0) AS last FROM queue_items").get()?.last;
      if (typeof last !== "number" || !Number.isSafeInteger(last) || last < 0)
        throw new Error("Original queue recovery boundary is invalid");
      const first = db.prepare("SELECT MIN(rowid) AS first FROM queue_items").get()?.first;
      if (
        first !== null &&
        (typeof first !== "number" || !Number.isSafeInteger(first) || first < 1)
      )
        throw new Error("Original queue recovery position is invalid");
      this.#through = last;
    }
    if (this.#after === this.#through) return { scanned: 0, changed: 0, done: true };
    const rows = db
      .prepare(
        "SELECT rowid AS queue_rowid,session_id,input_id FROM queue_items WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?",
      )
      .all(this.#after, this.#through, limit);
    if (rows.length === 0) throw new Error("Original queue recovery boundary disappeared");
    let changed = 0;
    for (const row of rows) {
      if (
        typeof row.queue_rowid !== "number" ||
        !Number.isSafeInteger(row.queue_rowid) ||
        row.queue_rowid <= this.#after ||
        row.queue_rowid > this.#through ||
        typeof row.session_id !== "string" ||
        typeof row.input_id !== "string"
      )
        throw new Error("Original queue recovery identity is invalid");
      const previous = this.#journal.current(row.session_id, row.input_id);
      if (previous === undefined) throw new Error("Original queue recovery input disappeared");
      const snapshot = recoveredSnapshot(previous.snapshot);
      if (snapshot !== undefined) {
        const queueVersion = this.#journal.version(row.session_id);
        this.#journal.write(
          {
            sessionId: row.session_id,
            inputId: row.input_id,
            operationId: randomUUID(),
            expectedRevision: previous.snapshot.revision,
            expectedQueueVersion: queueVersion,
            fingerprint: createHash("sha256")
              .update(JSON.stringify(["cold-recovery-v1", queueVersion, previous, snapshot]))
              .digest("hex"),
            recordedAt: snapshot.updatedAt,
            kind: "recover",
          },
          () => {
            const current = this.#journal.current(snapshot.sessionId, snapshot.inputId);
            if (JSON.stringify(current) !== JSON.stringify(previous))
              throw new QueueConflictError("Original queue input changed during cold recovery");
            return [{ ...previous, snapshot }];
          },
        );
        changed++;
      }
      // A thrown or unconfirmed write leaves this row pending on the same original owner.
      this.#after = row.queue_rowid;
    }
    return { scanned: rows.length, changed, done: this.#after === this.#through };
  }
}
