import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";

import { HuntExecutionFilesystem } from "./hunt-execution-filesystem.js";
import type { GitWorkingBaseline, WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";

export type HuntTreeAnnotation = Readonly<{
  repositoryPath?: string;
  gitMode?: "100644" | "100755" | "120000";
  link?: Buffer;
  comparisonLink?: Buffer;
  mode?: string;
}>;
export type HuntTreeEntry = Readonly<{
  original: WorkingBaselineEntry;
  path: string;
  type: WorkingBaselineEntry["type"];
  mode: string;
  bytes: number;
  sha256: string | null;
  comparisonSHA256: string | null;
  targetBytes: string | null;
  comparisonTargetBytes: string | null;
  repositoryPath: string | null;
  gitMode: "100644" | "100755" | "120000" | null;
}>;
export type HuntRetainedTree = Readonly<{
  baseline: GitWorkingBaseline;
  sourceRoot: string;
  entries: readonly HuntTreeEntry[];
  sha256: string;
  complete: true;
  exclusions: readonly Readonly<{ path: string; reason: string }>[];
  assertCurrent: () => void;
  check: () => Promise<void>;
  pump: (entry: HuntTreeEntry, accept: (bytes: Buffer) => Promise<void>) => Promise<void>;
}>;
type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
type RetainedRefs = {
  artifactRoot: string;
  physical: HuntSnapshotIO;
  payloads: ReadonlyMap<string, Facts>;
  guard: () => void;
  metadata: (bytes: number) => void;
  baseline: () => GitWorkingBaseline;
  exclusions: () => readonly Readonly<{ path: string; reason: string }>[];
  annotate: (entry: WorkingBaselineEntry) => HuntTreeAnnotation | undefined;
  same: (before: Facts, after: Facts) => boolean;
  facts: (facts: BigIntStats) => Facts;
  beginRetain: () => void;
  holdRetain: (promise: Promise<unknown>) => void;
};

/** Historical reads validate retained bytes, never require the mutable original workspace to match. */
export class HuntSnapshotRetained {
  #tree: HuntRetainedTree | undefined;
  readonly #entries = new Set<HuntTreeEntry>();
  readonly #originals = new Set<WorkingBaselineEntry>();
  readonly #reader: HuntExecutionFilesystem;
  constructor(private readonly refs: RetainedRefs) {
    this.#reader = new HuntExecutionFilesystem({
      artifactRoot: refs.artifactRoot,
      physical: refs.physical,
      guard: refs.guard,
      runtimeGuard: refs.guard,
      metadata: refs.metadata,
      facts: refs.facts,
      assertEntry: (baseline, entry) => {
        refs.guard();
        if (baseline !== this.#tree?.baseline || !this.#originals.has(entry))
          throw new Error("历史payload不是同Snapshot完成基线的实际entry");
        baseline.assertCurrent();
      },
    });
  }
  describe(): HuntRetainedTree {
    this.refs.guard();
    if (this.#tree !== undefined) {
      this.assert(this.#tree);
      return this.#tree;
    }
    const baseline = this.refs.baseline();
    const entries = baseline.entries.map((original): HuntTreeEntry => {
      const annotation = this.refs.annotate(original);
      const link = original.type === "symlink" ? (annotation?.link ?? this.#link(original)) : null;
      if (original.type === "file" && original.payload === undefined)
        throw new Error("历史完整文件缺实际已保留payload");
      const entry = Object.freeze({
        original,
        path: original.path,
        type: original.type,
        mode: annotation?.mode ?? original.mode,
        bytes: original.payload?.bytes ?? link?.length ?? 0,
        sha256:
          original.payload?.sha256 ??
          (link === null ? null : createHash("sha256").update(link).digest("hex")),
        comparisonSHA256:
          original.payload?.sha256 ??
          (link === null
            ? null
            : createHash("sha256")
                .update(annotation?.comparisonLink ?? link)
                .digest("hex")),
        targetBytes: link?.toString("base64") ?? null,
        comparisonTargetBytes: (annotation?.comparisonLink ?? link)?.toString("base64") ?? null,
        repositoryPath: annotation?.repositoryPath ?? null,
        gitMode: annotation?.gitMode ?? null,
      });
      this.#entries.add(entry);
      this.#originals.add(original);
      return entry;
    });
    Object.freeze(entries);
    const exclusions = Object.freeze(
      this.refs.exclusions().map((entry) => Object.freeze({ ...entry })),
    );
    const sha256 = this.#hash(entries, exclusions);
    const cap: HuntRetainedTree = Object.freeze({
      baseline,
      sourceRoot: baseline.sourceRoot,
      entries,
      sha256,
      complete: true,
      exclusions,
      assertCurrent: () => this.assert(cap),
      check: () => this.check(cap),
      pump: (entry, accept) => this.pump(cap, entry, accept),
    });
    this.#tree = cap;
    this.assert(cap);
    return cap;
  }
  #link(entry: WorkingBaselineEntry): Buffer {
    const text = entry.targetBytes;
    if (text === undefined) throw new Error("历史链接缺实际原字节");
    const raw = Buffer.from(text, "base64");
    if (raw.toString("base64") !== text || raw.includes(0) || raw.length > 4096)
      throw new Error("历史链接完整字节或预算变化");
    return raw;
  }
  #hash(entries: readonly HuntTreeEntry[], exclusions: HuntRetainedTree["exclusions"]): string {
    const hash = createHash("sha256");
    for (const entry of entries) {
      this.refs.guard();
      hash.update(JSON.stringify(entry) + "\n");
    }
    for (const exclusion of exclusions) {
      this.refs.guard();
      hash.update(JSON.stringify(exclusion) + "\n");
    }
    return hash.digest("hex");
  }
  assert(cap: HuntRetainedTree): void {
    this.refs.guard();
    if (cap !== this.#tree) throw new Error("历史完整树缺同Snapshot实际发行或描述已变");
    cap.baseline.assertCurrent();
  }
  pump(
    cap: HuntRetainedTree,
    entry: HuntTreeEntry,
    accept: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    this.assert(cap);
    if (!this.#entries.has(entry) || entry.type !== "file" || entry.original.payload === undefined)
      throw new Error("历史文件流缺同原tree/entry/payload");
    const payload = entry.original.payload;
    const originalFacts = this.refs.payloads.get(payload.path);
    if (originalFacts === undefined) throw new Error("历史payload缺同原Snapshot版本登记");
    this.refs.beginRetain();
    const original = (async () => {
      const verify = async (): Promise<void> => {
        this.refs.guard();
        const facts = await this.refs.physical.io(() => lstat(payload.path, { bigint: true }));
        if (!facts.isFile() || facts.isSymbolicLink() || !this.refs.same(originalFacts, facts))
          throw new Error("历史payload原命名实体或完整版本变化");
      };
      await verify();
      await this.#reader.payload(cap.baseline, entry.original, accept);
      await verify();
      this.assert(cap);
    })();
    this.refs.holdRetain(original);
    return original;
  }
  check(cap: HuntRetainedTree): Promise<void> {
    this.assert(cap);
    this.refs.beginRetain();
    const original = (async () => {
      if (this.#hash(cap.entries, cap.exclusions) !== cap.sha256)
        throw new Error("历史树完整描述hash变化");
      for (const entry of cap.entries) {
        this.refs.guard();
        if (entry.type === "file") await this.pump(cap, entry, async () => undefined);
      }
      this.assert(cap);
    })();
    this.refs.holdRetain(original);
    return original;
  }
}
