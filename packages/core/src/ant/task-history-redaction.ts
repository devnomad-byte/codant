import { TaskHistoryEncodedPathRedactor } from "./task-history-encoded-path.js";

const MARKER = "[REDACTED_SECRET]";
const KEY =
  /^(?:api[-_]?key|key|(?:access|refresh|security)[-_]?token|token|secret|password|passwd|signature|sig|credential|authorization|x-amz-(?:credential|signature|security-token))$/iu;
const START =
  /codant-path-v1:|\b(?:Authorization|(?:[a-z][\w-]*[_-])?(?:api[-_]?key|(?:access|refresh)[-_]?token|token|secret|password|passwd))(?=["'\s:=])|--(?:api[-_]?key|(?:access|refresh)[-_]?token|token|secret|password|passwd)(?=\s)|\b(?:Bearer|Basic)(?=\s)|\b(?:sk|rk)-|\b[a-z][a-z0-9+.-]*:\/\//iu;

export function isSensitiveHistoryUrlKey(key: string): boolean {
  return KEY.test(key);
}

function redactUrl(value: string): string {
  try {
    const safeValue = value.replace(/codant-path-v1:[A-Za-z0-9+/=]*/giu, "[REDACTED_PATH]");
    const url = new URL(safeValue);
    let changed = url.username !== "" || url.password !== "";
    url.username = "";
    url.password = "";
    for (const key of new Set(url.searchParams.keys())) {
      if (!isSensitiveHistoryUrlKey(key)) continue;
      url.searchParams.set(key, MARKER);
      changed = true;
    }
    return changed ? url.toString() : safeValue;
  } catch {
    return MARKER;
  }
}

/** One public JSON scalar. State survives pages, so a split credential is never released. */
export class TaskHistoryRedactor {
  readonly #encodedPath = new TaskHistoryEncodedPathRedactor();
  #pending = "";
  #mode: "normal" | "key" | "secret-start" | "secret" | "url" | "encoded-path" = "normal";
  #quote: string | undefined;
  #keyQuote = false;
  #authorization = false;
  #escaped = false;
  #url = "";
  #longUrl = false;

  constructor(private readonly maxUrlChars = 8192) {
    if (!Number.isSafeInteger(maxUrlChars) || maxUrlChars < 1 || maxUrlChars > 16 * 1024)
      throw new RangeError("历史来源 URL 缓冲上限无效");
  }

  push(text: string, end = false): string {
    this.#pending += this.#encodedPath.push(text, end);
    let output = "";
    while (this.#pending.length > 0) {
      if (this.#mode === "normal") {
        const found = START.exec(this.#pending);
        if (found === null) {
          let length = end ? this.#pending.length : Math.max(0, this.#pending.length - 256);
          if (length > 0 && /[\uD800-\uDBFF]/u.test(this.#pending[length - 1] ?? "")) length--;
          output += this.#pending.slice(0, length);
          this.#pending = this.#pending.slice(length);
          break;
        }
        output += this.#pending.slice(0, found.index);
        this.#pending = this.#pending.slice(found.index + found[0].length);
        if (found[0].toLowerCase() === "codant-path-v1:") {
          output += "[REDACTED_PATH]";
          this.#mode = "encoded-path";
        } else if (found[0].endsWith("://")) {
          this.#mode = "url";
          this.#url = found[0];
        } else if (/^(?:sk|rk)-$/iu.test(found[0]) || /^(?:--|Bearer$|Basic$)/iu.test(found[0])) {
          output += /^(?:sk|rk)-$/iu.test(found[0]) ? MARKER : found[0] + " " + MARKER;
          this.#authorization = false;
          this.#mode = "secret-start";
        } else {
          output += found[0];
          this.#authorization = /^Authorization$/iu.test(found[0]);
          this.#keyQuote = false;
          this.#mode = "key";
        }
        continue;
      }
      const char = this.#pending[0] as string;
      if (this.#mode === "encoded-path") {
        if (/[A-Za-z0-9+/=]/u.test(char)) this.#pending = this.#pending.slice(1);
        else this.#mode = "normal";
        continue;
      }
      if (this.#mode === "key") {
        if (/\s/u.test(char) || (!this.#keyQuote && /["']/u.test(char))) {
          if (/["']/u.test(char)) this.#keyQuote = true;
          output += char;
          this.#pending = this.#pending.slice(1);
          continue;
        }
        if (char === ":" || char === "=") {
          output += char + MARKER;
          this.#pending = this.#pending.slice(1);
          this.#mode = "secret-start";
        } else {
          this.#mode = "normal";
          this.#authorization = false;
        }
        continue;
      }
      if (this.#mode === "secret-start") {
        if (/\s/u.test(char)) {
          this.#pending = this.#pending.slice(1);
          continue;
        }
        this.#quote = char === '"' || char === "'" ? char : undefined;
        this.#mode = "secret";
        if (this.#quote !== undefined) this.#pending = this.#pending.slice(1);
        continue;
      }
      if (this.#mode === "secret") {
        const closed =
          this.#quote === undefined
            ? this.#authorization
              ? /[\r\n"'`,;&]/u.test(char)
              : /[\s"'`,;&]/u.test(char)
            : char === this.#quote && !this.#escaped;
        if (closed) {
          if (this.#quote !== undefined) this.#pending = this.#pending.slice(1);
          this.#mode = "normal";
          this.#quote = undefined;
          this.#authorization = false;
          this.#escaped = false;
        } else {
          this.#escaped = char === "\\" && !this.#escaped;
          this.#pending = this.#pending.slice(1);
        }
        continue;
      }
      if (/[\s<>"']/u.test(char)) {
        output += this.#longUrl ? MARKER : redactUrl(this.#url);
        this.#url = "";
        this.#longUrl = false;
        this.#mode = "normal";
      } else {
        if (this.#url.length < this.maxUrlChars) this.#url += char;
        else this.#longUrl = true;
        this.#pending = this.#pending.slice(1);
      }
    }
    if (end && this.#mode === "url") {
      output += this.#longUrl ? MARKER : redactUrl(this.#url);
      this.#url = "";
      this.#mode = "normal";
    }
    return output;
  }
}
