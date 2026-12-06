import type { Token } from "stream-json/core/parser.js";
import { historyAttachmentFields } from "../context/history-attachment-schema.js";
import type {
  HistoryAttachment,
  HistoryAttachmentField,
  HistoryAttachmentGroup,
} from "../context/history-attachment-schema.js";

type Kind = "object" | "array" | "string" | "number" | "boolean" | "null";
type Emit = (fragment: HistoryAttachment) => void;
interface Item {
  group: HistoryAttachmentGroup;
  index: number;
  valid: boolean;
  visible: boolean;
}
interface Frame {
  kind: "object" | "array";
  item: Item | undefined;
  path: string | undefined;
  key: string | undefined;
  seen: Set<string>;
  group?: Exclude<HistoryAttachmentGroup, "record">;
  next: number;
  endItem: boolean;
}
interface Scalar {
  key: boolean;
  frame: Frame;
  item?: Item;
  field?: HistoryAttachmentField;
  offset: number;
  buffer: string;
  carry: string;
  overflow: boolean;
}
const groups = new Set(["contentParts", "images", "files", "facts"]);

/** Selects only attachment scalars from the original tokenizer's stream. */
export class HistoryAttachmentFilter {
  readonly #record: Item = { group: "record", index: 0, valid: true, visible: false };
  #frames: Frame[] = [];
  #scalar: Scalar | undefined;
  #closed = false;
  constructor(private readonly lineOffset: number) {}

  #bad(item: Item | undefined): void {
    if (item !== undefined) item.valid = false;
    this.#record.valid = false;
    this.#record.visible = true;
  }
  #end(item: Item, emit: Emit): void {
    if (!item.visible) return;
    emit({
      kind: "attachmentEnd",
      lineOffset: this.lineOffset,
      group: item.group,
      index: item.index,
      valid: item.valid,
      ...(!item.valid ? { message: "附件字段结构损坏；已读部分保留，未核验领域事实或资产。" } : {}),
    });
  }

  /** Main JSON/UTF8 validity remains authoritative, independently of attachment field errors. */
  finish(valid: boolean, emit: Emit): void {
    if (!valid || !this.#closed) this.#record.valid = false;
    const open = new Set<Item>();
    for (const frame of this.#frames)
      if (frame.item !== undefined && frame.item !== this.#record) open.add(frame.item);
    for (const item of open) {
      item.valid = false;
      this.#end(item, emit);
    }
    this.#end(this.#record, emit);
    this.#frames = [];
    this.#scalar = undefined;
  }

  #target(
    kind: Kind,
    emit: Emit,
  ): {
    item?: Item;
    path?: string;
    field?: HistoryAttachmentField;
    group?: Exclude<HistoryAttachmentGroup, "record">;
    endItem?: boolean;
  } {
    const frame = this.#frames.at(-1);
    if (frame === undefined) return { item: this.#record, path: "" };
    const key = frame.key;
    frame.key = undefined;
    if (frame.group !== undefined) {
      const item: Item = { group: frame.group, index: frame.next++, valid: true, visible: true };
      this.#record.visible = true;
      if (kind === "object") return { item, path: "", endItem: true };
      this.#bad(item);
      this.#end(item, emit);
      return {};
    }
    if (key === undefined || frame.path === undefined || frame.item === undefined) return {};
    if (frame.item === this.#record && groups.has(key)) {
      this.#record.visible = true;
      const group = key as Exclude<HistoryAttachmentGroup, "record">;
      if (kind === "array") return { group };
      const item: Item = { group, index: 0, valid: false, visible: true };
      this.#bad(item);
      this.#end(item, emit);
      return {};
    }
    const path = frame.path + key;
    const fields = historyAttachmentFields[frame.item.group];
    const field = path as HistoryAttachmentField;
    const expected = fields[field];
    if (expected !== undefined) {
      frame.item.visible = true;
      if (kind !== expected) {
        this.#bad(frame.item);
        return {};
      }
      return { item: frame.item, field };
    }
    if (Object.keys(fields).some((entry) => entry.startsWith(path + "."))) {
      if (kind !== "object") {
        this.#bad(frame.item);
        return {};
      }
      return { item: frame.item, path: path + "." };
    }
    return {};
  }

  #container(kind: "object" | "array", emit: Emit): void {
    const target = this.#target(kind, emit);
    this.#frames.push({
      kind,
      item: target.item,
      path: target.path,
      key: undefined,
      seen: new Set(),
      next: 0,
      endItem: target.endItem ?? false,
      ...(target.group === undefined ? {} : { group: target.group }),
    });
  }
  #start(key: boolean, kind: Kind, emit: Emit): void {
    const frame = this.#frames.at(-1);
    if (frame === undefined) return;
    const target = key ? {} : this.#target(kind, emit);
    this.#scalar = {
      key,
      frame,
      offset: 0,
      buffer: "",
      carry: "",
      overflow: false,
      ...(target.item === undefined ? {} : { item: target.item }),
      ...(target.field === undefined ? {} : { field: target.field }),
    };
  }
  #chunk(value: string, final: boolean, emit: Emit): void {
    const scalar = this.#scalar;
    if (scalar === undefined) return;
    if (scalar.key) {
      if (scalar.buffer.length + value.length <= 64) scalar.buffer += value;
      else scalar.overflow = true;
      return;
    }
    if (scalar.item === undefined || scalar.field === undefined) return;
    let text = scalar.carry + value;
    scalar.carry = "";
    const last = text.charCodeAt(text.length - 1);
    if (!final && last >= 0xd800 && last <= 0xdbff) {
      scalar.carry = text.slice(-1);
      text = text.slice(0, -1);
    }
    if (text.length > 0 || (final && scalar.offset === 0)) {
      emit({
        kind: "attachment",
        lineOffset: this.lineOffset,
        group: scalar.item.group,
        index: scalar.item.index,
        field: scalar.field,
        textOffset: scalar.offset,
        text,
      });
      scalar.offset += text.length;
    }
  }
  #endScalar(emit: Emit): void {
    const scalar = this.#scalar;
    if (scalar === undefined) return;
    this.#chunk("", true, emit);
    if (scalar.key) {
      const frame = scalar.frame,
        key = scalar.buffer;
      if (!scalar.overflow && frame.path !== undefined && frame.item !== undefined) {
        const path = frame.path + key,
          fields = historyAttachmentFields[frame.item.group];
        const known =
          (frame.item === this.#record && groups.has(key)) ||
          Object.keys(fields).some((field) => field === path || field.startsWith(path + "."));
        if (known) {
          if (frame.seen.has(key)) this.#bad(frame.item);
          frame.seen.add(key);
          frame.key = key;
        }
      }
    }
    this.#scalar = undefined;
  }

  token(token: Token, emit: Emit): void {
    switch (token.name) {
      case "startObject":
        this.#container("object", emit);
        break;
      case "startArray":
        this.#container("array", emit);
        break;
      case "endObject":
      case "endArray": {
        const frame = this.#frames.pop();
        if (frame?.endItem && frame.item !== undefined) this.#end(frame.item, emit);
        if (this.#frames.length === 0) this.#closed = true;
        break;
      }
      case "startKey":
        this.#start(true, "string", emit);
        break;
      case "startString":
        this.#start(false, "string", emit);
        break;
      case "startNumber":
        this.#start(false, "number", emit);
        break;
      case "stringChunk":
      case "numberChunk":
        this.#chunk(token.value, false, emit);
        break;
      case "endKey":
      case "endString":
      case "endNumber":
        this.#endScalar(emit);
        break;
      case "trueValue":
      case "falseValue":
      case "nullValue":
        this.#start(false, token.name === "nullValue" ? "null" : "boolean", emit);
        this.#chunk(token.name === "trueValue" ? "true" : "false", true, emit);
        this.#scalar = undefined;
        break;
      default:
        break;
    }
  }
}
