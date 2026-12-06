import { ModelFailure } from "../model/types.js";
import type { NeutralMessage, NeutralResult, ToolCallBlock } from "../model/types.js";
import { attachZhipuSearchObservation } from "./zhipu-search-audit.js";
import { isNativePause } from "../model/native-search.js";
import { isMcpCallReplaySafe, projectPersistedMessage } from "./mcp-audit.js";
import {
  attachPrivateToolMessage,
  hasPrivateNativeTurn,
  hasPrivateToolTurn,
  releasePrivateNativeTurn,
  releasePrivateToolTurns,
} from "../model/tool-continuation.js";

type PartialStep = Pick<
  NeutralResult,
  "text" | "toolCalls" | "searchCalls" | "nativeSearch" | "chatReasoning" | "zhipuSearchObservation"
>;
const ownedPrivateNativeMessages = new WeakSet<Extract<NeutralMessage, { role: "assistant" }>>();

export const MCP_NATIVE_REDACTION_FAILURE =
  "MCP 参数需要脱敏，无法安全原样续接厂商原块；本轮工具未执行。";

export function hasMcpNativeRedactionConflict(result: PartialStep): boolean {
  return (
    (result.nativeSearch !== undefined || hasPrivateToolTurn(result.toolCalls)) &&
    result.toolCalls.some((call) => call.name.startsWith("mcp__") && !isMcpCallReplaySafe(call))
  );
}

/** Preserve an acquired response before fallible observers or the next model step. */
export function appendModelStep(result: PartialStep, history: NeutralMessage[]): void {
  const message: Extract<NeutralMessage, { role: "assistant" }> = {
    role: "assistant",
    content: result.text,
    ...(result.toolCalls.length > 0 ? { toolCalls: result.toolCalls } : {}),
    ...(result.searchCalls?.length ? { searchCalls: result.searchCalls } : {}),
    ...(result.nativeSearch !== undefined && !hasPrivateToolTurn(result.toolCalls)
      ? { nativeSearch: result.nativeSearch }
      : {}),
    ...(result.chatReasoning !== undefined ? { chatReasoning: result.chatReasoning } : {}),
  };
  if (result.zhipuSearchObservation !== undefined)
    attachZhipuSearchObservation(message, result.zhipuSearchObservation);
  attachPrivateToolMessage(message);
  if (message.nativeSearch !== undefined && hasPrivateNativeTurn(message.nativeSearch))
    ownedPrivateNativeMessages.add(message);
  history.push(message);
}

/** Discard only this runtime's private native blocks after their continuation has ended. */
export function releaseModelSteps(history: NeutralMessage[]): void {
  releasePrivateToolTurns(history);
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    if (
      message?.role !== "assistant" ||
      !ownedPrivateNativeMessages.delete(message) ||
      message.nativeSearch === undefined
    )
      continue;
    releasePrivateNativeTurn(message.nativeSearch);
    const projected = projectPersistedMessage(message);
    // Preserve the exact object identity used by pending history appends and task provenance.
    if (projected.role === "assistant" && projected.nativeSearch !== undefined)
      Reflect.set(message, "nativeSearch", projected.nativeSearch);
  }
}

/** Retain evidence without presenting an unfinished reply as a completed answer. */
export function recordFailedModelStep(
  result: PartialStep,
  history: NeutralMessage[],
  message: string,
  retainAssistant = true,
): void {
  const hasModelEvidence = Boolean(
    result.text.length > 0 ||
    result.toolCalls.length > 0 ||
    result.searchCalls?.length ||
    result.nativeSearch !== undefined,
  );
  if (hasModelEvidence) {
    if (retainAssistant)
      appendModelStep(
        {
          text: result.text,
          toolCalls: result.toolCalls,
          ...(result.searchCalls !== undefined ? { searchCalls: result.searchCalls } : {}),
          ...(result.nativeSearch !== undefined
            ? { nativeSearch: { ...result.nativeSearch, replayable: false } }
            : {}),
          ...(result.zhipuSearchObservation !== undefined
            ? { zhipuSearchObservation: result.zhipuSearchObservation }
            : {}),
        },
        history,
      );
    for (const call of result.toolCalls) {
      history.push({
        role: "tool",
        toolCallId: call.callId,
        name: call.name,
        content: `未执行：${message}`,
      });
    }
  }
  const failure: Extract<NeutralMessage, { role: "system" }> = {
    role: "system",
    content: `本轮未完成：${message}`,
  };
  if (retainAssistant && !hasModelEvidence && result.zhipuSearchObservation !== undefined)
    attachZhipuSearchObservation(failure, result.zhipuSearchObservation);
  history.push(failure);
}

/** Only calls the host has not dispatched may receive an unsent result. */
export interface PendingModelToolBatch {
  readonly source: Extract<NeutralMessage, { role: "assistant" }>;
  readonly calls: readonly ToolCallBlock[];
  next: number;
  started: boolean;
}

export function recordUnsentModelCalls(
  batch: PendingModelToolBatch,
  history: NeutralMessage[],
  message: string,
  safeIdentity: (value: string) => boolean,
): Extract<NeutralMessage, { role: "tool" }>[] {
  const pending = batch.calls.slice(batch.next);
  if (pending.length === 0) return [];
  const recordUnknown = (): void => {
    const content = "部分工具调用的来源或标识无法唯一确认，状态未知；请核对，未自动重试。";
    const last = history.at(-1);
    if (last?.role !== "system" || last.content !== content)
      history.push({ role: "system", content });
  };
  const sourceIndex = history.lastIndexOf(batch.source);
  const sources = history.filter(
    (item) => item.role === "assistant" && item.toolCalls === batch.calls,
  );
  if (
    sourceIndex < 0 ||
    batch.source.toolCalls !== batch.calls ||
    sources.length !== 1 ||
    sources[0] !== batch.source
  ) {
    recordUnknown();
    return [];
  }
  const tail = history.slice(sourceIndex + 1);
  if (tail.some((item) => item.role === "assistant" || item.role === "user")) {
    recordUnknown();
    return [];
  }
  const paired = new Set(tail.flatMap((item) => (item.role === "tool" ? [item.toolCallId] : [])));
  const counts = new Map<string, number>();
  for (const call of batch.calls) counts.set(call.callId, (counts.get(call.callId) ?? 0) + 1);
  const remaining = pending.filter(
    (call) =>
      counts.get(call.callId) === 1 &&
      !paired.has(call.callId) &&
      safeIdentity(call.callId) &&
      safeIdentity(call.name),
  );
  const before = history.length;
  if (remaining.length > 0)
    recordFailedModelStep({ text: "", toolCalls: remaining }, history, message, false);
  if (remaining.length !== pending.length) recordUnknown();
  return history
    .slice(before)
    .filter((item): item is Extract<NeutralMessage, { role: "tool" }> => item.role === "tool");
}

export function assertModelStep(
  result: NeutralResult,
  history: NeutralMessage[],
  toolsAvailable = true,
  pauseAvailable = false,
  recordFailure = true,
): void {
  const message =
    result.finishReason === "pause"
      ? !isNativePause(result.nativeSearch) || result.toolCalls.length > 0
        ? "模型暂停的原块或工具状态不合法，本轮未完成。"
        : !pauseAvailable
          ? "当前模型循环不支持暂停续接，本轮未完成。"
          : undefined
      : result.finishReason === "length"
        ? "模型回复因输出额度或上下文窗口耗尽而截断。请缩小问题或减少上下文后重试。"
        : result.finishReason === "error"
          ? "模型未成功结束。"
          : (result.finishReason === "tool_use") !== result.toolCalls.length > 0
            ? "模型结束原因与工具请求不一致。"
            : !toolsAvailable && result.toolCalls.length > 0
              ? "已达工具轮次上限，额外工具请求未执行。"
              : hasMcpNativeRedactionConflict(result)
                ? MCP_NATIVE_REDACTION_FAILURE
                : undefined;
  if (message === undefined) return;
  if (recordFailure) recordFailedModelStep(result, history, message);
  throw new ModelFailure("INVALID", message);
}
