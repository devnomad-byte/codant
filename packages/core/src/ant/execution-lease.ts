import type { PheromoneBus } from "../bus/bus.js";
import { BusStorageError } from "../bus/command-draft.js";

export type ExecutionEffect =
  "file" | "command" | "hook" | "mcp" | "skill-import" | "skill-publish";
export interface ExecutionActivity {
  readonly toolCalls: number;
  readonly readOnlyCalls: number;
  readonly localCalls: number;
  readonly unclassifiedCalls: number;
  readonly rejectedPatchCalls?: number;
  readonly approvalDenied: boolean;
  readonly effects: readonly ExecutionEffect[];
  readonly failedEffects: number;
  readonly unknownEffects: number;
}

/** One live execution owns renewal; completion and task state remain its supervisor's job. */
export class ExecutionLease {
  readonly signal: AbortSignal;
  readonly #controller = new AbortController();
  #timer: ReturnType<typeof setInterval> | undefined;
  #failure: Error | undefined;
  #closed = false;
  #toolCalls = 0;
  #activities = new Set<number>();
  readonly #rejectedPatches = new Set<number>();
  #readOnlyCalls = 0;
  #localCalls = 0;
  #effectCalls = 0;
  #failedEffects = 0;
  #unknownEffects = 0;
  #effects = new Map<string, ExecutionEffect>();
  #effectKinds = new Set<ExecutionEffect>();
  readonly #successfulFileActions = new Set<string>();
  #fileActionHistoryOverflow = false;
  #approvalDenied = false;
  #effectOverflow = false;

  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      taskId: string;
      agentId: string;
      generation: number;
      signal?: AbortSignal;
      onFatal?: (error: Error) => void;
    },
  ) {
    this.signal =
      deps.signal === undefined
        ? this.#controller.signal
        : AbortSignal.any([deps.signal, this.#controller.signal]);
    this.assertCurrent();
    this.#timer = setInterval(() => {
      try {
        this.assertCurrent();
        deps.bus.renew(deps.taskId, deps.agentId, deps.generation);
      } catch (error) {
        this.#fail(error);
      }
    }, 30_000);
    this.#timer.unref?.();
    this.signal.addEventListener("abort", this.#clearTimer, { once: true });
  }

  get failure(): Error | undefined {
    return this.#failure;
  }

  get taskId(): string {
    return this.deps.taskId;
  }

  /** Original immutable admission identity, never a re-read of a newer task claim. */
  get generation(): number {
    return this.deps.generation;
  }

  /** Bounded host facts survive close; they never authorize an action or establish acceptance. */
  get activity(): ExecutionActivity {
    return Object.freeze({
      toolCalls: this.#toolCalls,
      readOnlyCalls: this.#readOnlyCalls,
      localCalls: this.#localCalls,
      unclassifiedCalls:
        this.#toolCalls - this.#readOnlyCalls - this.#localCalls - this.#effectCalls,
      ...(this.#rejectedPatches.size === 0
        ? {}
        : { rejectedPatchCalls: this.#rejectedPatches.size }),
      approvalDenied: this.#approvalDenied,
      effects: Object.freeze([...this.#effectKinds]),
      failedEffects: this.#failedEffects,
      unknownEffects: this.#unknownEffects + this.#effects.size + Number(this.#effectOverflow),
    });
  }

  beginToolActivity(): number {
    this.assertCurrent();
    const token = ++this.#toolCalls;
    if (this.#activities.size < 128) this.#activities.add(token);
    return token;
  }

  recordSafeActivity(token: number, kind: "read-only" | "local"): void {
    this.assertCurrent();
    if (!this.#activities.delete(token)) return;
    this.#rejectedPatches.delete(token);
    if (kind === "read-only") this.#readOnlyCalls++;
    else this.#localCalls++;
  }

  /** A host-side syntax refusal explains this call without removing it from the safety gate. */
  recordRejectedPatch(token: number): void {
    this.assertCurrent();
    if (this.#activities.has(token)) this.#rejectedPatches.add(token);
  }

  recordApprovalDenied(): void {
    this.#approvalDenied = true;
  }

  recordEffect(kind: ExecutionEffect, actionId: string, token?: number): void {
    this.assertCurrent();
    this.#effectKinds.add(kind);
    if (token !== undefined && this.#activities.delete(token)) {
      this.#rejectedPatches.delete(token);
      this.#effectCalls++;
    }
    if (this.#effects.has(actionId)) return;
    if (this.#effects.size < 128) this.#effects.set(actionId, kind);
    else this.#effectOverflow = true;
  }

  /** The original acquired receipt is retained even if cancellation follows the physical action. */
  recordEffectOutcome(actionId: string, outcome: "succeeded" | "failed" | "unknown"): void {
    const kind = this.#effects.get(actionId);
    if (kind === undefined) return;
    this.#effects.delete(actionId);
    if (outcome === "failed") this.#failedEffects++;
    if (outcome === "unknown") this.#unknownEffects++;
    if (kind === "file" && outcome === "succeeded") {
      if (this.#successfulFileActions.size < 128) this.#successfulFileActions.add(actionId);
      else if (!this.#successfulFileActions.has(actionId)) this.#fileActionHistoryOverflow = true;
    }
  }

  /** Action identities from this lease's observed file outcomes, never caller-provided IDs. */
  successfulFileActionIds(): ReadonlySet<string> {
    this.assertCurrent();
    if (this.#fileActionHistoryOverflow) throw new Error("原文件动作超过差异核对预算。");
    return new Set(this.#successfulFileActions);
  }

  assertFor(bus: PheromoneBus, taskId: string, agentId: string, generation: number): void {
    if (
      bus !== this.deps.bus ||
      taskId !== this.deps.taskId ||
      agentId !== this.deps.agentId ||
      generation !== this.deps.generation
    )
      throw new Error("Execution lease owner does not match this execution");
    this.assertCurrent();
  }

  assertCurrent(): void {
    if (this.#failure) throw this.#failure;
    if (this.#closed) throw new Error("Execution lease owner is closed");
    try {
      this.signal.throwIfAborted();
      this.deps.bus.assertExecution(this.deps.taskId, this.deps.agentId, this.deps.generation);
    } catch (error) {
      this.#fail(error);
      throw this.#failure;
    }
  }

  #clearTimer = (): void => {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  };

  #fail(error: unknown): void {
    if (this.#failure) return;
    this.#failure = error instanceof Error ? error : new Error(String(error));
    this.#controller.abort(this.#failure);
    this.#clearTimer();
    if (this.#failure instanceof BusStorageError) {
      try {
        this.deps.onFatal?.(this.#failure);
      } catch {
        /* Preserve the storage cause even if its observer fails. */
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearTimer();
    this.signal.removeEventListener("abort", this.#clearTimer);
    this.#controller.abort(new Error("Execution lease owner closed"));
  }
}
