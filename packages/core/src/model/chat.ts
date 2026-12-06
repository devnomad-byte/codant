import type { EventSourceMessage } from "eventsource-parser";

import type {
  BoundModel,
  ModelRequest,
  ModelUsage,
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  ToolCallBlock,
  ToolSpec,
  WebSearchHostedSettings,
  WireAdapter,
} from "./types.js";
import { BIGMODEL_SEARCH_PROMPT, ModelFailure, ZAI_SEARCH_PROMPT, isHostedTool } from "./types.js";
import { classifyModelFailure } from "./failure.js";
import { imageDataUri } from "./image.js";
import { assertImageRequest, assertImageRequestBody } from "./image-request.js";
import { imageWireMessages } from "./image-tool-bridge.js";
import { fetchWithRetry, withAttribution } from "./http.js";
import type { FetchLike } from "./http.js";
import { SseReader, streamReadFailure } from "./sse.js";
import { validateToolCalls } from "./tool-calls.js";
import { ModelRequestBudget } from "./request-budget.js";
import type { ModelCapacityReference } from "./client.js";
import { captureChatReasoning, replayChatReasoning } from "./chat-reasoning.js";
import { ZhipuSearchObservationTracker } from "./zhipu-search-observation.js";

const MAX_CHAT_REASONING_BYTES = 16 * 1024 * 1024;

/** Chat Completions 适配器（DDD 05 §6）：唯一首版 wire；方言兜底照 kimi 坑实录。 */
export class ChatCompletionsAdapter implements WireAdapter {
  readonly wire = "openai-chat-completions" as const;
  readonly fetchImpl: FetchLike;

  constructor(
    fetchImpl: FetchLike = withAttribution(globalThis.fetch),
    private readonly capacityFor?: (bound: BoundModel) => ModelCapacityReference,
  ) {
    this.fetchImpl = fetchImpl;
  }

  private endpoint(bound: BoundModel): string {
    return `${bound.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  }

  private body(bound: BoundModel, request: ModelRequest, stream: boolean): Record<string, unknown> {
    assertImageRequest(bound, request);
    const body: Record<string, unknown> = {
      model: bound.model,
      messages: imageWireMessages(request.messages).map((message) =>
        toWireMessage(message, bound, this.endpoint(bound)),
      ),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
    // DDD18：函数工具与 hosted 工具分流——chat wire 只认智谱声明，其余 vendor 剥离（跨 wire 脱壳）。
    const functionTools: ToolSpec[] = [];
    const hostedEntries: unknown[] = [];
    for (const tool of request.tools ?? []) {
      if (isHostedTool(tool)) {
        if (tool.vendor === "zhipu") hostedEntries.push(toZhipuWebSearchTool(tool.settings));
        continue;
      }
      functionTools.push(tool);
    }
    const wireTools: unknown[] = [
      ...functionTools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          parameters: tool.parameters,
        },
      })),
      ...hostedEntries,
    ];
    if (wireTools.length > 0) {
      body.tools = wireTools;
      if (functionTools.length > 0) body.tool_choice = "auto";
    }
    if (request.jsonMode) {
      body.response_format =
        bound.provider === "lmstudio"
          ? {
              type: "json_schema",
              json_schema: {
                name: "json_response",
                strict: true,
                schema: { type: "object", additionalProperties: true },
              },
            }
          : { type: "json_object" };
    }
    const maxTokens = request.maxOutputTokens ?? bound.maxOutputTokens;
    if (maxTokens !== undefined) body[bound.chatMaxTokensField ?? "max_tokens"] = maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    return body;
  }

  async complete(bound: BoundModel, request: ModelRequest): Promise<NeutralResult> {
    request.signal?.throwIfAborted();
    const wireBody = this.body(bound, request, false);
    const observation = hasZhipuSearch(wireBody) ? new ZhipuSearchObservationTracker() : undefined;
    let physicalSend = false;
    const onPhysicalSend = (): void => {
      physicalSend = true;
      request.onPhysicalSend?.();
    };
    const budget = new ModelRequestBudget(
      bound,
      wireBody,
      bound.chatMaxTokensField ?? "max_tokens",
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
        onPhysicalSend,
      );
      const payload = (await budget.readJson(response)) as ChatCompletionResponse;
      if (observation !== undefined && payload !== null && Object.hasOwn(payload, "web_search"))
        observation.observe(payload.web_search);
      budget.captureUsage(payload.usage ?? payload.choices?.[0]?.usage);
      request.signal?.throwIfAborted();
      if (payload.error != null) throw classifyModelFailure({ payload, source: bound });
      const choice = payload.choices?.[0];
      if (choice?.finish_reason === "content_filter" || hasRefusal(choice?.message?.refusal))
        budget.rejectProviderRefusal();
      if (choice?.message === undefined) throw new ModelFailure("INVALID", "Chat 响应缺少 message");
      const finishReason = finishOf(choice.finish_reason);
      const usage = usageOf(payload, choice);
      const message = choice?.message;
      if (
        finishReason === "stop" &&
        message.tool_calls != null &&
        (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0)
      )
        throw new ModelFailure("INVALID", "Chat 响应的结束原因与工具调用不一致");
      const toolCalls: ToolCallBlock[] =
        (finishReason === "tool_use" ? message?.tool_calls : undefined)?.map((call) => ({
          callId: sanitizeCallId(call.id),
          name: call.function.name,
          arguments: call.function.arguments,
        })) ?? [];
      validateToolCalls(toolCalls);
      const reasoning = message?.reasoning_content;
      const chatReasoning = captureChatReasoning(
        bound,
        this.endpoint(bound),
        reasoning,
        finishReason,
      );
      budget.confirmUsage();
      budget.protocolComplete();
      return {
        text: message?.content ?? "",
        ...(typeof reasoning === "string" && reasoning.length > 0 ? { reasoning } : {}),
        ...(chatReasoning !== undefined ? { chatReasoning } : {}),
        ...(observation !== undefined
          ? { zhipuSearchObservation: observation.snapshot(finishReason !== "length") }
          : {}),
        toolCalls,
        usage: usage ?? {},
        finishReason,
        model: payload.model ?? bound.model,
        ...(typeof payload.model === "string" && payload.model.length > 0
          ? { reportedModel: payload.model }
          : {}),
      };
    } catch (error) {
      budget.reportFailure(error);
      if (observation !== undefined && physicalSend) {
        try {
          request.onNativeSearchFailure?.({
            text: "",
            toolCalls: [],
            zhipuSearchObservation: observation.snapshot(false),
          });
        } catch {
          // A local observer must not replace the original model failure.
        }
      }
      throw error;
    } finally {
      budget.endLogical(request.signal?.aborted ? "cancelled" : "response-incomplete");
    }
  }

  async *stream(bound: BoundModel, request: ModelRequest): AsyncIterable<NeutralStreamEvent> {
    request.signal?.throwIfAborted();
    const wireBody = this.body(bound, request, true);
    const observation = hasZhipuSearch(wireBody) ? new ZhipuSearchObservationTracker() : undefined;
    let physicalSend = false;
    let observationPublished = false;
    let omittedPending = false;
    const onPhysicalSend = (): void => {
      physicalSend = true;
      request.onPhysicalSend?.();
    };
    const budget = new ModelRequestBudget(
      bound,
      wireBody,
      bound.chatMaxTokensField ?? "max_tokens",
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
        onPhysicalSend,
      );
      if (observation !== undefined) {
        observationPublished = true;
        yield { kind: "zhipu-search-observation", observation: observation.snapshot(false) };
      }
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
      const assembler = new ToolCallAssembler();
      const reader = new SseReader(response.body, bound, request.signal, request.maxStreamBytes);
      let finishReason: string | undefined;
      let conflictingFinishReason = false;
      let refusalSeen = false;
      let reasoning: string | undefined;
      let reasoningBytes = 0;
      try {
        for (;;) {
          let sse: EventSourceMessage | undefined;
          let finished = false;
          try {
            const next = await reader.read();
            finished = next.done;
            sse = next.value;
          } catch (error) {
            if (!request.signal?.aborted)
              budget.reportFailure(streamReadFailure(error, request.signal));
            await budget.closeReader(reader, error);
            budget.unknown(request.signal?.aborted ? "cancelled" : "response-incomplete");
            if (observation !== undefined && omittedPending) {
              omittedPending = false;
              yield { kind: "zhipu-search-observation", observation: observation.snapshot(false) };
            }
            yield {
              kind: "finish",
              reason: "error",
              failure: streamReadFailure(error, request.signal),
            };
            return;
          }
          if (finished) {
            budget.reportFailure(new ModelFailure("TRANSPORT", "模型流在完整协议终态前关闭"));
            await budget.closeReader(reader);
            budget.unknown("response-incomplete");
            if (observation !== undefined && omittedPending) {
              omittedPending = false;
              yield { kind: "zhipu-search-observation", observation: observation.snapshot(false) };
            }
            yield {
              kind: "finish",
              reason: "error",
              failure: new ModelFailure("TRANSPORT", "流在 [DONE] 之前关闭"),
            };
            return;
          }
          if (sse === undefined || sse.data === undefined) continue;
          if (sse.data === "[DONE]") {
            if (refusalSeen) budget.rejectProviderRefusal();
            if (conflictingFinishReason) {
              budget.confirmUsage();
              throw new ModelFailure("INVALID", "模型流包含互相冲突的结束原因，本轮未完成。");
            }
            const reason = finishOf(finishReason);
            if (reason === "stop" && assembler.hasCalls)
              throw new ModelFailure("INVALID", "Chat 响应的结束原因与工具调用不一致");
            const calls = reason === "tool_use" ? assembler.flush() : [];
            validateToolCalls(calls);
            budget.confirmUsage();
            budget.protocolComplete();
            await budget.closeReader(reader);
            request.signal?.throwIfAborted();
            if (observation !== undefined) {
              omittedPending = false;
              yield {
                kind: "zhipu-search-observation",
                observation: observation.snapshot(reason !== "length"),
              };
            }
            for (const call of calls) {
              request.signal?.throwIfAborted();
              yield { kind: "tool-call", call };
            }
            request.signal?.throwIfAborted();
            const chatReasoning = captureChatReasoning(
              bound,
              this.endpoint(bound),
              reasoning,
              reason,
            );
            yield {
              kind: "finish",
              reason,
              ...(chatReasoning !== undefined ? { chatReasoning } : {}),
            };
            return;
          }
          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(sse.data) as StreamChunk;
          } catch {
            throw new ModelFailure("INVALID", "Chat 流包含损坏的 JSON 帧");
          }
          if (observation !== undefined && chunk !== null && Object.hasOwn(chunk, "web_search")) {
            if (observation.observe(chunk.web_search))
              yield { kind: "zhipu-search-observation", observation: observation.snapshot(false) };
            else omittedPending = true;
          }
          if (chunk.error != null) throw classifyModelFailure({ payload: chunk, source: bound });
          const choice = chunk.choices?.[0];
          budget.captureUsage(chunk.usage ?? choice?.usage);
          const usage = usageOf(chunk, choice);
          const delta = choice?.delta;
          const reportedFinishReason = choice?.finish_reason;
          refusalSeen ||= reportedFinishReason === "content_filter" || hasRefusal(delta?.refusal);
          if (reportedFinishReason != null) {
            conflictingFinishReason ||=
              finishReason !== undefined && finishReason !== reportedFinishReason;
            finishReason ??= reportedFinishReason;
          }
          if (
            observation !== undefined &&
            omittedPending &&
            (usage !== undefined ||
              (typeof delta?.content === "string" && delta.content.length > 0) ||
              (typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0))
          ) {
            omittedPending = false;
            yield { kind: "zhipu-search-omitted", omittedBatches: observation.omittedBatches };
          }
          if (usage !== undefined) yield { kind: "usage", usage };
          if (typeof delta?.content === "string" && delta.content.length > 0) {
            yield { kind: "text-delta", text: delta.content };
          }
          if (typeof delta?.reasoning_content === "string") {
            reasoningBytes += Buffer.byteLength(delta.reasoning_content);
            if (reasoningBytes > MAX_CHAT_REASONING_BYTES)
              throw new ModelFailure("INVALID", "模型推理超过安全预算，本次工具未执行。");
            reasoning = (reasoning ?? "") + delta.reasoning_content;
            if (delta.reasoning_content.length > 0)
              yield { kind: "reasoning-delta", text: delta.reasoning_content };
          }
          if (delta?.tool_calls !== undefined) assembler.push(delta.tool_calls);
        }
      } catch (error) {
        budget.reportFailure(error);
        await budget.closeReader(reader, error);
        if (budget.isFailure(error)) throw error;
        budget.unknown(request.signal?.aborted ? "cancelled" : "response-incomplete");
        if (observation !== undefined && omittedPending) {
          omittedPending = false;
          yield { kind: "zhipu-search-observation", observation: observation.snapshot(false) };
        }
        yield {
          kind: "finish",
          reason: "error",
          failure: streamReadFailure(error, request.signal),
        };
      } finally {
        await budget.closeReader(reader);
      }
    } catch (error) {
      if (observation !== undefined && physicalSend && (!observationPublished || omittedPending))
        yield { kind: "zhipu-search-observation", observation: observation.snapshot(false) };
      throw error;
    } finally {
      budget.endLogical(request.signal?.aborted ? "cancelled" : "stream-abandoned");
    }
  }
}

function hasZhipuSearch(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body.tools) &&
    body.tools.some(
      (tool: unknown) =>
        tool !== null && typeof tool === "object" && "type" in tool && tool.type === "web_search",
    )
  );
}

export function wireHeaders(bound: BoundModel): Record<string, string> {
  // DDD32 C：本地无鉴权（空 key）不发 Authorization——ollama/lmstudio 原生接受
  if (bound.apiKey.length === 0) {
    return { "content-type": "application/json" };
  }
  return { "content-type": "application/json", authorization: `Bearer ${bound.apiKey}` };
}

/** 智谱 hosted web_search 声明（DDD18 §6.1）：enable 恒 true；search_result=true 引用正文。 */
function toZhipuWebSearchTool(settings: WebSearchHostedSettings): Record<string, unknown> {
  const searchPrompt = settings.searchPrompt;
  if (
    searchPrompt !== undefined &&
    searchPrompt !== BIGMODEL_SEARCH_PROMPT &&
    searchPrompt !== ZAI_SEARCH_PROMPT
  ) {
    throw new ModelFailure("INVALID", "[web_search] 搜索结果提示不是认可的固定模板，未发送请求");
  }
  const engine = settings.engine;
  if (
    engine === undefined ||
    ![
      "search_std",
      "search_pro",
      "search_pro_sogou",
      "search_pro_quark",
      "search_pro_jina",
    ].includes(engine)
  ) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] GLM Chat须明确指定原生search_engine；请通过搜索plan选择厂商引擎",
    );
  }
  const allowed = settings.allowedDomains ?? [];
  if (
    (settings.blockedDomains?.length ?? 0) > 0 ||
    allowed.length > 1 ||
    (settings.userLocation !== undefined && Object.keys(settings.userLocation).length > 0)
  ) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] GLM Chat仅支持一项allowedDomains，不支持blockedDomains或userLocation；不能省略限制",
    );
  }
  const quark = engine === "search_pro_quark";
  if (quark && (allowed.length > 0 || settings.count !== undefined)) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] Quark不支持域限制或count；请选用支持这些参数的引擎",
    );
  }
  if (
    settings.count !== undefined &&
    (!Number.isInteger(settings.count) ||
      settings.count < 1 ||
      settings.count > 50 ||
      (engine === "search_pro_sogou" && settings.count % 10 !== 0))
  ) {
    throw new ModelFailure("INVALID", "[web_search] count须为1–50整数，Sogou只支持10/20/30/40/50");
  }
  if (
    settings.recency !== undefined &&
    !["oneDay", "oneWeek", "oneMonth", "oneYear", "noLimit"].includes(settings.recency)
  ) {
    throw new ModelFailure(
      "INVALID",
      "[web_search] GLM Chat不支持该recency；请选择oneDay/oneWeek/oneMonth/oneYear/noLimit",
    );
  }
  return {
    type: "web_search",
    web_search: {
      enable: true,
      search_result: true,
      search_engine: engine,
      ...(searchPrompt === undefined ? {} : { search_prompt: searchPrompt }),
      ...(settings.count !== undefined ? { count: settings.count } : {}),
      ...(allowed.length > 0 ? { search_domain_filter: allowed[0] } : {}),
      ...(settings.recency !== undefined && settings.recency !== "noLimit"
        ? { search_recency_filter: settings.recency }
        : {}),
      ...(settings.contentSize !== undefined ? { content_size: settings.contentSize } : {}),
    },
  };
}

function toWireMessage(
  message: NeutralMessage,
  bound: BoundModel,
  endpoint: string,
): Record<string, unknown> {
  // DDD26：user 消息图片数组 → OpenAI 兼容 image_url 块（智谱/Kimi/DeepSeek 同形）
  if (message.role === "user" && typeof message.content !== "string") {
    const blocks: unknown[] = [];
    for (const part of message.content) {
      if (part.type === "text" && part.text.length > 0) {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "image") {
        // Moonshot's documented default image input carries only the URL.
        const detail =
          part.detail === "auto" &&
          (endpoint === "https://api.moonshot.ai/v1/chat/completions" ||
            endpoint === "https://api.moonshot.cn/v1/chat/completions")
            ? undefined
            : part.detail;
        blocks.push({
          type: "image_url",
          image_url: {
            url: imageDataUri(part),
            ...(detail !== undefined ? { detail } : {}),
          },
        });
      }
    }
    return { role: "user", content: blocks.length > 0 ? blocks : "" };
  }
  if (message.role === "assistant") {
    const wire: Record<string, unknown> = { role: "assistant", content: message.content };
    const reasoning = replayChatReasoning(message.chatReasoning, bound, endpoint);
    if (reasoning !== undefined) wire.reasoning_content = reasoning;
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      wire.tool_calls = message.toolCalls.map((call) => ({
        id: call.callId,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    return wire;
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId,
      ...(message.name !== undefined ? { name: message.name } : {}),
      content: message.content,
    };
  }
  return { role: message.role, content: message.content };
}

/** kimi 坑#3：usage 可能藏在 choices[0].usage（Moonshot 方言）——双位置兜底。 */
function usageOf(
  payload: { usage?: UsageShape },
  choice: { usage?: UsageShape } | undefined,
): ModelUsage | undefined {
  const usage = payload.usage ?? choice?.usage;
  if (usage === undefined) return undefined;
  const input = usage.prompt_tokens;
  const output = usage.completion_tokens;
  const result: ModelUsage = {
    ...(typeof input === "number" ? { inputTokens: input } : {}),
    ...(typeof output === "number" ? { outputTokens: output } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

function finishOf(reason: string | null | undefined): NeutralResult["finishReason"] {
  if (reason === "tool_calls") return "tool_use";
  if (reason === "length") return "length";
  if (reason === "stop") return "stop";
  throw new ModelFailure("INVALID", "Chat 结束原因缺失或不支持");
}

function hasRefusal(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

/** kimi 坑：tool_call_id 各厂商长度/字符集不一，sanitize 到 64 安全字符。 */
function sanitizeCallId(id: string | undefined): string {
  const cleaned = (id ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return cleaned;
}

/** tool_call 流式增量按 index 归一拼装（M04）。 */
class ToolCallAssembler {
  #calls: Map<number, { callId?: string; name?: string; args: string }> = new Map();

  get hasCalls(): boolean {
    return this.#calls.size > 0;
  }

  push(deltas: StreamToolCall[]): void {
    for (const delta of deltas) {
      const index = delta.index ?? 0;
      const entry = this.#calls.get(index) ?? { args: "" };
      if (delta.id !== undefined) entry.callId = sanitizeCallId(delta.id);
      if (delta.function?.name !== undefined && delta.function.name.length > 0) {
        entry.name = delta.function.name;
      }
      if (delta.function?.arguments !== undefined) entry.args += delta.function.arguments;
      this.#calls.set(index, entry);
    }
  }

  flush(): ToolCallBlock[] {
    const calls: ToolCallBlock[] = [];
    for (const [, entry] of [...this.#calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (entry.name !== undefined) {
        calls.push({
          callId: entry.callId ?? "",
          name: entry.name,
          arguments: entry.args,
        });
      } else throw new ModelFailure("INVALID", "Chat 工具调用缺少名称");
    }
    this.#calls.clear();
    return calls;
  }
}

interface UsageShape {
  prompt_tokens?: number;
  completion_tokens?: number;
}

interface StreamToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface StreamChunk {
  web_search?: unknown;
  model?: string;
  choices?: {
    finish_reason?: string | null;
    usage?: UsageShape;
    delta?: {
      content?: string | null;
      refusal?: string | null;
      reasoning_content?: string | null;
      tool_calls?: StreamToolCall[];
    };
  }[];
  usage?: UsageShape;
  error?: { message?: string; code?: string };
}

interface ChatCompletionResponse {
  web_search?: unknown;
  error?: { message?: string };
  model?: string;
  choices?: {
    finish_reason?: string | null;
    message?: {
      content?: string;
      refusal?: string | null;
      reasoning_content?: string;
      tool_calls?: { id?: string; function: { name: string; arguments: string } }[];
    };
    usage?: UsageShape;
  }[];
  usage?: UsageShape;
}
