/** Text-only model view; original MCP blocks remain in the independent raw result. */
import { ITEM_LIMIT, estimateMessage } from "../context/estimate.js";
import { MCP_MESSAGE_BYTES, assertBoundedJson, protocolRecord } from "./protocol.js";
import type { McpToolResult } from "./notification.js";

export const MCP_OUTPUT_MAX = 64 * 1024;
const TRUNCATED = "\n[MCP 结果已截断；完整内容保留在原调用结果中。]";

/** Preserve a UTF-8 character boundary without allocating the complete large source. */
function prefix(text: string, bytes: number): string {
  if (bytes <= 0) return "";
  let chars = Math.min(text.length, bytes);
  const last = text.charCodeAt(chars - 1),
    next = text.charCodeAt(chars);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) chars--;
  const encoded = Buffer.from(text.slice(0, chars), "utf8");
  let end = Math.min(bytes, encoded.length);
  if (end < encoded.length) {
    while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  }
  return encoded.subarray(0, end).toString("utf8");
}

class ResultView {
  readonly #parts: string[] = [];
  readonly #limit: number;
  #bytes = 0;
  #truncated = false;
  #block = false;
  constructor(readonly name: string) {
    if (name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name))
      throw new Error("MCP result view needs a bounded model tool name");
    const overhead = estimateMessage({ role: "tool", name, toolCallId: "", content: "" });
    this.#limit = Math.min(MCP_OUTPUT_MAX, Math.max(0, ITEM_LIMIT - overhead) * 3);
  }
  get full(): boolean {
    return this.#truncated;
  }
  add(text: string): void {
    if (this.#truncated) return;
    const room = Math.max(0, this.#limit - Buffer.byteLength(TRUNCATED) - this.#bytes);
    const bytes = Buffer.byteLength(text);
    if (bytes <= room) {
      if (text !== "") this.#parts.push(text);
      this.#bytes += bytes;
      return;
    }
    const bounded = prefix(text, room);
    if (bounded !== "") this.#parts.push(bounded);
    this.#bytes += Buffer.byteLength(bounded);
    this.#truncated = true;
  }
  block(): void {
    if (this.#block) this.add("\n");
    this.#block = true;
  }
  json(value: unknown): void {
    if (this.full) return;
    if (value === null || typeof value !== "object") {
      // Strings are sliced before JSON escaping, whose expansion is also bounded by add().
      if (typeof value === "string" && Buffer.byteLength(value) > this.#limit) {
        this.add(JSON.stringify(prefix(value, this.#limit)));
        this.#truncated = true;
      } else this.add(JSON.stringify(value));
      return;
    }
    if (Array.isArray(value)) {
      this.add("[");
      for (let i = 0; i < value.length && !this.full; i++) {
        if (i > 0) this.add(",");
        this.json(value[i]);
      }
      this.add("]");
      return;
    }
    this.add("{");
    let first = true;
    for (const [key, child] of Object.entries(value)) {
      if (this.full) break;
      if (!first) this.add(",");
      first = false;
      this.json(key);
      this.add(":");
      this.json(child);
    }
    this.add("}");
  }
  finish(): string {
    const output = this.#parts.join("") + (this.#truncated ? TRUNCATED : "");
    if (
      Buffer.byteLength(output) > this.#limit ||
      estimateMessage({ role: "tool", name: this.name, toolCallId: "", content: output }) >
        ITEM_LIMIT
    )
      throw new Error("MCP result view exceeded its byte or item budget");
    return output;
  }
}

function content(view: ResultView, blocks: readonly unknown[]): void {
  for (const raw of blocks) {
    if (view.full) break;
    view.block();
    if (!protocolRecord(raw)) {
      view.add("[无效 MCP 内容块]");
      continue;
    }
    const mime = typeof raw.mimeType === "string" ? raw.mimeType : "未知类型";
    if (raw.type === "text" && typeof raw.text === "string") {
      view.add(raw.text);
    } else if (raw.type === "image" || raw.type === "audio") {
      view.add(
        raw.type === "image"
          ? "[图片原内容保留；模型获得文本摘要。MIME："
          : "[音频原内容保留；模型获得文本摘要。MIME：",
      );
      view.add(mime);
      if (typeof raw.data === "string") view.add(`；编码数据 ${Buffer.byteLength(raw.data)} 字节`);
      view.add("]");
    } else if (raw.type === "resource_link") {
      view.add("[资源链接，未自动获取：");
      if (typeof raw.name === "string") {
        view.add(raw.name);
        view.add(" ");
      }
      if (typeof raw.uri === "string") view.add(raw.uri);
      view.add("]");
      if (typeof raw.description === "string") {
        view.add("\n");
        view.add(raw.description);
      }
    } else if (raw.type === "resource" && protocolRecord(raw.resource)) {
      const resource = raw.resource;
      view.add("[内嵌资源：");
      if (typeof resource.uri === "string") view.add(resource.uri);
      view.add("]");
      if (typeof resource.text === "string") {
        view.add("\n");
        view.add(resource.text);
      }
      if (typeof resource.blob === "string") {
        view.add("\n[原二进制内容保留；模型获得文本摘要。MIME：");
        view.add(typeof resource.mimeType === "string" ? resource.mimeType : "未知类型");
        view.add(`；编码数据 ${Buffer.byteLength(resource.blob)} 字节]`);
      }
    } else {
      view.add("[未支持的 MCP 内容类型：");
      view.add(typeof raw.type === "string" ? raw.type : "未知");
      view.add("；原块保留]");
    }
  }
}

/** Existing public text renderer, with the same actual model-item budget as tool results. */
export function renderContent(blocks: readonly unknown[], name = "mcp"): string {
  assertBoundedJson(blocks);
  const view = new ResultView(name);
  content(view, blocks);
  return view.finish();
}

export function renderToolResult(
  result: McpToolResult,
  name: string,
  projectionBytes = MCP_MESSAGE_BYTES,
): string {
  if (
    !Number.isInteger(projectionBytes) ||
    projectionBytes < MCP_MESSAGE_BYTES ||
    projectionBytes > 16 * 1024 * 1024
  )
    throw new Error("MCP result projection exceeds its bounded host limit");
  assertBoundedJson(result.rawResult, projectionBytes);
  assertBoundedJson(result.content, projectionBytes);
  if (result.structuredContent !== undefined)
    assertBoundedJson(result.structuredContent, projectionBytes);
  const view = new ResultView(name);
  if (result.isError) view.add("错误：");
  content(view, result.content);
  if (result.structuredContent !== undefined) {
    view.block();
    view.add("[结构化结果]\n");
    view.json(result.structuredContent);
  }
  return view.finish();
}
