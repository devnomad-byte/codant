import { setTimeout as delay } from "node:timers/promises";
import type { PheromoneBus } from "@codant/core/bus";
import type { SessionManager } from "@codant/core/ant";
import type { DesktopTurnFactory } from "@codant/core/desktop/turn";
import { DesktopAccess } from "./desktop-access.js";
import type { DesktopStatusResponse } from "./desktop-protocol.js";

const INTERACTIVE_CLOSE_MS = 5000;

/** Runtime retains original helpers after connection loss until their physical close is confirmed. */
export class DesktopRuntime {
  readonly #accesses = new Set<DesktopAccess>();
  readonly #listeners = new Set<(sessionId: string) => void>();
  #stopped = false;
  constructor(
    private readonly bus: PheromoneBus,
    private readonly sessions: SessionManager,
  ) {}

  acquire(connection: object, sessionId: string, assertConnection: () => void): DesktopAccess {
    assertConnection();
    if (this.#stopped) throw new Error("宿主访问运行时已停止。");
    const original = this.sessions.get(sessionId);
    if (original === undefined || original.session.executionOrigin === "exec")
      throw new Error("宿主访问需要原交互会话。");
    for (const access of this.#accesses) {
      if (!access.hasActiveWork) this.#accesses.delete(access);
      else if (access.host.connection === connection) {
        if (access.host.sessionId !== sessionId) throw new Error("请先停止原会话的宿主访问。");
        return access;
      }
    }
    if (this.#accesses.size >= 64) throw new Error("原宿主访问资源尚未关闭，已达到容量上限。");
    const access = new DesktopAccess({
      connection,
      sessionId,
      bus: this.bus,
      changed: () => {
        for (const listener of this.#listeners) listener(sessionId);
      },
      assertCurrent: () => {
        assertConnection();
        if (this.#stopped || this.sessions.get(sessionId) !== original)
          throw new Error("原宿主授权会话已失效。");
      },
    });
    this.#accesses.add(access);
    return access;
  }

  factory(
    connection: object,
    sessionId: string,
    submissionId: string,
  ): DesktopTurnFactory | undefined {
    for (const access of this.#accesses)
      if (access.host.connection === connection && access.host.sessionId === sessionId)
        return access.factory(sessionId, submissionId);
    return undefined;
  }
  observe(listener: (sessionId: string) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  status(connection: object, sessionId: string): DesktopStatusResponse {
    this.sessions.status(sessionId);
    return {
      sessionId,
      accesses: [...this.#accesses]
        .filter((access) => access.host.sessionId === sessionId && access.hasActiveWork)
        .map((access) => access.status(connection)),
    };
  }
  /** A local client may revoke another owner's access, but never acquire its execution binding. */
  async revoke(
    sessionId: string,
    accessId: string | undefined,
    waitForClose: boolean,
    interactive = false,
  ): Promise<void> {
    const accesses = [...this.#accesses].filter(
      (access) =>
        access.host.sessionId === sessionId && (accessId === undefined || access.id === accessId),
    );
    let retainedSelection = false;
    for (const access of accesses) {
      if (access.revoke(interactive && waitForClose)) retainedSelection = true;
    }
    if (!waitForClose) return;
    const closing = Promise.all(accesses.map((access) => access.drain()));
    if (!retainedSelection) {
      await closing;
      return;
    }
    // Only the RPC wait ends here. The original access continues to own and publish its closure.
    const timer = new AbortController();
    try {
      await Promise.race([
        closing,
        delay(INTERACTIVE_CLOSE_MS, undefined, { ref: false, signal: timer.signal }).then(() => {
          throw new Error("原系统授权窗口尚未确认关闭");
        }),
      ]);
    } finally {
      timer.abort();
    }
  }
  releaseConnection(connection: object): Promise<void> {
    const accesses = [...this.#accesses].filter((access) => access.host.connection === connection);
    for (const access of accesses) access.revoke();
    return Promise.all(accesses.map((access) => access.drain())).then(() => undefined);
  }
  get hasActiveWork(): boolean {
    return [...this.#accesses].some((access) => access.hasActiveWork);
  }
  stop(): void {
    this.#stopped = true;
    for (const access of this.#accesses) access.revoke();
  }
  async drain(): Promise<void> {
    const results = await Promise.allSettled([...this.#accesses].map((access) => access.drain()));
    const failures = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason as unknown);
    if (failures.length) throw new AggregateError(failures, "原宿主访问仍有未确认关闭的资源。");
  }
}
