import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldQueue } from "node:timers/promises";

import { SessionQueueDatabase } from "./session-queue-database.js";
import { QueueBodyBudget } from "./session-queue-body-budget.js";
import { SessionQueueFrameBudget } from "./session-queue-frame-budget.js";
import { SessionQueueAdmission } from "./session-queue-admission.js";
import { SessionQueueManagement } from "./session-queue-management.js";
import { SessionQueueRecovery } from "./session-queue-recovery.js";
import { QueueConflictError } from "./session-queue-journal.js";

/** One default-daemon storage owner, retained before opening and closed after session resources. */
export class SessionQueueRuntime {
  readonly database: SessionQueueDatabase;
  readonly budget = new QueueBodyBudget();
  readonly frames = new SessionQueueFrameBudget();
  readonly admission: SessionQueueAdmission;
  readonly management: SessionQueueManagement;
  #opening: Promise<void> | undefined;
  #pausing: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #ready = false;
  #stopping = false;
  #failure: Error | undefined;
  readonly #decisions = new Set<string>();

  constructor(dataDirectory?: string) {
    this.database = new SessionQueueDatabase(dataDirectory);
    this.admission = new SessionQueueAdmission(this.database, this.budget);
    this.management = new SessionQueueManagement(this.database);
  }

  get ready(): boolean {
    return this.#ready && !this.#stopping && this.database.status === "ready";
  }

  get failure(): Error | undefined {
    return this.#failure ?? this.database.failure;
  }

  get stopping(): boolean {
    return this.#stopping;
  }

  get physicallyClosed(): boolean {
    return (
      this.database.physicallyClosed && this.budget.owners === 0 && this.frames.reservedBytes === 0
    );
  }

  /** Stored paused history does not keep an otherwise idle daemon running. */
  get hasActiveWork(): boolean {
    return (
      this.budget.owners !== 0 ||
      this.frames.reservedBytes !== 0 ||
      this.database.status === "unknown"
    );
  }

  open(): Promise<void> {
    if (this.#stopping) return Promise.reject(new Error("Input queue owner is stopping"));
    this.#opening ??= this.#open().catch((cause: unknown) => {
      this.#failure = new Error("Input queue startup is unavailable; original data was preserved", {
        cause,
      });
      throw this.#failure;
    });
    return this.#opening;
  }

  async #open(): Promise<void> {
    await this.database.open();
    const recovery = new SessionQueueRecovery(this.database);
    for (;;) {
      if (this.#stopping) throw new Error("Input queue stopped during recovery");
      if (recovery.advance().done) break;
      await yieldQueue();
    }
    this.#ready = true;
  }

  assertAccepting(): void {
    if (!this.ready) throw new QueueConflictError("Input queue admission is unavailable");
  }

  /** One synchronous host decision owns admission until its original async mutation returns. */
  beginDecision(sessionId: string): () => void {
    this.assertAccepting();
    if (this.#decisions.has(sessionId))
      throw new QueueConflictError("Original session input decision is still pending");
    this.#decisions.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#decisions.delete(sessionId);
    };
  }

  /** Synchronous injection into the actual SessionManager, including cold items with no RAM node. */
  readonly assertLegacySessionInput = (sessionId: string): void => {
    this.assertAccepting();
    if (this.#decisions.has(sessionId))
      throw new QueueConflictError("Original session input decision is still pending");
    if (
      this.database.database
        .prepare(
          `SELECT 1 FROM queue_items WHERE session_id=? AND NOT (
            reserved_slots=0 AND json_extract(snapshot_json,'$.mode')='steer' AND
            json_extract(snapshot_json,'$.adoption')='unconsumed' AND
            json_extract(snapshot_json,'$.taskOutcome')='none' AND
            json_extract(snapshot_json,'$.physicalState')='settled'
          ) AND (
            reserved_slots=1 OR
            json_extract(snapshot_json,'$.delivery') IN ('queued','paused','waitingForStop','dispatching','unknown') OR
            json_extract(snapshot_json,'$.taskOutcome') IN ('pending','running','unknown') OR
            json_extract(snapshot_json,'$.physicalState') IN ('pending','unknown') OR
            json_extract(snapshot_json,'$.adoption') IN ('pending','prepared','historySaved','viewAdopted','unknown')
          ) LIMIT 1`,
        )
        .get(sessionId) !== undefined
    )
      throw new QueueConflictError(
        "会话有已保存的待发或未确认输入，请在输入队列中继续；原消息已保留。",
      );
  };

  /** Revoke new requests synchronously; session shutdown retires the original RAM nodes. */
  stop(): void {
    this.#stopping = true;
    this.#ready = false;
    if (this.#pausing === undefined) {
      const original = this.#pausePending();
      this.#pausing = original;
      void original.catch(() => {
        // Only a confirmed live connection permits a later explicit stop/close to retry this scan.
        if (this.#pausing === original && this.database.status === "ready")
          this.#pausing = undefined;
      });
    }
  }

  async #pausePending(): Promise<void> {
    try {
      await this.#opening;
    } catch {
      // Failed startup is reported by open; close still owns the original partial database.
      return;
    }
    if (this.database.status !== "ready") return;
    const db = this.database.database;
    const journal = this.admission.journal;
    let after = 0;
    for (;;) {
      const rows = db
        .prepare(
          "SELECT rowid AS position,session_id,input_id FROM queue_items WHERE rowid>? AND reserved_slots=1 ORDER BY rowid LIMIT 20",
        )
        .all(after);
      if (rows.length === 0) return;
      for (const row of rows) {
        if (
          typeof row.position !== "number" ||
          !Number.isSafeInteger(row.position) ||
          row.position <= after ||
          typeof row.session_id !== "string" ||
          typeof row.input_id !== "string"
        )
          throw new Error("Original input shutdown position is invalid");
        const previous = journal.current(row.session_id, row.input_id);
        if (previous === undefined) throw new Error("Original input disappeared during shutdown");
        const input = previous.snapshot;
        if (
          ["queued", "waitingForStop"].includes(input.delivery) &&
          input.taskOutcome === "none" &&
          input.physicalState === "none" &&
          input.receipt === undefined &&
          ["none", "pending"].includes(input.adoption)
        ) {
          const queueVersion = journal.version(input.sessionId);
          const updatedAt = Math.floor(Date.now() / 1000);
          journal.write(
            {
              sessionId: input.sessionId,
              inputId: input.inputId,
              operationId: randomUUID(),
              expectedRevision: input.revision,
              expectedQueueVersion: queueVersion,
              fingerprint: createHash("sha256")
                .update(JSON.stringify(["daemon-stop-v1", queueVersion, input]))
                .digest("hex"),
              recordedAt: updatedAt,
              kind: "pause",
            },
            () => [
              {
                ...previous,
                snapshot: {
                  ...input,
                  delivery: "paused",
                  reason: "Daemon stopped; original input is saved for explicit resumption",
                  updatedAt,
                },
              },
            ],
          );
        }
        after = row.position;
      }
      await yieldQueue();
    }
  }

  /** The default owner invokes this only after all original session/model resource drains. */
  close(): Promise<void> {
    this.stop();
    if (this.#closing === undefined) {
      const original = (async () => {
        await this.#pausing;
        if (this.budget.owners !== 0 || this.frames.reservedBytes !== 0)
          throw new Error("Original input body resources remain owned; queue storage stays open");
        await this.database.close();
      })();
      this.#closing = original;
      void original.catch(() => {
        if (this.#closing === original && this.database.status === "ready")
          this.#closing = undefined;
      });
    }
    return this.#closing;
  }
}
