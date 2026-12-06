import type { SessionEventWire } from "@codant/api/protocol";

/** DDD09 §5.1 状态行文案状态机（纯函数，可测；zcode 事件驱动模式）。 */
export function nextPhase(event: SessionEventWire): string | undefined {
  switch (event.type) {
    case "turn/started":
      return "蚁群工作中";
    case "model/started":
      return "模型步骤处理中…";
    case "model/reasoning-delta":
      return "正在思考…";
    case "model/text-delta":
      return "正在回复…";
    case "model/completed":
      return "蚁群工作中";
    case "tool/started":
      return `正在处理工具 ${event.tool ?? "未知"}${event.summary !== undefined ? ` ${event.summary}` : ""}`;
    case "tool/completed":
      return "蚁群工作中";
    /* DDD18 §8.3：联网搜索阶段（hosted 搜索进行中——仍属模型思考的一部分）。 */
    case "search/started":
      return `正在联网搜索${event.query !== undefined && event.query.length > 0 ? ` ${event.query}` : ""}…`;
    case "search/completed":
      return "蚁群工作中";
    case "turn/completed":
    case "turn/interrupted":
    case "turn/failed":
      return undefined;
    /* DDD17 §6.2：压缩暂停态（▶▶ 动画帧由渲染层驱动；这里出文案）。 */
    case "compact/started":
      return `正在压缩上下文… ${event.beforeMessages ?? "?"} 条 → 摘要${
        event.reason === "manual" ? "（手动）" : ""
      }`;
    case "microcompact/completed":
      return "蚁群工作中";
    case "compact/completed":
      return `已压缩 ${event.beforeMessages ?? "?"}→${event.keptMessages ?? "?"} 条`;
    case "compact/failed":
      return undefined;
  }
}

import type { SessionState } from "./connection.js";

export const INITIAL_STATE: SessionState = {
  status: "connecting",
  sessionId: undefined,
  model: undefined,
  permissionMode: "confirm",
  busy: false,
  phase: undefined,
  contextRatio: undefined,
  reconnectAttempt: 0,
  elapsedMs: 0,
  usageTotals: { input: 0, output: 0, turns: 0 },
};
