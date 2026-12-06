import type { ApprovalRequest } from "./connection-types.js";
import type { InputQueueState } from "./input-queue-observer.js";
import type { UserInputIdentity } from "./daemon-types.js";
import type { ListStatus } from "./selectable-list.js";
import type { TranscriptAnchor, TranscriptViewport } from "./transcript.js";
import type { Layout } from "./layout.js";
import type { HistoryBrowserState } from "./history-browser.js";
import type { MemoryBrowserState, MemoryForgetFrame } from "./memory-browser.js";
import type { SkillBrowserState } from "./skill-browser.js";
import type { WorkspaceDiffViewport } from "./workspace-diff-view.js";
import type { WorkspaceDiffBrowserState } from "./workspace-diff-browser.js";
import type { McpBrowser } from "./mcp-browser.js";
import type { McpVisibleSelection } from "./mcp-actions.js";
import type { ModelSetupView } from "./model-setup-state.js";
import type { ModelBrowser, ModelVisibleSelection } from "./model-browser.js";
import type { VisualPosition } from "./composer.js";
import type { TaskBrowserState } from "./task-browser.js";
import type { TaskHistoryBrowserState } from "./task-history-browser.js";
import type { TaskChangeBrowserState } from "./task-change-browser.js";
import type { DraftImage } from "./image-draft.js";
import type { QueuePanelState, QueueSelection } from "./queue-panel.js";
import type { VisibleMentionPanel } from "./mention-view.js";
import type { MentionPanel } from "./mention-suggestions.js";
import type { ComputerState } from "./computer-controller.js";
import type { CopyState } from "./copy-controller.js";

export interface ProbeState {
  readonly status: "probing" | "ok" | "fail";
  readonly at?: Date;
  readonly instanceId?: string;
  readonly versionMismatch?: boolean;
}

export interface Message {
  readonly id: number;
  readonly text: string;
  readonly copySource?: {
    readonly text: string;
    readonly completeness: "complete" | "fragment" | "preview" | "summary";
  };
  readonly at: Date;
  /** user=用户已发送（> 前缀）；assistant=模型回复（无前缀）；tool=工具行（· [工具]）；缺省=系统提示（·）。 */
  readonly kind?: "user" | "assistant" | "tool";
  readonly hookConfiguration?: true;
  /** 尚未权威确认的模型步草稿；未被搜索封口的尾段显示光标块。 */
  readonly streaming?: boolean;
  /** 搜索封口的本步草稿：保留权威终态归属，不再显示活动光标。 */
  readonly searchSealed?: boolean;
  /** 同轮完整正文到达后可替换的片段或交付提示。 */
  readonly outputUnconfirmed?: true;
  /** 工具行状态：running=进行中（… 后缀）。 */
  readonly toolState?: "running" | "done" | "error" | "interrupted";
  readonly toolAntId?: string;
  /** 流式块归属轮次（DDD10 验收修复）：delta/final 按 turnId 定位，防跨轮错杀。 */
  readonly turnId?: string;
  readonly turnClosed?: boolean;
  readonly planKey?: string;
  readonly inputOperationId?: string;
  readonly userInputOperationId?: string;
  readonly userInputIdentity?: UserInputIdentity;
  readonly userInputLocal?: true;
  readonly userInputRecovered?: true;
}

/** daemon 连接状态（DDD08 §6.1 状态行数据源；结构对齐 useDaemon 的 SessionState）。 */
export interface DaemonStatus {
  readonly status: "connecting" | "connected" | "reconnecting" | "disconnected";
  readonly model: string | undefined;
  readonly sessionId: string | undefined;
  readonly permissionMode: string;
  readonly permissions?: InputQueueState["permissions"];
  readonly busy: boolean;
  /** DDD09 §5.1：忙碌阶段文案（正在思考/执行/回复…）。 */
  readonly phase: string | undefined;
  readonly capacityWaitUntil?: string | undefined;
  /** DDD13：上下文压力（≥0.7 显示百分比）。 */
  readonly contextRatio: number | undefined;
  readonly reconnectAttempt: number;
  readonly elapsedMs: number;
}

export interface ScreenProps {
  readonly computer?: ComputerState;
  readonly copy?: CopyState;
  readonly inputQueue?: QueuePanelState;
  readonly sendMode?: string | undefined;
  readonly approvalDraftHint?: string;
  readonly approvalQueueHint?: string;
  readonly approvalMenuHint?: readonly string[];
  readonly approvalDraftMode?: string;
  readonly resumeGuarded?: boolean;
  readonly layout: Layout;
  /** Original window height, before persistent host banners reduce the body budget. */
  readonly terminalRows?: number;
  readonly ascii: boolean;
  readonly accent: string | undefined;
  readonly brandFrame: number;
  readonly cwd: string;
  readonly version: string;
  readonly probe: ProbeState;
  /** daemon 连接状态；未传（测试/旧调用）视为未接入。 */
  readonly daemon?: DaemonStatus;
  /** DDD08 §6.3：待审批请求（inline 替换输入框）。 */
  readonly approval: (Omit<ApprovalRequest, "approvalId"> & Partial<ApprovalRequest>) | undefined;
  readonly messages: readonly Message[];
  readonly messageScroll: number;
  readonly messageAnchor?: TranscriptAnchor;
  readonly approvalSelection?: number;
  readonly approvalScroll?: number;
  readonly draftLines: readonly { readonly text: string }[];
  readonly pendingImages?: readonly DraftImage[];
  readonly cursorVisual: VisualPosition;
  readonly pasteMode: boolean;
  /** DDD30 C：@提及建议面板（undefined=不显示）。 */
  readonly mentionPanel: MentionPanel | undefined;
  readonly workspaceDiff?: WorkspaceDiffBrowserState;
  readonly helpOpen: boolean;
  readonly helpScroll: number;
  readonly statusOpen: boolean;
  /** DDD13：上下文构成浮层。 */
  readonly contextOpen: boolean;
  /** DDD14 I3：本会话压缩次数。 */
  readonly compactCount: number | undefined;
  /** Undefined while loading, null once no breakdown could be read. */
  readonly contextData:
    | {
        readonly systemEstimate: number;
        readonly historyTokens: number;
        readonly toolResults: number;
        readonly clearedResults: number;
        readonly usedTokens: number;
        readonly contextWindow: number;
        readonly ratio: number;
        readonly source: "usage" | "estimate";
        readonly compactCount?: number;
      }
    | null
    | undefined;
  /** DDD12：记忆面板浮层。 */
  readonly memoryOpen: boolean;
  readonly memory?: MemoryBrowserState;
  readonly skillOpen?: boolean;
  readonly skills?: SkillBrowserState;
  readonly mcpOpen?: boolean;
  readonly mcp?: McpBrowser;
  readonly modelOpen?: boolean;
  readonly models?: ModelBrowser;
  readonly setupOpen?: boolean;
  readonly setup?: ModelSetupView;
  /** DDD11：会话选择器浮层。 */
  readonly sessionsOpen: boolean;
  readonly history?: HistoryBrowserState;
  readonly sessionList: readonly {
    readonly id: string;
    readonly messages: number;
    readonly size: number;
    readonly updatedAt: number;
    readonly firstUserMessage?: string | undefined;
  }[];
  readonly sessionCursor: number;
  readonly sessionListStatus?: ListStatus;
  /** DDD17：蚁群面板浮层。 */
  readonly swarmOpen?: boolean;
  readonly swarm:
    | {
        readonly ants: readonly {
          readonly id: string;
          readonly caste: string;
          readonly status: string;
          readonly depth: number;
          readonly detail?: string;
          readonly lastActiveAt: number;
        }[];
        readonly tasks: readonly {
          readonly id: string;
          readonly title: string;
          readonly status: string;
          claimedBy?: string;
        }[];
        readonly pheromones: readonly {
          readonly taskId: string;
          readonly type: string;
          readonly effective: number;
        }[];
        readonly loaded: boolean;
        readonly phase?: "loading" | "failed" | "unsupported" | "disconnected" | undefined;
        readonly error?: string | undefined;
      }
    | undefined;
  readonly swarmSelectedId?: string;
  readonly swarmDetailScroll?: number;
  /** main=任务+蚁行+信息素条；matrix=任务×信息素矩阵。 */
  readonly swarmView?: "main" | "matrix";
  readonly swarmGroup?: "caste" | "status";
  readonly swarmDetail?: string;
  readonly taskQuery?: TaskBrowserState;
  readonly taskHistory?: TaskHistoryBrowserState;
  readonly taskChanges?: TaskChangeBrowserState;
  readonly exitConfirm: boolean;
  readonly exitWarning?: string;
  readonly exitConfirmation?: object;
  readonly screenReader: boolean;
}

export interface Seg {
  readonly text: string;
  readonly accent?: boolean;
  readonly inverse?: boolean;
  /** DDD10 验收：语义配色——状态色用 ANSI 命名色（NO_COLOR 天然安全），品牌色唯一 truecolor。 */
  readonly tone?:
    "brand" | "user" | "dim" | "toolRun" | "toolDone" | "toolError" | "error" | "warn";
}

export interface ScreenModel {
  readonly exitConfirmation?: object;
  readonly exitActionVisible?: boolean;
  readonly setupSelection?: { readonly owner: object; readonly action: string };
  readonly setupViewport?: {
    readonly owner: object;
    readonly capacity: number;
    readonly total: number;
  };
  readonly setupInput?: object;
  readonly modelSelection?: ModelVisibleSelection;
  readonly modelViewport?: { readonly capacity: number; readonly total: number };
  readonly copySelection?: { readonly id: string; readonly index: number };
  readonly queueSelection?: QueueSelection;
  readonly workspaceDiffViewport?: WorkspaceDiffViewport;
  readonly mentionPanel?: VisibleMentionPanel;
  readonly mcpSelection?: McpVisibleSelection;
  readonly mcpViewport?: { readonly capacity: number; readonly total: number };
  readonly mcpActionsVisible?: boolean;
  readonly skillSelection?: { readonly id: string; readonly index: number };
  readonly skillViewport?: { readonly capacity: number; readonly total: number };
  readonly swarmSelection?: { readonly kind: "ant" | "task"; readonly id: string };
  readonly swarmDetailViewport?: {
    readonly start: number;
    readonly maxStart: number;
    readonly capacity: number;
    readonly total: number;
  };
  readonly listSelection?: {
    readonly kind: "memory" | "sessions";
    readonly id: string;
    readonly index: number;
  };
  readonly overlayViewport?: { readonly start: number; readonly maxStart: number };
  readonly historyViewport?: { readonly capacity: number; readonly total: number };
  readonly memoryViewport?: { readonly capacity: number; readonly total: number };
  readonly memoryForgetFrame?: MemoryForgetFrame;
  readonly transcript?: TranscriptViewport;
  readonly approvalActionVisible?: boolean;
  readonly approvalOwner?: { readonly id: string; readonly selection: number };
  readonly approvalFrameId?: string;
  readonly approvalDraftReady?: boolean;
  readonly approvalDraftMenuVisible?: boolean;
  readonly normalInputVisible?: boolean;
  readonly resumeFrameVisible?: boolean;
  readonly resumeInputKey?: string;
  readonly approvalViewport?: {
    readonly start: number;
    readonly maxStart: number;
    readonly capacity: number;
  };
  readonly lines: readonly Seg[][];
  readonly cursor: { readonly x: number; readonly y: number } | undefined;
}
