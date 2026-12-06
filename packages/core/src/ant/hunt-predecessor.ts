import { createHash } from "node:crypto";
import { filesystemPathKey } from "../platform.js";
import type { BigIntStats } from "node:fs";
import type { HuntArtifact, HuntArtifactIdentity } from "./hunt-artifact.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { HuntGit, HuntGitSource } from "./hunt-git.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import type { HuntColdArtifactInput, HuntColdOrigin } from "./hunt-cold-types.js";
import { HuntRetainedArtifactLoader } from "./hunt-retained-artifact-loader.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";
import type { HuntRetainedTree } from "./hunt-snapshot-retained.js";
import { pumpHuntMergeInput } from "./hunt-merge-input.js";
import type { HuntMergeInputTree, HuntMergeInputEntry } from "./hunt-merge-input.js";
import { HuntFilesystemThreeWay } from "./hunt-filesystem-three-way.js";
import type { HuntMergeNode } from "./hunt-filesystem-three-way.js";
import { HuntSnapshotCandidate } from "./hunt-snapshot-candidate.js";
import type { HuntCandidateBackend } from "./hunt-snapshot-candidate.js";
import { HuntCandidateInstaller } from "./hunt-candidate-install.js";
import type { HuntCandidateInstallationInput } from "./hunt-candidate-install.js";
import { HuntExecutionLinks } from "./hunt-execution-links.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { MaterializedFile } from "./hunt-execution-filesystem.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";

export type HuntPredecessorSeed = Readonly<{
  identity: Readonly<HuntArtifactIdentity>;
  artifactId: string;
  executionRoot: string;
  executionRootMode: string;
  freshBaselineSHA256: string;
  origin: HuntColdOrigin;
  manifestSHA256: string;
  originalBaseSHA256: string;
  candidateSHA256: string;
  seedSHA256: string;
  status: "clean";
  complete: true;
  nodes: readonly HuntMergeNode[];
  graph: MaterializedFile;
  assertCurrent: () => void;
}>;
export type HuntPredecessorData = Readonly<{
  kind: "predecessor-seed";
  phase: "admitted" | "conflicted" | "installed";
  artifactId: string;
  predecessor: HuntColdOrigin;
  manifestSHA256: string;
  originalBaseSHA256: string;
  candidateSHA256: string;
  freshBaselineSHA256: string;
  executionRoot: string;
  seedSHA256?: string;
  graph?: MaterializedFile;
  conflicts?: number;
  originalIndexWritten: false;
  published: false;
}>;
type Refs = {
  snapshot: HuntSnapshot;
  artifact: HuntArtifact;
  signal: AbortSignal;
  physical: HuntSnapshotIO;
  guard: () => void;
  physicalSettled: () => void;
  metadata: (bytes: number) => void;
  facts: (value: BigIntStats) => SnapshotEntry["facts"];
  createTarget: (root: HuntExecutionRoot) => HuntSnapshot;
  repositoryPath: (root: HuntExecutionRoot, path: string) => string;
  currentGitMode: (
    root: HuntExecutionRoot,
    entry: HuntMergeInputEntry,
  ) => "100644" | "100755" | "120000";
  adopt: (root: HuntExecutionRoot, seed: HuntPredecessorSeed) => void;
};

/** A distinct new-task seed owner; neither historical authority nor final one-shot caches are adopted. */
export class HuntSnapshotPredecessor {
  static readonly #issued = new WeakSet<HuntPredecessorSeed>();
  readonly io: HuntSnapshotCandidate;
  #original: Promise<HuntPredecessorSeed> | undefined;
  #input: HuntColdArtifactInput | undefined;
  #git: HuntGit | undefined;
  #root: HuntExecutionRoot | undefined;
  #fresh: HuntRetainedTree | undefined;
  #target: HuntSnapshot | undefined;
  #targetTree: HuntRetainedTree | undefined;
  #installer: HuntCandidateInstaller | undefined;
  #installation: HuntCandidateInstallationInput | undefined;
  #action: HuntPreparationAction | undefined;
  #seed: HuntPredecessorSeed | undefined;
  #pending = false;
  #ready = false;
  readonly #entries = new Set<HuntMergeInputEntry>();
  #failure: unknown;
  #failed = false;
  constructor(private readonly refs: Refs) {
    this.io = new HuntSnapshotCandidate({
      purpose: "predecessor",
      artifact: refs.artifact,
      signal: refs.signal,
      physical: refs.physical,
      guard: refs.guard,
      metadata: refs.metadata,
      facts: refs.facts,
      assertExecution: (root) => refs.snapshot.assertExecution(root),
      assertTree: (tree) => this.assertTree(tree),
    });
  }
  static assertIssued(seed: HuntPredecessorSeed): void {
    if (!this.#issued.has(seed))
      throw new Error("predecessor seed lacks actual new Snapshot issuer");
    seed.assertCurrent();
  }
  #current(): void {
    this.refs.guard();
    if (this.#failed)
      throw new Error("original predecessor preparation failed", { cause: this.#failure });
    if (this.#input !== undefined) HuntRetainedArtifactLoader.assert(this.#input);
    if (this.#root !== undefined) this.refs.snapshot.assertExecution(this.#root);
  }
  assertTree(tree: HuntMergeInputTree): void {
    this.#current();
    const input = this.#input;
    if (input === undefined) throw new Error("predecessor input was not admitted");
    if (tree === input.base || tree === input.theirs) {
      tree.assertCurrent();
      return;
    }
    if (tree === this.#fresh) {
      this.refs.snapshot.assertRetainedTree(this.#fresh);
      return;
    }
    throw new Error("predecessor merge cannot read an unissued tree");
  }
  async checkInputs(): Promise<void> {
    this.#current();
    const input = this.#input,
      fresh = this.#fresh;
    if (input === undefined || fresh === undefined)
      throw new Error("predecessor full inputs missing");
    await input.check();
    await fresh.check();
    await fresh.baseline.check();
    if (this.#target !== undefined && this.#targetTree !== undefined)
      await this.#targetTree.baseline.check();
    this.#current();
  }
  repositoryPath(path: string): string {
    this.#current();
    if (this.#root === undefined) throw new Error("predecessor lacks new original execution root");
    return this.refs.repositoryPath(this.#root, path);
  }
  gitMode(entry: HuntMergeInputEntry): "100644" | "100755" | "120000" {
    this.#current();
    if (!this.#entries.has(entry)) throw new Error("predecessor mode lacks issued complete entry");
    if (this.#root === undefined) throw new Error("predecessor mode lacks new execution root");
    return this.refs.currentGitMode(this.#root, entry);
  }
  backend(root: HuntExecutionRoot, action: HuntPreparationAction): Promise<HuntCandidateBackend> {
    this.#current();
    if (root !== this.#root || action !== this.#action)
      throw new Error("predecessor backend cannot switch owner");
    return this.io.prepare(root, action);
  }
  prepare(
    git: HuntGit,
    source: HuntGitSource,
    objects: GitObjectInputs | undefined,
    input: HuntColdArtifactInput,
    action: HuntPreparationAction,
  ): Promise<HuntPredecessorSeed> {
    this.refs.guard();
    HuntRetainedArtifactLoader.assert(input);
    const root = this.refs.snapshot.describeExecution();
    if (this.#original !== undefined) {
      if (input !== this.#input || git !== this.#git || action !== this.#action)
        throw new Error("seed cannot replace original input/action");
      return this.#original;
    }
    action.assertFor(this.refs.artifact, this.refs.signal);
    action.assertPhase("predecessor");
    const isolationMode = source.mode === "git" || source.reason === "no-head" ? "git" : "fs";
    if (
      isolationMode !== root.mode ||
      filesystemPathKey(input.origin.semanticRoot) !== filesystemPathKey(root.semanticRoot) ||
      filesystemPathKey(source.sourceRoot) !== filesystemPathKey(root.sourceExecutionRoot)
    )
      throw new Error("cold seed project/current source mismatch");
    git.assertSource();
    if (root.git !== null) {
      if (objects !== root.git.objects)
        throw new Error("seed objects not original new preparation");
      git.assertObjectInputs(root.git.objects);
    } else if (objects !== undefined)
      throw new Error("FS seed cannot consume Git object authority");
    this.#input = input;
    this.#git = git;
    this.#root = root;
    this.#action = action;
    this.#fresh = this.refs.snapshot.describeRetainedTree();
    for (const tree of [input.base, input.theirs, this.#fresh])
      for (const entry of tree.entries) this.#entries.add(entry);
    this.#pending = true;
    const original = this.#prepare(input, root, git, action);
    this.#original = original;
    void original.then(
      () => {
        this.#pending = false;
      },
      (error) => {
        this.#pending = false;
        if (!this.#failed) this.#failure = error;
        this.#failed = true;
      },
    );
    return original;
  }
  async #read(tree: HuntMergeInputTree, entry: HuntMergeInputEntry): Promise<Buffer> {
    if (entry.bytes > 32 * 1024 * 1024) throw new Error("seed FS file comparison exceeds32MiB");
    const raw: Buffer[] = [];
    let bytes = 0;
    await pumpHuntMergeInput(tree, entry, async (chunk) => {
      this.#current();
      bytes += chunk.length;
      if (bytes > entry.bytes) throw new Error("seed source length changed");
      raw.push(Buffer.from(chunk));
    });
    if (bytes !== entry.bytes) throw new Error("seed complete comparison length mismatch");
    return Buffer.concat(raw);
  }
  #resources(): boolean {
    try {
      this.assertPhysicalSettled();
      return true;
    } catch {
      return false;
    }
  }
  async #record(
    phase: HuntPredecessorData["phase"],
    extra: Pick<HuntPredecessorData, "seedSHA256" | "graph" | "conflicts"> = {},
  ): Promise<void> {
    const input = this.#input,
      root = this.#root,
      fresh = this.#fresh;
    if (input === undefined || root === undefined || fresh === undefined)
      throw new Error("seed audit lacks original sources");
    await this.refs.artifact.append("predecessor-" + phase, this.refs.guard, {
      kind: "predecessor-seed",
      phase,
      artifactId: this.refs.artifact.artifactId,
      predecessor: input.origin,
      manifestSHA256: input.manifest.sha256,
      originalBaseSHA256: input.originalBaseSHA256,
      candidateSHA256: input.candidateSHA256,
      freshBaselineSHA256: fresh.sha256,
      executionRoot: root.executionRoot,
      ...extra,
      originalIndexWritten: false,
      published: false,
    });
  }
  async #prepare(
    input: HuntColdArtifactInput,
    root: HuntExecutionRoot,
    git: HuntGit,
    action: HuntPreparationAction,
  ): Promise<HuntPredecessorSeed> {
    const fresh = this.#fresh;
    if (fresh === undefined) throw new Error("seed lacks fresh original user WIP");
    action.begin(fresh.sha256, root.git?.objects.stageGraphSHA256 ?? null, {
      taskId: input.origin.taskId,
      artifactId: input.origin.artifactId,
      manifestSHA256: input.manifest.sha256,
      baseSHA256: input.originalBaseSHA256,
      candidateSHA256: input.candidateSHA256,
    });
    try {
      await this.checkInputs();
      const namespace = await this.refs.snapshot.preflightExecutionNamespace(root);
      this.refs.snapshot.assertExecutionNamespace(namespace);
      if (!namespace.independent)
        throw new Error("new seed namespace is not proven independent: " + namespace.reason);
      this.refs.snapshot.invalidateExecutionNamespace(root);
      await this.#record("admitted");
      const target = this.refs.createTarget(root);
      this.#target = target;
      await target.capture();
      const targetTree = target.describeRetainedTree();
      this.#targetTree = targetTree;
      const actual = new Map(targetTree.entries.map((entry) => [entry.path, entry]));
      if (
        actual.size !== fresh.entries.length ||
        fresh.entries.some((entry) => {
          const current = actual.get(entry.path);
          return (
            current === undefined ||
            current.type !== entry.type ||
            current.comparisonSHA256 !== entry.comparisonSHA256 ||
            (current.type !== "symlink" && current.mode !== entry.mode)
          );
        })
      )
        throw new Error("new execution seed target does not match fresh original WIP");
      const backend = await this.backend(root, action),
        io = this.io;
      const native =
        root.mode === "git"
          ? await git.preparePredecessorMerge(
              this.refs.snapshot,
              root,
              action,
              input.base,
              fresh,
              input.theirs,
            )
          : null;
      const nativeOwner = native === null ? undefined : git.describePredecessorProducer();
      const blobs = new Map<string, MaterializedFile>();
      const blob = async (path: string): Promise<MaterializedFile | undefined> => {
        if (native === null || native.status !== "clean" || nativeOwner === undefined) return;
        const stage = nativeOwner.stageForPath(native, path);
        if (stage === undefined) return;
        let value = blobs.get(stage.oid);
        if (value === undefined) {
          value = await nativeOwner.retainBlob(native, stage.oid);
          blobs.set(stage.oid, value);
        }
        return value;
      };
      const merge = new HuntFilesystemThreeWay({
        guard: () => {
          this.#current();
          action.assertCurrent();
        },
        assertTree: (tree) => this.assertTree(tree),
        readFile: (tree, entry) => this.#read(tree, entry),
      });
      const plan = await merge.merge(
        input.base,
        fresh,
        input.theirs,
        native === null ? undefined : blob,
      );
      if (plan.conflicts.length !== 0 || (native !== null && native.status !== "clean")) {
        const graph = await io.retainOutput(backend, async (write) => {
          const row = async (value: unknown) => {
            const raw = Buffer.from(JSON.stringify(value) + "\n");
            if (raw.length > 65536) throw new Error("seed conflict fact exceeds64KiB");
            await write(raw);
          };
          await row({
            kind: "header",
            complete: false,
            status: "conflicted",
            base: input.base.sha256,
            ours: fresh.sha256,
            theirs: input.theirs.sha256,
          });
          for (const fact of plan.conflicts) await row(fact);
          for (const stage of native?.stages ?? [])
            await row({
              kind: "stage",
              ...stage,
              raw: stage.raw.toString("base64"),
              rawPath: stage.rawPath.toString("base64"),
            });
        });
        await this.#record("conflicted", {
          graph,
          conflicts: plan.conflicts.length + (native?.conflicts.length ?? 0),
        });
        throw new Error("retained predecessor conflicts with current user WIP; no Worker started");
      }
      const protectedPaths = [
        ...fresh.exclusions,
        ...input.base.exclusions,
        ...input.theirs.exclusions,
        ...targetTree.exclusions,
      ].map((x) => x.path);
      const nodesByPath = new Map(plan.nodes.map((node) => [node.path, node]));
      for (const path of plan.changedPaths)
        if (
          !(
            nodesByPath.get(path)?.type === "directory" && actual.get(path)?.type === "directory"
          ) &&
          protectedPaths.some(
            (excluded) => path === excluded || path === "." || excluded.startsWith(path + "/"),
          )
        )
          throw new Error("predecessor changes affect an opaque original dependency");
      const graphEntries = plan.nodes.map((node) =>
        Object.freeze({
          path: node.path,
          type: node.type,
          ...(node.targetBytes === null ? {} : { targetBytes: node.targetBytes }),
        }),
      );
      const entriesByPath = new Map(graphEntries.map((entry) => [entry.path, entry]));
      const links = new Map<string, Buffer>(),
        types = new Map<string, "dir" | "file">();
      const aliases = await this.refs.snapshot.describeWorkingAliases(fresh.baseline);
      const linkGraph = new HuntExecutionLinks(
        { sourceRoot: root.semanticRoot, entries: graphEntries },
        () => {
          this.#current();
          action.assertCurrent();
        },
        async (path) => {
          if (protectedPaths.some((p) => path === p || path.startsWith(p + "/")))
            throw new Error("seed link crosses original opaque data");
          return entriesByPath.get(path);
        },
        [root.semanticRoot, ...aliases],
      );
      const directories = plan.nodes
        .filter((node) => node.type === "directory")
        .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
      for (const node of directories) await io.materializeDirectory(backend, node.path);
      for (const node of plan.nodes) {
        if (node.type === "directory") continue;
        if (node.type === "symlink") {
          const entry = entriesByPath.get(node.path);
          if (entry === undefined) throw new Error("seed link lacks full issued graph");
          const resolved = await linkGraph.resolve(entry);
          const nativeLink = await blob(node.path);
          if (
            nativeLink !== undefined &&
            (nativeLink.bytes !== resolved.emitted.length ||
              nativeLink.sha256 !== createHash("sha256").update(resolved.emitted).digest("hex"))
          )
            throw new Error("seed native link/full semantic graph mismatch");
          links.set(node.path, resolved.emitted);
          types.set(node.path, resolved.type);
          await io.materializeLink(backend, node.path, resolved.emitted, resolved.type === "dir");
        } else {
          const output = node.output ?? (await blob(node.path)),
            source = node.source;
          if (output !== undefined && output.sha256 !== node.comparisonSHA256)
            throw new Error("seed native/full FS file mismatch");
          const bytes = output?.bytes ?? node.bytes,
            hash = output?.sha256 ?? node.sha256;
          if (hash === null) throw new Error("seed file has no full SHA");
          await io.materializeFile(
            backend,
            node.path,
            async (write) => {
              if (output !== undefined) await io.pumpOutput(backend, output, write);
              else {
                if (source === null) throw new Error("seed file lacks issued source");
                await io.pumpTree(source.tree, source.entry, write);
              }
            },
            { bytes, sha256: hash, mode: node.mode },
          );
        }
      }
      for (const node of [...directories].reverse())
        await io.directoryMode(backend, node.path, node.mode);
      if (
        native !== null &&
        native.stages.filter((x) => x.stage === 0).length !==
          plan.nodes.filter((x) => x.type !== "directory").length
      )
        throw new Error("seed complete native leaves/full FS graph mismatch");
      const nodes = Object.freeze(
        plan.nodes.map((node) => {
          const link = links.get(node.path);
          if (link === undefined) return node;
          const type = types.get(node.path);
          if (type === undefined) throw new Error("seed link lacks actual resolved type");
          return Object.freeze({
            ...node,
            materializedTargetBytes: link.toString("base64"),
            materializedLinkType: type,
          });
        }),
      );
      const graph = await io.retainOutput(backend, async (write) => {
        const row = async (value: unknown) => {
          const raw = Buffer.from(JSON.stringify(value) + "\n");
          if (raw.length > 65536) throw new Error("seed graph row exceeds64KiB");
          await write(raw);
        };
        await row({
          kind: "header",
          complete: true,
          status: "clean",
          base: input.base.sha256,
          ours: fresh.sha256,
          theirs: input.theirs.sha256,
        });
        for (const node of nodes)
          await row({ kind: "node", ...node, source: undefined, output: undefined });
        for (const stage of native?.stages ?? [])
          await row({
            kind: "stage",
            ...stage,
            raw: stage.raw.toString("base64"),
            rawPath: stage.rawPath.toString("base64"),
          });
      });
      const seedSHA256 = await io.seal(backend, nodes, links);
      await this.checkInputs();
      await backend.check();
      io.complete(backend);
      const installation: HuntCandidateInstallationInput = Object.freeze({
        artifactId: this.refs.artifact.artifactId,
        ours: targetTree,
        changedPaths: plan.changedPaths,
        nodes,
        complete: true,
        status: "clean",
        check: async () => {
          this.#current();
          await this.checkInputs();
          await io.checkSealed(backend, seedSHA256);
        },
        pump: (node, accept) => {
          this.#current();
          if (!nodes.includes(node)) throw new Error("seed installation node not same full graph");
          return io.pumpMaterialized(backend, node.path, accept);
        },
      });
      this.#installation = installation;
      const factsOwner = target.sourceFactsOwner(),
        facts = factsOwner.describe(targetTree);
      this.#installer = new HuntCandidateInstaller({
        purpose: "predecessor",
        physical: this.refs.physical,
        guard: () => {
          this.#current();
          action.assertCurrent();
        },
        runtimeGuard: () => this.#current(),
        sourceRoot: root.executionRoot,
        sourceEntries: factsOwner.copy(facts),
        assertCandidate: (cap) => {
          if (cap !== installation)
            throw new Error("seed installer cannot adopt another candidate");
          this.#current();
        },
        parent: {
          root,
          artifactRoot: this.refs.artifact.dir,
          guard: () => {
            this.#current();
            action.assertCurrent();
          },
        },
      });
      await this.#installer.install(installation);
      await io.checkSealed(backend, seedSHA256);
      if (!this.#resources()) throw new Error("seed original IO/native resources not closed");
      const seed: HuntPredecessorSeed = Object.freeze({
        identity: this.refs.artifact.identity,
        artifactId: this.refs.artifact.artifactId,
        executionRoot: root.executionRoot,
        executionRootMode: this.#installer.installedRootMode(installation),
        freshBaselineSHA256: fresh.sha256,
        origin: input.origin,
        manifestSHA256: input.manifest.sha256,
        originalBaseSHA256: input.originalBaseSHA256,
        candidateSHA256: input.candidateSHA256,
        seedSHA256,
        status: "clean",
        complete: true,
        nodes,
        graph,
        assertCurrent: () => this.assert(seed),
      });
      this.#seed = seed;
      HuntSnapshotPredecessor.#issued.add(seed);
      this.refs.adopt(root, seed);
      await this.#record("installed", { seedSHA256, graph });
      action.settle("succeeded", true);
      this.#ready = true;
      return seed;
    } catch (error) {
      if (!this.#failed) this.#failure = error;
      this.#failed = true;
      try {
        action.settle("failed", this.#resources(), error);
      } catch (settlement) {
        throw new AggregateError([error, settlement], "seed and original action settlement failed");
      }
      throw error;
    }
  }
  assert(seed: HuntPredecessorSeed): void {
    this.#current();
    if (seed !== this.#seed) throw new Error("seed lacks same original Snapshot issuance");
  }
  async check(seed: HuntPredecessorSeed): Promise<void> {
    this.assert(seed);
    if (!this.#ready || this.#pending) throw new Error("seed not ready for first Worker");
    if (this.#installation === undefined || this.#installer === undefined)
      throw new Error("seed actual target owner missing");
    if (this.#input === undefined || this.#fresh === undefined)
      throw new Error("seed first Worker lacks original inputs");
    await this.#input.check();
    await this.#fresh.check();
    await this.#fresh.baseline.check();
    await this.#installer.checkInstalled(this.#installation);
    await this.io.checkSealed(this.io.describe(), seed.seedSHA256);
    if (!this.#resources()) throw new Error("seed resource closure changed");
    this.assert(seed);
  }
  assertPhysicalSettled(): void {
    this.refs.physicalSettled();
    this.#installer?.assertSettled();
    this.#target?.assertPhysicalSettled();
    this.#git?.assertSettled();
    this.#input?.assertPhysicalSettled();
  }
  assertSettled(): void {
    if (this.#pending) throw new Error("original seed promise pending");
    this.assertPhysicalSettled();
  }
  async finish(): Promise<void> {
    await Promise.allSettled(this.#original === undefined ? [] : [this.#original]);
    await this.#installer?.finish();
    await this.#target?.finish();
    this.assertSettled();
  }
}
