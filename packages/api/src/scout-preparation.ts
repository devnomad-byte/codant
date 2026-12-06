import type { SandboxRuntime } from "@codant/core/sandbox";
import type {
  WorkerAnt,
  HuntColdArtifactInput,
  ExecutionLease,
  HuntExecutionRoot,
  HuntGitObjectRead,
  HuntExecutionNamespace,
  HuntRetainedTree,
  HuntMergeCandidate,
  FrozenHuntCheckPlan,
  ApprovalHandler,
  PermissionMode,
  WriteDomain,
  HuntCheckerHostSource,
} from "@codant/core/ant";
import type { ResolvedConfig } from "@codant/core/model";
import type { ExecPolicyManager, NetworkAccess } from "@codant/core/sandbox";
import type { ScoutArtifact } from "./scout-artifact.js";

export type ScoutHuntTaskPlan = Readonly<{
  deliverable: "workspace" | "answer";
  checkIds: readonly string[];
}>;
export type ScoutHuntCheckContext = Readonly<{
  plan: ScoutHuntTaskPlan;
  readConfig: () => Promise<ResolvedConfig>;
  getMode: () => PermissionMode;
  policy: () => Promise<ExecPolicyManager>;
  declaration: WriteDomain;
  approvalHandler: ApprovalHandler;
  network?: NetworkAccess;
  readonly sandbox?: SandboxRuntime;
  readonly checkerHostSource?: HuntCheckerHostSource;
}>;

export type ScoutPreparation = {
  readonly execution: ExecutionLease;
  readonly started: boolean;
  readonly huntPlan: ScoutHuntTaskPlan;
  freezeChecks(): Promise<FrozenHuntCheckPlan>;
  reviewCandidate(candidate: HuntMergeCandidate): Promise<void>;
  checkValidatedCandidate(candidate: HuntMergeCandidate): Promise<void>;
  checkCandidateRetained(candidate: HuntMergeCandidate): Promise<void>;
  assertHandoffResourcesSettled(): void;
  publicationSource(): Readonly<{
    artifact: ScoutArtifact;
    candidate: HuntMergeCandidate;
    plan: FrozenHuntCheckPlan;
    context: ScoutHuntCheckContext;
    assertOriginal: () => void;
    assertResources: () => void;
  }>;
  finishChecks(): Promise<void>;
  prepareArtifact(
    semanticRoot: string,
    sourceExecutionRoot: string,
    assertSourceCurrent?: () => void,
    parentGitObjects?: HuntGitObjectRead,
  ): Promise<void>;
  preparePredecessor(input: HuntColdArtifactInput): Promise<void>;
  finishArtifact(): Promise<void>;
  captureResult(): Promise<HuntRetainedTree>;
  prepareCandidate(): Promise<HuntMergeCandidate>;
  assertCandidate(candidate: HuntMergeCandidate): void;
  describeExecution(): HuntExecutionRoot;
  assertExecution(root: HuntExecutionRoot): void;
  preflightExecutionNamespace(root: HuntExecutionRoot): Promise<HuntExecutionNamespace>;
  assertExecutionNamespace(witness: HuntExecutionNamespace): void;
  invalidateExecutionNamespace(root: HuntExecutionRoot): void;
  registerWorker(worker: WorkerAnt, context: ScoutHuntCheckContext): void;
  consumeWorker(worker: WorkerAnt): void;
};
export type ScoutBegin = (agentId: string, signal: AbortSignal) => ScoutPreparation;
