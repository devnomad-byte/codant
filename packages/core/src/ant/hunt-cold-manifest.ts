import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { HuntExecutionLinks } from "./hunt-execution-links.js";
import type { WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { HuntColdSelection, HuntColdTreeEntry } from "./hunt-cold-types.js";
import {
  coldSnapshotEntrySchema,
  coldSnapshotPolicySchema,
  coldSnapshotCompleteSchema,
  coldExecutionPolicySchema,
  coldExecutionEntrySchema,
  coldCandidateSchema,
  coldAuditPolicySchema,
  coldAuditEntrySchema,
  coldAuditExclusionSchema,
  coldAuditCompleteSchema,
  coldAnnotatedEntrySchema,
  coldExclusionSchema,
} from "./hunt-cold-schemas.js";

const eventSchema = z.object({
  version: z.literal(1),
  source: z.literal("hunt-artifact"),
  kind: z.literal("event"),
  artifactId: z.uuid(),
  sequence: z.int().min(1),
  data: z.unknown().optional(),
});
const hash = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");
function description(entries: readonly { json: string }[], exclusions: readonly string[]): string {
  const value = createHash("sha256");
  for (const entry of entries) value.update(entry.json + "\n");
  for (const entry of exclusions) value.update(entry + "\n");
  return value.digest("hex");
}
/** Parse complete original records only. Entry JSON order remains intact for original historical hashes. */
export class HuntColdManifestRecords {
  readonly #entries: { raw: WorkingBaselineEntry; json: string }[] = [];
  readonly #paths = new Map<string, { raw: WorkingBaselineEntry; json: string }>();
  readonly #excluded: Readonly<{ path: string; reason: string }>[] = [];
  readonly #execution = new Map<string, z.infer<typeof coldExecutionEntrySchema>>();
  readonly #audited: { raw: z.infer<typeof coldAnnotatedEntrySchema>; json: string }[] = [];
  readonly #auditExcluded: string[] = [];
  #policy: z.infer<typeof coldSnapshotPolicySchema> | undefined;
  #complete: z.infer<typeof coldSnapshotCompleteSchema> | undefined;
  #executionPolicy: z.infer<typeof coldExecutionPolicySchema> | undefined;
  #audit: z.infer<typeof coldAuditPolicySchema> | undefined;
  #auditComplete: z.infer<typeof coldAuditCompleteSchema> | undefined;
  #candidate: z.infer<typeof coldCandidateSchema> | undefined;
  #sequence = 0;
  #header = false;
  #bytes = 0;
  constructor(
    private readonly selection: HuntColdSelection,
    private readonly guard: () => void,
  ) {}
  consume(record: unknown): void {
    this.guard();
    if (!this.#header) {
      this.#header = true;
      return;
    }
    const event = eventSchema.parse(record);
    if (
      event.artifactId !== this.selection.origin.artifactId ||
      event.sequence !== ++this.#sequence
    )
      throw new Error("冷manifest原artifact/连续sequence变化");
    const data = event.data;
    if (typeof data !== "object" || data === null || !("kind" in data)) return;
    switch (data.kind) {
      case "snapshot-policy": {
        const policy = coldSnapshotPolicySchema.parse(data);
        if (this.#policy === undefined) {
          if (policy.payloadRoot !== join(this.selection.origin.dir, "baseline"))
            throw new Error("原首baseline payloadRoot不闭合");
          this.#policy = policy;
        }
        break;
      }
      case "snapshot-entry": {
        if (this.#policy === undefined || this.#complete !== undefined) break;
        coldSnapshotEntrySchema.parse(data);
        // Validation above is exact; preserve actual JSON property order rather than Zod's reconstructed object.
        const raw = data as WorkingBaselineEntry;
        this.#bytes += Buffer.byteLength(JSON.stringify(raw));
        if (
          this.#entries.length >= 100000 ||
          this.#bytes > 32 * 1024 * 1024 ||
          this.#paths.has(raw.path)
        )
          throw new Error("冷baseline描述超预算/重复path");
        Object.freeze(raw.version);
        if (raw.payload !== undefined) Object.freeze(raw.payload);
        const entry = { raw: Object.freeze(raw), json: JSON.stringify(data) };
        this.#entries.push(entry);
        this.#paths.set(raw.path, entry);
        break;
      }
      case "snapshot-excluded": {
        if (this.#policy === undefined || this.#complete !== undefined) break;
        const value = coldExclusionSchema.parse({
          path: Reflect.get(data, "path"),
          reason: Reflect.get(data, "reason"),
        });
        if (this.#excluded.length >= 100000) throw new Error("冷baseline排除超预算");
        this.#excluded.push(
          Object.freeze({ path: value.path.split(sep).join("/"), reason: value.reason }),
        );
        break;
      }
      case "snapshot-complete": {
        if (this.#complete === undefined && this.#policy !== undefined)
          this.#complete = coldSnapshotCompleteSchema.parse(data);
        break;
      }
      case "execution-policy": {
        if (this.#executionPolicy !== undefined) throw new Error("原execution-policy重复");
        this.#executionPolicy = coldExecutionPolicySchema.parse(data);
        break;
      }
      case "execution-entry": {
        const entry = coldExecutionEntrySchema.parse(data);
        if (this.#execution.has(entry.sourcePath)) throw new Error("原execution-entry重复");
        this.#execution.set(entry.sourcePath, entry);
        break;
      }
      case "retained-tree-policy": {
        if (this.#audit !== undefined) throw new Error("原baseline完整tree audit重复");
        this.#audit = coldAuditPolicySchema.parse(data);
        break;
      }
      case "retained-tree-entry": {
        const entry = coldAuditEntrySchema.parse(data);
        if (
          this.#audit === undefined ||
          this.#auditComplete !== undefined ||
          entry.ordinal !== this.#audited.length
        )
          throw new Error("原完整tree audit entry次序不闭合");
        const unknownEntry: unknown = JSON.parse(entry.entryJSON),
          raw = coldAnnotatedEntrySchema.parse(unknownEntry);
        const original = this.#paths.get(raw.path);
        if (
          original === undefined ||
          JSON.stringify(Reflect.get(unknownEntry as object, "original")) !== original.json
        )
          throw new Error("原完整tree audit没有同baseline entry原件");
        this.#audited.push({ raw, json: entry.entryJSON });
        break;
      }
      case "retained-tree-exclusion": {
        const entry = coldAuditExclusionSchema.parse(data);
        if (
          this.#audit === undefined ||
          this.#auditComplete !== undefined ||
          entry.ordinal !== this.#auditExcluded.length
        )
          throw new Error("原完整tree audit exclusion次序不闭合");
        coldExclusionSchema.parse(JSON.parse(entry.exclusionJSON));
        this.#auditExcluded.push(entry.exclusionJSON);
        break;
      }
      case "retained-tree-complete": {
        if (this.#audit === undefined || this.#auditComplete !== undefined)
          throw new Error("原完整tree audit收束缺准入/重复");
        this.#auditComplete = coldAuditCompleteSchema.parse(data);
        break;
      }
      case "candidate-complete": {
        if (this.#candidate !== undefined) throw new Error("原complete candidate重复");
        this.#candidate = coldCandidateSchema.parse(data);
        break;
      }
    }
  }
  async base(): Promise<
    Readonly<{
      sourceRoot: string;
      entries: readonly HuntColdTreeEntry[];
      payloads: ReadonlyMap<HuntColdTreeEntry, { path: string; bytes: number; sha256: string }>;
      exclusions: readonly Readonly<{ path: string; reason: string }>[];
    }>
  > {
    this.guard();
    const policy = this.#policy,
      complete = this.#complete,
      execution = this.#executionPolicy,
      candidate = this.#candidate;
    if (
      policy === undefined ||
      complete === undefined ||
      execution === undefined ||
      candidate === undefined ||
      this.#entries.length !== complete.entries ||
      execution.sourceRoot !== policy.sourceRoot ||
      execution.baselineSHA256 !== this.selection.baselineSHA256 ||
      candidate.baseSHA256 !== this.selection.baseSHA256 ||
      candidate.sha256 !== this.selection.candidateSHA256 ||
      candidate.artifactId !== this.selection.origin.artifactId ||
      candidate.candidateRoot !== this.selection.candidateRoot ||
      candidate.graph.path !== this.selection.graph.path ||
      candidate.graph.bytes !== this.selection.graph.bytes ||
      candidate.graph.sha256 !== this.selection.graph.sha256
    )
      throw new Error("原baseline/execution/candidate完整版本来源不闭合");
    const baselineHash = description(this.#entries, []);
    if (
      baselineHash !== this.selection.baselineSHA256 ||
      this.#entries.reduce((total, entry) => total + (entry.raw.payload?.bytes ?? 0), 0) !==
        complete.bytes
    )
      throw new Error("原完整baseline entry SHA/bytes不一致");
    let entries: {
      raw: HuntColdTreeEntry;
      original: z.infer<typeof coldSnapshotEntrySchema>;
      json: string;
    }[];
    if (this.#audit !== undefined) {
      const done = this.#auditComplete,
        start = this.#audit;
      if (
        done === undefined ||
        start.sourceRoot !== policy.sourceRoot ||
        start.treeSHA256 !== this.selection.baseSHA256 ||
        done.treeSHA256 !== start.treeSHA256 ||
        done.rawDescriptionSHA256 !== start.treeSHA256 ||
        this.#audited.length !== start.entries ||
        this.#auditExcluded.length !== start.exclusions ||
        done.entries !== start.entries ||
        done.exclusions !== start.exclusions ||
        description(this.#audited, this.#auditExcluded) !== start.treeSHA256
      )
        throw new Error("原完整baseline tree audit缺失/未收束/hash不符");
      entries = this.#audited.map((entry) => ({
        raw: entry.raw,
        original: entry.raw.original,
        json: entry.json,
      }));
    } else {
      const originals = this.#entries.map((entry) => entry.raw),
        aliases = Object.freeze([
          ...new Set([policy.sourceRoot, this.selection.origin.sourceExecutionRoot]),
        ]);
      const links = new HuntExecutionLinks(
        { sourceRoot: policy.sourceRoot, entries: originals },
        this.guard,
        async () => undefined,
        aliases,
      );
      const prefix =
        execution.mode === "fs"
          ? ""
          : relative(execution.worktreeRoot, execution.executionRoot).split(sep).join("/");
      if (prefix === ".." || prefix.startsWith("../"))
        throw new Error("旧baseline native prefix缺可恢复事实");
      entries = [];
      for (const entry of originals) {
        this.guard();
        const origin = this.#execution.get(entry.path);
        if (origin === undefined || origin.type !== entry.type || origin.sourceMode !== entry.mode)
          throw new Error("旧baseline缺同完整execution-entry，不能猜annotated base");
        const link =
          entry.type === "symlink" ? Buffer.from(entry.targetBytes ?? "", "base64") : null;
        const comparison = link === null ? null : (await links.resolve(entry)).emitted;
        if (
          link !== null &&
          (hash(link) !== origin.originalLinkSHA256 ||
            hash(comparison ?? link) !== origin.materializedLinkSHA256)
        )
          throw new Error("旧baseline缺可恢复link comparison原字节");
        const raw = Object.freeze({
          original: entry,
          path: entry.path,
          type: entry.type,
          mode: entry.mode,
          bytes: entry.payload?.bytes ?? link?.length ?? 0,
          sha256: entry.payload?.sha256 ?? (link === null ? null : hash(link)),
          comparisonSHA256:
            entry.payload?.sha256 ?? (comparison === null ? null : hash(comparison)),
          targetBytes: link?.toString("base64") ?? null,
          comparisonTargetBytes: comparison?.toString("base64") ?? null,
          repositoryPath:
            prefix === ""
              ? entry.path === "."
                ? ""
                : entry.path
              : prefix + (entry.path === "." ? "" : "/" + entry.path),
          gitMode: origin.gitMode ?? null,
        });
        entries.push({ raw, original: entry, json: JSON.stringify(raw) });
      }
      if (
        description(
          entries,
          this.#excluded.map((value) => JSON.stringify(value)),
        ) !== this.selection.baseSHA256
      )
        throw new Error(
          "旧工件缺可恢复annotated baseline路径/链接审计；原件只读保留，请选择具有完整审计的工件",
        );
    }
    const output: HuntColdTreeEntry[] = [],
      payloads = new Map<HuntColdTreeEntry, { path: string; bytes: number; sha256: string }>();
    for (const entry of entries) {
      const raw = entry.raw;
      const value: HuntColdTreeEntry = Object.freeze({
        path: raw.path,
        type: raw.type,
        mode: raw.mode,
        bytes: raw.bytes,
        sha256: raw.sha256,
        comparisonSHA256: raw.comparisonSHA256,
        targetBytes: raw.targetBytes,
        comparisonTargetBytes: raw.comparisonTargetBytes,
        repositoryPath: raw.repositoryPath,
        gitMode: raw.gitMode,
      });
      output.push(value);
      if (value.type === "file") {
        const payload = entry.original.payload;
        if (
          payload === undefined ||
          payload.bytes !== value.bytes ||
          payload.sha256 !== value.sha256
        )
          throw new Error("冷baseline文件缺原完整payload");
        payloads.set(value, Object.freeze({ ...payload }));
      }
    }
    return Object.freeze({
      sourceRoot: policy.sourceRoot,
      entries: Object.freeze(output),
      payloads,
      exclusions: Object.freeze(
        this.#audit === undefined
          ? this.#excluded
          : this.#auditExcluded.map((value) =>
              Object.freeze(coldExclusionSchema.parse(JSON.parse(value))),
            ),
      ),
    });
  }
}
