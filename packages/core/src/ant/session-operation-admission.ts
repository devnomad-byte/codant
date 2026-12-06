import { ConfigError } from "../model/types.js";
import type { SessionOperation, SessionOperations } from "./session-operations.js";
import type { PermissionMode } from "./permission.js";
import type { ScoutSession, SessionEntry } from "./session-types.js";

type OperationOptions = NonNullable<Parameters<SessionOperations["admit"]>[2]>;

/** Private producer evidence, never a request field or a persisted authorization. */
export interface SessionModeSnapshot {
  readonly entry: SessionEntry;
  readonly session: ScoutSession;
  readonly mode: PermissionMode;
  readonly revision: object;
}
export interface SessionModeAdmission {
  readonly entry: SessionEntry;
  original?: SessionModeSnapshot;
}

/** Original lifecycle checks and synchronous durable-queue admission, independent of authority. */
export class SessionOperationAdmission {
  constructor(
    private readonly operations: SessionOperations,
    private readonly lifecycle: {
      readonly signal: AbortSignal;
      readonly entries: ReadonlyMap<string, SessionEntry>;
      readonly exits: ReadonlyMap<string, Promise<void>>;
      readonly closed: (entry: SessionEntry) => boolean;
      readonly assertReady: (entry: SessionEntry) => void;
      readonly recover: (entry: SessionEntry, assertCurrent: () => void) => Promise<void>;
    },
    private readonly assertLegacySessionInput?: (sessionId: string) => void,
  ) {}

  /** Root evidence and lifecycle recovery do not request permission to execute another input. */
  assertReady(sessionId: string): void {
    this.lifecycle.signal.throwIfAborted();
    if (this.lifecycle.exits.has(sessionId)) throw new ConfigError(`会话正在退出：${sessionId}`);
    const entry = this.lifecycle.entries.get(sessionId);
    if (entry !== undefined && this.lifecycle.closed(entry))
      throw new ConfigError(`会话接收者已封口，原关闭尚未确认：${sessionId}`);
    if (entry !== undefined) this.lifecycle.assertReady(entry);
  }

  async enqueue<T>(sessionId: string, operation: () => T | Promise<T>): Promise<T> {
    return this.admit(sessionId, operation).result;
  }

  /** managed is an internal producer choice; neither input payloads nor public controls set it. */
  admit<T>(
    sessionId: string,
    operation: () => T | Promise<T>,
    options: OperationOptions = {},
    managed = false,
    modeAdmission?: SessionModeAdmission,
  ): SessionOperation<T> {
    this.assertReady(sessionId);
    const entry = this.lifecycle.entries.get(sessionId);
    const assertCurrent = (): void => {
      this.lifecycle.signal.throwIfAborted();
      if (this.lifecycle.entries.get(sessionId) !== entry)
        throw new ConfigError(`原受理会话归属已变化：${sessionId}`);
      if (entry !== undefined) {
        // A terminal FIFO node seals new admission, not its already accepted predecessors.
        if (this.lifecycle.closed(entry) && !this.lifecycle.exits.has(sessionId))
          throw new ConfigError(`会话接收者已封口，原关闭尚未确认：${sessionId}`);
        this.lifecycle.assertReady(entry);
      }
    };
    if (!managed) this.assertLegacySessionInput?.(sessionId);
    // The host guard can synchronously request exit or replace the entry before registration.
    this.assertReady(sessionId);
    assertCurrent();
    let snapshot: SessionModeSnapshot | undefined;
    if (modeAdmission !== undefined) {
      if (
        entry === undefined ||
        entry !== modeAdmission.entry ||
        entry.session.executionOrigin === "exec" ||
        modeAdmission.original !== undefined ||
        typeof entry.permissionModeRevision !== "object" ||
        entry.permissionModeRevision === null
      )
        throw new ConfigError("普通会话输入缺原模式受理身份，未开始任务。");
      snapshot = Object.freeze({
        entry,
        session: entry.session,
        mode: entry.permissionMode,
        revision: entry.permissionModeRevision,
      });
      modeAdmission.original = snapshot;
    }
    const beforeStart = options.beforeStart;
    const node = this.operations.admit(sessionId, operation, {
      ...options,
      beforeStart: () => {
        assertCurrent();
        if (!managed) this.assertLegacySessionInput?.(sessionId);
        beforeStart?.();
        assertCurrent();
      },
    });
    if (snapshot !== undefined) {
      try {
        this.assertReady(sessionId);
        assertCurrent();
        if (
          snapshot.entry.session !== snapshot.session ||
          snapshot.entry.permissionMode !== snapshot.mode ||
          snapshot.entry.permissionModeRevision !== snapshot.revision
        )
          throw new ConfigError("原模式在输入受理期间变化，未开始任务。");
      } catch (error) {
        if (!node.withdraw(error) && node.state !== "withdrawn")
          throw new ConfigError("原输入受理变化且撤回未确认，保留原节点。", { cause: error });
        throw error;
      }
    }
    return node;
  }

  /** Restore owns one paused control node; only original storage may recover its predecessors. */
  async restore<T>(
    sessionId: string,
    operation: () => T | Promise<T>,
    beforeRecover?: (entry: SessionEntry, assertCurrent: () => void) => unknown,
  ): Promise<T> {
    this.assertReady(sessionId);
    const entry = this.lifecycle.entries.get(sessionId),
      session = entry?.session,
      writer = entry?.historyWriter;
    const assertCurrent = (): void => {
      this.assertReady(sessionId);
      if (node.state === "withdrawn") throw new ConfigError("原恢复控制已撤回，未确认另一操作。");
      if (
        this.lifecycle.entries.get(sessionId) !== entry ||
        (entry !== undefined && (entry.session !== session || entry.historyWriter !== writer))
      )
        throw new ConfigError(`原恢复会话或历史owner已变化：${sessionId}`);
    };
    const node = this.operations.admit(sessionId, operation, {
      paused: true,
      beforeStart: assertCurrent,
    });
    node.prioritize();
    try {
      if (entry !== undefined) {
        // Invalid request preflight withdraws only this control, never poisons a healthy predecessor.
        assertCurrent();
        await beforeRecover?.(entry, assertCurrent);
        assertCurrent();
        await this.operations.recoverBefore(sessionId, node, async () => {
          assertCurrent();
          await this.lifecycle.recover(entry, assertCurrent);
          assertCurrent();
        });
        assertCurrent();
      }
      assertCurrent();
      if (!node.resume()) throw new ConfigError("原恢复控制已撤回，未派发另一操作。");
      return await node.result;
    } catch (error) {
      node.withdraw(error);
      throw error;
    }
  }
}
