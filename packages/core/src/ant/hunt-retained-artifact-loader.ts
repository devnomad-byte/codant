import { HuntColdReader, sameColdVersion } from "./hunt-cold-reader.js";
import { HuntColdManifestRecords } from "./hunt-cold-manifest.js";
import { HuntColdCandidate } from "./hunt-cold-candidate.js";
import { isAbsolute, join, relative, sep } from "node:path";
import type {
  HuntColdArtifactInput,
  HuntColdSelection,
  HuntColdSelectionSource,
  HuntColdTree,
  HuntColdTreeEntry,
} from "./hunt-cold-types.js";

/** Fresh read-only capability issuer. It never reconstitutes an old Snapshot/ExecutionLease or grants writes. */
export class HuntRetainedArtifactLoader {
  static readonly #issued = new WeakSet<HuntColdArtifactInput>();
  readonly #trees = new WeakSet<HuntColdTree>();
  readonly #members = new WeakMap<HuntColdTree, ReadonlySet<HuntColdTreeEntry>>();
  readonly #reader: HuntColdReader;
  readonly #operations = new Set<Promise<unknown>>();
  #input: HuntColdArtifactInput | undefined;
  #original: Promise<HuntColdArtifactInput> | undefined;
  #failure: unknown;
  #failed = false;
  #stopping = false;
  #finish: Promise<void> | undefined;
  constructor(
    private readonly selection: HuntColdSelection,
    private readonly source: HuntColdSelectionSource,
    private readonly guard: () => void,
  ) {
    source.assert(selection);
    guard();
    this.#reader = new HuntColdReader(selection.origin.dir, () => this.#current());
  }
  #observe<T>(original: Promise<T>): Promise<T> {
    this.#operations.add(original);
    void original.then(
      () => this.#operations.delete(original),
      (error: unknown) => {
        if (!this.#failed) {
          this.#failed = true;
          this.#failure = error;
        }
        this.#operations.delete(original);
      },
    );
    return original;
  }
  static assert(input: HuntColdArtifactInput): void {
    if (!this.#issued.has(input)) throw new Error("冷工件输入缺实际新loader发行来源");
    input.assertCurrent();
  }
  #current(): void {
    this.guard();
    this.source.assert(this.selection);
    if (this.#stopping || this.#failed)
      throw new Error("冷工件输入已撤准入；旧原件保留", { cause: this.#failure });
  }
  #sameManifest(value: HuntColdArtifactInput["manifest"]): void {
    const before = this.selection.manifest;
    if (
      value.path !== before.path ||
      value.bytes !== before.bytes ||
      value.sha256 !== before.sha256 ||
      !sameColdVersion(value.version, before.version)
    )
      throw new Error("冷工件完整原manifest/8facts变化");
  }
  #inside(root: string, path: string): void {
    const rel = relative(root, path);
    if (isAbsolute(rel) || rel === "" || rel === ".." || rel.startsWith(".." + sep))
      throw new Error("冷完整payload不在原baseline准确命名空间");
  }
  #tree(
    sourceRoot: string,
    entries: readonly HuntColdTreeEntry[],
    sha256: string,
    exclusions: HuntColdTree["exclusions"],
    payloads: ReadonlyMap<HuntColdTreeEntry, { path: string; bytes: number; sha256: string }>,
  ): HuntColdTree {
    const tree: HuntColdTree = Object.freeze({
      source: "verified-retained-cold-tree",
      sourceRoot,
      entries,
      sha256,
      complete: true,
      exclusions,
      assertCurrent: () => this.assertTree(tree),
      check: () => this.check(),
      pump: (entry, accept) => this.pump(tree, entry, payloads, accept),
    });
    this.#trees.add(tree);
    this.#members.set(tree, new Set(entries));
    return tree;
  }
  assertTree(tree: HuntColdTree): void {
    this.#current();
    if (!this.#trees.has(tree)) throw new Error("冷完整历史树缺同实际loader发行");
  }
  pump(
    tree: HuntColdTree,
    entry: HuntColdTreeEntry,
    payloads: ReadonlyMap<HuntColdTreeEntry, { path: string; bytes: number; sha256: string }>,
    accept: (raw: Buffer) => Promise<void>,
  ): Promise<void> {
    this.assertTree(tree);
    return this.#observe(this.#pump(tree, entry, payloads, accept));
  }
  async #pump(
    tree: HuntColdTree,
    entry: HuntColdTreeEntry,
    payloads: ReadonlyMap<HuntColdTreeEntry, { path: string; bytes: number; sha256: string }>,
    accept: (raw: Buffer) => Promise<void>,
  ): Promise<void> {
    this.assertTree(tree);
    if (!this.#members.get(tree)?.has(entry) || entry.type !== "file")
      throw new Error("冷文件流缺同原issued tree/entry");
    const payload = payloads.get(entry);
    if (payload === undefined) throw new Error("冷文件流缺实际原完整payload");
    await this.#reader.file(payload.path, payload, accept);
    this.assertTree(tree);
  }
  load(): Promise<HuntColdArtifactInput> {
    this.#current();
    if (this.#original !== undefined) return this.#original;
    return (this.#original = this.#load().catch((error: unknown) => {
      if (!this.#failed) {
        this.#failed = true;
        this.#failure = error;
      }
      throw error;
    }));
  }
  async #load(): Promise<HuntColdArtifactInput> {
    await this.source.check(this.selection);
    this.#current();
    const records = new HuntColdManifestRecords(this.selection, () => this.#current());
    const before = await this.source.readManifest(this.selection, (value) =>
      records.consume(value),
    );
    this.#sameManifest(before);
    this.#current();
    const baseline = await records.base();
    let bytes = 0;
    for (const entry of baseline.entries) {
      this.#current();
      if (entry.type === "file") {
        const payload = baseline.payloads.get(entry);
        if (payload === undefined) throw new Error("冷baseline缺实际原payload");
        this.#inside(join(this.selection.origin.dir, "baseline"), payload.path);
        bytes += payload.bytes;
        if (bytes > 2 * 1024 ** 3) throw new Error("冷baseline完整文件超过原2GiB预算");
        await this.#reader.file(payload.path, payload);
      }
    }
    const candidate = await new HuntColdCandidate(this.selection, this.#reader, () =>
      this.#current(),
    ).load();
    await this.#reader.check();
    const after = await this.source.readManifest(this.selection, () => undefined);
    this.#sameManifest(after);
    await this.source.check(this.selection);
    this.#current();
    this.#reader.assertPhysicalSettled();
    const base = this.#tree(
      baseline.sourceRoot,
      baseline.entries,
      this.selection.baseSHA256,
      baseline.exclusions,
      baseline.payloads,
    );
    const theirs = this.#tree(
      baseline.sourceRoot,
      candidate.entries,
      this.selection.candidateSHA256,
      this.selection.exclusions,
      candidate.payloads,
    );
    const input: HuntColdArtifactInput = Object.freeze({
      source: "verified-retained-cold-artifact",
      version: 1,
      origin: this.selection.origin,
      manifest: before,
      graph: candidate.graph,
      originalBaselineSHA256: this.selection.baselineSHA256,
      originalBaseSHA256: this.selection.baseSHA256,
      candidateSHA256: this.selection.candidateSHA256,
      base,
      theirs,
      assertCurrent: () => {
        this.#current();
        if (input !== this.#input) throw new Error("冷工件输入不是同新loader实际发行");
      },
      check: () => this.check(),
      finish: () => this.finish(),
      assertPhysicalSettled: () => this.assertPhysicalSettled(),
    });
    this.#input = input;
    HuntRetainedArtifactLoader.#issued.add(input);
    return input;
  }
  check(): Promise<void> {
    this.#current();
    return this.#observe(this.#check());
  }
  async #check(): Promise<void> {
    this.#current();
    await this.source.check(this.selection);
    await this.#reader.check();
    const current = await this.source.readManifest(this.selection, () => undefined);
    this.#sameManifest(current);
    this.#current();
    this.#reader.assertPhysicalSettled();
  }
  assertPhysicalSettled(): void {
    if (this.#operations.size !== 0) throw new Error("冷输入原accepted Promise尚未确认");
    this.#reader.assertPhysicalSettled();
  }
  finish(): Promise<void> {
    if (this.#finish !== undefined) return this.#finish;
    this.#stopping = true;
    return (this.#finish = (async () => {
      await Promise.allSettled([
        ...this.#operations,
        ...(this.#original === undefined ? [] : [this.#original]),
      ]);
      await this.#reader.finish();
      this.#reader.assertPhysicalSettled();
      if (this.#failed) throw this.#failure;
    })());
  }
}
