import type { ApprovalNotice } from "@codant/api/approval-notice-protocol";
import type { CommandRuleNotice } from "@codant/api/command-rule-protocol";

export interface JsonRpcResponse {
  readonly id?: string;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { code: number; message: string; data?: unknown };
}

/** DDD17：蚁群事件（wire——与 api swarm-hub 的 SwarmEvent 形状一致）。 */
export type SwarmEventWire =
  | {
      seq: number;
      type: "ant/spawned";
      antId: string;
      caste: string;
      depth: number;
      agentPath: string;
    }
  | { seq: number; type: "ant/status"; antId: string; status: string; detail?: string }
  | { seq: number; type: "ant/removed"; antId: string; reason?: string }
  | { seq: number; type: "task/status"; taskId: string; status: string; claimedBy?: string }
  | {
      seq: number;
      type: "pheromone/deposit";
      taskId: string;
      antId?: string;
      pheromoneType: string;
      amount: number;
      effective: number;
    };

export interface SwarmSnapshotWire {
  seq: number;
  ants: {
    id: string;
    caste: string;
    status: string;
    depth: number;
    agentPath: string;
    spawnedAt: number;
    lastActiveAt: number;
    detail?: string;
  }[];
  tasks: { id: string; title: string; status: string; claimedBy?: string }[];
  pheromones: { taskId: string; type: string; effective: number; count: number }[];
}
export interface SwarmSubscription {
  subscribed: boolean;
  fromSeq: number;
  replay: SwarmEventWire[] | null;
}

export interface BusEvent {
  readonly seq: number;
  readonly kind: string;
  readonly emittedAt: number;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly status?: string;
  readonly note?: string;
  readonly signalType?: string;
}

export interface ApprovalRequest {
  readonly approvalId: string;
  readonly tool: string;
  readonly path: string;
  readonly preview?: ApprovalNotice["preview"];
  /** Local display warning; never part of an approval decision sent to the daemon. */
  readonly localWarning?: string;
  readonly executionIdentity?: ApprovalNotice["executionIdentity"];
  /** Separate negotiated notice; never sent as an old approval decision. */
  readonly commandRule?: CommandRuleNotice;
}

export type ApprovalDecision = "approved" | "approved_for_session" | "denied" | "abort";

export interface SessionState {
  status: "connecting" | "connected" | "reconnecting" | "disconnected";
  sessionId: string | undefined;
  model: string | undefined;
  permissionMode: string;
  busy: boolean;
  /** DDD09 §5.1：忙碌阶段文案（状态行显示"正在思考/执行/回复…"）。 */
  phase: string | undefined;
  readonly capacityWaitUntil?: string | undefined;
  /** DDD13：上下文压力（0-1；≥0.7 状态行显示百分比）。 */
  contextRatio: number | undefined;
  reconnectAttempt: number;
  elapsedMs: number;
  /** DDD30 E：会话 token 累计（model/completed 求和；resume/new 后重置=自本次起算）。 */
  usageTotals: { input: number; output: number; turns: number };
}
