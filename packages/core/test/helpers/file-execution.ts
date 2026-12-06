import { ExecutionLease } from "../../src/ant/execution-lease.js";
import type { PermissionMode } from "../../src/ant/permission.js";
import type { PheromoneBus } from "../../src/bus/bus.js";

/** Test file actions retain the real lease belonging to their original bus task. */
export class FileExecutionFixtures {
  readonly #owners = new Set<ExecutionLease>();

  get size(): number {
    return this.#owners.size;
  }

  create(
    bus: PheromoneBus,
    taskId: string,
    agentId: string,
    generation: number,
    mode: () => PermissionMode,
    signal?: AbortSignal,
  ): {
    getExecution: () => ExecutionLease;
    getExecutionPermissionMode: (owner: ExecutionLease) => PermissionMode;
  } {
    const original = new ExecutionLease({
      bus,
      taskId,
      agentId,
      generation,
      ...(signal === undefined ? {} : { signal }),
    });
    this.#owners.add(original);
    return {
      getExecution: () => original,
      getExecutionPermissionMode: (owner) => {
        if (owner !== original) throw new Error("Original file fixture owner changed");
        owner.assertFor(bus, taskId, agentId, generation);
        return mode();
      },
    };
  }

  close(): void {
    for (const owner of this.#owners) owner.close();
    this.#owners.clear();
  }
}
