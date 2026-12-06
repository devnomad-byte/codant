import type { HookDiagnostic } from "@codant/core/hooks";

import { hookDiagnosticNotificationSchema } from "./hook-diagnostic-protocol.js";

interface HookDiagnosticSource {
  observeHookDiagnostics?(observer: (value: HookDiagnostic) => void): () => void;
  snapshotHookDiagnostics?(): readonly HookDiagnostic[];
}

/** One connection observes the exact daemon owner and only its original accepted scene. */
export class HookDiagnostics {
  readonly #roots = new Set<string>();
  readonly #seen = new Set<number>();
  #unsubscribe: (() => void) | undefined;
  #unavailable = false;
  #disposed = false;

  constructor(
    private readonly deps: {
      source: HookDiagnosticSource | undefined;
      sessionId(): string | undefined;
      initialized(): boolean;
      send(value: unknown): boolean;
    },
  ) {
    if (deps.source?.observeHookDiagnostics !== undefined) {
      try {
        this.#unsubscribe = deps.source.observeHookDiagnostics((value) => this.#emit(value));
      } catch {
        this.#unavailable = true;
      }
    }
  }

  accepted(receipt: { rootTaskId: string }): void {
    this.#roots.add(receipt.rootTaskId);
    const oldest = this.#roots.values().next().value;
    if (this.#roots.size > 64 && oldest !== undefined) this.#roots.delete(oldest);
    this.refresh();
  }

  refresh(): void {
    if (this.#disposed || !this.deps.initialized()) return;
    try {
      if (this.#unavailable) {
        this.deps.send({
          jsonrpc: "2.0",
          method: "hook/diagnostic",
          params: {
            seq: 0,
            at: Math.floor(Date.now() / 1000),
            phase: "rejected",
            message: "hook 状态暂不可读；原任务仍由原执行所有者处理，请检查服务日志。",
          },
        });
        this.#unavailable = false;
      }
      for (const value of (this.deps.source?.snapshotHookDiagnostics?.() ?? []).slice(-64))
        this.#emit(value);
    } catch {
      this.#unavailable = true;
    }
  }

  #emit(value: HookDiagnostic): void {
    if (this.#disposed || !this.deps.initialized() || this.#seen.has(value.seq)) return;
    const configuration =
      value.sessionId === undefined && value.taskId === undefined && value.rootTaskId === undefined;
    const sessionId = this.deps.sessionId();
    const sameSession = sessionId !== undefined && value.sessionId === sessionId;
    const sameRoot = value.rootTaskId !== undefined && this.#roots.has(value.rootTaskId);
    if (!configuration && !sameSession && !sameRoot) return;
    const parsed = hookDiagnosticNotificationSchema.safeParse({
      seq: value.seq,
      at: Math.floor(value.at / 1000),
      phase: value.phase,
      message: value.message,
      ...(value.event === undefined ? {} : { event: value.event }),
      ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
      ...(value.taskId === undefined ? {} : { taskId: value.taskId }),
      ...(value.rootTaskId === undefined ? {} : { rootTaskId: value.rootTaskId }),
    });
    if (!parsed.success) return;
    try {
      if (this.deps.send({ jsonrpc: "2.0", method: "hook/diagnostic", params: parsed.data })) {
        this.#seen.add(value.seq);
        const oldest = this.#seen.values().next().value;
        if (this.#seen.size > 64 && oldest !== undefined) this.#seen.delete(oldest);
      }
    } catch {
      this.#unavailable = true;
    }
  }

  dispose(): void {
    this.#disposed = true;
    try {
      this.#unsubscribe?.();
    } catch {
      /* Observer closure cannot change task ownership. */
    }
    this.#unsubscribe = undefined;
    this.#roots.clear();
    this.#seen.clear();
  }
}
