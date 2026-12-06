/**
 * 面板状态机（DDD31 B3）：extension host 侧单一事实源——webview 回收不丢。
 * 纯函数 reducer：事件序列→三视图状态（消息流/审批卡/蚁群表）。
 */

export interface PanelMessage {
  readonly role: "user" | "assistant" | "tool" | "system";
  readonly text: string;
  readonly at: number;
}

export interface ApprovalCard {
  readonly approvalId: string;
  readonly tool: string;
  readonly path: string;
  readonly at: number;
}

export interface AntRow {
  readonly id: string;
  readonly caste: string;
  readonly status: string;
  readonly detail: string;
}

export interface PanelState {
  readonly connected: boolean;
  readonly statusText: string;
  readonly sessionId: string | undefined;
  readonly busy: boolean;
  readonly phase: string | undefined;
  readonly mode: string;
  readonly messages: readonly PanelMessage[];
  readonly approval: ApprovalCard | undefined;
  readonly ants: readonly AntRow[];
  readonly pheromones: Readonly<Record<string, number>>;
}

export const INITIAL_PANEL_STATE: PanelState = {
  connected: false,
  statusText: "未连接",
  sessionId: undefined,
  busy: false,
  phase: undefined,
  mode: "confirm",
  messages: [],
  approval: undefined,
  ants: [],
  pheromones: {},
};

export type PanelAction =
  | {
      type: "bridge-status";
      status: "disconnected" | "connecting" | "connected" | "reconnecting";
      detail?: string;
    }
  | { type: "session-started"; sessionId: string }
  | { type: "send-user"; text: string }
  | { type: "reply"; text: string }
  | { type: "phase"; text: string | undefined }
  | { type: "mode"; mode: string }
  | { type: "session-event"; event: { type?: string; [key: string]: unknown } }
  | { type: "approval-request"; request: { approvalId: string; tool: string; path: string } }
  | { type: "approval-resolved" }
  | {
      type: "swarm-snapshot";
      ants: { id: string; caste: string; status: string; detail: string }[];
    }
  | { type: "error"; text: string };

const MAX_MESSAGES = 200;

export function panelReducer(state: PanelState, action: PanelAction): PanelState {
  const push = (message: PanelMessage): readonly PanelMessage[] =>
    [...state.messages, message].slice(-MAX_MESSAGES);
  switch (action.type) {
    case "bridge-status": {
      const connected = action.status === "connected";
      const text =
        action.status === "connected"
          ? "已连接 IDE 桥"
          : action.status === "connecting"
            ? "连接中…"
            : action.status === "reconnecting"
              ? `重连中${action.detail !== undefined ? `（${action.detail}）` : ""}`
              : "未连接——终端运行 codant serve --ide";
      return { ...state, connected, statusText: text };
    }
    case "session-started":
      return { ...state, sessionId: action.sessionId, messages: [] };
    case "send-user":
      return {
        ...state,
        busy: true,
        phase: "蚁群工作中",
        messages: push({ role: "user", text: action.text, at: Date.now() }),
      };
    case "reply":
      return {
        ...state,
        busy: false,
        phase: undefined,
        messages: push({ role: "assistant", text: action.text, at: Date.now() }),
      };
    case "phase":
      return { ...state, busy: action.text !== undefined, phase: action.text };
    case "mode":
      return { ...state, mode: action.mode };
    case "approval-request":
      return {
        ...state,
        approval: { ...action.request, at: Date.now() },
      };
    case "approval-resolved":
      return { ...state, approval: undefined };
    case "swarm-snapshot":
      return { ...state, ants: action.ants };
    case "error":
      return {
        ...state,
        busy: false,
        phase: undefined,
        messages: push({ role: "system", text: `⚠ ${action.text}`, at: Date.now() }),
      };
    case "session-event":
      return sessionEvent(state, action.event);
  }
}

function sessionEvent(
  state: PanelState,
  event: { type?: string; [key: string]: unknown },
): PanelState {
  const push = (message: PanelMessage): readonly PanelMessage[] =>
    [...state.messages, message].slice(-MAX_MESSAGES);
  switch (event.type) {
    case "turn/started":
      return { ...state, busy: true, phase: "蚁群工作中" };
    case "model/text-delta":
      return state; // 增量不进 reducer（webview 端拼接——终值以 turn/completed 为准）
    case "turn/completed": {
      const reply = typeof event.reply === "string" ? event.reply : undefined;
      return {
        ...state,
        busy: false,
        phase: undefined,
        ...(reply !== undefined
          ? { messages: push({ role: "assistant", text: reply, at: Date.now() }) }
          : {}),
      };
    }
    case "turn/interrupted":
      return {
        ...state,
        busy: false,
        phase: undefined,
        messages: push({ role: "system", text: "（本轮已中断）", at: Date.now() }),
      };
    case "turn/failed":
      return {
        ...state,
        busy: false,
        phase: undefined,
        messages: push({
          role: "system",
          text: `轮失败：${String(event.error ?? "未知")}`,
          at: Date.now(),
        }),
      };
    case "plan/updated": {
      const plan = Array.isArray(event.plan)
        ? (event.plan as { step: string; status: string }[])
        : [];
      const marks: Record<string, string> = { pending: "☐", in_progress: "◐", completed: "☑" };
      const body = plan.map((i) => `${marks[i.status] ?? "☐"} ${i.step}`).join("\n");
      return {
        ...state,
        messages: push({ role: "system", text: `🗒 计划\n${body}`, at: Date.now() }),
      };
    }
    case "tool/started": {
      if (!state.busy) return state;
      const tool = typeof event.tool === "string" ? event.tool.trim() : "";
      return { ...state, phase: `正在处理工具 ${tool || "未知"}` };
    }
    case "tool/completed":
      return state.busy ? { ...state, phase: "蚁群工作中" } : state;
    default:
      return state;
  }
}
