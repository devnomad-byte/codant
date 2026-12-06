import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { HuntRetainedArtifactLoader } from "@codant/core/ant";
import type {
  HuntColdArtifactInput,
  HuntColdFile,
  HuntColdSelection,
  HuntColdSelectionSource,
} from "@codant/core/ant";
import { filesystemPathKey } from "@codant/core/platform";
import { HuntArtifactRecords } from "./hunt-artifact-records.js";
import { huntArtifactNamesForRoot } from "./hunt-artifact-source.js";
import { sameInventoryVersion } from "./hunt-artifact-reader.js";
import type { HuntArtifactReader, HuntInventoryLocation } from "./hunt-artifact-reader.js";
import type { HuntArtifactInventoryRow } from "./hunt-artifact-inventory.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";
import { HuntReuseTaskFacts } from "./hunt-reuse-task-facts.js";
import type { HuntReuseTaskProof } from "./hunt-reuse-task-facts.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const path = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => isAbsolute(value) && !value.includes("\0"));
const candidateSchema = z.object({
  kind: z.literal("candidate-complete"),
  artifactId: z.uuid(),
  baseSHA256: hash,
  oursSHA256: hash,
  theirsSHA256: hash,
  sha256: hash,
  candidateRoot: path,
  mode: z.enum(["git", "fs"]),
  status: z.literal("clean"),
  complete: z.literal(true),
  conflicts: z.literal(0),
  graph: z.object({
    path,
    bytes: z
      .int()
      .min(0)
      .max(2 * 1024 ** 3),
    sha256: hash,
  }),
  originalIndexWritten: z.literal(false),
});
const isolationSchema = z.object({
  artifactId: z.uuid(),
  semanticRoot: path,
  sourceExecutionRoot: path,
  executionRoot: path,
  worktreeRoot: path,
  mode: z.enum(["git", "fs"]),
  baselineSHA256: hash,
  exclusions: z
    .array(
      z.strictObject({ path: z.string().min(1).max(4096), reason: z.string().min(1).max(4096) }),
    )
    .max(100000),
});
type SelectionOwner = {
  location: HuntInventoryLocation;
  proof: HuntReuseTaskProof;
  row: HuntArtifactInventoryRow;
};
/** Same daemon inventory/reader/journal owner. Selection is never inferred from caller paths or task previews. */
export class HuntArtifactReuse {
  readonly #issued = new WeakMap<HuntColdSelection, SelectionOwner>();
  readonly #tasks: HuntReuseTaskFacts;
  constructor(
    private readonly deps: {
      source: TaskQuerySource;
      reader: HuntArtifactReader;
      guard: () => void;
      rows: (
        locations: readonly HuntInventoryLocation[],
        prefix: TaskQueryPrefix,
        signal?: AbortSignal,
        exactRoute?: boolean,
      ) => Promise<readonly HuntArtifactInventoryRow[]>;
      assertIntegration: (root: string, signal?: AbortSignal) => Promise<void>;
    },
  ) {
    this.#tasks = new HuntReuseTaskFacts(deps.source, deps.guard);
  }
  #assert(selection: HuntColdSelection): SelectionOwner {
    this.deps.guard();
    const owner = this.#issued.get(selection);
    if (owner === undefined) throw new Error("冷成果选择缺同原库存issuer");
    this.#tasks.assert(owner.proof);
    return owner;
  }
  #matching(row: HuntArtifactInventoryRow, selection: HuntColdSelection): void {
    const h = row.binding.origin,
      m = row.manifest;
    if (
      h === undefined ||
      !row.binding.bound ||
      !row.binding.manifestConfirmed ||
      !row.binding.closeConfirmed ||
      row.resourceObservation !== "original-owner-close-evidence" ||
      row.status !== "retained" ||
      row.header === undefined ||
      m === undefined ||
      m.incompleteTail ||
      h.taskId !== selection.origin.taskId ||
      h.artifactId !== selection.origin.artifactId ||
      !sameInventoryVersion(m.version, selection.manifest.version) ||
      m.bytes !== selection.manifest.bytes ||
      m.sha256 !== selection.manifest.sha256 ||
      !sameInventoryVersion(row.pathVersion, this.#assert(selection).row.pathVersion)
    )
      throw new Error("旧成果完整manifest/原关闭来源已改变，未自动重试复用");
  }
  async #readManifest(
    selection: HuntColdSelection,
    record: (value: unknown) => void,
  ): Promise<HuntColdFile> {
    const owner = this.#assert(selection),
      records = new HuntArtifactRecords(owner.location);
    const read = await this.deps.reader.manifest(
      owner.location,
      (value, offset, bytes, raw, error) => {
        this.#assert(selection);
        if (error !== undefined) throw new Error(error);
        records.consume(value, offset, bytes, raw, error);
        record(value);
      },
      undefined,
      true,
    );
    this.#assert(selection);
    if (
      records.issues.length !== 0 ||
      read.incompleteTail ||
      read.bytes !== selection.manifest.bytes ||
      read.sha256 !== selection.manifest.sha256 ||
      !sameInventoryVersion(read.version, selection.manifest.version) ||
      !this.deps.reader.resourcesConfirmed
    )
      throw new Error("冷输入原manifest字节/记录/首次close未完整确认");
    return Object.freeze({
      path: read.path,
      bytes: read.bytes,
      sha256: read.sha256,
      version: read.version,
    });
  }
  async #check(selection: HuntColdSelection): Promise<void> {
    const owner = this.#assert(selection);
    await this.deps.assertIntegration(selection.origin.semanticRoot);
    const rows = await this.deps.rows([owner.location], this.deps.source.prefix(), undefined, true),
      row = rows[0];
    if (rows.length !== 1 || row === undefined) throw new Error("冷工件原位置不再唯一");
    this.#matching(row, selection);
    this.#assert(selection);
  }
  async prepare(
    input: { fromTaskId: string; fromArtifactId?: string; semanticRoot: string },
    signal?: AbortSignal,
  ): Promise<HuntColdArtifactInput> {
    this.deps.guard();
    signal?.throwIfAborted();
    if (
      !input.fromTaskId ||
      input.fromTaskId.length > 256 ||
      (input.fromArtifactId !== undefined && !z.uuid().safeParse(input.fromArtifactId).success) ||
      !isAbsolute(input.semanticRoot) ||
      input.semanticRoot.includes("\0")
    )
      throw new Error("冷复用选择不完整");
    await this.deps.assertIntegration(input.semanticRoot, signal);
    const prefix = this.deps.source.prefix(),
      names = await huntArtifactNamesForRoot(
        this.deps.source,
        prefix,
        this.deps.reader.root,
        input.semanticRoot,
        signal,
      ),
      locations = await this.deps.reader.relatedLocations(names, signal);
    const matches: { row: HuntArtifactInventoryRow; location: HuntInventoryLocation }[] = [];
    for (let offset = 0; offset < locations.length; offset += 32)
      for (const row of await this.deps.rows(
        locations.slice(offset, offset + 32),
        prefix,
        signal,
        true,
      )) {
        const origin = row.binding.origin;
        if (
          origin?.taskId !== input.fromTaskId ||
          (input.fromArtifactId !== undefined && origin.artifactId !== input.fromArtifactId)
        )
          continue;
        const location = locations.find((value) => value.id === row.id);
        if (location === undefined) throw new Error("冷复用库存同issuer位置缺失");
        matches.push({ row, location });
      }
    if (matches.length !== 1)
      throw new Error(
        matches.length === 0
          ? "原Task没有该现场可识别的保留成果；原历史仍可查询"
          : "原Task有多份保留成果；须显式选择fromArtifactId，未猜选最新件",
      );
    const selected = matches[0];
    if (selected === undefined) throw new Error("冷复用原选择缺失");
    const { row, location } = selected,
      h = row.binding.origin,
      m = row.manifest;
    if (
      h === undefined ||
      m === undefined ||
      row.header === undefined ||
      !row.binding.bound ||
      !row.binding.manifestConfirmed ||
      !row.binding.closeConfirmed ||
      row.status !== "retained" ||
      m.incompleteTail ||
      filesystemPathKey(resolve(h.semanticRoot)) !== filesystemPathKey(resolve(input.semanticRoot))
    )
      throw new Error("原成果缺同现场完整header/manifest/首次close来源；保留原件，未受理复用", {
        cause: row.reasons,
      });
    const origin = Object.freeze({
      taskId: h.taskId,
      rootTaskId: h.rootTaskId,
      parentTaskId: h.parentTaskId,
      agentId: h.agentId,
      generation: h.generation,
      attempt: Object.freeze({ ...h.attempt }),
      intentId: h.intentId,
      semanticRoot: h.semanticRoot,
      sourceExecutionRoot: h.sourceExecutionRoot,
      ledger: Object.freeze({ ...h.ledger }),
      artifactId: h.artifactId,
      dir: h.dir,
      path: h.path,
    });
    const proof = await this.#tasks.read(origin, signal);
    let candidate: z.infer<typeof candidateSchema> | undefined;
    const metadata = await this.deps.reader.manifest(
      location,
      (value, _offset, _bytes, _raw, error) => {
        this.#tasks.assert(proof);
        if (error !== undefined) throw new Error(error);
        if (typeof value !== "object" || value === null || !("data" in value)) return;
        const data = value.data;
        if (
          typeof data !== "object" ||
          data === null ||
          !("kind" in data) ||
          data.kind !== "candidate-complete"
        )
          return;
        if (candidate !== undefined) throw new Error("旧工件完整候选重复，未猜选后者");
        candidate = candidateSchema.parse(data);
      },
      signal,
      true,
    );
    if (
      candidate === undefined ||
      candidate.artifactId !== h.artifactId ||
      metadata.sha256 !== m.sha256 ||
      metadata.bytes !== m.bytes ||
      !sameInventoryVersion(metadata.version, m.version) ||
      metadata.incompleteTail
    )
      throw new Error("旧成果缺唯一完整候选或原manifest已变");
    let isolation: z.infer<typeof isolationSchema> | undefined;
    for await (const entry of this.deps.source.entries(proof.prefix, signal))
      for (const fact of entry.facts) {
        if (
          fact.kind !== "task.evidence" ||
          fact.taskId !== h.taskId ||
          fact.observedGeneration !== h.generation ||
          fact.version !== 1 ||
          fact.source !== "appendEvidence"
        )
          continue;
        let raw: unknown;
        try {
          raw = JSON.parse(fact.text);
        } catch {
          continue;
        }
        if (
          typeof raw !== "object" ||
          raw === null ||
          !("artifactId" in raw) ||
          raw.artifactId !== h.artifactId ||
          !("isolatedExecution" in raw) ||
          raw.isolatedExecution === undefined
        )
          continue;
        const parsed = isolationSchema.parse(raw.isolatedExecution);
        if (
          parsed.artifactId !== h.artifactId ||
          parsed.semanticRoot !== h.semanticRoot ||
          parsed.sourceExecutionRoot !== h.sourceExecutionRoot ||
          parsed.mode !== candidate.mode
        )
          throw new Error("旧隔离根证据与原工件身份不一致");
        if (isolation !== undefined && !isDeepStrictEqual(isolation, parsed))
          throw new Error("旧隔离根/排除原证据矛盾");
        isolation = parsed;
      }
    if (isolation === undefined)
      throw new Error("旧成果缺原execution排除/完整baseline证据，保留原件，不捏造可恢复基线");
    if (
      candidate.candidateRoot !== join(h.dir, "candidate", "tree") ||
      dirname(candidate.graph.path) !== join(h.dir, "candidate") ||
      !/^output-[0-9]+\.blob$/u.test(basename(candidate.graph.path))
    )
      throw new Error("旧完整候选/图不在原工件专用namespace");
    const selection: HuntColdSelection = Object.freeze({
      origin,
      manifest: Object.freeze({
        path: m.path,
        bytes: m.bytes,
        sha256: m.sha256,
        version: m.version,
      }),
      graph: Object.freeze({
        path: candidate.graph.path,
        bytes: candidate.graph.bytes,
        sha256: candidate.graph.sha256,
      }),
      candidateRoot: candidate.candidateRoot,
      candidateSHA256: candidate.sha256,
      baseSHA256: candidate.baseSHA256,
      baselineSHA256: isolation.baselineSHA256,
      mode: candidate.mode,
      exclusions: Object.freeze(isolation.exclusions.map((value) => Object.freeze(value))),
    });
    this.#issued.set(selection, { location, proof, row });
    this.#matching(row, selection);
    const source: HuntColdSelectionSource = Object.freeze({
      assert: (value) => {
        this.#assert(value);
      },
      check: (value) => this.#check(value),
      readManifest: (value, record) => this.#readManifest(value, record),
    });
    const loader = new HuntRetainedArtifactLoader(selection, source, () => {
      this.deps.guard();
      signal?.throwIfAborted();
      this.#tasks.assert(proof);
    });
    try {
      return await loader.load();
    } catch (error) {
      try {
        await loader.finish();
      } catch (close) {
        if (Object.is(error, close)) {
          try {
            loader.assertPhysicalSettled();
          } catch (settlement) {
            throw new AggregateError(
              [error, close, settlement],
              "冷输入读取及资源收尾失败；保留原因",
            );
          }
          throw error;
        }
        throw new AggregateError([error, close], "冷输入读取及资源收尾失败；保留原因");
      }
      throw error;
    }
  }
}
