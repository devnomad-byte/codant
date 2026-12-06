import { nativeSearchSchema } from "../context/native-search-schema.js";
import { ModelFailure } from "./types.js";
import type {
  BoundModel,
  NativeSearchPayload,
  NeutralStreamEvent,
  ToolCallBlock,
} from "./types.js";
import { nativeSearchSource } from "./native-search.js";
import { publicSourceLink } from "./native-citations.js";
import { validateToolCalls } from "./tool-calls.js";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const invalid = (): never => {
  throw new ModelFailure("INVALID", "Responses原块的索引、归属或形状不合法/超限，本轮未完成");
};

/** Current Responses output shapes, retaining every unknown JSON field in known blocks. */
export function legalResponsesOutput(
  blocks: readonly Record<string, unknown>[],
  calls?: readonly ToolCallBlock[],
): boolean {
  if (blocks.length > 256) return false;
  const ids = new Set<string>();
  const functions: Record<string, unknown>[] = [];
  const callIds = new Set<string>();
  for (const block of blocks) {
    if (!text(block.id) || ids.has(block.id)) return false;
    ids.add(block.id);
    if (block.type === "message") {
      if (
        block.role !== "assistant" ||
        !Array.isArray(block.content) ||
        !block.content.every((part) => {
          const value = object(part);
          return value?.type === "output_text"
            ? typeof value.text === "string" &&
                (value.annotations === undefined || Array.isArray(value.annotations))
            : value?.type === "refusal" && typeof value.refusal === "string";
        })
      )
        return false;
    } else if (block.type === "function_call") {
      if (
        !text(block.call_id) ||
        callIds.has(block.call_id) ||
        !text(block.name) ||
        typeof block.arguments !== "string"
      )
        return false;
      callIds.add(block.call_id);
      functions.push(block);
    } else if (block.type === "web_search_call") {
      const action = object(block.action);
      if (
        !["in_progress", "searching", "completed", "failed", "incomplete"].includes(
          String(block.status),
        ) ||
        !action ||
        !["search", "open_page", "find_in_page"].includes(String(action.type))
      )
        return false;
      if (
        action.type === "search" &&
        ((action.query !== undefined && typeof action.query !== "string") ||
          (action.queries !== undefined &&
            (!Array.isArray(action.queries) ||
              !action.queries.every((query) => typeof query === "string"))))
      )
        return false;
      if (
        action.type === "open_page" &&
        action.url !== undefined &&
        action.url !== null &&
        typeof action.url !== "string"
      )
        return false;
      if (
        action.type === "find_in_page" &&
        (typeof action.url !== "string" || typeof action.pattern !== "string")
      )
        return false;
    } else if (block.type === "reasoning") {
      if (
        !Array.isArray(block.summary) ||
        !block.summary.every(
          (part) => object(part)?.type === "summary_text" && typeof object(part)?.text === "string",
        )
      )
        return false;
    } else return false;
  }
  try {
    validateToolCalls(
      functions.map((item) => ({
        callId: item.call_id as string,
        name: item.name as string,
        arguments: item.arguments as string,
      })),
    );
  } catch {
    return false;
  }
  return (
    calls === undefined ||
    (functions.length === calls.length &&
      new Set(calls.map((call) => call.callId)).size === calls.length &&
      functions.every((item) =>
        calls.some(
          (call) =>
            call.callId === item.call_id &&
            call.name === item.name &&
            call.arguments === item.arguments,
        ),
      ))
  );
}

export function responsesPresentation(blocks: readonly Record<string, unknown>[]): {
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
  for (const block of blocks)
    if (block.type === "message" && Array.isArray(block.content)) {
      for (const raw of block.content) {
        const part = object(raw);
        if (part?.type !== "output_text" || typeof part.text !== "string") continue;
        const inline = new Map<string, string>();
        for (const annotation of Array.isArray(part.annotations) ? part.annotations : []) {
          if (object(annotation)?.type !== "url_citation") continue;
          const source = publicSourceLink(annotation);
          if (!source || inline.has(source.url)) continue;
          const link = linkOf(annotation);
          if (link) {
            inline.set(link.url, link.markdown);
            citations.set(link.url, link.markdown);
          }
        }
        parts.push(part.text + (inline.size ? ` ${[...inline.values()].join(" ")}` : ""));
      }
    }
  for (const block of blocks)
    if (block.type === "web_search_call") {
      const values = object(block.action)?.sources;
      for (const value of Array.isArray(values) ? values : []) {
        const source = publicSourceLink(value);
        if (!source || citations.has(source.url) || sources.has(source.url)) continue;
        const link = linkOf(value);
        if (link && !citations.has(link.url)) sources.set(link.url, link.markdown);
      }
    }
  const suffix = sources.size ? `\n\n检索参考来源：${[...sources.values()].join(" ")}` : "";
  return {
    text: parts.join("") + suffix + (omitted ? "\n部分来源链接超出展示预算，原记录已保留。" : ""),
    citations,
    sources,
    omitted,
  };
}

/** Ordered private carrier; public search completion order never defines wire order. */
export class ResponsesNativeState {
  readonly #items = new Map<number, Record<string, unknown>>();
  readonly #closed = new Set<number>();
  readonly #sent = new Set<string>();
  readonly #source: NativeSearchPayload["source"] | undefined;
  #final: readonly Record<string, unknown>[] | undefined;
  constructor(bound: BoundModel, endpoint: string) {
    this.#source = nativeSearchSource(bound, endpoint);
  }

  accept(event: Record<string, unknown>): boolean {
    const output = object(event.response)?.output;
    if (
      ["response.completed", "response.failed", "response.incomplete"].includes(
        String(event.type),
      ) &&
      output !== undefined
    )
      this.setFinal(output);
    if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
      const item = object(event.item);
      const index = event.output_index;
      if (
        !item ||
        !Number.isInteger(index) ||
        (index as number) < 0 ||
        (index as number) >= 256 ||
        !text(item.id) ||
        !text(item.type)
      )
        return invalid();
      const old = this.#items.get(index as number);
      if (old && (old.id !== item.id || old.type !== item.type)) return invalid();
      this.#items.set(index as number, JSON.parse(JSON.stringify(item)) as Record<string, unknown>);
      if (event.type === "response.output_item.done") this.#closed.add(index as number);
      return true;
    }
    if (
      ![
        "response.function_call_arguments.delta",
        "response.function_call_arguments.done",
        "response.content_part.added",
        "response.content_part.done",
        "response.reasoning_summary_part.added",
        "response.reasoning_summary_part.done",
        "response.output_text.delta",
        "response.output_text.done",
        "response.reasoning_summary_text.delta",
        "response.reasoning_summary_text.done",
        "response.output_text.annotation.added",
      ].includes(String(event.type))
    )
      return true;
    const outputIndex = event.output_index;
    if (
      !Number.isInteger(outputIndex) ||
      (outputIndex as number) < 0 ||
      (outputIndex as number) >= 256
    )
      return invalid();
    const item = this.#items.get(outputIndex as number);
    if (!item) return invalid();
    if (this.#closed.has(outputIndex as number)) return false;
    if (event.item_id !== item.id) return invalid();
    if (event.type === "response.function_call_arguments.delta") {
      if (item.type !== "function_call" || typeof event.delta !== "string") return invalid();
      item.arguments = (typeof item.arguments === "string" ? item.arguments : "") + event.delta;
      return true;
    }
    if (event.type === "response.function_call_arguments.done") {
      if (item.type !== "function_call" || typeof event.arguments !== "string") return invalid();
      item.arguments = event.arguments;
      return true;
    }
    const summary = String(event.type).startsWith("response.reasoning_summary_");
    if (item.type !== (summary ? "reasoning" : "message")) return invalid();
    const key = summary ? "summary" : "content";
    const index = summary ? event.summary_index : event.content_index;
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= 256)
      return invalid();
    const parts = item[key];
    if (!Array.isArray(parts)) return invalid();
    const position = index as number;
    if (
      event.type === "response.content_part.added" ||
      event.type === "response.content_part.done" ||
      event.type === "response.reasoning_summary_part.added" ||
      event.type === "response.reasoning_summary_part.done"
    ) {
      if (position > parts.length || !text(object(event.part)?.type)) return invalid();
      parts[position] = JSON.parse(JSON.stringify(event.part));
    } else {
      const part = object(parts[position]);
      if (!part || part.type !== (summary ? "summary_text" : "output_text")) return invalid();
      if (
        event.type === "response.output_text.delta" ||
        event.type === "response.reasoning_summary_text.delta"
      ) {
        if (typeof event.delta !== "string") return invalid();
        part.text = (typeof part.text === "string" ? part.text : "") + event.delta;
      }
      if (
        event.type === "response.output_text.done" ||
        event.type === "response.reasoning_summary_text.done"
      ) {
        if (typeof event.text !== "string") return invalid();
        part.text = event.text;
      }
      if (event.type === "response.output_text.annotation.added") {
        const annotations = part.annotations;
        const annotationIndex = event.annotation_index;
        const annotation = object(event.annotation);
        if (
          !Array.isArray(annotations) ||
          !annotation ||
          !text(annotation.type) ||
          !Number.isInteger(annotationIndex) ||
          (annotationIndex as number) < 0 ||
          (annotationIndex as number) > annotations.length ||
          (annotationIndex as number) >= 256
        )
          return invalid();
        annotations[annotationIndex as number] = annotation;
      }
    }
    return true;
  }

  setFinal(output: unknown): void {
    if (!Array.isArray(output) || !output.every((item) => text(object(item)?.type)))
      return invalid();
    this.#final = output as Record<string, unknown>[];
    if (output.length > 256) return invalid();
  }

  /** Use terminal output, or the complete ordered set of closed stream items. */
  toolBlocks(): readonly Record<string, unknown>[] | undefined {
    if (this.#final !== undefined) return this.#final;
    const entries = [...this.#items].sort(([a], [b]) => a - b);
    if (
      entries.length === 0 ||
      entries.some(([index], position) => index !== position || !this.#closed.has(index))
    )
      return undefined;
    return entries.map(([, item]) => item);
  }

  snapshot(ready: boolean): NativeSearchPayload | undefined {
    const blocks =
      this.#final ?? [...this.#items].sort(([a], [b]) => a - b).map(([, item]) => item);
    const relevant = [...blocks, ...this.#items.values()].some(
      (item) =>
        item.type === "web_search_call" ||
        (Array.isArray(item.content) &&
          item.content.some((part) => {
            const annotations = object(part)?.annotations;
            return (
              Array.isArray(annotations) &&
              annotations.some((annotation) => object(annotation)?.type === "url_citation")
            );
          })),
    );
    if (!this.#source || !relevant) return undefined;
    const native: NativeSearchPayload = {
      version: 1,
      wire: "openai-responses",
      source: this.#source,
      blocks,
      replayable: ready && this.#final !== undefined && legalResponsesOutput(blocks),
    };
    const parsed = nativeSearchSchema.safeParse(native);
    return parsed.success ? parsed.data : undefined;
  }

  events(ready: boolean): NeutralStreamEvent[] {
    const payload = this.snapshot(ready);
    if (!payload) return [];
    const view = responsesPresentation(payload.blocks);
    const events: NeutralStreamEvent[] = [];
    for (const [kind, values, label] of [
      ["citation", view.citations, "引用来源"],
      ["source", view.sources, "检索参考来源"],
    ] as const) {
      const links = [...values].filter(([url]) => !this.#sent.has(`${kind}:${url}`));
      for (const [url] of links) this.#sent.add(`${kind}:${url}`);
      if (links.length)
        events.push({
          kind: "text-delta",
          text: `\n\n${label}：${links.map(([, markdown]) => markdown).join(" ")}`,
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
