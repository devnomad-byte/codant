import { z } from "zod";

import type { InternalFact } from "./journal.js";
import type { TaskCard } from "./task.js";

/** Original user input identity belongs only to the root's immutable creation fact. */
export const sessionSubmissionSchema = z.strictObject({
  version: z.literal(1),
  submissionId: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  sessionId: z.string().min(1).max(256),
  kind: z.enum(["message", "parallel"]),
  requestFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SessionSubmission = z.infer<typeof sessionSubmissionSchema>;

export function validateSessionSubmissionTask(task: TaskCard, command?: string): void {
  if (task.sessionSubmission === undefined) return;
  sessionSubmissionSchema.parse(task.sessionSubmission);
  if (
    task.rootTaskId !== task.id ||
    task.parentTaskId !== undefined ||
    task.originalDelegation !== undefined ||
    task.retryAttempt !== undefined
  )
    throw new Error("Session submission must belong to its original root");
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
    throw new Error("Session submission lacks its unexecuted original creation");
}

/** Reused by transaction preparation, recovery and fixed-prefix query validation. */
export function recordSessionSubmission(task: TaskCard, submissions: Map<string, string>): void {
  validateSessionSubmissionTask(task);
  const submissionId = task.sessionSubmission?.submissionId;
  if (submissionId === undefined) return;
  if (submissions.has(submissionId))
    throw new Error(`Duplicate session submission '${submissionId}'`);
  submissions.set(submissionId, task.id);
}

export function validateSessionSubmissionBatch(
  facts: readonly InternalFact[],
  tasks: Iterable<TaskCard>,
): void {
  const created = facts.filter(
    (fact) => fact.kind === "task.create" && fact.task.sessionSubmission !== undefined,
  );
  if (created.length === 0) return;
  const submissions = new Map<string, string>();
  for (const task of tasks) recordSessionSubmission(task, submissions);
  for (const fact of created)
    if (fact.kind === "task.create") recordSessionSubmission(fact.task, submissions);
}
