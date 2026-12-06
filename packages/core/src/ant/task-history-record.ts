import { getManyValues, none } from "stream-chain/defs.js";
import type { Many } from "stream-chain/defs.js";
import * as parserModule from "stream-json/core/parser.js";
import type { ParserOptions, Token } from "stream-json/core/parser.js";
import { TaskHistoryRedactor } from "./task-history-redaction.js";
import { HistoryZhipuSourceFilter } from "./history-zhipu-source-filter.js";
import type { HistoryZhipuSource } from "./history-zhipu-source-filter.js";

type RawParser = (text: string | typeof none) => Many<Token> | typeof none;
// Installed stream-json 3.7.0 exposes this synchronous parser; its declaration omits the export.
const jsonParser = (parserModule as unknown as { jsonParser(options?: ParserOptions): RawParser })
  .jsonParser;
type ScalarValue = string | number | boolean | null;
export interface TaskHistoryText {
  readonly field: string;
  readonly textOffset: number;
  readonly text: string;
  readonly end: boolean;
  readonly valid?: boolean;
}

function sourceText(source: HistoryZhipuSource, complete: boolean): TaskHistoryText {
  if (source.kind === "zhipuSourceEnd")
    return {
      field: "zhipuSource.end",
      textOffset: 0,
      text: source.valid
        ? complete
          ? "来源观察格式有效，不证明已检索或网页内容真实。"
          : "来源尚未确认或响应不完整，不证明已检索或网页内容真实。"
        : "来源观察不完整、损坏或被保护；搜索结果未确认。",
      end: true,
      valid: source.valid,
    };
  const prefix =
    source.batchIndex === undefined
      ? "zhipuSource"
      : source.entryIndex === undefined
        ? `zhipuSource.batch.${source.batchIndex}`
        : `zhipuSource.batch.${source.batchIndex}.entry.${source.entryIndex}`;
  const field = source.field.startsWith("batch.")
    ? source.field.slice("batch.".length)
    : source.field.startsWith("entry.")
      ? source.field.slice("entry.".length)
      : source.field.startsWith("issue.")
        ? `issue.${source.issueIndex}.${source.field.slice("issue.".length)}`
        : source.field;
  return {
    field: `${prefix}.${field}`,
    textOffset: source.textOffset,
    text: source.text,
    end: true,
  };
}
const META = new Set([
  "version",
  "source",
  "taskId",
  "rootTaskId",
  "sessionId",
  "agentId",
  "generation",
  "recordId",
  "role",
  "name",
  "status",
  "viewId",
  "ts",
  "compacted",
  "envelope.id",
  "envelope.source",
  "sharedMemoryFailure.version",
  "reference.file",
  "reference.bytes",
  "reference.hash",
  "reference.hashAlgorithm",
  "contextSource.taskId",
  "contextSource.rootTaskId",
  "contextSource.agentId",
  "contextSource.generation",
]);
const PUBLIC =
  /^(?:content|toolCallId|name|toolCalls\.\d+\.(?:callId|name|arguments)|observation\.(?:kind|finishReason|model|reportedModel|reasoning|isError|doubt|usage\.(?:inputTokens|outputTokens)|mcp\.(?:actionId|outcome|requestId))|status|reason|viewId|contextSource\.(?:rawCount|lastRecordId|sourceSnapshot)|fact\.(?:id|attempt|outcome|finishReason|cache|model\.(?:alias|provider|wire|requestModel|responseModel)|usage\.(?:inputTokens|outputTokens))|summary)$/u;
interface Frame {
  path: string;
  array: boolean;
  index: number;
  key: string;
  seen: Set<string>;
}
interface Scalar {
  path: string;
  key: boolean;
  number: boolean;
  text: string;
  overflow: boolean;
  selected: boolean;
  redactor?: TaskHistoryRedactor;
  offset: number;
}

/** Bounded metadata pass or streamed public-field pass. Never accumulates raw content/envelopes. */
export class TaskHistoryRecord {
  readonly metadata = new Map<string, ScalarValue>();
  #parser: RawParser | undefined = jsonParser({ packValues: false });
  #frames: Frame[] = [];
  #scalar: Scalar | undefined;
  #started = false;
  #closed = false;
  #failure: string | undefined;
  #output: TaskHistoryText[] = [];
  readonly #source: HistoryZhipuSourceFilter | undefined;
  constructor(
    private readonly body = false,
    includeSearchSources = false,
  ) {
    this.#source = body && includeSearchSources ? new HistoryZhipuSourceFilter(0) : undefined;
  }

  push(text: string): TaskHistoryText[] {
    if (Buffer.byteLength(text, "utf8") > 8195)
      throw new RangeError("History parser input exceeds 8KiB plus UTF8 carry");
    return this.#parse(text);
  }
  finish(): { failure?: string; text: TaskHistoryText[] } {
    const text = this.#parse(none);
    if (!this.#closed && this.#failure === undefined) this.#failure = "记录不是完整 JSON 对象";
    const validRecord = this.#failure === undefined;
    try {
      const role = this.metadata.get("role");
      const observed: TaskHistoryText[] = [];
      let state: string | undefined, responseComplete: string | undefined;
      this.#source?.finish(validRecord, typeof role === "string" ? role : undefined, (fragment) => {
        if (fragment.kind === "zhipuSource") {
          if (fragment.field === "state") state = fragment.text;
          if (fragment.field === "responseComplete") responseComplete = fragment.text;
        }
        if (validRecord || fragment.kind === "zhipuSourceEnd")
          observed.push(sourceText(fragment, state === "observed" && responseComplete === "true"));
      });
      const sourceValid = observed.at(-1)?.valid === true;
      for (const fragment of observed) text.push({ ...fragment, valid: sourceValid });
    } catch {
      this.#failure ??= "来源观察读取失败，未公开原字段";
    }
    this.#parser = undefined;
    this.#frames = [];
    this.#scalar = undefined;
    return { text, ...(this.#failure === undefined ? {} : { failure: this.#failure }) };
  }
  #parse(text: string | typeof none): TaskHistoryText[] {
    this.#output = [];
    if (this.#parser === undefined || this.#failure !== undefined) return this.#output;
    try {
      const tokens = this.#parser(text);
      if (tokens !== none)
        for (const token of getManyValues(tokens)) {
          this.#source?.token(token);
          this.#token(token);
        }
    } catch {
      this.#failure = "记录 JSON 损坏、重复公开字段或超过元数据预算";
      this.#parser = undefined;
      this.#frames = [];
      this.#scalar = undefined;
      this.#output = [];
    }
    return this.#output;
  }
  #path(): string {
    const frame = this.#frames.at(-1);
    if (frame === undefined) return "";
    const key = frame.array ? String(frame.index++) : frame.key;
    return frame.path === "" ? key : `${frame.path}.${key}`;
  }
  #value(path: string, value: ScalarValue): void {
    if (META.has(path)) {
      if (this.metadata.has(path)) throw new Error("Duplicate public metadata");
      this.metadata.set(path, value);
    }
    if (this.body && PUBLIC.test(path))
      this.#output.push({ field: path, textOffset: 0, text: String(value), end: true });
  }
  #beginScalar(key: boolean, number = false): void {
    const path = key ? "" : this.#path();
    this.#scalar = {
      path,
      key,
      number,
      text: "",
      overflow: false,
      selected: !key && PUBLIC.test(path),
      offset: 0,
      ...(this.body && !key && !number && PUBLIC.test(path)
        ? { redactor: new TaskHistoryRedactor() }
        : {}),
    };
  }
  #chunk(text: string): void {
    const scalar = this.#scalar;
    if (scalar === undefined) return;
    if (scalar.key || scalar.number || META.has(scalar.path)) {
      const limit = scalar.key ? 128 : 1024;
      const keep = text.slice(0, Math.max(0, limit - scalar.text.length));
      scalar.text += keep;
      scalar.overflow ||= keep.length !== text.length;
    }
    if (scalar.redactor !== undefined) this.#emit(scalar, scalar.redactor.push(text), false);
  }
  #emit(scalar: Scalar, text: string, end: boolean): void {
    if (text.length === 0 && !end) return;
    const previous = this.#output.at(-1);
    if (
      previous !== undefined &&
      previous.field === scalar.path &&
      !previous.end &&
      previous.textOffset + previous.text.length === scalar.offset
    ) {
      this.#output[this.#output.length - 1] = { ...previous, text: previous.text + text, end };
    } else this.#output.push({ field: scalar.path, textOffset: scalar.offset, text, end });
    scalar.offset += text.length;
  }
  #endScalar(): void {
    const scalar = this.#scalar;
    this.#scalar = undefined;
    if (scalar === undefined) return;
    if (scalar.key) {
      const frame = this.#frames.at(-1);
      if (frame === undefined || frame.array) throw new Error("Invalid key owner");
      frame.key = scalar.overflow ? "#unknown" : scalar.text;
      const path = frame.path === "" ? frame.key : `${frame.path}.${frame.key}`;
      if (
        META.has(path) ||
        PUBLIC.test(path) ||
        ["envelope", "observation", "toolCalls", "reference", "contextSource", "fact"].includes(
          path,
        )
      ) {
        if (frame.seen.has(frame.key)) throw new Error("Duplicate public field");
        frame.seen.add(frame.key);
      }
    } else {
      if (scalar.overflow && (META.has(scalar.path) || scalar.number))
        throw new Error("Metadata overflow");
      if (scalar.number) this.#value(scalar.path, Number(scalar.text));
      else {
        if (META.has(scalar.path)) {
          if (this.metadata.has(scalar.path)) throw new Error("Duplicate metadata");
          this.metadata.set(scalar.path, scalar.text);
        }
        if (scalar.redactor !== undefined) this.#emit(scalar, scalar.redactor.push("", true), true);
      }
    }
  }
  #token(token: Token): void {
    switch (token.name) {
      case "startObject":
      case "startArray": {
        if (this.#frames.length >= 64) throw new Error("Depth limit");
        const path = this.#path();
        if (META.has(path) || PUBLIC.test(path))
          throw new Error("Public scalar has a container value");
        if (this.#frames.length === 0) {
          if (this.#started || token.name !== "startObject") throw new Error("Invalid root");
          this.#started = true;
        }
        this.#frames.push({
          path,
          array: token.name === "startArray",
          index: 0,
          key: "",
          seen: new Set(),
        });
        break;
      }
      case "endObject":
      case "endArray":
        this.#frames.pop();
        if (this.#frames.length === 0) this.#closed = true;
        break;
      case "startKey":
        this.#beginScalar(true);
        break;
      case "startString":
        this.#beginScalar(false);
        break;
      case "startNumber":
        this.#beginScalar(false, true);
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
        this.#value(this.#path(), token.value);
        break;
      default:
        break;
    }
  }
}
