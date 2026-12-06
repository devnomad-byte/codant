import type { AntRegistry, SessionManager } from "@codant/core/ant";
import { BusError, TERMINAL_STATUSES } from "@codant/core/bus";
import type { PheromoneBus } from "@codant/core/bus";

import type { SubtaskMeta } from "./scout-subtask-types.js";
import type { ScoutTaskOwner } from "./scout-task-owner.js";
import { scoutTaskFailure } from "./scout-task-owner.js";

/** Accept cancellation separately from the physical owners' terminal bookkeeping. */
export class ScoutCancellation {
  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      tasks: ScoutTaskOwner;
      sessions: SessionManager;
      shutdown: AbortSignal;
      registry: AntRegistry | undefined;
      meta: ReadonlyMap<string, SubtaskMeta>;
      antOf: (taskId: string) => string | undefined;
      hasStorageFailure: () => boolean;
      onError: (error: unknown) => void;
      onTailFailure?: (taskId: string, error: unknown) => void;
    },
  ) {}

  revoked(taskId: string, signal: AbortSignal): boolean {
    if (this.deps.shutdown.aborted || signal.aborted) return true;
    let id: string | undefined = taskId;
    while (id !== undefined) {
      const { task } = this.deps.bus.taskGet(id);
      const control = this.deps.bus.executionControl(id);
      if (control?.cancel !== undefined || control?.blocked !== undefined) return true;
      id = task.parentTaskId;
    }
    return this.deps.shutdown.aborted || signal.aborted;
  }

  /** Register original durable cancellation before the runtime's physical abort. */
  stopOwned(reason: string): unknown[] {
    const failures: unknown[] = [];
    const taskIds = new Set([
      ...this.deps.tasks.taskIds,
      ...this.deps.sessions.list().flatMap(({ taskId }) => (taskId === undefined ? [] : [taskId])),
    ]);
    for (const taskId of taskIds) {
      if (this.deps.hasStorageFailure()) break;
      try {
        const owner = this.deps.tasks.capture(taskId);
        const sessionOwner = this.deps.sessions.captureTask(taskId);
        if (owner === undefined && sessionOwner === undefined) continue;
        const identity = owner?.identity ?? sessionOwner?.identity;
        if (identity?.generation === undefined) {
          const current = this.deps.bus.executionSnapshot(taskId);
          if (
            current.status !== "pending" ||
            current.lease !== undefined ||
            current.execution?.activeAction !== undefined ||
            current.execution?.blocked !== undefined
          )
            continue;
        } else this.deps.bus.assertExecution(taskId, identity.agentId, identity.generation);
        void this.cancel(taskId, reason).catch((error: unknown) => {
          this.deps.onTailFailure?.(taskId, error);
          this.deps.onError(error);
        });
      } catch (error) {
        if (error instanceof BusError) continue;
        failures.push(error);
        this.deps.onError(error);
      }
    }
    return failures;
  }

  async cancel(taskId: string, reason: string): Promise<{ ok: boolean; converged: boolean }> {
    this.deps.shutdown.throwIfAborted();
    try {
      this.deps.bus.requestCancel(taskId, reason);
      const requestErrors: unknown[] = [];
      this.deps.tasks.finish(() => {
        const scope = this.#subtree(taskId);
        const owners = new Map([...scope].map((id) => [id, this.deps.tasks.capture(id)]));
        const sessionOwners = new Map(
          [...scope].map((id) => [id, this.deps.sessions.captureTask(id)]),
        );
        const registryControllers = new Map<string, AbortController>();
        for (const id of scope) {
          try {
            const antId = this.deps.antOf(id);
            const controller =
              antId === undefined ? undefined : this.deps.registry?.get(antId)?.abortController;
            if (controller !== undefined) registryControllers.set(id, controller);
          } catch (error) {
            requestErrors.push(error);
          }
        }
        const receipts = new Map<string, { agentId: string; generation?: number }>();
        const sessions: Promise<void>[] = [];
        for (const [id, owner] of sessionOwners) {
          if (owner !== undefined)
            sessions.push(
              owner.done.then((receipt) => {
                receipts.set(id, receipt);
              }),
            );
        }
        for (const id of scope) {
          try {
            if (TERMINAL_STATUSES.has(this.deps.bus.executionSnapshot(id).status)) continue;
            const done = this.deps.sessions.interruptTask(id, reason);
            if (done !== undefined && done !== sessionOwners.get(id)?.done)
              sessions.push(
                done.then((receipt) => {
                  receipts.set(id, receipt);
                }),
              );
          } catch (error) {
            // Synchronous abort observers can win terminal state, but cannot finish owned IO.
            let terminal = false;
            try {
              terminal =
                error instanceof BusError &&
                TERMINAL_STATUSES.has(this.deps.bus.executionSnapshot(id).status);
            } catch (check) {
              requestErrors.push(scoutTaskFailure(error, check, "中断请求及终态核对均未确认"));
              continue;
            }
            if (!terminal) requestErrors.push(error);
          }
        }
        for (const id of scope) {
          const cancellation = new Error(reason);
          for (const request of [
            () => sessionOwners.get(id)?.controller.abort(cancellation),
            () => owners.get(id)?.controller.abort(cancellation),
            () => registryControllers.get(id)?.abort(cancellation),
          ]) {
            try {
              request();
            } catch (error) {
              requestErrors.push(error);
            }
          }
        }
        return (async () => {
          const waiting = await Promise.allSettled(sessions);
          const waitErrors = waiting
            .filter((result) => result.status === "rejected")
            .map((result) => result.reason as unknown);
          for (;;) {
            const ids = this.#subtree(taskId);
            const active = [...ids]
              .map((id) => this.deps.tasks.capture(id))
              .filter((owner) => owner !== undefined);
            if (active.length === 0) break;
            await Promise.all(active.map((owner) => owner.done));
          }
          if (waitErrors.length > 0)
            throw waitErrors.reduce((primary, secondary) =>
              scoutTaskFailure(primary, secondary, "原会话等待存在未确认项"),
            );
          if (this.deps.hasStorageFailure()) return;
          const ids = this.#subtree(taskId);
          // The subtree read can notify observers; final authority reads cannot.
          const current = [...ids].map((id) => ({ id, ...this.deps.bus.executionSnapshot(id) }));
          if ([...ids].some((id) => this.deps.tasks.capture(id) !== undefined)) return;
          for (const { id, lease, execution } of current) {
            if (execution?.activeAction !== undefined || execution?.blocked !== undefined) return;
            const identity = owners.get(id)?.identity ?? receipts.get(id);
            if (
              lease !== undefined &&
              (identity?.agentId !== lease.agentId || identity.generation !== lease.generation)
            )
              return;
          }
          const root = current.find(({ id }) => id === taskId);
          if (root === undefined || TERMINAL_STATUSES.has(root.status)) return;
          this.deps.bus.cancel(taskId, reason);
        })().catch((error: unknown) => {
          this.deps.onTailFailure?.(taskId, error);
          throw error;
        });
      });
      if (requestErrors.length > 0)
        throw requestErrors.reduce((primary, secondary) =>
          scoutTaskFailure(primary, secondary, "本批取消请求存在未确认项"),
        );
    } catch (error) {
      this.deps.onError(error);
      throw error;
    }
    return { ok: true, converged: false };
  }

  #subtree(taskId: string): Set<string> {
    const tasks = this.deps.bus.state(taskId).tasks;
    const ids = new Set([taskId]);
    let size: number;
    do {
      size = ids.size;
      for (const task of tasks) {
        if (task.parentTaskId !== undefined && ids.has(task.parentTaskId)) ids.add(task.id);
      }
      for (const [id, meta] of this.deps.meta) {
        if (ids.has(meta.parentTaskId)) ids.add(id);
      }
    } while (size !== ids.size);
    return ids;
  }
}
