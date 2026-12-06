import type { PheromoneBus } from "../bus/bus.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { HookCommandExecutor, HookEngine, HookPayload } from "../hooks.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { WorkerMessageInput, WorkerMessageResult } from "./worker-types.js";
import { hookExecutionFields } from "./worker-hook-payload.js";

/** Original message/exec lease: acquired history precedes terminal commands, never a replacement turn. */
export class WorkerTurnHooks {
  readonly #startedAt = Date.now();
  readonly #identity: ReturnType<typeof hookExecutionFields>;
  #ended = false;

  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      hooks: HookEngine;
      input: WorkerMessageInput;
      agentId: string;
      workspaceRoot: string;
      execution: ExecutionLease;
      assertCurrent: () => void;
      assertSettled: () => void;
      execute: HookCommandExecutor;
    },
  ) {
    this.#identity =
      deps.hooks.entriesFor("turn_start").length + deps.hooks.entriesFor("turn_end").length === 0
        ? {}
        : Object.freeze(
            hookExecutionFields(deps.bus, deps.input.taskId, deps.agentId, deps.input.generation),
          );
  }

  #payload(event: "turn_start" | "turn_end", status?: HookPayload["status"]): HookPayload {
    const { input, workspaceRoot } = this.deps;
    return {
      hook_event_name: event,
      session_id: input.sessionId,
      cwd: workspaceRoot,
      at: Date.now(),
      ...this.#identity,
      ...(status === undefined ? {} : { status }),
      duration_ms: Date.now() - this.#startedAt,
    };
  }

  async start(): Promise<void> {
    if (this.deps.hooks.entriesFor("turn_start").length === 0) return;
    this.deps.assertCurrent();
    await this.deps.hooks.emit("turn_start", this.#payload("turn_start"), this.deps.execute);
  }

  async completed(result: WorkerMessageResult): Promise<void> {
    this.#ended = true;
    if (this.deps.hooks.entriesFor("turn_end").length === 0) return;
    // The actual host has already captured the acquired answer; its original writer confirms it.
    await this.deps.input.persistMailbox?.();
    this.deps.assertCurrent();
    this.deps.assertSettled();
    await this.deps.hooks.emit(
      "turn_end",
      { ...this.#payload("turn_end", "completed"), reply: result.reply.slice(0, 1000) },
      this.deps.execute,
    );
  }

  interrupted(): void {
    if (this.#ended || this.deps.hooks.entriesFor("turn_end").length === 0) return;
    this.#ended = true;
    this.deps.hooks.diagnose(
      "rejected",
      "原轮次已中断或失去执行权，未启动终态hook命令",
      this.#payload("turn_end", "interrupted"),
    );
  }

  async failed(): Promise<void> {
    if (this.#ended || this.deps.hooks.entriesFor("turn_end").length === 0) return;
    this.#ended = true;
    try {
      this.deps.assertCurrent();
      this.deps.assertSettled();
      if (this.deps.execution.activity.unknownEffects > 0 || this.deps.hooks.snapshot().unknown > 0)
        throw new Error("原执行结果未确认");
    } catch (cause) {
      if (cause instanceof BusStorageError) throw cause;
      this.deps.hooks.diagnose(
        "rejected",
        "原轮次执行权或资源未确认，未启动终态hook命令",
        this.#payload("turn_end", "interrupted"),
      );
      return;
    }
    const { input } = this.deps;
    input.history.push({
      role: "system",
      content: JSON.stringify({
        version: 1,
        source: "turn-failure",
        taskId: input.taskId,
        generation: input.generation,
        status: "failed",
      }),
    });
    await input.persistMailbox?.();
    this.deps.assertCurrent();
    try {
      await this.deps.hooks.emit(
        "turn_end",
        this.#payload("turn_end", "failed"),
        this.deps.execute,
      );
    } catch (cause) {
      if (cause instanceof BusStorageError) throw cause;
      // The engine/lease retain unknown original command ownership; the original turn cause wins.
      this.deps.hooks.diagnose(
        this.deps.hooks.snapshot().unknown > 0 ? "unknown" : "rejected",
        "终态hook未确认，原轮次失败和执行所有权均保留",
        this.#payload("turn_end", "failed"),
      );
    }
  }
}
