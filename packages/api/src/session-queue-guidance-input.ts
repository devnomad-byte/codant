import { createHash, randomUUID } from "node:crypto";
import type { SessionManager } from "@codant/core/ant";
import type {
  SessionGuidanceAdoption,
  SessionGuidancePrepared,
  SessionGuidanceSource,
} from "@codant/core/session-guidance";

import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import { SessionQueueJournal, QueueConflictError } from "./session-queue-journal.js";
import type { QueueProjection } from "./session-queue-journal.js";
import type { QueueGuidanceFact } from "./session-queue-facts.js";
import { readQueueGuidanceSource } from "./session-queue-facts.js";
import { readQueueGuidanceFact } from "./session-queue-guidance-fact.js";
import { QueueBodyDecoder } from "./session-queue-body-decoder.js";
import type { QueueBodyLease } from "./session-queue-body-budget.js";
import { pageQueueContent } from "./session-queue-content.js";
import { INPUT_QUEUE_PAGE_BYTES } from "./session-queue-protocol.js";
import type { QueuedInputBody, QueuedInputSnapshot } from "./session-queue-protocol.js";

interface Dependencies {
  readonly runtime: SessionQueueRuntime;
  readonly sessions: Pick<
    SessionManager,
    "prepareGuidance" | "applyGuidance" | "reconcileGuidance"
  >;
  /** Captured in the sending connection; checks authority without changing the original Task ALS. */
  readonly assertAuthorized: () => void;
  /** Cold fact settlement keeps the restored source idle; it does not reuse an old grant. */
  readonly assertReconciliationCurrent?: () => void;
}
type AdoptionStage =
  "prepared" | "historySaved" | "viewAdopted" | "adopted" | "unconsumed" | "unknown";

/** One immutable revision, consumed by its original Task's supervised guidance channel. */
export class SessionQueueGuidanceInput {
  readonly source: SessionGuidanceSource;
  readonly #journal: SessionQueueJournal;
  #started = false;
  #terminal = false;
  #failure: unknown;
  #body: QueuedInputBody | undefined;
  #decoder: QueueBodyDecoder | undefined;
  #lease: QueueBodyLease | undefined;
  #prepared: SessionGuidancePrepared | undefined;
  #storedPrepared = false;
  #adoption: SessionGuidanceAdoption | undefined;

  constructor(
    private readonly deps: Dependencies,
    selector: { sessionId: string; inputId: string; revision: number },
  ) {
    const source = readQueueGuidanceSource(
      deps.runtime.database.database,
      selector.sessionId,
      selector.inputId,
      selector.revision,
    );
    if (source === undefined) throw new QueueConflictError("Original input is not guidance");
    this.source = Object.freeze({ ...source, activity: Object.freeze({ ...source.activity }) });
    this.#journal = new SessionQueueJournal(deps.runtime.database);
  }

  get mutable(): boolean {
    return !this.#started;
  }
  get terminal(): boolean {
    return this.#terminal;
  }

  pending(): boolean {
    if (this.#terminal) return false;
    if (this.#started) throw this.#failure ?? new Error("Original guidance consumption is pending");
    const input = this.#current().snapshot;
    return input.delivery === "queued" && input.adoption === "pending";
  }

  async consume(): Promise<void> {
    if (!this.pending()) return;
    this.#started = true;
    try {
      this.deps.assertAuthorized();
    } catch {
      await this.#unconsumed(
        "Original guidance control is unavailable; the saved input was not adopted",
      );
      return;
    }
    try {
      this.deps.runtime.assertAccepting();
      this.#load();
      this.deps.assertAuthorized();
      this.#prepared = await this.deps.sessions.prepareGuidance(this.source);
      this.#write("prepared");
      this.#storedPrepared = true;
      this.deps.assertAuthorized();
      this.#adoption = await this.#apply();
      this.#write("viewAdopted");
      await this.#release();
      this.#write("adopted");
      this.#terminal = true;
    } catch (cause) {
      this.#failure = cause;
      try {
        await this.#reconcile();
      } catch (settlement) {
        this.#failure = new AggregateError(
          [cause, settlement],
          "Original guidance adoption remains unconfirmed",
        );
        if (this.deps.runtime.database.status === "ready" && this.#storedPrepared) {
          try {
            this.#write(
              "unknown",
              "Original adoption or resource settlement is unconfirmed; do not resend",
            );
          } catch {
            // The original history, body and database owners remain retained by this input.
          }
        }
      }
      throw this.#failure;
    }
  }

  /** Called after the Task seals its channel; never waits on that same Task's physical done. */
  async settle(reason: string): Promise<void> {
    if (this.#terminal) return;
    if (this.#started) {
      // The channel already awaited consume. Only original metadata/resources are reconciled here.
      await this.#reconcile();
      return;
    }
    await this.#unconsumed(reason);
  }

  /** The host holds the idle restored session; this never loads a body or recreates a Task. */
  async reconcileSaved(): Promise<void> {
    if (this.#started || this.#terminal)
      throw new QueueConflictError("Original guidance already has a runtime owner");
    this.deps.runtime.assertAccepting();
    this.deps.assertAuthorized();
    const input = this.#current().snapshot;
    if (
      !["paused", "unknown"].includes(input.delivery) ||
      !["prepared", "historySaved", "viewAdopted", "unknown"].includes(input.adoption) ||
      input.receipt !== undefined
    )
      throw new QueueConflictError("Saved guidance has no pending original adoption to reconcile");
    const fact = readQueueGuidanceFact(this.deps.runtime.database.database, this.source);
    if (fact === undefined)
      throw new Error("Original guidance preparation is missing; no adoption was inferred");
    this.#prepared = { source: fact.source, base: fact.base };
    this.#adoption = fact.adoption;
    this.#storedPrepared = true;
    this.#started = true;
    try {
      await this.#reconcile();
    } catch (cause) {
      this.#failure = cause;
      throw cause; // The host retains this same owner for metadata-only settlement.
    }
  }

  #current(): QueueProjection {
    const { source } = this;
    const item = this.#journal.current(source.activity.sessionId, source.inputId);
    if (
      item === undefined ||
      item.snapshot.revision !== source.revision ||
      item.snapshot.mode !== "steer" ||
      item.snapshot.contentSha256 !== source.contentSha256 ||
      JSON.stringify(item.snapshot.target) !== JSON.stringify(source.activity)
    )
      throw new QueueConflictError("Original guidance revision or target changed");
    return item;
  }

  #load(): void {
    const input = this.#current().snapshot;
    this.#lease = this.deps.runtime.budget.acquire(input.contentBytes);
    this.#decoder = new QueueBodyDecoder(input.contentBytes, input.contentSha256);
    for (let offset = 0; offset < input.contentBytes;) {
      const page = pageQueueContent(
        this.deps.runtime.database.database,
        input.sessionId,
        input.inputId,
        input.revision,
        input.contentSha256,
        offset,
        INPUT_QUEUE_PAGE_BYTES,
      );
      if (page.totalBytes !== input.contentBytes || page.data.byteLength === 0)
        throw new Error("Original guidance content length changed");
      this.#decoder.push(page.data);
      offset += page.data.byteLength;
    }
    this.#body = this.#decoder.finish();
    this.#decoder = undefined;
    if ((this.#body.intent ?? "message") !== "message" || this.#body.operation !== undefined)
      throw new QueueConflictError(
        "Guidance cannot replace the original Task with another operation",
      );
    this.#lease.retain(this.#body);
  }

  #apply(): Promise<SessionGuidanceAdoption> {
    const body = this.#body;
    if (body === undefined || this.#prepared === undefined)
      throw new Error("Original guidance body or preparation is unavailable");
    // This synchronous frame relinquishes body references before the awaited host returns.
    return this.deps.sessions.applyGuidance(
      this.#prepared,
      {
        text: body.text,
        ...(body.images === undefined
          ? {}
          : {
              images: body.images.map(({ mime, dataB64, detail }) => ({
                mime,
                dataB64,
                ...(detail === undefined ? {} : { detail }),
              })),
            }),
        ...(body.files === undefined ? {} : { files: body.files }),
      },
      this.deps.assertAuthorized,
    );
  }

  async #release(): Promise<void> {
    const clear = (): void => {
      this.#decoder?.dispose();
      this.#decoder = undefined;
      this.#body = undefined;
    };
    if (this.#lease === undefined) clear();
    else await this.#lease.releaseAfter(Promise.resolve(), clear);
  }

  async #unconsumed(reason: string): Promise<void> {
    await this.#release();
    this.#write("unconsumed", reason);
    this.#terminal = true;
  }

  async #reconcile(): Promise<void> {
    if (this.deps.runtime.database.status !== "ready")
      throw new Error("Original queue outcome is unknown; guidance owner stays retained");
    if (this.#prepared === undefined) {
      await this.#unconsumed(
        "Guidance preparation did not complete; saved input remains available",
      );
      return;
    }
    this.deps.assertReconciliationCurrent?.();
    const recovered = await this.deps.sessions.reconcileGuidance(this.#prepared);
    this.deps.assertReconciliationCurrent?.();
    if (recovered.state === "viewAdopted") {
      if (!this.#storedPrepared)
        throw new Error("Original adopted guidance has no confirmed preparation");
      this.#adoption = recovered.adoption;
      this.#write("viewAdopted");
      await this.#release();
      this.#write("adopted");
      this.#terminal = true;
      return; // Metadata settlement never authorizes an automatic model retry.
    }
    if (recovered.state === "historySaved") {
      if (!this.#storedPrepared)
        throw new Error("Original saved guidance has no confirmed preparation");
      this.#write("historySaved");
    }
    await this.#unconsumed(
      "Original guidance resources were confirmed; saved input was not adopted",
    );
  }

  #write(stage: AdoptionStage, reason?: string): void {
    const previous = this.#current();
    const input = previous.snapshot;
    const terminal = stage === "adopted" || stage === "unconsumed";
    const prepared = this.#prepared;
    if ((stage === "prepared" || this.#storedPrepared) && prepared === undefined)
      throw new Error("Original guidance preparation is unavailable");
    const guidance: QueueGuidanceFact | undefined =
      prepared !== undefined && (stage === "prepared" || this.#storedPrepared)
        ? {
            ...prepared,
            ...(this.#adoption === undefined ? {} : { adoption: this.#adoption }),
          }
        : undefined;
    const prior = readQueueGuidanceFact(this.deps.runtime.database.database, this.source);
    if (
      prior !== undefined &&
      (guidance === undefined ||
        JSON.stringify(prior.source) !== JSON.stringify(guidance.source) ||
        JSON.stringify(prior.base) !== JSON.stringify(guidance.base) ||
        (prior.adoption !== undefined &&
          JSON.stringify(prior.adoption) !== JSON.stringify(guidance.adoption)))
    )
      throw new Error("Original guidance evidence cannot be replaced");
    const snapshot: QueuedInputSnapshot = {
      ...input,
      adoption: stage,
      delivery:
        stage === "adopted"
          ? "accepted"
          : stage === "unconsumed"
            ? "paused"
            : stage === "unknown"
              ? "unknown"
              : input.delivery,
      taskOutcome: "none",
      physicalState: terminal ? "settled" : stage === "unknown" ? "unknown" : "pending",
      updatedAt: Math.floor(Date.now() / 1000),
      ...(reason === undefined ? {} : { reason: reason.slice(0, 240) }),
    };
    if (reason === undefined) delete snapshot.reason;
    const next: QueueProjection = {
      ...previous,
      snapshot,
      ...(terminal ? { reservedSlots: 0, reservedBytes: 0 } : {}),
      ...(guidance === undefined ? {} : { guidance }),
    };
    const queueVersion = this.#journal.version(input.sessionId);
    this.#journal.write(
      {
        sessionId: input.sessionId,
        inputId: input.inputId,
        operationId: randomUUID(),
        expectedRevision: input.revision,
        expectedQueueVersion: queueVersion,
        recordedAt: snapshot.updatedAt,
        kind: guidance === undefined ? "settled" : "adoption",
        fingerprint: createHash("sha256")
          .update(JSON.stringify(["guidance-v1", queueVersion, previous, next]))
          .digest("hex"),
      },
      () => {
        if (JSON.stringify(this.#current()) !== JSON.stringify(previous))
          throw new QueueConflictError("Original guidance changed during adoption");
        return [next];
      },
    );
  }
}
