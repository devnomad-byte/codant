import type { PheromoneBus } from "../bus/bus.js";
import { BusError } from "../bus/signals.js";
import { ConfigError } from "../model/types.js";
import { constrainPermissionMode } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import type { SessionEntry } from "./session-types.js";
import type { SessionOperations } from "./session-operations.js";
import type { SessionTurnSupervisor } from "./session-turn-supervisor.js";
import type { SessionActivityIdentity } from "./session-activity.js";

export type SessionPermissionSnapshot =
  | {
      readonly sessionId: string;
      readonly sessionMode: PermissionMode;
      readonly state: "idle" | "unconfirmed";
    }
  | {
      readonly sessionId: string;
      readonly sessionMode: PermissionMode;
      readonly state: "active";
      readonly identity: SessionActivityIdentity;
      readonly ceiling: PermissionMode | null;
      readonly effective: PermissionMode;
    };

/** Lifecycle absence is distinct from configuration, storage and shutdown failures. */
export class SessionUnavailableError extends ConfigError {
  constructor(readonly sessionId: string) {
    super(`会话不存在或正在退出：${sessionId}`);
  }
}

/** Existing Session mode/status owner; task execution reads its immutable original root cap. */
export class SessionPermissionModes {
  constructor(
    private readonly source: {
      readonly signal: AbortSignal;
      readonly entries: ReadonlyMap<string, SessionEntry>;
      readonly exits: ReadonlyMap<string, Promise<void>>;
      readonly bus: PheromoneBus;
      readonly operations: SessionOperations;
      readonly turns: SessionTurnSupervisor;
    },
  ) {}

  get(sessionId: string): PermissionMode {
    this.source.signal.throwIfAborted();
    const entry = this.source.entries.get(sessionId);
    if (entry === undefined || this.source.exits.has(sessionId))
      throw new SessionUnavailableError(sessionId);
    return entry.permissionMode;
  }

  /** Worker execution sees the original turn cap; status still reports the live session setting. */
  forWorker(sessionId: string): PermissionMode {
    const live = this.get(sessionId);
    const entry = this.source.entries.get(sessionId);
    if (entry === undefined) throw new SessionUnavailableError(sessionId);
    if (entry.session.executionOrigin === "exec") return live;
    const taskId = entry.session.taskId;
    if (taskId === undefined) {
      if (this.source.turns.hasEntry(entry))
        throw new ConfigError("原会话任务身份未确认，不能继承现场权限。");
      return live;
    }
    return constrainPermissionMode(live, this.source.turns.executionMode(taskId, entry));
  }

  status(sessionId: string): { sessionId: string; busy: boolean; permissionMode: PermissionMode } {
    const permissionMode = this.get(sessionId);
    return {
      sessionId,
      busy:
        this.source.operations.hasQueued(sessionId) ||
        this.source.turns.hasEntry(this.source.entries.get(sessionId)),
      permissionMode,
    };
  }

  /** Observation only: capture the actual turn owner and recheck it after reading the root. */
  snapshot(sessionId: string): SessionPermissionSnapshot {
    const sessionMode = this.get(sessionId);
    const entry = this.source.entries.get(sessionId);
    if (entry === undefined) throw new SessionUnavailableError(sessionId);
    const revision = entry.permissionModeRevision;
    const activity = this.source.turns.activity(entry);
    const unknown = (): SessionPermissionSnapshot => {
      if (this.source.entries.get(sessionId) !== entry)
        throw new SessionUnavailableError(sessionId);
      return { sessionId, sessionMode: this.get(sessionId), state: "unconfirmed" };
    };
    if (activity === undefined)
      return this.source.operations.hasQueued(sessionId)
        ? unknown()
        : { sessionId, sessionMode, state: "idle" };
    if (activity.phase !== "running" || activity.identity === undefined) return unknown();
    const identity = activity.identity;
    if (!entry.rootTaskIds.has(identity.taskId)) return unknown();
    const owner = this.source.turns.captureTask(identity.taskId);
    if (
      owner === undefined ||
      owner.execution === undefined ||
      owner.execution.signal.aborted ||
      owner.returned
    )
      return unknown();
    try {
      this.source.bus.assertExecution(identity.taskId, identity.agentId, identity.generation);
      const proof = this.source.bus.executionSnapshot(identity.taskId);
      if (
        (proof.status !== "claimed" && proof.status !== "running") ||
        proof.lease?.agentId !== identity.agentId ||
        proof.lease.generation !== identity.generation ||
        proof.execution?.cancel !== undefined ||
        proof.execution?.blocked !== undefined
      )
        return unknown();
    } catch (error) {
      if (error instanceof BusError) return unknown();
      throw error;
    }
    const original = this.source.turns.executionMode(identity.taskId, entry);
    const root = this.source.bus.permissionCeilingForTask(identity.taskId);
    const current = this.source.turns.activity(entry);
    const currentOwner = this.source.turns.captureTask(identity.taskId);
    if (
      this.source.signal.aborted ||
      this.source.exits.has(sessionId) ||
      this.source.entries.get(sessionId) !== entry ||
      entry.permissionModeRevision !== revision ||
      entry.permissionMode !== sessionMode ||
      currentOwner?.done !== owner.done ||
      currentOwner.execution !== owner.execution ||
      owner.execution.signal.aborted ||
      currentOwner.returned ||
      current?.phase !== "running" ||
      current.identity?.taskId !== identity.taskId ||
      current.identity.agentId !== identity.agentId ||
      current.identity.generation !== identity.generation
    )
      throw new ConfigError("原会话权限快照已变化，请重新查询。");
    const ceiling = original === undefined ? root : constrainPermissionMode(original, root);
    return {
      sessionId,
      sessionMode,
      state: "active",
      identity,
      ceiling: ceiling ?? null,
      effective: constrainPermissionMode(sessionMode, ceiling),
    };
  }

  observe(sessionId: string, onChange: () => void): () => void {
    this.get(sessionId);
    return this.source.operations.observe(sessionId, onChange);
  }

  set(sessionId: string, mode: PermissionMode): void {
    this.get(sessionId);
    const entry = this.source.entries.get(sessionId);
    if (entry !== undefined && entry.permissionMode !== mode) {
      entry.permissionMode = mode;
      entry.permissionModeRevision = {};
      this.source.operations.notify(sessionId);
    }
  }

  forTask(rootTaskId: string): PermissionMode | undefined {
    this.source.signal.throwIfAborted();
    for (const entry of this.source.entries.values()) {
      if (entry.rootTaskIds.has(rootTaskId)) {
        const original =
          entry.session.executionOrigin === "exec"
            ? undefined
            : this.source.turns.executionMode(rootTaskId, entry);
        return constrainPermissionMode(
          constrainPermissionMode(this.get(entry.session.id), original),
          this.source.bus.permissionCeilingForTask(rootTaskId),
        );
      }
    }
    return undefined;
  }
}
