import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";
import type { HuntArtifact } from "./hunt-artifact.js";
import type { GitWorkingSelection } from "./hunt-git-working-selection.js";
import type { HuntGit, HuntGitSource } from "./hunt-git.js";
import { contains } from "./read-boundary.js";

type Kind = "stage" | "others";
const LIMITS = {
  metadataBytes: 32 * 1024 * 1024,
  uniquePaths: 100_000,
  pathBytes: 4096,
};
const MAX_RECORD = LIMITS.pathBytes + 96;
function streamFacts() {
  return {
    rawBytes: 0,
    rawRecords: 0,
    rawHash: createHash("sha256"),
    savedBytes: 0,
    savedRecords: 0,
    savedHash: createHash("sha256"),
  };
}
type Stream = {
  rawBytes: number;
  rawRecords: number;
  rawSha256: string;
  savedBytes: number;
  savedRecords: number;
  savedSha256: string;
};
type Provenance = {
  listComplete: boolean;
  indexVersionConfirmed: boolean;
  baselineComplete: false;
  isolated: false;
  uniquePaths: number;
  metadataBytes: number;
  streams: Record<Kind, Stream>;
};
export type HuntInventoryData =
  | {
      kind: "inventory-policy";
      sourceRoot: string;
      repositoryRoot: string;
      prefix: string;
      limits: typeof LIMITS;
      selection: "tracked-and-standard-legal-untracked";
      metadataAccounting: "raw-record-and-absolute-path-bytes";
      exclusions: {
        systemConfig: false;
        globalConfig: false;
        repositoryConfig: true;
        repositoryIncludes: "captured-effective-config-graph";
        ignoreSources: readonly string[];
        versionsConfirmed: boolean;
      };
    }
  | {
      kind: "inventory-entry" | "inventory-excluded" | "inventory-rejected";
      stream: Kind;
      rawBase64: string;
      recordComplete: boolean;
      path?: string;
      pathBytes?: string;
      relativePath?: string;
      reason?: string;
      tag?: string;
      mode?: string;
      oid?: string;
      stage?: number;
      opaque?: "gitlink-or-nested-repository";
    }
  | ({ kind: "inventory-complete" } & Provenance);

/** Fixed raw records feed the original manifest; Git and FD capabilities stay with their owners. */
export class HuntGitInventory {
  readonly #streams = { stage: streamFacts(), others: streamFacts() };
  readonly #paths = new Map<string, { path: string; mask: number }>();
  #capture: Promise<void> | undefined;
  #finish: Promise<void> | undefined;
  #settled = false;
  #closing = false;
  #complete = false;
  #metadataBytes = 0;
  #carry: Buffer = Buffer.alloc(0);
  #selection: GitWorkingSelection | undefined;
  #indexConfirmed = false;

  constructor(
    private readonly deps: {
      git: HuntGit;
      source: HuntGitSource;
      artifact: HuntArtifact;
      signal: AbortSignal;
      assertCurrent: () => void;
    },
  ) {}

  get provenance(): Provenance {
    const streams = {} as Record<Kind, Stream>;
    for (const kind of ["stage", "others"] as const) {
      const facts = this.#streams[kind];
      streams[kind] = {
        rawBytes: facts.rawBytes,
        rawRecords: facts.rawRecords,
        rawSha256: facts.rawHash.copy().digest("hex"),
        savedBytes: facts.savedBytes,
        savedRecords: facts.savedRecords,
        savedSha256: facts.savedHash.copy().digest("hex"),
      };
    }
    return {
      listComplete: this.#complete,
      indexVersionConfirmed: this.#indexConfirmed,
      baselineComplete: false,
      isolated: false,
      uniquePaths: this.#paths.size,
      metadataBytes: this.#metadataBytes,
      streams,
    };
  }

  #guard(): void {
    this.deps.signal.throwIfAborted();
    this.deps.assertCurrent();
    if (this.#closing) throw new Error("原Git清单准入已撤销");
    this.deps.git.assertSource();
    if (this.#selection !== undefined) this.deps.git.assertWorkingSelection(this.#selection);
  }

  #append(data: HuntInventoryData): Promise<void> {
    this.#guard();
    return this.deps.artifact.append(data.kind, () => this.#guard(), data);
  }

  async #entry(kind: Kind, record: Buffer): Promise<HuntInventoryData> {
    const repository = this.deps.source.repository;
    if (repository === undefined) throw new Error("原Git清单没有完整repository");
    const tab = kind === "stage" ? record.indexOf(9) : -1;
    const header = kind === "stage" ? record.subarray(0, tab).toString("ascii") : "";
    const fields =
      kind === "stage"
        ? /^([HSMhsm]) (100644|100755|120000|160000|040000) ([a-f0-9]{40}|[a-f0-9]{64}) ([0-3])$/.exec(
            header,
          )
        : null;
    if (
      kind === "stage" &&
      (tab < 0 || fields === null || !Buffer.from(header, "ascii").equals(record.subarray(0, tab)))
    )
      throw new Error("原Gitstage mode/OID/stage/tag未确认");
    const bytes = record.subarray(kind === "stage" ? tab + 1 : 0, record.length - 1);
    const rawPath = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    const opaque = kind === "others" && rawPath.endsWith("/");
    const path = opaque ? rawPath.slice(0, -1) : rawPath;
    const binding = await this.#selection?.resolvePath(path);
    if (
      opaque &&
      (binding === undefined ||
        this.#selection === undefined ||
        !this.#selection.opaquePaths.includes(binding.entry.repositoryPath))
    )
      throw new Error("原native目录尾slash缺同已确认opaque选择cap");
    if (
      bytes.length < 1 ||
      bytes.length > LIMITS.pathBytes ||
      !Buffer.from(rawPath).equals(bytes) ||
      path.split("/").some((part) => part === "" || part === "." || part === "..")
    )
      throw new Error("原Git路径不能完整表达或超过4KiB，未trim或替换");
    const nativeAbsolute = resolve(repository.root, path);
    const absolute = binding?.entry.path ?? nativeAbsolute;
    if (
      !contains(repository.root, absolute, false) ||
      relative(repository.root, nativeAbsolute).split(sep).join("/") !== path ||
      Buffer.byteLength(absolute) > LIMITS.pathBytes
    )
      throw new Error("原Git路径在宿主不可表达或越界");
    const key = filesystemPathKey(absolute),
      previous = this.#paths.get(key),
      mask = previous?.mask ?? 0;
    const stage = fields === null ? undefined : Number(header.slice(-1));
    if (stage !== undefined && (header.slice(0, 1).toUpperCase() === "M") !== stage > 0)
      throw new Error("原Git tag与unmerged stage来源矛盾");
    const bit = stage === undefined ? 16 : 1 << stage;
    if (
      (previous !== undefined && previous.path !== path) ||
      (mask & bit) !== 0 ||
      (stage === undefined && mask !== 0) ||
      (stage !== undefined && (mask & 16) !== 0) ||
      (stage === 0 && (mask & 14) !== 0) ||
      (stage !== undefined && stage > 0 && (mask & 1) !== 0)
    )
      throw new Error("原Git同stage重复、别名或tracked/others来源冲突");
    const metadata = record.length + Buffer.byteLength(absolute);
    if (
      (!this.#paths.has(key) && this.#paths.size >= LIMITS.uniquePaths) ||
      this.#metadataBytes + metadata > LIMITS.metadataBytes
    )
      throw new RangeError("原Git清单超过10万路径或32MiB元数据，保留部分工件");
    this.#paths.set(key, { path, mask: mask | bit });
    this.#metadataBytes += metadata;
    const outside = !contains(this.deps.source.sourceRoot, absolute, false);
    const excluded =
      outside ||
      contains(this.deps.artifact.dir, absolute, true) ||
      path.split("/").some((part) => filesystemPathKey(part) === filesystemPathKey(".git"));
    return {
      kind: excluded ? "inventory-excluded" : "inventory-entry",
      stream: kind,
      rawBase64: record.toString("base64"),
      recordComplete: true,
      path,
      pathBytes: bytes.toString("base64"),
      ...(opaque ? { opaque: "gitlink-or-nested-repository" as const } : {}),
      ...(outside
        ? { reason: "outside-source-root" }
        : {
            relativePath: relative(this.deps.source.sourceRoot, absolute).split(sep).join("/"),
            ...(excluded ? { reason: "git-metadata-or-managed-artifact" } : {}),
          }),
      ...(fields === null
        ? {}
        : {
            tag: header.slice(0, 1),
            mode: header.slice(2, 8),
            oid: header.slice(9, header.lastIndexOf(" ")),
            stage: Number(header.slice(-1)),
          }),
    };
  }

  async #save(kind: Kind, record: Buffer, complete: boolean): Promise<void> {
    let failure: unknown;
    let data: HuntInventoryData;
    try {
      if (!complete || record.length > MAX_RECORD)
        throw new RangeError("原Git NUL记录未完整或超过固定预算");
      data = await this.#entry(kind, record);
    } catch (error) {
      failure = error;
      data = {
        kind: "inventory-rejected",
        stream: kind,
        rawBase64: record.toString("base64"),
        recordComplete: complete,
        reason: error instanceof Error ? error.message : "原记录解析失败",
      };
    }
    try {
      await this.#append(data);
    } catch (error) {
      if (failure !== undefined)
        throw new AggregateError([failure, error], "原Git记录拒绝与保存均失败", { cause: failure });
      throw error;
    }
    const facts = this.#streams[kind];
    facts.savedBytes += record.length;
    if (complete) facts.savedRecords++;
    facts.savedHash.update(record);
    if (failure !== undefined) throw failure;
  }

  async #accept(kind: Kind, raw: Buffer): Promise<void> {
    const facts = this.#streams[kind];
    facts.rawBytes += raw.length;
    facts.rawHash.update(raw);
    for (let offset = raw.indexOf(0); offset !== -1; offset = raw.indexOf(0, offset + 1))
      facts.rawRecords++;
    let start = 0;
    while (start < raw.length) {
      const end = raw.indexOf(0, start),
        length = (end < 0 ? raw.length : end + 1) - start;
      if (this.#carry.length + length > MAX_RECORD) {
        const fragment = Buffer.concat([
          this.#carry,
          raw.subarray(start, start + Math.min(length, MAX_RECORD - this.#carry.length)),
        ]);
        await this.#save(kind, fragment, false);
      }
      const record = Buffer.concat([this.#carry, raw.subarray(start, start + length)]);
      this.#carry = Buffer.alloc(0);
      if (end < 0) {
        this.#carry = record;
        break;
      }
      await this.#save(kind, record, true);
      start = end + 1;
    }
  }

  capture(): Promise<void> {
    if (this.#capture !== undefined || this.#closing) throw new Error("原Git清单不得重派");
    const original = Promise.resolve().then(async () => {
      this.#guard();
      const repository = this.deps.source.repository;
      if (repository === undefined) throw new Error("原Git清单缺repository来源");
      const selection = this.deps.git.describeWorkingSelection();
      this.deps.git.assertWorkingSelection(selection);
      if (
        selection.context.worktree.root !== repository.root ||
        selection.context.worktree.prefix !== repository.prefix ||
        selection.context.layout.sourceRoot !== this.deps.source.sourceRoot
      )
        throw new Error("原Inventory缺同Source/实际工作树选择cap");
      this.#selection = selection;
      this.#indexConfirmed = selection.objects.indexVersionConfirmed;
      await this.#append({
        kind: "inventory-policy",
        sourceRoot: this.deps.source.sourceRoot,
        repositoryRoot: repository.root,
        prefix: repository.prefix,
        limits: LIMITS,
        selection: "tracked-and-standard-legal-untracked",
        metadataAccounting: "raw-record-and-absolute-path-bytes",
        exclusions: {
          systemConfig: false,
          globalConfig: false,
          repositoryConfig: true,
          repositoryIncludes: "captured-effective-config-graph",
          versionsConfirmed: selection.exclusionVersionsConfirmed,
          ignoreSources: [
            "repository/per-directory .gitignore",
            "repository info/exclude",
            "captured effective core.excludesFile or fixed native HOME git/ignore",
          ],
        },
      });
      for (const kind of ["stage", "others"] as const) {
        this.#carry = Buffer.alloc(0);
        await this.deps.git.readInventory(kind, (raw) => this.#accept(kind, raw));
        if (this.#carry.length !== 0) await this.#save(kind, this.#carry, false);
      }
      await selection.check();
      selection.assert();
      await this.#append({
        kind: "inventory-complete",
        ...this.provenance,
        listComplete: true,
      });
      this.#complete = true;
    });
    this.#capture = original;
    void original.then(
      () => {
        this.#settled = true;
      },
      () => {
        this.#settled = true;
      },
    );
    return original;
  }

  finish(): Promise<void> {
    this.#closing = true;
    return (this.#finish ??=
      this.#capture?.then(
        () => {},
        () => {},
      ) ?? Promise.resolve());
  }

  assertSettled(): void {
    if (this.#capture !== undefined && !this.#settled)
      throw new Error("原Git清单capture/accepted ledger sink仍未确认", {
        cause: this.#capture,
      });
  }
}
