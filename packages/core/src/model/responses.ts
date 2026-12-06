import { isDeepStrictEqual } from "node:util";
import type {
  BoundModel,
  HostedSearchCall,
  HostedToolSpec,
  ModelRequest,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  ToolCallBlock,
  WireAdapter,
} from "./types.js";
import { ModelFailure, isHostedTool } from "./types.js";
import { classifyModelFailure } from "./failure.js";
import { imageDataUri } from "./image.js";
import { assertImageRequest, assertImageRequestBody } from "./image-request.js";
import { imageWireMessages } from "./image-tool-bridge.js";
import { fetchWithRetry, withAttribution } from "./http.js";
import type { FetchLike } from "./http.js";
import { SseReader, streamReadFailure } from "./sse.js";
import { validateToolCalls } from "./tool-calls.js";
import { ModelRequestBudget } from "./request-budget.js";
import { isOwnedPostToolHook } from "../context/history-view.js";
import type { ModelCapacityReference } from "./client.js";
import { collectUsage, usageTotals } from "./budget-usage.js";
import { ResponsesSearchState } from "./responses-search.js";
import {
  activePrivateToolMessages,
  assertNativeContinuationAvailable,
  nativeSearchEnabled,
  nativeSearchSource,
  replayNativeSearch,
} from "./native-search.js";
import {
  hasPrivateToolMessage,
  restorePrivateToolTurn,
  retainPrivateNativeEvents,
  retainPrivateNativeTurn,
  retainPrivateToolTurn,
} from "./tool-continuation.js";
import {
  ResponsesNativeState,
  legalResponsesOutput,
  responsesPresentation,
} from "./responses-native.js";

/**
 * openai-responses 适配器（DDD 05 v1.2 + DDD18 web_search）：Codex `codex-api` Responses
 * 客户端与 kimi openai-responses requester 为蓝本。无服务端会话状态（不使用 previous_response_id）。
 * DDD18：hosted搜索、真实原块与引用采集、完整来源守卫后的有序回放。
 */
export class OpenAIResponsesAdapter implements WireAdapter {
  readonly wire = "openai-responses" as const;
  readonly fetchImpl: FetchLike;

  constructor(
    fetchImpl: FetchLike = withAttribution(globalThis.fetch),
    private readonly capacityFor?: (bound: BoundModel) => ModelCapacityReference,
  ) {
    this.fetchImpl = fetchImpl;
  }

  private endpoint(bound: BoundModel): string {
    return `${bound.baseUrl.replace(/\/+$/, "")}/responses`;
  }

  private body(bound: BoundModel, request: ModelRequest, stream: boolean): Record<string, unknown> {
    assertNativeContinuationAvailable(request.messages);
    assertImageRequest(bound, request);
    if (nativeSearchEnabled(request, "openai") && !nativeSearchSource(bound, this.endpoint(bound)))
      throw new ModelFailure(
        "INVALID",
        "原生搜索端点不能含凭证、查询参数或片段，且必须为HTTP(S)。",
      );
    const system: string[] = [];
    const input: unknown[] = [];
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
    const replaySlots: {
      index: number;
      count: number;
      message: Extract<(typeof request.messages)[number], { role: "assistant" }>;
    }[] = [];
    for (const message of imageWireMessages(request.messages)) {
      if (message.role === "system") {
        if (trailingHooks.has(message)) input.push({ role: "user", content: message.content });
        else system.push(message.content);
        continue;
      }
      if (message.role === "assistant") {
        const native = replayNativeSearch(message, bound, request, this.endpoint(bound), "openai");
        if (
          !privateTurns.has(message) &&
          native?.wire === "openai-responses" &&
          legalResponsesOutput(native.blocks, message.toolCalls ?? [])
        ) {
          input.push(...native.blocks);
          continue;
        }
        const start = input.length;
        if (message.content.length > 0) input.push({ role: "assistant", content: message.content });
        for (const call of message.toolCalls ?? []) {
          input.push({
            type: "function_call",
            call_id: call.callId,
            name: call.name,
            arguments: call.arguments,
          });
        }
        if (privateTurns.has(message) && hasPrivateToolMessage(message))
          replaySlots.push({ index: start, count: input.length - start, message });
        continue;
      }
      if (message.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: message.toolCallId,
          output: message.content,
        });
        continue;
      }
      // DDD26：user 图片数组 → input_image 块；纯字符串照旧
      if (typeof message.content !== "string") {
        const blocks: unknown[] = [];
        for (const part of message.content) {
          if (part.type === "text" && part.text.length > 0) {
            blocks.push({ type: "input_text", text: part.text });
          } else if (part.type === "image") {
            blocks.push({
              type: "input_image",
              image_url: imageDataUri(part),
              ...(part.detail !== undefined ? { detail: part.detail } : {}),
            });
          }
        }
        input.push({ role: "user", content: blocks.length > 0 ? blocks : "" });
        continue;
      }
      input.push({ role: "user", content: message.content });
    }
    const body: Record<string, unknown> = { model: bound.model, input, stream };
    if (system.length > 0) body.instructions = system.join("\n\n");
    const wireTools: unknown[] = [];
    for (const tool of request.tools ?? []) {
      if (isHostedTool(tool)) {
        if (tool.vendor === "openai") wireTools.push(toOpenAiWebSearchTool(tool));
        continue; // 其他 vendor 的 hosted 条目在 responses wire 上剥离（跨 wire 脱壳）
      }
      wireTools.push({
        type: "function",
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        parameters: tool.parameters,
      });
    }
    if (wireTools.length > 0) body.tools = wireTools;
    if (nativeSearchEnabled(request, "openai")) body.include = ["web_search_call.action.sources"];
    if (request.jsonMode) body.text = { format: { type: "json_object" } };
    const maxTokens = request.maxOutputTokens ?? bound.maxOutputTokens;
    if (maxTokens !== undefined) body.max_output_tokens = maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    body.max_output_tokens ??= 8192;
    let shift = 0;
    for (const slot of replaySlots) {
      const before = input.length;
      restorePrivateToolTurn({
        bound,
        source: nativeSearchSource(bound, this.endpoint(bound)),
        body,
        field: "input",
        index: slot.index + shift,
        count: slot.count,
        message: slot.message,
      });
      shift += input.length - before;
    }
    return body;
  }

  async complete(bound: BoundModel, request: ModelRequest): Promise<NeutralResult> {
    request.signal?.throwIfAborted();
    const budget: ModelRequestBudget = new ModelRequestBudget(
      bound,
      this.body(bound, request, false),
      "max_output_tokens",
      this.capacityFor?.(bound),
      request.signal,
      request.assertBeforeSend,
    );
    try {
      request = { ...request, signal: budget.signal };
      const body = budget.body;
      assertImageRequestBody(request, body);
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
      const payload = (await budget.readJson(response)) as ResponsesPayload;
      budget.captureUsage(payload.usage);
      const native = nativeSearchEnabled(request, "openai")
        ? new ResponsesNativeState(bound, this.endpoint(bound))
        : undefined;
      const searches = new ResponsesSearchState();
      let searchCalls: HostedSearchCall[] = [];
      try {
        native?.setFinal(payload.output ?? []);
        request.signal?.throwIfAborted();
        const reason = finishOf(payload, bound);
        if (reason === "refused") budget.rejectProviderRefusal();
        const text = responsesPresentation(payload.output ?? []).text;
        const toolCalls = reason === "stop" ? functionCalls(payload.output ?? []) : [];
        const ordinaryBlocks = payload.output ?? [];
        const carrier = native?.snapshot(reason === "stop");
        retainPrivateNativeTurn(bound, carrier, body);
        if (toolCalls.length > 0 && ordinaryBlocks.some((item) => item.type === "reasoning")) {
          if (
            (carrier !== undefined && !carrier.replayable) ||
            !legalResponsesOutput(ordinaryBlocks, toolCalls)
          )
            throw new ModelFailure("INVALID", "Responses 工具思考原块不完整；工具未执行。");
          retainPrivateToolTurn({
            bound,
            source: nativeSearchSource(bound, this.endpoint(bound)),
            body,
            blocks: ordinaryBlocks,
            calls: toolCalls,
            content: text,
          });
        }
        searchCalls = searches
          .finish(payload.output ?? [])
          .flatMap((event) => (event.kind === "hosted-search-end" ? [event.call] : []));
        budget.confirmUsage();
        budget.protocolComplete();
        return {
          text,
          toolCalls,
          ...(searchCalls.length > 0 ? { searchCalls } : {}),
          ...(carrier !== undefined ? { nativeSearch: carrier } : {}),
          usage: {
            ...(typeof payload.usage?.input_tokens === "number"
              ? { inputTokens: payload.usage.input_tokens }
              : {}),
            ...(typeof payload.usage?.output_tokens === "number"
              ? { outputTokens: payload.usage.output_tokens }
              : {}),
          },
          finishReason: toolCalls.length > 0 ? "tool_use" : reason,
          model: payload.model ?? bound.model,
          ...(typeof payload.model === "string" && payload.model.length > 0
            ? { reportedModel: payload.model }
            : {}),
        };
      } catch (error) {
        budget.reportFailure(error);
        const carrier = native?.snapshot(false);
        if (carrier) {
          try {
            searchCalls = searches
              .finish(payload.output ?? [])
              .flatMap((event) => (event.kind === "hosted-search-end" ? [event.call] : []));
          } catch {
            searchCalls = searches
              .finish()
              .flatMap((event) => (event.kind === "hosted-search-end" ? [event.call] : []));
          }
          try {
            request.onNativeSearchFailure?.({
              text: responsesPresentation(carrier.blocks).text,
              toolCalls: [],
              ...(searchCalls.length ? { searchCalls } : {}),
              nativeSearch: carrier,
            });
          } finally {
            throw error; // A receiver failure must not replace the original model/cancellation cause.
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
    const budget: ModelRequestBudget = new ModelRequestBudget(
      bound,
      this.body(bound, request, true),
      "max_output_tokens",
      this.capacityFor?.(bound),
      request.signal,
      request.assertBeforeSend,
    );
    try {
      request = { ...request, signal: budget.signal };
      const body = budget.body;
      assertImageRequestBody(request, body);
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
      const reader = new SseReader(response.body, bound, request.signal, request.maxStreamBytes);
      const searches = new ResponsesSearchState();
      const native = nativeSearchEnabled(request, "openai")
        ? new ResponsesNativeState(bound, this.endpoint(bound))
        : undefined;
      let privateNative = request.tools?.some((tool) => !isHostedTool(tool))
        ? (native ?? new ResponsesNativeState(bound, this.endpoint(bound)))
        : undefined;
      let privateCaptureFailed = false;
      let privateReasoning = false;
      const pendingCalls = new Map<string, ToolCallBlock>();
      let conflictingCalls = false;
      let refusalSeen = false;
      let finished = false;
      try {
        for (;;) {
          let line: string | undefined;
          let done = false;
          try {
            const next = await reader.read();
            done = next.done;
            line = next.value?.data;
          } catch (error) {
            if (!request.signal?.aborted)
              budget.reportFailure(streamReadFailure(error, request.signal));
            budget.unknown(request.signal?.aborted ? "cancelled" : "response-incomplete");
            for (const event of native?.events(false) ?? []) yield event;
            for (const searchEvent of searches.finish()) yield searchEvent;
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
            for (const event of native?.events(false) ?? []) yield event;
            await budget.closeReader(reader);
            for (const searchEvent of searches.finish()) yield searchEvent;
            if (!finished) {
              yield {
                kind: "finish",
                reason: "error",
                failure: new ModelFailure("TRANSPORT", "流在 response.completed 之前关闭"),
              };
            }
            return;
          }
          if (line === undefined || line.length === 0) continue;
          let event: ResponsesStreamEvent;
          try {
            event = JSON.parse(line) as ResponsesStreamEvent;
          } catch {
            throw new ModelFailure("INVALID", "Responses 流包含损坏的 JSON 帧");
          }
          budget.captureUsage(event.response?.usage);
          refusalSeen ||=
            event.type === "response.refusal.delta" ||
            event.type === "response.refusal.done" ||
            ((event.type === "response.content_part.added" ||
              event.type === "response.content_part.done") &&
              event.part?.type === "refusal") ||
            ((event.type === "response.output_item.added" ||
              event.type === "response.output_item.done") &&
              hasRefusalPart(event.item));
          if (native?.accept(event) === false) continue;
          if (
            event.item?.type === "reasoning" ||
            event.type.startsWith("response.reasoning_") ||
            (Array.isArray(event.response?.output) &&
              event.response.output.some((item) => item.type === "reasoning"))
          )
            privateReasoning = true;
          if (privateNative !== undefined && privateNative !== native) {
            try {
              if (!privateNative.accept(event)) privateCaptureFailed = true;
            } catch {
              privateCaptureFailed = true;
              privateNative = undefined;
            }
          }
          for (const searchEvent of searches.accept(event)) yield searchEvent;
          if (event.type === "response.output_text.delta" && event.delta !== undefined) {
            yield { kind: "text-delta", text: event.delta };
          } else if (
            event.type === "response.output_item.done" &&
            event.item?.type === "function_call"
          ) {
            const call = functionCall(event.item);
            const previous = pendingCalls.get(call.callId);
            if (previous !== undefined && !sameFunctionCall(previous, call))
              conflictingCalls = true;
            pendingCalls.set(call.callId, call);
          } else if (
            ["response.completed", "response.failed", "response.incomplete", "error"].includes(
              event.type,
            )
          ) {
            let reason: NeutralResult["finishReason"] = "stop";
            let failure: unknown;
            const outputItems = event.response?.output ?? [];
            const financial = collectUsage(event.response?.usage);
            const hasTerminalUsage =
              financial.valid && usageTotals(bound.wire, financial.raw) !== undefined;
            let calls: ToolCallBlock[] = [];
            try {
              if (event.type === "error")
                throw classifyModelFailure({ payload: event, source: bound });
              const status = event.type.slice("response.".length);
              if (event.response?.status !== undefined && event.response.status !== status)
                throw new ModelFailure("INVALID", "Responses 终态事件与状态冲突");
              const terminal = finishOf({ ...event.response, status }, bound, refusalSeen);
              if (terminal === "refused") budget.rejectProviderRefusal(hasTerminalUsage);
              reason = terminal;
              if (reason === "stop") {
                const finalOutput = event.response?.output;
                if (finalOutput === undefined) {
                  calls = [...pendingCalls.values()];
                  validateToolCalls(calls);
                } else if (Array.isArray(finalOutput)) {
                  calls = functionCalls(finalOutput);
                }
                const byId = new Map(calls.map((call) => [call.callId, call]));
                if (
                  conflictingCalls ||
                  (finalOutput !== undefined && !Array.isArray(finalOutput)) ||
                  byId.size !== calls.length ||
                  [...pendingCalls.values()].some(
                    (call) => !sameFunctionCall(call, byId.get(call.callId)),
                  )
                ) {
                  if (hasTerminalUsage) budget.confirmUsage();
                  throw new ModelFailure(
                    "INVALID",
                    "Responses 工具调用终态不一致，本次响应的本地工具批未派发。",
                  );
                }
              }
            } catch (error) {
              budget.reportFailure(error);
              failure = error;
            }
            if (failure !== undefined) budget.unknown("response-incomplete");
            else if (hasTerminalUsage) budget.confirmUsage();
            else budget.unknown("usage-incomplete");
            for (const event of native?.events(false) ?? []) yield event;
            try {
              for (const searchEvent of searches.finish(outputItems)) yield searchEvent;
            } catch (error) {
              failure ??= error;
              for (const searchEvent of searches.finish()) yield searchEvent;
            }
            if (failure === undefined && privateReasoning && calls.length > 0) {
              try {
                const blocks = privateNative?.toolBlocks();
                const carrier = native?.snapshot(true);
                if (
                  privateCaptureFailed ||
                  (carrier !== undefined && !carrier.replayable) ||
                  blocks === undefined ||
                  !legalResponsesOutput(blocks, calls)
                )
                  throw new ModelFailure("INVALID", "Responses 工具思考流不完整；工具未执行。");
                retainPrivateToolTurn({
                  bound,
                  source: nativeSearchSource(bound, this.endpoint(bound)),
                  body,
                  blocks,
                  calls,
                  content: responsesPresentation(blocks).text,
                });
              } catch (error) {
                budget.reportFailure(error);
                failure = error;
              }
            }
            if (failure === undefined) budget.protocolComplete();
            await budget.closeReader(reader, failure);
            const usage = event.response?.usage;
            if (usage !== undefined) {
              yield {
                kind: "usage",
                usage: {
                  ...(typeof usage.input_tokens === "number"
                    ? { inputTokens: usage.input_tokens }
                    : {}),
                  ...(typeof usage.output_tokens === "number"
                    ? { outputTokens: usage.output_tokens }
                    : {}),
                },
              };
            }
            if (failure !== undefined) throw failure;
            request.signal?.throwIfAborted();
            if (reason === "stop") {
              for (const event of retainPrivateNativeEvents(
                bound,
                native?.events(true) ?? [],
                body,
              ))
                yield event;
              for (const call of calls) {
                request.signal?.throwIfAborted();
                yield { kind: "tool-call", call };
              }
              request.signal?.throwIfAborted();
              yield {
                kind: "finish",
                reason: calls.length > 0 ? "tool_use" : "stop",
                ...(typeof event.response?.model === "string" && event.response.model.length > 0
                  ? { reportedModel: event.response.model }
                  : {}),
              };
            } else {
              request.signal?.throwIfAborted();
              yield {
                kind: "finish",
                reason,
                ...(typeof event.response?.model === "string" && event.response.model.length > 0
                  ? { reportedModel: event.response.model }
                  : {}),
              };
            }
            finished = true;
            return;
          }
        }
      } catch (error) {
        budget.reportFailure(error);
        if (!budget.isFailure(error))
          budget.unknown(request.signal?.aborted ? "cancelled" : "response-incomplete");
        for (const event of native?.events(false) ?? []) yield event;
        for (const searchEvent of searches.finish()) yield searchEvent;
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
    ...(bound.apiKey.length > 0 ? { authorization: `Bearer ${bound.apiKey}` } : {}),
  };
}

/** OpenAI hosted web_search 声明（DDD18 §6.2；codex 私有的 external/indexed 字段不抄）。 */
function toOpenAiWebSearchTool(tool: HostedToolSpec): Record<string, unknown> {
  const settings = tool.settings;
  const filters: Record<string, unknown> = {};
  if (settings.allowedDomains !== undefined && settings.allowedDomains.length > 0) {
    filters.allowed_domains = [...settings.allowedDomains];
  }
  if (settings.blockedDomains !== undefined && settings.blockedDomains.length > 0) {
    filters.blocked_domains = [...settings.blockedDomains];
  }
  const location = settings.userLocation;
  return {
    type: "web_search",
    ...(settings.contextSize !== undefined ? { search_context_size: settings.contextSize } : {}),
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
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
  };
}

function finishOf(
  payload: ResponsesPayload,
  bound: BoundModel,
  refusalSeen = false,
): NeutralResult["finishReason"] | "refused" {
  if (payload.status === "failed" || payload.error != null)
    throw classifyModelFailure({ payload, source: bound }, "SERVER");
  if (payload.status === "completed" || payload.status === "incomplete") {
    if (refusalSeen || (Array.isArray(payload.output) && payload.output.some(hasRefusalPart)))
      return "refused";
    if (payload.status === "completed") return "stop";
    if (payload.incomplete_details?.reason === "content_filter") return "refused";
    if (payload.incomplete_details?.reason === "max_output_tokens") return "length";
  }
  throw new ModelFailure("INVALID", "Responses 未正常结束或结束状态不受支持");
}

type OutputItem = NonNullable<ResponsesPayload["output"]>[number];
function hasRefusalPart(item: OutputItem | undefined): boolean {
  return (
    item?.type === "message" &&
    Array.isArray(item.content) &&
    item.content.some((part) => part?.type === "refusal")
  );
}

function functionCalls(items: readonly OutputItem[]): ToolCallBlock[] {
  const calls = items.filter((item) => item.type === "function_call").map(functionCall);
  validateToolCalls(calls);
  return calls;
}

function functionCall(item: OutputItem): ToolCallBlock {
  return {
    callId: item.call_id ?? "",
    name: item.name ?? "",
    arguments: item.arguments ?? "",
  };
}

function sameFunctionCall(first: ToolCallBlock, second: ToolCallBlock | undefined): boolean {
  if (second === undefined || first.name !== second.name) return false;
  if (first.arguments === second.arguments) return true;
  try {
    validateToolCalls([first, second]);
    return isDeepStrictEqual(JSON.parse(first.arguments), JSON.parse(second.arguments));
  } catch {
    return false;
  }
}

interface ResponsesPayload {
  status?: string;
  incomplete_details?: { reason?: string };
  error?: { message?: string };
  model?: string;
  output?: {
    [key: string]: unknown;
    type: string;
    content?: { type: string; text?: string }[];
    call_id?: string;
    name?: string;
    arguments?: string;
    id?: string;
    status?: string;
    action?: unknown;
  }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

interface ResponsesStreamEvent {
  [key: string]: unknown;
  type: string;
  item_id?: unknown;
  output_index?: unknown;
  delta?: string;
  message?: string;
  error?: { message?: string };
  item?: OutputItem;
  part?: { type?: string };
  response?: ResponsesPayload;
}
