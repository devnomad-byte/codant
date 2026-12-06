/**
 * 压缩管线增强（DDD14 §2.3/§2.9-§2.13）：
 * G1 token 精确裁剪 / G2 64K 保留预算 / G3 策略分流 / G4 hooks / G5 checkpoint
 * G7 触发分类+mid-turn / G8 零摘要重置 / G9 状态重构 / G10 缓存纪律
 */
import type { NeutralMessage } from "../model/types.js";
import { ConfigError } from "../model/types.js";
import type { ModelClient } from "../model/client.js";
import { estimateMessage, estimateText, withinItemLimit } from "../context/estimate.js";
import { projectUserFileMessage } from "../context/user-file-view.js";
import { compactFileReminder } from "../context/compact-reminder.js";
import { normalizeHistory } from "../context/history-view.js";
import { hasAntMailData } from "../context/ant-mail-context.js";
import { envelope, estimateHistoryTokens, toModelMessages } from "./history-manager.js";
import type { HistoryEnvelope } from "./history-manager.js";
import type { RetainedContext } from "./retained-context.js";
import { readTurnInterruption } from "../context/turn-interruption.js";

// ── G7 触发分类+相位 ──
export type CompactionReason =
  "user-requested" | "context-limit" | "model-switch" | "low-value-reset";

export type CompactionPhase = "pre-turn" | "mid-turn" | "post-turn";

// ── G2 保留预算（codex RETAINED_MESSAGE_TOKEN_BUDGET=64K）──
export const RETAINED_MESSAGE_BUDGET = 64_000;
export const MAX_RETAINED_SINGLE = 10_000;

// ── G1 token 精确工具输出裁剪（替代字符近似）──
export function pruneToolResultTokens(output: string, maxTokens: number): string {
  // 1.2x 序列化余量（codex output-truncation 同款——JSON 逃逸+结构开销）
  const effectiveBudget = Math.floor(maxTokens / 1.2);
  const estimated = Math.ceil(output.length / 4);
  if (estimated <= effectiveBudget) return output;
  // 已裁过的跳过
  if (output.includes("[…中间已裁剪")) return output;
  // 按字符换算 token 预算（4 chars ≈ 1 token）
  const headChars = Math.floor(effectiveBudget * 4 * 0.6);
  const tailChars = Math.floor(effectiveBudget * 4 * 0.15);
  const dropped = output.length - headChars - tailChars;
  return (
    output.slice(0, headChars) +
    `\n\n[…中间已裁剪 ~${Math.ceil(dropped / 4)} token，完整内容可重新执行工具获取…]\n\n` +
    output.slice(output.length - tailChars)
  );
}

// ── G2 保留原始完整批；最新user锚完整预留，绝不生成持久化占位 ──
export function buildRetainedTail64K(
  history: readonly HistoryEnvelope[],
  tokenBudget = RETAINED_MESSAGE_BUDGET,
): HistoryEnvelope[] {
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0)
    throw new ConfigError("压缩尾部预算无效，原始历史仍保留");
  tokenBudget = Math.min(tokenBudget, RETAINED_MESSAGE_BUDGET);
  const batches: { items: HistoryEnvelope[]; cost: number; oversized: boolean }[] = [];
  for (const batch of normalizeHistory(history.map((item) => item.message))) {
    if (batch.repaired > 0) continue;
    let cursor = batch.sourceIndex;
    const items: HistoryEnvelope[] = [];
    for (const message of batch.messages) {
      while (cursor < history.length && history[cursor]?.message !== message) cursor += 1;
      const original = history[cursor++];
      if (original === undefined) throw new ConfigError("压缩尾部来源不完整，未压缩");
      items.push(original);
    }
    const hooks = new Set(batch.hookIndices ?? []);
    const retained = items.filter((_, index) => !hooks.has(index));
    if (
      retained.some(
        (item) =>
          ((item.message.role === "system" || item.source === "system") &&
            readTurnInterruption(item.message) === undefined) ||
          item.source === "retained-injection" ||
          item.source === "model-repair" ||
          item.source === "compaction-summary",
      )
    )
      continue;
    const costs = retained.map((item) => {
      const message =
        item.message.role === "user" && item.message.files !== undefined
          ? projectUserFileMessage(
              item.message,
              (candidate) =>
                withinItemLimit(candidate) && estimateMessage(candidate) <= MAX_RETAINED_SINGLE,
            )
          : item.message;
      return message === undefined ? Number.POSITIVE_INFINITY : estimateMessage(message);
    });
    batches.push({
      items: retained, // The saved view retains full original facts; only model projection costs are bounded.
      cost: costs.reduce((total, cost) => total + cost, 0),
      oversized: costs.some((cost) => cost > MAX_RETAINED_SINGLE),
    });
  }
  const anchor = batches.findLastIndex((batch) => {
    const message = batch.items[0]?.message;
    return message?.role === "user" && !hasAntMailData(message);
  });
  const latest = batches[anchor];
  if (latest !== undefined && (latest.oversized || latest.cost > tokenBudget))
    throw new ConfigError("最新用户消息超保留预算，未压缩；原始历史仍保留");
  const selected = new Set<number>();
  let used = latest?.cost ?? 0;
  if (latest !== undefined) selected.add(anchor);
  const interruptionIndex = batches.findLastIndex((batch) =>
    batch.items.some((item) => readTurnInterruption(item.message) !== undefined),
  );
  const interruption = batches[interruptionIndex];
  if (interruption !== undefined && interruptionIndex !== anchor) {
    if (interruption.oversized || used + interruption.cost > tokenBudget)
      throw new ConfigError("中断事实与最新用户消息无法完整适配保留预算，原始历史仍保留");
    selected.add(interruptionIndex);
    used += interruption.cost;
  }
  for (let index = batches.length - 1; index >= 0; index -= 1) {
    const batch = batches[index];
    if (
      batch === undefined ||
      index === anchor ||
      index === interruptionIndex ||
      batch.oversized ||
      used + batch.cost > tokenBudget
    )
      continue;
    selected.add(index);
    used += batch.cost;
  }
  return batches.flatMap((batch, index) => (selected.has(index) ? batch.items : []));
}

// ── G3 策略接口 ──
export interface CompactStrategy {
  readonly name: string;
  compact(history: readonly HistoryEnvelope[], instructions?: string): Promise<{ summary: string }>;
}

/** 本地 LLM 摘要策略（DDD-13 runCompact 的策略化重构）。 */
export class LocalLlmCompactStrategy implements CompactStrategy {
  readonly name = "local-llm";
  readonly #modelClient: ModelClient;

  constructor(modelClient: ModelClient) {
    this.#modelClient = modelClient;
  }

  async compact(
    history: readonly HistoryEnvelope[],
    instructions?: string,
  ): Promise<{ summary: string }> {
    const bound = await this.#modelClient.bind(undefined, undefined, { purpose: "compaction" });
    const adapter = this.#modelClient.adapterFor(bound);
    const messages = toModelMessages(history);
    const transcript = messages
      .map((m) => `[${m.role}] ${typeof m.content === "string" ? m.content.slice(0, 1_500) : ""}`)
      .join("\n")
      .slice(0, 100_000);
    const result = await adapter.complete(bound, {
      messages: [
        { role: "system", content: SUMMARIZE_PROMPT_V2 },
        {
          role: "user",
          content:
            `会话历史（交接用）：\n${transcript}` +
            (instructions !== undefined && instructions.length > 0
              ? `\n\n用户特别要求保留：${instructions}`
              : ""),
        },
      ],
      tools: [],
    });
    return { summary: result.text.trim() };
  }
}

/** 远端压缩策略占位（多 provider 战略放弃，接口预留）。 */
export class RemoteCompactStrategy implements CompactStrategy {
  readonly name = "remote";
  async compact(): Promise<{ summary: string }> {
    throw new Error("远端压缩未实现——多 provider 路线预留接口");
  }
}

const SUMMARIZE_PROMPT_V2 = `你是刚接手这只码蚁工作的下一只码蚁。前任把目前的进展整理成交接摘要给你。
必须包含五节（没有的写"无"）：
## 任务意图
## 生效约束
## 已完成（精确的命令、文件路径、成败、关键返回值——丢中间尝试）
## 未知与风险
## 下一步计划（此刻应执行的确切下一步、可预见的坑）
纪律：≤1200 字；引用原文关键短语防漂移；不抄工具输出原文（给路径与结论）。`;

// ── G8 零摘要重置 ──
export function shouldZeroReset(history: readonly HistoryEnvelope[]): boolean {
  const model = toModelMessages(history);
  const userTurns = model.filter((m) => m.role === "user").length;
  const hasTools = model.some((m) => m.role === "tool");
  return userTurns < 5 && !hasTools;
}

// ── G9 压缩后状态重构（重读 ≤5 文件 50K 预算）──
export const POST_COMPACT_MAX_FILES = 5;
export const POST_COMPACT_BUDGET_TOKENS = 50_000;
export const POST_COMPACT_SINGLE_FILE_TOKENS = 5_000;

export interface RecentFileRef {
  readonly path: string;
  readonly tokens: number;
}

/** 从历史中提取最近读取/编辑的文件路径（≤5 个）。 */
export function extractRecentFiles(history: readonly HistoryEnvelope[]): RecentFileRef[] {
  const seen = new Map<string, number>(); // path → lastUsedIndex
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i];
    if (item === undefined || item.message.role !== "assistant") continue;
    if (!("toolCalls" in item.message)) continue;
    const calls = (item.message as { toolCalls?: { name: string; arguments: string }[] }).toolCalls;
    if (calls === undefined) continue;
    for (const call of calls) {
      if (call.name === "read_file" || call.name === "edit_file" || call.name === "write_file") {
        try {
          const args = JSON.parse(call.arguments) as { path?: string };
          if (typeof args.path === "string" && !seen.has(args.path)) {
            seen.set(args.path, i);
          }
        } catch {
          // 损坏参数跳过
        }
      }
    }
  }
  return [...seen.entries()]
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .slice(0, POST_COMPACT_MAX_FILES)
    .map(([path]) => ({ path, tokens: 0 }));
}

/** 生成压缩后重注入的文件引用消息（≤5K/文件，超限降为路径引用）。 */
export function buildPostCompactReminders(
  files: readonly RecentFileRef[],
  fileContents: ReadonlyMap<string, string>,
  unavailable: ReadonlyMap<string, string> = new Map(),
  budgetTokens = POST_COMPACT_BUDGET_TOKENS,
): NeutralMessage[] {
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens < 0)
    throw new ConfigError("压缩文件提醒预算无效");
  budgetTokens = Math.min(budgetTokens, POST_COMPACT_BUDGET_TOKENS);
  const messages: NeutralMessage[] = [];
  const seen = new Set<string>();
  let used = 0;
  for (const file of files) {
    if (seen.has(file.path)) continue;
    if (seen.size >= POST_COMPACT_MAX_FILES) break;
    seen.add(file.path);
    const content = fileContents.get(file.path);
    const reason = unavailable.get(file.path) ?? "本次未取得可确认的 read_file 结果";
    let message = compactFileReminder({
      path: file.path,
      ...(content !== undefined && estimateText(content) <= POST_COMPACT_SINGLE_FILE_TOKENS
        ? { output: content }
        : { reason: content === undefined ? reason.slice(0, 500) : "本次读取结果超过单文件预算" }),
    });
    let tokens = estimateMessage(message);
    if (tokens > POST_COMPACT_SINGLE_FILE_TOKENS || used + tokens > budgetTokens) {
      message = compactFileReminder({
        path: file.path,
        reason: "含路径及包装的读取结果超过提醒预算",
      });
      tokens = estimateMessage(message);
    }
    if (tokens > POST_COMPACT_SINGLE_FILE_TOKENS || used + tokens > budgetTokens) break;
    messages.push(message);
    used += tokens;
  }
  return messages;
}

// ── G4 压缩 hooks ──
export interface CompactHook {
  onPreCompact(input: {
    sessionId: string;
    trigger: CompactionReason;
    phase: CompactionPhase;
    messageCount: number;
    tokenEstimate: number;
  }): Promise<void>;
  onPostCompact(input: {
    sessionId: string;
    trigger: CompactionReason;
    summaryTokens: number;
    originalTokens: number;
    compactedTokens: number;
    durationMs: number;
    modelUsed: string;
  }): Promise<void>;
}

// ── G10 缓存纪律（记档性接口——不破前缀的结构保障）──
export const CACHE_DISCIPLINE = {
  prefixStable: true,
  systemRebuiltEachTurn: true,
  historyOnlyCompacted: true,
  injectionAppendOnly: true,
  note: "system/记忆段每轮原样重建（前缀稳定）；压缩只动历史区；system-reminder 追加式注入尾部。",
} as const;

// ── G5 压缩执行器（整合所有 G 件）──
export interface CompactExecutorDeps {
  readonly strategy: CompactStrategy;
  readonly retainedContext: RetainedContext;
  readonly hooks: readonly CompactHook[];
  readonly assertCurrent?: () => void;
}

/** One current request's private preparation; never retain its callback across turns. */
export interface CompactBudget {
  readonly historyBudget: number;
  readonly assertCompactedView?: (
    history: readonly NeutralMessage[],
    required: readonly NeutralMessage[],
  ) => void;
}

export async function executeCompact(
  deps: CompactExecutorDeps,
  input: {
    sessionId: string;
    history: readonly HistoryEnvelope[];
    trigger: CompactionReason;
    phase: CompactionPhase;
    instructions?: string;
    historyBudget?: number;
  },
): Promise<{
  newHistory: HistoryEnvelope[];
  /** 原始摘要文本（无标记包装——DDD19 持久化用它追加 compacted 记录）。 */
  summary: string;
  originalTokens: number;
  compactedTokens: number;
  summaryTokens: number;
  /** The original latest user is charged by the final request's task segment. */
  protectedUserTokens: number;
  omittedRetainedEvidence?: number;
}> {
  if (
    input.historyBudget !== undefined &&
    (!Number.isSafeInteger(input.historyBudget) || input.historyBudget <= 0)
  )
    throw new ConfigError("当前请求历史预算无效，原始历史仍保留");
  const originalTokens = estimateHistoryTokens(input.history);
  // G4 pre hooks
  for (const hook of deps.hooks) {
    deps.assertCurrent?.();
    await hook.onPreCompact({
      sessionId: input.sessionId,
      trigger: input.trigger,
      phase: input.phase,
      messageCount: input.history.length,
      tokenEstimate: originalTokens,
    });
    deps.assertCurrent?.();
  }
  deps.assertCurrent?.();

  // Validate the original tail before spending a model request. Short history is not valueless.
  let retainedTail = buildRetainedTail64K(input.history);
  // Restored host evidence stays evidence; never reconstruct facts or authorization from its text.
  const evidence = new Map<string, { item: HistoryEnvelope; bytes: number }>();
  let evidenceBytes = 0;
  const retain = (item: HistoryEnvelope, current: boolean): void => {
    if (item.message.role !== "system")
      throw new ConfigError("宿主保留证据来源不符，未压缩；原始历史仍保留");
    const content = item.message.content;
    const previous = evidence.get(content);
    if (previous !== undefined) {
      if (current) {
        evidence.delete(content);
        evidence.set(content, previous);
      }
      return;
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (
      estimateMessage(item.message) > MAX_RETAINED_SINGLE ||
      (!current && (evidence.size >= 8 || evidenceBytes + bytes > 65_536))
    )
      throw new ConfigError("宿主保留证据超预算，未压缩；原始历史仍保留");
    evidence.set(content, { item, bytes });
    evidenceBytes += bytes;
  };
  for (const item of input.history) {
    if (item.source === "retained-injection") retain(item, false);
  }
  for (const message of deps.retainedContext.toInjectionMessages("per-fact")) {
    retain(envelope(message, "retained-injection"), true);
  }
  const orderedEvidence = [...evidence.values()];
  let omittedRetainedEvidence = 0;
  for (const oldest of orderedEvidence) {
    if (orderedEvidence.length - omittedRetainedEvidence <= 8 && evidenceBytes <= 65_536) break;
    omittedRetainedEvidence++;
    evidenceBytes -= oldest.bytes;
  }
  const retainedInjection = orderedEvidence.slice(omittedRetainedEvidence).map(({ item }) => item);
  const { summary } = await deps.strategy.compact(input.history, input.instructions);
  deps.assertCurrent?.();

  // 构建新历史：摘要消息 + retained 重注入 + 保留尾部
  const summaryEnvelope: HistoryEnvelope = {
    id: `compact-${Date.now()}`,
    message: {
      role: "user",
      content: `[上下文压缩] 另一只码蚁接手前序工作。交接摘要：\n\n${summary}`,
    },
    createdAt: Date.now(),
    source: "compaction-summary",
  };
  const latest = retainedTail.findLast(
    (item) => item.message.role === "user" && !hasAntMailData(item.message),
  );
  const protectedUserTokens = latest === undefined ? 0 : estimateMessage(latest.message);
  if (input.historyBudget !== undefined) {
    const fixed = estimateHistoryTokens([summaryEnvelope, ...retainedInjection]);
    if (!withinItemLimit(summaryEnvelope.message) || fixed > input.historyBudget)
      throw new ConfigError("摘要或宿主证据超当前请求预算，原始历史仍保留");
    retainedTail = buildRetainedTail64K(
      input.history,
      input.historyBudget - fixed + protectedUserTokens,
    );
  }
  const newHistory = [summaryEnvelope, ...retainedInjection, ...retainedTail];
  const compactedTokens = estimateHistoryTokens(newHistory);
  const summaryTokens = estimateText(summary);
  if (
    input.historyBudget !== undefined &&
    (compactedTokens - protectedUserTokens > input.historyBudget ||
      compactedTokens >= originalTokens)
  )
    throw new ConfigError("摘要与完整尾部未适配当前预算或未缩减，原始历史仍保留");

  return {
    newHistory,
    summary,
    originalTokens,
    compactedTokens,
    summaryTokens,
    protectedUserTokens,
    ...(omittedRetainedEvidence > 0 ? { omittedRetainedEvidence } : {}),
  };
}
