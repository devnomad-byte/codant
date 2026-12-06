import { snapshotHistory } from "./history-snapshot.js";
import type { ModelViewFiles } from "./model-view.js";
/**
 * compact（DDD13 §3.4/§3.5）：LLM 五段交接摘要 + 保留尾部 + arc 快照 + 断路器 + 再满检测。
 * 从 session.ts 拆出（评审附带条件：session.ts 超 500 行强制拆模块）。
 */
import { randomUUID } from "node:crypto";

import type { BoundModel, NeutralMessage, NeutralResult } from "../model/types.js";
import { stripSearchCalls } from "../model/types.js";
import type { ModelClient, ModelTargetIdentity } from "../model/client.js";
import type { ModelCapacityContext } from "../model/capacity-owner.js";
import type { ModelBudgetScope } from "../model/token-budget.js";
import { buildCompactRequest } from "../context/compact-request.js";
import { CompactionBudgetObservation } from "../context/compaction-budget-observation.js";
import { compactionAttemptSchema } from "../context/compaction-attempt-schema.js";
import type { CompactionAttempt } from "../context/compaction-attempt-schema.js";
import { estimateTokens } from "./context.js";
import { COMPACT_MAX_ATTEMPTS, COMPACT_TAIL_KEEP_TOKENS } from "./context-budget.js";

export const SUMMARIZE_PROMPT = `你是刚接手这只码蚁工作的下一只码蚁。前任把目前的进展整理成交接摘要给你。
必须包含五节（没有的写"无"）：
## 任务意图——用户最新请求的真实意图与已消解的歧义
## 生效约束——用户偏好/项目约定/已定决策（区分"已定"与"未定"）
## 已完成——精确的命令、文件路径、成败、关键返回值、最终版代码位置（丢中间尝试）
## 未知与风险——还不知道什么、未验证的假设（诚实列出）
## 下一步计划——此刻应执行的确切下一步、后续序列、可预见的坑
纪律：≤1200 字；不抄工具输出原文（给路径与结论）；只写事实不写推测。`;

export const COMPACT_MARKER = "[上下文压缩]";

export interface CompactOutcome {
  readonly summary: string;
  readonly modelUsed: string;
  readonly keptTail: NeutralMessage[];
  readonly originalCount: number;
  readonly compactedCount: number;
}

/** 保留尾部：从最新 user 消息往回收（连带其配对的 tool 消息），预算 COMPACT_TAIL_KEEP_TOKENS。 */
export function buildKeptTail(history: readonly NeutralMessage[]): NeutralMessage[] {
  const kept: NeutralMessage[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (message === undefined) break;
    const cost = estimateTokens(JSON.stringify(message));
    if (used + cost > COMPACT_TAIL_KEEP_TOKENS && kept.length > 0) break;
    kept.unshift(message);
    used += cost;
    // 从最新 user 消息开始保留到预算尽；遇到更早的 user 消息且已超预算则止
    if (message.role === "user" && used > COMPACT_TAIL_KEEP_TOKENS / 2) break;
  }
  return kept;
}

export interface CompactDeps {
  readonly modelClient: ModelClient;
  readonly capacityContext?: Omit<ModelCapacityContext, "purpose">;
  readonly budgetScope?: ModelBudgetScope;
  readonly boundModel?: BoundModel;
  readonly modelTarget?: ModelTargetIdentity;
  readonly modelAlias?: string;
  /** 压缩前快照回调（arc 复制由 SessionManager 提供——它知道 sessions 目录）。 */
  readonly snapshot: () => Promise<void>;
  readonly signal?: AbortSignal;
  readonly assertCurrent?: () => void;
  /** Settle already returned host facts before cancellation or summary validation. */
  readonly onAttempt?: (fact: CompactionAttempt) => Promise<void>;
}

export async function runCompact(
  deps: CompactDeps,
  history: readonly NeutralMessage[],
  instructions?: string,
): Promise<CompactOutcome> {
  const assertCurrent = (): void => {
    deps.assertCurrent?.();
    deps.signal?.throwIfAborted();
  };
  assertCurrent();
  await deps.snapshot();
  assertCurrent();
  const observation = new CompactionBudgetObservation(deps.budgetScope);
  const context = { ...deps.capacityContext, purpose: "compaction" as const };
  const bound =
    deps.boundModel === undefined
      ? await deps.modelClient.bind(
          deps.modelTarget?.alias ?? deps.modelAlias,
          observation.scope,
          context,
          undefined,
          deps.modelTarget,
        )
      : deps.modelClient.scopeBound(deps.boundModel, observation.scope, context);
  assertCurrent();
  const adapter = deps.modelClient.adapterFor(bound);

  const request = buildCompactRequest(bound, SUMMARIZE_PROMPT, history, instructions);
  const sections = ["任务意图", "生效约束", "已完成", "未知与风险", "下一步计划"];
  let summaryText: string | undefined;
  let modelUsed = bound.model;
  for (let attempt = 0; attempt < COMPACT_MAX_ATTEMPTS; attempt += 1) {
    assertCurrent();
    observation.begin();
    const settle = async (result?: NeutralResult): Promise<void> => {
      if (deps.onAttempt === undefined) return;
      const requests = observation.source();
      await deps.onAttempt(
        compactionAttemptSchema.parse({
          version: 1,
          id: randomUUID(),
          attempt: attempt + 1,
          model: {
            alias: bound.alias,
            provider: bound.provider,
            wire: bound.wire,
            requestModel: bound.model,
            ...(result?.reportedModel !== undefined ? { responseModel: result.reportedModel } : {}),
          },
          outcome: result === undefined ? "failed" : "returned",
          ...(result !== undefined ? { finishReason: result.finishReason } : {}),
          usage: {
            ...(result?.usage.inputTokens !== undefined
              ? { inputTokens: result.usage.inputTokens }
              : {}),
            ...(result?.usage.outputTokens !== undefined
              ? { outputTokens: result.usage.outputTokens }
              : {}),
          },
          cache: "unknown",
          ...(requests === undefined ? {} : { requests }),
        }),
      );
    };
    let result: NeutralResult;
    try {
      result = await adapter.complete(bound, {
        ...request,
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      });
    } catch (error) {
      try {
        await settle();
      } catch (storage) {
        throw new AggregateError(
          [error, storage],
          `压缩模型失败：${String(error)}；模型计量追加未确认：${String(storage)}`,
          { cause: error },
        );
      }
      throw error;
    }
    await settle(result);
    assertCurrent();
    const text = result.text.trim();
    const headings = [...text.matchAll(/^ {0,3}##[ \t]+[^\r\n]+$/gm)];
    const structured =
      headings.length === sections.length &&
      headings.every((heading, index) => {
        const title = heading[0].replace(/^ {0,3}##[ \t]+/u, "").split(/[ \t—\-（(：:]/u)[0];
        const end = headings[index + 1]?.index ?? text.length;
        return (
          title === sections[index] &&
          text.slice(heading.index + heading[0].length, end).trim().length > 0
        );
      });
    if (
      result.finishReason === "stop" &&
      result.toolCalls.length === 0 &&
      (result.searchCalls?.length ?? 0) === 0 &&
      result.nativeSearch === undefined &&
      text.length <= 1200 &&
      structured
    ) {
      summaryText = text;
      modelUsed = result.reportedModel ?? bound.model;
      break;
    }
  }
  if (summaryText === undefined) {
    throw new Error("压缩摘要未满足五节、长度或完成要求（已达重试上限）");
  }

  const keptTail = buildKeptTail(history).map(stripSearchCalls); // DDD18 §7：压缩边界脱壳
  return {
    summary: summaryText,
    modelUsed,
    keptTail,
    originalCount: history.length,
    compactedCount: keptTail.length + 1,
  };
}

/** arc 只新增；编号缺口不复用，独占创建防止并发或旧文件被覆盖。 */
export async function snapshotSession(
  sessionsDir: string,
  sessionId: string,
  files?: ModelViewFiles,
): Promise<string> {
  return snapshotHistory(sessionsDir, sessionId, files);
}

/** 压缩摘要消息（重建历史的第一个元素）。 */
export function summaryAsMessage(summary: string): NeutralMessage {
  return {
    role: "user",
    content: `${COMPACT_MARKER} 另一只码蚁接手前序工作。以下是交接摘要：\n\n${summary}`,
  };
}
