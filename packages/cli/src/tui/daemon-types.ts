import type { ModelSelectionTransport } from "./daemon-model-selection.js";
import type { ModelSetupTransport } from "./daemon-model-setup.js";
import type { useDaemonComputer } from "./daemon-computer.js";
import type { ReservedSubmission } from "./computer-controller.js";
import type { MemoryUsageClient } from "@codant/api/memory-usage-client";
import type { CommandRuleClient } from "@codant/api/command-rule-client";
import type { ApprovalChoice } from "./approval.js";
import type {
  ApprovalRequest,
  SessionState,
  SwarmSnapshotWire,
  TuiDaemonClient,
} from "./connection.js";
import type { HistoryTransport } from "./history-browser.js";
import type { MemoryTransport } from "./memory-browser.js";
import type { SessionTaskAcceptedNotification } from "@codant/api/protocol";
import type { InputImage } from "@codant/api/image-input-protocol";
import type { NetworkStatusResult } from "@codant/api/network-protocol";
import type { SandboxClient } from "@codant/api/sandbox";
import type { TaskQueryTransport } from "./task-browser.js";
import type { SkillTransport } from "./skill-browser.js";
import type { DaemonMcp } from "./daemon-mcp.js";
import type { WorkspaceDiffTransport } from "./daemon-workspace-diff.js";
import type { MentionTransport } from "./mention-suggestions.js";
import type { SessionFileReference, SessionInitOperation } from "@codant/api/daily-input-protocol";
import type { useDaemonInputQueue } from "./daemon-input-queue.js";
import type {
  TuiQueueSubmissions,
  QueueDelivery,
  QueueEditSelection,
} from "./queue-submissions.js";
import type { SessionQueueClient } from "@codant/api/session-queue-client";
import type { QueuedInputBody } from "@codant/api/session-queue-protocol";

export interface UserInputIdentity {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly submissionId?: string;
  readonly taskId?: string;
  readonly turnId?: string;
  readonly generation?: number;
  readonly recordId?: string;
  readonly imageCount?: number;
  readonly fileCount?: number;
}
export interface StartedUserInputIdentity extends UserInputIdentity {
  readonly taskId: string;
  readonly turnId: string;
  readonly generation: number;
  readonly recordId: string;
}

export interface SubmissionFeedback {
  /** Original first-use session owner; never serialized or used as an authority grant. */
  readonly isCurrent?: () => boolean;
  readonly phase:
    "saving" | "saved" | "queued" | "sending" | "accepted" | "refused" | "unconfirmed";
  /** saving owns RAM; saved confirms local persistence, not durable daemon admission. */
  readonly localSaved?: boolean;
  readonly pendingUploadClose?: true;
  /** The original receipt lookup is still unresolved, with daemon-confirmed pending status. */
  readonly daemonPending?: true;
  readonly refusalWriteUnconfirmed?: true;
  readonly inputId?: string;
  readonly operationId?: string;
  readonly queueReceipt?: Awaited<ReturnType<SessionQueueClient["input"]>>;
  readonly submissionId?: string;
  readonly instanceId?: string;
  readonly sessionId?: string;
  readonly receipt?: SessionTaskAcceptedNotification;
  readonly reason?: string;
  readonly asciiReason?: string;
}

/** DDD17：最近一次完整快照及当前读取反馈。 */
export interface SwarmPanelState {
  readonly ants: SwarmSnapshotWire["ants"];
  readonly tasks: SwarmSnapshotWire["tasks"];
  readonly pheromones: SwarmSnapshotWire["pheromones"];
  readonly seq: number;
  /** 已取得有效快照；失败时仍可保留最后成功读取的事实。 */
  readonly loaded: boolean;
  readonly phase?: "loading" | "failed" | "unsupported" | "disconnected" | undefined;
  readonly error?: string | undefined;
}

/** Actual rendered terminal and its original reason; RPC cleanup can still fail afterward. */
export type RenderedTurn =
  | { readonly kind: "completed" }
  | { readonly kind: "failed" | "interrupted"; readonly error?: string };

/** Original accepted request; an explicit history confirmation can settle a late receipt. */
export interface PendingHistoryRequest {
  readonly client: TuiDaemonClient;
  readonly sessionId: string;
  confirmed: boolean;
  readonly submissionId?: string;
  readonly text?: string;
  readonly feedback?: (value: SubmissionFeedback) => void;
  receipt?: SessionTaskAcceptedNotification;
}

/** DDD09 §5：TUI 消费的事件形态（消息区四类投影的数据源）。 */
export type TuiDaemonEvent =
  | {
      readonly kind: "system";
      readonly text: string;
      readonly asciiText?: string;
      readonly hookConfiguration?: true;
    }
  | { readonly kind: "hook-configuration-reset" }
  | {
      readonly kind: "user-input-start";
      readonly identity: StartedUserInputIdentity;
      readonly recovered?: true;
    }
  | {
      readonly kind: "user-input-content";
      readonly recordId: string;
      readonly text?: string;
      readonly reason?: "budget";
    }
  | {
      readonly kind: "input-notice";
      readonly operationId: string;
      readonly text: string;
      readonly asciiText?: string;
    }
  | { readonly kind: "input-notice-clear"; readonly operationId: string }
  | { readonly kind: "plan-update"; readonly key: string; readonly text: string }
  | { readonly kind: "plan-clear"; readonly key: string }
  | { readonly kind: "assistant-delta"; readonly turnId: string; readonly text: string }
  | { readonly kind: "assistant-step-start"; readonly turnId: string }
  | { readonly kind: "assistant-final"; readonly turnId: string; readonly text: string }
  | { readonly kind: "assistant-output-unavailable"; readonly turnId: string }
  | { readonly kind: "turn-failed"; readonly turnId?: string; readonly text: string }
  | { readonly kind: "turn-interrupted"; readonly turnId: string }
  | {
      readonly kind: "tool-start";
      readonly turnId: string;
      readonly tool: string;
      readonly summary?: string;
      readonly antId?: string;
      /** DDD17 E2：蚁归属标签（多蚁时显示 [蚁名]）。 */
      readonly antLabel?: string;
    }
  | {
      readonly kind: "tool-end";
      readonly turnId: string;
      readonly tool: string;
      readonly preview?: string;
      readonly isError?: boolean;
      readonly antId?: string;
      readonly antLabel?: string;
    }
  /** DDD11：会话恢复完成——TUI 清屏并回放 preview 尾部。 */
  | {
      readonly kind: "session-restored";
      readonly sessionId: string;
      readonly restored: number;
      readonly selection?: "live" | "cold" | "legacy";
      readonly preserveDraft?: true;
      readonly preview: { role: "user" | "assistant"; text: string }[];
    }
  /** DDD11：新会话已开启——TUI 清屏。 */
  | { readonly kind: "session-cleared"; readonly preserveDraft?: true }
  /** DDD17：上下文压缩完成——聊天流事件行（dim 分隔样式）。 */
  | {
      readonly kind: "compact-done";
      readonly beforeMessages?: number;
      readonly keptMessages?: number;
      readonly durationMs?: number;
      readonly summaryPreview?: string;
    }
  /** DDD18：厂商原生搜索——聊天流 🔍 事件行。 */
  | { readonly kind: "search-start"; readonly turnId: string; readonly query?: string }
  | {
      readonly kind: "search-complete";
      readonly turnId: string;
      readonly query?: string;
      readonly resultCount?: number;
      readonly searchStatus?: "ok" | "failed";
      readonly error?: string;
    };

/** useDaemon Hook（DDD08 §5.2 + DDD09 §5.1/§5.2）：连接+状态机+流式合并+审批。 */
export interface DaemonHook {
  /** Confirmed by this client's successful start/resume; attach alone supplies no root. */
  readonly workspaceRoot?: () => string | undefined;
  readonly modelSetup: ModelSetupTransport;
  readonly modelSelection: ModelSelectionTransport;
  readonly rules: Pick<CommandRuleClient, "list" | "revoke">;
  readonly computer: ReturnType<typeof useDaemonComputer>;
  readonly inputQueue: ReturnType<typeof useDaemonInputQueue>;
  readonly durableInputs: TuiQueueSubmissions;
  readonly closeInputs?: () => Promise<void>;
  /** Stop startup probes at the synchronous exit boundary. */
  readonly stopRuntime?: () => void;
  /** Current local input owners; absent only on hosts without a sender. */
  readonly hasVolatileInputs?: () => boolean;
  readonly state: SessionState;
  readonly approval: ApprovalRequest | undefined;
  /** Recheck the locally confirmed original approval against the current live owner. */
  readonly ownApprovalSettled: (approvalId: string) => boolean;
  readonly submit: (
    text: string,
    images?: readonly InputImage[],
    /** Known local queue handoff or correlated acceptance; never repeated on drain. */
    onAccepted?: () => void,
    intent?: "message" | "parallel",
    /** Actual queue handoff and original correlated receipt. */
    feedback?: (value: SubmissionFeedback) => void,
    /** Explicit literal references in original user order; host owns all reads. */
    files?: readonly SessionFileReference[],
    /** Host-bound ordinary initialization; shares the original submission UUID. */
    operation?: SessionInitOperation,
    delivery?: QueueDelivery,
    edit?: QueueEditSelection,
    reserved?: ReservedSubmission,
    /** Original draft ceiling; the daemon still applies the current live mode. */
    permissionCeiling?: QueuedInputBody["permissionCeiling"],
  ) => Promise<void>;
  readonly submitParallel: DaemonHook["submit"];
  readonly submitSkill: (
    text: string,
    images: Parameters<DaemonHook["submit"]>[1],
    feedback: (value: SubmissionFeedback) => void,
    delivery?: QueueDelivery,
    reserved?: ReservedSubmission,
  ) => Promise<void>;
  readonly skills: SkillTransport;
  readonly mcp: DaemonMcp;
  readonly scheduler: TaskQueryTransport;
  readonly respondApproval: (decision: ApprovalChoice) => void;
  /** Original ticket query; late/unknown results preserve their actual observation. */
  readonly showUsage: () => Promise<void>;
  readonly capacityCommand: (text: string) => Promise<void>;
  readonly workspaceDiff: WorkspaceDiffTransport;
  /** DDD13：手动压缩上下文。 */
  readonly compactNow: (instructions?: string) => Promise<void>;
  /** DDD13：上下文构成（undefined=会话不存在）。 */
  readonly contextBreakdown: () => Promise<
    | {
        systemEstimate: number;
        historyTokens: number;
        toolResults: number;
        clearedResults: number;
        usedTokens: number;
        contextWindow: number;
        ratio: number;
        source: "usage" | "estimate";
        compactCount: number;
      }
    | undefined
  >;
  /** DDD12：记忆命令面。 */
  readonly memorySave: (text: string, scope?: "project" | "user") => Promise<void>;
  readonly memorySet: (options: {
    write?: boolean;
    read?: boolean;
  }) => Promise<{ write: boolean; read: boolean }>;
  readonly memoryForget: (id: string) => Promise<boolean>;
  /** DDD23 D：MCP 服务器状态。 */
  readonly mcpStatus: () => Promise<
    | { name: string; transport: string; status: string; toolCount: number; error?: string }[]
    | undefined
  >;
  /** DDD22 D：技能列表/启停。 */
  readonly skillsList: (
    workspaceRoot: string,
  ) => Promise<
    { name: string; scope: string; description: string; enabled: boolean }[] | undefined
  >;
  readonly skillsToggle: (name: string, enabled: boolean) => Promise<boolean>;
  /** DDD20 A：中断当前轮（busy Esc）。 */
  readonly interruptTurn: () => Promise<void>;
  /** DDD20 D：给蚁发消息（/ant）。 */
  readonly antMessage: (
    antId: string,
    content: string,
  ) => Promise<{ ok: boolean; reason?: string; unconfirmed?: true } | undefined>;
  /** DDD19：记忆回滚（日志驱动恢复；manual 卡拒绝）。 */
  readonly memoryRollback: (
    cardId: string,
  ) => Promise<
    | { ok: boolean; action: "restored" | "removed"; restoredId?: string; reason?: string }
    | undefined
  >;
  /** DDD11：恢复会话（无 id=最近）。 */
  readonly resumeSession: (sessionId?: string) => Promise<boolean>;
  readonly newSession: () => Promise<void>;
  readonly listSessions: () => Promise<
    {
      id: string;
      messages: number;
      size: number;
      updatedAt: number;
      firstUserMessage?: string | undefined;
    }[]
  >;
  readonly history: HistoryTransport;
  readonly memory: MemoryTransport & MemoryUsageClient;
  readonly networkStatus: () => Promise<NetworkStatusResult>;
  readonly sandbox: SandboxClient;
  readonly fileSuggestions: MentionTransport;
  readonly setMode: (mode: string) => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly exitSession: () => Promise<void>;
  readonly noteKeystroke: () => void;
  /** DDD17：蚁群面板状态（完整快照+通知触发读取）。 */
  readonly swarm: SwarmPanelState;
  /** DDD17：手动刷新蚁群快照。 */
  readonly refreshSwarm: () => Promise<void>;
}

export interface WorkspaceBinding {
  readonly root: string;
  current(): boolean;
}
