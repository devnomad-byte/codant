import type { HuntColdArtifactInput } from "@codant/core/ant";
import { HuntArtifactReuse } from "./hunt-artifact-reuse.js";
import { filesystemPathKey } from "@codant/core/platform";
import { isAbsolute, resolve } from "node:path";
import { HuntArtifactReader, HuntInventoryChanged } from "./hunt-artifact-reader.js";
import type {
  HuntInventoryLocation,
  HuntInventoryVersion,
  HuntManifestRead,
  HuntInventoryFileRead,
} from "./hunt-artifact-reader.js";
import { HuntArtifactRecords } from "./hunt-artifact-records.js";
import { bindHuntArtifacts, huntArtifactNamesForRoot } from "./hunt-artifact-source.js";
import type { HuntArtifactBinding } from "./hunt-artifact-source.js";
import type { HuntInventoryHeader, HuntPublicationInventory } from "./hunt-artifact-records.js";
import type { TaskQueryPrefix, TaskQuerySource } from "./task-query-source.js";
import { verifyScoutMemoryArtifacts } from "./scout-memory-artifact-proof.js";
import type { ScoutMemoryArtifactProofInput } from "./scout-memory-artifact-proof.js";

export interface HuntArtifactInventoryRow {
  readonly id: string;
  readonly location: string;
  readonly category: "artifacts" | "worktrees";
  readonly kind: string;
  readonly status: "retained" | "needs-review";
  readonly phase: string;
  readonly header?: HuntInventoryHeader;
  readonly pathVersion: HuntInventoryVersion;
  readonly manifest?: HuntManifestRead;
  readonly binding: HuntArtifactBinding;
  readonly candidate?: HuntArtifactRecords["candidate"];
  readonly versions: Readonly<Record<string, string>>;
  readonly publications: readonly HuntPublicationInventory[];
  readonly reasons: readonly string[];
  readonly evidence: { method: "task/evidence"; taskId: string } | null;
  readonly resourceObservation: "original-owner-close-evidence" | "unknown";
}
export interface HuntInventoryPage {
  readonly source: "retained-hunt-artifact-inventory";
  readonly version: 1;
  readonly namespaceSHA256: string;
  readonly prefix: TaskQueryPrefix;
  readonly data: readonly HuntArtifactInventoryRow[];
  readonly nextCursor?: string;
  readonly complete: boolean;
}
export interface HuntManifestBytePage {
  readonly source: "original-retained-manifest-bytes";
  readonly version: 1;
  readonly entryId: string;
  readonly path: string;
  readonly manifest: HuntInventoryFileRead;
  readonly chunks: readonly { offset: number; bytes: number; base64: string }[];
  readonly nextCursor?: string;
  readonly complete: boolean;
}
export interface HuntInventoryStartup {
  readonly source: "retained-hunt-artifact-inventory";
  readonly version: 1;
  readonly namespaceSHA256: string;
  readonly prefix: TaskQueryPrefix;
  readonly observed: number;
  readonly mapped: number;
  readonly needsReview: number;
  readonly unknownPublicationRoots: readonly string[];
}
type Cursor = {
  version: 1;
  namespaceSHA256: string;
  throughSeq: number;
  fingerprint: string;
  after: number;
  taskId: string | null;
};
const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
function decode(value: string): Record<string, unknown> {
  if (value.length > 8192) throw new Error("工件库存游标超预算");
  const raw: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("工件库存游标不完整");
  return raw as Record<string, unknown>;
}
/** Query projection only; no task state, publication or historical bytes are rewritten. */
export class HuntArtifactInventory {
  readonly #reader: HuntArtifactReader;
  readonly #reuse: HuntArtifactReuse;
  #startup: HuntInventoryStartup | undefined;
  readonly #operations = new Set<Promise<unknown>>();
  readonly #stopSignal = new AbortController();
  #startupPromise: Promise<HuntInventoryStartup> | undefined;
  #draining: Promise<void> | undefined;
  #stopping = false;
  constructor(
    readonly source: TaskQuerySource,
    root: string,
    guard: () => void,
  ) {
    this.#reader = new HuntArtifactReader(root, guard);
    this.#reuse = new HuntArtifactReuse({
      source,
      reader: this.#reader,
      guard,
      rows: (...args) => this.#rows(...args),
      assertIntegration: (...args) => this.#assertIntegration(...args),
    });
  }
  #prefix(cursor?: Record<string, unknown>): TaskQueryPrefix {
    if (cursor === undefined) return this.source.prefix();
    if (typeof cursor.throughSeq !== "number" || typeof cursor.fingerprint !== "string")
      throw new Error("工件原journal游标来源无效");
    return this.source.prefix(cursor.throughSeq, cursor.fingerprint);
  }
  async #rows(
    locations: readonly HuntInventoryLocation[],
    prefix: TaskQueryPrefix,
    signal?: AbortSignal,
    exactRoute = false,
  ): Promise<readonly HuntArtifactInventoryRow[]> {
    const items: {
      location: HuntInventoryLocation;
      records: HuntArtifactRecords;
      read: HuntManifestRead | undefined;
      failure: string | undefined;
    }[] = [];
    for (const location of locations) {
      signal?.throwIfAborted();
      const records = new HuntArtifactRecords(location);
      let read: HuntManifestRead | undefined, failure: string | undefined;
      try {
        read = await this.#reader.manifest(
          location,
          (...args) => records.consume(...args),
          signal,
          exactRoute,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (this.#reader.hasUnconfirmedClose) throw error;
        if (error instanceof HuntInventoryChanged) throw error;
        failure = error instanceof Error ? error.message : "原库存读取失败，保留待核";
      }
      items.push({ location, records, read, failure });
    }
    const bindings = await bindHuntArtifacts(this.source, prefix, items, signal);
    return Object.freeze(
      items.map((item) => {
        const { location, records, read } = item,
          header = records.header;
        const binding: HuntArtifactBinding = bindings.get(location.id) ?? {
          bound: false,
          closeConfirmed: false,
          manifestConfirmed: false,
          reason: "旧/陌生工件没有可靠原TaskID来源",
        };
        const reasons = [
          ...records.issues,
          ...(item.failure === undefined ? [] : [item.failure]),
          ...(read?.incompleteTail ? ["原JSONL末记录尚未完成，未截为完整"] : []),
          ...(binding.reason === undefined ? [] : [binding.reason]),
        ];
        if (header !== undefined && !binding.manifestConfirmed)
          reasons.push("原manifest当前完整字节尚无同owner/evidence哈希确认，未证明阶段资源关闭");
        const row: HuntArtifactInventoryRow = {
          id: location.id,
          location: location.path,
          category: location.category,
          kind: location.kind,
          status: reasons.length === 0 ? "retained" : "needs-review",
          phase: records.phase,
          ...(header === undefined ? {} : { header }),
          pathVersion: location.version,
          ...(read === undefined ? {} : { manifest: read }),
          binding,
          ...(records.candidate === undefined ? {} : { candidate: records.candidate }),
          versions: Object.freeze({ ...records.versions }),
          publications: records.publications,
          reasons: Object.freeze(reasons),
          evidence:
            binding.bound && binding.origin !== undefined
              ? { method: "task/evidence", taskId: binding.origin.taskId }
              : null,
          resourceObservation:
            binding.bound && binding.closeConfirmed ? "original-owner-close-evidence" : "unknown",
        };
        return Object.freeze(row);
      }),
    );
  }
  async #scanStartup(signal?: AbortSignal): Promise<HuntInventoryStartup> {
    const namespace = await this.#reader.locations(signal),
      prefix = this.source.prefix(),
      unknown = new Set<string>();
    let mapped = 0,
      needsReview = 0;
    for (let offset = 0; offset < namespace.locations.length; offset += 32) {
      const rows = await this.#rows(namespace.locations.slice(offset, offset + 32), prefix, signal);
      for (const row of rows) {
        if (row.binding.bound) mapped++;
        if (row.status === "needs-review") needsReview++;
        if (this.#blocks(row) && row.binding.origin !== undefined)
          unknown.add(row.binding.origin.semanticRoot);
      }
    }
    const after = await this.#reader.locations(signal);
    if (namespace.sha256 !== after.sha256)
      throw new HuntInventoryChanged("启动库存命名/版本在原分页期间变化，未冒认完整");
    if (!this.#reader.resourcesConfirmed) throw new Error("启动库存原扫描资源未关闭");
    const result: HuntInventoryStartup = Object.freeze({
      source: "retained-hunt-artifact-inventory",
      version: 1,
      namespaceSHA256: namespace.sha256,
      prefix,
      observed: namespace.locations.length,
      mapped,
      needsReview,
      unknownPublicationRoots: Object.freeze([...unknown]),
    });
    this.#startup = result;
    return result;
  }
  get startupObservation(): HuntInventoryStartup {
    if (this.#startup === undefined) throw new Error("工件库存启动业务准入盘点尚未完成");
    return this.#startup;
  }
  #blocks(row: HuntArtifactInventoryRow): boolean {
    if (!row.binding.bound) return false;
    return (
      row.publications.some((p) => p.unknown) ||
      (row.publications.length !== 0 &&
        (!row.binding.manifestConfirmed || !row.binding.closeConfirmed)) ||
      row.header === undefined ||
      (row.header !== undefined &&
        (row.manifest === undefined ||
          row.manifest.incompleteTail ||
          row.reasons.some(
            (reason) =>
              reason.includes("publication") ||
              reason.includes("JSONL记录") ||
              reason.includes("sequence"),
          )))
    );
  }
  /** The original publisher calls this immediately before a new integration; queries remain available. */
  async #assertIntegration(semanticRoot: string, signal?: AbortSignal): Promise<void> {
    void this.startupObservation;
    if (!isAbsolute(semanticRoot) || semanticRoot.includes("\0"))
      throw new Error("新集成缺原semanticRoot");
    const key = filesystemPathKey(resolve(semanticRoot)),
      prefix = this.source.prefix(),
      names = await huntArtifactNamesForRoot(
        this.source,
        prefix,
        this.#reader.root,
        semanticRoot,
        signal,
      ),
      locations = await this.#reader.relatedLocations(names, signal);
    for (let offset = 0; offset < locations.length; offset += 32)
      for (const row of await this.#rows(
        locations.slice(offset, offset + 32),
        prefix,
        signal,
        true,
      ))
        if (
          row.binding.origin !== undefined &&
          filesystemPathKey(resolve(row.binding.origin.semanticRoot)) === key &&
          this.#blocks(row)
        )
          throw new Error(
            "该原现场有未知/未确认发布；保留工件并按原TaskID查询，不自动重派、清理或继续集成",
            {
              cause: {
                taskId: row.binding.origin.taskId,
                artifactId: row.binding.origin.artifactId,
                location: row.location,
                publications: row.publications,
                reasons: row.reasons,
              },
            },
          );
    const after = await this.#reader.relatedLocations(names, signal);
    if (JSON.stringify(after) !== JSON.stringify(locations))
      throw new HuntInventoryChanged("相关原现场工件在集成库存准入期间版本变化，请重新确认");
  }
  async #list(
    input: { taskId?: string; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<HuntInventoryPage> {
    void this.startupObservation;
    const limit = input.limit ?? 20;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 32 ||
      (input.taskId !== undefined &&
        (typeof input.taskId !== "string" ||
          input.taskId.length === 0 ||
          input.taskId.length > 256))
    )
      throw new Error("工件库存分页参数无效");
    const cursor = input.cursor === undefined ? undefined : decode(input.cursor),
      prefix = this.#prefix(cursor),
      namespace = await this.#reader.locations(signal);
    let after = 0;
    const taskId = input.taskId ?? null;
    if (cursor !== undefined) {
      if (
        cursor.version !== 1 ||
        cursor.namespaceSHA256 !== namespace.sha256 ||
        cursor.taskId !== taskId ||
        !Number.isSafeInteger(cursor.after) ||
        typeof cursor.after !== "number" ||
        cursor.after < 0 ||
        cursor.after > namespace.locations.length
      )
        throw new HuntInventoryChanged("工件库存游标不属于原来源/任务/当前路径版本，请重开查询");
      after = cursor.after;
    }
    const data: HuntArtifactInventoryRow[] = [];
    while (after < namespace.locations.length && data.length < limit) {
      const count = Math.min(limit - data.length, namespace.locations.length - after),
        rows = await this.#rows(namespace.locations.slice(after, after + count), prefix, signal);
      after += count;
      for (const row of rows)
        if (taskId === null || (row.binding.bound && row.binding.origin?.taskId === taskId))
          data.push(row);
    }
    if ((await this.#reader.locations(signal)).sha256 !== namespace.sha256)
      throw new HuntInventoryChanged("工件库存页读取期间原来源变化");
    const next: Cursor = {
      version: 1,
      namespaceSHA256: namespace.sha256,
      throughSeq: prefix.throughSeq,
      fingerprint: prefix.fingerprint,
      after,
      taskId,
    };
    return Object.freeze({
      source: "retained-hunt-artifact-inventory",
      version: 1,
      namespaceSHA256: namespace.sha256,
      prefix,
      data: Object.freeze(data),
      complete: after === namespace.locations.length,
      ...(after === namespace.locations.length ? {} : { nextCursor: encode(next) }),
    });
  }
  async #read(
    input: { entryId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<HuntManifestBytePage> {
    void this.startupObservation;
    const limit = input.limit ?? 1;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 2 ||
      !/^[a-f0-9]{64}$/u.test(input.entryId)
    )
      throw new Error("工件原文分页参数无效");
    const namespace = await this.#reader.locations(signal),
      location = namespace.locations.find((item) => item.id === input.entryId);
    if (location === undefined) throw new Error("原库存位置不存在，不补建工件");
    const cursor = input.cursor === undefined ? undefined : decode(input.cursor);
    let start = 0;
    if (cursor !== undefined) {
      if (
        cursor.version !== 1 ||
        cursor.entryId !== input.entryId ||
        cursor.namespaceSHA256 !== namespace.sha256 ||
        typeof cursor.offset !== "number" ||
        !Number.isSafeInteger(cursor.offset) ||
        cursor.offset < 0 ||
        typeof cursor.manifestSHA256 !== "string"
      )
        throw new HuntInventoryChanged("原manifest游标来源无效");
      start = cursor.offset;
    }
    const {
      read: manifest,
      chunks,
      next,
    } = await this.#reader.rawPage(location, start, limit, signal);
    if (cursor !== undefined && cursor.manifestSHA256 !== manifest.sha256)
      throw new HuntInventoryChanged("原manifest完整字节版本变化，请重开原文查询");
    const complete = next === manifest.bytes;
    return Object.freeze({
      source: "original-retained-manifest-bytes",
      version: 1,
      entryId: input.entryId,
      path: manifest.path,
      manifest,
      chunks: Object.freeze(chunks),
      complete,
      ...(complete
        ? {}
        : {
            nextCursor: encode({
              version: 1,
              entryId: input.entryId,
              namespaceSHA256: namespace.sha256,
              manifestSHA256: manifest.sha256,
              offset: next,
            }),
          }),
    });
  }
  #accept<T>(operation: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.#stopping) return Promise.reject(new Error("原工件库存owner关闭中，不接新查询/集成"));
    const combined =
      signal === undefined
        ? this.#stopSignal.signal
        : AbortSignal.any([this.#stopSignal.signal, signal]);
    combined.throwIfAborted();
    const original = operation(combined);
    this.#operations.add(original);
    void original.then(
      () => this.#operations.delete(original),
      () => this.#operations.delete(original),
    );
    return original;
  }
  startup(signal?: AbortSignal): Promise<HuntInventoryStartup> {
    this.#startupPromise ??= this.#accept((current) => this.#scanStartup(current), signal);
    return this.#startupPromise;
  }
  list(
    input: { taskId?: string; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<HuntInventoryPage> {
    return this.#accept((current) => this.#list(input, current), signal);
  }
  read(
    input: { entryId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<HuntManifestBytePage> {
    return this.#accept((current) => this.#read(input, current), signal);
  }
  assertIntegration(semanticRoot: string, signal?: AbortSignal): Promise<void> {
    return this.#accept((current) => this.#assertIntegration(semanticRoot, current), signal);
  }
  verifyMemoryArtifacts(
    input: ScoutMemoryArtifactProofInput,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.#accept(
      (current) =>
        verifyScoutMemoryArtifacts(this.#reader, this.source, this.source.prefix(), input, current),
      signal,
    );
  }
  prepareReuse(
    input: { fromTaskId: string; fromArtifactId?: string; semanticRoot: string },
    signal?: AbortSignal,
  ): Promise<HuntColdArtifactInput> {
    return this.#accept((current) => this.#reuse.prepare(input, current), signal);
  }
  stop(): void {
    this.#stopping = true;
    this.#stopSignal.abort(new Error("原库存host关闭，结束只读扫描观察；不取消任何原Task"));
  }
  get resourcesConfirmed(): boolean {
    return this.#reader.resourcesConfirmed && this.#operations.size === 0;
  }
  drain(): Promise<void> {
    if (this.#draining !== undefined) return this.#draining;
    this.stop();
    this.#draining = Promise.allSettled([...this.#operations]).then(() => this.#reader.drain());
    return this.#draining;
  }
}
