import type { PheromoneBus } from "../bus/bus.js";
import type { ModelClient, ModelTargetIdentity } from "../model/client.js";
import type { CompactBudget } from "./compact-enhanced.js";
import type { ModelBudgetOwner } from "../model/token-budget.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import type { KimiSearchFetch } from "../search/kimi.js";
import type {
  SkillsRuntimeConfig,
  SkillPublicationObserver,
  SkillGithubImporterHost,
} from "../skills/index.js";
import type { McpManager } from "../mcp/index.js";
import type { Mailbox } from "./mailbox.js";
import type { DelegateBridge } from "./delegate.js";
import type { CollaborationBridge } from "./collaboration.js";
import type { PermissionMode } from "./permission.js";
import type { MemorySummaryProvider, ReadFileState, ScoutLimits } from "./scout.js";
import type { ProjectMemoryEvidence } from "../memory/project-evidence.js";
import type { WriteScopeRegistry } from "./write-scope.js";
import type { WriteDomain } from "./write-domain.js";
import type { UserContent } from "../model/image.js";
import type { ImageContentPart } from "../context/image-reference-schema.js";
import type { ImageFiles } from "./image-files.js";
import type { TaskContextStore } from "./task-context.js";
import type { BoundModel, NeutralMessage, NeutralResult } from "../model/types.js";
import type { ProjectDoc } from "./context.js";
import type { TurnEmitter, TurnEventSink } from "./events.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { ActionIdentity } from "../bus/action-commands.js";
import type { HookEngine } from "../hooks.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { WorkerCaste } from "./worker-role.js";
import type { HuntExecutionRoot, OriginalExecutionRead } from "./hunt-execution-types.js";
import type { HuntExecutionNamespace } from "./hunt-execution-namespace.js";
import type { SessionGuidanceChannel } from "./session-guidance.js";
import type { TaskChangeStore } from "./task-change-store.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import type { DesktopTurnTools } from "../desktop/turn.js";
import type { CommandRuleScope, CommandRuleMatch } from "../sandbox/command-rule-schema.js";
import type { GitWorkspaceContext } from "../context/git-context.js";
import type { SearchPlan } from "../search/plan.js";
import type { McpProjection } from "../mcp/redaction.js";
import type { McpRoundTools } from "./mcp-round.js";
import type { TaskToolCapture } from "./tool-step.js";
import type { WorkerToolExecution } from "./worker-tool-execution.js";
import type { ToolResult } from "./tools.js";

/** Host-provided read authority. Workers cannot create or revoke persistent grants. */
export interface CommandRuleReader {
  find(scope: CommandRuleScope): CommandRuleMatch | undefined;
  assertActive(ruleId: string, revision: number, scope: CommandRuleScope): void;
}

/** Captured by the original bash action; never accept this object from model or wire data. */
export interface CommandRuleCandidate extends ActionIdentity {
  readonly candidateId: string;
  readonly taskId: string;
  readonly scope: Readonly<CommandRuleScope>;
  assertCurrent(): void;
  /** Called synchronously by the original approval owner only after confirmed store commit. */
  onSaved(rule: CommandRuleMatch): void;
}

/** Internal execution evidence; never part of the approval notification wire format. */
export interface ApprovalExecution extends ActionIdentity {
  readonly taskId: string;
  readonly signal?: AbortSignal;
  readonly grantId?: string;
}

export interface ApprovalRequest {
  readonly approvalId: string;
  readonly tool: string;
  readonly path: string;
  readonly preview?: string;
  /** Original Worker execution scope for non-durable approvals; never projected onto RPC. */
  readonly taskId?: string;
  readonly execution?: ApprovalExecution;
  readonly commandRule?: CommandRuleCandidate;
  /** Internal cancellation for non-durable tool requests; never projected onto RPC. */
  readonly signal?: AbortSignal;
}
export type ApprovalDecision = "approved" | "approved_for_session" | "denied" | "abort";
export type ApprovalHandler = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export interface WorkerMessageInput {
  /** Host observer for this original ordinary Session turn only. */
  projectMemoryEvidence?: ProjectMemoryEvidence;
  /** Host-bound original MAIN turn only; never inherited by child/mailbox/compaction work. */
  desktop?: DesktopTurnTools;
  sessionId: string;
  taskId: string;
  generation: number;
  text: string;
  /** Host-selected model/search snapshot; actual task budget is applied by ModelClient. */
  boundModel?: BoundModel;
  /** Confirmed session destination only; bind reads fresh credentials for this original turn. */
  modelTarget?: ModelTargetIdentity;
  /** Host-only collaboration source; never an empty/fabricated human history record. */
  mailboxOnly?: true;
  tasks?: readonly Extract<NeutralMessage, { role: "user" }>[];
  /** DDD26 C：用户消息实际内容（含图片数组；缺省=text 纯文本零变化）。 */
  content?: UserContent;
  contentParts?: readonly ImageContentPart[];
  /** Original host user/facts already confirmed by the same history writer. */
  recordedUserRecordId?: string;
  projectDoc: ProjectDoc;
  history: NeutralMessage[];
  /** Session owner prepares and returns its current model view before each model step. */
  prepareContext?: (
    contextWindow: number,
    budget?: CompactBudget,
    boundModel?: BoundModel,
  ) => Promise<NeutralMessage[]>;
  /** Original Task channel; only the supported model loop may open or consume it. */
  guidance?: SessionGuidanceChannel;
  /** Latest confirmed same-Task user instruction for Skill triggers, including after compaction. */
  currentInstruction?: () => string;
  /** Original Session history writer confirmation; not a model-processing receipt. */
  persistMailbox?: () => Promise<void>;
  /** Original host captures an acquired answer before post-turn hooks and current checks. */
  captureResult?: (result: WorkerMessageResult, completed?: boolean) => void;
  sink?: TurnEventSink;
  /** DDD20 A：轮次中断信号（会话蚁 registry handle 的 controller）。 */
  signal?: AbortSignal;
  /** Caller keeps this owner alive through its own persistence/finalization. */
  execution?: ExecutionLease;
}

export interface WorkerMessageResult {
  reply: string;
  usage?: { inputTokens: number; outputTokens: number; contextWindow: number };
  /** True only when the whole history was sent and both usage counts were reported. */
  usageHistoryComplete?: boolean;
}

export interface WorkerTaskOptions {
  projectMemoryEvidence?: ProjectMemoryEvidence;
  /** The original child history has a verified delegation source and an active writer. */
  projectMemoryRead?: true;
  /** Fixed host guidance, separate from sender-provided ant mail. */
  scoutExecutionGuidance?: true;
  confirmProjectMemory?: (message: NeutralMessage) => void;
  desktop?: DesktopTurnTools;
  /** Original Task host persists separate model views without rewriting raw history. */
  contextStore?: TaskContextStore;
  /** Original host emitter for this task and execution generation. */
  emitter?: TurnEmitter;
  initialUserContent?: UserContent;
  initialHistory?: readonly NeutralMessage[];
  execution?: ExecutionLease;
  /** The original host owns acquired facts even when configuration or execution fails. */
  history?: NeutralMessage[];
  persistHistory?: () => Promise<void>;
  /** Host-only acquired metadata, separate from messages sent to the model. */
  observations?: WeakMap<NeutralMessage, WorkerTaskObservation>;
}

export type WorkerTaskObservation =
  | ({ readonly kind: "model-result"; readonly hostedDispatchUnconfirmed?: true } & Pick<
      NeutralResult,
      "finishReason" | "usage" | "model" | "reportedModel" | "reasoning"
    >)
  | { readonly kind: "model-partial"; readonly hostedDispatchUnconfirmed?: true }
  | { readonly kind: "hosted-search-dispatch-unconfirmed" }
  | { readonly kind: "scout-execution-guidance" }
  | { readonly kind: "tool-not-dispatched"; readonly callId: string; readonly name: string }
  | {
      readonly kind: "tool-result";
      readonly isError?: boolean;
      readonly mcp?: {
        readonly actionId: string;
        readonly outcome: "succeeded" | "failed" | "unknown";
        readonly requestId?: number;
        readonly projectionUnconfirmed?: true;
      };
      readonly mtimeMs?: number;
      readonly doubt?: boolean;
      readonly projectMemoryRead?: OriginalExecutionRead & {
        readonly version: 1;
        readonly argumentsSHA256: string;
        readonly outputSHA256: string;
      };
      readonly version?: {
        readonly dev: string;
        readonly ino: string;
        readonly size: string;
        readonly mtimeNs: string;
        readonly ctimeNs: string;
        readonly bytes: number;
        readonly digest: string;
      };
      readonly readFailure?: {
        readonly kind: "unavailable" | "unconfirmed";
        readonly cause: string;
      };
    };

export type WorkerTaskResult = {
  readonly history: readonly NeutralMessage[];
  readonly hadToolActivity: boolean;
} & (
  | { readonly kind: "answer"; readonly reply: string }
  | { readonly kind: "exhausted"; readonly reason: string }
);

export interface WorkerTaskDeps {
  rootTaskId: string;
  caste: WorkerCaste;
  readonly hooksEnabled?: boolean;
  webFetchNotice?: string;
  imageFiles: ImageFiles;
  imageDirectory: string;
  imageScope: object;
  modelClient: ModelClient;
  budgetOwner: ModelBudgetOwner | undefined;
  workspaceRoot: string;
  projectWorkspaceRoot?: string;
  limits: Pick<ScoutLimits, "maxTurns">;
  memory: MemorySummaryProvider | undefined;
  memoryWorkspaceRoot: string;
  mailbox: Mailbox | undefined;
  mailboxPath: string | undefined;
  tools: Pick<WorkerToolExecution, "turnSearch" | "writeDomainContext" | "authorizeHostedSearch">;
  signal: AbortSignal | undefined;
  assertCurrent: () => void;
  resolveAlias: () => Promise<string | undefined>;
  getMode: () => PermissionMode;
  toolSpecs: (plan: SearchPlan) => Promise<McpRoundTools>;
  outputProjections?: () => readonly McpProjection[];
  observeOutputProjections?: (
    listener: (projection: McpProjection | undefined) => void,
  ) => () => void;
  skillMessagesFor: (text: string) => Promise<Extract<NeutralMessage, { role: "system" }>[]>;
  skillMessagesAreCurrent: () => boolean;
  projectSkillHistory: (history: readonly NeutralMessage[]) => NeutralMessage[];
  observeSkillRequest: (messages: readonly NeutralMessage[]) => readonly string[];
  depositSkillTrail: (taskId: string, generation: number) => void;
  gitContext: (onUnavailable?: () => void) => Promise<GitWorkspaceContext | undefined>;
  executeTool: (
    name: string,
    args: string,
    taskId: string,
    generation: number,
    capture?: TaskToolCapture,
  ) => Promise<ToolResult>;
}

export interface WorkerDeps {
  readonly commandRules?: CommandRuleReader;
  readonly gitMetadataPolicy?: GitMetadataPolicy | undefined;
  sandbox?: SandboxRuntime;
  changes?: TaskChangeStore;
  /** Internal execution profile; omission preserves the existing full worker surface. */
  caste?: WorkerCaste;
  readResources?: ToolReadOwner;
  imageFiles?: ImageFiles;
  imageDirectory?: string;
  hooks?: HookEngine;
  bus: PheromoneBus;
  modelClient: ModelClient;
  budgetOwner?: ModelBudgetOwner;
  workspaceRoot: string;
  /** Host semantic project and exact original Snapshot-issued execution root. */
  semanticWorkspaceRoot?: string;
  huntExecutionRoot?: HuntExecutionRoot;
  assertHuntExecutionRoot?: (root: HuntExecutionRoot) => void;
  huntExecutionNamespace?: Readonly<{
    preflight: (root: HuntExecutionRoot) => Promise<HuntExecutionNamespace>;
    assert: (witness: HuntExecutionNamespace) => void;
    invalidate: (root: HuntExecutionRoot) => void;
  }>;
  delegateScene?: "hunt" | "session" | "exec";
  limits?: ScoutLimits;
  readFileState?: ReadFileState;
  id?: string;
  getMode?: () => PermissionMode;
  approvalHandler?: ApprovalHandler;
  /** DDD12 记忆注入（会话模式与 ScoutAnt 对齐）。 */
  memory?: MemorySummaryProvider;
  /** Logical project for memory; file IO continues to use workspaceRoot. */
  memoryWorkspaceRoot?: string;
  /** DDD17：工具活动上报。 */
  onToolActivity?: (detail: string) => void;
  /** DDD18：Kimi 搜索 REST fetch 注入（测试）。 */
  searchFetch?: KimiSearchFetch;
  /** DDD20 A：hunt 任务中断信号。 */
  signal?: AbortSignal;
  onFatal?: (error: Error) => void;
  /** DDD20：同一真实邮箱，围猎与会话均使用有界确认消费。 */
  mailbox?: Mailbox;
  /** DDD20 D：本蚁 agentPath（mailbox 寻址；hunt 蚁=registry agentPath）。 */
  mailboxPath?: string;
  /** DDD21 B：委派桥（顶层工蚁注入=可拆解派工；子蚁不注入=单层拆解红线）。 */
  delegate?: DelegateBridge;
  /** Independently granted data communication; never grants nested delegation. */
  collaboration?: CollaborationBridge;
  /** DDD21 B：当前任务卡 id（spawn_ant 归属父任务用）。 */
  delegateTaskId?: string;
  /** DDD22 B：skills 配置（未注入=技能禁用——不发现不注入）。 */
  skillsConfig?: SkillsRuntimeConfig;
  /** Host-owned stable snapshot, read at every actual model step. */
  getSkillsConfig?: () => SkillsRuntimeConfig | undefined;
  /** Logical project skills; execution and ordinary file tools keep workspaceRoot. */
  skillsWorkspaceRoot?: string;
  /** Trusted host fields survive globally disabled loading; never supplied by model arguments. */
  skillsDataDirectory?: string;
  skillPublicationObserver?: SkillPublicationObserver;
  skillGithubImporterHost?: SkillGithubImporterHost;
  /** DDD23 C：MCP 管理器（未注入=无 mcp__ 工具）。 */
  mcp?: McpManager;
  /** DDD27 B：代理环境变量（沙箱 bash env 注入）。 */
  proxyEnv?: Readonly<Record<string, string>>;
  /** Exact host-owned network instance; Worker disposal never replaces or closes it. */
  readonly network?: NetworkAccess;
  /** DDD29 B：写端互斥注册表（未注入=无互斥校验——单 hunt 零开销）。 */
  writeScope?: WriteScopeRegistry;
  /** Accepted immutable child declaration; ordinary roots retain dynamic scope. */
  writeDomain?: WriteDomain;
}
