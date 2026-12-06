import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { isAbsolute, join, sep } from "node:path";

import { sameFileMetadata } from "./file-version.js";
import type { HuntArtifactData } from "./hunt-artifact.js";
import { HUNT_SNAPSHOT_LIMITS, SnapshotSource } from "./hunt-snapshot-source.js";
import type { SnapshotDeps } from "./hunt-snapshot-source.js";
import type { GitCapturedBlob } from "./hunt-git-objects-types.js";
import type { GitObjectsPreparedData } from "./hunt-git-objects.js";
import type { HuntGit } from "./hunt-git.js";
import type {
  GitInputSource,
  GitConfigSource,
  GitInputPurpose,
  GitInputProof,
  CapturedGitConfig,
  GitConfigCapture,
  GitConfigParser,
} from "./hunt-git-inputs.js";
import { HuntSnapshotGit } from "./hunt-snapshot-git.js";
import type { GitLayoutDiscovery, GitSourceLayout, GitFsLayout } from "./hunt-snapshot-layout.js";
import { HuntSnapshotSelection } from "./hunt-snapshot-selection.js";
import type {
  GitSelectionEntry,
  GitSelectionPlan,
  GitSelectionProof,
} from "./hunt-snapshot-selection.js";
import { HuntSnapshotOutputs } from "./hunt-snapshot-outputs.js";
import { HuntSnapshotBaseline } from "./hunt-snapshot-baseline.js";
import type { GitWorkingBaseline, WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import type { GitNestedInput } from "./hunt-snapshot-nested.js";
import type { GitObjectFileCapture, GitObjectStoreCapture } from "./hunt-snapshot-objects.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type { GitConfigRow } from "./hunt-git-inputs.js";
import type {
  CapturedGitMetadata,
  GitMetadataDescriptor,
  GitPrivateView,
  GitRefRoots,
  GitWorktreeLayout,
} from "./hunt-git-context.js";
import { HuntSnapshotVerification } from "./hunt-snapshot-verification.js";
import { HuntSnapshotFiles } from "./hunt-snapshot-files.js";
import type { GitObjectStreamInput } from "./hunt-snapshot-files.js";
import { HuntSnapshotStorage } from "./hunt-snapshot-storage.js";
import { HuntSnapshotFilesystem } from "./hunt-snapshot-filesystem.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { GitFileInput } from "./hunt-snapshot-inputs.js";
import { HuntSnapshotWorkspace } from "./hunt-snapshot-workspace.js";
import { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { Held } from "./hunt-snapshot-io.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
type Entry = SnapshotEntry;

/** Capture original bytes into retained private payloads; never follow a source link or remove files. */
export class HuntSnapshot {
  /** Only the original temporary Git reader may retire these exact registered entities. */
  gitReadOwnedPaths(): ReadonlyMap<string, Facts> {
    if (!("sourceCapture" in this.deps) || this.deps.sourceCapture.kind !== "git-read")
      throw new Error("非临时Git来源不可接管原Snapshot实体");
    this.assertPhysicalSettled();
    return new Map([...this.#managed, ...this.#payloads]);
  }
  readonly dir: string;
  readonly #limits = { ...HUNT_SNAPSHOT_LIMITS };
  #source: SnapshotSource | undefined;
  get #sourceOwner(): SnapshotSource {
    return (this.#source ??= new SnapshotSource(this.deps));
  }
  get requestedGitSelectionPath(): string | undefined {
    this.#guard();
    return this.#sourceOwner.requestedPath;
  }
  readonly #handles = new Set<Held>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #entries = new Map<string, Entry>();
  readonly #keys = new Set<string>();
  readonly #entities = new Set<string>();
  readonly #managed = new Map<string, Facts>();
  readonly #payloads = new Map<string, Facts>();
  readonly #hash = createHash("sha256");
  #root: string | undefined;
  #capture: Promise<void> | undefined;
  #finish: Promise<void> | undefined;
  #failedIO: Promise<unknown> | undefined;
  #failure: unknown;
  #closing = false;
  #complete = false;
  #bytes = 0;
  #visited = 0;
  #payloadSequence = 0;
  #gitSelection: Promise<readonly GitSelectionEntry[]> | undefined;
  #selectionContext: GitRepositoryContext | undefined;
  #selectedEntries: readonly GitSelectionEntry[] | undefined;
  #selectionDescription:
    | Readonly<{
        entries: readonly GitSelectionEntry[];
        opaquePaths: readonly string[];
        provenance: GitSelectionProof;
      }>
    | undefined;
  readonly #workingEntries: WorkingBaselineEntry[] = [];
  readonly #excludedEntries: Readonly<{ path: string; reason: string }>[] = [];
  readonly #baselineReader = new HuntSnapshotBaseline({
    guard: () => this.#guard(),
    complete: () => this.#complete,
    entries: this.#workingEntries,
    payloadRoot: () => this.dir,
    finalCheck: () => this.#finalCheck(),
    beginRetain: () => {
      this.#retaining++;
    },
    holdRetain: (original) => this.#holdRetain(original),
  });
  #metadataBytes = 0;
  #initialization: Promise<void> | undefined;
  readonly #retains = new Set<Promise<unknown>>();
  #retaining = 0;
  readonly #physical = new HuntSnapshotIO({
    handles: this.#handles,
    operations: this.#operations,
    guard: () => this.#guard(),
    notify: () => this.#notify(),
    rejectIO: (original, error) => {
      this.#failedIO ??= original;
      this.#failure ??= error;
    },
    rejectClose: (error) => {
      this.#failure ??= error;
    },
    readOnly: () => this.#sourceOwner.readOnly,
  });

  readonly #storage = new HuntSnapshotStorage({
    root: () => this.#root,
    setRoot: (root) => {
      this.#root = root;
    },
    sourceRoot: () => this.deps.sourceRoot,
    artifactDir: () => this.#sourceOwner.directory,
    dir: () => this.dir,
    physical: this.#physical,
    entries: this.#entries,
    managed: this.#managed,
    same: (a, b) => this.#same(a, b),
    facts: (facts) => this.#facts(facts),
  });

  readonly #fileReader = new HuntSnapshotFiles({
    physical: this.#physical,
    acquireFile: (path, operation) => this.#physical.acquire(operation, { path, phase: "open" }),
    payloads: this.#payloads,
    dir: () => this.dir,
    boundary: (path) => this.#boundary(path),
    same: (before, after) => this.#same(before, after),
    checkManaged: () => this.#checkManaged(),
    metadata: (bytes) => this.#metadata(bytes),
    facts: (facts) => this.#facts(facts),
    sourceBytes: () => this.#sourceOwner.consumedBytes(this.#bytes),
    addSourceBytes: (bytes) => {
      this.#sourceOwner.consumeBytes(bytes);
      this.#bytes += bytes;
    },
    nextPayloadName: () => `${this.#payloadSequence++}.blob`,
    limits: this.#limits,
  });

  readonly #selection = new HuntSnapshotSelection({
    physical: this.#physical,
    limits: this.#limits,
    entries: this.#entries,
    keys: this.#keys,
    guard: () => this.#guard(),
    metadata: (bytes) => this.#metadata(bytes),
    facts: (facts) => this.#facts(facts),
    same: (before, after) => this.#same(before, after),
    boundary: (path) => this.#boundary(path),
    sourceRoot: () => {
      if (this.#root === undefined) throw new Error("原选择缺实际sourceRoot");
      return this.#root;
    },
    managedRoot: () => this.#sourceOwner.directory,
    requestedPath: () => this.#sourceOwner.requestedPath,
    protectedPath: (path) =>
      this.#sourceOwner.readOnly ? this.#sourceOwner.protectedPath(path, this.#root) : undefined,
    beginRetain: () => {
      this.#retaining++;
    },
    holdRetain: (original) => this.#holdRetain(original),
    recordExcluded: (path, reason) => this.#record({ kind: "snapshot-excluded", path, reason }),
  });

  readonly #filesystem = new HuntSnapshotFilesystem({
    physical: this.#physical,
    entries: this.#entries,
    keys: this.#keys,
    entities: this.#entities,
    limits: this.#limits,
    root: () => this.#root,
    artifactDir: () =>
      this.deps.storageName === "result" || this.deps.storageName === "predecessor-target"
        ? this.dir
        : this.#sourceOwner.directory,
    protectedPath: (path) => this.#sourceOwner.protectedPath(path, this.#root),
    guard: () => this.#guard(),
    incrementVisited: () => ++this.#visited,
    sourceBytes: () => this.#bytes,
    addSourceBytes: (bytes) => {
      this.#bytes += bytes;
    },
    metadata: (bytes) => this.#metadata(bytes),
    facts: (facts) => this.#facts(facts),
    version: (facts) => this.#version(facts),
    same: (before, after) => this.#same(before, after),
    boundary: (path) => this.#boundary(path),
    file: (path, facts) => this.#file(path, facts),
    record: (data) => this.#record(data),
  });

  readonly #verification = new HuntSnapshotVerification({
    physical: this.#physical,
    payloads: this.#payloads,
    entries: this.#entries,
    checkManaged: () => this.#checkManaged(),
    same: (before, after) => this.#same(before, after),
    boundary: (path) => this.#boundary(path),
  });

  readonly #workspace = new HuntSnapshotWorkspace({
    artifact: () => this.#sourceOwner.hunt().artifact,
    signal: () => this.deps.signal,
    physical: this.#physical,
    entries: this.#entries,
    selection: this.#selection,
    baseline: this.#baselineReader,
    sourceRoot: () => {
      if (this.#root === undefined) throw new Error("原workspace缺真实sourceRoot");
      return this.#root;
    },
    logicalRoot: () => this.deps.sourceRoot,
    requestedPath: () => this.#sourceOwner.requestedPath,
    guard: () => this.#guard(),
    runtimeGuard: () => {
      this.deps.signal.throwIfAborted();
      this.deps.assertCurrent();
    },
    boundary: (path) => this.#boundary(path),
    same: (a, b) => this.#same(a, b),
    facts: (value) => this.#facts(value),
    payloadFacts: (path) => this.#payloads.get(path),
    metadata: (bytes) => this.#metadata(bytes),
    beginRetain: () => {
      this.#retaining++;
    },
    holdRetain: (original) => this.#holdRetain(original),
    resourcesConfirmed: () => {
      try {
        this.assertPhysicalSettled();
        return true;
      } catch {
        return false;
      }
    },
    opaquePaths: (git, objects) => this.describeGitSelection(git, objects.context).opaquePaths,
    captureMetadata: this.captureGitMetadata.bind(this),
    record: (data) => this.#record(data),
  });
  readonly #git = new HuntSnapshotGit({
    source: () => this.#sourceOwner,
    assertExecution: (root) => this.assertExecution(root),
    dir: () => this.dir,
    root: () => this.#root,
    physical: this.#physical,
    managed: this.#managed,
    payloads: this.#payloads,
    guard: () => this.#guard(),
    initialize: () => this.#initialize(),
    checkManaged: () => this.#checkManaged(),
    metadata: (bytes) => this.#metadata(bytes),
    reserveSourceBytes: (bytes) => this.#reserveSourceBytes(bytes),
    facts: (facts) => this.#facts(facts),
    same: (a, b) => this.#same(a, b),
    version: (facts) => this.#version(facts),
    file: (path, facts, input) => this.#file(path, facts, input),
    readConfig: (path, facts, bytes, boundary) => this.#readConfig(path, facts, bytes, boundary),
    record: (data) => this.#record(data),
    assertSelection: (entry) => this.#selection.assertIssued(entry),
    ignoreDirectoryPath: (git, context, objects, path) =>
      this.#workspace.gitIgnoreDirectoryPath(git, context, objects, path),
    beginRetain: () => {
      this.#retaining++;
    },
    holdRetain: (original) => this.#holdRetain(original),
    limits: this.#limits,
  });

  readonly borrowGitObjects = this.#git.borrowGitObjects.bind(this.#git);
  readonly prepareGitSelectionRoot = this.#workspace.prepareGitSelectionRoot.bind(this.#workspace);
  readonly bindGitSelectionPath = this.#workspace.bindGitSelectionPath.bind(this.#workspace);
  readonly resolveGitNativePath = this.#workspace.resolveGitNativePath.bind(this.#workspace);
  readonly gitIgnoreDirectoryPath = this.#workspace.gitIgnoreDirectoryPath.bind(this.#workspace);
  readonly describeExecutionPath = this.#workspace.describeExecutionPath.bind(this.#workspace);
  readonly assertExecutionPath = this.#workspace.assertExecutionPath.bind(this.#workspace);
  readonly resolveWorkingLinkEntry = this.#workspace.resolveWorkingLinkEntry.bind(this.#workspace);
  readonly describeWorkingAliases = this.#workspace.describeWorkingAliases.bind(this.#workspace);
  readonly assertWorkingLinkAbsence = this.#workspace.assertWorkingLinkAbsence.bind(
    this.#workspace,
  );
  readonly prepareExecution = this.#workspace.prepareExecution.bind(this.#workspace);
  readonly describeExecution = this.#workspace.describeExecution.bind(this.#workspace);
  readonly assertExecution = this.#workspace.assertExecution.bind(this.#workspace);
  readonly assertExecutionBackend = this.#workspace.assertExecutionBackend.bind(this.#workspace);
  readonly assertExecutionInput = this.#workspace.assertExecutionInput.bind(this.#workspace);
  readonly preflightExecutionNamespace = this.#workspace.preflightExecutionNamespace.bind(
    this.#workspace,
  );
  readonly assertExecutionNamespace = this.#workspace.assertExecutionNamespace.bind(
    this.#workspace,
  );
  readonly invalidateExecutionNamespace = this.#workspace.invalidateExecutionNamespace.bind(
    this.#workspace,
  );

  constructor(private readonly deps: SnapshotDeps) {
    Object.assign(this.#limits, this.#sourceOwner.limits);
    Object.freeze(this.#limits);
    if (
      !isAbsolute(deps.sourceRoot) ||
      deps.sourceRoot.includes("\0") ||
      Buffer.byteLength(deps.sourceRoot) > this.#limits.pathBytes
    )
      throw new Error("基线源根路径无效");
    this.dir = join(this.#sourceOwner.directory, deps.storageName ?? "baseline");
  }

  isGitNestedRepository(
    git: HuntGit,
    context: GitRepositoryContext,
    entry: GitSelectionEntry,
  ): Promise<boolean> {
    return this.#git.isGitNestedRepository(git, context, entry);
  }
  assertGitNestedInput(input: GitNestedInput): void {
    this.#git.assertGitNestedInput(input);
  }
  mapGitIgnoreInput(
    git: HuntGit,
    context: GitRepositoryContext,
    captured: CapturedGitMetadata,
  ): Promise<void> {
    return this.#git.mapGitIgnoreInput(git, context, captured);
  }
  mapGitIgnoreBlob(git: HuntGit, disk: CapturedGitMetadata, blob: GitCapturedBlob): Promise<void> {
    return this.#git.mapGitIgnoreBlob(git, disk, blob);
  }
  captureGitObjects(git: HuntGit, context: GitRepositoryContext): Promise<GitObjectStoreCapture> {
    return this.#git.captureGitObjects(git, context);
  }
  assertGitObjectFile(file: GitObjectFileCapture, currentOnly = false): void {
    this.#git.assertGitObjectFile(file, currentOnly);
  }
  assertGitObjectStore(store: GitObjectStoreCapture, currentOnly = false): void {
    this.#git.assertGitObjectStore(store, currentOnly);
  }

  captureGitSelection(
    git: HuntGit,
    context: GitRepositoryContext,
    plan: GitSelectionPlan,
  ): Promise<readonly GitSelectionEntry[]> {
    this.#guard();
    git.assertContext(context);
    git.assertSelectionPlan(plan);
    if (plan.repositoryRoot !== context.worktree.root || context.layout.sourceRoot !== this.#root)
      throw new Error("原选择计划缺同Snapshot真实有效worktree范围");
    if (this.#gitSelection !== undefined) throw new Error("原Git选择不得重签");
    this.#selectionContext = context;
    const original = this.#selection.capture(plan);
    this.#gitSelection = original;
    void original.then(
      (entries) => {
        this.#selectedEntries = entries;
      },
      () => {
        /* Original capture failure remains retained. */
      },
    );
    return original;
  }

  describeGitSelection(
    git: HuntGit,
    context: GitRepositoryContext,
  ): Readonly<{
    entries: readonly GitSelectionEntry[];
    opaquePaths: readonly string[];
    provenance: GitSelectionProof;
  }> {
    this.#guard();
    git.assertContextCurrent(context);
    if (context !== this.#selectionContext || this.#selectedEntries === undefined)
      throw new Error("原选择缺同Snapshot已完成context/array");
    return (this.#selectionDescription ??= Object.freeze({
      entries: this.#selectedEntries,
      opaquePaths: this.#selection.opaquePaths,
      provenance: Object.freeze(this.#selection.provenance),
    }));
  }

  verifyGitSelection(git: HuntGit, context: GitRepositoryContext): Promise<void> {
    const description = this.describeGitSelection(git, context);
    this.#retaining++;
    const original = Promise.resolve().then(async () => {
      for (const entry of description.entries) this.#selection.assertIssued(entry);
      await this.#selection.checkRequestedPath();
      await this.#verification.verify();
      await this.#workspace.checkNames();
      git.assertContextCurrent(context);
    });
    this.#holdRetain(original);
    return original;
  }

  describeWorkingBaseline(): GitWorkingBaseline {
    return this.#baselineReader.describe();
  }

  assertWorkingBaseline(cap: GitWorkingBaseline): void {
    this.#baselineReader.assert(cap);
  }
  readonly #outputs = new HuntSnapshotOutputs({
    owner: () => this,
    deps: () => this.#sourceOwner.hunt(),
    root: () => this.#root,
    physical: this.#physical,
    physicalSettled: () => this.#physical.assertSettled(this.#failure, this.#failedIO),
    payloads: this.#payloads,
    entries: this.#entries,
    baseline: this.#baselineReader,
    exclusions: () => this.#excludedEntries,
    workspace: this.#workspace,
    guard: () => this.#guard(),
    metadata: (bytes) => this.#metadata(bytes),
    same: (a, b) => this.#same(a, b),
    facts: (facts) => this.#facts(facts),
    beginRetain: () => {
      this.#retaining++;
    },
    holdRetain: (promise) => this.#holdRetain(promise),
  });
  describeOutputOwner(): HuntSnapshotOutputs {
    return this.#outputs;
  }
  readonly describeRetainedTree = this.#outputs.describeRetainedTree.bind(this.#outputs);
  readonly assertRetainedTree = this.#outputs.assertRetainedTree.bind(this.#outputs);
  readonly captureExecutionResult = this.#outputs.captureExecutionResult.bind(this.#outputs);
  readonly captureCurrentTarget = this.#outputs.captureCurrentTarget.bind(this.#outputs);
  readonly assertCapturedTree = this.#outputs.assertCapturedTree.bind(this.#outputs);
  readonly checkCapturedSource = this.#outputs.checkCapturedSource.bind(this.#outputs);
  readonly prepareCandidateBackend = this.#outputs.prepareCandidateBackend.bind(this.#outputs);
  readonly describeCandidateIO = this.#outputs.describeCandidateIO.bind(this.#outputs);
  readonly preparePredecessor = this.#outputs.preparePredecessor.bind(this.#outputs);
  readonly assertPredecessorSeed = this.#outputs.assertPredecessorSeed.bind(this.#outputs);
  readonly checkPredecessorSeed = this.#outputs.checkPredecessorSeed.bind(this.#outputs);
  readonly describePredecessorIO = this.#outputs.describePredecessorIO.bind(this.#outputs);
  readonly preparePredecessorBackend = this.#outputs.preparePredecessorBackend.bind(this.#outputs);
  readonly assertPredecessorTree = this.#outputs.assertPredecessorTree.bind(this.#outputs);
  readonly checkPredecessorInputs = this.#outputs.checkPredecessorInputs.bind(this.#outputs);
  readonly predecessorRepositoryPath = this.#outputs.predecessorRepositoryPath.bind(this.#outputs);
  readonly predecessorGitMode = this.#outputs.predecessorGitMode.bind(this.#outputs);
  readonly sourceFactsOwner = this.#outputs.sourceFactsOwner.bind(this.#outputs);
  readonly installCandidateTarget = this.#outputs.installCandidateTarget.bind(this.#outputs);
  readonly installPublicationTarget = this.#outputs.installPublicationTarget.bind(this.#outputs);
  readonly describePublicationTarget = this.#outputs.describePublicationTarget.bind(this.#outputs);
  readonly checkPublicationInputs = this.#outputs.checkPublicationInputs.bind(this.#outputs);
  readonly acceptPublicationParentChange = this.#outputs.acceptPublicationParentChange.bind(
    this.#outputs,
  );
  readonly assertPublicationParentChange = this.#outputs.assertPublicationParentChange.bind(
    this.#outputs,
  );
  assertGitSelection(entry: GitSelectionEntry): void {
    this.#selection.assertIssued(entry);
  }

  recordGitObjectInputs(data: GitObjectsPreparedData): Promise<void> {
    this.#guard();
    this.#retaining++;
    const original = this.#record(data);
    this.#holdRetain(original);
    return original;
  }

  consumeGitMetadata(bytes: number): void {
    this.#metadata(bytes);
  }

  get provenance(): {
    entries: number;
    bytes: number;
    metadataBytes: number;
    complete: boolean;
    sha256: string;
  } {
    return {
      entries: this.#visited,
      bytes: this.#bytes,
      complete: this.#complete,
      metadataBytes: this.#metadataBytes,
      sha256: this.#hash.copy().digest("hex"),
    };
  }

  #guard(): void {
    this.deps.signal.throwIfAborted();
    if (this.#closing) throw new Error("原基线已撤准入，不派发新读取或写入");
    this.deps.assertCurrent();
  }

  #notify(): void {
    try {
      this.deps.progress();
    } catch (error) {
      this.#failure ??= error;
    }
  }

  async #record(data: HuntArtifactData): Promise<void> {
    this.#guard();
    await this.#sourceOwner.append(data, () => this.#guard());
    if (data.kind !== "snapshot-complete") this.#hash.update(JSON.stringify(data) + "\n");
    if (data.kind === "snapshot-excluded")
      this.#excludedEntries.push(
        Object.freeze({ path: data.path.split(sep).join("/"), reason: data.reason }),
      );
    if (data.kind === "snapshot-entry") {
      Object.freeze(data.version);
      if (data.payload !== undefined) Object.freeze(data.payload);
      this.#workingEntries.push(Object.freeze(data));
    }
  }

  #facts(facts: BigIntStats): Facts {
    return Object.freeze({
      dev: facts.dev,
      ino: facts.ino,
      size: facts.size,
      mtimeNs: facts.mtimeNs,
      ctimeNs: facts.ctimeNs,
      mode: facts.mode,
      uid: facts.uid,
      nlink: facts.nlink,
    });
  }

  #metadata(bytes: number): void {
    if (this.#metadataBytes + bytes > this.#limits.metadataBytes)
      throw new RangeError(
        this.#sourceOwner.readOnly
          ? "只读差异来源元数据超过4MiB，原部分捕获保留，未比较。"
          : "完整基线路径/link/排除元数据超过32MiB，原部分工件保留",
      );
    this.#sourceOwner.consumeMetadata(bytes);
    this.#metadataBytes += bytes;
  }

  #version(facts: Facts): Extract<HuntArtifactData, { kind: "snapshot-entry" }>["version"] {
    return {
      dev: String(facts.dev),
      ino: String(facts.ino),
      size: String(facts.size),
      mtimeNs: String(facts.mtimeNs),
      ctimeNs: String(facts.ctimeNs),
    };
  }

  #same(original: Facts, current: Facts): boolean {
    return (
      sameFileMetadata(original, current) &&
      original.mode === current.mode &&
      original.uid === current.uid &&
      original.nlink === current.nlink
    );
  }

  #boundary(path: string): Promise<void> {
    this.#sourceOwner.assertReadablePath(path);
    return this.#storage.boundary(path);
  }

  #checkManaged(): Promise<void> {
    return this.#storage.checkManaged();
  }

  #reserveSourceBytes(bytes: number): void {
    this.#guard();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || this.#bytes + bytes > this.#limits.sourceBytes)
      throw new RangeError(
        this.#sourceOwner.readOnly
          ? "只读差异来源输入累计32MiB预算耗尽，未截断，未比较。"
          : "原全部输入累计2GiB预算耗尽，未截断",
      );
    this.#sourceOwner.consumeBytes(bytes);
    this.#bytes += bytes;
  }

  #file(
    path: string,
    original: BigIntStats,
    input?: GitFileInput | GitObjectStreamInput,
  ): Promise<{ path: string; bytes: number; sha256: string }> {
    return this.#fileReader.file(path, original, input);
  }

  #readConfig(
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ): Promise<{ bytes: number; sha256: string }> {
    return this.#fileReader.readConfig(path, facts, bytes, boundary);
  }

  #walk(path: string): Promise<void> {
    return this.#filesystem.walk(path);
  }

  async #finalCheck(): Promise<void> {
    await this.#git.checkMetadata();
    await this.#verification.verify();
    await this.#workspace.checkNames();
  }

  #initialize(): Promise<void> {
    return (this.#initialization ??= Promise.resolve().then(() => this.#storage.initialize()));
  }

  #holdRetain(original: Promise<unknown>): void {
    if (this.#retains.has(original)) return;
    this.#retains.add(original);
    void original.then(
      () => {
        this.#retaining--;
      },
      () => {
        this.#retaining--;
      },
    );
  }

  discoverGitLayout(context: GitLayoutDiscovery): Promise<GitSourceLayout | GitFsLayout> {
    return this.#git.discoverGitLayout(context);
  }
  assertGitLayout(layout: GitSourceLayout | GitFsLayout): void {
    this.#git.assertGitLayout(layout);
  }
  captureGitConditionHome(git: HuntGit, source: GitSourceLayout, home: string): Promise<string> {
    return this.#git.captureGitConditionHome(git, source, home);
  }
  prepareGitWorktreeLayout(
    git: HuntGit,
    source: GitSourceLayout,
    bare: boolean | null,
    value: string | null,
  ): Promise<GitWorktreeLayout> {
    return this.#git.prepareGitWorktreeLayout(git, source, bare, value);
  }
  prepareGitRefRoots(
    git: HuntGit,
    source: GitSourceLayout,
    format: GitRepositoryFormat,
    rows: readonly GitConfigRow[],
  ): Promise<GitRefRoots> {
    return this.#git.prepareGitRefRoots(git, source, format, rows);
  }
  prepareGitPrivateView(
    git: HuntGit,
    layout: GitSourceLayout,
    format: GitRepositoryFormat,
    rows: readonly GitConfigRow[],
    worktree: GitWorktreeLayout,
  ): Promise<GitPrivateView> {
    return this.#git.prepareGitPrivateView(git, layout, format, rows, worktree);
  }
  verifyGitMetadata(): Promise<void> {
    return this.#git.verifyGitMetadata();
  }
  captureGitMetadata(
    git: HuntGit,
    descriptor: GitMetadataDescriptor,
  ): Promise<CapturedGitMetadata> {
    return this.#git.captureGitMetadata(git, descriptor);
  }
  retainGitInput(
    git: HuntGit,
    source: GitInputSource,
    purpose: GitInputPurpose,
    sharedOID?: string,
  ): Promise<{ proof: GitInputProof; bytes: Buffer }> {
    return this.#git.retainGitInput(git, source, purpose, sharedOID);
  }
  captureGitConfig(
    git: HuntGit,
    source: GitConfigSource,
    include?: GitConfigCapture,
  ): Promise<CapturedGitConfig> {
    return this.#git.captureGitConfig(git, source, include);
  }
  verifyGitConfigInclude(
    git: HuntGit,
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
  ): Promise<void> {
    return this.#git.verifyGitConfigInclude(git, source, parent, row);
  }
  verifyGitConfigs(git: HuntGit, source: GitConfigSource): Promise<void> {
    return this.#git.verifyGitConfigs(git, source);
  }
  prepareConfigParser(): Promise<GitConfigParser> {
    return this.#git.prepareConfigParser();
  }

  capture(): Promise<void> {
    if (this.#capture !== undefined) throw new Error("原基线不得再次捕获");
    this.#capture = Promise.resolve().then(async () => {
      await this.#initialize();
      const root = this.#root;
      if (root === undefined) throw new Error("原基线根尚未确认");
      await this.#record({
        kind: "snapshot-policy",
        sourceRoot: root,
        payloadRoot: this.dir,
        limits: { ...this.#limits },
        exclusions: [
          this.#sourceOwner.managedExclusion,
          { path: ".git", reason: "git-metadata-at-each-directory" },
        ],
      });
      if (this.#gitSelection === undefined) await this.#walk(root);
      else
        await this.#filesystem.captureSelection(await this.#gitSelection, (entry) =>
          this.#selection.assertIssued(entry),
        );
      await this.#finalCheck();
      this.assertSettled();
      await this.#record({
        kind: "snapshot-complete",
        entries: this.#visited,
        bytes: this.#bytes,
        metadataBytes: this.#metadataBytes,
        sha256: this.provenance.sha256,
        directoryVersionsConfirmed: true,
        baselineComplete: true,
        isolated: false,
      });
      this.#complete = true;
      this.#baselineReader.issue(root);
    });
    return this.#capture;
  }

  finish(): Promise<void> {
    if (this.#finish === undefined) {
      this.#closing = true;
      const originalCloses = Promise.allSettled(
        [...this.#handles].map((held) => this.#physical.close(held)),
      );
      this.#finish = Promise.resolve().then(async () => {
        try {
          await Promise.allSettled([this.#capture, ...this.#retains]);
        } catch {
          /* Original business cause remains with the caller. */
        }
        await this.#outputs.finish();
        const closed = await originalCloses;
        const failures = closed.flatMap((result) =>
          result.status === "rejected" ? [result.reason as unknown] : [],
        );
        if (failures.length !== 0) throw new AggregateError(failures, "原基线关闭未确认");
        this.#workspace.confirmOriginalClosure();
        this.assertSettled();
      });
    }
    return this.#finish;
  }

  assertPhysicalSettled(): void {
    this.#outputs.assertPhysicalSettled();
    this.#physical.assertSettled(this.#failure, this.#failedIO);
  }
  assertSettled(): void {
    this.#outputs.assertSettled();
    this.#physical.assertSettled(this.#failure, this.#failedIO, this.#retaining);
  }
}
