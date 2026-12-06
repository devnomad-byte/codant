import type { GitMetadataPolicy } from "@codant/core/sandbox";
import type { SandboxRuntime } from "@codant/core/sandbox";
import type { CommandRuleStore } from "@codant/core/command-rules";
import type {
  AntRegistry,
  Mailbox,
  QueenAnt,
  SchedulerConfig,
  ScoutLimits,
  TurnEventSink,
  ApprovalRequest,
  SessionActivityIdentity,
  SessionGuidanceConsumer,
  TaskChangeStore,
  HuntCheckerHostSource,
} from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type { McpManager } from "@codant/core/mcp";
import type { CompactionAudit, JobQueue, MemoryStore } from "@codant/core/memory";
import type { ModelBudgetOwner, ModelClient } from "@codant/core/model";
import type {
  SkillsRuntimeConfig,
  SkillPublicationObserver,
  SkillGithubImporterHost,
} from "@codant/core/skills";
import type { HookEngine } from "@codant/core/hooks";
import type { NetworkAccess } from "@codant/core/sandbox";
import type { HuntArtifactInventory } from "./hunt-artifact-inventory.js";
import type { ScoutTaskHistory } from "./scout-task-history.js";
import type { MemoryDegradedNotice } from "./scout-memory.js";

/** 审批通知回调（由 connection 层注入——发通知给客户端）。 */
export type ApprovalNotifier = (request: ApprovalRequest) => void;

export interface ScoutRuntimeDeps {
  /** Lazy build-bound source; each Hunt obtains its own original checker host. */
  readonly checkerHostSource?: HuntCheckerHostSource;
  readonly commandRules?: CommandRuleStore;
  readonly gitMetadataPolicy?: GitMetadataPolicy | undefined;
  readonly changes?: TaskChangeStore;
  readonly drainGuidanceResources?: () => Promise<void>;
  readonly createGuidanceConsumer?: (
    identity: Readonly<SessionActivityIdentity>,
  ) => SessionGuidanceConsumer;
  /** Default daemon's same durable input owner; checked at legacy admission and actual start. */
  readonly assertLegacySessionInput?: (sessionId: string) => void;
  /** The default factory registers this same storage owner before startup recovery. */
  readonly taskHistory?: ScoutTaskHistory;
  /** Same startup inventory; a root publisher without it must preserve results and refuse integration. */
  readonly artifactInventory?: HuntArtifactInventory;
  readonly hooks?: HookEngine;
  readonly bus: PheromoneBus;
  readonly modelClient: ModelClient;
  readonly budgetOwner?: ModelBudgetOwner;
  readonly onFatal?: (error: Error) => void;
  readonly onDegraded?: (notice: MemoryDegradedNotice) => void;
  /** DDD09：会话事件出口（daemon 注入路由；未注入=无事件路径）。 */
  readonly createSink?: (sessionId: string) => TurnEventSink;
  /** Host-selected live Session binding only; event/Task subscriptions convey no authority. */
  readonly isSessionAttached?: (sessionId: string) => boolean;
  /** Actual Task preflight/observation; this does not create or bind a Session. */
  readonly createTaskSink?: (taskId: string) => TurnEventSink;
  /** DDD12：记忆存储（daemon 注入；未注入=无记忆路径）。 */
  readonly memory?: MemoryStore;
  /** DDD13 D4：抽取/巩固模型别名（[memory] extract_model）。 */
  readonly extractModelAlias?: string;
  /** DDD17：蚁群注册表（会话蚁/hunt 蚁登记——面板数据源；缺省=不登记）。 */
  readonly registry?: AntRegistry;
  /** The default host owns spawning and automatic idle reaping. */
  readonly queen?: QueenAnt;
  /** DDD19 B 组：压缩审计落库（checkpoint/trace——计数唯一事实源；缺省=不落库）。 */
  readonly compactionAudit?: CompactionAudit;
  /** Durable memory scheduling; absence is unavailable and starts no model work. */
  readonly jobQueue?: JobQueue;
  /** DDD20 D：蚁后邮箱（hunt 蚁轮间注入 /ant 消息；缺省=不接）。 */
  readonly mailbox?: Mailbox;
  /** DDD21 E：调度配置（[scheduler] 表；缺省=默认值）。 */
  readonly schedulerConfig?: SchedulerConfig;
  /** DDD21 C：hunt/子任务工蚁轮次限制（缺省=WorkerAnt 默认）。 */
  readonly limits?: ScoutLimits;
  /** DDD22 B：技能运行配置（未注入=禁用）。 */
  readonly skillsConfig?: SkillsRuntimeConfig;
  /** Internal shared daemon snapshot for the actual hunt constructor. */
  readonly getSkillsConfig?: () => SkillsRuntimeConfig | undefined;
  readonly skillsDataDirectory?: string;
  readonly skillPublicationObserver?: SkillPublicationObserver;
  readonly skillGithubImporterHost?: SkillGithubImporterHost;
  /** DDD23 C：MCP 管理器（hunt/子工蚁工具面注入）。 */
  readonly mcp?: McpManager;
  /** DDD27 B：代理环境变量（沙箱 worker env 注入）。 */
  readonly proxyEnv?: Readonly<Record<string, string>>;
  /** The same trusted daemon owner for all Session and hunt workers. */
  readonly network?: NetworkAccess;
  readonly sandbox?: SandboxRuntime;
  /** DDD29 A：worktree 隔离目录；缺省=原地降级。 */
  readonly dataDir?: string;
  /** Actual opened host TaskStore source; omission must not imply a guessed file. */
  readonly taskStorePath?: string;
}
