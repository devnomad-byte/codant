import { createHash } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";

import { HuntArtifactRecords, huntArtifactEvidenceSchema } from "./hunt-artifact-records.js";
import type { HuntInventoryHeader } from "./hunt-artifact-records.js";
import type { HuntArtifactReader, HuntInventoryLocation } from "./hunt-artifact-reader.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";

type ArtifactIdentity = Readonly<{
  taskId: string;
  agentId: string;
  generation: number;
  artifactId: string;
}>;

interface FileReadProof {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly baselineSHA256: string;
  readonly artifactId: string;
}

export interface ScoutMemoryArtifactProofInput {
  readonly workspaceRoot: string;
  readonly parent: ArtifactIdentity;
  readonly child: ArtifactIdentity & {
    readonly intentId: string;
    readonly candidateSHA256: string;
    readonly checkPlanSHA256: string;
    readonly delegatedWorkspaceRoot: string;
  };
  readonly reads: readonly FileReadProof[];
}

type JournalReceipt = z.infer<typeof huntArtifactEvidenceSchema>;
type ArtifactReceipts = {
  prepared?: JournalReceipt;
  closed?: JournalReceipt;
  checkPlanConfirmed?: true;
};
const uuid = z.uuid();
const sha256 = /^[a-f0-9]{64}$/u;
const MAX_MANIFEST_BYTES = 128 * 1024 * 1024;

function artifactName(identity: ArtifactIdentity): string {
  return `${identity.taskId}.g${identity.generation}.${identity.artifactId}`;
}

function originalAttempt(value: JournalReceipt | HuntInventoryHeader): boolean {
  return (
    value.attempt.ordinal === 0 &&
    value.attempt.logicalTaskId === value.taskId &&
    value.attempt.previousTaskId === null &&
    value.attempt.decisionId === null
  );
}

function sameArtifactHeader(header: HuntInventoryHeader, receipt: JournalReceipt): boolean {
  return (
    originalAttempt(header) &&
    header.taskId === receipt.taskId &&
    header.rootTaskId === receipt.rootTaskId &&
    header.parentTaskId === receipt.parentTaskId &&
    header.agentId === receipt.agentId &&
    header.generation === receipt.generation &&
    header.artifactId === receipt.artifactId &&
    header.intentId === receipt.intentId &&
    header.semanticRoot === receipt.semanticRoot &&
    header.sourceExecutionRoot === receipt.sourceExecutionRoot &&
    header.ledger.source === receipt.ledger.source &&
    header.ledger.throughSeq === receipt.ledger.throughSeq &&
    header.dir === receipt.dir &&
    header.path === receipt.path
  );
}

async function readJournalReceipts(
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  dataRoot: string,
  input: ScoutMemoryArtifactProofInput,
  signal?: AbortSignal,
): Promise<{ parent: ArtifactReceipts; child: ArtifactReceipts } | undefined> {
  const parent: ArtifactReceipts = {},
    child: ArtifactReceipts = {};
  const owners = new Map([
    [input.parent.taskId, { expected: input.parent, receipts: parent, isChild: false }],
    [input.child.taskId, { expected: input.child, receipts: child, isChild: true }],
  ]);
  const leases = new Map<string, { readonly agentId: string; readonly generation: number }>();
  for await (const entry of source.entries(prefix, signal))
    for (const fact of entry.facts) {
      if (fact.kind === "task.patch" && owners.has(fact.id)) {
        if (fact.clear?.includes("lease")) leases.delete(fact.id);
        if (fact.set.lease !== undefined) leases.set(fact.id, fact.set.lease);
      }
      if (fact.kind !== "task.evidence" || !owners.has(fact.taskId)) continue;
      const owner = owners.get(fact.taskId);
      if (owner === undefined || fact.observedGeneration !== owner.expected.generation) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(fact.text);
      } catch {
        continue;
      }
      const value = object(raw);
      const lease = leases.get(fact.taskId);
      if (
        owner.isChild &&
        value?.kind === "hunt-check-plan" &&
        value.artifactId === owner.expected.artifactId
      ) {
        const identity = object(value.identity);
        const prepared = owner.receipts.prepared;
        if (
          prepared === undefined ||
          owner.receipts.closed !== undefined ||
          owner.receipts.checkPlanConfirmed ||
          identity?.taskId !== prepared.taskId ||
          identity.rootTaskId !== prepared.rootTaskId ||
          identity.parentTaskId !== prepared.parentTaskId ||
          identity.agentId !== prepared.agentId ||
          identity.generation !== prepared.generation ||
          identity.intentId !== prepared.intentId ||
          identity.sourceExecutionRoot !== prepared.sourceExecutionRoot ||
          identity.semanticRoot !== prepared.semanticRoot ||
          lease?.generation !== prepared.generation ||
          lease.agentId !== prepared.agentId ||
          value.planSHA256 !== input.child.checkPlanSHA256
        )
          return undefined;
        owner.receipts.checkPlanConfirmed = true;
        continue;
      }
      const parsed = huntArtifactEvidenceSchema.safeParse(raw);
      if (!parsed.success || parsed.data.artifactId !== owner.expected.artifactId) continue;
      const receipt = parsed.data;
      const preparing = receipt.phase === "isolated-execution-confirmed";
      const closing = owner.isChild && receipt.phase === "native-close-confirmed";
      if (!preparing && !closing) continue;

      const dir = join(dataRoot, "artifacts", artifactName(owner.expected));
      if (
        receipt.taskId !== fact.taskId ||
        receipt.rootTaskId !== input.parent.taskId ||
        receipt.parentTaskId !== (owner.isChild ? input.parent.taskId : null) ||
        receipt.intentId !== (owner.isChild ? input.child.intentId : null) ||
        receipt.generation !== owner.expected.generation ||
        receipt.agentId !== owner.expected.agentId ||
        lease?.generation !== receipt.generation ||
        lease.agentId !== receipt.agentId ||
        !originalAttempt(receipt) ||
        receipt.ledger.source !== "journal" ||
        receipt.ledger.throughSeq >= entry.journalSeq ||
        receipt.semanticRoot !== input.workspaceRoot ||
        (!owner.isChild && receipt.sourceExecutionRoot !== input.workspaceRoot) ||
        receipt.dir !== dir ||
        receipt.path !== join(dir, "manifest.jsonl") ||
        !receipt.descriptorAcquired ||
        !receipt.recordComplete ||
        receipt.offset < 1 ||
        receipt.offset > MAX_MANIFEST_BYTES ||
        (closing && !receipt.firstCloseConfirmed)
      )
        return undefined;
      if (preparing) {
        if (owner.receipts.prepared !== undefined || owner.receipts.closed !== undefined)
          return undefined;
        owner.receipts.prepared = receipt;
      } else {
        if (
          owner.receipts.prepared === undefined ||
          owner.receipts.closed !== undefined ||
          receipt.offset <= owner.receipts.prepared.offset ||
          !owner.receipts.checkPlanConfirmed
        )
          return undefined;
        owner.receipts.closed = receipt;
      }
    }
  return { parent, child };
}

function isDescendant(root: string, path: string, allowRoot = false): boolean {
  if (path === root) return allowRoot;
  const from = relative(root, path);
  return (
    isAbsolute(path) &&
    from !== "" &&
    !isAbsolute(from) &&
    from !== ".." &&
    !from.startsWith(`..${sep}`)
  );
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function executionPrefix(
  reader: HuntArtifactReader,
  location: HuntInventoryLocation,
  prepared: JournalReceipt,
  reads: ReadonlyMap<string, FileReadProof>,
  accepted?: { readonly closed: JournalReceipt; readonly candidateSHA256: string },
  signal?: AbortSignal,
): Promise<string | undefined> {
  const records = new HuntArtifactRecords(location);
  const prefixHash = createHash("sha256");
  const workingHash = createHash("sha256");
  const executionHash = createHash("sha256");
  const snapshotReads = new Set<string>();
  const executionReads = new Set<string>();
  let sourceCaptured = false,
    baselineComplete = false,
    executionComplete = false;
  let policy:
    | Readonly<{
        executionRoot: string;
        worktreeRoot: string;
        baselineSHA256: string;
        mode: "fs" | "git";
      }>
    | undefined;
  let prefixEnd = 0,
    lastPhase: unknown,
    candidateRecords = 0,
    invalid = false;
  const manifest = await reader.manifest(
    location,
    (record, offset, bytes, raw, parseError) => {
      if (offset + bytes > MAX_MANIFEST_BYTES)
        throw new Error("原子蚁工件超过记忆核验的128MiB读取预算");
      if (offset >= prepared.offset && accepted === undefined) return;
      records.consume(record, offset, bytes, raw, parseError);
      const event = object(record);
      if (offset >= prepared.offset) {
        const data = object(event?.data);
        if (data?.kind === "candidate-complete") {
          candidateRecords++;
          if (data.artifactId !== prepared.artifactId || data.sha256 !== accepted?.candidateSHA256)
            invalid = true;
        }
        return;
      }
      if (offset + bytes > prepared.offset) {
        invalid = true;
        return;
      }
      prefixEnd = offset + bytes;
      prefixHash.update(raw);
      lastPhase = event?.phase;
      const data = object(event?.data);
      if (data === undefined) return;
      switch (data.kind) {
        case "snapshot-policy":
          if (
            sourceCaptured ||
            data.sourceRoot !== prepared.sourceExecutionRoot ||
            data.payloadRoot !== join(prepared.dir, "baseline")
          )
            invalid = true;
          sourceCaptured = true;
          break;
        case "snapshot-entry": {
          if (!sourceCaptured || baselineComplete) invalid = true;
          workingHash.update(JSON.stringify(data) + "\n");
          const read = typeof data.path === "string" ? reads.get(data.path) : undefined;
          if (read === undefined) break;
          const payload = object(data.payload);
          if (
            snapshotReads.has(read.path) ||
            data.type !== "file" ||
            data.resourcesClosed !== true ||
            data.pathBytes !== Buffer.from(read.path).toString("base64") ||
            payload?.bytes !== read.bytes ||
            payload.sha256 !== read.sha256 ||
            object(data.version)?.size !== String(read.bytes)
          )
            invalid = true;
          snapshotReads.add(read.path);
          break;
        }
        case "snapshot-complete":
          if (
            !sourceCaptured ||
            baselineComplete ||
            data.directoryVersionsConfirmed !== true ||
            data.baselineComplete !== true ||
            data.isolated !== false
          )
            invalid = true;
          baselineComplete = true;
          break;
        case "execution-policy":
          if (
            !baselineComplete ||
            policy !== undefined ||
            data.sourceRoot !== prepared.sourceExecutionRoot ||
            (data.mode !== "fs" && data.mode !== "git") ||
            typeof data.worktreeRoot !== "string" ||
            typeof data.executionRoot !== "string" ||
            typeof data.baselineSHA256 !== "string" ||
            !isDescendant(prepared.dir, data.worktreeRoot) ||
            !isDescendant(data.worktreeRoot, data.executionRoot, true) ||
            data.baselineSHA256 !== workingHash.copy().digest("hex")
          ) {
            invalid = true;
            break;
          }
          policy = {
            executionRoot: data.executionRoot,
            worktreeRoot: data.worktreeRoot,
            baselineSHA256: data.baselineSHA256,
            mode: data.mode,
          };
          executionHash.update(JSON.stringify(data) + "\n");
          break;
        case "execution-entry": {
          if (policy === undefined || executionComplete) {
            invalid = true;
            break;
          }
          executionHash.update(JSON.stringify(data) + "\n");
          const read = typeof data.sourcePath === "string" ? reads.get(data.sourcePath) : undefined;
          if (read === undefined) break;
          if (
            executionReads.has(read.path) ||
            data.type !== "file" ||
            data.resourcesClosed !== true ||
            data.path !== join(policy.executionRoot, ...read.path.split("/")) ||
            data.bytes !== read.bytes ||
            data.sha256 !== read.sha256 ||
            (accepted !== undefined && read.baselineSHA256 !== policy.baselineSHA256)
          )
            invalid = true;
          executionReads.add(read.path);
          break;
        }
        case "execution-git":
          if (policy?.mode !== "git" || executionComplete) invalid = true;
          executionHash.update(JSON.stringify(data) + "\n");
          break;
        case "execution-complete":
          if (
            policy === undefined ||
            executionComplete ||
            data.mode !== policy.mode ||
            data.executionRoot !== policy.executionRoot ||
            data.worktreeRoot !== policy.worktreeRoot ||
            data.baselineSHA256 !== policy.baselineSHA256 ||
            data.resourcesClosed !== true ||
            data.baselineComplete !== true ||
            data.isolated !== true ||
            data.sha256 !== executionHash.copy().digest("hex")
          )
            invalid = true;
          executionComplete = true;
          break;
      }
    },
    signal,
    true,
  );

  // The parent may append unrelated later events. Its preparation receipt covers only the immutable prefix.
  if (
    invalid ||
    records.issues.length !== 0 ||
    records.header === undefined ||
    !sameArtifactHeader(records.header, prepared) ||
    prefixEnd !== prepared.offset ||
    prefixHash.digest("hex") !== prepared.sha256 ||
    lastPhase !== "isolated-execution-confirmed" ||
    !executionComplete ||
    snapshotReads.size !== reads.size ||
    executionReads.size !== reads.size ||
    (accepted !== undefined &&
      (manifest.incompleteTail ||
        manifest.bytes !== accepted.closed.offset ||
        manifest.sha256 !== accepted.closed.sha256 ||
        !sameArtifactHeader(records.header, accepted.closed) ||
        candidateRecords !== 1 ||
        records.candidate?.status !== "clean" ||
        !records.candidate.complete ||
        records.versions.candidateSHA256 !== accepted.candidateSHA256))
  )
    return undefined;
  return policy?.executionRoot;
}

/** Only durable journal receipts and matching original files in both snapshots admit shared memory. */
export async function verifyScoutMemoryArtifacts(
  reader: HuntArtifactReader,
  source: TaskQuerySource,
  prefix: TaskQueryPrefix,
  input: ScoutMemoryArtifactProofInput,
  signal?: AbortSignal,
): Promise<boolean> {
  if (
    input.parent.taskId === input.child.taskId ||
    input.child.delegatedWorkspaceRoot !== input.workspaceRoot ||
    input.reads.length > 256 ||
    !sha256.test(input.child.candidateSHA256) ||
    !sha256.test(input.child.checkPlanSHA256) ||
    !uuid.safeParse(input.child.intentId).success ||
    [input.parent, input.child].some(
      (identity) =>
        !uuid.safeParse(identity.taskId).success ||
        !uuid.safeParse(identity.artifactId).success ||
        !Number.isSafeInteger(identity.generation) ||
        identity.generation < 1,
    )
  )
    return false;
  const reads = new Map<string, FileReadProof>();
  for (const read of input.reads) {
    const previous = reads.get(read.path);
    if (
      read.artifactId !== input.child.artifactId ||
      !sha256.test(read.baselineSHA256) ||
      !sha256.test(read.sha256) ||
      !Number.isSafeInteger(read.bytes) ||
      read.bytes < 0 ||
      read.bytes > 2 * 1024 * 1024 ||
      Buffer.byteLength(read.path) > 4096 ||
      isAbsolute(read.path) ||
      read.path
        .split("/")
        .some((part) => !part || part === "." || part === ".." || /[:\\\0]/u.test(part)) ||
      (previous !== undefined &&
        (previous.sha256 !== read.sha256 ||
          previous.bytes !== read.bytes ||
          previous.baselineSHA256 !== read.baselineSHA256))
    )
      return false;
    reads.set(read.path, read);
  }
  const receipts = await readJournalReceipts(source, prefix, reader.root, input, signal);
  const parentReceipt = receipts?.parent.prepared;
  const childReceipt = receipts?.child.prepared;
  const childClose = receipts?.child.closed;
  if (parentReceipt === undefined || childReceipt === undefined || childClose === undefined)
    return false;
  const [parent, child] = await reader.relatedLocations(
    [artifactName(input.parent), artifactName(input.child)],
    signal,
  );
  if (parent === undefined || child === undefined) return false;
  const parentRoot = await executionPrefix(reader, parent, parentReceipt, reads, undefined, signal);
  if (parentRoot === undefined || parentRoot !== childReceipt.sourceExecutionRoot) return false;
  return (
    (await executionPrefix(
      reader,
      child,
      childReceipt,
      reads,
      {
        closed: childClose,
        candidateSHA256: input.child.candidateSHA256,
      },
      signal,
    )) !== undefined
  );
}
