import type { SandboxDiagnostics } from "./sandbox-diagnostics.js";
import type { RuntimeLogs } from "./runtime-logs.js";
import type { ModelClient } from "@codant/core/model";
import type { ModelSetupOwner } from "./model-setup-owner.js";
import type { ModelCapacityOperations } from "./model-capacity-operations.js";
import type { HookDiagnostic } from "@codant/core/hooks";
import type { QueenAnt, SessionEvent, SessionManager, PermissionMode } from "@codant/core/ant";
import type { McpManager } from "@codant/core/mcp";
import type { PheromoneBus } from "@codant/core/bus";
import type { MemoryStore } from "@codant/core/memory";
import type { NetworkAccess } from "@codant/core/sandbox";
import type { NetworkDecisionLog } from "./network-log.js";
import type { SessionEventRouter } from "./session-events.js";
import type { SwarmHub } from "./swarm-hub.js";
import type { ScoutApprovals } from "./scout-approvals.js";
import type { HuntArtifactInventory } from "./hunt-artifact-inventory.js";
import type { TaskQuery } from "./task-query.js";
import type { ScoutSkills } from "./scout-skills.js";
import type { ExecRuntime } from "./exec-runtime.js";
import type { ExecTransferPool } from "./exec-transfer.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import type { SessionQueueCoordinator } from "./session-queue-coordinator.js";
import type { DesktopRuntime } from "./desktop-runtime.js";

import type { HuntSubmitParams } from "./hunt-protocol.js";

export interface TaskExecutor {
  readonly supportsPermissionCeiling?: boolean;
  /** Exact 0.12 admission; absent means the four hunt-plan fields are unsupported. */
  submitHunt?(
    input: HuntSubmitParams,
    permissionCeiling?: PermissionMode,
  ): Promise<{ taskId: string; rootTaskId: string }>;
  submit(input: {
    title: string;
    acceptance?: string;
    cwd?: string;
  }): Promise<{ taskId: string; rootTaskId: string }>;
}

export interface SwarmDeps {
  readonly sandboxDiagnostics?: SandboxDiagnostics;
  readonly logs?: RuntimeLogs;
  /** Same default-daemon durable input owner, never constructed by an individual connection. */
  readonly inputQueue?: SessionQueueRuntime;
  readonly inputCoordinator?: SessionQueueCoordinator;
  readonly bus: PheromoneBus;
  readonly onFatal?: (error: Error) => void;
  readonly taskExecutor?: TaskExecutor;
  readonly taskQueries?: TaskQuery;
  /** Same default-host startup inventory; query and publisher do not create another owner. */
  readonly artifactInventory?: HuntArtifactInventory;
  readonly execRuntime?: ExecRuntime;
  readonly execTransfers?: ExecTransferPool;
  readonly modelClient: ModelClient;
  readonly modelSetup?: ModelSetupOwner;
  readonly capacityOperations?: ModelCapacityOperations;
  readonly scoutRuntime?: ScoutRuntimeLike;
  /** DDD09：会话事件路由（session/start 绑定本连接，close 解绑）。 */
  readonly sessionEvents?: SessionEventRouter;
  /** DDD17：蚁群事件出口（swarm/snapshot + swarm/subscribe）。 */
  readonly swarmHub?: SwarmHub;
  /** DDD20 B：常驻蚁后（中断/发消息/收割）。 */
  readonly queen?: QueenAnt;
  /** DDD23：MCP 管理器（状态面）。 */
  readonly mcpManager?: McpManager;
  /** The exact trusted daemon network owner, including off/full identities. */
  readonly network?: NetworkAccess;
  readonly networkLog?: NetworkDecisionLog;
  /** DDD27：沙箱网络代理。 */
  readonly httpProxy?: { close(): void; drain(): Promise<void> };
}

export interface ScoutRuntimeLike {
  readonly desktop?: DesktopRuntime;
  observeHookDiagnostics?(observer: (value: HookDiagnostic) => void): () => void;
  snapshotHookDiagnostics?(): readonly HookDiagnostic[];
  /** DDD22: daemon-owned skills, independent of the session registry. */
  listSkillsView?: ScoutSkills["listSkillsView"];
  catalogSkills?: ScoutSkills["catalogSkills"];
  setSkill?: ScoutSkills["setSkill"];
  readonly approvals?: ScoutApprovals;
  stop?(): void;
  drain?(): Promise<void>;
  hasActiveWork?(): boolean;
  readonly sessions: {
    queryModelSelection?: SessionManager["queryModelSelection"];
    selectModel?: SessionManager["selectModel"];
    readModelTarget?: SessionManager["readModelTarget"];
    readContextBreakdown?: SessionManager["readContextBreakdown"];
    inputSource?: SessionManager["inputSource"];
    activity?: SessionManager["activity"];
    permissionSnapshot?: SessionManager["permissionSnapshot"];
    guidanceStatus?(sessionId: string): { guidanceOpen: boolean; reason?: string };
    /** Read-only history is advertised only when all four owned production operations exist. */
    readonly supportsFileInput?: SessionManager["supportsFileInput"];
    readonly supportsInit?: SessionManager["supportsInit"];
    readonly supportsPermissionCeiling?: boolean;
    readonly workspaceDiffSupported?: SessionManager["workspaceDiffSupported"];
    workspaceDiff?: SessionManager["workspaceDiff"];
    releaseWorkspaceDiff?: SessionManager["releaseWorkspaceDiff"];
    fileSuggestions?: SessionManager["fileSuggestions"];
    releaseFileSuggestions?: SessionManager["releaseFileSuggestions"];
    historyCatalog?: SessionManager["historyCatalog"];
    openHistory?: SessionManager["openHistory"];
    readHistory?: SessionManager["readHistory"];
    readHistoryImage?: SessionManager["readHistoryImage"];
    closeHistory?: SessionManager["closeHistory"];
    status?(sessionId: string): {
      sessionId: string;
      busy: boolean;
      permissionMode: "plan" | "confirm" | "auto" | "full";
    };
    observe?(sessionId: string, onChange: () => void): () => void;
    start(
      workspaceRoot: string,
      initialMode?: Parameters<SessionManager["start"]>[1],
    ): Promise<{ id: string }>;
    send(sessionId: string, text: string, ...rest: unknown[]): Promise<string>;
    sendSubmission?: SessionManager["sendSubmission"];
    /** DDD20 A：中断当前轮。 */
    interrupt?(sessionId: string): Promise<{ ok: boolean; status?: string; reason?: string }>;
    refresh(sessionId: string): Promise<boolean> | boolean;
    exit(sessionId: string): Promise<void>;
    resume(
      sessionId: string | undefined,
      workspaceRoot: string,
      coldMode?: Parameters<SessionManager["resume"]>[2],
    ): Promise<{ id: string; history: { role: string; content: unknown }[] }>;
    /** Explicit opt-in; older runtime implementations need not supply it. */
    resumeSelection?(
      sessionId: string | undefined,
      workspaceRoot: string,
      coldMode?: Parameters<SessionManager["resume"]>[2],
    ): Promise<{
      readonly session: Awaited<ReturnType<SessionManager["resume"]>>;
      readonly selection: "live" | "cold";
      readonly assertCurrent: () => void;
      readonly previewHistory: () => ReadonlyArray<
        Awaited<ReturnType<SessionManager["resume"]>>["history"][number]
      >;
    }>;
    prepareSelectionExit?(sessionId: string): () => void;
    listSaved(): Promise<
      {
        id: string;
        messages: number;
        size: number;
        updatedAt: number;
        firstUserMessage?: string;
      }[]
    >;
    /** DDD10 空闲自退：进行中的轮次数。 */
    readonly activeTurns?: number;
    list?(): { taskId?: string }[];
    contextBreakdown?(sessionId: string):
      | {
          systemEstimate: number;
          historyTokens: number;
          toolResults: number;
          clearedResults: number;
          usedTokens: number;
          contextWindow: number;
          ratio: number;
          source: "usage" | "estimate";
        }
      | undefined;
    compact(
      sessionId: string,
      instructions?: string,
      options?: { manual?: boolean; permissionCeiling?: PermissionMode },
    ): Promise<{ compacted: boolean; warning?: string }>;
    get?(sessionId: string):
      | {
          readonly compactionPostNotice?: SessionEvent;
          session: {
            readonly taskId?: string;
            workspaceRoot: string;
            history: { role: string }[];
            lastUsage:
              { inputTokens: number; outputTokens: number; contextWindow: number } | undefined;
            lastUsageMessageCount: number;
          };
        }
      | undefined;
  };
  runHunt(taskId: string, workspaceRoot: string): void;
  /** DDD29 C1：取消围猎（冻结→撤权→收束等待→bus.cancel 子树→worktree 清理）。 */
  cancelHunt?(taskId: string, reason: string): Promise<{ ok: boolean; converged: boolean }>;
  /** DDD12：记忆存储（daemon 注入时可用）。 */
  readonly memory: MemoryStore | undefined;
  setMemoryEnabled?(write?: boolean, read?: boolean): Promise<void>;
  /** DDD12：退出后的持久受理；不等待模型整理完成。 */
  scheduleConsolidation?(sessionId: string, workspaceRoot: string): Promise<void>;
  setPermissionMode?(mode: string, sessionId?: string): void;
  /** DDD08 U10：会话退出时结算未决审批。 */
  settlePendingApprovals?(): number;
}
