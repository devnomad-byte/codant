/**
 * microcompact（DDD13 §3.3，zcode 模式裁剪版）：免 LLM 清旧工具输出。
 * 只换 tool 消息 content 为占位——消息本体与调用/结果配对结构不动，配对完整性天然保持。
 */
import type { NeutralMessage } from "../model/types.js";
import { stripSearchCalls } from "../model/types.js";
import { estimateMessage } from "../context/estimate.js";
import { projectPostToolResult } from "../context/history-view.js";
import {
  clearedResultPlaceholder,
  MICRO_CLEAR_MIN_CHARS,
  MICRO_KEEP_RECENT_ROUNDS,
  MICRO_MIN_SAVING_TOKENS,
  MICROCOMPACT_RATIO,
} from "./context-budget.js";

export interface MicrocompactResult {
  readonly history: NeutralMessage[];
  readonly clearedResults: number;
  readonly savedEstimateTokens: number;
}

/**
 * 按 assistant 轮次分组（assistant 消息开启一轮，其后的 tool 消息属该轮）；
 * 保留最近 keepRounds 轮，更早轮次中的 tool content 超 MICRO_CLEAR_MIN_CHARS
 * 者替换为清理占位。error 结果与已清理占位豁免；预计节省不足则整体放弃（返回 undefined）。
 */
export function microcompact(
  history: readonly NeutralMessage[],
  ratio: number,
  keepRounds = MICRO_KEEP_RECENT_ROUNDS,
): MicrocompactResult | undefined {
  if (ratio < MICROCOMPACT_RATIO) return undefined;
  // 计算每个消息所属的轮次号（assistant=新轮开启）
  const rounds: number[] = [];
  let current = -1;
  for (const message of history) {
    if (message.role === "assistant") current += 1;
    rounds.push(current);
  }
  const totalRounds = current + 1;
  if (totalRounds <= keepRounds) return undefined;
  const protectFrom = totalRounds - keepRounds; // 该轮号及之后保留

  let cleared = 0;
  const next: NeutralMessage[] = history.map((message, index) => {
    if (message.role === "assistant") {
      // DDD18 §7：旧轮次的搜索调用记录随微压缩脱壳（保留正文；临时载荷不越压缩边界）
      const round = rounds[index] ?? -1;
      if (
        round >= 0 &&
        round < protectFrom &&
        (message.searchCalls !== undefined || message.nativeSearch !== undefined)
      ) {
        return stripSearchCalls(message);
      }
      return message;
    }
    if (message.role !== "tool") return message;
    const round = rounds[index] ?? -1;
    if (round >= protectFrom) return message;
    const content = message.content;
    if (content.length < MICRO_CLEAR_MIN_CHARS) return message;
    // error 结果豁免（zcode 同款：失败信息是诊断线索）
    if (content.startsWith("错误") || content.includes("internal error")) return message;
    cleared += 1;
    return projectPostToolResult(message, {
      ...message,
      content: clearedResultPlaceholder(content.length),
    });
  });

  const savedEstimateTokens =
    history.reduce((total, message) => total + estimateMessage(message), 0) -
    next.reduce((total, message) => total + estimateMessage(message), 0);
  if (cleared === 0 || savedEstimateTokens < MICRO_MIN_SAVING_TOKENS) return undefined;
  return { history: next, clearedResults: cleared, savedEstimateTokens };
}
