import { getManyValues, none } from "stream-chain/defs.js";
import type { Many } from "stream-chain/defs.js";
import * as parserModule from "stream-json/core/parser.js";
import type { ParserOptions, Token } from "stream-json/core/parser.js";
import { ConfigError } from "../model/types.js";

type RawParser = (text: string | typeof none) => Many<Token> | typeof none;
// stream-json 3.7.0 publishes jsonParser but omits its declaration; same original reader adapter.
const jsonParser = (parserModule as unknown as { jsonParser(options?: ParserOptions): RawParser })
  .jsonParser;
type Saved = Record<string, unknown> | unknown[];
interface Frame {
  readonly path: readonly string[];
  readonly saved: Saved | undefined;
  readonly array: boolean;
  key?: string;
  index: number;
  readonly seen: Set<string>;
}
const ROOT = new Set([
  "version",
  "source",
  "recordId",
  "role",
  "content",
  "name",
  "toolCallId",
  "compacted",
  "taskId",
  "rootTaskId",
  "agentId",
  "generation",
  "toolCalls",
  "planFact",
  "message",
  "envelope",
]);
const MESSAGE = new Set(["role", "content", "name", "toolCallId"]);
function selected(path: readonly string[]): boolean {
  if (path.length === 0) return true;
  if (path[0] === "planFact") return true;
  if (path.length === 1) return ROOT.has(path[0] as string);
  if (path[0] === "toolCalls")
    return (
      path.length <= 2 || (path.length === 3 && ["callId", "name"].includes(path[2] as string))
    );
  if (path[0] === "message") return path.length === 2 && MESSAGE.has(path[1] as string);
  if (path[0] === "envelope")
    return (
      (path.length === 2 && ["id", "source", "message"].includes(path[1] as string)) ||
      (path.length === 3 && path[1] === "message" && MESSAGE.has(path[2] as string))
    );
  return false;
}

/** One raw row: skipped ordinary text never accumulates; selected state is at most 512KiB. */
export class PlanHistoryRecord {
  #parser: RawParser | undefined = jsonParser({ packValues: false });
  #frames: Frame[] = [];
  #scalar:
    | {
        key: boolean;
        number: boolean;
        path: readonly string[];
        keep: boolean;
        text: string;
        overflow: boolean;
      }
    | undefined;
  #record: Saved | undefined;
  #failure: unknown;
  #hasPlan = false;
  #overflow = false;
  #stored = 0;
  #closed = false;

  push(text: string): void {
    // A streamed UTF8 decoder may prepend up to3 bytes retained from the previous raw8KiB read.
    if (Buffer.byteLength(text, "utf8") > 8192 + 3)
      throw new ConfigError("计划解码片段超过8KiB+3字节carry预算");
    this.#parse(text);
  }
  finish(): { record: Saved | undefined; failure: unknown; hasPlan: boolean; overflow: boolean } {
    this.#parse(none);
    if (!this.#closed && this.#failure === undefined)
      this.#failure = new Error("Incomplete raw JSON object");
    this.#parser = undefined;
    this.#frames = [];
    this.#scalar = undefined;
    return {
      record: this.#record,
      failure: this.#failure,
      hasPlan: this.#hasPlan,
      overflow: this.#overflow,
    };
  }
  #parse(input: string | typeof none): void {
    if (this.#failure !== undefined || this.#parser === undefined) return;
    try {
      const output = this.#parser(input);
      if (output !== none) for (const token of getManyValues(output)) this.#token(token);
    } catch (cause) {
      this.#failure = cause;
      this.#parser = undefined;
      this.#frames = [];
      this.#scalar = undefined;
    }
  }
  #path(): readonly string[] {
    const frame = this.#frames[this.#frames.length - 1];
    if (frame === undefined) return [];
    return [...frame.path, frame.array ? String(frame.index++) : (frame.key ?? "")];
  }
  #save(path: readonly string[], value: unknown): void {
    const parent = this.#frames[this.#frames.length - 1];
    if (path.length === 0) {
      if (this.#record !== undefined) throw new Error("Repeated raw root");
      this.#record = value as Saved;
      return;
    }
    if (parent?.saved === undefined || !selected(path)) return;
    const key = path[path.length - 1] as string;
    if (Array.isArray(parent.saved)) {
      if (parent.saved.length >= 1024) throw new ConfigError("原计划调用或清单成员超过解析预算");
      parent.saved.push(value);
    } else {
      if (Object.hasOwn(parent.saved, key))
        throw new ConfigError("原计划相关字段重复，未采用后写覆盖");
      parent.saved[key] = value;
    }
  }
  #startScalar(key: boolean, number: boolean): void {
    const path = key ? [] : this.#path();
    this.#scalar = { key, number, path, keep: key || selected(path), text: "", overflow: false };
  }
  #chunk(text: string): void {
    const scalar = this.#scalar;
    if (scalar === undefined || !scalar.keep) return;
    const limit = scalar.key || scalar.number ? 64 : 64 * 1024;
    const retained = text.slice(0, Math.max(0, limit - scalar.text.length));
    scalar.text += retained;
    this.#stored += retained.length * 2;
    if (retained.length !== text.length) {
      scalar.overflow = true;
      if (!scalar.key) this.#overflow = true;
    }
    if (this.#stored > 512 * 1024) throw new ConfigError("原计划相关字段超过512KiB解析预算");
  }
  #endScalar(): void {
    const scalar = this.#scalar;
    this.#scalar = undefined;
    if (scalar === undefined) return;
    if (scalar.key) {
      const frame = this.#frames[this.#frames.length - 1];
      if (frame === undefined || frame.array) throw new Error("Raw key without object");
      frame.key = scalar.overflow ? "" : scalar.text;
      if (frame.path.length === 0 && frame.key === "planFact") this.#hasPlan = true;
      if (frame.saved !== undefined && selected([...frame.path, frame.key])) {
        if (frame.seen.has(frame.key)) throw new ConfigError("原计划相关键重复");
        frame.seen.add(frame.key);
      }
    } else if (scalar.keep)
      this.#save(scalar.path, scalar.number ? Number(scalar.text) : scalar.text);
  }
  #token(token: Token): void {
    switch (token.name) {
      case "startObject":
      case "startArray": {
        if (this.#frames.length >= 64) throw new ConfigError("原计划相关JSON嵌套超过64层");
        const path = this.#path(),
          array = token.name === "startArray";
        const saved: Saved | undefined = selected(path)
          ? array
            ? []
            : (Object.create(null) as Record<string, unknown>)
          : undefined;
        if (saved !== undefined) this.#save(path, saved);
        this.#frames.push({ path, saved, array, index: 0, seen: new Set() });
        break;
      }
      case "endObject":
      case "endArray":
        this.#frames.pop();
        if (this.#frames.length === 0) this.#closed = true;
        break;
      case "startKey":
        this.#startScalar(true, false);
        break;
      case "startString":
        this.#startScalar(false, false);
        break;
      case "startNumber":
        this.#startScalar(false, true);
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
      case "nullValue": {
        const path = this.#path();
        this.#save(path, token.value);
        break;
      }
      default:
        break;
    }
  }
}
