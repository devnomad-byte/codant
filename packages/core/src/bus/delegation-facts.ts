import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import type { TaskCard } from "./task.js";
import type { InternalFact } from "./journal.js";

const id = z.string().min(1).max(256);
const counter = z.int().min(0);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const path = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0") && Buffer.byteLength(value, "utf8") <= 32768);
const file = path.refine((value) => Buffer.byteLength(value, "utf8") <= 4096);
const paths = z
  .array(file)
  .max(128)
  .refine(
    (values) =>
      values.reduce((total, value) => total + Buffer.byteLength(value, "utf8"), 0) <= 32768,
  );
const text = z
  .string()
  .refine((value) => value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 24000);
const explanation = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 8192);
const writeDomain = z.strictObject({
  root: z.strictObject({ path, physical: path, key: path, entity: id.exactOptional() }),
  kind: z.enum(["read-only", "files", "workspace"]),
  targets: z
    .array(
      z.strictObject({
        path,
        aliases: z.array(path).min(1).max(128),
        physical: path,
        key: path,
        entities: z.array(id).max(128),
        candidates: z.array(z.string().min(1).max(32768)).max(128),
        missing: z.boolean(),
        unknownEntity: z.boolean(),
      }),
    )
    .max(128),
});

/** Serializable declaration data only: parsing never resolves a path or grants execution. */
export const originalDelegationSchema = z
  .strictObject({
    version: z.literal(1),
    intentId: z.uuid(),
    parentTaskId: id,
    parentAgentId: id,
    parentGeneration: z.int().min(1),
    task: text,
    caste: z.enum(["worker", "scout"]),
    kind: z.enum(["code", "search", "review", "other"]),
    turns: z.int().min(1),
    workspaceRoot: path,
    files: paths,
    writeDomain,
    permissionCeiling: z.enum(["plan", "confirm", "auto", "full"]),
  })
  .superRefine((value, ctx) => {
    if (
      value.workspaceRoot !== value.writeDomain.root.path ||
      (value.caste === "scout"
        ? value.writeDomain.kind !== "read-only"
        : value.writeDomain.kind === "read-only") ||
      (value.writeDomain.kind === "files"
        ? value.writeDomain.targets.length === 0
        : value.writeDomain.targets.length !== 0)
    )
      ctx.addIssue("Delegation declaration does not match its original role or workspace");
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > 512 * 1024)
      ctx.addIssue("Delegation intent exceeds the 512KiB journal fact limit");
  });
export type OriginalDelegation = z.infer<typeof originalDelegationSchema>;

function validateRetryChange(
  value: { reason: string; methodChange: string },
  ctx: { addIssue(issue: string): void },
): void {
  if (Buffer.byteLength(value.reason + value.methodChange, "utf8") > 8192)
    ctx.addIssue("Retry reason and method change exceed 8KiB");
  if (/^(?:再试(?:一)?次|重试|retry|try\s+again)[。.!！\s]*$/iu.test(value.methodChange))
    ctx.addIssue("Retry requires an explicit change of method");
}
const retryChange = { reason: explanation, methodChange: explanation };
const retryChangeSchema = z.strictObject(retryChange).superRefine(validateRetryChange);
export const retryChildInputSchema = z
  .strictObject({ failedTaskId: id, decisionId: z.uuid(), ...retryChange })
  .superRefine(validateRetryChange);
export type RetryChildInput = z.infer<typeof retryChildInputSchema>;
export const abandonChildInputSchema = z
  .strictObject({
    failedTaskId: id,
    decisionId: z.uuid(),
    reason: explanation,
    classification: z.enum(["abandon", "permanent-rejection"]).default("abandon"),
    retryRequest: retryChangeSchema.exactOptional(),
  })
  .superRefine((value, ctx) => {
    if (value.retryRequest !== undefined && value.classification !== "permanent-rejection")
      ctx.addIssue("Only a permanent retry rejection can carry its original retry request");
  });
export type AbandonChildInput = z.input<typeof abandonChildInputSchema>;
export const retryAttemptSchema = z
  .strictObject({
    version: z.literal(1),
    logicalTaskId: id,
    previousTaskId: id,
    ordinal: z.literal(1),
    decisionId: z.uuid(),
    agentId: id,
    generation: z.int().min(1),
    ...retryChange,
    requestFingerprint: fingerprint,
  })
  .superRefine(validateRetryChange);
export type RetryAttempt = z.infer<typeof retryAttemptSchema>;

export const delegationRetiredSchema = z.strictObject({
  kind: z.literal("task.delegationRetired"),
  source: z.literal("task-owner"),
  version: z.literal(1),
  taskId: id,
  intentId: z.uuid(),
  agentId: id,
  generation: z.int().min(1),
  confirmedAt: counter,
  actionThroughSeq: counter,
});
export type DelegationRetired = z.infer<typeof delegationRetiredSchema>;
export const childDecisionSchema = z
  .strictObject({
    kind: z.literal("task.childDecision"),
    source: z.literal("host-delegation"),
    version: z.literal(1),
    parentTaskId: id,
    taskId: id,
    logicalTaskId: id,
    agentId: id,
    generation: z.int().min(1),
    decisionId: z.uuid(),
    classification: z.enum(["abandon", "permanent-rejection"]),
    reason: explanation,
    requestFingerprint: fingerprint,
    retryRequest: retryChangeSchema.exactOptional(),
  })
  .superRefine((value, ctx) => {
    if (value.retryRequest !== undefined && value.classification !== "permanent-rejection")
      ctx.addIssue("Only a permanent retry rejection can carry its original retry request");
  });
export type ChildDecision = z.infer<typeof childDecisionSchema>;
export type DelegationFact = DelegationRetired | ChildDecision;

export function retryDescription(
  original: OriginalDelegation,
  request: Pick<RetryAttempt, "reason" | "methodChange">,
): string {
  return text.parse(
    `${original.task}\n\n本次明确换法（保留原目标与完成标准）：\n原因：${request.reason}\n方法：${request.methodChange}`,
  );
}
export function delegationFingerprint(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Missing canonical delegation request");
  return createHash("sha256").update(encoded, "utf8").digest("hex");
}
export function retryFingerprint(
  original: OriginalDelegation,
  request: Omit<RetryAttempt, "requestFingerprint">,
): string {
  return delegationFingerprint([
    1,
    "retry",
    original.parentTaskId,
    request.agentId,
    request.generation,
    request.logicalTaskId,
    request.previousTaskId,
    request.ordinal,
    request.decisionId,
    request.reason,
    request.methodChange,
  ]);
}
export function childDecisionFingerprint(
  request: Omit<ChildDecision, "requestFingerprint">,
): string {
  const tuple: unknown[] = [
    1,
    "child-decision",
    request.parentTaskId,
    request.taskId,
    request.logicalTaskId,
    request.agentId,
    request.generation,
    request.decisionId,
    request.classification,
    request.reason,
  ];
  if (request.retryRequest !== undefined)
    tuple.push([
      1,
      "retry-request",
      request.retryRequest.reason,
      request.retryRequest.methodChange,
    ]);
  return delegationFingerprint(tuple);
}

/** Creation provenance is historical; later lease generations do not rewrite that identity. */
export function validateDelegationTask(
  task: TaskCard,
  lookup: (id: string) => TaskCard | undefined,
): void {
  const original = task.originalDelegation;
  const retry = task.retryAttempt;
  if (original === undefined) {
    if (retry !== undefined) throw new Error("Retry task has no original delegation");
    return;
  }
  const parent = lookup(original.parentTaskId);
  if (
    !parent ||
    parent.parentTaskId !== undefined ||
    task.parentTaskId !== parent.id ||
    task.rootTaskId !== parent.rootTaskId ||
    original.parentGeneration > parent.nextGeneration
  )
    throw new Error("Delegation parent, root or historical generation is invalid");
  if (retry === undefined) {
    if (task.title !== original.task)
      throw new Error("Delegation lost its original complete description");
    return;
  }
  const previous = lookup(retry.previousTaskId);
  if (
    !previous ||
    previous.status !== "failed" ||
    previous.id !== retry.logicalTaskId ||
    previous.retryAttempt !== undefined ||
    previous.parentTaskId !== task.parentTaskId ||
    previous.rootTaskId !== task.rootTaskId ||
    !isDeepStrictEqual(previous.originalDelegation, original) ||
    task.title !== retryDescription(original, retry) ||
    task.acceptance !== previous.acceptance ||
    retry.generation > parent.nextGeneration ||
    retry.requestFingerprint !== retryFingerprint(original, retry)
  )
    throw new Error("Retry does not preserve its original failed sibling and complete intent");
}

/** Shared by verified replay and cold tree reads; no association is guessed for legacy cards. */
export function validateDelegationTree(tasks: ReadonlyMap<string, TaskCard>): void {
  const intents = new Map<string, string>();
  const attempts = new Set<string>();
  for (const task of tasks.values()) {
    validateDelegationTask(task, (id) => tasks.get(id));
    const original = task.originalDelegation;
    if (!original) continue;
    const logicalId = task.retryAttempt?.logicalTaskId ?? task.id;
    const existing = intents.get(original.intentId);
    if (existing !== undefined && existing !== logicalId)
      throw new Error("Duplicate delegation intent identity");
    intents.set(original.intentId, logicalId);
    if (task.retryAttempt !== undefined) {
      if (attempts.has(logicalId))
        throw new Error("A logical child has more than one retry attempt");
      attempts.add(logicalId);
    }
  }
}

/** Typed host facts have fixed command owners; arbitrary evidence JSON is never consulted. */
export function validateDelegationFact(
  fact: DelegationFact,
  lookup: (id: string) => TaskCard | undefined,
  context: { command?: string; recordedAt: number; journalSeq?: number },
): void {
  const task = lookup(fact.taskId);
  if (!task) throw new Error("Delegation fact target is missing");
  if (fact.kind === "task.delegationRetired") {
    if (
      context.command !== "task.delegationRetired" ||
      task.originalDelegation?.intentId !== fact.intentId ||
      task.nextGeneration !== fact.generation ||
      task.lease !== undefined ||
      task.execution?.activeAction !== undefined ||
      task.execution?.receipt?.outcome === "unknown" ||
      !["completed", "failed", "cancelled"].includes(task.status) ||
      fact.confirmedAt !== context.recordedAt ||
      (context.journalSeq !== undefined && fact.actionThroughSeq !== context.journalSeq - 1)
    )
      throw new Error(
        "Retirement lacks its original command, intent, generation or source watermark",
      );
    return;
  }
  const parent = lookup(fact.parentTaskId);
  if (
    context.command !== "task.abandonChild" ||
    !parent ||
    parent.parentTaskId !== undefined ||
    task.parentTaskId !== parent.id ||
    task.rootTaskId !== parent.rootTaskId ||
    task.status !== "failed" ||
    !parent.dependencies.includes(task.id) ||
    (task.retryAttempt?.logicalTaskId ?? task.id) !== fact.logicalTaskId ||
    parent.lease?.agentId !== fact.agentId ||
    parent.lease.generation !== fact.generation ||
    !["claimed", "running"].includes(parent.status) ||
    parent.execution?.cancel !== undefined ||
    parent.execution?.blocked !== undefined ||
    fact.requestFingerprint !== childDecisionFingerprint(fact)
  )
    throw new Error("Child decision lacks its original command or active required parent identity");
}

export function recordDelegationFact(fact: DelegationFact, seen: Set<string>): void {
  const key =
    fact.kind === "task.delegationRetired"
      ? JSON.stringify([fact.kind, fact.taskId, fact.intentId, fact.agentId, fact.generation])
      : JSON.stringify([fact.kind, fact.parentTaskId, fact.logicalTaskId, fact.decisionId]);
  if (seen.has(key)) throw new Error("Duplicate committed delegation retirement or decision");
  seen.add(key);
}

/** Whole original command witness: neither a standalone attempt nor a standalone decision is sufficient. */
export function validateDelegationCommandFacts(
  facts: readonly InternalFact[],
  lookup: (id: string) => TaskCard | undefined,
  command: string,
): void {
  if (
    facts.length > 0 &&
    ((command === "task.retryChild" &&
      (facts.length !== 2 ||
        !facts.some(
          (fact) => fact.kind === "task.create" && fact.task.retryAttempt !== undefined,
        ))) ||
      (command === "task.abandonChild" &&
        (facts.length !== 2 || !facts.some((fact) => fact.kind === "task.childDecision"))))
  )
    throw new Error("Delegation command lost its same-batch decision witness");
  for (const fact of facts) {
    if (fact.kind === "task.create" && fact.task.retryAttempt !== undefined) {
      const task = fact.task,
        retry = task.retryAttempt;
      const parent = task.parentTaskId === undefined ? undefined : lookup(task.parentTaskId);
      const patch = facts.find(
        (candidate) => candidate.kind === "task.patch" && candidate.id === task.parentTaskId,
      );
      if (
        command !== "task.retryChild" ||
        facts.length !== 2 ||
        !parent ||
        retry === undefined ||
        parent.dependencies.filter((id) => id === retry.previousTaskId).length !== 1 ||
        parent.lease?.agentId !== retry.agentId ||
        parent.lease.generation !== retry.generation ||
        !["claimed", "running"].includes(parent.status) ||
        parent.execution?.cancel !== undefined ||
        parent.execution?.blocked !== undefined ||
        patch?.kind !== "task.patch" ||
        patch.clear !== undefined ||
        Object.keys(patch.set).some((key) => key !== "dependencies" && key !== "updatedAt") ||
        !isDeepStrictEqual(
          patch.set.dependencies,
          parent.dependencies.map((id) => (id === retry.previousTaskId ? task.id : id)),
        )
      )
        throw new Error(
          "Retry lacks its original atomic parent dependency replacement and deciding identity",
        );
    } else if (fact.kind === "task.childDecision") {
      const parent = lookup(fact.parentTaskId);
      const patch = facts.find(
        (candidate) => candidate.kind === "task.patch" && candidate.id === fact.parentTaskId,
      );
      const cancel = patch?.kind === "task.patch" ? patch.set.execution?.cancel : undefined;
      if (
        command !== "task.abandonChild" ||
        facts.length !== 2 ||
        !parent ||
        patch?.kind !== "task.patch" ||
        patch.clear !== undefined ||
        Object.keys(patch.set).length !== 1 ||
        cancel === undefined ||
        cancel.reason !==
          `子任务决定 ${fact.decisionId}：${fact.classification}；任务 ${fact.taskId}` ||
        !isDeepStrictEqual(patch.set.execution, { ...parent.execution, version: 1, cancel })
      )
        throw new Error("Child decision lacks its original atomic parent execution cancellation");
    }
  }
}
