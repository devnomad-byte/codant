import type {
  SessionActivityIdentity,
  SessionGuidanceConsumer,
  SessionManager,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";

import type { SessionInputControls, SessionInputControlGrant } from "./session-input-control.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import type { QueueProjection } from "./session-queue-journal.js";
import { QueueConflictError } from "./session-queue-journal.js";
import { SessionQueueGuidanceInput } from "./session-queue-guidance-input.js";
import { SessionQueueGuidanceRecovery } from "./session-queue-guidance-recovery.js";

interface Dependencies {
  readonly runtime: SessionQueueRuntime;
  readonly sessions: Pick<
    SessionManager,
    | "prepareGuidance"
    | "applyGuidance"
    | "reconcileGuidance"
    | "guidanceStatus"
    | "activity"
    | "guidanceRecoverySource"
  >;
  readonly bus: Pick<PheromoneBus, "permissionCeilingForTask">;
}
interface TaskOwner {
  readonly identity: Readonly<SessionActivityIdentity>;
  sealed: boolean;
  closing?: Promise<void>;
  closeReason?: string;
  closeFailed?: boolean;
}
interface InputOwner {
  readonly input: SessionQueueGuidanceInput;
  readonly controls: SessionInputControls;
  readonly grant: SessionInputControlGrant;
  settling?: Promise<void>;
  settleReason?: string;
  settleFailed?: boolean;
}

/** Original Task consumers; ordering and bodies remain owned by the one durable input store. */
export class SessionQueueGuidanceRegistry {
  readonly #deps: Readonly<Dependencies>;
  readonly #tasks = new Map<string, TaskOwner>();
  readonly #inputs = new Map<string, InputOwner>();
  readonly #holds = new Map<string, Promise<void>>();
  readonly #pending = new Set<Promise<void>>();
  readonly #recovery: SessionQueueGuidanceRecovery;
  #stopping = false;
  #failure: unknown;

  constructor(deps: Dependencies) {
    this.#deps = Object.freeze({ ...deps });
    this.#recovery = new SessionQueueGuidanceRecovery({
      ...this.#deps,
      assertIdle: (sessionId) => {
        if (!this.#idle(sessionId))
          throw new QueueConflictError("Original session still has a live guidance or Task owner");
      },
    });
  }

  get hasActiveWork(): boolean {
    return (
      this.#recovery.hasActiveWork ||
      this.#pending.size !== 0 ||
      [...this.#inputs.values()].some(
        ({ input, settling }) => !input.terminal && (settling !== undefined || !input.mutable),
      ) ||
      [...this.#tasks.values()].some((task) => task.closeFailed === true)
    );
  }
  get failure(): unknown {
    return this.#failure ?? this.#recovery.failure;
  }

  /** A normal live claim does not attempt cold reconciliation on the current Task. */
  async reconcileSaved(
    controls: SessionInputControls,
    grant: SessionInputControlGrant,
  ): Promise<void> {
    if (this.#idle(grant.sessionId)) await this.#recovery.recover(controls, grant);
  }

  #idle(sessionId: string): boolean {
    return (
      this.#deps.sessions.activity(sessionId) === undefined &&
      ![...this.#tasks.values()].some(({ identity }) => identity.sessionId === sessionId) &&
      ![...this.#inputs.values()].some(({ input }) => input.source.activity.sessionId === sessionId)
    );
  }

  create(identity: Readonly<SessionActivityIdentity>): SessionGuidanceConsumer {
    if (this.#stopping || this.#tasks.has(identity.taskId))
      throw new QueueConflictError("Original Task guidance owner is unavailable");
    const task: TaskOwner = { identity: Object.freeze({ ...identity }), sealed: false };
    this.#tasks.set(identity.taskId, task);
    return {
      hasPending: () =>
        this.#holds.has(identity.sessionId)
          ? [...this.#inputs.values()].some(
              ({ input }) =>
                !input.terminal &&
                JSON.stringify(input.source.activity) === JSON.stringify(task.identity),
            )
          : this.#ordered(task).some(
              ({ input, settling }) => settling === undefined && input.pending(),
            ),
      consume: async () => {
        // Re-select after every await: another connection may have edited a later unstarted item.
        for (let count = 0; count < 32; count += 1) {
          for (
            let hold = this.#holds.get(identity.sessionId);
            hold !== undefined;
            hold = this.#holds.get(identity.sessionId)
          )
            await hold;
          if (task.sealed || this.#stopping) return;
          const owner = this.#ordered(task).find(
            ({ input, settling }) => settling === undefined && input.pending(),
          );
          if (owner === undefined) return;
          try {
            await owner.input.consume();
          } finally {
            this.#retire(owner);
          }
        }
      },
      settle: (reason) => {
        task.sealed = true;
        return this.#closeTask(task, reason);
      },
    };
  }

  /** Captured before the asynchronous host mutation can replace any original revision. */
  hold(sessionId: string): () => void {
    if (this.#holds.has(sessionId)) throw new QueueConflictError("Guidance decision is pending");
    let release!: () => void;
    const original = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#holds.set(sessionId, original);
    return () => {
      if (this.#holds.get(sessionId) === original) this.#holds.delete(sessionId);
      release();
    };
  }

  assertMutable(inputId: string): void {
    const owner = this.#inputs.get(inputId);
    if (
      owner !== undefined &&
      !owner.input.terminal &&
      (!owner.input.mutable || owner.settling !== undefined)
    )
      throw new QueueConflictError("Original guidance adoption has started or remains unknown");
  }

  remove(inputId: string): void {
    this.assertMutable(inputId);
    this.#inputs.delete(inputId); // Unstarted inputs have neither a decoded body nor history IO.
  }

  async install(
    controls: SessionInputControls,
    grant: SessionInputControlGrant,
    item: QueueProjection,
  ): Promise<void> {
    const snapshot = item.snapshot;
    this.remove(snapshot.inputId);
    let assertAuthorized: () => void;
    try {
      if (snapshot.target === undefined)
        throw new QueueConflictError("Guidance has no original Task");
      assertAuthorized = controls.captureSteerCheck(
        grant,
        this.#deps.bus.permissionCeilingForTask(snapshot.target.taskId) ?? "confirm",
        snapshot.permissionCeiling,
      );
    } catch (error) {
      assertAuthorized = () => {
        throw error;
      };
    }
    const owner: InputOwner = {
      controls,
      grant,
      input: new SessionQueueGuidanceInput(
        {
          runtime: this.#deps.runtime,
          sessions: this.#deps.sessions,
          assertAuthorized,
        },
        snapshot,
      ),
    };
    this.#inputs.set(snapshot.inputId, owner);
    const identity = owner.input.source.activity;
    const task = this.#tasks.get(identity.taskId);
    if (
      this.#stopping ||
      task === undefined ||
      task.sealed ||
      JSON.stringify(task.identity) !== JSON.stringify(identity) ||
      !this.#deps.sessions.guidanceStatus(identity.sessionId).guidanceOpen
    ) {
      await this.#settle(owner, "Original Task guidance is closed; saved input was not adopted");
    }
  }

  /** Replaced grants never transfer their queued guidance to the new permission owner. */
  settleControls(controls: SessionInputControls, keep?: SessionInputControlGrant): Promise<void> {
    return this.#supervise(
      (async () => {
        for (const owner of this.#inputs.values())
          if (
            owner.controls === controls &&
            (keep === undefined ||
              (owner.grant.sessionId === keep.sessionId && owner.grant !== keep)) &&
            owner.input.mutable
          )
            await this.#settle(
              owner,
              "Original guidance authority ended; saved input was not adopted",
            );
      })(),
    );
  }

  stop(): void {
    this.#stopping = true;
    for (const owner of this.#inputs.values())
      if (owner.input.mutable) this.#settle(owner, "Daemon stopped; saved input was not adopted");
  }

  async drain(): Promise<void> {
    await this.#recovery.drain();
    // A later explicit drain retries original confirmed failures, never admission or model work.
    for (const owner of this.#inputs.values())
      if (owner.settleFailed) this.#settle(owner, owner.settleReason ?? "Original guidance drain");
    for (const task of this.#tasks.values())
      if (task.closeFailed)
        this.#closeTask(task, task.closeReason ?? "Original Task guidance drain");
    while (this.#pending.size !== 0) await Promise.all([...this.#pending]);
    if (this.hasActiveWork) throw this.#failure ?? new Error("Original guidance remains owned");
  }

  #ordered(task: TaskOwner): InputOwner[] {
    const selected: { owner: InputOwner; position: number }[] = [];
    for (const owner of this.#inputs.values()) {
      const input = owner.input;
      if (JSON.stringify(input.source.activity) !== JSON.stringify(task.identity)) continue;
      if (input.terminal) {
        this.#retire(owner);
        continue;
      }
      const current = this.#deps.runtime.admission.journal.current(
        task.identity.sessionId,
        input.source.inputId,
      );
      if (current?.snapshot.revision !== input.source.revision) {
        if (!input.mutable) throw new QueueConflictError("Started guidance revision changed");
        this.#inputs.delete(input.source.inputId);
        continue;
      }
      selected.push({ owner, position: current.position });
      if (selected.length > 32) throw new Error("Original Task exceeds the guidance input bound");
    }
    return selected
      .sort(
        (a, b) =>
          a.position - b.position ||
          a.owner.input.source.inputId.localeCompare(b.owner.input.source.inputId),
      )
      .map(({ owner }) => owner);
  }

  #settle(owner: InputOwner, reason: string): Promise<void> {
    if (owner.settleFailed && this.#deps.runtime.database.status === "ready") {
      delete owner.settling;
      delete owner.settleFailed;
    }
    owner.settleReason ??= reason;
    owner.settling ??= this.#supervise(
      owner.input.settle(reason).then(
        () => {
          this.#retire(owner);
        },
        (error: unknown) => {
          owner.settleFailed = true;
          throw error;
        },
      ),
    );
    return owner.settling;
  }

  #closeTask(task: TaskOwner, reason: string): Promise<void> {
    if (task.closeFailed && this.#deps.runtime.database.status === "ready") {
      delete task.closing;
      delete task.closeFailed;
    }
    task.closeReason ??= reason;
    task.closing ??= this.#supervise(
      (async () => {
        try {
          for (
            let hold = this.#holds.get(task.identity.sessionId);
            hold !== undefined;
            hold = this.#holds.get(task.identity.sessionId)
          )
            await hold;
          for (const owner of this.#ordered(task)) {
            for (
              let hold = this.#holds.get(task.identity.sessionId);
              hold !== undefined;
              hold = this.#holds.get(task.identity.sessionId)
            )
              await hold;
            if (this.#inputs.get(owner.input.source.inputId) === owner)
              await this.#settle(owner, reason);
          }
          if (this.#tasks.get(task.identity.taskId) === task)
            this.#tasks.delete(task.identity.taskId);
        } catch (error) {
          task.closeFailed = true;
          throw error;
        }
      })(),
    );
    return task.closing;
  }

  #retire(owner: InputOwner): void {
    const id = owner.input.source.inputId;
    if (owner.input.terminal && this.#inputs.get(id) === owner) this.#inputs.delete(id);
  }

  #supervise(original: Promise<void>): Promise<void> {
    this.#pending.add(original);
    void original.then(
      () => {
        this.#pending.delete(original);
      },
      (error: unknown) => {
        this.#pending.delete(original);
        this.#failure = error;
      },
    );
    return original;
  }
}
