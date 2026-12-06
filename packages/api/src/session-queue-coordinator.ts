import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import { constrainPermissionMode } from "@codant/core/ant";
import type { SessionManager, SessionActivityInterruption } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";

import type { SessionInputControls, SessionInputControlGrant } from "./session-input-control.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import { SessionQueueExecution } from "./session-queue-execution.js";
import type { SessionQueueGuidanceRegistry } from "./session-queue-guidance-registry.js";
import { QueueConflictError, QueueCapacityError } from "./session-queue-journal.js";
import type {
  SessionQueueJournal,
  QueueMutationReceipt,
  QueueProjection,
} from "./session-queue-journal.js";
import { QueueMutationRejectedError } from "./session-queue-rejection.js";
import type { QueueInputOrigin } from "./session-queue-facts.js";
import {
  queueUploadTargetSchema,
  sessionInputPauseParamsSchema,
  sessionInputResumeParamsSchema,
  sessionInputWithdrawParamsSchema,
  sessionInputMoveParamsSchema,
  sessionQueueUploadRecoveryParamsSchema,
} from "./session-queue-protocol.js";
import type {
  QueuedInputSnapshot,
  QueueUploadTarget,
  sessionClaimInputControlParamsSchema,
  SessionQueueRejection,
} from "./session-queue-protocol.js";

const mutations = {
  pause: sessionInputPauseParamsSchema,
  resume: sessionInputResumeParamsSchema,
  withdraw: sessionInputWithdrawParamsSchema,
  move: sessionInputMoveParamsSchema,
};
type QueueNode = ReturnType<SessionManager["admitSubmission"]>;
interface ManagedInput {
  readonly sessionId: string;
  readonly inputId: string;
  readonly revision: number;
  readonly controls: SessionInputControls;
  readonly grant: SessionInputControlGrant;
  readonly execution: SessionQueueExecution;
  readonly interruption: SessionActivityInterruption | undefined;
  armed: boolean;
}
interface CoordinatorDependencies {
  readonly runtime: SessionQueueRuntime;
  readonly guidance?: SessionQueueGuidanceRegistry;
  readonly sessions: Pick<
    SessionManager,
    "admitSubmission" | "inputSource" | "captureTask" | "activity" | "interruptActivity"
  >;
  readonly bus: Pick<PheromoneBus, "findSessionSubmission" | "permissionCeilingForTask">;
}

/** Coordinates original SessionOperations nodes; durable history remains the only queue order. */
export class SessionQueueCoordinator {
  readonly #deps: Readonly<CoordinatorDependencies>;
  readonly #nodes = new Map<string, ManagedInput>();
  readonly #claims = new Map<SessionInputControls, Map<string, SessionInputControlGrant>>();
  readonly #decisions = new Map<string, Promise<void>>();
  readonly #revocations = new WeakMap<SessionInputControls, Promise<void>>();
  readonly #pendingRevocations = new Set<Promise<void>>();
  readonly #failedRevocations = new WeakSet<SessionInputControls>();
  #failure: unknown;

  constructor(deps: CoordinatorDependencies) {
    this.#deps = Object.freeze({ ...deps });
  }

  get ready(): boolean {
    return this.#deps.runtime.ready;
  }
  get supportsInputQueue(): boolean {
    return this.ready && this.#deps.guidance !== undefined;
  }
  get failure(): unknown {
    return this.#failure ?? this.#deps.guidance?.failure;
  }
  get hasActiveWork(): boolean {
    return (
      this.#decisions.size !== 0 ||
      this.#pendingRevocations.size !== 0 ||
      this.#deps.guidance?.hasActiveWork === true
    );
  }

  /** The owner seals stop first, then awaits original decisions and revoke persistence before DB close. */
  async drain(): Promise<void> {
    await this.#deps.guidance?.drain();
    // One explicit close attempt may retry a confirmed failure; unknown keeps its original promise.
    if (this.#deps.runtime.database.status === "ready")
      for (const controls of this.#claims.keys())
        if (this.#failedRevocations.has(controls)) this.disconnect(controls);
    for (;;) {
      const pending = [...this.#decisions.values(), ...this.#pendingRevocations];
      if (pending.length === 0) {
        await this.#deps.guidance?.drain();
        return;
      }
      await Promise.all(pending);
    }
  }

  source(controls: SessionInputControls, sessionId: string): Readonly<QueueInputOrigin> {
    this.#deps.runtime.assertAccepting();
    return controls.get(sessionId).origin;
  }

  async reconcileGuidance(controls: SessionInputControls, sessionId: string): Promise<void> {
    const grant = controls.get(sessionId);
    const end = this.#begin(sessionId);
    try {
      await this.#deps.guidance?.reconcileSaved(controls, grant);
    } finally {
      end();
    }
  }

  claim(
    controls: SessionInputControls,
    params: z.infer<typeof sessionClaimInputControlParamsSchema>,
  ): SessionInputControlGrant {
    const end = this.#begin(params.sessionId);
    try {
      const grant = controls.claim(params);
      const claims = this.#claims.get(controls) ?? new Map<string, SessionInputControlGrant>();
      this.#claims.set(controls, claims);
      claims.set(grant.sessionId, grant);
      this.#deps.guidance?.settleControls(controls, grant);
      for (const record of this.#nodes.values()) {
        if (
          record.controls !== controls ||
          record.sessionId !== grant.sessionId ||
          record.grant === grant
        )
          continue;
        record.armed = false;
        this.#pauseRecord(record);
      }
      return grant;
    } finally {
      end();
    }
  }

  /** Current connection control and the same session decision fence govern the original upload. */
  recoverUpload(controls: SessionInputControls, params: unknown) {
    const input = sessionQueueUploadRecoveryParamsSchema.parse(params);
    const original = input.target.kind === "submit" ? input.target.command : input.target;
    const grant = controls.get(original.sessionId);
    const end = this.#begin(original.sessionId);
    try {
      controls.assert(grant);
      const result = this.#deps.runtime.admission.uploads.recover(
        original.sessionId,
        input,
        () => this.#deps.runtime.budget.owners === 0,
      );
      controls.assert(grant);
      return result;
    } finally {
      end();
    }
  }

  async commitUpload(
    controls: SessionInputControls,
    rawTarget: QueueUploadTarget,
    source: QueuedInputSnapshot["source"],
  ): Promise<QueueMutationReceipt> {
    const target = queueUploadTargetSchema.parse(rawTarget);
    const command = target.kind === "submit" ? target.command : target;
    const grant = controls.get(command.sessionId);
    this.#deps.runtime.assertAccepting();
    const admission = this.#deps.runtime.admission;
    // Replayed operations still validate their original upload fingerprint, without another cancel/node.
    if (admission.journal.operation(command.sessionId, command.operationId) !== undefined)
      return admission.commitUpload(
        command.sessionId,
        target,
        source,
        controls.assert(grant),
        grant.origin,
      );
    const end = this.#begin(command.sessionId);
    let receipt: QueueMutationReceipt | undefined;
    let ended = false,
      bodyRetained = false;
    try {
      this.#mutable(command.inputId);
      const mode =
        target.kind === "submit"
          ? target.command.mode
          : this.#current(command.sessionId, command.inputId).snapshot.mode;
      if (mode === "steer" && this.#deps.guidance === undefined)
        throw new QueueConflictError("Guidance requires its original adoption consumer");
      receipt = await admission.commitUpload(
        command.sessionId,
        target,
        source,
        controls.assert(grant),
        grant.origin,
        (retained) => {
          bodyRetained = retained;
        },
        (previous) => {
          if (target.kind !== "submit" || target.command.mode !== "interrupt-send") return false;
          const expected = target.command.target;
          const record = this.#nodes.get(previous.snapshot.inputId);
          if (
            record === undefined ||
            record.sessionId !== command.sessionId ||
            record.inputId !== previous.snapshot.inputId ||
            record.revision !== previous.snapshot.revision
          )
            return false;
          const activity = this.#deps.sessions.activity(command.sessionId);
          const actual = activity?.identity;
          return (
            activity?.phase === "running" &&
            actual !== undefined &&
            (["sessionId", "taskId", "agentId", "generation"] as const).every(
              (key) => actual[key] === expected[key],
            ) &&
            record.execution.ownsRunningTarget(previous.snapshot, expected)
          );
        },
      );
      const ceiling = controls.assert(grant);
      this.#deps.runtime.assertAccepting();
      let interruption =
        target.kind === "edit" ? this.#nodes.get(command.inputId)?.interruption : undefined;
      const item = this.#current(command.sessionId, command.inputId);
      if (item.snapshot.mode === "steer") {
        const guidance = this.#deps.guidance;
        if (guidance === undefined)
          throw new QueueConflictError("Original guidance owner is unavailable");
        await guidance.install(controls, grant, item);
        return receipt;
      }
      if (
        target.kind === "submit" &&
        item.snapshot.mode === "interrupt-send" &&
        item.snapshot.delivery !== "paused"
      ) {
        try {
          const expected = item.snapshot.target;
          if (expected === undefined)
            throw new Error("Original interruption target is unavailable");
          const originalCeiling =
            this.#deps.bus.permissionCeilingForTask(expected.taskId) ?? "confirm";
          if (constrainPermissionMode(ceiling, originalCeiling) !== ceiling)
            throw new QueueConflictError(
              "Input control exceeds the original Task permission ceiling",
            );
          interruption = this.#deps.sessions.interruptActivity(expected);
        } catch (error) {
          this.#failure = error;
          this.#pause(
            item,
            "Original target cancellation is unconfirmed; input is saved and paused",
          );
        }
      }
      if (item.snapshot.mode === "interrupt-send" && interruption === undefined)
        this.#pause(
          this.#current(command.sessionId, command.inputId),
          "Original target completion is unavailable; withdraw or explicitly requeue this input",
        );
      this.#install(
        controls,
        grant,
        this.#current(command.sessionId, command.inputId),
        interruption,
      );
      return receipt;
    } catch (error) {
      this.#failure = error;
      if (receipt !== undefined && this.#deps.runtime.database.status === "ready")
        this.#pause(this.#current(command.sessionId, command.inputId));
      ended = true;
      end();
      if (receipt !== undefined) throw error;
      throw this.#rejection(
        admission.journal,
        target.kind === "submit" ? "session/input" : "session/inputEdit",
        command,
        error,
        bodyRetained,
      );
    } finally {
      if (!ended) end();
    }
  }

  async manage(
    controls: SessionInputControls,
    kind: keyof typeof mutations,
    params: unknown,
  ): Promise<QueueMutationReceipt> {
    const input = mutations[kind].parse(params);
    const grant = controls.get(input.sessionId);
    this.#deps.runtime.assertAccepting();
    const management = this.#deps.runtime.management;
    if (management.journal.operation(input.sessionId, input.operationId) !== undefined)
      return management.manage(input.sessionId, kind, input, controls.assert(grant));
    const end = this.#begin(input.sessionId);
    let receipt: QueueMutationReceipt | undefined;
    let ended = false;
    try {
      this.#mutable(input.inputId);
      const previous = this.#current(input.sessionId, input.inputId);
      if (previous.snapshot.mode === "steer" && this.#deps.guidance === undefined)
        throw new QueueConflictError("Guidance requires its original adoption consumer");
      receipt = management.manage(input.sessionId, kind, input, controls.assert(grant));
      if (previous.snapshot.mode === "steer") {
        const guidance = this.#deps.guidance;
        if (guidance === undefined)
          throw new QueueConflictError("Original guidance owner is unavailable");
        if (kind === "withdraw") guidance.remove(input.inputId);
        else if (kind === "resume")
          await guidance.install(controls, grant, this.#current(input.sessionId, input.inputId));
        return receipt;
      }
      if (kind === "withdraw") this.#withdraw(input.inputId);
      else if (kind === "resume") {
        const item = this.#current(input.sessionId, input.inputId);
        const gate =
          item.snapshot.mode === "interrupt-send"
            ? this.#nodes.get(input.inputId)?.interruption
            : undefined;
        // Resume cannot target a later Task. Only the original accepted cancellation gate is reusable.
        if (item.snapshot.mode === "interrupt-send" && gate === undefined)
          this.#pause(
            item,
            "Original target completion is unavailable; withdraw or explicitly requeue this input",
          );
        this.#install(controls, grant, this.#current(input.sessionId, input.inputId), gate);
      }
      return receipt;
    } catch (error) {
      this.#failure = error;
      if (receipt !== undefined && this.#deps.runtime.database.status === "ready")
        this.#pause(this.#current(input.sessionId, input.inputId));
      ended = true;
      end();
      if (receipt !== undefined) throw error;
      const method = {
        pause: "session/inputPause",
        resume: "session/inputResume",
        withdraw: "session/inputWithdraw",
        move: "session/inputMove",
      } as const;
      throw this.#rejection(management.journal, method[kind], input, error, false);
    } finally {
      if (!ended) end();
    }
  }

  #rejection(
    journal: SessionQueueJournal,
    method: SessionQueueRejection["method"],
    identity: Pick<SessionQueueRejection, "sessionId" | "inputId" | "operationId">,
    error: unknown,
    bodyRetained: boolean,
  ): unknown {
    // Called synchronously only after the acquired original decision's end() returned.
    if (
      bodyRetained ||
      error instanceof AggregateError ||
      this.#deps.runtime.database.status !== "ready"
    )
      return error;
    try {
      const admissionJournal = this.#deps.runtime.admission.journal;
      if (
        journal.hasOperation(identity.operationId) ||
        (journal !== admissionJournal && admissionJournal.hasOperation(identity.operationId))
      )
        return error;
    } catch (readError) {
      return new AggregateError([error, readError], "Original input outcome remains unconfirmed");
    }
    return new QueueMutationRejectedError(
      {
        version: 1,
        outcome: "not_recorded",
        method,
        sessionId: identity.sessionId,
        inputId: identity.inputId,
        operationId: identity.operationId,
        reason:
          error instanceof QueueConflictError
            ? "conflict"
            : error instanceof QueueCapacityError
              ? "capacity"
              : "rejected",
      },
      error,
    );
  }

  orderedNodes(sessionId: string): readonly {
    readonly inputId: string;
    readonly revision: number;
    readonly position: number;
    readonly execution: SessionQueueExecution;
    readonly node: QueueNode | undefined;
  }[] {
    return this.#ordered(sessionId).map(({ record, item }) =>
      Object.freeze({
        inputId: record.inputId,
        revision: record.revision,
        position: item.position,
        execution: record.execution,
        node: record.execution.node,
      }),
    );
  }

  /** Close is synchronous; callers retain and drain the returned original persistence promise. */
  disconnect(controls: SessionInputControls): Promise<void> {
    controls.close();
    const existing = this.#revocations.get(controls);
    if (existing !== undefined) {
      if (!this.#failedRevocations.has(controls) || this.#deps.runtime.database.status !== "ready")
        return existing;
      this.#pendingRevocations.delete(existing);
      this.#failedRevocations.delete(controls);
    }
    const sessions = new Set(this.#claims.get(controls)?.keys());
    for (const record of this.#nodes.values())
      if (record.controls === controls) {
        record.armed = false;
        record.execution.node?.pause();
        sessions.add(record.sessionId);
      }
    const original = (async () => {
      for (const sessionId of sessions) {
        await this.#decisions.get(sessionId);
        if (this.#deps.runtime.stopping) continue;
        const end = this.#begin(sessionId);
        try {
          for (const record of this.#nodes.values())
            if (record.controls === controls && record.sessionId === sessionId)
              this.#pauseRecord(record);
        } finally {
          end();
        }
      }
      await this.#deps.guidance?.settleControls(controls);
      this.#claims.delete(controls);
    })();
    this.#revocations.set(controls, original);
    this.#pendingRevocations.add(original);
    void original.then(
      () => {
        this.#pendingRevocations.delete(original);
      },
      (error: unknown) => {
        this.#failedRevocations.add(controls);
        this.#failure = error;
      },
    );
    return original;
  }

  revoke(controls: SessionInputControls): Promise<void> {
    return this.disconnect(controls);
  }

  stop(): void {
    for (const controls of this.#claims.keys()) controls.close();
    this.#deps.guidance?.stop();
    for (const record of this.#nodes.values()) {
      record.armed = false;
      record.execution.node?.pause();
    }
    this.#deps.runtime.stop();
  }

  #current(sessionId: string, inputId: string): QueueProjection {
    const item = this.#deps.runtime.admission.journal.current(sessionId, inputId);
    if (item === undefined) throw new QueueConflictError("Original saved input is unavailable");
    return item;
  }

  #mutable(inputId: string): void {
    this.#deps.guidance?.assertMutable(inputId);
    const state = this.#nodes.get(inputId)?.execution.node?.state;
    if (state === "running" || state === "blocked")
      throw new QueueConflictError(
        "Original input execution has already started or remains unconfirmed",
      );
  }

  #withdraw(inputId: string): void {
    const record = this.#nodes.get(inputId);
    if (record === undefined) return;
    const node = record.execution.node;
    if (
      node !== undefined &&
      node.state !== "withdrawn" &&
      node.state !== "settled" &&
      !node.withdraw()
    )
      throw new QueueConflictError("Original input node could not be withdrawn");
    if (this.#nodes.get(inputId) === record) this.#nodes.delete(inputId);
  }

  #pause(
    item: QueueProjection,
    reason = "Original input control is unavailable; explicit authorization is required to resume",
  ): void {
    const input = item.snapshot;
    if (
      input.delivery === "paused" ||
      !["queued", "waitingForStop"].includes(input.delivery) ||
      input.taskOutcome !== "none" ||
      input.physicalState !== "none" ||
      input.receipt !== undefined
    )
      return;
    const journal = this.#deps.runtime.admission.journal;
    const queueVersion = journal.version(input.sessionId);
    const updatedAt = Math.floor(Date.now() / 1000);
    journal.write(
      {
        sessionId: input.sessionId,
        inputId: input.inputId,
        operationId: randomUUID(),
        expectedRevision: input.revision,
        expectedQueueVersion: queueVersion,
        recordedAt: updatedAt,
        kind: "pause",
        fingerprint: createHash("sha256")
          .update(JSON.stringify(["coordinator-pause-v1", queueVersion, input, reason]))
          .digest("hex"),
      },
      () => [{ ...item, snapshot: { ...input, delivery: "paused", reason, updatedAt } }],
    );
  }

  #pauseRecord(record: ManagedInput): void {
    const node = record.execution.node;
    if (node?.state !== "paused" && node?.state !== "queued") return;
    node.pause();
    this.#pause(this.#current(record.sessionId, record.inputId));
  }

  #install(
    controls: SessionInputControls,
    grant: SessionInputControlGrant,
    item: QueueProjection,
    interruption?: SessionActivityInterruption,
  ): void {
    const input = item.snapshot;
    this.#withdraw(input.inputId);
    const execution = new SessionQueueExecution(
      {
        owner: this.#deps.runtime.database,
        budget: this.#deps.runtime.budget,
        sessions: this.#deps.sessions,
        bus: this.#deps.bus,
        controls,
        grant,
        isStopping: () => this.#deps.runtime.stopping,
      },
      { sessionId: input.sessionId, inputId: input.inputId, revision: input.revision },
      interruption,
    );
    const record: ManagedInput = {
      sessionId: input.sessionId,
      inputId: input.inputId,
      revision: input.revision,
      controls,
      grant,
      execution,
      interruption,
      armed: true,
    };
    this.#nodes.set(input.inputId, record); // Retain the owner before any original node admission.
    const node = execution.admit({ paused: true });
    void node.done.then(() => {
      if (
        this.#nodes.get(input.inputId) === record &&
        execution.node === node &&
        (node.state === "settled" || node.state === "withdrawn")
      )
        this.#nodes.delete(input.inputId);
    });
  }

  #ordered(sessionId: string): { record: ManagedInput; item: QueueProjection }[] {
    return [...this.#nodes.values()]
      .filter((record) => record.sessionId === sessionId)
      .map((record) => ({ record, item: this.#current(sessionId, record.inputId) }))
      .sort(
        (a, b) =>
          a.item.position - b.item.position || a.record.inputId.localeCompare(b.record.inputId),
      );
  }

  #begin(sessionId: string): () => void {
    const release = this.#deps.runtime.beginDecision(sessionId);
    const releaseGuidance = this.#deps.guidance?.hold(sessionId);
    let finish!: () => void;
    const original = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#decisions.set(sessionId, original);
    for (const record of this.#nodes.values())
      if (record.sessionId === sessionId) record.execution.node?.pause();
    return () => {
      try {
        if (!this.#deps.runtime.ready) return;
        const ordered = this.#ordered(sessionId);
        for (const { record, item } of ordered) {
          if (item.snapshot.revision !== record.revision)
            throw new QueueConflictError("Original node revision differs from durable queue order");
        }
        for (const { record } of [...ordered].reverse()) {
          const node = record.execution.node;
          if (node?.state === "paused" && !node.prioritize())
            throw new QueueConflictError("Original queue order could not be applied");
        }
        for (const { record, item } of ordered)
          if (
            record.armed &&
            ["queued", "waitingForStop"].includes(item.snapshot.delivery) &&
            (item.snapshot.mode !== "interrupt-send" || record.interruption !== undefined)
          )
            record.execution.node?.resume();
      } catch (error) {
        this.#failure = error;
        throw error;
      } finally {
        if (this.#decisions.get(sessionId) === original) this.#decisions.delete(sessionId);
        releaseGuidance?.();
        release();
        finish();
      }
    };
  }
}
