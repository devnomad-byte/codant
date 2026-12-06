import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { inventoryDigest } from "./hunt-artifact-reader.js";
import type { HuntInventoryLocation } from "./hunt-artifact-reader.js";

const id = z.string().min(1).max(256),
  hash = z.string().regex(/^[a-f0-9]{64}$/u),
  path = z
    .string()
    .min(1)
    .max(4096)
    .refine((p) => isAbsolute(p) && !p.includes("\0"));
const headerSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal("hunt-artifact"),
  kind: z.literal("header"),
  taskId: id,
  rootTaskId: id,
  parentTaskId: id.nullable(),
  agentId: id,
  generation: z.int().min(1),
  attempt: z.strictObject({
    logicalTaskId: id,
    ordinal: z.int().min(0),
    previousTaskId: id.nullable(),
    decisionId: id.nullable(),
  }),
  intentId: id.nullable(),
  semanticRoot: path,
  sourceExecutionRoot: path,
  ledger: z.strictObject({
    source: z.enum(["journal", "committed-memory"]),
    throughSeq: z.int().min(0),
    sourceComplete: z.literal(true),
  }),
  artifactId: z.uuid(),
  dir: path,
  path,
  phase: z.literal("preparing"),
  baselineComplete: z.literal(false),
  isolated: z.literal(false),
});
export type HuntInventoryHeader = z.infer<typeof headerSchema>;
const publicationSchema = z.object({
  kind: z.literal("hunt-publication"),
  version: z.literal(1),
  source: z.literal("hunt-publication"),
  phase: z.enum([
    "planned",
    "operation-started",
    "operation-confirmed",
    "complete",
    "failed",
    "unknown",
  ]),
  publicationId: id,
  taskId: id,
  rootTaskId: id,
  parentTaskId: id.nullable(),
  agentId: id,
  generation: z.int().min(1),
  artifactId: z.uuid(),
  semanticRoot: path,
  candidateSHA256: hash,
  checkPlanSHA256: hash,
  actionId: id,
  fingerprint: hash,
  backupRoot: path,
  ordinal: z.int().min(0).optional(),
  operation: z
    .object({
      kind: z.enum(["add", "update", "delete", "move", "mode", "type"]),
      path: z.string().min(1).max(4096),
      targetPath: z.string().min(1).max(4096).optional(),
      backupPath: path.optional(),
      originalVersion: z.unknown().optional(),
      finalVersion: z.unknown().optional(),
    })
    .optional(),
  resourcesClosed: z.boolean(),
  outcome: z.enum(["succeeded", "failed", "unknown"]),
});
export interface HuntPublicationInventory {
  readonly publicationId: string;
  readonly phase: string;
  readonly unknown: boolean;
  readonly confirmedOperations: number;
  readonly pendingOperations: number;
  readonly backupRoot: string;
  readonly candidateSHA256: string;
  readonly checkPlanSHA256: string;
  readonly actionId: string;
  readonly fingerprint: string;
  readonly resourcesClosed: boolean;
}
type Publication = {
  stable: string;
  phase: string;
  pending: Map<number, string>;
  confirmed: Set<number>;
  unknown: boolean;
  backupRoot: string;
  candidateSHA256: string;
  checkPlanSHA256: string;
  actionId: string;
  fingerprint: string;
  resourcesClosed: boolean;
};
export class HuntArtifactRecords {
  header: HuntInventoryHeader | undefined;
  phase = "unmapped";
  readonly issues: string[] = [];
  readonly versions: Record<string, string> = {};
  candidate:
    | Readonly<{
        status: string;
        complete: boolean;
        conflicts: number;
        graph: { path: string; bytes: number; sha256: string; mode: string };
      }>
    | undefined;
  readonly #publications = new Map<string, Publication>();
  #sequence = 0;
  #administrativeBytes = 0;
  constructor(readonly location: HuntInventoryLocation) {}
  consume(
    record: unknown,
    offset: number,
    _bytes: number,
    _raw: Buffer,
    parseError?: string,
  ): void {
    if (parseError !== undefined) {
      this.#issue(parseError);
      return;
    }
    if (offset === 0) {
      const parsed = headerSchema.safeParse(record);
      if (!parsed.success) {
        this.#issue("不是当前HuntArtifact不可变header，旧/陌生记录保留待核");
        return;
      }
      const h = parsed.data;
      if (
        this.location.category !== "artifacts" ||
        this.location.kind !== "directory" ||
        h.dir !== this.location.path ||
        h.path !== join(h.dir, "manifest.jsonl") ||
        this.location.name !== h.taskId + ".g" + h.generation + "." + h.artifactId
      ) {
        this.#issue("header目录/原完整ID/manifest路径不相符");
        return;
      }
      this.header = Object.freeze(h);
      this.phase = h.phase;
      return;
    }
    if (this.header === undefined) return;
    if (
      typeof record !== "object" ||
      record === null ||
      !("version" in record) ||
      record.version !== 1 ||
      !("source" in record) ||
      record.source !== "hunt-artifact" ||
      !("kind" in record) ||
      record.kind !== "event" ||
      !("artifactId" in record) ||
      record.artifactId !== this.header.artifactId ||
      !("sequence" in record) ||
      record.sequence !== this.#sequence + 1 ||
      !("phase" in record) ||
      typeof record.phase !== "string" ||
      record.phase.length > 256
    ) {
      this.#issue("manifest阶段/原artifact/连续sequence不相符");
      return;
    }
    this.#sequence++;
    this.phase = record.phase;
    if (!("data" in record) || typeof record.data !== "object" || record.data === null) return;
    const data = record.data;
    for (const key of [
      "baselineSHA256",
      "candidateSHA256",
      "planSHA256",
      "checkPlanSHA256",
      "sha256",
    ] as const) {
      const value: unknown = Reflect.get(data, key);
      if (typeof value === "string" && hash.safeParse(value).success) this.versions[key] = value;
    }
    if ("kind" in data && data.kind === "candidate-complete") {
      const parsed = z
        .object({
          status: z.enum(["clean", "conflicted", "failed"]),
          complete: z.boolean(),
          conflicts: z.int().min(0),
          baseSHA256: hash,
          oursSHA256: hash,
          theirsSHA256: hash,
          sha256: hash,
          graph: z.object({
            path,
            bytes: z
              .int()
              .min(0)
              .max(2 * 1024 ** 3),
            sha256: hash,
            mode: z.string().min(1).max(32),
          }),
        })
        .safeParse(data);
      if (!parsed.success) this.#issue("原完整candidate图/冲突版本不完整，保留原文待核");
      else {
        const c = parsed.data;
        this.candidate = Object.freeze({
          status: c.status,
          complete: c.complete,
          conflicts: c.conflicts,
          graph: Object.freeze(c.graph),
        });
        this.versions.candidateSHA256 = c.sha256;
        this.versions.baseSHA256 = c.baseSHA256;
        this.versions.oursSHA256 = c.oursSHA256;
        this.versions.theirsSHA256 = c.theirsSHA256;
      }
    }
    if ("kind" in data && data.kind === "hunt-publication") this.#publication(data);
  }
  #issue(message: string): void {
    if (this.issues.length < 16 && !this.issues.includes(message)) this.issues.push(message);
  }
  #publication(value: unknown): void {
    const parsed = publicationSchema.safeParse(value),
      h = this.header;
    if (!parsed.success || h === undefined) {
      this.#issue("原publication数据版本/字段不完整，未猜完成");
      return;
    }
    const p = parsed.data;
    for (const key of [
      "taskId",
      "rootTaskId",
      "parentTaskId",
      "agentId",
      "generation",
      "artifactId",
      "semanticRoot",
    ] as const)
      if (p[key] !== h[key]) {
        this.#issue("publication与原header归属不相符");
        return;
      }
    const stable = inventoryDigest([
      p.taskId,
      p.rootTaskId,
      p.parentTaskId,
      p.agentId,
      p.generation,
      p.artifactId,
      p.semanticRoot,
      p.candidateSHA256,
      p.checkPlanSHA256,
      p.actionId,
      p.fingerprint,
      p.backupRoot,
    ]);
    let state = this.#publications.get(p.publicationId);
    if (state === undefined) {
      if (this.#publications.size >= 100_000)
        throw new Error("publication库存超10万记录预算，原文件仍保留");
      state = {
        stable,
        phase: p.phase,
        pending: new Map(),
        confirmed: new Set(),
        unknown: p.phase !== "planned",
        backupRoot: p.backupRoot,
        candidateSHA256: p.candidateSHA256,
        checkPlanSHA256: p.checkPlanSHA256,
        actionId: p.actionId,
        fingerprint: p.fingerprint,
        resourcesClosed: false,
      };
      this.#publications.set(p.publicationId, state);
    }
    if (state.stable !== stable) {
      state.unknown = true;
      this.#issue("同publication原审批/动作/备份指纹变化");
      return;
    }
    state.phase = p.phase;
    state.resourcesClosed = p.resourcesClosed;
    const op = p.operation,
      ordinal = p.ordinal;
    if (p.phase === "operation-started" || p.phase === "operation-confirmed") {
      if (op === undefined || ordinal === undefined) {
        state.unknown = true;
        return;
      }
      const digest = inventoryDigest([
        op.kind,
        op.path,
        op.targetPath ?? null,
        op.backupPath ?? null,
        op.originalVersion ?? null,
      ]);
      if (p.phase === "operation-started") {
        if (state.pending.has(ordinal) || state.confirmed.has(ordinal)) state.unknown = true;
        state.pending.set(ordinal, digest);
        this.#administrativeBytes += Buffer.byteLength(digest) + 128;
        if (this.#administrativeBytes > 32 * 1024 * 1024)
          throw new Error("publication待核图超32MiB，未截为完整");
      } else {
        if (state.pending.get(ordinal) !== digest || p.outcome !== "succeeded")
          state.unknown = true;
        else {
          state.pending.delete(ordinal);
          state.confirmed.add(ordinal);
        }
      }
    }
    if (
      p.phase === "unknown" ||
      (["complete", "failed"].includes(p.phase) && p.outcome === "unknown")
    )
      state.unknown = true;
    if (
      p.phase === "complete" &&
      (!p.resourcesClosed || p.outcome !== "succeeded" || state.pending.size !== 0)
    )
      state.unknown = true;
    if (
      p.phase === "failed" &&
      op !== undefined &&
      ordinal !== undefined &&
      p.resourcesClosed &&
      p.outcome === "failed"
    ) {
      const digest = inventoryDigest([
        op.kind,
        op.path,
        op.targetPath ?? null,
        op.backupPath ?? null,
        op.originalVersion ?? null,
      ]);
      if (state.pending.get(ordinal) === digest) state.pending.delete(ordinal);
    }
  }
  get publications(): readonly HuntPublicationInventory[] {
    return Object.freeze(
      [...this.#publications].map(([publicationId, p]) =>
        Object.freeze({
          publicationId,
          phase: p.phase,
          unknown:
            p.unknown ||
            p.pending.size !== 0 ||
            !["complete", "failed", "planned"].includes(p.phase) ||
            (p.phase !== "planned" && !p.resourcesClosed),
          confirmedOperations: p.confirmed.size,
          pendingOperations: p.pending.size,
          backupRoot: p.backupRoot,
          candidateSHA256: p.candidateSHA256,
          checkPlanSHA256: p.checkPlanSHA256,
          actionId: p.actionId,
          fingerprint: p.fingerprint,
          resourcesClosed: p.resourcesClosed,
        }),
      ),
    );
  }
}
export const huntArtifactEvidenceSchema = headerSchema
  .omit({ kind: true, phase: true, baselineComplete: true, isolated: true })
  .extend({
    phase: z.string().max(256),
    offset: z.int().min(0),
    sha256: hash,
    descriptorAcquired: z.boolean(),
    firstCloseConfirmed: z.boolean(),
    recordComplete: z.boolean(),
  })
  .strip();
