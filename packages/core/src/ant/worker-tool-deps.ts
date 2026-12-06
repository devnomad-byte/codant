import type { PheromoneBus } from "../bus/bus.js";
import type { ModelClient } from "../model/client.js";
import type { KimiSearchFetch } from "../search/kimi.js";
import type { McpManager } from "../mcp/index.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import type { ExecPolicyManager } from "../sandbox/policy-manager.js";
import type { SkillTools } from "../skills/skill-tools.js";
import type { WorkerCaste } from "./worker-role.js";
import type { TaskChangeStore } from "./task-change-store.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { PermissionMode } from "./permission.js";
import type { ReadFileState, MemorySummaryProvider } from "./scout.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { ApprovalHandler } from "./worker.js";
import type { DelegateBridge } from "./delegate.js";
import type { CollaborationBridge } from "./collaboration.js";
import type { WriteToolContext } from "./edit-tools.js";
import type { WorkerWriteAuthority } from "./worker-write-authority.js";
import type { SkillPackageActionDeps } from "./skill-package-action.js";
import type { DesktopTurnTools } from "../desktop/turn.js";
import type { CommandRuleReader } from "./worker-types.js";

/** Host dependencies shared by guarded tool actions; never part of model arguments. */
export interface WorkerToolDeps {
  readonly ordinaryCommandRules?: CommandRuleReader | undefined;
  getDesktop?: () => DesktopTurnTools | undefined;
  readonly gitMetadataPolicy?: GitMetadataPolicy | undefined;
  changes?: TaskChangeStore;
  modelClient: ModelClient;
  caste?: WorkerCaste;
  bus: PheromoneBus;
  id: string;
  workspaceRoot: string;
  semanticWorkspaceRoot?: string;
  huntExecutionRoot?: HuntExecutionRoot | undefined;
  sourceKind?: "hunt" | "session" | "exec";
  getExecution?: () => ExecutionLease | undefined;
  /** Host-owned live mode for the same original execution. */
  getExecutionPermissionMode: (execution: ExecutionLease) => PermissionMode;
  assertCurrent?: () => void;
  readFileState: ReadFileState;
  readResources: ToolReadOwner;
  readScope: object;
  bashPolicy: () => Promise<ExecPolicyManager>;
  sandbox: () => SandboxManager;
  sessionApproved: Set<string>;
  approvalHandler: ApprovalHandler | undefined;
  signal: AbortSignal | undefined;
  memory: MemorySummaryProvider | undefined;
  memoryWorkspaceRoot?: string;
  searchFetch: KimiSearchFetch | undefined;
  delegate: DelegateBridge | undefined;
  collaboration?: CollaborationBridge;
  delegateTaskId: string | undefined;
  mcp: McpManager | undefined;
  proxyEnv: Readonly<Record<string, string>> | undefined;
  readonly network?: NetworkAccess;
  writeContext: WriteToolContext;
  authority: WorkerWriteAuthority;
  skills?: SkillTools;
  skillPackages?: Pick<
    SkillPackageActionDeps,
    | "packages"
    | "projectRoot"
    | "dataDirectory"
    | "observer"
    | "getConfig"
    | "skillGithubImporterHost"
  >;
}
