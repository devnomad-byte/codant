import { getManyValues, none } from "stream-chain/defs.js";
import type { Many } from "stream-chain/defs.js";
import * as parserModule from "stream-json/core/parser.js";
import type { ParserOptions, Token } from "stream-json/core/parser.js";
import { HistoryAttachmentFilter } from "./history-attachment-filter.js";
import type { HistoryAttachment } from "../context/history-attachment-schema.js";
import { HistoryZhipuSourceFilter } from "./history-zhipu-source-filter.js";
import type { HistoryZhipuSource } from "./history-zhipu-source-filter.js";

type RawParser = (text: string | typeof none) => Many<Token> | typeof none;
// stream-json 3.7.0 exports this synchronous factory but omits it from parser.d.ts.
// Published shape: https://github.com/uhop/stream-json/blob/3.7.0/src/core/parser.js
const rawJsonParser = (
  parserModule as unknown as { jsonParser(options?: ParserOptions): RawParser }
).jsonParser;

type HistoryRole = "user" | "assistant" | "tool" | "system";
type TextField =
  "content" | "toolCallId" | "name" | "toolCalls.callId" | "toolCalls.name" | "toolCalls.arguments";

export type HistoryFragment =
  | {
      readonly kind: "text";
      readonly lineOffset: number;
      readonly field: TextField;
      readonly toolIndex?: number;
      /** UTF-16 code units emitted from this scalar, matching JavaScript string indexes. */
      readonly textOffset: number;
      readonly text: string;
      readonly role?: HistoryRole;
      readonly toolName?: string;
      readonly callId?: string;
    }
  | {
      readonly kind: "record";
      readonly lineOffset: number;
      readonly role?: HistoryRole;
      readonly compacted: boolean;
      readonly valid: boolean;
    }
  | { readonly kind: "notice"; readonly lineOffset: number; readonly message: string }
  | HistoryAttachment
  | HistoryZhipuSource;

type TextFragment = Extract<HistoryFragment, { kind: "text" }>;
type ValueKind = "object" | "array" | "string" | "number" | "boolean" | "null";
interface Frame {
  kind: "object" | "array";
  scope: "root" | "calls" | "call" | "skip";
  key: string | undefined;
  seen: number;
  nextIndex: number;
  toolIndex?: number;
  toolName?: string;
  callId?: string;
}
interface Scalar {
  purpose: "key" | "role" | "text" | "skip";
  frame: Frame;
  field: TextField | undefined;
  offset: number;
  buffer: string;
  size: number;
  overflow: boolean;
  carry: string;
}
type Emit = (scalar: Scalar, text: string) => void;
const ROOT_KEYS: readonly string[] = [
  "role",
  "content",
  "toolCallId",
  "name",
  "toolCalls",
  "compacted",
];
const CALL_KEYS: readonly string[] = ["callId", "name", "arguments"];

function prefix(text: string, limit: number): string {
  let end = 0,
    count = 0;
  for (const character of text) {
    if (count++ === limit) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/** One JSONL record. The caller owns fatal UTF-8 decoding and byte-level LF framing. */
export class HistoryJsonlFilter {
  readonly #lineOffset: number;
  #parser: RawParser | undefined = rawJsonParser({ packValues: false });
  #frames: Frame[] = [];
  #scalar: Scalar | undefined;
  #role: HistoryRole | undefined;
  #compacted = false;
  #started = false;
  #closed = false;
  #ended = false;
  #bad: string | undefined;
  readonly #attachments: HistoryAttachmentFilter;
  readonly #zhipu: HistoryZhipuSourceFilter | undefined;

  constructor(lineOffset: number, includeSearchSources = true) {
    if (!Number.isSafeInteger(lineOffset) || lineOffset < 0) throw new RangeError("无效历史行位置");
    this.#lineOffset = lineOffset;
    this.#attachments = new HistoryAttachmentFilter(lineOffset);
    this.#zhipu = includeSearchSources ? new HistoryZhipuSourceFilter(lineOffset) : undefined;
  }

  push(text: string): HistoryFragment[] {
    if (this.#ended || this.#bad !== undefined) return [];
    if (Buffer.byteLength(text, "utf8") > 8192) throw new RangeError("历史解析输入超过8KiB");
    return this.#parse(text);
  }

  finish(): HistoryFragment[] {
    if (this.#ended) return [];
    // Flush even an invalidated parser, then discard its tokens and release its bounded state.
    const output = this.#parse(none);
    if (!this.#closed || this.#role === undefined) {
      this.invalidate("本条记录缺少有效角色或完整对象，可继续查看下一条。");
    }
    if (this.#bad !== undefined) {
      output.push({ kind: "notice", lineOffset: this.#lineOffset, message: this.#bad });
    }
    this.#attachments.finish(this.#bad === undefined, (fragment) => output.push(fragment));
    this.#zhipu?.finish(this.#bad === undefined, this.#role, (fragment) => output.push(fragment));
    output.push({
      kind: "record",
      lineOffset: this.#lineOffset,
      ...(this.#role === undefined ? {} : { role: this.#role }),
      compacted: this.#compacted,
      valid: this.#bad === undefined,
    });
    this.#ended = true;
    this.#parser = undefined;
    this.#frames = [];
    this.#scalar = undefined;
    return output;
  }

  invalidate(message: string): void {
    if (this.#ended || this.#bad !== undefined) return;
    this.#bad = prefix(message, 128) || "本条记录损坏，可继续查看下一条。";
    this.#frames = [];
    this.#scalar = undefined;
  }

  #parse(input: string | typeof none): HistoryFragment[] {
    const output: HistoryFragment[] = [];
    let pending: { scalar: Scalar; fragment: TextFragment; pieces: string[] } | undefined;
    const flush = (): void => {
      if (pending !== undefined)
        output.push({ ...pending.fragment, text: pending.pieces.join("") });
      pending = undefined;
    };
    const emit: Emit = (scalar, text) => {
      const field = scalar.field;
      if (field === undefined || text.length === 0) return;
      if (pending?.scalar !== scalar) flush();
      const frame = scalar.frame;
      pending ??= {
        scalar,
        pieces: [],
        fragment: {
          kind: "text",
          lineOffset: this.#lineOffset,
          field,
          textOffset: scalar.offset,
          text: "",
          ...(frame.toolIndex === undefined ? {} : { toolIndex: frame.toolIndex }),
          ...(this.#role === undefined ? {} : { role: this.#role }),
          ...(frame.toolName === undefined ? {} : { toolName: frame.toolName }),
          ...(frame.callId === undefined ? {} : { callId: frame.callId }),
        },
      };
      pending.pieces.push(text);
      scalar.offset += text.length;
    };
    const attachment = (fragment: HistoryAttachment): void => {
      flush();
      const previous = output.at(-1);
      if (
        fragment.kind === "attachment" &&
        previous?.kind === "attachment" &&
        previous.lineOffset === fragment.lineOffset &&
        previous.group === fragment.group &&
        previous.index === fragment.index &&
        previous.field === fragment.field &&
        previous.textOffset + previous.text.length === fragment.textOffset
      )
        output[output.length - 1] = { ...previous, text: previous.text + fragment.text };
      else output.push(fragment);
    };
    const parser = this.#parser;
    if (parser === undefined) return output;
    let batch: Many<Token> | typeof none;
    try {
      batch = parser(input);
    } catch (error) {
      // The published tokenizer errors describe syntax, never the skipped field values.
      const detail = error instanceof Error ? prefix(error.message, 80) : "JSON解析失败";
      this.invalidate(`本条JSON记录损坏或不完整：${detail}。可继续查看下一条。`);
      return output;
    }
    if (batch !== none) {
      for (const token of getManyValues(batch)) {
        if (this.#bad !== undefined) break;
        this.#attachments.token(token, attachment);
        this.#zhipu?.token(token);
        this.#token(token, emit);
      }
    }
    flush();
    return output;
  }

  #target(kind: ValueKind): { frame: Frame; key: string | undefined } | undefined {
    const frame = this.#frames.at(-1);
    if (frame === undefined) {
      this.invalidate("本条记录的根必须是对象，可继续查看下一条。");
      return;
    }
    const key = frame.key;
    frame.key = undefined;
    const expected = key === "toolCalls" ? "array" : key === "compacted" ? "boolean" : "string";
    if (
      (key !== undefined && kind !== expected) ||
      (frame.scope === "calls" && kind !== "object")
    ) {
      this.invalidate("本条记录的公开字段格式不受支持，可继续查看下一条。");
      return;
    }
    return { frame, key };
  }

  #container(kind: "object" | "array"): void {
    let scope: Frame["scope"] = "root";
    let toolIndex: number | undefined;
    if (this.#frames.length === 0) {
      if (this.#started || kind !== "object") {
        this.invalidate("本条记录的根必须是单个对象，可继续查看下一条。");
        return;
      }
      this.#started = true;
    } else {
      const target = this.#target(kind);
      if (target === undefined) return;
      scope = target.frame.scope === "root" && target.key === "toolCalls" ? "calls" : "skip";
      if (target.frame.scope === "calls") {
        scope = "call";
        toolIndex = target.frame.nextIndex++;
      }
    }
    if (this.#frames.length >= 64) {
      this.invalidate("本条记录嵌套超过64层，可继续查看下一条。");
      return;
    }
    this.#frames.push({
      kind,
      scope,
      key: undefined,
      seen: 0,
      nextIndex: 0,
      ...(toolIndex === undefined ? {} : { toolIndex }),
    });
  }

  #string(key: boolean): void {
    const target = key ? { frame: this.#frames.at(-1), key: undefined } : this.#target("string");
    if (target?.frame === undefined) return;
    const frame = target.frame;
    let field: TextField | undefined;
    if (
      frame.scope === "root" &&
      (target.key === "content" || target.key === "toolCallId" || target.key === "name")
    )
      field = target.key;
    if (
      frame.scope === "call" &&
      (target.key === "callId" || target.key === "name" || target.key === "arguments")
    )
      field = `toolCalls.${target.key}`;
    this.#scalar = {
      frame,
      field,
      offset: 0,
      buffer: "",
      size: 0,
      overflow: false,
      carry: "",
      purpose: key
        ? frame.scope === "skip"
          ? "skip"
          : "key"
        : target.key === "role"
          ? "role"
          : field === undefined
            ? "skip"
            : "text",
    };
  }

  #chunk(value: string, final: boolean, emit: Emit): void {
    const scalar = this.#scalar;
    if (scalar === undefined || scalar.purpose === "skip") return;
    let text = scalar.carry + value;
    scalar.carry = "";
    const last = text.charCodeAt(text.length - 1);
    if (!final && last >= 0xd800 && last <= 0xdbff) {
      scalar.carry = text.slice(-1);
      text = text.slice(0, -1);
    }
    const hint =
      scalar.field === "name" ||
      scalar.field === "toolCallId" ||
      scalar.field === "toolCalls.name" ||
      scalar.field === "toolCalls.callId";
    if (scalar.purpose !== "text" || hint) {
      const limit = scalar.purpose === "text" ? 128 : 32;
      for (const character of text) {
        if (scalar.size === limit) {
          scalar.overflow = true;
          break;
        }
        scalar.buffer += character;
        scalar.size++;
      }
    }
    if (scalar.purpose === "text") emit(scalar, text);
  }

  #endString(key: boolean): void {
    const scalar = this.#scalar;
    this.#scalar = undefined;
    if (scalar === undefined) return;
    const frame = scalar.frame;
    if (key) {
      const keys = frame.scope === "root" ? ROOT_KEYS : frame.scope === "call" ? CALL_KEYS : [];
      const index = scalar.overflow ? -1 : keys.indexOf(scalar.buffer);
      frame.key = index < 0 ? undefined : scalar.buffer;
      if (index >= 0) {
        const bit = 1 << index;
        if ((frame.seen & bit) !== 0)
          this.invalidate("本条记录含重复的公开字段，可继续查看下一条。");
        frame.seen |= bit;
      }
    } else if (scalar.purpose === "role") {
      const role = scalar.buffer;
      if (
        !scalar.overflow &&
        (role === "user" || role === "assistant" || role === "tool" || role === "system")
      )
        this.#role = role;
      else this.invalidate("本条记录的角色无效，可继续查看下一条。");
    } else if (scalar.field === "name" || scalar.field === "toolCalls.name") {
      frame.toolName = scalar.buffer;
    } else if (scalar.field === "toolCallId" || scalar.field === "toolCalls.callId") {
      frame.callId = scalar.buffer;
    }
  }

  #token(token: Token, emit: Emit): void {
    switch (token.name) {
      case "startObject":
        this.#container("object");
        break;
      case "startArray":
        this.#container("array");
        break;
      case "endObject":
      case "endArray":
        this.#frames.pop();
        if (this.#frames.length === 0) this.#closed = true;
        break;
      case "startKey":
        this.#string(true);
        break;
      case "startString":
        this.#string(false);
        break;
      case "stringChunk":
        this.#chunk(token.value, false, emit);
        break;
      case "endKey":
      case "endString":
        this.#chunk("", true, emit);
        this.#endString(token.name === "endKey");
        break;
      case "startNumber":
        this.#target("number");
        break;
      case "trueValue":
      case "falseValue":
      case "nullValue": {
        const target = this.#target(token.name === "nullValue" ? "null" : "boolean");
        if (target?.key === "compacted") this.#compacted = token.value === true;
        break;
      }
      default:
        break; // Number chunks and packing/whitespace tokens have no public text.
    }
  }
}
