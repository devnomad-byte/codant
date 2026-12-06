import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import type { PheromoneBus } from "../bus/bus.js";
import type { TaskChangeStore } from "./task-change-store.js";
import type { TaskPublicView } from "../bus/views.js";
import type { ModelClient, ModelTargetIdentity } from "../model/client.js";
import type { ModelBudgetOwner } from "../model/token-budget.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import type { ScoutLimits } from "./scout.js";
import type { ApprovalHandler, WorkerAnt } from "./worker.js";
import type { PermissionMode } from "./permission.js";
import type { MemorySummaryProvider } from "./scout.js";
import type { AntRegistry } from "./registry.js";
import type { QueenAnt } from "./queen.js";
import type { Mailbox } from "./mailbox.js";
import type { CollaborationBridge } from "./collaboration.js";
import type { WriteScopeRegistry } from "./write-scope.js";
import type { CompactionAudit } from "../memory/jobs.js";
import type { CompactHook } from "./compact-enhanced.js";
import type { BoundModel, NeutralMessage } from "../model/types.js";
import type { ProjectDoc } from "./context.js";
import type { SessionEvent, TurnEventSink } from "./events.js";
import type { ReadFileState } from "./scout.js";
import type { RetainedContext } from "./retained-context.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { DesktopTurnFactory } from "../desktop/turn.js";
import type { CommandRuleReader, WorkerMessageInput, WorkerMessageResult } from "./worker-types.js";
import type { HookCommandExecutor, HookCommandResult, HookEngine } from "../hooks.js";
import type { LifecycleHookSource } from "./lifecycle-hook-owner.js";
import type { SessionHistoryWriter } from "./session-history-writer.js";
import type { RecoveredSessionModel } from "./session-model-history.js";
import type { PendingCompaction } from "./session-compaction-persistence.js";
import type { AdoptedModelViewReference } from "../context/model-view-schema.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { ImageFiles } from "./image-files.js";
import type { ImageDetail } from "../model/image.js";
import type { SessionActivityIdentity } from "./session-activity.js";
import type { SessionGuidanceConsumer } from "./session-guidance.js";
import type {
  SessionFileReference,
  SessionInitOperation,
} from "../context/file-attachment-schema.js";
import type {
  SkillsRuntimeConfig,
  SkillPublicationObserver,
  SkillGithubImporterHost,
} from "../skills/index.js";

import type { ExecArtifactPlan, ExecArtifactVerification } from "./exec-artifact-check.js";

/** Host-only profile; provider credentials and audit directories never come from model arguments. */
export interface SessionHeadlessOptions {
  readonly boundModel: BoundModel;
  readonly mode: PermissionMode;
  readonly ephemeral: boolean;
  readonly historyDirectory: string;
  readonly executionOrigin: "exec";
  readonly artifactChecks?: ExecArtifactPlan;
}

export type SessionHeadlessUnverifiedReason =
  | "unknown_effects"
  | "failed_effects"
  | "approval_denied"
  | "patch_rejected_before_dispatch"
  | "unclassified_calls"
  | "workspace_drift"
  | "trusted_check_coverage_missing"
  | "trusted_evidence_missing";

export interface SessionHeadlessValidation {
  readonly answerCompleted: boolean;
  readonly taskValidation: "not_applicable" | "unverified" | "verified";
  readonly unverifiedReasons?: readonly SessionHeadlessUnverifiedReason[];
  readonly artifactProof?: ExecArtifactVerification;
}

/** One original turn's acquired answer, retained separately from physical-close confirmation. */
export interface SessionHeadlessResult extends SessionHeadlessValidation {
  readonly taskId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly reply: string;
  /** Original accepted input for this execution's independent file review. */
  readonly reviewInput?: {
    readonly sessionId: string;
    readonly submissionId: string;
    readonly text: string;
  };
}

export interface SessionHeadlessCompletion {
  readonly entry: SessionEntry;
  readonly scout: ChatAnt;
  readonly execution: ExecutionLease;
  readonly task: TaskPublicView;
  readonly result: WorkerMessageResult;
  readonly assertWorkspaceCurrent: () => void;
}

/** 会话身份长期保留；任务卡和租约只属于当前执行轮次。 */
export interface ScoutSession {
  readonly id: string;
  taskId?: string;
  submissionId?: string;
  readonly workspaceRoot: string;
  /** Host-confirmed path for cold restore when startup used a directory alias. */
  readonly resumeWorkspaceRoot?: string;
  readonly historyDirectory?: string;
  readonly executionOrigin?: "exec";
  readonly artifactChecks?: ExecArtifactPlan;
  readonly ephemeral?: boolean;
  readonly boundModel?: BoundModel;
  history: NeutralMessage[];
  readonly projectDoc: ProjectDoc;
  generation?: number;
  lastActivity: number;
  /** Actual bound model window, retained when compaction invalidates usage. */
  contextWindow?: number;
  lastUsage: { inputTokens: number; outputTokens: number; contextWindow: number } | undefined;
  /** -1 invalidates the usage baseline while retaining its known context window. */
  lastUsageMessageCount: number;
}

/**
 * 会话驻场蚁的最小结构（DDD16 接入）：会话默认驻场工蚁（读+写+bash
 * 全套，bash 走 L1→审批→L3 沙箱）；ScoutAnt 结构兼容保留（测试与
 * 旧路径）。二者都有 readFileState 与 runMessage。
 */
export interface ChatAnt {
  readonly id: string;
  readonly supportsDesktop?: true;
  readonly supportsGuidance?: true;
  readonly readResources?: ToolReadOwner;
  readonly imageFiles?: ImageFiles;
  readonly readFileState: ReadFileState;
  readonly takeChanged?: WorkerAnt["takeChanged"];
  readonly stopSandbox?: WorkerAnt["stopSandbox"];
  readonly drainSandbox?: WorkerAnt["drainSandbox"];
  readonly assertSandboxSettled?: WorkerAnt["assertSandboxSettled"];
  lifecycleHookSource?: WorkerAnt["lifecycleHookSource"];
  runMessage(input: WorkerMessageInput): Promise<WorkerMessageResult>;
  readCompactionFiles?: WorkerAnt["readCompactionFiles"];
  executeCompactionHook?(
    execution: ExecutionLease,
    generation: number,
    entry: Parameters<HookCommandExecutor>[0],
    payload: Parameters<HookCommandExecutor>[1],
    options: Parameters<HookCommandExecutor>[2],
    assertSource?: () => void,
  ): Promise<HookCommandResult>;
}

export interface SessionManagerDeps {
  readonly commandRules?: CommandRuleReader;
  readonly gitMetadataPolicy?: GitMetadataPolicy | undefined;
  readonly changes?: TaskChangeStore;
  readonly collaboration?: CollaborationBridge;
  /** Original Task callbacks; absence keeps guidance unavailable, including legacy workers. */
  readonly createGuidanceConsumer?: (
    identity: Readonly<SessionActivityIdentity>,
  ) => SessionGuidanceConsumer;
  /** Confirm original guidance metadata before retained session owners may be released. */
  readonly drainGuidanceResources?: () => Promise<void>;
  /** Original daemon data root; absence keeps ordinary diff queries unavailable. */
  readonly workspaceDiffDataDirectory?: string;
  /** Shared by normal, resumed and headless workers; the host owns its shutdown. */
  readonly network?: NetworkAccess;
  readonly sandbox?: SandboxRuntime;
  getSkillsConfig?: () => SkillsRuntimeConfig | undefined;
  skillsDataDirectory?: string;
  skillPublicationObserver?: SkillPublicationObserver;
  skillGithubImporterHost?: SkillGithubImporterHost;
  hooks?: HookEngine;
  /** Same runtime captures original job authority; no payload can create this capability. */
  bindLifecycleHook?: (
    execution: ExecutionLease,
    generation: number,
    source: LifecycleHookSource,
  ) => () => void;
  bus: PheromoneBus;
  onFatal?: (error: Error) => void;
  /** Interactive requests enter the runtime's tree finisher without waiting for it. */
  onTaskCancel?: (taskId: string, reason: string) => void;
  /** Check actual runtime admission before the original FIFO and again before root creation. */
  assertParallelSubmission?: () => void;
  /** Synchronous durable-queue ordering gate only; the API host separately owns authorization. */
  readonly assertLegacySessionInput?: (sessionId: string) => void;
  /** DDD19: confirm this real turn task's original project before Worker operations. */
  onMemoryTaskStarted?: (
    taskId: string,
    workspaceRoot: string,
    sessionId: string,
  ) => Promise<boolean>;
  /** The runtime supervises original descendants before this turn can succeed. */
  beforeTaskComplete?: (taskId: string, execution: ExecutionLease) => Promise<void>;
  /** Headless policy consumes actual host facts while the original turn still owns its lease. */
  beforeHeadlessComplete?: (
    context: SessionHeadlessCompletion,
  ) => Promise<SessionHeadlessValidation>;
  /** Natural failure requests descendant cancellation without waiting for physical done. */
  onTaskFailure?: (taskId: string, execution: ExecutionLease) => Promise<void>;
  /** Keep this original turn until its runtime-owned descendants really settle. */
  assertTaskResources?: (taskId: string) => void;
  modelClient: ModelClient;
  /** Pure retained-view preflight; the original live binding is never retained or serialized. */
  validateSessionModelTarget?: (
    entry: SessionEntry,
    target: ModelTargetIdentity,
    bound: BoundModel,
  ) => Promise<"context" | "capability" | undefined>;
  budgetOwner?: ModelBudgetOwner;
  limits?: ScoutLimits;
  /** DDD09：会话事件出口（api 注入；未注入=CLI chat 路径零事件）。 */
  createSink?: (sessionId: string) => TurnEventSink;
  /** Pure host liveness of the original selected Session; never a permission or wire field. */
  isSessionAttached?: (sessionId: string) => boolean;
  /** DDD12：记忆注入提供者。 */
  memory?: MemorySummaryProvider;
  /** DDD13：压缩完成回调（daemon 接管线沉记忆）。 */
  onCompacted?: (
    summary: string,
    workspaceRoot: string,
    sourcePath?: string,
  ) => void | Promise<void>;
  /** DDD16 接入：权限模式 getter（会话工蚁的 bash/写入门控）。 */
  getMode?: () => PermissionMode;
  /** DDD16 接入：审批处理器（TUI 审批面板；缺省=CLI chat 无审批 UI）。 */
  approvalHandler?: ApprovalHandler;
  /** DDD17：蚁群注册表（会话蚁登记——SwarmHub 面板数据源；缺省=不登记）。 */
  registry?: AntRegistry;
  /** Default automatic reaping belongs to this exact Queen; library callers retain their timer. */
  queen?: QueenAnt;
  mailbox?: Mailbox;
  /** DDD19：已确认采用事实的可恢复checkpoint/trace投影；缺省=不落库。 */
  compactionAudit?: CompactionAudit;
  /** DDD19 B 组：压缩 hooks（遥测挂载位；缺省=空）。 */
  compactionHooks?: readonly CompactHook[];
  /** DDD29 B：写端互斥注册表（daemon 构造注入；缺省=会话写零互斥）。 */
  writeScope?: WriteScopeRegistry;
}

/** Host query capture: original owner identity and confirmed adoption count, never legacy fallback. */
export interface SessionUsageCapture {
  readonly identity: object;
  readonly session: ScoutSession;
  readonly compactCount: number | null;
}

export interface SessionEntry {
  session: ScoutSession;
  scout: ChatAnt;
  permissionMode: PermissionMode;
  /** Recent-selection ordering is independent of the resident idle timer. */
  selectionActivityAt?: number;
  /** Replaced on every actual mode change to detect synchronous A→B→A admission races. */
  permissionModeRevision: object;
  readonly rootTaskIds: Set<string>;
  /** Original creation provenance; absent for restored, exec and unknown library entries. */
  readonly createdAsNewChat?: true;
  timer: NodeJS.Timeout | undefined;
  antId?: string;
  /** DDD19：history[] 中已落盘（或按规则跳过）的消息数——增量追加的游标。 */
  persistedMessages: number;
  /** DDD12: this entry's host provenance has been appended before new messages. */
  persistedContext?: boolean;
  /** Frozen bytes remain owned across partial IO; confirmation advances only this captured end. */
  pendingHistory?: { readonly payload: string; readonly end: number; readonly context: boolean };
  historyWriter?: SessionHistoryWriter;
  /** Confirmed model control metadata is separate from conversation/model-view messages. */
  modelSelection?: RecoveredSessionModel;
  pendingCompaction?: PendingCompaction;
  /** Only an adopted v2 reference establishes an authoritative cumulative count. */
  confirmedCompactCount?: number;
  legacyCompactCount?: number;
  pendingCompactionAudits?: AdoptedModelViewReference[];
  compactionAuditWarning?: string;
  compactionPostWarning?: string;
  /** Original adopted post warning; active attach may deliver it without rerunning post. */
  compactionPostNotice?: SessionEvent;
  /** DDD19 C 组：宿主侧授权/关键指令证据库（压缩时重注入；会话级实例）。 */
  retainedContext: RetainedContext;
  execution?: ExecutionLease;
  turnController?: AbortController;
  headlessResult?: SessionHeadlessResult;
}

export interface SessionSendOptions {
  /** Original host connection capability; never serialized into submissions or inherited by children. */
  readonly desktop?: DesktopTurnFactory;
  readonly permissionCeiling?: PermissionMode;
  /** Explicit inputs only; original admission rejects them until the host consumers are wired. */
  files?: readonly SessionFileReference[];
  operation?: SessionInitOperation;
  images?: readonly {
    mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    dataB64: string;
    detail?: ImageDetail;
  }[];
}
