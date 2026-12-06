import type {
  BoundModel,
  HostedSearchCall,
  HostedToolSpec,
  ModelRequest,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  ToolCallBlock,
  ToolSpec,
  WireAdapter,
} from "./types.js";
import { ModelFailure, isHostedTool } from "./types.js";
import { classifyModelFailure } from "./failure.js";
import { assertImageRequest, assertImageRequestBody } from "./image-request.js";
import { imageWireMessages } from "./image-tool-bridge.js";
import { fetchWithRetry, withAttribution } from "./http.js";
import type { FetchLike } from "./http.js";
import { SseReader, streamReadFailure } from "./sse.js";
import { validateToolCalls } from "./tool-calls.js";
import { jsonNumbersRoundTrip } from "./json-number.js";
import {
  anthropicInputBytes,
  hasLossyAnthropicBlock,
  parseAnthropicJson,
} from "./anthropic-precision.js";
import { ModelRequestBudget } from "./request-budget.js";
import { isOwnedPostToolHook } from "../context/history-view.js";
import type { ModelCapacityReference } from "./client.js";
import { AnthropicSearchState } from "./anthropic-search.js";
import {
  activePrivateToolMessages,
  assertNativeContinuationAvailable,
  isNativePause,
  nativeSearchEnabled,
  nativeSearchSource,
  replayNativeSearch,
} from "./native-search.js";
import {
  hasPrivateToolMessage,
  assertPrivateNativePrefix,
  restorePrivateToolTurn,
  retainPrivateNativeEvents,
  retainPrivateNativeTurn,
  retainPrivateToolTurn,
  unknownPrivateToolMarker,
} from "./tool-continuation.js";
import {
  AnthropicNativeState,
  anthropicPresentation,
  isAnthropicTruncation,
  legalAnthropicContent,
} from "./anthropic-native.js";

const MAX_STREAM_TOOL_BLOCKS = 256;
const MAX_STREAM_TOOL_INPUT_BYTES = 16 * 1024 * 1024;

/** Messages薄适配器：原生搜索有序原块保留在私有历史，端点缺版本段时补/v1。 */
export class AnthropicMessagesAdapter implements WireAdapter {
  readonly wire = "anthropic-messages" as const;
  readonly fetchImpl: FetchLike;

  constructor(
    fetchImpl: FetchLike = withAttribution(globalThis.fetch),
    private readonly capacityFor?: (bound: BoundModel) => ModelCapacityReference,
  ) {
    this.fetchImpl = fetchImpl;
  }

  private endpoint(bound: BoundModel): string {
    let base = bound.baseUrl.replace(/\/+$/, "");
    if (!/\/v\d+$/.test(base)) base = `${base}/v1`;
    return `${base}/messages`;
  }

  private body(bound: BoundModel, request: ModelRequest, stream: boolean): Record<string, unknown> {
    assertNativeContinuationAvailable(request.messages);
    assertImageRequest(bound, request);
    const wireTools: Record<string, unknown>[] = [];
    for (const tool of request.tools ?? []) {
      if (isHostedTool(tool)) {
        if (tool.vendor === "anthropic") wireTools.push(toAnthropicWebSearchTool(tool));
        continue;
      }
      const fn = tool as ToolSpec;
      wireTools.push({
        name: fn.name,
        ...(fn.description !== undefined ? { description: fn.description } : {}),
        input_schema: fn.parameters,
      });
    }
    if (
      nativeSearchEnabled(request, "anthropic") &&
      !nativeSearchSource(bound, this.endpoint(bound))
    )
      throw new ModelFailure("INVALID", "[web_search] 无法记录安全的搜索来源，请检查模型端点");
    const privateTurns = new Set(
      activePrivateToolMessages(request.messages).filter(
        (message) => message.role === "assistant" && hasPrivateToolMessage(message),
      ),
    );
    const trailingHooks = new Set<NeutralMessage>();
    let afterPrivate = false;
    for (const message of request.messages) {
      if (privateTurns.has(message)) afterPrivate = true;
      else if (afterPrivate && isOwnedPostToolHook(message)) trailingHooks.add(message);
    }
    const system: string[] = [];
    const nonSystem = request.messages.filter((message) => {
      if (message.role !== "system" || trailingHooks.has(message)) return true;
      system.push(message.content);
      return false;
    });
    const messages: WireMessage[] = [];
    const body: Record<string, unknown> = {
      model: bound.model,
      max_tokens: request.maxOutputTokens ?? bound.maxOutputTokens ?? 8192,
      messages,
      stream,
    };
    if (system.length > 0) body.system = system.join("\n\n");
    if (wireTools.length > 0) body.tools = wireTools;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    let toolResults: unknown[] | undefined;
    const continuation = request.nativeSearchContinuation;
    if (continuation !== undefined && !isNativePause(continuation))
      throw new ModelFailure("INVALID", "暂停原块或工具状态无法合法续接，本轮未完成。");
    let continued = continuation === undefined;
    // true=pending, false=resolved; commit only raw blocks actually sent in this body.
    const servers = new Map<string, boolean>();
    const replayed = new Map<string, Extract<NeutralMessage, { role: "assistant" }> | null>();
    const rememberServer = (
      message: Extract<NeutralMessage, { role: "assistant" }>,
      block: Record<string, unknown>,
    ): void => {
      if (
        request.onHostedSearchReplay === undefined ||
        block.type !== "server_tool_use" ||
        block.name !== "web_search" ||
        typeof block.id !== "string" ||
        block.id.length === 0
      )
        return;
      replayed.set(block.id, replayed.has(block.id) ? null : message);
    };
    for (const message of imageWireMessages(nonSystem)) {
      if (message.role !== "tool") toolResults = undefined;
      if (message.role === "system") {
        if (trailingHooks.has(message)) messages.push({ role: "user", content: message.content });
        continue;
      }
      if (continuation !== undefined) continued = false;
      if (message.role === "assistant") {
        const native = replayNativeSearch(
          message,
          bound,
          request,
          this.endpoint(bound),
          "anthropic",
        );
        const results = new Set(
          native?.blocks
            .filter((block) => block.type === "web_search_tool_result")
            .map((block) => block.tool_use_id),
        );
        const waiting =
          native?.blocks.some(
            (block) => block.type === "server_tool_use" && !results.has(block.id),
          ) ?? false;
        if (
          !privateTurns.has(message) &&
          native &&
          (!waiting || native.tools !== undefined) &&
          (native.tools === undefined ||
            JSON.stringify(native.tools) === JSON.stringify(wireTools)) &&
          legalAnthropicContent(native.blocks, message.toolCalls ?? [], servers)
        ) {
          assertPrivateNativePrefix(native, body, "messages", messages);
          for (const call of message.toolCalls ?? []) toolInput(call.arguments);
          for (const block of native.blocks)
            if (block.type === "tool_use") checkedToolInput(block.input);
          messages.push({ role: "assistant", content: native.blocks });
          continued =
            continuation === undefined || JSON.stringify(native) === JSON.stringify(continuation);
          for (const block of native.blocks) {
            if (block.type === "server_tool_use") {
              servers.set(block.id as string, true);
              rememberServer(message, block);
            } else if (block.type === "web_search_tool_result")
              servers.set(block.tool_use_id as string, false);
          }
          continue;
        }
        const blocks: unknown[] = [];
        if (message.content.length > 0) blocks.push({ type: "text", text: message.content });
        for (const call of message.toolCalls ?? []) {
          blocks.push({
            type: "tool_use",
            id: call.callId,
            name: call.name,
            input: toolInput(call.arguments),
          });
        }
        if (blocks.length > 0) {
          const position = messages.length;
          messages.push({ role: "assistant", content: blocks });
          if (privateTurns.has(message) && hasPrivateToolMessage(message)) {
            restorePrivateToolTurn({
              bound,
              source: nativeSearchSource(bound, this.endpoint(bound)),
              body,
              field: "messages",
              index: position,
              count: 1,
              message,
            });
            const restored = messages[position]?.content;
            if (Array.isArray(restored))
              for (const block of restored as Record<string, unknown>[]) {
                if (block.type === "server_tool_use") {
                  servers.set(block.id as string, true);
                  rememberServer(message, block);
                } else if (block.type === "web_search_tool_result")
                  servers.set(block.tool_use_id as string, false);
              }
          }
        } else if (privateTurns.has(message) && hasPrivateToolMessage(message))
          throw new ModelFailure("INVALID", "原工具批次已变化；执行事实保留，未自动重试。");
        continue;
      }
      if (message.role === "tool") {
        const result = {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content: message.content,
        };
        if (toolResults === undefined) {
          toolResults = [result];
          messages.push({ role: "user", content: toolResults });
        } else toolResults.push(result);
        continue;
      }
      // DDD26：原生 source base64 块；非auto detail已在派发门明确拒绝。
      if (typeof message.content !== "string") {
        const blocks: unknown[] = [];
        for (const part of message.content) {
          if (part.type === "text" && part.text.length > 0) {
            blocks.push({ type: "text", text: part.text });
          } else if (part.type === "image") {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: part.mime, data: part.dataB64 },
            });
          }
        }
        messages.push({ role: "user", content: blocks.length > 0 ? blocks : "" });
        continue;
      }
      messages.push({ role: "user", content: message.content });
    }
    if (!continued)
      throw new ModelFailure(
        "INVALID",
        "暂停原块已被裁剪、更改或工具/来源不再相同，本轮未完成；未发送续接请求。",
      );
    request.onHostedSearchReplay?.(
      [...replayed].flatMap(([callId, message]) =>
        message !== null && servers.get(callId) === true ? [{ message, callId }] : [],
      ),
    );
    return body;
  }

  async complete(bound: BoundModel, request: ModelRequest): Promise<NeutralResult> {
    request.signal?.throwIfAborted();
    const wireBody = this.body(bound, request, false);
    const budget = new ModelRequestBudget(
      bound,
      wireBody,
      "max_tokens",
      this.capacityFor?.(bound),
      request.signal,
      request.assertBeforeSend,
    );
    try {
      request = { ...request, signal: budget.signal };
      const body = budget.body;
      assertImageRequestBody(request, body);
      const native = nativeSearchEnabled(request, "anthropic")
        ? new AnthropicNativeState(
            bound,
            this.endpoint(bound),
            (JSON.parse(body) as Record<string, unknown>).tools,
            request.nativeSearchContinuation !== undefined,
          )
        : undefined;
      const response = await fetchWithRetry(
        bound,
        (fetchImpl, signal) =>
          fetchImpl(this.endpoint(bound), {
            method: "POST",
            headers: wireHeaders(bound),
            body,
            signal,
          }),
        this.fetchImpl,
        request.signal,
        budget,
        request.onPhysicalSend,
      );
      const payload = (await budget.readJson(response, parseAnthropicJson)) as MessagesResponse;
      budget.captureUsage(payload.usage);
      const searches = new AnthropicSearchState();
      const facts = new Map<string, HostedSearchCall>();
      const order = new Set<string>();
      let collected = false;
      const searchFacts = (): HostedSearchCall[] => {
        if (!collected) {
          collected = true;
          for (const [index, block] of (payload.content ?? []).entries()) {
            const id =
              block.type === "server_tool_use" && block.name === "web_search"
                ? block.id
                : block.type === "web_search_tool_result"
                  ? block.tool_use_id
                  : undefined;
            if (typeof id === "string") order.add(id);
            for (const event of searches.accept({
              type: "content_block_start",
              index,
              content_block: block,
            }))
              if (event.kind === "hosted-search-end") facts.set(event.call.callId, event.call);
            for (const event of searches.accept({ type: "content_block_stop", index }))
              if (event.kind === "hosted-search-end") facts.set(event.call.callId, event.call);
          }
        }
        for (const event of searches.finish())
          if (event.kind === "hosted-search-end") facts.set(event.call.callId, event.call);
        return [...order].flatMap((id) => {
          const fact = facts.get(id);
          return fact === undefined ? [] : [fact];
        });
      };
      try {
        request.signal?.throwIfAborted();
        if (payload.type === "error") throw classifyModelFailure({ payload, source: bound });
        const lossy = (payload.content ?? []).find(
          (block) =>
            (block.type === "tool_use" || block.type === "server_tool_use") &&
            hasLossyAnthropicBlock(block),
        );
        if (lossy !== undefined) {
          let searchCalls: HostedSearchCall[] = [];
          try {
            searchCalls = searchFacts();
          } catch {
            // Keep only already-confirmed search facts if another block is invalid.
            searchCalls = [...facts.values()];
          }
          const failure =
            lossy.type === "server_tool_use" ? invalidHostedInput() : invalidToolInput();
          try {
            if (native !== undefined || searchCalls.length > 0 || lossy.type === "server_tool_use")
              request.onNativeSearchFailure?.({
                text: anthropicPresentation(payload.content ?? []).text,
                toolCalls: [],
                ...(searchCalls.length > 0 ? { searchCalls } : {}),
                nativeSearch: unknownPrivateToolMarker(),
              });
          } finally {
            throw failure;
          }
        }
        native?.setUsage(tokensOf(payload.usage ?? {}));
        native?.setFinal(payload.content ?? [], payload.stop_reason);
        if (payload.stop_reason === "refusal") budget.rejectProviderRefusal();
        const finishReason = finishOf(payload.stop_reason);
        if (
          finishReason === "stop" &&
          (payload.content ?? []).some((block) => block.type === "tool_use")
        )
          throw new ModelFailure("INVALID", "Anthropic 响应的结束原因与工具调用不一致");
        const toolCalls: ToolCallBlock[] = (
          finishReason === "tool_use" ? (payload.content ?? []) : []
        )
          .filter((block) => block.type === "tool_use")
          .map((block) => ({
            callId: block.id ?? "",
            name: block.name ?? "",
            arguments: JSON.stringify(checkedToolInput(block.input)),
          }));
        for (const call of toolCalls) toolInput(call.arguments);
        validateToolCalls(toolCalls);
        const ordinaryBlocks = payload.content ?? [];
        const carrier = native?.snapshot(finishReason !== "length");
        retainPrivateNativeTurn(bound, carrier, body);
        if (
          toolCalls.length > 0 &&
          ordinaryBlocks.some(
            (block) => block.type === "thinking" || block.type === "redacted_thinking",
          )
        ) {
          if (
            (carrier !== undefined && !carrier.replayable) ||
            !legalAnthropicContent(ordinaryBlocks, toolCalls)
          )
            throw new ModelFailure("INVALID", "Anthropic 工具思考原块不完整；工具未执行。");
          retainPrivateToolTurn({
            bound,
            source: nativeSearchSource(bound, this.endpoint(bound)),
            body,
            blocks: ordinaryBlocks,
            calls: toolCalls,
            content: anthropicPresentation(ordinaryBlocks).text,
          });
        }
        const searchCalls = searchFacts();
        if (finishReason === "pause" && !isNativePause(carrier))
          throw new ModelFailure("INVALID", "Anthropic暂停原块或工具状态不合法，本轮未完成。");
        budget.confirmUsage();
        budget.protocolComplete();
        return {
          text: anthropicPresentation(payload.content ?? []).text,
          toolCalls,
          ...(searchCalls.length > 0 ? { searchCalls } : {}),
          ...(carrier !== undefined ? { nativeSearch: carrier } : {}),
          usage: tokensOf(payload.usage ?? {}),
          finishReason,
          model: payload.model ?? bound.model,
          ...(typeof payload.model === "string" && payload.model.length > 0
            ? { reportedModel: payload.model }
            : {}),
        };
      } catch (error) {
        budget.reportFailure(error);
        const carrier = native?.snapshot(false);
        if (carrier) {
          let searchCalls: HostedSearchCall[];
          try {
            searchCalls = searchFacts();
          } catch {
            searchCalls = searchFacts();
          } // Flush only acquired states; never reparse a failed block.
          try {
            request.onNativeSearchFailure?.({
              text: anthropicPresentation(carrier.blocks).text,
              toolCalls: [],
              ...(searchCalls.length ? { searchCalls } : {}),
              nativeSearch: carrier,
            });
          } finally {
            throw error;
          }
        }
        throw error;
      }
    } catch (error) {
      budget.reportFailure(error);
      throw error;
    } finally {
      budget.endLogical(request.signal?.aborted ? "cancelled" : "response-incomplete");
    }
  }

  async *stream(bound: BoundModel, request: ModelRequest): AsyncIterable<NeutralStreamEvent> {
    request.signal?.throwIfAborted();
    const budget = new ModelRequestBudget(
      bound,
      this.body(bound, request, true),
      "max_tokens",
      this.capacityFor?.(bound),
      request.signal,
      request.assertBeforeSend,
    );
    try {
      request = { ...request, signal: budget.signal };
      const body = budget.body;
      assertImageRequestBody(request, body);
      const native = nativeSearchEnabled(request, "anthropic")
        ? new AnthropicNativeState(
            bound,
            this.endpoint(bound),
            (JSON.parse(body) as Record<string, unknown>).tools,
            request.nativeSearchContinuation !== undefined,
          )
        : undefined;
      let privateNative = request.tools?.some((tool) => !isHostedTool(tool))
        ? (native ??
          new AnthropicNativeState(
            bound,
            this.endpoint(bound),
            (JSON.parse(body) as Record<string, unknown>).tools,
          ))
        : undefined;
      let privateCaptureFailed = false;
      let privateReasoning = false;
      const response = await fetchWithRetry(
        bound,
        (fetchImpl, signal) =>
          fetchImpl(this.endpoint(bound), {
            method: "POST",
            headers: wireHeaders(bound),
            body,
            signal,
          }),
        this.fetchImpl,
        request.signal,
        budget,
        request.onPhysicalSend,
      );
      if (response.body === null) {
        budget.reportFailure(new ModelFailure("TRANSPORT", "无响应体"));
        budget.physicalDone();
        budget.finishAttempt("response-incomplete");
        yield {
          kind: "finish",
          reason: "error",
          failure: new ModelFailure("TRANSPORT", "无响应体"),
        };
        return;
      }
      const calls = new Map<
        number,
        ToolCallBlock & {
          args: string;
          initialInput: unknown;
          sawDelta: boolean;
          startSignature: string;
          closed: boolean;
          invalid?: boolean;
        }
      >();
      const searches = new AnthropicSearchState();
      const precision = new Map<
        number,
        {
          kind: "tool_use" | "server_tool_use";
          initialLoss: boolean;
          args: string;
          sawDelta: boolean;
          closed: boolean;
        }
      >();
      let precisionBytes = 0;
      let precisionFailure = false;
      const failureNativeEvents = (): readonly NeutralStreamEvent[] =>
        precisionFailure || [...precision.values()].some((item) => !item.closed)
          ? [{ kind: "native-search", payload: unknownPrivateToolMarker() }]
          : (native?.events(false) ?? []);
      const rememberUnconfirmedSearch = (event: StreamEvent): void => {
        const block = event.content_block;
        const index = event.index ?? 0;
        if (
          block?.type !== "server_tool_use" ||
          block.name !== "web_search" ||
          typeof block.id !== "string" ||
          block.id.length > 256 ||
          !Number.isSafeInteger(index) ||
          index < 0
        )
          return;
        try {
          // Retain only the observed identity, never the over-budget input.
          searches.accept({
            type: "content_block_start",
            index,
            content_block: { type: "server_tool_use", id: block.id, name: "web_search", input: {} },
          });
        } catch {
          // Preserve earlier facts when the identity conflicts.
        }
      };
      const discardUnfinishedSearchInputs = (): void => {
        for (const [index, item] of precision)
          if (item.kind === "server_tool_use" && !item.closed)
            searches.discardUnfinishedInput(index);
      };
      const reader = new SseReader(response.body, bound, request.signal, request.maxStreamBytes);
      let finished = false;
      let stopReason: string | undefined;
      let conflictingStopReason = false;
      let refusalSeen = false;
      let reportedModel: string | undefined;
      let finalUsageObserved = false;
      try {
        for (;;) {
          let event: SseEvent | undefined;
          let done = false;
          try {
            const next = await reader.read();
            done = next.done;
            event = next.value;
          } catch (error) {
            if (!request.signal?.aborted)
              budget.reportFailure(streamReadFailure(error, request.signal));
            budget.unknown(request.signal?.aborted ? "cancelled" : "response-incomplete");
            for (const event of failureNativeEvents()) yield event;
            discardUnfinishedSearchInputs();
            for (const search of searches.finish()) yield search;
            await budget.closeReader(reader, error);
            yield {
              kind: "finish",
              reason: "error",
              failure: streamReadFailure(error, request.signal),
            };
            return;
          }
          if (done) {
            budget.reportFailure(new ModelFailure("TRANSPORT", "模型流在完整协议终态前关闭"));
            budget.unknown("response-incomplete");
            for (const event of failureNativeEvents()) yield event;
            discardUnfinishedSearchInputs();
            for (const search of searches.finish()) yield search;
            await budget.closeReader(reader);
            if (!finished) {
              yield {
                kind: "finish",
                reason: "error",
                failure: new ModelFailure("TRANSPORT", "流在 message_stop 之前关闭"),
              };
            }
            return;
          }
          if (event === undefined) continue;
          let data: StreamEvent | undefined;
          try {
            data =
              event.data === undefined
                ? undefined
                : (parseAnthropicJson(event.data) as StreamEvent);
          } catch {
            throw new ModelFailure("INVALID", "Anthropic流包含损坏的JSON帧");
          }
          if (data === undefined) continue;
          const precisionIndex = data.index ?? 0;
          let finishPrecision: (() => void) | undefined;
          if (
            data.type === "content_block_start" &&
            (data.content_block?.type === "tool_use" ||
              data.content_block?.type === "server_tool_use")
          ) {
            if (
              !Number.isSafeInteger(precisionIndex) ||
              precisionIndex < 0 ||
              precisionIndex >= MAX_STREAM_TOOL_BLOCKS ||
              (!precision.has(precisionIndex) && precision.size >= MAX_STREAM_TOOL_BLOCKS)
            ) {
              precisionFailure = true;
              if (data.content_block.type === "server_tool_use") {
                rememberUnconfirmedSearch(data);
                throw invalidHostedInput();
              }
              throw new ModelFailure("INVALID", "Anthropic 工具输入块超出安全预算；未自动重试。");
            }
            const initialBytes = anthropicInputBytes(data.content_block);
            if (initialBytes > MAX_STREAM_TOOL_INPUT_BYTES - precisionBytes) {
              precisionFailure = true;
              if (data.content_block.type === "server_tool_use") {
                rememberUnconfirmedSearch(data);
                throw invalidHostedInput();
              }
              throw new ModelFailure(
                "INVALID",
                "Anthropic 工具输入超过16MiB安全预算；未自动重试。",
              );
            }
            precisionBytes += initialBytes;
            const existing = precision.get(precisionIndex);
            if (existing !== undefined)
              existing.initialLoss ||= hasLossyAnthropicBlock(data.content_block);
            else
              precision.set(precisionIndex, {
                kind: data.content_block.type,
                initialLoss: hasLossyAnthropicBlock(data.content_block),
                args: "",
                sawDelta: false,
                closed: false,
              });
          } else if (
            data.type === "content_block_delta" &&
            data.delta?.type === "input_json_delta"
          ) {
            const original = precision.get(precisionIndex);
            if (
              original !== undefined &&
              !original.closed &&
              typeof data.delta.partial_json === "string"
            ) {
              const size = Buffer.byteLength(data.delta.partial_json);
              if (size > MAX_STREAM_TOOL_INPUT_BYTES - precisionBytes) {
                precisionFailure = true;
                if (original.kind === "server_tool_use") {
                  searches.discardUnfinishedInput(precisionIndex);
                  throw invalidHostedInput();
                }
                throw new ModelFailure(
                  "INVALID",
                  "Anthropic 工具输入超过16MiB安全预算；未自动重试。",
                );
              }
              precisionBytes += size;
              original.sawDelta = true;
              original.args += data.delta.partial_json;
            }
          } else if (data.type === "content_block_stop") {
            const original = precision.get(precisionIndex);
            if (original !== undefined && !original.closed) {
              let lossy = original.initialLoss;
              let confirmed = !original.sawDelta;
              if (original.sawDelta) {
                let valid = false;
                try {
                  const input: unknown = JSON.parse(original.args);
                  valid = input !== null && typeof input === "object" && !Array.isArray(input);
                } catch {
                  // Existing tool validation owns malformed or unfinished JSON.
                }
                lossy = false;
                if (valid)
                  try {
                    lossy = !jsonNumbersRoundTrip(original.args);
                  } catch {
                    lossy = true;
                  }
                if (!valid && original.initialLoss && original.args.length === 0) lossy = true;
                confirmed = valid && !lossy;
              }
              if (lossy) {
                precisionFailure = true;
                if (original.kind === "server_tool_use") {
                  searches.discardUnfinishedInput(precisionIndex);
                  try {
                    for (const search of searches.accept(data)) yield search;
                  } catch {
                    // Keep the original precision failure and already-collected search facts.
                  }
                }
                throw original.kind === "server_tool_use"
                  ? invalidHostedInput()
                  : invalidToolInput();
              }
              if (confirmed)
                finishPrecision = () => {
                  original.closed = true;
                };
            }
          } else if (data.type === "message_stop") {
            const unresolved = [...precision.values()].find(
              (item) => item.initialLoss && !item.closed,
            );
            if (unresolved !== undefined) {
              precisionFailure = true;
              throw unresolved.kind === "server_tool_use"
                ? invalidHostedInput()
                : invalidToolInput();
            }
          }
          if (data.type === "message_start") budget.captureUsage(data.message?.usage);
          if (data.type === "message_delta") {
            budget.captureUsage(data.usage);
            if (typeof data.delta?.stop_reason === "string") {
              const reportedStopReason = data.delta.stop_reason;
              refusalSeen ||= reportedStopReason === "refusal";
              conflictingStopReason ||=
                stopReason !== undefined && stopReason !== reportedStopReason;
              stopReason ??= reportedStopReason;
              finalUsageObserved ||= typeof data.usage?.output_tokens === "number";
            }
          }
          if (data.type === "message_start") native?.setUsage(tokensOf(data.message?.usage ?? {}));
          if (data.type === "message_delta") native?.setUsage(tokensOf(data.usage ?? {}));
          if (data.type === "content_block_start") {
            const existing = calls.get(data.index ?? 0);
            if (existing !== undefined) {
              if (existing.closed || JSON.stringify(data.content_block) !== existing.startSignature)
                existing.invalid = true;
              continue;
            }
          }
          if (data.type === "content_block_delta" && data.delta?.type === "input_json_delta") {
            const call = calls.get(data.index ?? 0);
            if (call?.closed) call.invalid = true;
          }
          if (data.type === "message_stop") {
            if (refusalSeen) budget.rejectProviderRefusal(finalUsageObserved);
            if (conflictingStopReason) {
              if (finalUsageObserved) budget.confirmUsage();
              else budget.unknown("usage-incomplete");
              throw new ModelFailure("INVALID", "模型流包含互相冲突的结束原因，本轮未完成。");
            }
          }
          if (native?.accept(data) === false) continue;
          if (
            data.type === "content_block_start" &&
            ["thinking", "redacted_thinking"].includes(data.content_block?.type ?? "")
          )
            privateReasoning = true;
          if (
            data.type === "content_block_delta" &&
            ["thinking_delta", "signature_delta"].includes(data.delta?.type ?? "")
          )
            privateReasoning = true;
          if (privateNative !== undefined && privateNative !== native) {
            try {
              if (!privateNative.accept(data)) privateCaptureFailed = true;
            } catch {
              privateCaptureFailed = true;
              privateNative = undefined;
            }
          }
          finishPrecision?.();
          for (const search of searches.accept(data)) yield search;
          if (data.type === "content_block_start") {
            const block = data.content_block;
            if (block?.type === "text" && typeof block.text === "string") {
              yield { kind: "text-delta", text: block.text };
            } else if (block?.type === "tool_use") {
              calls.set(data.index ?? 0, {
                callId: block.id ?? "",
                name: block.name ?? "",
                arguments: "",
                args: "",
                initialInput: block.input,
                sawDelta: false,
                startSignature: JSON.stringify(block),
                closed: false,
              });
            }
          } else if (data.type === "content_block_delta") {
            if (data.delta?.type === "text_delta" && data.delta.text !== undefined) {
              yield { kind: "text-delta", text: data.delta.text };
            } else if (data.delta?.type === "input_json_delta") {
              const index = data.index ?? 0;
              const fnCall = calls.get(index);
              if (fnCall !== undefined) {
                if (fnCall.closed || typeof data.delta.partial_json !== "string")
                  fnCall.invalid = true;
                else {
                  fnCall.sawDelta = true;
                  fnCall.args += data.delta.partial_json;
                }
              }
            }
          } else if (data.type === "content_block_stop") {
            const index = data.index ?? 0;
            const fnCall = calls.get(index);
            if (fnCall !== undefined) {
              fnCall.closed = true;
              try {
                const input = fnCall.sawDelta
                  ? toolInput(fnCall.args)
                  : checkedToolInput(fnCall.initialInput);
                calls.set(index, { ...fnCall, arguments: JSON.stringify(input) });
              } catch {
                fnCall.invalid = true;
              }
            }
          } else if (data.type === "message_delta") {
            if (data.usage !== undefined) {
              yield { kind: "usage", usage: tokensOf(data.usage) };
            }
          } else if (data.type === "message_start") {
            if (typeof data.message?.model === "string" && data.message.model.length > 0)
              reportedModel = data.message.model;
            if (data.message?.usage !== undefined)
              yield { kind: "usage", usage: tokensOf(data.message.usage) };
          } else if (data.type === "message_stop") {
            const reason = finishOf(stopReason);
            if (reason === "stop" && calls.size > 0)
              throw new ModelFailure("INVALID", "Anthropic 响应的结束原因与工具调用不一致");
            if (reason === "pause" && !isNativePause(native?.snapshot(true)))
              throw new ModelFailure("INVALID", "Anthropic暂停原块或工具状态不合法，本轮未完成。");
            const toolCalls =
              reason === "tool_use"
                ? [...calls.entries()]
                    .sort((a, b) => a[0] - b[0])
                    .map(([, entry]) => {
                      if (!entry.closed || entry.invalid)
                        throw new ModelFailure("INVALID", "Anthropic 工具内容块或JSON参数未完成");
                      return {
                        callId: entry.callId,
                        name: entry.name,
                        arguments: entry.arguments,
                      };
                    })
                : [];
            for (const call of toolCalls) toolInput(call.arguments);
            validateToolCalls(toolCalls);
            if (privateReasoning && toolCalls.length > 0) {
              const blocks = privateNative?.toolBlocks();
              const carrier = native?.snapshot(true);
              if (
                privateCaptureFailed ||
                (carrier !== undefined && !carrier.replayable) ||
                blocks === undefined ||
                !legalAnthropicContent(blocks, toolCalls)
              )
                throw new ModelFailure("INVALID", "Anthropic 工具思考流不完整；工具未执行。");
              retainPrivateToolTurn({
                bound,
                source: nativeSearchSource(bound, this.endpoint(bound)),
                body,
                blocks,
                calls: toolCalls,
                content: anthropicPresentation(blocks).text,
              });
            }
            if (finalUsageObserved) budget.confirmUsage();
            else budget.unknown("usage-incomplete");
            if (reason === "length") discardUnfinishedSearchInputs();
            for (const event of native?.events(false) ?? []) yield event;
            for (const search of searches.finish()) yield search;
            budget.protocolComplete();
            await budget.closeReader(reader);
            request.signal?.throwIfAborted();
            for (const event of retainPrivateNativeEvents(
              bound,
              native?.events(reason !== "length") ?? [],
              body,
            ))
              yield event;
            for (const call of toolCalls) {
              request.signal?.throwIfAborted();
              yield { kind: "tool-call", call };
            }
            request.signal?.throwIfAborted();
            yield {
              kind: "finish",
              reason,
              ...(reportedModel === undefined ? {} : { reportedModel }),
            };
            finished = true;
            return;
          } else if (data.type === "error") {
            throw classifyModelFailure({ payload: data, source: bound });
          }
        }
      } catch (error) {
        budget.reportFailure(error);
        if (!budget.isFailure(error))
          budget.unknown(request.signal?.aborted ? "cancelled" : "response-incomplete");
        for (const event of failureNativeEvents()) yield event;
        discardUnfinishedSearchInputs();
        for (const search of searches.finish()) yield search;
        await budget.closeReader(reader, error);
        if (budget.isFailure(error)) throw error;
        yield {
          kind: "finish",
          reason: "error",
          failure: streamReadFailure(error, request.signal),
        };
      } finally {
        await budget.closeReader(reader);
      }
    } finally {
      budget.endLogical(request.signal?.aborted ? "cancelled" : "stream-abandoned");
    }
  }
}

function wireHeaders(bound: BoundModel): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(bound.apiKey.length > 0
      ? { "x-api-key": bound.apiKey, authorization: `Bearer ${bound.apiKey}` }
      : {}),
    "anthropic-version": "2023-06-01",
  };
}

/** Anthropic hosted web_search 声明：域表互斥，不得静默丢弃限制。 */
function toAnthropicWebSearchTool(tool: HostedToolSpec): Record<string, unknown> {
  const settings = tool.settings;
  if ((settings.allowedDomains?.length ?? 0) > 0 && (settings.blockedDomains?.length ?? 0) > 0) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] Anthropic的allowedDomains与blockedDomains互斥；请选择一张域表",
    );
  }
  const domains =
    settings.allowedDomains !== undefined && settings.allowedDomains.length > 0
      ? { allowed_domains: [...settings.allowedDomains] }
      : settings.blockedDomains !== undefined && settings.blockedDomains.length > 0
        ? { blocked_domains: [...settings.blockedDomains] }
        : {};
  const location = settings.userLocation;
  return {
    type: "web_search_20250305",
    name: "web_search",
    ...(settings.maxUses !== undefined ? { max_uses: settings.maxUses } : {}),
    ...domains,
    ...(location !== undefined
      ? {
          user_location: {
            type: "approximate",
            ...(location.city !== undefined ? { city: location.city } : {}),
            ...(location.region !== undefined ? { region: location.region } : {}),
            ...(location.country !== undefined ? { country: location.country } : {}),
            ...(location.timezone !== undefined ? { timezone: location.timezone } : {}),
          },
        }
      : {}),
  };
}

function finishOf(reason: string | undefined): NeutralResult["finishReason"] {
  if (reason === "tool_use") return "tool_use";
  if (reason === "pause_turn") return "pause";
  if (isAnthropicTruncation(reason)) return "length";
  if (reason === "end_turn" || reason === "stop_sequence") return "stop";
  throw new ModelFailure("INVALID", "Anthropic 结束原因缺失或不支持");
}

function toolInput(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
    if (!jsonNumbersRoundTrip(text)) throw invalidToolInput();
  } catch {
    throw invalidToolInput();
  }
  return checkedToolInput(value);
}

function invalidToolInput(): ModelFailure {
  return new ModelFailure(
    "INVALID",
    "Anthropic 工具参数格式无效或数值超出安全范围；未继续发送或执行该工具。",
  );
}

function invalidHostedInput(): ModelFailure {
  return new ModelFailure(
    "INVALID",
    "Anthropic 托管工具参数无法无损保留；远端执行状态需核对，未自动重试。",
  );
}

function checkedToolInput(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalidToolInput();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (
      typeof current === "number" &&
      (!Number.isFinite(current) || (Number.isInteger(current) && !Number.isSafeInteger(current)))
    )
      throw invalidToolInput();
    if (current !== null && typeof current === "object")
      for (const child of Object.values(current)) pending.push(child);
  }
  return value as Record<string, unknown>;
}

function tokensOf(usage: { input_tokens?: number; output_tokens?: number }): {
  inputTokens?: number;
  outputTokens?: number;
} {
  return {
    ...(typeof usage.input_tokens === "number" &&
    Number.isSafeInteger(usage.input_tokens) &&
    usage.input_tokens >= 0
      ? { inputTokens: usage.input_tokens }
      : {}),
    ...(typeof usage.output_tokens === "number" &&
    Number.isSafeInteger(usage.output_tokens) &&
    usage.output_tokens >= 0
      ? { outputTokens: usage.output_tokens }
      : {}),
  };
}

type WireMessage = { role: "user" | "assistant"; content: unknown };

interface MessagesResponse {
  type?: string;
  error?: { message?: string };
  model?: string;
  stop_reason?: string;
  content?: {
    [key: string]: unknown;
    type: string;
    text?: string;
    id?: string;
    name?: string;
    input?: unknown;
  }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

interface StreamEvent {
  type: string;
  index?: number;
  message?: { model?: string; usage?: { input_tokens?: number; output_tokens?: number } };
  content_block?: {
    type: string;
    text?: string;
    id?: string;
    name?: string;
    input?: unknown;
    tool_use_id?: string;
    content?: unknown;
  };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
}

interface SseEvent {
  data?: string;
}
