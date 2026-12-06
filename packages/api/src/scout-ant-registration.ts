import type { AntHandle, AntRegistry, QueenAnt } from "@codant/core/ant";

import type { ScoutTaskOwner } from "./scout-task-owner.js";

/** The existing TaskOwner owns every root and prepared child registration. */
export class ScoutAntRegistration {
  constructor(
    private readonly deps: {
      registry: AntRegistry | undefined;
      queen: QueenAnt | undefined;
      tasks: ScoutTaskOwner;
      ownedAnts: Set<string>;
      shutdown: AbortSignal;
      onError: (error: unknown) => void;
    },
  ) {}

  register(taskId: string, caste: string, parent?: string): AntHandle | undefined {
    const { registry, queen, tasks, ownedAnts, shutdown } = this.deps;
    if (shutdown.aborted || registry === undefined) return undefined;
    try {
      const handle = queen?.spawn(caste, parent) ?? registry.register(caste, parent);
      if (parent === undefined && shutdown.aborted) {
        handle.abortController.abort();
        registry.unregister(handle.id, "shutdown");
        return undefined;
      }
      ownedAnts.add(handle.id);
      tasks.bindAnt(taskId, handle.id);
      if (parent === undefined) this.running(handle);
      return handle;
    } catch (error) {
      this.deps.onError(error);
      throw error;
    }
  }

  running(handle: AntHandle): void {
    this.deps.registry?.setStatus(handle.id, "running");
    if (!this.deps.shutdown.aborted) this.deps.registry?.setDetail(handle.id, "围猎任务中");
  }

  unregister(antId: string | undefined, reason: string): void {
    if (antId === undefined) return;
    this.deps.registry?.unregister(antId, reason);
    this.deps.ownedAnts.delete(antId);
  }
}
