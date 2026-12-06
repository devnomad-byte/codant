import { z } from "zod";

import { ConfigError } from "../model/types.js";
import type { NeutralMessage, ToolCallBlock } from "../model/types.js";
import { desktopImageAssemblyOf } from "./desktop-image-fact.js";

type ToolMessage = Extract<NeutralMessage, { role: "tool" }>;
type SystemMessage = Extract<NeutralMessage, { role: "system" }>;

const hookSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal("post-tool-hook"),
  toolCallId: z.string(),
  name: z.string(),
  content: z.string(),
});

type ResultIdentity = Readonly<{ callId: string; name: string }>;
const results = new WeakMap<ToolMessage, ResultIdentity>();
const hooks = new WeakMap<SystemMessage, Readonly<{ result: ResultIdentity; content: string }>>();

/** A trusted in-process hook can follow its tool result without changing a signed system prefix. */
export function isOwnedPostToolHook(message: NeutralMessage): boolean {
  return message.role === "system" && hooks.get(message)?.content === message.content;
}

/** Only an immediately captured result can establish a host fact; text is never evidence. */
export function createPostToolHook(
  call: Pick<ToolCallBlock, "callId" | "name">,
  content: string,
  captured: ToolMessage | undefined,
): SystemMessage {
  const message = Object.freeze({
    role: "system" as const,
    content: JSON.stringify(
      hookSchema.parse({
        version: 1,
        source: "post-tool-hook",
        toolCallId: call.callId,
        name: call.name,
        content,
      }),
    ),
  });
  if (captured?.toolCallId === call.callId && captured.name === call.name) {
    const result = Object.freeze({ callId: call.callId, name: call.name });
    results.set(captured, result);
    hooks.set(message, Object.freeze({ result, content: message.content }));
  }
  return message;
}

/** Trusted projections preserve only the source identity, never the original output. */
export function projectPostToolResult(original: ToolMessage, copy: ToolMessage): ToolMessage {
  const fact = results.get(original);
  if (
    fact !== undefined &&
    original.toolCallId === fact.callId &&
    original.name === fact.name &&
    copy.toolCallId === fact.callId &&
    copy.name === fact.name
  )
    results.set(copy, fact);
  return copy;
}

function isPostToolHookFor(
  message: NeutralMessage,
  result: ToolMessage,
  call: ToolCallBlock | undefined,
): boolean {
  if (message.role !== "system" || call === undefined) return false;
  const fact = hooks.get(message);
  return (
    fact !== undefined &&
    fact.result === results.get(result) &&
    message.content === fact.content &&
    result.role === "tool" &&
    result.toolCallId === fact.result.callId &&
    call.callId === fact.result.callId &&
    result.name === fact.result.name &&
    call.name === fact.result.name
  );
}

const missingResult = z.strictObject({
  version: z.literal(1),
  sourceIndex: z.number().int().nonnegative(),
  message: z.strictObject({
    role: z.literal("tool"),
    toolCallId: z.string().min(1),
    name: z.string().min(1),
    content: z.literal("[工具调用未完成；执行结果未知，请先核查，勿盲目重试]"),
  }),
});

export interface HistoryBatch {
  messages: NeutralMessage[];
  sources: number;
  sourceIndex: number;
  repaired: number;
  hookIndices?: number[];
}

/** Request-only normalization: never changes execution facts or persisted history. */
export function normalizeHistory(history: readonly NeutralMessage[]): HistoryBatch[] {
  const batches: HistoryBatch[] = [];
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    if (
      message === undefined ||
      message.role === "tool" ||
      desktopImageAssemblyOf(message) !== undefined
    )
      continue;
    const batch: HistoryBatch = {
      messages: [message],
      sources: 1,
      sourceIndex: index,
      repaired: 0,
    };
    if (message.role === "assistant" && (message.toolCalls?.length ?? 0) > 0) {
      const calls = message.toolCalls ?? [];
      const callsById = new Map<string, (typeof calls)[number]>();
      for (const call of calls) {
        if (call.callId.length === 0 || call.name.length === 0 || callsById.has(call.callId))
          throw new ConfigError("历史工具批的调用标识或工具名无效");
        callsById.set(call.callId, call);
      }
      const sourceIndex = index;
      const answered = new Set<string>();
      let previous: Extract<NeutralMessage, { role: "tool" }> | undefined;
      // Only an authenticated hook on the previous result may separate this batch.
      while (true) {
        const next = history[index + 1];
        if (next?.role === "tool") {
          const call = callsById.get(next.toolCallId);
          if (call === undefined || call.name !== next.name || answered.has(next.toolCallId)) break;
          index += 1;
          answered.add(next.toolCallId);
          batch.messages.push(next);
          batch.sources += 1;
          previous = next;
          continue;
        }
        if (
          next !== undefined &&
          previous !== undefined &&
          isPostToolHookFor(next, previous, callsById.get(previous.toolCallId))
        ) {
          index += 1;
          (batch.hookIndices ??= []).push(batch.messages.length);
          batch.messages.push(next);
          batch.sources += 1;
          previous = undefined;
          continue;
        }
        break;
      }
      for (const call of calls) {
        if (answered.has(call.callId)) continue;
        batch.messages.push(
          missingResult.parse({
            version: 1,
            sourceIndex,
            message: {
              role: "tool",
              toolCallId: call.callId,
              name: call.name,
              content: "[工具调用未完成；执行结果未知，请先核查，勿盲目重试]",
            },
          }).message,
        );
        batch.repaired += 1;
      }
    }
    batches.push(batch);
  }
  return batches;
}

/** Model-only ordering; input must remain aligned with the original batch indices. */
export function orderToolHooks(batch: HistoryBatch, messages = batch.messages): NeutralMessage[] {
  if (batch.hookIndices === undefined) return messages;
  const hooks = new Set(batch.hookIndices);
  return [
    ...messages.filter((_, index) => !hooks.has(index)),
    ...messages.filter((_, index) => hooks.has(index)),
  ];
}

/** Legacy single-budget projection; final runtime requests use request-view. */
export function projectHistory(
  history: readonly NeutralMessage[],
  maxTokens: number,
): { history: NeutralMessage[]; dropped: number; repaired: number } {
  if (!Number.isFinite(maxTokens) || maxTokens < 0) throw new ConfigError("历史视图预算无效");
  const modelHistory = history.filter((message) => desktopImageAssemblyOf(message) === undefined);
  const batches = normalizeHistory(modelHistory);
  let used = 0;
  let cut = batches.length;
  while (cut > 0) {
    const batch = batches[cut - 1];
    if (batch === undefined) break;
    const cost = batch.messages.reduce(
      (total, item) => total + Math.ceil(JSON.stringify(item).length / 4),
      0,
    );
    if (used + cost > maxTokens) break;
    used += cost;
    cut -= 1;
  }
  const retained = batches.slice(cut);
  return {
    history: retained.flatMap((batch) => orderToolHooks(batch)),
    dropped: modelHistory.length - retained.reduce((total, batch) => total + batch.sources, 0),
    repaired: retained.reduce((total, batch) => total + batch.repaired, 0),
  };
}
