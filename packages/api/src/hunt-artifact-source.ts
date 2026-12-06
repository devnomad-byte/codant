import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { filesystemPathKey } from "@codant/core/platform";
import type { TaskCard } from "@codant/core/bus";
import { huntArtifactEvidenceSchema as evidenceSchema } from "./hunt-artifact-records.js";
import type { HuntArtifactRecords, HuntInventoryHeader } from "./hunt-artifact-records.js";
import type { HuntManifestRead } from "./hunt-artifact-reader.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";

export type HuntInventoryOrigin = Omit<
  HuntInventoryHeader,
  "kind" | "phase" | "baselineComplete" | "isolated"
>;
export interface HuntArtifactBinding {
  readonly bound: boolean;
  readonly reason?: string;
  readonly origin?: HuntInventoryOrigin;
  readonly evidencePosition?: { journalSeq: number; factIndex: number };
  readonly closeConfirmed: boolean;
  readonly manifestConfirmed: boolean;
}
function sameHeaderEvidence(h: HuntInventoryOrigin, value: Record<string, unknown>): boolean {
  return (
    [
      "taskId",
      "rootTaskId",
      "parentTaskId",
      "agentId",
      "generation",
      "artifactId",
      "dir",
      "path",
      "semanticRoot",
      "sourceExecutionRoot",
    ].every((key) => value[key] === h[key as keyof HuntInventoryOrigin]) &&
    isDeepStrictEqual(value.attempt, h.attempt) &&
    value.intentId === h.intentId &&
    isDeepStrictEqual(value.ledger, h.ledger)
  );
}
/** Original SQLite journal pages, not task previews, terminal flags, PID or a new Task ID. */
export async function bindHuntArtifacts(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  selected: readonly { records: HuntArtifactRecords; read: HuntManifestRead | undefined }[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, HuntArtifactBinding>> {
  const origins = new Map<string, HuntInventoryOrigin>(),
    ambiguous = new Set<string>();
  for (const item of selected)
    if (item.records.header !== undefined)
      origins.set(item.records.location.id, item.records.header);
  // A damaged physical header may still have its exact original host evidence; keep that source separate, never rewrite or synthesize a header.
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      if (fact.kind !== "task.evidence" || fact.source !== "appendEvidence" || fact.version !== 1)
        continue;
      let raw: unknown;
      try {
        raw = JSON.parse(fact.text);
      } catch {
        continue;
      }
      const parsed = evidenceSchema.safeParse(raw);
      if (!parsed.success) continue;
      const value = parsed.data;
      for (const item of selected) {
        const location = item.records.location;
        if (
          location.category !== "artifacts" ||
          location.kind !== "directory" ||
          value.dir !== location.path ||
          value.path !== join(location.path, "manifest.jsonl") ||
          value.taskId !== fact.taskId ||
          value.generation !== fact.observedGeneration ||
          location.name !== value.taskId + ".g" + value.generation + "." + value.artifactId
        )
          continue;
        const origin: HuntInventoryOrigin = {
          version: value.version,
          source: value.source,
          taskId: value.taskId,
          rootTaskId: value.rootTaskId,
          parentTaskId: value.parentTaskId,
          agentId: value.agentId,
          generation: value.generation,
          attempt: value.attempt,
          intentId: value.intentId,
          semanticRoot: value.semanticRoot,
          sourceExecutionRoot: value.sourceExecutionRoot,
          ledger: value.ledger,
          artifactId: value.artifactId,
          dir: value.dir,
          path: value.path,
        };
        const previous = origins.get(location.id);
        if (previous !== undefined && !sameHeaderEvidence(previous, origin))
          ambiguous.add(location.id);
        else if (previous === undefined) origins.set(location.id, Object.freeze(origin));
      }
    }
  const tasks = new Map<string, TaskCard>(),
    claims = new Map<string, { agentId: string; generation: number }>(),
    bindings = new Map<string, HuntArtifactBinding>();
  for await (const entry of source.entries(prefix, signal))
    for (const [factIndex, fact] of entry.facts.entries()) {
      if (
        fact.kind === "task.create" &&
        [...origins.values()].some((origin) => origin.taskId === fact.task.id)
      ) {
        if (tasks.has(fact.task.id)) throw new Error("库存原Task创建来源重复");
        tasks.set(fact.task.id, fact.task);
      }
      for (const item of selected) {
        const h = origins.get(item.records.location.id);
        if (h === undefined) continue;
        if (
          fact.kind === "task.patch" &&
          fact.id === h.taskId &&
          entry.journalSeq <= h.ledger.throughSeq &&
          fact.set.lease !== undefined
        )
          claims.set(item.records.location.id, fact.set.lease);
        if (
          fact.kind !== "task.evidence" ||
          fact.taskId !== h.taskId ||
          fact.source !== "appendEvidence" ||
          fact.version !== 1
        )
          continue;
        let raw: unknown;
        try {
          raw = JSON.parse(fact.text);
        } catch {
          continue;
        }
        if (typeof raw !== "object" || raw === null) continue;
        const value = raw as Record<string, unknown>;
        if (
          value.version !== 1 ||
          value.source !== "hunt-artifact" ||
          !sameHeaderEvidence(h, value) ||
          fact.observedGeneration !== h.generation
        )
          continue;
        const exact =
            item.read !== undefined &&
            value.offset === item.read.bytes &&
            value.sha256 === item.read.sha256 &&
            value.recordComplete === true,
          previous = bindings.get(item.records.location.id);
        const closed =
          exact &&
          value.phase === "native-close-confirmed" &&
          value.descriptorAcquired === true &&
          value.firstCloseConfirmed === true;
        bindings.set(item.records.location.id, {
          bound: false,
          closeConfirmed: previous?.closeConfirmed === true || closed,
          manifestConfirmed: previous?.manifestConfirmed === true || exact,
          evidencePosition: { journalSeq: entry.journalSeq, factIndex },
        });
      }
    }
  for (const item of selected) {
    const h = origins.get(item.records.location.id);
    if (h === undefined) continue;
    const task = tasks.get(h.taskId),
      b = bindings.get(item.records.location.id),
      expected =
        task === undefined
          ? undefined
          : {
              logicalTaskId: task.retryAttempt?.logicalTaskId ?? task.id,
              ordinal: task.retryAttempt?.ordinal ?? 0,
              previousTaskId: task.retryAttempt?.previousTaskId ?? null,
              decisionId: task.retryAttempt?.decisionId ?? null,
            };
    const bound =
      !ambiguous.has(item.records.location.id) &&
      task !== undefined &&
      task.rootTaskId === h.rootTaskId &&
      (task.parentTaskId ?? null) === h.parentTaskId &&
      (task.originalDelegation?.intentId ?? null) === h.intentId &&
      isDeepStrictEqual(expected, h.attempt) &&
      h.ledger.source === "journal" &&
      h.ledger.sourceComplete &&
      h.ledger.throughSeq <= prefix.throughSeq &&
      claims.get(item.records.location.id)?.agentId === h.agentId &&
      claims.get(item.records.location.id)?.generation === h.generation &&
      b?.evidencePosition !== undefined;
    bindings.set(item.records.location.id, {
      bound,
      origin: h,
      closeConfirmed: b?.closeConfirmed === true,
      manifestConfirmed: b?.manifestConfirmed === true,
      ...(b?.evidencePosition === undefined ? {} : { evidencePosition: b.evidencePosition }),
      ...(bound
        ? {}
        : { reason: "没有同原完整Task/attempt/历史claim/header证据来源；保留待核，不补猜ID" }),
    });
  }
  return bindings;
}

/** Select only exact original host evidence for this workspace; foreign/legacy names do not become scope. */
export async function huntArtifactNamesForRoot(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  dataRoot: string,
  semanticRoot: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const names = new Set<string>(),
    key = filesystemPathKey(resolve(semanticRoot));
  let bytes = 0;
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      if (fact.kind !== "task.evidence" || fact.version !== 1 || fact.source !== "appendEvidence")
        continue;
      let raw: unknown;
      try {
        raw = JSON.parse(fact.text);
      } catch {
        continue;
      }
      const parsed = evidenceSchema.safeParse(raw);
      if (!parsed.success) continue;
      const h = parsed.data;
      const name = h.taskId + ".g" + h.generation + "." + h.artifactId,
        expected = join(dataRoot, "artifacts", name);
      if (
        fact.taskId !== h.taskId ||
        fact.observedGeneration !== h.generation ||
        filesystemPathKey(resolve(h.semanticRoot)) !== key ||
        h.dir !== expected ||
        h.path !== join(expected, "manifest.jsonl")
      )
        continue;
      if (!names.has(name)) {
        bytes += Buffer.byteLength(name) + 128;
        if (bytes > 32 * 1024 * 1024 || names.size >= 100_000)
          throw new Error("相关现场工件exact来源超过有界库存预算，原工件全部保留");
        names.add(name);
      }
    }
  return Object.freeze([...names].sort());
}
