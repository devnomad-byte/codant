import { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntSnapshotDeps } from "./hunt-snapshot-source.js";
import { HuntSnapshotPredecessor } from "./hunt-predecessor.js";
import type { HuntPredecessorSeed } from "./hunt-predecessor.js";
import type { HuntColdArtifactInput } from "./hunt-cold-types.js";
import type { HuntMergeInputTree, HuntMergeInputEntry } from "./hunt-merge-input.js";
import type { HuntGit, HuntGitSource } from "./hunt-git.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import { HuntSnapshotRetained } from "./hunt-snapshot-retained.js";
import type { HuntRetainedTree, HuntTreeAnnotation } from "./hunt-snapshot-retained.js";
import { HuntSnapshotResults } from "./hunt-snapshot-results.js";
import { HuntSnapshotCandidate } from "./hunt-snapshot-candidate.js";
import type { HuntCandidateBackend } from "./hunt-snapshot-candidate.js";
import { HuntCapturedSourceFacts } from "./hunt-captured-source-facts.js";
import { HuntCandidateInstaller } from "./hunt-candidate-install.js";
import { createHuntPublicationTarget } from "./hunt-publication-target.js";
import type { HuntPublicationTarget } from "./hunt-publication-target.js";
import { HuntPublicationInputs } from "./hunt-publication-inputs.js";
import type {
  HuntPublicationInstallation,
  HuntPublicationParentChange,
} from "./hunt-candidate-publication.js";
import type { HuntMergeCandidate, HuntMergeCandidateProducer } from "./hunt-merge-candidate.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { HuntSnapshotWorkspace } from "./hunt-snapshot-workspace.js";
import type { HuntSnapshotBaseline, WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { BigIntStats } from "node:fs";
type Facts = SnapshotEntry["facts"];
type OutputRefs = {
  owner: () => HuntSnapshot;
  deps: () => HuntSnapshotDeps;
  root: () => string | undefined;
  physical: HuntSnapshotIO;
  physicalSettled: () => void;
  payloads: Map<string, Facts>;
  entries: Map<string, SnapshotEntry>;
  baseline: HuntSnapshotBaseline;
  exclusions: () => readonly Readonly<{ path: string; reason: string }>[];
  workspace: HuntSnapshotWorkspace;
  guard: () => void;
  metadata: (bytes: number) => void;
  same: (a: Facts, b: Facts) => boolean;
  facts: (facts: BigIntStats) => Facts;
  beginRetain: () => void;
  holdRetain: (promise: Promise<unknown>) => void;
};
/** Mechanical responsibility extraction: all original state maps, IO and retain callbacks stay on this Snapshot. */
export class HuntSnapshotOutputs {
  readonly #publicationTargets = new WeakMap<HuntMergeCandidate, Promise<HuntPublicationTarget>>();
  #publicationInputs: HuntPublicationInputs | undefined;
  #retainedTree: HuntSnapshotRetained | undefined;
  #results: HuntSnapshotResults | undefined;
  #candidate: HuntSnapshotCandidate | undefined;
  #sourceFacts: HuntCapturedSourceFacts | undefined;
  #installer: HuntCandidateInstaller | undefined;
  #publicationInstaller: HuntCandidateInstaller | undefined;
  #predecessor: HuntSnapshotPredecessor | undefined;
  #predecessorRequest:
    | Readonly<{
        git: HuntGit;
        source: HuntGitSource;
        objects: GitObjectInputs | undefined;
        input: HuntColdArtifactInput;
        action: HuntPreparationAction;
        original: Promise<HuntPredecessorSeed>;
      }>
    | undefined;
  constructor(private readonly refs: OutputRefs) {}
  #retainedOwner(): HuntSnapshotRetained {
    return (this.#retainedTree ??= new HuntSnapshotRetained({
      artifactRoot: this.refs.deps().artifact.dir,
      physical: this.refs.physical,
      payloads: this.refs.payloads,
      guard: () => this.refs.guard(),
      metadata: (bytes) => this.refs.metadata(bytes),
      baseline: () => this.refs.baseline.describe(),
      exclusions: this.refs.exclusions,
      annotate: (entry) =>
        this.refs.deps().annotateTree?.(entry) ?? this.#originalAnnotation(entry),
      same: (a, b) => this.refs.same(a, b),
      facts: (facts) => this.refs.facts(facts),
      beginRetain: () => {
        this.refs.beginRetain();
      },
      holdRetain: (promise) => this.refs.holdRetain(promise),
    }));
  }
  describeRetainedTree(): HuntRetainedTree {
    return this.#retainedOwner().describe();
  }
  assertRetainedTree(tree: HuntRetainedTree): void {
    this.#retainedOwner().assert(tree);
  }
  #originalAnnotation(entry: WorkingBaselineEntry): HuntTreeAnnotation | undefined {
    if (this.refs.deps().storageName !== undefined) return undefined;
    const root = this.refs.workspace.describeExecution();
    const origin = this.refs.workspace.describeExecutionOrigin(root, entry.path);
    if (origin === undefined || origin.entry !== entry)
      throw new Error("历史基线缺同原隔离entry映射");
    return {
      repositoryPath: origin.repositoryPath,
      ...(origin.gitMode === null ? {} : { gitMode: origin.gitMode }),
      ...(origin.materializedLinkBytes === null
        ? {}
        : { comparisonLink: Buffer.from(origin.materializedLinkBytes, "base64") }),
    };
  }
  #resultsOwner(): HuntSnapshotResults {
    return (this.#results ??= new HuntSnapshotResults({
      sourceRoot: this.refs.deps().sourceRoot,
      guard: () => this.refs.guard(),
      assertExecution: (root) => this.refs.workspace.assertExecution(root),
      annotate: (root, entry) => this.refs.workspace.annotateCapturedExecutionEntry(root, entry),
      sourceAnnotation: (entry) =>
        this.refs.workspace.annotateSourceEntry(this.refs.workspace.describeExecution(), entry),
      create: (storageName, sourceRoot, assertCurrent, annotateTree) =>
        new HuntSnapshot({
          ...this.refs.deps(),
          storageName,
          sourceRoot,
          protectedPaths: this.refs.workspace.describeExecution().exclusions.flatMap((entry) => {
            const prefix = this.refs.workspace.describeExecution().git?.backend.prefix ?? "";
            if (prefix !== "" && !entry.path.startsWith(prefix)) return [];
            return [
              Object.freeze({
                path: prefix === "" ? entry.path : entry.path.slice(prefix.length),
                reason: entry.reason,
              }),
            ];
          }),
          assertCurrent: () => {
            this.refs.guard();
            assertCurrent();
          },
          ...(annotateTree === undefined ? {} : { annotateTree }),
        }),
      beginRetain: () => {
        this.refs.beginRetain();
      },
      holdRetain: (promise) => this.refs.holdRetain(promise),
    }));
  }
  captureExecutionResult(root: HuntExecutionRoot): Promise<HuntRetainedTree> {
    return this.#resultsOwner().captureResult(root);
  }
  captureCurrentTarget(): Promise<HuntRetainedTree> {
    return this.#resultsOwner().captureTarget();
  }
  assertCapturedTree(tree: HuntRetainedTree): void {
    this.#resultsOwner().assert(tree);
  }
  checkCapturedSource(tree: HuntRetainedTree): Promise<void> {
    return this.#resultsOwner().checkSource(tree);
  }

  #candidateOwner(): HuntSnapshotCandidate {
    return (this.#candidate ??= new HuntSnapshotCandidate({
      artifact: this.refs.deps().artifact,
      signal: this.refs.deps().signal,
      physical: this.refs.physical,
      guard: () => this.refs.guard(),
      metadata: (bytes) => this.refs.metadata(bytes),
      facts: (facts) => this.refs.facts(facts),
      assertExecution: (root) => this.refs.workspace.assertExecution(root),
      assertTree: (tree) => {
        if (!("baseline" in tree))
          throw new Error("normal candidate backend cannot adopt a cold predecessor");
        if (tree === this.#retainedOwner().describe()) this.#retainedOwner().assert(tree);
        else this.#resultsOwner().assert(tree);
      },
    }));
  }
  prepareCandidateBackend(
    root: HuntExecutionRoot,
    action: HuntPreparationAction,
  ): Promise<HuntCandidateBackend> {
    return this.#candidateOwner().prepare(root, action);
  }
  describeCandidateIO(): HuntSnapshotCandidate {
    return this.#candidateOwner();
  }

  sourceFactsOwner(): HuntCapturedSourceFacts {
    return (this.#sourceFacts ??= new HuntCapturedSourceFacts({
      root: () => this.refs.root(),
      entries: this.refs.entries,
      guard: () => this.refs.guard(),
      assertTree: (tree) => this.#retainedOwner().assert(tree),
    }));
  }
  installCandidateTarget(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
    parent: { root: HuntExecutionRoot; artifactRoot: string; guard: () => void },
  ): Promise<void> {
    owner.assertSnapshot(this.refs.owner());
    owner.assert(candidate);
    this.#resultsOwner().assert(candidate.ours);
    const target = this.#resultsOwner().sourceSnapshot(candidate.ours),
      factsOwner = target.sourceFactsOwner(),
      cap = factsOwner.describe(candidate.ours);
    const originalTarget = target;
    return target
      .describeOutputOwner()
      .#installCandidate(owner, candidate, parent, factsOwner.copy(cap), () => {
        this.refs.guard();
        parent.guard();
        factsOwner.assert(cap);
        if (this.#resultsOwner().sourceSnapshot(candidate.ours) !== originalTarget)
          throw new Error("parent交接originaltarget issuer已换");
      });
  }
  #installCandidate(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
    parent: { root: HuntExecutionRoot; artifactRoot: string; guard: () => void },
    sourceEntries: ReadonlyMap<string, SnapshotEntry>,
    guard: () => void,
  ): Promise<void> {
    guard();
    this.#installer ??= new HuntCandidateInstaller({
      physical: this.refs.physical,
      guard,
      sourceRoot: candidate.ours.sourceRoot,
      sourceEntries,
      assertCandidate: (cap) => {
        if (cap !== candidate)
          throw new Error("installer candidate is not original producer object");
        owner.assert(candidate);
      },
      parent,
    });
    this.refs.beginRetain();
    const original = this.#installer.install(candidate);
    this.refs.holdRetain(original);
    return original;
  }
  describePublicationTarget(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
  ): Promise<HuntPublicationTarget> {
    owner.assertSnapshot(this.refs.owner());
    owner.assert(candidate);
    this.#resultsOwner().assert(candidate.ours);
    const previous = this.#publicationTargets.get(candidate);
    if (previous !== undefined) return previous;
    const target = this.#resultsOwner().sourceSnapshot(candidate.ours),
      outputs = target.describeOutputOwner(),
      factsOwner = target.sourceFactsOwner(),
      cap = factsOwner.describe(candidate.ours);
    outputs.refs.beginRetain();
    const original = createHuntPublicationTarget(
      factsOwner,
      cap,
      candidate,
      outputs.refs.physical,
      () => {
        this.refs.guard();
        outputs.refs.guard();
        factsOwner.assert(cap);
        if (this.#resultsOwner().sourceSnapshot(candidate.ours) !== target)
          throw new Error("本次publication target issuer变化");
      },
    );
    this.#publicationTargets.set(candidate, original);
    outputs.refs.holdRetain(original);
    return original;
  }
  checkPublicationInputs(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
  ): Promise<void> {
    owner.assertSnapshot(this.refs.owner());
    owner.assert(candidate);
    this.#resultsOwner().assert(candidate.ours);
    this.#publicationInputs ??= new HuntPublicationInputs({
      entries: this.refs.entries,
      physical: this.refs.physical,
      baseline: this.refs.baseline.describe(),
      guard: () => this.refs.guard(),
    });
    this.refs.beginRetain();
    const original = this.#publicationInputs.check();
    this.refs.holdRetain(original);
    return original;
  }
  acceptPublicationParentChange(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
    change: HuntPublicationParentChange,
  ): void {
    this.assertPublicationParentChange(owner, candidate, change);
    if (this.#publicationInputs === undefined)
      throw new Error("原immutable publication inputs未先准入");
    this.#publicationInputs.acceptBackupParent(change, (value) =>
      this.assertPublicationParentChange(owner, candidate, value),
    );
  }
  installPublicationTarget(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
    publication: HuntPublicationInstallation,
  ): Promise<void> {
    owner.assertSnapshot(this.refs.owner());
    owner.assert(candidate);
    this.#resultsOwner().assert(candidate.ours);
    const target = this.#resultsOwner().sourceSnapshot(candidate.ours),
      factsOwner = target.sourceFactsOwner(),
      cap = factsOwner.describe(candidate.ours);
    return target
      .describeOutputOwner()
      .#installPublication(owner, candidate, publication, factsOwner.copy(cap), () => {
        this.refs.guard();
        publication.guard();
        factsOwner.assert(cap);
        if (this.#resultsOwner().sourceSnapshot(candidate.ours) !== target)
          throw new Error("publication originaltarget Snapshot issuer已换");
      });
  }
  #installPublication(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
    publication: HuntPublicationInstallation,
    sourceEntries: ReadonlyMap<string, SnapshotEntry>,
    guard: () => void,
  ): Promise<void> {
    guard();
    this.#publicationInstaller ??= new HuntCandidateInstaller({
      physical: this.refs.physical,
      guard,
      sourceRoot: candidate.ours.sourceRoot,
      sourceEntries,
      assertCandidate: (cap) => {
        if (cap !== candidate)
          throw new Error("installer candidate is not original producer object");
        owner.assert(candidate);
      },
      parent: null,
    });
    this.refs.beginRetain();
    let original: Promise<void>;
    try {
      original = this.#publicationInstaller.installPublication(candidate, publication);
    } catch (error) {
      original = Promise.reject(error);
    }
    this.refs.holdRetain(original);
    return original;
  }
  assertPublicationParentChange(
    owner: HuntMergeCandidateProducer,
    candidate: HuntMergeCandidate,
    change: HuntPublicationParentChange,
  ): void {
    owner.assertSnapshot(this.refs.owner());
    owner.assert(candidate);
    this.#resultsOwner().assert(candidate.ours);
    const outputs = this.#resultsOwner().sourceSnapshot(candidate.ours).describeOutputOwner();
    if (outputs.#publicationInstaller === undefined || change.plan.candidate !== candidate)
      throw new Error("发布父目录增量缺同target Installer登记");
    outputs.#publicationInstaller.assertPublicationParentChange(change);
  }
  #predecessorOwner(): HuntSnapshotPredecessor {
    return (this.#predecessor ??= new HuntSnapshotPredecessor({
      snapshot: this.refs.owner(),
      artifact: this.refs.deps().artifact,
      signal: this.refs.deps().signal,
      physical: this.refs.physical,
      physicalSettled: this.refs.physicalSettled,
      guard: () => this.refs.guard(),
      metadata: (bytes) => this.refs.metadata(bytes),
      facts: (stats) => this.refs.facts(stats),
      createTarget: (root) =>
        new HuntSnapshot({
          ...this.refs.deps(),
          storageName: "predecessor-target",
          sourceRoot: root.executionRoot,
          protectedPaths: root.exclusions.flatMap((entry) => {
            const prefix = root.git?.backend.prefix ?? "";
            if (prefix !== "" && !entry.path.startsWith(prefix)) return [];
            return [
              {
                path: prefix === "" ? entry.path : entry.path.slice(prefix.length),
                reason: entry.reason,
              },
            ];
          }),
          assertCurrent: () => {
            this.refs.guard();
            this.refs.workspace.assertExecution(root);
          },
          annotateTree: (entry) => this.refs.workspace.annotateCapturedExecutionEntry(root, entry),
        }),
      repositoryPath: (root, path) => this.refs.workspace.predecessorRepositoryPath(root, path),
      currentGitMode: (root, entry) => this.refs.workspace.predecessorGitMode(root, entry),
      adopt: (root, seed) => this.refs.workspace.acceptPredecessor(root, seed),
    }));
  }
  preparePredecessor(
    git: HuntGit,
    source: HuntGitSource,
    objects: GitObjectInputs | undefined,
    input: HuntColdArtifactInput,
    action: HuntPreparationAction,
  ): Promise<HuntPredecessorSeed> {
    const previous = this.#predecessorRequest;
    if (previous !== undefined) {
      if (
        previous.git !== git ||
        previous.source !== source ||
        previous.objects !== objects ||
        previous.input !== input ||
        previous.action !== action
      )
        throw new Error("seed cannot replace original accepted new-task request");
      return previous.original;
    }
    this.refs.beginRetain();
    let original: Promise<HuntPredecessorSeed>;
    try {
      original = this.#predecessorOwner().prepare(git, source, objects, input, action);
    } catch (error) {
      original = Promise.reject(error);
    }
    this.#predecessorRequest = Object.freeze({ git, source, objects, input, action, original });
    this.refs.holdRetain(original);
    return original;
  }
  assertPredecessorSeed(seed: HuntPredecessorSeed): void {
    this.#predecessorOwner().assert(seed);
  }
  checkPredecessorSeed(seed: HuntPredecessorSeed): Promise<void> {
    return this.#predecessorOwner().check(seed);
  }
  describePredecessorIO(): HuntSnapshotCandidate {
    return this.#predecessorOwner().io;
  }
  preparePredecessorBackend(
    root: HuntExecutionRoot,
    action: HuntPreparationAction,
  ): Promise<HuntCandidateBackend> {
    return this.#predecessorOwner().backend(root, action);
  }
  assertPredecessorTree(tree: HuntMergeInputTree): void {
    this.#predecessorOwner().assertTree(tree);
  }
  checkPredecessorInputs(): Promise<void> {
    return this.#predecessorOwner().checkInputs();
  }
  predecessorRepositoryPath(path: string): string {
    return this.#predecessorOwner().repositoryPath(path);
  }
  predecessorGitMode(entry: HuntMergeInputEntry): "100644" | "100755" | "120000" {
    return this.#predecessorOwner().gitMode(entry);
  }
  async finish(): Promise<void> {
    await this.#predecessor?.finish();
    await this.#publicationInstaller?.finish();
    await this.#installer?.finish();
    await this.#results?.finish();
  }
  assertPhysicalSettled(): void {
    this.#predecessor?.assertPhysicalSettled();
    this.#publicationInstaller?.assertSettled();
    this.#installer?.assertSettled();
    this.#results?.assertPhysicalSettled();
  }
  assertSettled(): void {
    this.#predecessor?.assertSettled();
    this.#publicationInstaller?.assertSettled();
    this.#installer?.assertSettled();
    this.#results?.assertSettled();
  }
}
