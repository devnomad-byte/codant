import { nativeSearchSchema } from "../context/native-search-schema.js";
import { ModelFailure } from "./types.js";
import type {
  BoundModel,
  ModelUsage,
  NativeSearchPayload,
  NeutralStreamEvent,
  ToolCallBlock,
} from "./types.js";
import { nativeSearchSource } from "./native-search.js";
import { publicSourceLink } from "./native-citations.js";
import { validateToolCalls } from "./tool-calls.js";

export function isAnthropicTruncation(reason: string | undefined): boolean {
  return reason === "max_tokens" || reason === "model_context_window_exceeded";
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const invalid = (): never => {
  throw new ModelFailure("INVALID", "Anthropic原内容块位置、类型、引用或收束不合法");
};
function legalCitation(value: unknown): boolean {
  const citation = object(value);
  return (
    text(citation?.type) &&
    (citation.type !== "web_search_result_location" ||
      (typeof citation.url === "string" &&
        text(citation.encrypted_index) &&
        typeof citation.cited_text === "string" &&
        (typeof citation.title === "string" || citation.title === null)))
  );
}

/** Known Messages blocks, without rebuilding or dropping their opaque JSON fields. */
export function legalAnthropicContent(
  blocks: readonly Record<string, unknown>[],
  calls?: readonly ToolCallBlock[],
  previousServers?: ReadonlyMap<string, boolean>,
): boolean {
  if (blocks.length === 0 || blocks.length > 256) return false;
  const ids = new Set<string>();
  const resultIds = new Set<string>();
  const servers = new Map(previousServers);
  const functions: Record<string, unknown>[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (
        typeof block.text !== "string" ||
        (block.citations !== undefined &&
          block.citations !== null &&
          (!Array.isArray(block.citations) || !block.citations.every(legalCitation)))
      )
        return false;
    } else if (block.type === "thinking") {
      if (
        typeof block.thinking !== "string" ||
        typeof block.signature !== "string" ||
        block.signature.length === 0
      )
        return false;
    } else if (block.type === "redacted_thinking") {
      if (typeof block.data !== "string" || block.data.length === 0) return false;
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      if (!text(block.id) || ids.has(block.id) || !text(block.name) || !object(block.input))
        return false;
      ids.add(block.id);
      if (block.type === "tool_use") functions.push(block);
      else {
        if (
          block.name !== "web_search" ||
          typeof object(block.input)?.query !== "string" ||
          servers.has(block.id)
        )
          return false;
        servers.set(block.id, true);
      }
    } else if (block.type === "web_search_tool_result") {
      if (!text(block.tool_use_id) || resultIds.has(block.tool_use_id)) return false;
      resultIds.add(block.tool_use_id);
      if (previousServers !== undefined && servers.get(block.tool_use_id) !== true) return false;
      servers.set(block.tool_use_id, false);
      if (Array.isArray(block.content)) {
        if (
          !block.content.every((raw) => {
            const result = object(raw);
            return (
              result?.type === "web_search_result" &&
              typeof result.url === "string" &&
              typeof result.title === "string" &&
              text(result.encrypted_content) &&
              (result.page_age === undefined ||
                result.page_age === null ||
                typeof result.page_age === "string")
            );
          })
        )
          return false;
      } else {
        const error = object(block.content);
        if (error?.type !== "web_search_tool_result_error" || !text(error.error_code)) return false;
      }
    } else return false;
  }
  try {
    validateToolCalls(
      functions.map((block) => ({
        callId: block.id as string,
        name: block.name as string,
        arguments: JSON.stringify(block.input),
      })),
    );
  } catch {
    return false;
  }
  return (
    calls === undefined ||
    (functions.length === calls.length &&
      new Set(calls.map((call) => call.callId)).size === calls.length &&
      functions.every((block) =>
        calls.some(
          (call) =>
            call.callId === block.id &&
            call.name === block.name &&
            call.arguments === JSON.stringify(block.input),
        ),
      ))
  );
}

export function anthropicPresentation(blocks: readonly Record<string, unknown>[]): {
  text: string;
  citations: Map<string, string>;
  sources: Map<string, string>;
  omitted: boolean;
} {
  const citations = new Map<string, string>();
  const sources = new Map<string, string>();
  let bytes = 0;
  let omitted = false;
  const linkOf = (value: unknown): ReturnType<typeof publicSourceLink> => {
    const link = publicSourceLink(value);
    if (!link) return undefined;
    const size = Buffer.byteLength(` ${link.markdown}`, "utf8");
    if (bytes + size > 16 * 1024) {
      omitted = true;
      return undefined;
    }
    bytes += size;
    return link;
  };
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type !== "text" || typeof block.text !== "string") continue;
    const inline = new Map<string, string>();
    for (const citation of Array.isArray(block.citations) ? block.citations : []) {
      if (object(citation)?.type !== "web_search_result_location") continue;
      const source = publicSourceLink(citation);
      if (!source || inline.has(source.url)) continue;
      const link = linkOf(citation);
      if (link) {
        inline.set(link.url, link.markdown);
        citations.set(link.url, link.markdown);
      }
    }
    parts.push(block.text + (inline.size ? ` ${[...inline.values()].join(" ")}` : ""));
  }
  for (const block of blocks) {
    if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
    for (const result of block.content) {
      if (object(result)?.type !== "web_search_result") continue;
      const source = publicSourceLink(result);
      if (!source || citations.has(source.url) || sources.has(source.url)) continue;
      const link = linkOf(result);
      if (link) sources.set(link.url, link.markdown);
    }
  }
  return {
    text:
      parts.join("") +
      (sources.size ? `\n\n检索参考来源：${[...sources.values()].join(" ")}` : "") +
      (omitted ? "\n部分来源链接超出展示预算，原记录已保留。" : ""),
    citations,
    sources,
    omitted,
  };
}

/** One ordered assistant payload; source and pending tools are private history data. */
export class AnthropicNativeState {
  readonly #source: NativeSearchPayload["source"] | undefined;
  readonly #tools: readonly Record<string, unknown>[];
  readonly #continuing: boolean;
  readonly #items = new Map<number, Record<string, unknown>>();
  readonly #starts = new Map<number, string>();
  readonly #partials = new Map<number, string>();
  readonly #closed = new Set<number>();
  readonly #sent = new Set<string>();
  #syntaxFailed = false;
  #final: readonly Record<string, unknown>[] | undefined;
  #stopReason: string | undefined;
  #usage: ModelUsage = {};

  constructor(bound: BoundModel, endpoint: string, tools: unknown, continuing = false) {
    this.#source = nativeSearchSource(bound, endpoint);
    this.#tools = Array.isArray(tools) ? (tools as Record<string, unknown>[]) : [];
    this.#continuing = continuing;
  }

  setUsage(usage: ModelUsage): void {
    this.#usage = { ...this.#usage, ...usage };
  }

  /** False also suppresses duplicate/late frames and an unparseable stop in the caller. */
  accept(value: unknown): boolean {
    const event = object(value);
    if (!text(event?.type)) return invalid();
    if (event.type === "message_delta") {
      const reason = object(event.delta)?.stop_reason;
      if (reason !== undefined && reason !== null) {
        if (typeof reason !== "string") return invalid();
        this.#stopReason = reason;
      }
      return true;
    }
    if (event.type === "message_stop") {
      const entries = [...this.#items].sort(([a], [b]) => a - b);
      if (entries.some(([index], position) => index !== position || !this.#closed.has(index)))
        return invalid();
      this.setFinal(
        entries.map(([, block]) => block),
        this.#stopReason,
      );
      if (this.#syntaxFailed && !isAnthropicTruncation(this.#stopReason))
        throw new ModelFailure("INVALID", "Anthropic工具JSON参数未完成，本轮未完成");
      return true;
    }
    if (
      event.type !== "content_block_start" &&
      event.type !== "content_block_delta" &&
      event.type !== "content_block_stop"
    )
      return true;
    const delta = object(event.delta);
    if (event.type === "content_block_delta") {
      if (!text(delta?.type)) return invalid();
      if (
        ![
          "text_delta",
          "thinking_delta",
          "signature_delta",
          "input_json_delta",
          "citations_delta",
        ].includes(delta.type)
      )
        return true;
    }
    const index = event.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= 256)
      return invalid();
    if (this.#closed.has(index)) return false;
    if (event.type === "content_block_start") {
      const raw = object(event.content_block);
      if (!text(raw?.type)) return invalid();
      const signature = JSON.stringify(raw);
      const previous = this.#starts.get(index);
      if (previous !== undefined) {
        if (previous !== signature) return invalid();
        return false;
      }
      if (
        (raw.type === "text" &&
          (typeof raw.text !== "string" ||
            (raw.citations !== undefined &&
              raw.citations !== null &&
              (!Array.isArray(raw.citations) || !raw.citations.every(legalCitation))))) ||
        (raw.type === "thinking" &&
          (typeof raw.thinking !== "string" ||
            (raw.signature !== undefined && typeof raw.signature !== "string"))) ||
        (raw.type === "redacted_thinking" && typeof raw.data !== "string") ||
        ((raw.type === "tool_use" || raw.type === "server_tool_use") &&
          (!text(raw.id) || !text(raw.name) || !object(raw.input))) ||
        (raw.type === "web_search_tool_result" && !text(raw.tool_use_id))
      )
        return invalid();
      const item = JSON.parse(signature) as Record<string, unknown>;
      if (item.type === "thinking" && item.signature === undefined) item.signature = "";
      this.#items.set(index, item);
      this.#starts.set(index, signature);
      return true;
    }
    const block = this.#items.get(index);
    if (!block) return invalid();
    if (event.type === "content_block_stop") {
      const args = this.#partials.get(index);
      if (args !== undefined) {
        let input: unknown;
        try {
          input = JSON.parse(args) as unknown;
        } catch {
          this.#syntaxFailed = true;
          this.#closed.add(index);
          return false; // Retain the fragment and consume the real stop reason/usage.
        }
        if (!object(input)) return invalid();
        block.input = input;
      }
      this.#closed.add(index);
    } else if (delta?.type === "input_json_delta") {
      if (
        (block.type !== "tool_use" && block.type !== "server_tool_use") ||
        typeof delta.partial_json !== "string"
      )
        return invalid();
      const args = (this.#partials.get(index) ?? "") + delta.partial_json;
      this.#partials.set(index, args);
      block.input = args;
    } else if (delta?.type === "citations_delta") {
      if (block.type !== "text" || !legalCitation(delta.citation)) return invalid();
      const citations = Array.isArray(block.citations) ? block.citations : [];
      citations.push(delta.citation);
      block.citations = citations;
    } else {
      const field =
        delta?.type === "text_delta"
          ? "text"
          : delta?.type === "thinking_delta"
            ? "thinking"
            : "signature";
      if (
        block.type !== (field === "text" ? "text" : "thinking") ||
        typeof block[field] !== "string" ||
        typeof delta?.[field] !== "string"
      )
        return invalid();
      block[field] = block[field] + delta[field];
    }
    return true;
  }

  setFinal(content: unknown, stopReason: unknown): void {
    if (!Array.isArray(content) || !content.every((block) => text(object(block)?.type)))
      throw new ModelFailure("INVALID", "Anthropic原内容块形状不合法，本轮未完成");
    this.#final = content as Record<string, unknown>[];
    this.#stopReason = typeof stopReason === "string" ? stopReason : undefined;
    if (content.length > 256)
      throw new ModelFailure("INVALID", "Anthropic原内容块超过256项，本轮未完成");
  }

  /** Complete response only; no partial stream may authorize a tool continuation. */
  toolBlocks(): readonly Record<string, unknown>[] | undefined {
    return this.#final;
  }

  snapshot(ready: boolean): NativeSearchPayload | undefined {
    const blocks =
      this.#final ?? [...this.#items].sort(([a], [b]) => a - b).map(([, block]) => block);
    if (
      this.#final === undefined &&
      blocks.length === 0 &&
      this.#stopReason === undefined &&
      this.#usage.inputTokens === undefined &&
      this.#usage.outputTokens === undefined
    )
      return undefined;
    if (
      !this.#source ||
      !blocks ||
      (!this.#continuing &&
        this.#stopReason !== "pause_turn" &&
        !blocks.some(
          (block) =>
            (block.type === "server_tool_use" && block.name === "web_search") ||
            block.type === "web_search_tool_result" ||
            (Array.isArray(block.citations) &&
              block.citations.some(
                (citation) => object(citation)?.type === "web_search_result_location",
              )),
        ))
    )
      return undefined;
    const results = new Set(
      blocks
        .filter((block) => block.type === "web_search_tool_result")
        .map((block) => block.tool_use_id),
    );
    const pending = blocks.some(
      (block) =>
        block.type === "server_tool_use" && block.name === "web_search" && !results.has(block.id),
    );
    const payload: NativeSearchPayload = {
      version: 1,
      wire: "anthropic-messages",
      source: this.#source,
      blocks,
      replayable:
        ready &&
        this.#final !== undefined &&
        legalAnthropicContent(blocks) &&
        (!pending || this.#stopReason === "tool_use" || this.#stopReason === "pause_turn"),
      ...(this.#stopReason !== undefined ? { stopReason: this.#stopReason } : {}),
      ...(this.#continuing || this.#stopReason === "pause_turn" ? { usage: this.#usage } : {}),
      ...(this.#stopReason === "pause_turn" || (this.#stopReason === "tool_use" && pending)
        ? { tools: this.#tools }
        : {}),
    };
    const parsed = nativeSearchSchema.safeParse(payload);
    return parsed.success ? parsed.data : undefined;
  }

  events(ready: boolean): NeutralStreamEvent[] {
    const payload = this.snapshot(ready);
    if (!payload) return [];
    const view = anthropicPresentation(payload.blocks);
    const events: NeutralStreamEvent[] = [];
    for (const [kind, values, label] of [
      ["citation", view.citations, "引用来源"],
      ["source", view.sources, "检索参考来源"],
    ] as const) {
      const links = [...values].filter(([url]) => !this.#sent.has(kind + ":" + url));
      for (const [url] of links) this.#sent.add(kind + ":" + url);
      if (links.length)
        events.push({
          kind: "text-delta",
          text: "\n\n" + label + "：" + links.map(([, markdown]) => markdown).join(" "),
        });
    }
    if (view.omitted && !this.#sent.has("omitted")) {
      this.#sent.add("omitted");
      events.push({ kind: "text-delta", text: "\n部分来源链接超出展示预算，原记录已保留。" });
    }
    events.push({
      kind: "native-search",
      payload,
      ...(this.#final !== undefined ? { displayText: view.text } : {}),
    });
    return events;
  }
}
