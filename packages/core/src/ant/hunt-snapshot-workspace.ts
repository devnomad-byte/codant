import type { BigIntStats } from "node:fs";
import type { HuntArtifact, HuntArtifactData } from "./hunt-artifact.js";
import type { HuntGit, HuntGitSource } from "./hunt-git.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import type { GitWorkingSelection } from "./hunt-git-working-selection.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntSnapshotSelection, GitSelectionEntry } from "./hunt-snapshot-selection.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type {
  HuntSnapshotBaseline,
  GitWorkingBaseline,
  WorkingBaselineEntry,
} from "./hunt-snapshot-baseline.js";
import { HuntSnapshotNames } from "./hunt-snapshot-names.js";
import type { GitSelectionPath, GitWorkingPath } from "./hunt-snapshot-names.js";
import { HuntSnapshotExecution } from "./hunt-snapshot-execution.js";
import type { HuntExecutionEntryOrigin } from "./hunt-snapshot-execution.js";
import type {
  HuntExecutionRoot,
  HuntExecutionBackend,
  ExecutionFileInput,
} from "./hunt-execution-types.js";
import type { HuntExecutionNamespace } from "./hunt-execution-namespace.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";

import type { HuntPredecessorSeed } from "./hunt-predecessor.js";
import type { HuntMergeInputEntry } from "./hunt-merge-input.js";
type Facts = SnapshotEntry["facts"];
type WorkspaceRefs = {
  artifact: () => HuntArtifact;
  signal: () => AbortSignal;
  physical: HuntSnapshotIO;
  entries: Map<string, SnapshotEntry>;
  selection: HuntSnapshotSelection;
  baseline: HuntSnapshotBaseline;
  sourceRoot: () => string;
  logicalRoot: () => string;
  requestedPath?: () => string | undefined;
  guard: () => void;
  runtimeGuard: () => void;
  boundary: (path: string) => Promise<void>;
  same: (a: Facts, b: Facts) => boolean;
  facts: (value: BigIntStats) => Facts;
  payloadFacts: (path: string) => Facts | undefined;
  metadata: (bytes: number) => void;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
  resourcesConfirmed: () => boolean;
  opaquePaths: (git: HuntGit, objects: GitObjectInputs) => readonly string[];
  captureMetadata: HuntSnapshot["captureGitMetadata"];
  record: (data: HuntArtifactData) => Promise<void>;
};

/** Names and execution are facades of the original Snapshot maps, physical IO and baseline issuer. */
export class HuntSnapshotWorkspace {
  readonly #names: HuntSnapshotNames;
  #execution: HuntSnapshotExecution | undefined;
  constructor(private readonly refs: WorkspaceRefs) {
    this.#names = new HuntSnapshotNames({
      physical: refs.physical,
      entries: refs.entries,
      guard: refs.guard,
      sourceRoot: refs.sourceRoot,
      logicalRoot: refs.logicalRoot,
      requestedPath: () => refs.requestedPath?.(),
      boundary: refs.boundary,
      same: refs.same,
      facts: refs.facts,
      metadata: refs.metadata,
      assertSelection: (entry) => refs.selection.assertIssued(entry),
      assertBaseline: (cap) => refs.baseline.assert(cap),
      beginRetain: refs.beginRetain,
      holdRetain: refs.holdRetain,
    });
  }
  #executionOwner(): HuntSnapshotExecution {
    return (this.#execution ??= new HuntSnapshotExecution({
      artifact: this.refs.artifact(),
      signal: this.refs.signal(),
      physical: this.refs.physical,
      guard: this.refs.guard,
      runtimeGuard: this.refs.runtimeGuard,
      metadata: this.refs.metadata,
      facts: this.refs.facts,
      payloadFacts: this.refs.payloadFacts,
      assertBaseline: (cap) => this.refs.baseline.assert(cap),
      describePath: (baseline, git, objects, entry) =>
        this.#names.execution(baseline, git, objects, entry),
      assertPath: (cap) => this.#names.assertExecution(cap),
      resolveLink: (baseline, path) => this.#names.resolveWorking(baseline, path),
      aliases: (baseline) => this.#names.aliases(baseline),
      sourceEntities: () =>
        new Set(
          [...this.refs.entries.values()].map(
            (entry) => "inode:" + entry.facts.dev + ":" + entry.facts.ino,
          ),
        ),
      opaquePaths: this.refs.opaquePaths,
      captureMetadata: this.refs.captureMetadata,
      resourcesConfirmed: this.refs.resourcesConfirmed,
      beginRetain: this.refs.beginRetain,
      holdRetain: this.refs.holdRetain,
      record: this.refs.record,
    }));
  }
  prepareGitSelectionRoot(
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
  ): Promise<GitSelectionPath> {
    this.refs.guard();
    git.assertObjectInputs(objects);
    git.assertContextCurrent(context);
    if (context.worktree.root === null) throw new Error("原选择根缺真实工作树");
    return this.refs.selection
      .prepareRoot(context.worktree.root)
      .then((entry) => this.#names.bindSelection(git, context, objects, entry));
  }
  bindGitSelectionPath(
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    entry: GitSelectionEntry,
  ): Promise<GitSelectionPath> {
    return this.#names.bindSelection(git, context, objects, entry);
  }
  resolveGitNativePath(
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    path: string,
    selection?: GitWorkingSelection,
  ): Promise<GitSelectionPath | undefined> {
    return this.#names.resolveNative(git, context, objects, path, selection);
  }
  gitIgnoreDirectoryPath(
    git: HuntGit,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    path: string,
  ): string {
    return this.#names.ignoreDirectory(git, context, objects, path);
  }
  describeExecutionPath(
    baseline: GitWorkingBaseline,
    git: HuntGit,
    objects: GitObjectInputs | undefined,
    entry: WorkingBaselineEntry,
  ): Promise<GitWorkingPath> {
    return this.#names.execution(baseline, git, objects, entry);
  }
  assertExecutionPath(cap: GitWorkingPath): void {
    this.#names.assertExecution(cap);
  }
  resolveWorkingLinkEntry(
    baseline: GitWorkingBaseline,
    path: string,
  ): Promise<WorkingBaselineEntry | undefined> {
    return this.#names.resolveWorking(baseline, path);
  }
  describeWorkingAliases(baseline: GitWorkingBaseline): Promise<readonly string[]> {
    return this.#names.aliases(baseline);
  }
  assertWorkingLinkAbsence(baseline: GitWorkingBaseline, target: string): Promise<void> {
    return this.#names.absence(baseline, target);
  }
  checkNames(): Promise<void> {
    return this.#names.check();
  }
  prepareExecution(
    action: HuntPreparationAction,
    git: HuntGit,
    source: HuntGitSource,
    objects?: GitObjectInputs,
  ): Promise<HuntExecutionRoot> {
    return this.#executionOwner().prepare(
      this.refs.baseline.describe(),
      action,
      git,
      source,
      objects,
    );
  }
  annotateSourceEntry(
    cap: HuntExecutionRoot,
    entry: WorkingBaselineEntry,
  ): Readonly<{
    repositoryPath?: string;
    gitMode?: "100644" | "100755" | "120000";
    link?: Buffer;
    comparisonLink?: Buffer;
  }> {
    return this.#executionOwner().annotateSourceEntry(cap, entry);
  }
  acceptPredecessor(root: HuntExecutionRoot, seed: HuntPredecessorSeed): void {
    this.#executionOwner().acceptPredecessor(root, seed);
  }
  predecessorRepositoryPath(root: HuntExecutionRoot, path: string): string {
    return this.#executionOwner().predecessorRepositoryPath(root, path);
  }
  predecessorGitMode(
    root: HuntExecutionRoot,
    entry: HuntMergeInputEntry,
  ): "100644" | "100755" | "120000" {
    return this.#executionOwner().predecessorGitMode(root, entry);
  }
  annotateCapturedExecutionEntry(
    cap: HuntExecutionRoot,
    entry: WorkingBaselineEntry,
  ): Readonly<{
    mode?: string;
    repositoryPath?: string;
    gitMode?: "100644" | "100755" | "120000";
    link?: Buffer;
    comparisonLink?: Buffer;
  }> {
    return this.#executionOwner().annotateCapturedEntry(cap, entry);
  }
  describeExecutionOrigin(
    cap: HuntExecutionRoot,
    path: string,
  ): HuntExecutionEntryOrigin | undefined {
    return this.#executionOwner().describeExecutionOrigin(cap, path);
  }
  describeExecution(): HuntExecutionRoot {
    return this.#executionOwner().describeExecution();
  }
  assertExecution(cap: HuntExecutionRoot): void {
    this.#executionOwner().assertExecution(cap);
  }
  assertExecutionBackend(backend: HuntExecutionBackend): void {
    this.#executionOwner().assertBackend(backend);
  }
  assertExecutionInput(input: ExecutionFileInput): void {
    this.#executionOwner().assertInput(input);
  }
  preflightExecutionNamespace(
    cap: HuntExecutionRoot,
    reuseCurrent = false,
  ): Promise<HuntExecutionNamespace> {
    return this.#executionOwner().preflightExecutionNamespace(cap, reuseCurrent);
  }
  assertExecutionNamespace(witness: HuntExecutionNamespace): void {
    this.#executionOwner().assertExecutionNamespace(witness);
  }
  invalidateExecutionNamespace(cap: HuntExecutionRoot): void {
    this.#executionOwner().invalidateExecutionNamespace(cap);
  }
  confirmOriginalClosure(): void {
    this.#execution?.confirmOriginalClosure();
  }
}
