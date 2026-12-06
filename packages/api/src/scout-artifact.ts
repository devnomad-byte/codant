import type { GitMetadataPolicy } from "@codant/core/sandbox";
import { resolve } from "node:path";
import { filesystemPathKey } from "@codant/core/platform";
import {
  HuntArtifact,
  HuntGit,
  HuntGitInputs,
  HuntGitInventory,
  HuntSnapshot,
  HuntPreparationAction,
  HuntMergeCandidateProducer,
  HuntRetainedArtifactLoader,
} from "@codant/core/ant";
import type {
  ExecutionLease,
  HuntColdArtifactInput,
  HuntGitSource,
  HuntExecutionRoot,
  HuntGitObjectRead,
  HuntExecutionNamespace,
  HuntRetainedTree,
  HuntMergeCandidate,
  HuntCandidateCheckRoot,
  WriteScopeRegistry,
  HuntPublicationTarget,
  HuntPublicationPlan,
  HuntPublicationInstallation,
  HuntPublicationData,
  TaskChangeDelivery,
  TaskChangeStore,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import { dataRoot } from "@codant/core/platform";

import { appendScoutEvidence } from "./scout-evidence.js";
import { ScoutChangeReview } from "./scout-change-review.js";

/** Original Task/delegation facts feed one retained manifest, never model history or a new task. */
export class ScoutArtifact {
  readonly retained: HuntArtifact;
  #finish: Promise<void> | undefined;
  #observation: Promise<void> | undefined;
  #confirmed = false;
  #failure: unknown;
  #git: HuntGit | undefined;
  #source: HuntGitSource | undefined;
  #snapshot: HuntSnapshot | undefined;
  #executionRoot: HuntExecutionRoot | undefined;
  #baselineSourceRoot: string | undefined;
  #inputs: HuntGitInputs | undefined;
  #inventory: HuntGitInventory | undefined;
  #objects: ReturnType<HuntGit["describeObjects"]> | undefined;
  #predecessor: Promise<void> | undefined;
  #predecessorInput: HuntColdArtifactInput | undefined;
  #predecessorEvidence:
    | Readonly<{
        origin: HuntColdArtifactInput["origin"];
        manifest: HuntColdArtifactInput["manifest"];
        baseSHA256: string;
        candidateSHA256: string;
        seedSHA256: string;
      }>
    | undefined;
  #observationFailure: unknown;
  #candidate: HuntMergeCandidateProducer | undefined;
  #result: Promise<HuntRetainedTree> | undefined;
  readonly #changes: ScoutChangeReview;
  readonly #abort = (): void => {
    void this.retained
      .close("interrupted", this.deps.execution.signal.reason)
      .catch((error: unknown) => {
        this.#failure ??= error;
      });
    void this.finish().catch((error: unknown) => {
      this.#observationFailure ??= error;
      try {
        this.deps.progress();
      } catch (failure) {
        this.#failure ??= failure;
      }
    });
  };

  constructor(
    private readonly deps: {
      gitMetadataPolicy?: GitMetadataPolicy | undefined;
      bus: PheromoneBus;
      taskId: string;
      agentId: string;
      generation: number;
      execution: ExecutionLease;
      semanticRoot: string;
      sourceExecutionRoot: string;
      assertSourceCurrent?: () => void;
      parentGitObjects?: HuntGitObjectRead;
      dataDir: string | undefined;
      progress: () => void;
      candidateValidation: (artifact: ScoutArtifact, candidate: HuntMergeCandidate) => void;
      changes?: TaskChangeStore;
    },
  ) {
    deps.execution.assertFor(deps.bus, deps.taskId, deps.agentId, deps.generation);
    const original = deps.bus.delegationHistory(deps.taskId),
      task = original.task;
    if (
      !original.sourceComplete ||
      task.id !== deps.taskId ||
      original.identity?.agentId !== deps.agentId ||
      original.identity.generation !== deps.generation
    )
      throw new Error("原工件缺完整Task/claim来源，未猜测归属");
    this.retained = new HuntArtifact(dataRoot(deps.dataDir), {
      taskId: task.id,
      rootTaskId: task.rootTaskId,
      parentTaskId: task.parentTaskId ?? null,
      agentId: deps.agentId,
      generation: deps.generation,
      attempt: {
        logicalTaskId: task.retryAttempt?.logicalTaskId ?? task.id,
        ordinal: task.retryAttempt?.ordinal ?? 0,
        previousTaskId: task.retryAttempt?.previousTaskId ?? null,
        decisionId: task.retryAttempt?.decisionId ?? null,
      },
      intentId: task.originalDelegation?.intentId ?? null,
      semanticRoot: deps.semanticRoot,
      sourceExecutionRoot: deps.sourceExecutionRoot,
      ledger: { source: original.source, throughSeq: original.throughSeq, sourceComplete: true },
    });
    this.#changes = new ScoutChangeReview(deps.changes, this.retained, () =>
      this.#assertSourceCurrent(),
    );
  }

  #evidence(phase: string): void {
    try {
      appendScoutEvidence(
        this.deps.bus,
        this.deps.taskId,
        JSON.stringify({
          version: 1,
          source: "hunt-artifact",
          phase,
          ...this.retained.provenance,
          ...(this.#source === undefined ? {} : { gitSource: this.#source }),
          ...(this.#snapshot === undefined ? {} : { baseline: this.#snapshot.provenance }),
          ...(this.#executionRoot === undefined
            ? {}
            : {
                isolatedExecution: {
                  artifactId: this.#executionRoot.artifactId,
                  semanticRoot: this.#executionRoot.semanticRoot,
                  sourceExecutionRoot: this.#executionRoot.sourceExecutionRoot,
                  executionRoot: this.#executionRoot.executionRoot,
                  worktreeRoot: this.#executionRoot.worktreeRoot,
                  mode: this.#executionRoot.mode,
                  baselineSHA256: this.#executionRoot.baselineSHA256,
                  exclusions: this.#executionRoot.exclusions,
                },
              }),
          ...(this.#inputs === undefined ? {} : { inputs: this.#inputs.provenance }),
          ...(this.#inventory === undefined ? {} : { inventory: this.#inventory.provenance }),
          ...(this.#predecessorEvidence === undefined
            ? {}
            : { predecessor: this.#predecessorEvidence }),
        }),
      );
    } catch (error) {
      this.#failure ??= error;
      throw error;
    }
  }

  #assertSourceCurrent(): void {
    this.deps.execution.assertFor(
      this.deps.bus,
      this.deps.taskId,
      this.deps.agentId,
      this.deps.generation,
    );
    this.deps.assertSourceCurrent?.();
  }

  /** Exact completed Snapshot issuer survives physical close; ordinary Worker edits are allowed. */
  describeExecution(): HuntExecutionRoot {
    const root = this.#executionRoot;
    if (root === undefined) throw new Error("原完整隔离执行根尚未完成，不派发Worker");
    this.assertExecution(root);
    return root;
  }

  /** Entity binding only; callers must still validate the live lease and filesystem root. */
  ownsExecution(root: HuntExecutionRoot): boolean {
    return (
      root === this.#executionRoot &&
      this.#snapshot !== undefined &&
      root.identity === this.retained.identity &&
      root.artifactId === this.retained.artifactId &&
      root.semanticRoot === this.deps.semanticRoot &&
      root.sourceExecutionRoot === this.#baselineSourceRoot
    );
  }

  assertExecution(root: HuntExecutionRoot): void {
    this.deps.execution.assertFor(
      this.deps.bus,
      this.deps.taskId,
      this.deps.agentId,
      this.deps.generation,
    );
    if (!this.ownsExecution(root) || this.#snapshot === undefined)
      throw new Error("原隔离执行根不是同工件/任务的已完成能力");
    this.#snapshot.assertExecution(root);
  }

  async preflightExecutionNamespace(
    root: HuntExecutionRoot,
    reuseCurrent = false,
  ): Promise<HuntExecutionNamespace> {
    this.assertExecution(root);
    const snapshot = this.#snapshot;
    if (snapshot === undefined) throw new Error("原隔离执行根不是同工件/任务的已完成能力");
    const witness = await snapshot.preflightExecutionNamespace(root, reuseCurrent);
    this.assertExecution(root);
    if (snapshot !== this.#snapshot || witness.execution !== root)
      throw new Error("原Snapshot/执行根在namespace准入期间变化");
    snapshot.assertExecutionNamespace(witness);
    return witness;
  }

  async borrowGitObjects(
    root: HuntExecutionRoot,
    child: ExecutionLease,
    assertCurrent: () => void,
  ): Promise<HuntGitObjectRead> {
    assertCurrent();
    this.assertExecution(root);
    const snapshot = this.#snapshot;
    if (snapshot === undefined || this.#finish !== undefined)
      throw new Error("父工件已关闭或缺原Snapshot，未借出Git对象读取");
    const read = await snapshot.borrowGitObjects(root, child, assertCurrent);
    assertCurrent();
    this.assertExecution(root);
    if (snapshot !== this.#snapshot || this.#finish !== undefined)
      throw new Error("父工件在Git对象借读签发期间已变化或关闭");
    return read;
  }

  assertExecutionNamespace(witness: HuntExecutionNamespace): void {
    this.assertExecution(witness.execution);
    const snapshot = this.#snapshot;
    if (snapshot === undefined) throw new Error("原隔离执行根不是同工件/任务的已完成能力");
    snapshot.assertExecutionNamespace(witness);
  }

  /** Finally only invalidates the same issued version; loss of business authority cannot suppress it. */
  invalidateExecutionNamespace(root: HuntExecutionRoot): void {
    if (
      root !== this.#executionRoot ||
      this.#snapshot === undefined ||
      root.identity !== this.retained.identity
    )
      throw new Error("namespace版本失效缺同原Snapshot/工件能力");
    this.#snapshot.invalidateExecutionNamespace(root);
  }

  async prepare(): Promise<void> {
    this.deps.execution.signal.addEventListener("abort", this.#abort, { once: true });
    if (this.deps.execution.signal.aborted) this.#abort();
    this.#assertSourceCurrent();
    await this.retained.reserve(() => this.#assertSourceCurrent());
    await this.retained.append("manifest-header-confirmed", () => this.#assertSourceCurrent());
    this.#evidence("manifest-reserved");
    this.#assertSourceCurrent();
    this.#snapshot = new HuntSnapshot({
      sourceRoot: this.deps.sourceExecutionRoot,
      artifact: this.retained,
      ...(this.deps.parentGitObjects === undefined
        ? {}
        : { parentGitObjects: this.deps.parentGitObjects, execution: this.deps.execution }),
      signal: this.deps.execution.signal,
      assertCurrent: () => this.#assertSourceCurrent(),
      progress: this.deps.progress,
    });
    this.#git = new HuntGit({
      gitMetadataPolicy: this.deps.gitMetadataPolicy,
      sourceRoot: this.deps.sourceExecutionRoot,
      managedRoot: this.retained.dir,
      signal: this.deps.execution.signal,
      assertCurrent: () => this.#assertSourceCurrent(),
      progress: this.deps.progress,
    });
    try {
      this.#source = await this.#git.probe(this.#snapshot);
    } catch (error) {
      const prepared = this.#git.preparation;
      if (
        prepared !== undefined &&
        error instanceof Error &&
        typeof error.cause === "object" &&
        error.cause !== null &&
        "reason" in error.cause &&
        error.cause.reason === "git-private-read-view-required"
      ) {
        await this.retained.append(prepared.kind, () => this.#assertSourceCurrent(), prepared);
        await this.retained.append("preparation-blocked", () => this.#assertSourceCurrent(), {
          kind: "preparation-blocked",
          reason: "git-private-read-view-required",
          baselineComplete: false,
          isolated: false,
        });
        this.#evidence("git-layout-config-retained");
      }
      throw error;
    }
    await this.retained.append("source-probe-confirmed", () => this.#assertSourceCurrent());
    this.#evidence("source-probe-confirmed");
    this.#assertSourceCurrent();
    const gitSource =
      this.#source.mode === "git" ||
      (this.#source.reason === "no-head" && this.#source.repository !== undefined);
    const objects = await (async () => {
      if (!gitSource) {
        if (
          this.#source?.mode !== "fs" ||
          !["non-git", "missing-git"].includes(this.#source.reason)
        )
          throw new Error("原Git故障或来源未确认，不能冒充FS隔离");
        return;
      }
      const git = this.#git,
        snapshot = this.#snapshot,
        source = this.#source;
      if (git === undefined || snapshot === undefined || source === undefined)
        throw new Error("原Git/Snapshot准备owner未绑定");
      this.#inputs = new HuntGitInputs({
        git,
        snapshot,
        artifact: this.retained,
        signal: this.deps.execution.signal,
        assertCurrent: () => this.#assertSourceCurrent(),
      });
      await this.#inputs.capture();
      this.#assertSourceCurrent();
      if (this.#finish !== undefined) throw new Error("原工件已封口，未派发Git清单");
      this.#inventory = new HuntGitInventory({
        git,
        source,
        artifact: this.retained,
        signal: this.deps.execution.signal,
        assertCurrent: () => this.#assertSourceCurrent(),
      });
      await this.#inventory.capture();
      this.#assertSourceCurrent();
      const captured = git.describeObjects();
      git.assertObjectInputs(captured);
      this.#evidence("git-inputs-retained");
      return captured;
    })();
    this.#objects = objects;
    await this.#snapshot.capture();
    this.#assertSourceCurrent();
    const baseline = this.#snapshot.describeWorkingBaseline();
    this.#snapshot.assertWorkingBaseline(baseline);
    this.#baselineSourceRoot = baseline.sourceRoot;
    this.#evidence("complete-working-baseline-confirmed");
    const action = new HuntPreparationAction({
      bus: this.deps.bus,
      execution: this.deps.execution,
      artifact: this.retained,
      permit: { kind: "policy" },
    });
    // The Snapshot producer begins/settles this exact action from its original IO/native owners.
    const executionRoot = await this.#snapshot.prepareExecution(
      action,
      this.#git,
      this.#source,
      objects,
    );
    this.#assertSourceCurrent();
    this.#snapshot.assertExecution(executionRoot);
    this.#executionRoot = executionRoot;
    this.assertExecution(executionRoot);
    await this.retained.append("isolated-execution-confirmed", () => this.#assertSourceCurrent());
    this.#evidence("isolated-execution-confirmed");
  }

  preparePredecessor(input: HuntColdArtifactInput): Promise<void> {
    HuntRetainedArtifactLoader.assert(input);
    this.#assertSourceCurrent();
    if (this.#predecessor !== undefined) {
      if (input !== this.#predecessorInput) throw new Error("旧只读成果不能替换原新Task seed");
      return this.#predecessor;
    }
    const snapshot = this.#snapshot,
      git = this.#git,
      source = this.#source,
      root = this.describeExecution();
    if (
      snapshot === undefined ||
      git === undefined ||
      source === undefined ||
      this.#finish !== undefined ||
      this.#result !== undefined ||
      this.#candidate !== undefined ||
      filesystemPathKey(resolve(input.origin.semanticRoot)) !==
        filesystemPathKey(resolve(this.deps.semanticRoot))
    )
      throw new Error("seed缺同新Snapshot/现场/未消费Worker准备");
    this.assertExecution(root);
    this.#predecessorInput = input;
    const action = new HuntPreparationAction({
      bus: this.deps.bus,
      execution: this.deps.execution,
      artifact: this.retained,
      permit: { kind: "policy" },
      phase: "predecessor",
    });
    return (this.#predecessor = (async () => {
      const seed = await snapshot.preparePredecessor(git, source, this.#objects, input, action);
      this.#assertSourceCurrent();
      this.assertExecution(root);
      if (
        snapshot !== this.#snapshot ||
        git !== this.#git ||
        source !== this.#source ||
        this.#finish !== undefined
      )
        throw new Error("seed期间新Task原准备issuer变化");
      snapshot.assertPredecessorSeed(seed);
      await snapshot.checkPredecessorSeed(seed);
      snapshot.assertPredecessorSeed(seed);
      this.#predecessorEvidence = Object.freeze({
        origin: input.origin,
        manifest: input.manifest,
        baseSHA256: input.originalBaseSHA256,
        candidateSHA256: input.candidateSHA256,
        seedSHA256: seed.seedSHA256,
      });
      await this.retained.append("predecessor-seed-confirmed", () => this.#assertSourceCurrent());
      this.#evidence("predecessor-seed-confirmed");
    })());
  }
  captureResult(): Promise<HuntRetainedTree> {
    this.assertExecution(this.describeExecution());
    if (this.#snapshot === undefined || this.#finish !== undefined)
      throw new Error("原成果Snapshot已关闭或未准备");
    return (this.#result ??= this.#snapshot.captureExecutionResult(this.describeExecution()));
  }
  prepareCandidate(): Promise<HuntMergeCandidate> {
    const root = this.describeExecution(),
      snapshot = this.#snapshot,
      git = this.#git;
    if (snapshot === undefined || git === undefined || this.#finish !== undefined)
      throw new Error("真实候选缺原Git/Snapshot准备或已关闭");
    this.#candidate ??= new HuntMergeCandidateProducer({
      artifact: this.retained,
      snapshot,
      git,
      root,
      guard: () => this.#assertSourceCurrent(),
      action: () =>
        new HuntPreparationAction({
          bus: this.deps.bus,
          execution: this.deps.execution,
          artifact: this.retained,
          permit: { kind: "policy" },
          phase: "candidate",
        }),
    });
    return this.#candidate.prepare().then(async (candidate) => {
      await this.#changes.capture(candidate);
      return candidate;
    });
  }
  /** Observation failure cannot revoke an already confirmed physical installation or cause replay. */
  async recordChangeDelivery(
    candidate: HuntMergeCandidate,
    fact: HuntPublicationData | TaskChangeDelivery,
  ): Promise<void> {
    try {
      if (fact.kind === "hunt-publication") await this.#changes.publication(candidate, fact);
      else await this.#changes.handoff(candidate, fact);
    } catch (error) {
      appendScoutEvidence(
        this.deps.bus,
        this.deps.taskId,
        JSON.stringify({
          version: 1,
          source: "host-change-review-failed",
          artifactId: candidate.artifactId,
          candidateSHA256: candidate.sha256,
          actionId: fact.actionId,
          note: "物理交付事实保留；审查附加记录未确认，使用原工件manifest查询，不能重发交付。",
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  describeCandidate(): HuntMergeCandidate {
    if (this.#candidate === undefined) throw new Error("完整三方候选尚未实际接通");
    return this.#candidate.describe();
  }
  assertCandidate(candidate: HuntMergeCandidate): void {
    if (this.#candidate === undefined) throw new Error("候选缺原producer");
    this.#candidate.assert(candidate);
  }
  checkCandidate(candidate: HuntMergeCandidate): Promise<void> {
    this.assertCandidate(candidate);
    if (this.#candidate === undefined) throw new Error("候选缺原producer");
    return this.#candidate.check(candidate);
  }
  /** Delivery has its own target proof; this only checks the same original retained candidate graph. */
  async checkCandidateRetained(candidate: HuntMergeCandidate): Promise<void> {
    this.deps.execution.assertFor(
      this.deps.bus,
      this.deps.taskId,
      this.deps.agentId,
      this.deps.generation,
    );
    const producer = this.#candidate;
    if (
      producer === undefined ||
      this.#finish !== undefined ||
      candidate.identity !== this.retained.identity ||
      candidate.artifactId !== this.retained.artifactId
    )
      throw new Error("保留候选终核缺同原Task/工件/producer或实体已关闭");
    await producer.checkSealed(candidate);
    this.deps.execution.assertFor(
      this.deps.bus,
      this.deps.taskId,
      this.deps.agentId,
      this.deps.generation,
    );
    if (producer !== this.#candidate || this.#finish !== undefined)
      throw new Error("保留候选终核期间原工件holder变化");
  }
  async preflightCandidateCheck(candidate: HuntMergeCandidate): Promise<HuntCandidateCheckRoot> {
    this.assertCandidate(candidate);
    if (this.#candidate === undefined) throw new Error("check root缺candidateissuer");
    return this.#candidate.preflightCheck(candidate);
  }
  assertCandidateCheck(root: HuntCandidateCheckRoot): void {
    if (this.#candidate === undefined) throw new Error("check root缺candidateissuer");
    this.#candidate.assertCheckRoot(root);
  }
  assertValidatedCandidate(candidate: HuntMergeCandidate): void {
    this.assertCandidate(candidate);
    this.deps.candidateValidation(this, candidate);
  }
  installCandidate(
    candidate: HuntMergeCandidate,
    parent: ScoutArtifact,
    parentRoot: HuntExecutionRoot,
    ticket: ReturnType<WriteScopeRegistry["captureHandoff"]>,
  ): Promise<void> {
    this.assertValidatedCandidate(candidate);
    parent.assertExecution(parentRoot);
    ticket.assertCurrent();
    if (
      this.#snapshot === undefined ||
      this.#candidate === undefined ||
      this.#finish !== undefined ||
      parent.#finish !== undefined ||
      this.deps.bus !== parent.deps.bus ||
      this.retained.identity.parentTaskId !== parent.retained.identity.taskId ||
      this.retained.identity.rootTaskId !== parent.retained.identity.rootTaskId ||
      parentRoot.identity !== parent.retained.identity ||
      filesystemPathKey(resolve(candidate.ours.sourceRoot)) !==
        filesystemPathKey(resolve(parentRoot.executionRoot))
    )
      throw new Error("parent安装缺同原actual父/子工件和精确source执行根");
    const originalParent = parent,
      originalRoot = parentRoot;
    const guard = (): void => {
      this.#assertSourceCurrent();
      parent.assertExecution(originalRoot);
      ticket.assertCurrent();
      if (parent !== originalParent || parent.#finish !== undefined)
        throw new Error("parent安装原现场已关闭或替换");
    };
    return this.#snapshot.installCandidateTarget(this.#candidate, candidate, {
      root: originalRoot,
      artifactRoot: parent.retained.dir,
      guard,
    });
  }
  async describePublicationTarget(candidate: HuntMergeCandidate): Promise<HuntPublicationTarget> {
    this.assertValidatedCandidate(candidate);
    const snapshot = this.#snapshot,
      producer = this.#candidate;
    if (snapshot === undefined || producer === undefined || this.#finish !== undefined)
      throw new Error("用户发布缺同原Snapshot/candidate issuer");
    const target = await snapshot.describePublicationTarget(producer, candidate);
    this.assertValidatedCandidate(candidate);
    if (this.#snapshot !== snapshot || this.#candidate !== producer || this.#finish !== undefined)
      throw new Error("用户target读取期间原工件issuer变化");
    return target;
  }
  installPublication(
    candidate: HuntMergeCandidate,
    plan: HuntPublicationPlan,
    ticket: ReturnType<WriteScopeRegistry["capturePublication"]>,
    record: HuntPublicationInstallation["record"],
  ): Promise<void> {
    this.assertValidatedCandidate(candidate);
    const snapshot = this.#snapshot,
      producer = this.#candidate;
    if (
      snapshot === undefined ||
      producer === undefined ||
      plan.candidate !== candidate ||
      this.#finish !== undefined
    )
      throw new Error("用户安装缺本次同原Snapshot/candidate/批准计划");
    const guard = (): void => {
      this.assertValidatedCandidate(candidate);
      ticket.assertCurrent();
      if (this.#snapshot !== snapshot || this.#candidate !== producer || this.#finish !== undefined)
        throw new Error("本次用户发布原工件issuer变化");
    };
    guard();
    return snapshot.installPublicationTarget(producer, candidate, {
      plan,
      guard,
      record,
      checkInputs: async () => {
        guard();
        await snapshot.checkPublicationInputs(producer, candidate);
        await producer.checkSealed(candidate);
        guard();
      },
      acceptBackupParent: async (change) => {
        guard();
        snapshot.acceptPublicationParentChange(producer, candidate, change);
      },
    });
  }
  assertHandoffSettled(): void {
    this.#snapshot?.assertPhysicalSettled();
    this.#git?.assertSettled();
  }

  finish(): Promise<void> {
    const inventory = this.#inventory?.finish();
    if (this.#finish === undefined) {
      this.#finish = Promise.resolve()
        .then(async () => {
          await this.#changes.settle();
          try {
            this.#evidence("close-requested");
          } catch (error) {
            this.#failure ??= error;
          }
          const snapshot = this.#snapshot?.finish() ?? Promise.resolve();
          return Promise.all([
            this.retained.close(),
            this.#git?.finish() ?? Promise.resolve(),
            snapshot,
            this.#inputs?.finish() ?? Promise.resolve(),
            inventory ?? Promise.resolve(),
            this.#candidate?.finish() ?? Promise.resolve(),
          ]);
        })
        .then(() => {
          this.#evidence(
            this.retained.provenance.descriptorAcquired
              ? "native-close-confirmed"
              : "no-descriptor-acquired",
          );
          this.#confirmed = true;
        });
      const notify = (): void => {
        this.deps.execution.signal.removeEventListener("abort", this.#abort);
        try {
          this.deps.progress();
        } catch (error) {
          this.#failure ??= error;
        }
      };
      void this.#finish.then(notify, (error: unknown) => {
        this.#failure ??= error;
        notify();
      });
    }
    if (this.#observation === undefined)
      this.#observation = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          clearTimeout(timer);
          reject(new Error("原manifest关闭观察到期，原FD/Promise仍保留，勿重发任务"));
        }, 2000);
        void this.#finish?.then(
          () => {
            clearTimeout(timer);
            resolve();
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    return this.#observation;
  }

  assertSettled(): void {
    this.#changes.assertSettled();
    this.#candidate?.assertSettled();
    this.#inputs?.assertSettled();
    this.#inventory?.assertSettled();
    this.#snapshot?.assertSettled();
    this.#git?.assertSettled();
    this.retained.assertSettled();
    if (!this.#confirmed || this.#failure !== undefined)
      throw new Error("原manifest/关闭事实未持久确认，原TaskOwner仍持有", {
        cause: this.#failure ?? this.#observationFailure,
      });
  }
}
