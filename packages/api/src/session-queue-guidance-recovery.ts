import type { SessionManager } from "@codant/core/ant";

import type { SessionInputControls, SessionInputControlGrant } from "./session-input-control.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import { SessionQueueGuidanceInput } from "./session-queue-guidance-input.js";
import { assertSameQueueOrigin } from "./session-queue-facts.js";
import { QueueConflictError } from "./session-queue-journal.js";

interface Dependencies {
  readonly runtime: SessionQueueRuntime;
  readonly sessions: Pick<
    SessionManager,
    "prepareGuidance" | "applyGuidance" | "reconcileGuidance" | "guidanceRecoverySource"
  >;
  readonly assertIdle: (sessionId: string) => void;
}
interface RecoveryOwner {
  readonly input: SessionQueueGuidanceInput;
  pending?: Promise<void>;
  failed?: boolean;
}

/** Explicit post-restore fact reconciliation. No Task, body decoder or sampling is created here. */
export class SessionQueueGuidanceRecovery {
  readonly #deps: Readonly<Dependencies>;
  readonly #owners = new Map<string, RecoveryOwner>();
  #failure: unknown;

  constructor(deps: Dependencies) {
    this.#deps = Object.freeze({ ...deps });
  }
  get hasActiveWork(): boolean {
    return this.#owners.size !== 0;
  }
  get failure(): unknown {
    return this.#failure;
  }

  async recover(controls: SessionInputControls, grant: SessionInputControlGrant): Promise<void> {
    const { runtime } = this.#deps;
    const sessionId = grant.sessionId;
    runtime.assertAccepting();
    controls.assert(grant);
    this.#deps.assertIdle(sessionId);
    const db = runtime.database.database;
    const through = db
      .prepare("SELECT COALESCE(MAX(rowid),0) AS last FROM queue_items WHERE session_id=?")
      .get(sessionId)?.last;
    if (typeof through !== "number" || !Number.isSafeInteger(through) || through < 0)
      throw new Error("Original guidance recovery boundary is invalid");
    let after = 0;
    for (;;) {
      const rows = db
        .prepare(
          `SELECT rowid AS original_row,input_id FROM queue_items
        WHERE session_id=? AND rowid>? AND rowid<=?
        AND json_extract(snapshot_json,'$.mode')='steer'
        AND json_extract(snapshot_json,'$.delivery') IN ('paused','unknown')
        AND json_extract(snapshot_json,'$.adoption') IN ('prepared','historySaved','viewAdopted','unknown')
        ORDER BY rowid LIMIT 20`,
        )
        .all(sessionId, after, through);
      if (rows.length === 0) return;
      for (const row of rows) {
        if (
          typeof row.original_row !== "number" ||
          !Number.isSafeInteger(row.original_row) ||
          row.original_row <= after ||
          row.original_row > through ||
          typeof row.input_id !== "string"
        )
          throw new Error("Original guidance recovery position is invalid");
        this.#deps.assertIdle(sessionId);
        controls.assert(grant);
        const item = runtime.admission.journal.current(sessionId, row.input_id);
        if (item === undefined) throw new QueueConflictError("Original guidance disappeared");
        const original = runtime.admission.journal.origin(sessionId, row.input_id);
        assertSameQueueOrigin(original, grant.origin);
        let owner = this.#owners.get(row.input_id);
        if (owner === undefined) {
          owner = {
            input: new SessionQueueGuidanceInput(
              {
                runtime,
                sessions: this.#deps.sessions,
                assertAuthorized: () => {
                  controls.assert(grant);
                  this.#deps.assertIdle(sessionId);
                },
                assertReconciliationCurrent: () => {
                  this.#deps.assertIdle(sessionId);
                  assertSameQueueOrigin(original, {
                    version: 1,
                    source: this.#deps.sessions.guidanceRecoverySource(sessionId),
                  });
                },
              },
              item.snapshot,
            ),
          };
          this.#owners.set(row.input_id, owner); // Keep the exact input before any history IO.
        } else if (owner.input.source.revision !== item.snapshot.revision)
          throw new QueueConflictError("Original recovery input revision changed");
        await this.#run(owner);
        after = row.original_row; // A failed or unknown original remains before this cursor.
      }
    }
  }

  async drain(): Promise<void> {
    for (const owner of this.#owners.values()) await this.#run(owner);
  }

  #run(owner: RecoveryOwner): Promise<void> {
    if (owner.failed && this.#deps.runtime.database.status === "ready") {
      delete owner.pending;
      delete owner.failed;
    }
    owner.pending ??= (async () => {
      try {
        this.#deps.assertIdle(owner.input.source.activity.sessionId);
        // Missing/corrupt preparation must be checked again; it is never an inferred absence.
        if (owner.input.mutable) await owner.input.reconcileSaved();
        else await owner.input.settle("Explicit original guidance resource reconciliation");
        const id = owner.input.source.inputId;
        if (owner.input.terminal && this.#owners.get(id) === owner) this.#owners.delete(id);
        else throw new Error("Original guidance recovery did not confirm its terminal fact");
      } catch (error) {
        owner.failed = true;
        this.#failure = error;
        throw error;
      }
    })();
    void owner.pending.catch(() => undefined); // The retained owner and drain expose this exact failure.
    return owner.pending;
  }
}
