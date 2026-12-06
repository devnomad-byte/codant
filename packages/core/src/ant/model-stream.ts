import { setImmediate } from "node:timers/promises";

import { BusStorageError } from "../bus/command-draft.js";
import { ModelFailure } from "../model/types.js";
import type {
  HostedSearchAction,
  HostedSearchCall,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  ToolCallBlock,
} from "../model/types.js";
import type { TurnEmitter } from "./events.js";
import { recordFailedModelStep } from "./model-step.js";
import { attachZhipuSearchObservation } from "./zhipu-search-audit.js";
import {
  MCP_OUTPUT_EXPOSED_FAILURE,
  MCP_OUTPUT_FAILURE,
  MCP_OUTPUT_LIMIT,
  McpOutputFailure,
  safeMcpModelFailure,
} from "./mcp-output-guard.js";
import type { McpOutputGuard } from "./mcp-output-guard.js";

const MAX_SYNC_DELTA_EVENTS = 16;
const MAX_SYNC_DELTA_BYTES = 2 * 1024;

/**
 * 流式收集器（DDD09 + DDD18 搜索）：把 NeutralStreamEvent 归约为 complete() 等价的
 * NeutralResult，同时把 text/reasoning 增量与 hosted 搜索起止转发给轮次发射器。
 * 终值以流全文为准（丢 delta 不截断终态）。
 */
interface TaskSearchObservation {
  readonly wire: "openai-responses" | "anthropic-messages";
  readonly assertCurrent: () => void;
  readonly onPartialFailure: (
    partial: Pick<
      NeutralResult,
      "text" | "toolCalls" | "searchCalls" | "nativeSearch" | "zhipuSearchObservation"
    >,
  ) => void;
}

export async function collectStream(
  stream: AsyncIterable<NeutralStreamEvent>,
  emitter: TurnEmitter,
  model: string,
  history?: NeutralMessage[],
  onToolCall?: (call: ToolCallBlock) => void,
  protection?: { readonly guard: McpOutputGuard; readonly signal?: AbortSignal },
  task?: TaskSearchObservation,
  lifetime?: { readonly signal?: AbortSignal; readonly assertCurrent?: () => void },
): Promise<NeutralResult> {
  let text = "";
  let reasoning = "";
  const toolCalls: ToolCallBlock[] = [];
  const searchCalls: HostedSearchCall[] = [];
  const taskSearchesStarted = new Map<string, HostedSearchCall>();
  let nativeSearch: NeutralResult["nativeSearch"];
  let zhipuSearchObservation: NeutralResult["zhipuSearchObservation"];
  let chatReasoning: NeutralResult["chatReasoning"];
  let usage: NeutralResult["usage"] = {};
  let finishReason: NeutralResult["finishReason"] | undefined;
  let reportedModel: string | undefined;
  let taskOutputBytes = 0;
  const buffered: { kind: "model/text-delta" | "model/reasoning-delta"; text: string }[] = [];
  let bufferedBytes = 0;
  let checkedPrefixRevision = protection?.guard.version ?? -1;
  let emittedDeltaEvents = 0;
  let emittedDeltaBytes = 0;
  const needsYield = (): boolean =>
    emittedDeltaEvents >= MAX_SYNC_DELTA_EVENTS || emittedDeltaBytes >= MAX_SYNC_DELTA_BYTES;
  const noteEmission = (value: string): void => {
    emittedDeltaEvents += 1;
    emittedDeltaBytes += Buffer.byteLength(JSON.stringify(value));
  };
  const yieldForEvents = async (): Promise<void> => {
    await setImmediate();
    emittedDeltaEvents = 0;
    emittedDeltaBytes = 0;
    lifetime?.signal?.throwIfAborted();
    protection?.signal?.throwIfAborted();
    lifetime?.assertCurrent?.();
  };
  const observeDelta = (
    kind: "model/text-delta" | "model/reasoning-delta",
    value: string,
  ): boolean => {
    if (task !== undefined) return false;
    if (protection === undefined) {
      emitter.emit(kind, { delta: value });
      return true;
    }
    protection.guard.recordDelta(value);
    if (protection.guard.active && checkedPrefixRevision !== protection.guard.version) {
      protection.guard.assertPrefixSafe();
      checkedPrefixRevision = protection.guard.version;
    }
    if (!protection.guard.active) {
      protection.guard.markEmitted();
      emitter.emit(kind, { delta: value });
      // A synchronous observer can enable MCP while the original frame is emitted.
      if (protection.guard.active) {
        protection.guard.assertPrefixSafe();
        checkedPrefixRevision = protection.guard.version;
      }
      return true;
    }
    bufferedBytes += Buffer.byteLength(value);
    if (bufferedBytes > MCP_OUTPUT_LIMIT) throw new McpOutputFailure();
    const last = buffered.at(-1);
    if (last?.kind === kind) last.text += value;
    else {
      if (buffered.length >= 16_384) throw new McpOutputFailure();
      buffered.push({ kind, text: value });
    }
    return false;
  };
  const emitSearch = (
    type: "search/started" | "search/completed",
    fields: Parameters<TurnEmitter["emit"]>[1],
  ): void => {
    if (task === undefined) {
      emitter.emit(type, fields);
      return;
    }
    task.assertCurrent();
    try {
      emitter.emit(type, {
        ...fields,
        query: "厂商搜索",
        ...(fields?.error === undefined
          ? {}
          : {
              error: fields.searchUnconfirmed
                ? "远端可能仍在处理，请勿自动重试。"
                : "远端搜索未成功。",
            }),
      });
    } catch {
      // An optional task observer cannot change an acquired model or tool result.
    }
  };
  try {
    for await (const event of stream) {
      if (event.kind === "text-delta") {
        if (task !== undefined) {
          taskOutputBytes += Buffer.byteLength(event.text);
          if (taskOutputBytes > 16 * 1024 * 1024)
            throw new ModelFailure("INVALID", "模型流输出超过16MiB限制，本轮未完成。");
        }
        text += event.text;
        if (needsYield()) await yieldForEvents();
        if (observeDelta("model/text-delta", event.text)) noteEmission(event.text);
      } else if (event.kind === "reasoning-delta") {
        if (task !== undefined) {
          taskOutputBytes += Buffer.byteLength(event.text);
          if (taskOutputBytes > 16 * 1024 * 1024)
            throw new ModelFailure("INVALID", "模型流输出超过16MiB限制，本轮未完成。");
        }
        reasoning += event.text;
        if (needsYield()) await yieldForEvents();
        if (observeDelta("model/reasoning-delta", event.text)) noteEmission(event.text);
      } else if (event.kind === "tool-call") {
        onToolCall?.(event.call);
        toolCalls.push(event.call);
        // Retain the acquired call before yielding; no local tool is dispatched here.
        if (needsYield()) await yieldForEvents();
      } else if (event.kind === "hosted-search-start") {
        if (task !== undefined)
          taskSearchesStarted.set(event.callId, {
            callId: event.callId,
            wire: task.wire,
            status: "unknown",
            action: event.action,
          });
        emitSearch("search/started", {
          query: task === undefined ? searchLabel(event.action) : "厂商搜索",
        });
      } else if (event.kind === "hosted-search-end") {
        taskSearchesStarted.delete(event.call.callId);
        searchCalls.push(event.call);
        const confirmed = event.call.status === "completed" || event.call.status === "failed";
        emitSearch("search/completed", {
          query: task === undefined ? searchLabel(event.call.action) : "厂商搜索",
          ...(confirmed && event.call.results !== undefined
            ? { resultCount: event.call.results.length }
            : {}),
          ...(confirmed
            ? {
                searchStatus:
                  event.call.status === "completed" ? ("ok" as const) : ("failed" as const),
              }
            : { searchUnconfirmed: true as const }),
          ...(!confirmed
            ? { error: "远端可能仍在处理，请勿自动重试。" }
            : event.call.error !== undefined
              ? { error: event.call.error }
              : {}),
        });
      } else if (event.kind === "native-search") {
        nativeSearch = event.payload;
        if (event.displayText !== undefined) {
          if (task !== undefined) {
            taskOutputBytes = Buffer.byteLength(event.displayText) + Buffer.byteLength(reasoning);
            if (taskOutputBytes > 16 * 1024 * 1024)
              throw new ModelFailure("INVALID", "模型流输出超过16MiB限制，本轮未完成。");
          }
          text = event.displayText;
        }
      } else if (event.kind === "zhipu-search-observation") {
        zhipuSearchObservation = event.observation;
      } else if (event.kind === "zhipu-search-omitted" && zhipuSearchObservation !== undefined) {
        zhipuSearchObservation = {
          ...zhipuSearchObservation,
          omittedBatches: Math.max(zhipuSearchObservation.omittedBatches, event.omittedBatches),
        };
      } else if (event.kind === "usage") {
        usage = { ...usage, ...event.usage };
      } else if (event.kind === "finish") {
        finishReason = event.reason;
        if (event.failure !== undefined) throw event.failure;
        if (typeof event.reportedModel === "string" && event.reportedModel.length > 0)
          reportedModel = event.reportedModel;
        chatReasoning =
          event.reason === "stop" || event.reason === "tool_use" ? event.chatReasoning : undefined;
      }
    }
    if (finishReason === undefined)
      throw new ModelFailure("TRANSPORT", "模型流缺少显式结束标记，本轮未完成。");
    if (finishReason === "error") throw new ModelFailure("INVALID", "模型未成功结束。");
    const result: NeutralResult = {
      text,
      ...(reasoning.length > 0 ? { reasoning } : {}),
      toolCalls,
      ...(searchCalls.length > 0 ? { searchCalls } : {}),
      ...(nativeSearch !== undefined ? { nativeSearch } : {}),
      ...(zhipuSearchObservation !== undefined ? { zhipuSearchObservation } : {}),
      ...(chatReasoning !== undefined ? { chatReasoning } : {}),
      usage,
      finishReason,
      model: task !== undefined && reportedModel !== undefined ? reportedModel : model,
      ...(task !== undefined && reportedModel !== undefined ? { reportedModel } : {}),
    };
    if (protection !== undefined && protection.guard.active) {
      protection.guard.assertSafe(result, buffered.map((item) => item.text).join(""));
      let checkedRevision = protection.guard.version;
      const completedReply = result.finishReason === "stop" && result.toolCalls.length === 0;
      for (const item of buffered) {
        for (let offset = 0; offset < item.text.length;) {
          // Preserve an already acquired, checked final reply before observing later cancellation.
          if (!completedReply && needsYield()) await yieldForEvents();
          protection.signal?.throwIfAborted();
          if (checkedRevision !== protection.guard.version) {
            protection.guard.assertSafe(result);
            checkedRevision = protection.guard.version;
          }
          let end = Math.min(offset + 2048, item.text.length);
          if (end < item.text.length && /[\uD800-\uDBFF]/u.test(item.text[end - 1] ?? "")) end--;
          const fragment = item.text.slice(offset, end);
          protection.guard.markEmitted();
          emitter.emit(item.kind, { delta: fragment });
          if (checkedRevision !== protection.guard.version) {
            protection.guard.assertSafe(result);
            checkedRevision = protection.guard.version;
          }
          noteEmission(fragment);
          offset = end;
        }
      }
    }
    return result;
  } catch (error) {
    if (protection?.guard.active) {
      try {
        protection.guard.assertPrefixSafe();
      } catch (failure) {
        if (!protection.signal?.aborted) error = failure;
      }
    }
    const partialObservation =
      zhipuSearchObservation === undefined
        ? undefined
        : protection?.guard.active
          ? {
              version: 1 as const,
              state: "unconfirmed" as const,
              responseComplete: false,
              batches: [],
              omittedBatches: Math.min(
                Number.MAX_SAFE_INTEGER,
                zhipuSearchObservation.batches.length + zhipuSearchObservation.omittedBatches,
              ),
            }
          : { ...zhipuSearchObservation, responseComplete: false };
    if (
      task !== undefined &&
      (text ||
        toolCalls.length ||
        searchCalls.length ||
        taskSearchesStarted.size ||
        nativeSearch ||
        partialObservation)
    ) {
      try {
        task.onPartialFailure({
          text,
          toolCalls,
          searchCalls: [...searchCalls, ...taskSearchesStarted.values()],
          ...(nativeSearch === undefined ? {} : { nativeSearch }),
          ...(partialObservation === undefined
            ? {}
            : { zhipuSearchObservation: partialObservation }),
        });
      } catch {
        // Preserve the original model, cancellation, or resource error.
      }
    } else if (history !== undefined) {
      if (protection?.guard.active) {
        const failedMessage: Extract<NeutralMessage, { role: "system" }> = {
          role: "system",
          content: `本轮未完成：${error instanceof McpOutputFailure ? error.message : protection.guard.wasEmitted ? MCP_OUTPUT_EXPOSED_FAILURE : MCP_OUTPUT_FAILURE}`,
        };
        if (partialObservation !== undefined) {
          try {
            attachZhipuSearchObservation(failedMessage, partialObservation);
          } catch {
            // Evidence attachment must not replace the original model or safety failure.
          }
        }
        history.push(failedMessage);
      } else {
        const partial = {
          text,
          toolCalls,
          searchCalls,
          ...(nativeSearch !== undefined ? { nativeSearch } : {}),
          ...(partialObservation === undefined
            ? {}
            : { zhipuSearchObservation: partialObservation }),
        };
        recordFailedModelStep(partial, history, "模型流未成功结束，响应可能不完整。");
      }
    }
    if (protection?.guard.active && error instanceof ModelFailure && !protection.signal?.aborted)
      throw safeMcpModelFailure(error, protection.guard.wasEmitted);
    if (
      protection?.guard.active &&
      !protection.signal?.aborted &&
      !(error instanceof BusStorageError)
    )
      throw new ModelFailure(
        "TRANSPORT",
        protection.guard.wasEmitted
          ? MCP_OUTPUT_EXPOSED_FAILURE
          : "模型响应未能安全完成；本次新本地工具未派发。",
      );
    throw error;
  }
}

/** 搜索事件的展示词（DDD18 §8.1）：search 动作用 query，翻页/页内查找动作用 url。 */
function searchLabel(action: HostedSearchAction): string {
  if (action.type === "search")
    return action.queries?.length
      ? action.queries.join(" / ")
      : action.query || "搜索（查询未提供）";
  if (action.type === "open_page") return action.url || "打开页面（URL未提供）";
  if (action.type === "find_in_page") return `${action.pattern} · ${action.url}`;
  return "未知搜索动作";
}
