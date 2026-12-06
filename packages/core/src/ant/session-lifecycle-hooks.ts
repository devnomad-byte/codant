import { ConfigError } from "../model/types.js";
import type { HookDiagnostic, HookEngine, HookEvent, HookPayload } from "../hooks.js";
import { LifecycleHookOwner } from "./lifecycle-hook-owner.js";
import type { LifecycleHookSource } from "./lifecycle-hook-owner.js";
import type { SessionEntry, SessionManagerDeps } from "./session-types.js";
import type { ApprovalExecution } from "./worker-types.js";
import { constrainPermissionMode } from "./permission.js";

/** Lifecycle commands remain owned by this original manager and original resident. */
export class SessionLifecycleHooks {
  readonly #owner: LifecycleHookOwner;
  readonly #ends = new WeakMap<SessionEntry, Promise<void>>();

  constructor(
    private readonly deps: SessionManagerDeps,
    private readonly hooks: HookEngine,
    private readonly signal: AbortSignal,
    private readonly entries: Map<string, SessionEntry>,
    onFatal: (error: Error) => void,
  ) {
    this.#owner = new LifecycleHookOwner({
      bus: deps.bus,
      hooks,
      ...(deps.writeScope === undefined ? {} : { writeScope: deps.writeScope }),
      ...(deps.bindLifecycleHook === undefined ? {} : { bindSource: deps.bindLifecycleHook }),
      onFatal,
    });
  }

  get hasActiveWork(): boolean {
    return this.#owner.hasActiveWork;
  }

  assertReady(entry: SessionEntry): void {
    this.#owner.assertSettledFor({ sessionId: entry.session.id });
  }

  idle(entry: SessionEntry): boolean {
    try {
      this.assertReady(entry);
      return true;
    } catch {
      return false;
    }
  }

  source(entry: SessionEntry): LifecycleHookSource {
    const capture = entry.scout.lifecycleHookSource;
    if (capture === undefined)
      throw new ConfigError("原会话未提供生命周期命令能力，未猜测或借用权限");
    const original = capture.call(entry.scout, entry.session.id, entry.permissionMode);
    const assertCurrent = (): void => {
      this.signal.throwIfAborted();
      if (this.entries.get(entry.session.id) !== entry)
        throw new ConfigError("原生命周期会话归属已变化");
      original.assertCurrent();
    };
    assertCurrent();
    return Object.freeze({
      ...original,
      assertCurrent,
      currentMode: () => {
        assertCurrent();
        return constrainPermissionMode(original.mode, entry.permissionMode);
      },
    });
  }

  approvalSource(identity: ApprovalExecution): LifecycleHookSource | undefined {
    for (const entry of this.entries.values()) {
      const execution = entry.execution;
      if (execution === undefined || execution.taskId !== identity.taskId) continue;
      execution.assertFor(this.deps.bus, identity.taskId, identity.agentId, identity.generation);
      const capture = entry.scout.lifecycleHookSource;
      if (capture === undefined) return undefined;
      // The active turn may have a stricter admission ceiling than the live Session setting.
      const original = capture.call(entry.scout, entry.session.id, undefined, execution);
      const assertCurrent = (): void => {
        if (this.entries.get(entry.session.id) !== entry || entry.execution !== execution)
          throw new ConfigError("原审批会话执行归属已变化");
        execution.assertFor(this.deps.bus, identity.taskId, identity.agentId, identity.generation);
        original.assertCurrent();
      };
      assertCurrent();
      return Object.freeze({
        ...original,
        assertCurrent,
        currentMode: () => {
          assertCurrent();
          return constrainPermissionMode(entry.permissionMode, original.currentMode?.() ?? "plan");
        },
      });
    }
    return undefined;
  }

  async started(sessionId: string): Promise<void> {
    if (this.hooks.entriesFor("session_start").length === 0) return;
    const entry = this.entries.get(sessionId);
    if (entry === undefined) throw new ConfigError("原生命周期会话未登记");
    try {
      await this.#owner.run("session_start", this.source(entry));
    } catch (cause) {
      this.hooks.diagnose(
        "unknown",
        "会话已登记，生命周期通知未确认；原会话和资源保留",
        this.#payload(entry, "session_start"),
      );
      // The accepted session remains discoverable. Unknown hook ownership blocks its next turn.
      this.signal.throwIfAborted();
      if (this.entries.get(entry.session.id) !== entry)
        throw new ConfigError("原会话登记已变化，生命周期通知未确认", { cause });
    }
  }

  ended(entry: SessionEntry): Promise<void> {
    const original = this.#ends.get(entry);
    if (original !== undefined) return original;
    if (this.hooks.entriesFor("session_end").length === 0) return Promise.resolve();
    const ending = Promise.resolve().then(() => this.#owner.run("session_end", this.source(entry)));
    this.#ends.set(entry, ending);
    void ending.catch(() => undefined);
    return ending;
  }

  #payload(entry: SessionEntry, event: HookEvent): HookPayload {
    return {
      hook_event_name: event,
      session_id: entry.session.id,
      cwd: entry.session.workspaceRoot,
      workspace_root: entry.session.workspaceRoot,
      at: Date.now(),
    };
  }

  snapshot(sessionId: string): readonly HookDiagnostic[] {
    if (!this.entries.has(sessionId)) throw new ConfigError("原诊断会话不存在");
    return this.hooks.snapshot().diagnostics.filter((value) => value.sessionId === sessionId);
  }

  observe(sessionId: string, observer: (value: HookDiagnostic) => void): () => void {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) throw new ConfigError("原诊断会话不存在");
    return this.hooks.observe((value) => {
      if (this.entries.get(sessionId) === entry && value.sessionId === sessionId) observer(value);
    });
  }

  stop(): void {
    this.#owner.stop();
  }
  drain(): Promise<void> {
    return this.#owner.drain();
  }
}
