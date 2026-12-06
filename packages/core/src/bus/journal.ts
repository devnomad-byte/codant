import { z } from "zod";

import { PHEROMONE_TYPES } from "./signals.js";
import { executionControlSchema } from "./execution-state.js";
import { TASK_STATUSES, TERMINAL_STATUSES } from "./task.js";
import { sessionSubmissionSchema, validateSessionSubmissionTask } from "./session-submission.js";
import {
  taskPermissionCeilingSchema,
  validateTaskPermissionCeiling,
} from "./task-permission-ceiling.js";
import {
  childDecisionSchema,
  delegationRetiredSchema,
  originalDelegationSchema,
  retryAttemptSchema,
  validateDelegationFact,
  validateDelegationTask,
} from "./delegation-facts.js";

const id = z.string().min(1);
const counter = z.int().min(0);
const lease = z.strictObject({ agentId: id, generation: z.int().min(1), expiresAt: counter });
const resolved = z.strictObject({ by: id, at: counter });
const task = z.strictObject({
  id,
  rootTaskId: id,
  parentTaskId: id.exactOptional(),
  originalDelegation: originalDelegationSchema.exactOptional(),
  retryAttempt: retryAttemptSchema.exactOptional(),
  sessionSubmission: sessionSubmissionSchema.exactOptional(),
  permissionCeiling: taskPermissionCeilingSchema.exactOptional(),
  title: z.string(),
  acceptance: z.string(),
  status: z.enum(TASK_STATUSES),
  dependencies: z.array(id),
  acceptanceMet: z.boolean(),
  acceptanceEvidence: z.string().exactOptional(),
  acceptanceGeneration: z.int().min(1).exactOptional(),
  execution: executionControlSchema.exactOptional(),
  failure: z.string().exactOptional(),
  createdAt: counter,
  updatedAt: counter,
  lease: lease.exactOptional(),
  nextGeneration: counter,
});
const signal = z.strictObject({
  id,
  type: z.enum(PHEROMONE_TYPES),
  taskId: id,
  depositor: id,
  amount: z.int().min(1),
  depositedAt: counter,
  expiresAt: counter,
  note: z.string().exactOptional(),
  resolved: resolved.exactOptional(),
});
const agent = z.strictObject({
  id,
  caste: z.string(),
  status: z.enum(["idle", "busy", "stopped"]),
  currentTaskId: id.exactOptional(),
  heartbeatAt: counter,
});
const fact = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("task.create"), task }),
    delegationRetiredSchema,
    childDecisionSchema,
    z.strictObject({
      kind: z.literal("task.evidence"),
      version: z.literal(1),
      taskId: id,
      source: z.literal("appendEvidence"),
      observedGeneration: counter,
      text: z
        .string()
        .refine(
          (text) => Buffer.byteLength(text, "utf8") <= 512 * 1024,
          "Evidence exceeds the 512KiB UTF-8 limit",
        ),
    }),
    z.strictObject({
      kind: z.literal("task.patch"),
      id,
      set: task
        .omit({
          id: true,
          rootTaskId: true,
          parentTaskId: true,
          createdAt: true,
          originalDelegation: true,
          retryAttempt: true,
          sessionSubmission: true,
          permissionCeiling: true,
        })
        .exactPartial(),
      clear: z
        .array(z.enum(["lease", "acceptanceEvidence", "acceptanceGeneration", "failure"]))
        .exactOptional(),
    }),
    z.strictObject({ kind: z.literal("signal.add"), signal }),
    z.strictObject({ kind: z.literal("signal.resolve"), id, resolved }),
    z.strictObject({ kind: z.literal("agent.register"), agent }),
    z.strictObject({
      kind: z.literal("agent.patch"),
      id,
      set: agent.pick({ status: true, currentTaskId: true, heartbeatAt: true }).exactPartial(),
      clear: z.array(z.literal("currentTaskId")).exactOptional(),
    }),
  ])
  .superRefine((value, ctx) => {
    if (value.kind !== "task.patch" && value.kind !== "agent.patch") return;
    const clear = value.clear ?? [];
    if (new Set(clear).size !== clear.length) ctx.addIssue("Duplicate clear field");
    for (const key of clear) {
      if (Object.hasOwn(value.set, key)) ctx.addIssue(`Cannot set and clear '${key}'`);
    }
  });
const factBatch = z.strictObject({ schemaVersion: z.literal(1), facts: z.array(fact) });
const row = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("task"),
    value: task,
    terminalRecordedAt: counter.exactOptional(),
  }),
  z.strictObject({ kind: z.literal("signal"), value: signal }),
  z.strictObject({ kind: z.literal("agent"), value: agent }),
]);

export type InternalFact = z.infer<typeof fact>;
export type FactBatch = z.infer<typeof factBatch>;
export type ProjectionRow = z.infer<typeof row>;
export type ProjectionLookup = (
  kind: ProjectionRow["kind"],
  id: string,
) => Readonly<ProjectionRow> | undefined;

export function parseFactBatch(value: unknown): FactBatch {
  const parsed = factBatch.parse(value);
  for (const fact of parsed.facts)
    if (fact.kind === "task.create") validateTaskPermissionCeiling(fact.task);
  return parsed;
}

export function parseProjectionRow(value: unknown): ProjectionRow {
  const parsed = row.parse(value);
  if (parsed.kind === "task") validateTaskPermissionCeiling(parsed.value);
  return parsed;
}

export function encodeFacts(facts: readonly InternalFact[]): string {
  return JSON.stringify(parseFactBatch({ schemaVersion: 1, facts }));
}

export function decodeFacts(json: string): FactBatch {
  return parseFactBatch(JSON.parse(json));
}

/** Staging is local: validation or a late missing target cannot partially update the store. */
export function projectFacts(
  facts: readonly InternalFact[],
  lookup: ProjectionLookup,
  recordedAt: number,
  command?: string,
  journalSeq?: number,
): ProjectionRow[] {
  const parsed = parseFactBatch({ schemaVersion: 1, facts }).facts;
  counter.parse(recordedAt);
  const staged = new Map<string, ProjectionRow>();
  const key = (kind: ProjectionRow["kind"], id: string): string => JSON.stringify([kind, id]);
  const read = (kind: ProjectionRow["kind"], id: string): ProjectionRow | undefined => {
    const cached = staged.get(key(kind, id));
    if (cached) return cached;
    const previous = lookup(kind, id);
    if (!previous) return undefined;
    const detached = row.parse(previous);
    if (detached.kind !== kind || detached.value.id !== id) {
      throw new Error(`Projection identity mismatch for ${kind} '${id}'`);
    }
    return detached;
  };
  for (const fact of parsed) {
    let next: ProjectionRow;
    switch (fact.kind) {
      case "task.delegationRetired":
      case "task.childDecision":
        validateDelegationFact(
          fact,
          (id) => {
            const found = read("task", id);
            return found?.kind === "task" ? found.value : undefined;
          },
          {
            ...(command === undefined ? {} : { command }),
            recordedAt,
            ...(journalSeq === undefined ? {} : { journalSeq }),
          },
        );
        continue;
      case "task.evidence": {
        const previous = read("task", fact.taskId);
        if (previous?.kind !== "task" || previous.value.nextGeneration !== fact.observedGeneration)
          throw new Error("Evidence target or observed generation mismatch");
        continue;
      }
      case "task.create":
        if (read("task", fact.task.id)) throw new Error(`Duplicate task '${fact.task.id}'`);
        validateSessionSubmissionTask(fact.task, command);
        validateTaskPermissionCeiling(fact.task, command);
        if (fact.task.originalDelegation !== undefined) {
          const original = fact.task.originalDelegation,
            retry = fact.task.retryAttempt;
          const parent = read("task", original.parentTaskId);
          if (
            parent?.kind !== "task" ||
            !["claimed", "running"].includes(parent.value.status) ||
            parent.value.execution?.cancel !== undefined ||
            parent.value.execution?.blocked !== undefined ||
            parent.value.lease?.agentId !== (retry?.agentId ?? original.parentAgentId) ||
            parent.value.lease.generation !== (retry?.generation ?? original.parentGeneration)
          )
            throw new Error(
              "Delegation creation lacks its currently held and allowed parent identity",
            );
        }
        if (
          fact.task.originalDelegation !== undefined &&
          command !== (fact.task.retryAttempt === undefined ? "task.decompose" : "task.retryChild")
        )
          throw new Error("Delegation creation lacks its original host command");
        if (
          fact.task.originalDelegation !== undefined &&
          (fact.task.status !== "pending" ||
            fact.task.nextGeneration !== 0 ||
            fact.task.acceptanceMet ||
            fact.task.acceptanceEvidence !== undefined ||
            fact.task.acceptanceGeneration !== undefined ||
            fact.task.execution !== undefined ||
            fact.task.lease !== undefined ||
            fact.task.dependencies.length !== 0)
        )
          throw new Error(
            "Delegation creation cannot inherit old execution, acceptance or dependencies",
          );
        validateDelegationTask(fact.task, (id) => {
          const found = read("task", id);
          return found?.kind === "task" ? found.value : undefined;
        });
        next = { kind: "task", value: fact.task };
        if (TERMINAL_STATUSES.has(fact.task.status)) next.terminalRecordedAt = recordedAt;
        break;
      case "signal.add":
        if (read("signal", fact.signal.id)) throw new Error(`Duplicate signal '${fact.signal.id}'`);
        next = { kind: "signal", value: fact.signal };
        break;
      case "agent.register":
        if (read("agent", fact.agent.id)) throw new Error(`Duplicate agent '${fact.agent.id}'`);
        next = { kind: "agent", value: fact.agent };
        break;
      case "task.patch": {
        const previous = read("task", fact.id);
        if (previous?.kind !== "task") throw new Error(`Missing task '${fact.id}'`);
        const wasTerminal = TERMINAL_STATUSES.has(previous.value.status);
        Object.assign(previous.value, fact.set);
        if (fact.clear?.includes("lease")) delete previous.value.lease;
        if (fact.clear?.includes("acceptanceEvidence")) delete previous.value.acceptanceEvidence;
        if (fact.clear?.includes("acceptanceGeneration"))
          delete previous.value.acceptanceGeneration;
        if (fact.clear?.includes("failure")) delete previous.value.failure;
        if (
          !wasTerminal &&
          TERMINAL_STATUSES.has(previous.value.status) &&
          previous.terminalRecordedAt === undefined
        ) {
          previous.terminalRecordedAt = recordedAt;
        }
        next = previous;
        break;
      }
      case "signal.resolve": {
        const previous = read("signal", fact.id);
        if (previous?.kind !== "signal") throw new Error(`Missing signal '${fact.id}'`);
        previous.value.resolved = fact.resolved;
        next = previous;
        break;
      }
      case "agent.patch": {
        const previous = read("agent", fact.id);
        if (previous?.kind !== "agent") throw new Error(`Missing agent '${fact.id}'`);
        Object.assign(previous.value, fact.set);
        if (fact.clear?.includes("currentTaskId")) delete previous.value.currentTaskId;
        next = previous;
        break;
      }
    }
    staged.set(key(next.kind, next.value.id), next);
  }
  return [...staged.values()];
}
