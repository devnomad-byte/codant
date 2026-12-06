import type { Token } from "stream-json/core/parser.js";
import { isSafeZhipuSourceField } from "./zhipu-search-audit.js";

export type HistoryZhipuSourceField =
  | "version"
  | "state"
  | "responseComplete"
  | "omittedBatches"
  | "batch.kind"
  | "batch.omittedEntries"
  | "entry.kind"
  | "refer"
  | "link"
  | "title"
  | "media"
  | "publish_date"
  | "icon"
  | "issue.field"
  | "issue.reason";

export type HistoryZhipuSource =
  | {
      readonly kind: "zhipuSource";
      readonly lineOffset: number;
      readonly batchIndex?: number;
      readonly entryIndex?: number;
      readonly issueIndex?: number;
      readonly field: HistoryZhipuSourceField;
      /** Offset in the saved, privacy-checked public scalar, measured in UTF-16 units. */
      readonly textOffset: number;
      readonly text: string;
    }
  | {
      readonly kind: "zhipuSourceEnd";
      readonly lineOffset: number;
      readonly valid: boolean;
      readonly message?: string;
    };

type Scope =
  | "root"
  | "source"
  | "batches"
  | "batch"
  | "entries"
  | "entry"
  | "fields"
  | "issues"
  | "issue"
  | "skip";
type Kind = "object" | "array" | "string" | "number" | "boolean" | "null";
type Indices = { batchIndex?: number; entryIndex?: number; issueIndex?: number };
interface Frame extends Indices {
  readonly scope: Scope;
  readonly seen: Set<string>;
  key?: string | undefined;
  next: number;
}
interface Target extends Indices {
  scope?: Scope;
  field?: HistoryZhipuSourceField;
  rawField?: "refer" | "link" | "title" | "media" | "publish_date" | "icon";
  ignored?: boolean;
}
interface Scalar {
  readonly key: boolean;
  readonly frame: Frame;
  readonly kind: Kind;
  readonly target: Target;
  text: string;
  units: number;
  bytes: number;
  carry: string;
  overflow: boolean;
}
type Emit = (fragment: HistoryZhipuSource) => void;

const MAX_FIELD_BYTES = 16 * 1024;
const MAX_OBSERVATION_BYTES = 256 * 1024;
const SOURCE_FIELDS = new Set([
  "refer",
  "link",
  "title",
  "media",
  "publish_date",
  "content",
  "icon",
]);
const REQUIRED: Partial<Record<Scope, readonly string[]>> = {
  source: ["version", "state", "responseComplete", "batches", "omittedBatches"],
  batch: ["kind", "entries", "omittedEntries"],
  entry: ["kind", "fields", "issues"],
  issue: ["field", "reason"],
};
const KEYS: Partial<Record<Scope, readonly string[]>> = {
  source: REQUIRED.source ?? [],
  batch: REQUIRED.batch ?? [],
  entry: REQUIRED.entry ?? [],
  fields: [...SOURCE_FIELDS],
  issue: REQUIRED.issue ?? [],
};

/** A bounded view of one saved observation, never a claim that the provider searched. */
export class HistoryZhipuSourceFilter {
  #frames: Frame[] = [];
  #scalar: Scalar | undefined;
  #present = false;
  #closed = false;
  #bad: string | undefined;
  #bytes = 0;
  #encodedBytes = 0;
  #inSource = false;
  readonly #fragments: Extract<HistoryZhipuSource, { kind: "zhipuSource" }>[] = [];

  constructor(private readonly lineOffset: number) {}

  #fail(reason = "来源观察损坏或超出上限；已读字段不代表搜索成功。"): void {
    this.#bad ??= reason;
  }

  /** Conservative canonical JSON accounting includes delimiters, keys and escapes. */
  #account(token: Token): void {
    let bytes = 0;
    switch (token.name) {
      case "startObject":
      case "startArray":
        bytes = 2; // Delimiter plus a possible comma.
        break;
      case "endObject":
      case "endArray":
      case "startNumber":
        bytes = 1;
        break;
      case "startKey":
        bytes = 4; // Quotes, colon and a possible comma.
        break;
      case "startString":
        bytes = 3; // Quotes and a possible comma.
        break;
      case "stringChunk":
        bytes = Buffer.byteLength(JSON.stringify(token.value), "utf8") - 2;
        break;
      case "numberChunk":
        bytes = Buffer.byteLength(token.value, "utf8");
        break;
      case "trueValue":
      case "falseValue":
      case "nullValue":
        bytes = token.name === "falseValue" ? 6 : 5;
        break;
      default:
        break;
    }
    this.#encodedBytes = Math.min(Number.MAX_SAFE_INTEGER, this.#encodedBytes + bytes);
    if (this.#encodedBytes > MAX_OBSERVATION_BYTES) this.#fail();
  }

  #indices(frame: Indices): Indices {
    return {
      ...(frame.batchIndex === undefined ? {} : { batchIndex: frame.batchIndex }),
      ...(frame.entryIndex === undefined ? {} : { entryIndex: frame.entryIndex }),
      ...(frame.issueIndex === undefined ? {} : { issueIndex: frame.issueIndex }),
    };
  }

  #target(kind: Kind): Target {
    const frame = this.#frames.at(-1);
    if (frame === undefined) return { scope: kind === "object" ? "root" : "skip" };
    if (frame.scope === "skip") return { scope: "skip" };
    const key = frame.key;
    frame.key = undefined;
    if (frame.scope === "root") {
      if (key !== "zhipuSearchObservation") return { scope: "skip" };
      this.#present = true;
      if (kind !== "object") {
        this.#fail();
        return { scope: "skip" };
      }
      return { scope: "source" };
    }
    const indices = this.#indices(frame);
    if (frame.scope === "batches" || frame.scope === "entries" || frame.scope === "issues") {
      const index = frame.next++;
      const max = frame.scope === "batches" ? 8 : frame.scope === "entries" ? 50 : 7;
      if (index >= max || kind !== "object") {
        this.#fail();
        return { scope: "skip" };
      }
      return frame.scope === "batches"
        ? { scope: "batch", batchIndex: index }
        : frame.scope === "entries"
          ? { ...indices, scope: "entry", entryIndex: index }
          : { ...indices, scope: "issue", issueIndex: index };
    }
    if (key === undefined || !(KEYS[frame.scope] ?? []).includes(key)) {
      this.#fail();
      return { scope: "skip" };
    }
    if (frame.scope === "source" && key === "batches") {
      if (kind !== "array") this.#fail();
      return { scope: kind === "array" ? "batches" : "skip" };
    }
    if (frame.scope === "batch" && key === "entries") {
      if (kind !== "array") this.#fail();
      return { ...indices, scope: kind === "array" ? "entries" : "skip" };
    }
    if (frame.scope === "entry" && (key === "fields" || key === "issues")) {
      const expected = key === "fields" ? "object" : "array";
      if (kind !== expected) this.#fail();
      return { ...indices, scope: kind === expected ? key : "skip" };
    }
    const field: HistoryZhipuSourceField | undefined =
      frame.scope === "source"
        ? (key as HistoryZhipuSourceField)
        : frame.scope === "batch"
          ? (`batch.${key}` as HistoryZhipuSourceField)
          : frame.scope === "entry"
            ? (`entry.${key}` as HistoryZhipuSourceField)
            : frame.scope === "issue"
              ? (`issue.${key}` as HistoryZhipuSourceField)
              : frame.scope === "fields" && key !== "content"
                ? (key as HistoryZhipuSourceField)
                : undefined;
    const expected =
      field === "version" || field === "omittedBatches" || field === "batch.omittedEntries"
        ? "number"
        : field === "responseComplete"
          ? "boolean"
          : "string";
    if (kind !== expected) {
      this.#fail();
      return { scope: "skip" };
    }
    return {
      ...indices,
      ...(field === undefined ? { ignored: true } : { field }),
      ...(frame.scope === "fields" && key !== "content"
        ? { rawField: key as NonNullable<Target["rawField"]> }
        : {}),
    };
  }

  #begin(kind: Kind): void {
    const target = this.#target(kind);
    if (kind === "object" || kind === "array") {
      this.#frames.push({ scope: target.scope ?? "skip", seen: new Set(), next: 0, ...target });
    } else {
      const frame = this.#frames.at(-1);
      if (frame !== undefined)
        this.#scalar = {
          key: false,
          frame,
          kind,
          target,
          text: "",
          units: 0,
          bytes: 0,
          carry: "",
          overflow: false,
        };
    }
  }

  #chunk(value: string): void {
    const scalar = this.#scalar;
    if (scalar === undefined) return;
    if (!scalar.key && scalar.target.scope === "skip") return;
    scalar.units += value.length;
    const limit = scalar.key ? 64 : scalar.kind === "number" ? 32 : MAX_FIELD_BYTES;
    if (scalar.units > limit) scalar.overflow = true;
    if (!scalar.key) {
      let text = scalar.carry + value;
      scalar.carry = "";
      const last = text.charCodeAt(text.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        scalar.carry = text.slice(-1);
        text = text.slice(0, -1);
      }
      scalar.bytes += Buffer.byteLength(text, "utf8");
      if (scalar.bytes > MAX_FIELD_BYTES) scalar.overflow = true;
    }
    if (!scalar.overflow && !scalar.target.ignored && (scalar.key || this.#bad === undefined))
      scalar.text += value;
  }

  #endScalar(): void {
    const scalar = this.#scalar;
    this.#scalar = undefined;
    if (scalar === undefined) return;
    const { frame, target } = scalar;
    if (scalar.key) {
      if (scalar.overflow) {
        if (frame.scope !== "skip" && frame.scope !== "root") this.#fail();
        frame.key = undefined;
        return;
      }
      const key = scalar.text;
      const known =
        frame.scope === "root"
          ? key === "zhipuSearchObservation"
          : (KEYS[frame.scope] ?? []).includes(key);
      if (known) {
        if (frame.seen.has(key)) this.#fail();
        frame.seen.add(key);
      } else if (frame.scope !== "root" && frame.scope !== "skip") {
        this.#fail();
      }
      frame.key = key;
      return;
    }
    if (target.scope === "skip") return;
    if (this.#bad !== undefined) return;
    scalar.bytes += Buffer.byteLength(scalar.carry, "utf8");
    if (scalar.overflow || scalar.bytes > MAX_FIELD_BYTES) {
      this.#fail();
      return;
    }
    this.#bytes += scalar.bytes;
    if (this.#bytes > MAX_OBSERVATION_BYTES) {
      this.#fail();
      return;
    }
    const field = target.field;
    if (field === undefined) return;
    const text = scalar.text;
    const number = Number(text);
    if (
      (field === "version" && number !== 1) ||
      ((field === "omittedBatches" || field === "batch.omittedEntries") &&
        (!Number.isSafeInteger(number) || number < 0)) ||
      (field === "state" && text !== "observed" && text !== "unconfirmed") ||
      (field === "batch.kind" && text !== "array" && text !== "malformed") ||
      (field === "entry.kind" && text !== "source" && text !== "malformed") ||
      (field === "issue.field" && !SOURCE_FIELDS.has(text)) ||
      (field === "issue.reason" && !["missing", "invalid", "size_limit", "privacy"].includes(text))
    ) {
      this.#fail();
      return;
    }
    if (target.rawField !== undefined && !isSafeZhipuSourceField(target.rawField, text)) {
      this.#fail("来源字段未通过隐私核验，已隐藏；其余字段不代表搜索成功。");
      return;
    }
    this.#fragments.push({
      kind: "zhipuSource",
      lineOffset: this.lineOffset,
      ...this.#indices(target),
      field,
      textOffset: 0,
      text,
    });
  }

  token(token: Token): void {
    const wasInside = this.#inSource;
    if (wasInside) this.#account(token);
    switch (token.name) {
      case "startObject":
      case "startArray":
        this.#begin(token.name === "startObject" ? "object" : "array");
        if (!wasInside && this.#frames.at(-1)?.scope === "source") {
          this.#inSource = true;
          this.#account(token);
        }
        break;
      case "endObject":
      case "endArray": {
        const frame = this.#frames.pop();
        if (frame !== undefined) {
          for (const key of REQUIRED[frame.scope] ?? []) if (!frame.seen.has(key)) this.#fail();
          if (frame.scope === "source") {
            this.#closed = true;
            this.#inSource = false;
          }
        }
        break;
      }
      case "startKey": {
        const frame = this.#frames.at(-1);
        if (frame !== undefined)
          this.#scalar = {
            key: true,
            frame,
            kind: "string",
            target: {},
            text: "",
            units: 0,
            bytes: 0,
            carry: "",
            overflow: false,
          };
        break;
      }
      case "startString":
        this.#begin("string");
        break;
      case "startNumber":
        this.#begin("number");
        break;
      case "stringChunk":
      case "numberChunk":
        this.#chunk(token.value);
        break;
      case "endKey":
      case "endString":
      case "endNumber":
        this.#endScalar();
        break;
      case "trueValue":
      case "falseValue":
      case "nullValue":
        this.#begin(token.name === "nullValue" ? "null" : "boolean");
        this.#chunk(token.name === "trueValue" ? "true" : "false");
        this.#endScalar();
        break;
      default:
        break;
    }
  }

  finish(validRecord: boolean, role: string | undefined, emit: Emit): void {
    if (!this.#present) return;
    if (!validRecord || !this.#closed) this.#fail();
    if (role !== "assistant" && role !== "system")
      this.#fail("来源观察未附着于助手或系统记录；已读字段不代表搜索成功。");
    else for (const fragment of this.#fragments) emit(fragment);
    emit({
      kind: "zhipuSourceEnd",
      lineOffset: this.lineOffset,
      valid: this.#bad === undefined,
      ...(this.#bad === undefined ? {} : { message: this.#bad }),
    });
    this.#frames = [];
    this.#scalar = undefined;
    this.#fragments.length = 0;
  }
}
