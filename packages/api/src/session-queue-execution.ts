import { createHash, randomUUID } from "node:crypto";
import { constrainPermissionMode, SessionInitializationFileExists } from "@codant/core/ant";
import type {
  PermissionMode,
  SessionActivityIdentity,
  SessionActivityInterruption,
  SessionManager,
  SessionSubmissionInput,
  SessionTaskReceipt,
} from "@codant/core/ant";
import type { PheromoneBus, SessionSubmission, TaskPublicView } from "@codant/core/bus";

import type { SessionInputControls, SessionInputControlGrant } from "./session-input-control.js";
import type { SessionQueueDatabase } from "./session-queue-database.js";
import { QueueBodyDecoder } from "./session-queue-body-decoder.js";
import type { QueueBodyBudget, QueueBodyLease } from "./session-queue-body-budget.js";
import { pageQueueContent } from "./session-queue-content.js";
import { assertSameQueueOrigin } from "./session-queue-facts.js";
import type { QueueDispatchFact, QueueInputOrigin } from "./session-queue-facts.js";
import { SessionQueueJournal, QueueConflictError } from "./session-queue-journal.js";
import type { QueueJournalOperation, QueueProjection } from "./session-queue-journal.js";
import { INPUT_QUEUE_PAGE_BYTES, queuedInputSnapshotSchema } from "./session-queue-protocol.js";
import type { QueuedInputBody, QueuedInputSnapshot } from "./session-queue-protocol.js";
import { sessionTaskAcceptedNotificationSchema } from "./submission-protocol.js";

type QueueNode = ReturnType<SessionManager["admitSubmission"]>;
type Selector = Pick<QueuedInputSnapshot, "sessionId" | "inputId" | "revision">;
interface ExecutionDependencies {
  readonly owner: SessionQueueDatabase;
  readonly budget: QueueBodyBudget;
  readonly sessions: Pick<SessionManager, "admitSubmission" | "inputSource" | "captureTask">;
  readonly bus: Pick<PheromoneBus, "findSessionSubmission">;
  readonly controls: SessionInputControls;
  readonly grant: SessionInputControlGrant;
  /** Actual daemon input owner seal, distinct from connection or grant revocation. */
  readonly isStopping: () => boolean;
}

/** One original revision, retained by the host before admit, including after unknown completion. */
export class SessionQueueExecution {
  readonly #deps: Readonly<ExecutionDependencies>;
  readonly #selector: Readonly<Selector>;
  readonly #interruption: SessionActivityInterruption | undefined;
  readonly #journal: SessionQueueJournal;
  #node: QueueNode | undefined;
  #original: Readonly<QueuedInputSnapshot> | undefined;
  #body: QueuedInputBody | undefined;
  #decoder: QueueBodyDecoder | undefined;
  #lease: QueueBodyLease | undefined;
  #ceiling: PermissionMode | undefined;
  #dispatch: QueueDispatchFact | undefined;
  #dispatchAttempted = false;
  #receipt: SessionTaskReceipt | undefined;
  #turn: ReturnType<SessionManager["captureTask"]>;
  #physicalDone: Promise<unknown> | undefined;
  #returnedExisting = false;
  #failure: unknown;
  #uncertain: Error | undefined;

  constructor(
    deps: ExecutionDependencies,
    selector: Selector,
    interruption?: SessionActivityInterruption,
  ) {
    this.#deps = Object.freeze({ ...deps });
    this.#selector = Object.freeze(
      queuedInputSnapshotSchema
        .pick({ sessionId: true, inputId: true, revision: true })
        .parse(selector),
    );
    this.#journal = new SessionQueueJournal(deps.owner);
    this.#interruption =
      interruption === undefined
        ? undefined
        : Object.freeze({
            identity: Object.freeze({ ...interruption.identity }),
            done: interruption.done,
          });
    // Observation does not turn an unconfirmed stop into a completed one.
    void this.#interruption?.done.catch(() => undefined);
  }

  get node(): QueueNode | undefined {
    return this.#node;
  }
  get failure(): unknown {
    return this.#failure;
  }
  get bodyReservedBytes(): number {
    return this.#lease?.bytes ?? 0;
  }

  /** Check this coordinator-owned execution again while the admission transaction is open. */
  ownsRunningTarget(snapshot: QueuedInputSnapshot, target: SessionActivityIdentity): boolean {
    const receipt = this.#receipt;
    if (
      this.#node?.state !== "running" ||
      this.#uncertain !== undefined ||
      this.#returnedExisting ||
      receipt === undefined ||
      this.#physicalDone === undefined ||
      snapshot.sessionId !== this.#selector.sessionId ||
      snapshot.inputId !== this.#selector.inputId ||
      snapshot.revision !== this.#selector.revision ||
      snapshot.delivery !== "accepted" ||
      snapshot.physicalState !== "pending" ||
      !["pending", "running"].includes(snapshot.taskOutcome) ||
      snapshot.receipt === undefined ||
      snapshot.submissionId !== receipt.submissionId ||
      receipt.sessionId !== target.sessionId ||
      receipt.taskId !== target.taskId ||
      JSON.stringify(snapshot.receipt) !== JSON.stringify(receipt)
    )
      return false;
    // The acceptance-time identity may precede claim. Only retain its physical promise,
    // then obtain current identity separately from SessionManager.activity in the coordinator.
    const current = this.#deps.sessions.captureTask(target.taskId);
    return current !== undefined && !current.returned && current.done === this.#physicalDone;
  }

  /** The host holds its per-session decision zone while installing or managing original nodes. */
  admit(options: { paused?: boolean } = {}): QueueNode {
    if (this.#node !== undefined) return this.#node;
    if (this.#deps.isStopping()) throw new Error("Input owner is stopping");
    if (this.#deps.grant.sessionId !== this.#selector.sessionId)
      throw new QueueConflictError("Input control belongs to another session");
    this.#deps.controls.assert(this.#deps.grant);
    const item = this.#current();
    const snapshot = item.snapshot;
    if (snapshot.mode === "steer")
      throw new QueueConflictError("Guidance cannot use ordinary input execution");
    if (
      item.reservedSlots !== 1 ||
      !["queued", "paused", "waitingForStop"].includes(snapshot.delivery) ||
      snapshot.taskOutcome !== "none" ||
      snapshot.physicalState !== "none" ||
      snapshot.receipt !== undefined ||
      snapshot.adoption !== "none"
    )
      throw new QueueConflictError("Original input is already started or unconfirmed");
    if (snapshot.target !== undefined) Object.freeze(snapshot.target);
    this.#original = Object.freeze(snapshot);
    this.#checkInterruption();
    this.#node = this.#install(
      options.paused === true ||
        snapshot.delivery === "paused" ||
        (snapshot.mode === "interrupt-send" && this.#interruption === undefined),
    );
    return this.#node;
  }

  #current(): QueueProjection {
    const { sessionId, inputId, revision } = this.#selector;
    const item = this.#journal.current(sessionId, inputId);
    const original = this.#original;
    if (
      item === undefined ||
      item.snapshot.revision !== revision ||
      (original !== undefined &&
        (
          ["submissionId", "contentBytes", "contentSha256", "mode", "permissionCeiling"] as const
        ).some((key) => original[key] !== item.snapshot[key]))
    )
      throw new QueueConflictError("Original input revision changed; no replacement was executed");
    return item;
  }

  #checkInterruption(): void {
    const target = this.#original?.target,
      gate = this.#interruption;
    if (
      gate !== undefined &&
      (this.#original?.mode !== "interrupt-send" ||
        target === undefined ||
        (["sessionId", "taskId", "agentId", "generation"] as const).some(
          (key) => target[key] !== gate.identity[key],
        ))
    )
      throw new QueueConflictError("Interruption does not own the original input target");
  }

  #authorize(): { ceiling: PermissionMode; origin: QueueInputOrigin } {
    if (this.#deps.isStopping()) throw new Error("Input owner is stopping");
    const { sessionId, inputId } = this.#selector;
    const original = this.#original;
    if (original === undefined) throw new Error("Original input was not admitted");
    const ceiling = this.#deps.controls.assert(this.#deps.grant, original.permissionCeiling);
    const origin: QueueInputOrigin = {
      version: 1,
      source: this.#deps.sessions.inputSource(sessionId),
    };
    assertSameQueueOrigin(this.#deps.grant.origin, origin);
    assertSameQueueOrigin(this.#journal.origin(sessionId, inputId), origin);
    if (
      this.#ceiling !== undefined &&
      constrainPermissionMode(this.#ceiling, ceiling) !== this.#ceiling
    )
      throw new QueueConflictError(
        "Permission tightened after preparation; original fingerprint was not changed",
      );
    return { ceiling, origin };
  }

  #install(paused: boolean): QueueNode {
    const original = this.#original;
    if (original === undefined) throw new Error("Original input identity is unavailable");
    const node = this.#deps.sessions.admitSubmission(
      original.sessionId,
      original.submissionId,
      () => this.#prepare(),
      {
        paused,
        beforeDispatch: (submission, root) => this.#beforeDispatch(submission, root),
        beforeTaskStart: (receipt) => this.#beforeTaskStart(receipt),
        afterSettled: () => this.#settle(node, observed),
      },
    );
    const observed = node.result.then(
      (result) => {
        if (this.#node !== node) return false;
        if (result.status !== "completed") {
          this.#returnedExisting = true;
          if (result.status === "alreadyAccepted")
            this.#receipt = Object.freeze({ ...result.receipt });
        }
        return false;
      },
      (error: unknown) => {
        if (this.#node !== node) return false;
        this.#failure = error;
        return error instanceof SessionInitializationFileExists;
      },
    );
    return node;
  }

  async #prepare(): Promise<SessionSubmissionInput> {
    let item = this.#current();
    if (!["queued", "waitingForStop"].includes(item.snapshot.delivery))
      throw new QueueConflictError("Saved input remains paused");
    this.#authorize();
    if (item.snapshot.mode === "interrupt-send") {
      this.#checkInterruption();
      if (this.#interruption === undefined)
        throw new Error("Original interruption completion is required");
      try {
        const stopped = await this.#interruption.done;
        if (
          stopped.agentId !== this.#interruption.identity.agentId ||
          stopped.generation !== this.#interruption.identity.generation
        )
          throw new Error("Original interruption completion identity is unconfirmed");
      } catch (error) {
        throw this.#unknown(error);
      }
      item = this.#current();
      if (!["queued", "waitingForStop"].includes(item.snapshot.delivery))
        throw new QueueConflictError("Original input changed while waiting for its target");
    }
    const authorized = this.#authorize();
    const head = this.#deps.owner.database
      .prepare(
        `SELECT input_id FROM queue_items WHERE session_id=? AND NOT (
       reserved_slots=0 AND json_extract(snapshot_json,'$.mode')='steer' AND
       json_extract(snapshot_json,'$.adoption')='unconsumed' AND
       json_extract(snapshot_json,'$.taskOutcome')='none' AND
       json_extract(snapshot_json,'$.physicalState')='settled'
       ) AND (reserved_slots=1 OR
       json_extract(snapshot_json,'$.delivery') IN ('queued','paused','waitingForStop','dispatching','unknown') OR
       json_extract(snapshot_json,'$.taskOutcome') IN ('pending','running','unknown') OR
       json_extract(snapshot_json,'$.physicalState') IN ('pending','unknown') OR
       json_extract(snapshot_json,'$.adoption') IN ('pending','prepared','historySaved','viewAdopted','unknown'))
       ORDER BY position,input_id LIMIT 1`,
      )
      .get(item.snapshot.sessionId);
    if (head?.input_id !== item.snapshot.inputId)
      throw new QueueConflictError("An earlier saved input retains the execution barrier");
    this.#lease = this.#deps.budget.acquire(item.snapshot.contentBytes);
    this.#decoder = new QueueBodyDecoder(item.snapshot.contentBytes, item.snapshot.contentSha256);
    for (let offset = 0; offset < item.snapshot.contentBytes;) {
      const page = pageQueueContent(
        this.#deps.owner.database,
        item.snapshot.sessionId,
        item.snapshot.inputId,
        item.snapshot.revision,
        item.snapshot.contentSha256,
        offset,
        INPUT_QUEUE_PAGE_BYTES,
      );
      if (page.totalBytes !== item.snapshot.contentBytes || page.data.byteLength === 0)
        throw new Error("Original input content length changed");
      this.#decoder.push(page.data);
      offset += page.data.byteLength;
    }
    this.#body = this.#decoder.finish();
    this.#decoder = undefined;
    this.#ceiling = constrainPermissionMode(authorized.ceiling, this.#body.permissionCeiling);
    const { text, intent, images, files, operation } = this.#body;
    const desktop = this.#deps.controls.desktop(this.#deps.grant, item.snapshot.submissionId);
    return {
      text,
      options: Object.freeze({
        ...(desktop === undefined ? {} : { desktop }),
        ...(intent === undefined ? {} : { intent }),
        ...(images === undefined
          ? {}
          : {
              images: images.map(({ mime, dataB64, detail }) => ({
                mime,
                dataB64,
                ...(detail === undefined ? {} : { detail }),
              })),
            }),
        ...(files === undefined ? {} : { files }),
        ...(operation === undefined ? {} : { operation }),
        submissionId: item.snapshot.submissionId,
        permissionCeiling: this.#ceiling,
        onTaskAccepted: (receipt: SessionTaskReceipt) => this.#accepted(receipt),
      }),
    };
  }

  async #beforeDispatch(submission: SessionSubmission, workspaceRoot: string): Promise<void> {
    const item = this.#current(),
      { origin } = this.#authorize();
    if (
      !["queued", "waitingForStop"].includes(item.snapshot.delivery) ||
      this.#body === undefined ||
      this.#lease === undefined ||
      submission.sessionId !== item.snapshot.sessionId ||
      submission.submissionId !== item.snapshot.submissionId ||
      submission.kind !== (this.#body.intent ?? "message") ||
      workspaceRoot !== origin.source.path
    )
      throw new QueueConflictError(
        "Prepared submission does not belong to the original input source",
      );
    // Core's complete fingerprint and temporary JSON have returned; only retained body refs remain.
    this.#lease.retain(this.#body);
    this.#dispatch = Object.freeze({
      version: 1,
      submission: Object.freeze({ ...submission }),
      origin,
    });
    this.#dispatchAttempted = true;
    this.#write(
      "dispatching",
      { delivery: "dispatching", taskOutcome: "pending", physicalState: "pending" },
      this.#dispatch,
    );
  }

  #accepted(receipt: SessionTaskReceipt): void {
    try {
      if (
        receipt.sessionId !== this.#selector.sessionId ||
        receipt.submissionId !== this.#original?.submissionId
      )
        throw new Error("Accepted receipt does not belong to the original input");
      this.#receipt = Object.freeze(sessionTaskAcceptedNotificationSchema.parse(receipt));
      this.#turn = this.#deps.sessions.captureTask(receipt.taskId);
      this.#physicalDone = this.#turn?.done;
      if (this.#physicalDone === undefined)
        throw new Error("Original accepted Task has no physical owner");
      void this.#physicalDone.catch(() => undefined);
    } catch (error) {
      this.#unknown(error);
    }
  }

  #task(): TaskPublicView {
    const { sessionId, inputId, revision } = this.#selector;
    const task = this.#journal.findTask(sessionId, inputId, revision, this.#deps.bus);
    const receipt = this.#receipt;
    if (
      task === undefined ||
      receipt === undefined ||
      receipt.sessionId !== sessionId ||
      receipt.submissionId !== this.#original?.submissionId ||
      task.id !== receipt.taskId ||
      task.rootTaskId !== receipt.rootTaskId ||
      task.createdAt !== receipt.createdAt
    )
      throw new Error("Exact original Task and receipt are unconfirmed");
    return task;
  }

  async #beforeTaskStart(receipt: SessionTaskReceipt): Promise<void> {
    if (this.#uncertain !== undefined) throw this.#uncertain;
    this.#current();
    this.#authorize();
    if (
      this.#turn === undefined ||
      this.#physicalDone === undefined ||
      JSON.stringify(receipt) !== JSON.stringify(this.#receipt)
    )
      throw new Error("Original accepted Task physical owner changed");
    this.#turn.assertSourceCurrent();
    const task = this.#task();
    this.#write("accepted", {
      delivery: "accepted",
      receipt,
      taskOutcome: task.status === "claimed" ? "pending" : task.status,
      physicalState: "pending",
    });
  }

  #write(
    kind: QueueJournalOperation["kind"],
    patch: Partial<QueuedInputSnapshot>,
    dispatch?: QueueDispatchFact,
  ): void {
    try {
      const previous = this.#current();
      const snapshot = { ...previous.snapshot, ...patch, updatedAt: Math.floor(Date.now() / 1000) };
      if (!("reason" in patch)) delete snapshot.reason;
      const next: QueueProjection = {
        ...previous,
        snapshot,
        ...(snapshot.physicalState === "settled" ? { reservedBytes: 0, reservedSlots: 0 } : {}),
        ...(dispatch === undefined ? {} : { dispatch }),
      };
      const queueVersion = this.#journal.version(snapshot.sessionId);
      this.#journal.write(
        {
          sessionId: snapshot.sessionId,
          inputId: snapshot.inputId,
          operationId: randomUUID(),
          expectedQueueVersion: queueVersion,
          expectedRevision: snapshot.revision,
          recordedAt: snapshot.updatedAt,
          kind,
          fingerprint: createHash("sha256")
            .update(JSON.stringify(["queue-execution-v1", kind, queueVersion, previous, next]))
            .digest("hex"),
        },
        () => {
          if (JSON.stringify(this.#current()) !== JSON.stringify(previous))
            throw new QueueConflictError("Original input changed during its execution transition");
          return [next];
        },
      );
    } catch (error) {
      throw this.#unknown(error);
    }
  }

  #unknown(error: unknown): Error {
    this.#failure ??= error;
    return (this.#uncertain ??=
      error instanceof Error
        ? error
        : new Error("Input execution is unconfirmed", { cause: error }));
  }

  async #release(done: Promise<unknown>): Promise<void> {
    const clear = (): void => {
      this.#decoder?.dispose();
      this.#decoder = undefined;
      this.#body = undefined;
      this.#turn = undefined;
    };
    // History owns admitted user text/files and persisted imageRef records, not this transient packet.
    if (this.#lease === undefined) clear();
    else
      await this.#lease.releaseAfter(
        done.then(() => undefined),
        clear,
      );
  }

  async #settle(node: QueueNode, observed: Promise<boolean>): Promise<void> {
    // The result is settled here. Retain this node's rejection only and never wait on its own done.
    const initializationFileExists = await observed;
    try {
      if (this.#uncertain !== undefined) throw this.#uncertain;
      if (this.#returnedExisting)
        throw new Error("Existing submission has no captured original physical owner");
      if (this.#receipt !== undefined && this.#physicalDone !== undefined) {
        await this.#physicalDone;
        const task = this.#task();
        if (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled")
          throw new Error("Original physical completion has no terminal Task fact");
        this.#write("settled", {
          delivery: "accepted",
          receipt: this.#receipt,
          taskOutcome: task.status,
          physicalState: "settled",
        });
        await this.#release(this.#physicalDone);
        return;
      }
      if (this.#dispatchAttempted || this.#receipt !== undefined)
        throw new Error(
          "Original dispatch was attempted; absence of a receipt cannot authorize resend",
        );
      this.#write("pause", {
        delivery: "paused",
        taskOutcome: "none",
        physicalState: "none",
        reason: initializationFileExists
          ? "AGENTS.md already exists in this project. The draft is paused and the file was kept. No task started."
          : "Preparation did not start a Task; explicit authorization is required to resume",
      });
      await this.#release(Promise.resolve()); // Only this confirmed no-Task branch has no turn to await.
      if (this.#deps.isStopping()) return; // The actual owner sealed every new admission before core stop.
      const replacement = this.#install(true);
      if (!replacement.prioritize()) {
        replacement.withdraw(new Error("Original paused barrier could not be installed"));
        throw new Error("Original paused barrier is unconfirmed");
      }
      this.#node = replacement;
    } catch (error) {
      const original = this.#unknown(error);
      this.#node = node;
      if (this.#deps.owner.status === "ready") {
        try {
          const outcome = this.#current().snapshot.taskOutcome;
          this.#write("recover", {
            delivery: this.#receipt === undefined ? "unknown" : "accepted",
            ...(this.#receipt === undefined ? {} : { receipt: this.#receipt }),
            taskOutcome: ["completed", "failed", "cancelled"].includes(outcome)
              ? outcome
              : "unknown",
            physicalState: "unknown",
            reason: "Original execution or durable settlement is unconfirmed; do not resend",
          });
        } catch (storage) {
          this.#failure = new AggregateError(
            [original, storage],
            "Input execution and its durable outcome remain unconfirmed",
          );
        }
      }
      throw original; // Original SessionOperations node remains blocked, retaining body and FIFO.
    }
  }
}
