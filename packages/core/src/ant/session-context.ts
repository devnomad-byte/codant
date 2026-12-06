import { estimateMessage } from "../context/estimate.js";
import type { NeutralMessage } from "../model/types.js";
import { contextPressure } from "./context-budget.js";
import type { SessionEntry } from "./session-types.js";

/** Window selection is separate from the original usage baseline and history. */
export function measureSessionContext(
  entry: SessionEntry,
  contextWindow: number,
  compactCount: number,
): {
  systemEstimate: number;
  historyTokens: number;
  toolResults: number;
  compactCount: number;
  clearedResults: number;
  usedTokens: number;
  contextWindow: number;
  ratio: number;
  source: "usage" | "estimate";
} {
  const history = entry.session.history;
  let toolResults = 0;
  let clearedResults = 0;
  let historyTokens = 0;
  for (const message of history) {
    historyTokens += estimateMessage(message);
    if (message.role === "tool") {
      toolResults += estimateMessage(message);
      if (message.content.includes("已清理")) clearedResults += 1;
    }
  }
  const lastUsage = entry.session.lastUsage;
  const pressure = contextPressure({
    ...(lastUsage !== undefined
      ? { lastUsage: { inputTokens: lastUsage.inputTokens, outputTokens: lastUsage.outputTokens } }
      : {}),
    lastUsageMessageCount: entry.session.lastUsageMessageCount,
    messages: history,
    contextWindow,
    estimator: (message) => estimateMessage(message as NeutralMessage),
  });
  return {
    systemEstimate: Math.max(0, pressure.usedTokens - historyTokens),
    historyTokens,
    toolResults,
    clearedResults,
    usedTokens: pressure.usedTokens,
    contextWindow,
    ratio: Math.round(pressure.ratio * 100) / 100,
    source: pressure.source,
    compactCount,
  };
}
