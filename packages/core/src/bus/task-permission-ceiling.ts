import { z } from "zod";

import type { TaskCard } from "./task.js";

/** Trusted host bound on the original root; its absence preserves legacy task execution. */
export const taskPermissionCeilingSchema = z.enum(["plan", "confirm", "auto", "full"]);
export type TaskPermissionCeiling = z.infer<typeof taskPermissionCeilingSchema>;

/** Called by creation, strict journal replay and projection reads; never supplies permission. */
export function validateTaskPermissionCeiling(task: TaskCard, command?: string): void {
  if (task.permissionCeiling === undefined) return;
  taskPermissionCeilingSchema.parse(task.permissionCeiling);
  if (
    task.id !== task.rootTaskId ||
    task.parentTaskId !== undefined ||
    task.originalDelegation !== undefined ||
    task.retryAttempt !== undefined
  )
    throw new Error("Execution permission ceiling must belong to its original root");
  if (
    command !== undefined &&
    (command !== "task.submit" ||
      task.status !== "pending" ||
      task.nextGeneration !== 0 ||
      task.lease !== undefined ||
      task.execution !== undefined ||
      task.acceptanceMet ||
      task.acceptanceEvidence !== undefined ||
      task.acceptanceGeneration !== undefined ||
      task.dependencies.length !== 0)
  )
    throw new Error("Execution permission ceiling lacks its unexecuted original creation");
}
