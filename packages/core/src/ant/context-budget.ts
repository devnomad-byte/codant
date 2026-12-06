/**
 * 上下文计量与输出治理（DDD13 §3.1/§3.2）：阈值常量 + 双轨压力纯函数 + 工具结果中间裁剪。
 * 全部纯函数（可测）；设计出处见 DDD §10（codex 双 scope/kimi 0.85/zcode 0.75·256）。
 */

/** 自动压缩触发线（kimi triggerRatio 同款）。 */
export const COMPACT_THRESHOLD_RATIO = 0.85;
/** microcompact 预防性清理触发线（zcode TokenPressure 语义）。 */
export const MICROCOMPACT_RATIO = 0.75;
/** microcompact 保留最近助手轮数（zcode DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS）。 */
export const MICRO_KEEP_RECENT_ROUNDS = 5;
/** microcompact 预计节省不足此值则放弃（zcode 同款）。 */
export const MICRO_MIN_SAVING_TOKENS = 256;
/** compact 摘要请求重试上限（kimi maxShrinkAttempts / zcode AUTO_COMPACT_MAX_ATTEMPTS）。 */
export const COMPACT_MAX_ATTEMPTS = 3;
/** compact 保留尾部预算（token，从最新 user 消息往回收）。 */
export const COMPACT_TAIL_KEEP_TOKENS = 8_000;
/** 工具结果超过此字符数触发中间裁剪（dsh 头尾裁剪同款量级）。 */
export const TOOL_RESULT_LIMIT = 8_192;
export const TOOL_RESULT_HEAD = 4_096;
export const TOOL_RESULT_TAIL = 1_024;
/** microcompact 清理的 tool content 最小长度（更短的不值得清）。 */
export const MICRO_CLEAR_MIN_CHARS = 200;

/** 上下文压力（双轨合成：usage 基线 + 增量估算）。 */
export interface ContextPressure {
  readonly usedTokens: number;
  readonly contextWindow: number;
  readonly ratio: number;
  readonly source: "usage" | "estimate";
}

export interface PressureInput {
  /** 最近一次模型 usage（无=尚未调用过模型）。 */
  readonly lastUsage?: { readonly inputTokens: number; readonly outputTokens: number };
  /** usage 采样时的消息数；-1 表示历史已改变，旧基线无效。 */
  readonly lastUsageMessageCount: number;
  readonly messages: readonly { readonly role: string }[];
  readonly contextWindow: number;
  /** 消息 token 估算器（默认 estimateTokens）。 */
  readonly estimator?: (message: { readonly role: string }) => number;
}

export function contextPressure(input: PressureInput): ContextPressure {
  const estimator = input.estimator ?? defaultEstimate;
  const window = Math.max(1, input.contextWindow);
  if (
    input.lastUsage !== undefined &&
    Number.isInteger(input.lastUsageMessageCount) &&
    input.lastUsageMessageCount >= 0 &&
    input.lastUsageMessageCount <= input.messages.length
  ) {
    const baseline = input.lastUsage.inputTokens + input.lastUsage.outputTokens;
    let extra = 0;
    for (let i = input.lastUsageMessageCount; i < input.messages.length; i += 1) {
      const message = input.messages[i];
      if (message !== undefined) extra += estimator(message);
    }
    const used = baseline + extra;
    return { usedTokens: used, contextWindow: window, ratio: used / window, source: "usage" };
  }
  let total = 2_000; // system 段余量（五段组装的实际 system 未入 messages）
  for (const message of input.messages) total += estimator(message);
  return { usedTokens: total, contextWindow: window, ratio: total / window, source: "estimate" };
}

function defaultEstimate(message: { readonly role: string }): number {
  return Math.ceil(JSON.stringify(message).length / 4);
}

const PRUNE_MARKER = "[…中间已裁剪";

/** 工具结果中间裁剪：>LIMIT → 头 HEAD+标记+尾 TAIL；结果长度保证幂等，不信任正文标记。 */
export function pruneToolResult(output: string): string {
  if (output.length <= TOOL_RESULT_LIMIT) return output;
  const dropped = output.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL;
  const head = output.slice(0, TOOL_RESULT_HEAD);
  const tail = output.slice(output.length - TOOL_RESULT_TAIL);
  return `${head}\n\n${PRUNE_MARKER} ${dropped} 字符；请核对已有结果，勿为恢复被裁内容重复执行有副作用操作]\n\n${tail}`;
}

/** 是否为 microcompact 清理占位（幂等识别）。 */
export function isClearedResult(content: string): boolean {
  return content.startsWith("[旧工具输出已清理");
}

/** 生成 microcompact 清理占位。 */
export function clearedResultPlaceholder(originalChars: number): string {
  return `[旧工具输出已清理（原 ${originalChars} 字符）；请核对已有结果，勿为恢复被清内容重复执行有副作用操作]`;
}
