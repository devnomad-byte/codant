import { nativeSearchSchema } from "../context/native-search-schema.js";
import { hasAntMailData } from "../context/ant-mail-context.js";
import { isNonInitialUserMessage } from "../context/session-guidance-schema.js";
import {
  canReplayPrivateNativeTurn,
  hasPrivateNativeOwner,
  hasPrivateNativeTurn,
  hasPrivateToolMessage,
  isPrivateToolMarker,
} from "./tool-continuation.js";
import { isHostedTool } from "./types.js";
import type {
  BoundModel,
  HostedVendor,
  ModelRequest,
  NativeSearchPayload,
  NeutralMessage,
} from "./types.js";
import { ModelFailure } from "./types.js";

/** Host-only marker: the original provider block was excluded from persisted MCP history. */
export const MCP_REDACTED_NATIVE_BLOCK = "codant_mcp_redacted_v1";

function lastTurnBoundary(messages: readonly NeutralMessage[], lastAssistant: number): number {
  const lastUser = messages.findLastIndex(
    (message) =>
      message.role === "user" && !hasAntMailData(message) && !isNonInitialUserMessage(message),
  );
  let boundary = lastUser;
  for (let index = lastUser + 1; index < lastAssistant; index += 1) {
    const message = messages[index];
    if (
      message?.role === "assistant" &&
      (message.toolCalls?.length ?? 0) === 0 &&
      !isPrivateToolMarker(message.nativeSearch) &&
      message.nativeSearch?.stopReason !== "pause_turn" &&
      message.nativeSearch?.blocks[0]?.type !== MCP_REDACTED_NATIVE_BLOCK
    )
      boundary = index;
  }
  return boundary;
}

export function activePrivateToolMessages(
  messages: readonly NeutralMessage[],
): readonly NeutralMessage[] {
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
  const latest = messages[lastAssistant];
  if (
    latest?.role !== "assistant" ||
    ((latest.toolCalls?.length ?? 0) === 0 &&
      !hasPrivateToolMessage(latest) &&
      latest.nativeSearch?.stopReason !== "pause_turn")
  )
    return [];
  const boundary = lastTurnBoundary(messages, lastAssistant);
  return messages
    .slice(boundary + 1)
    .filter(
      (message) =>
        message.role === "assistant" &&
        (hasPrivateToolMessage(message) ||
          (message.nativeSearch !== undefined && hasPrivateNativeTurn(message.nativeSearch))),
    );
}

/** A partial block may have no completed ToolCallBlock or parseable arguments. */
export function nativeSearchMayContainMcp(native: NativeSearchPayload): boolean {
  const knownTypes =
    native.wire === "anthropic-messages"
      ? [
          "text",
          "thinking",
          "redacted_thinking",
          "tool_use",
          "server_tool_use",
          "web_search_tool_result",
        ]
      : ["message", "reasoning", "function_call", "web_search_call"];
  return (
    native.blocks.some((block) => {
      if (typeof block.name === "string" && block.name.startsWith("mcp__")) return true;
      if (typeof block.type !== "string" || !knownTypes.includes(block.type)) return true;
      if (!native.replayable && (block.type === "tool_use" || block.type === "function_call"))
        return true;
      return (
        (block.type === "tool_use" ||
          block.type === "server_tool_use" ||
          block.type === "function_call") &&
        (typeof block.name !== "string" || block.name.trim().length === 0)
      );
    }) ||
    (native.tools?.some((tool) =>
      typeof tool.name === "string" && tool.name.trim().length > 0
        ? tool.name.startsWith("mcp__")
        : true,
    ) ??
      false)
  );
}

/** Do not turn a missing original provider block into a fabricated tool continuation. */
export function assertNativeContinuationAvailable(messages: readonly NeutralMessage[]): void {
  const lastUser = messages.findLastIndex(
    (message) =>
      message.role === "user" && !hasAntMailData(message) && !isNonInitialUserMessage(message),
  );
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
  if (lastAssistant < 0 || lastAssistant < lastUser) return;
  const message = messages[lastAssistant];
  if (message?.role !== "assistant") return;
  const native = message.nativeSearch;
  const pendingPrivate =
    isPrivateToolMarker(native) ||
    ((message.toolCalls?.length ?? 0) > 0 &&
      messages
        .slice(lastTurnBoundary(messages, lastAssistant) + 1, lastAssistant)
        .some((item) => item.role === "assistant" && isPrivateToolMarker(item.nativeSearch)));
  const unavailableNative = activePrivateToolMessages(messages).some(
    (item) =>
      item.role === "assistant" &&
      item.nativeSearch !== undefined &&
      hasPrivateNativeTurn(item.nativeSearch) &&
      !hasPrivateNativeOwner(item.nativeSearch),
  );
  if (pendingPrivate || unavailableNative)
    throw new ModelFailure(
      "INVALID",
      "原模型工具续接内容不可用；已记录的工具状态保留，执行结果可能未知，未自动重试。可发送新消息或新建会话。",
    );
  if (
    native?.replayable === false &&
    native.blocks.length === 1 &&
    native.blocks[0]?.type === MCP_REDACTED_NATIVE_BLOCK
  )
    throw new ModelFailure(
      "INVALID",
      "原生工具续接内容因 MCP 敏感数据保护未保存；本轮未完成，未发送续接请求。",
    );
}

/** Actual request identity; never retain credentials or endpoint query/fragment data. */
export function nativeSearchSource(
  bound: BoundModel,
  endpoint: string,
): NativeSearchPayload["source"] | undefined {
  try {
    const url = new URL(endpoint);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.href.includes("?") ||
      url.href.includes("#")
    )
      return undefined;
    return { provider: bound.provider, endpoint: url.href, model: bound.model };
  } catch {
    return undefined;
  }
}

export function nativeSearchEnabled(request: ModelRequest, vendor: HostedVendor): boolean {
  return request.tools?.some((tool) => isHostedTool(tool) && tool.vendor === vendor) ?? false;
}

/** Only an acquired legal server pause can be consumed as another model step. */
export function isNativePause(native: NativeSearchPayload | undefined): boolean {
  return (
    native?.wire === "anthropic-messages" &&
    native.replayable &&
    native.stopReason === "pause_turn" &&
    nativeSearchSchema.safeParse(native).success &&
    native.tools?.some(
      (tool) => tool.type === "web_search_20250305" && tool.name === "web_search",
    ) === true &&
    !native.blocks.some((block) => block.type === "tool_use")
  );
}

/** A wire name alone cannot authorize a private response from another service. */
export function replayNativeSearch(
  message: Extract<NeutralMessage, { role: "assistant" }>,
  bound: BoundModel,
  request: ModelRequest,
  endpoint: string,
  vendor: HostedVendor,
): NativeSearchPayload | undefined {
  const native = message.nativeSearch;
  const source = nativeSearchSource(bound, endpoint);
  const activePrivate =
    native !== undefined &&
    hasPrivateNativeTurn(native) &&
    activePrivateToolMessages(request.messages).includes(message);
  if (
    activePrivate &&
    (!source ||
      !native?.replayable ||
      native.wire !== bound.wire ||
      !nativeSearchEnabled(request, vendor) ||
      !canReplayPrivateNativeTurn(bound, native))
  )
    throw new ModelFailure(
      "INVALID",
      "原私有续接的账号或来源已变化；未发送续接请求，也未自动重试。",
    );
  if (native !== undefined && hasPrivateNativeTurn(native) && !activePrivate) return undefined;
  if (
    !source ||
    !native?.replayable ||
    !canReplayPrivateNativeTurn(bound, native) ||
    native.wire !== bound.wire ||
    !nativeSearchEnabled(request, vendor)
  )
    return undefined;
  try {
    if (!nativeSearchSchema.safeParse(native).success) return undefined;
  } catch {
    return undefined; // Runtime callers can supply non-JSON data; fall back to ordinary history.
  }
  return native.source.provider === source.provider &&
    native.source.endpoint === source.endpoint &&
    native.source.model === source.model
    ? native
    : undefined;
}
