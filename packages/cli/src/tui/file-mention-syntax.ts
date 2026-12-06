/** One UTF-16 lexical grammar for editing, completion and explicit file references. */
export interface FileMentionToken {
  readonly start: number;
  readonly end: number;
  readonly path: string;
  readonly quoted: boolean;
  readonly closed: boolean;
  readonly error?: string;
}

const white = (character: string | undefined): boolean =>
  character !== undefined && /\s/u.test(character);

function scalarPath(path: string): boolean {
  for (let i = 0; i < path.length; i += 1) {
    const unit = path.charCodeAt(i);
    if (unit === 0) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = path.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

/** Incomplete JSON escapes remain editable; only fully decoded prefix units become a query. */
function quotedPrefix(raw: string): string {
  let result = "";
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i] ?? "";
    if (char === '"' || char.charCodeAt(0) < 0x20) break;
    if (char !== "\\") {
      result += char;
      continue;
    }
    const escape = raw[++i];
    if (escape === undefined) break;
    if (escape === "u") {
      const digits = raw.slice(i + 1, i + 5);
      if (!/^[0-9a-f]{4}$/iu.test(digits)) break;
      result += String.fromCharCode(Number.parseInt(digits, 16));
      i += 4;
    } else {
      const values: Readonly<Record<string, string>> = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      };
      const value = values[escape];
      if (value === undefined) break;
      result += value;
    }
  }
  // A caret may split a UTF-16 surrogate or a typed \u pair; do not send an invalid query.
  const last = result.charCodeAt(result.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? result.slice(0, -1) : result;
}

export function fileMentionTokens(text: string): readonly FileMentionToken[] {
  const tokens: FileMentionToken[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "@" || (start > 0 && !white(text[start - 1]))) continue;
    const quoted = text[start + 1] === '"';
    let end = start + 1;
    let closed = !quoted;
    let path = "";
    let error: string | undefined;
    if (quoted) {
      end += 1;
      while (end < text.length) {
        const character = text[end++];
        if (character === "\\") {
          if (end < text.length) end += 1;
        } else if (character === '"') {
          closed = true;
          break;
        }
      }
      if (!closed) {
        path = quotedPrefix(text.slice(start + 2, end));
        error = "文件提及的JSON引号尚未闭合。";
      } else {
        try {
          const decoded: unknown = JSON.parse(text.slice(start + 1, end));
          if (typeof decoded !== "string") throw new Error("文件路径必须是JSON字符串。");
          path = decoded;
        } catch {
          error = "文件提及包含无效的JSON字符串转义。";
        }
        if (end < text.length && !white(text[end])) {
          while (end < text.length && !white(text[end])) end += 1;
          error = "JSON文件提及后须为空白或消息结尾。";
        }
      }
    } else {
      while (end < text.length && !white(text[end])) end += 1;
      path = text.slice(start + 1, end);
    }
    if (!scalarPath(path)) error = "文件提及路径必须是合法Unicode且不含NUL。";
    tokens.push(
      Object.freeze({
        start,
        end,
        path,
        quoted,
        closed,
        ...(error === undefined ? {} : { error }),
      }),
    );
    start = end - 1;
  }
  return Object.freeze(tokens);
}

export function fileMentionPrefix(
  text: string,
  mention: FileMentionToken,
  cursorOffset: number,
): string {
  const from = mention.start + (mention.quoted ? 2 : 1);
  const until = Math.max(from, Math.min(cursorOffset, mention.end));
  return mention.quoted ? quotedPrefix(text.slice(from, until)) : text.slice(from, until);
}

export function encodeFileMention(path: string): string {
  if (path.length === 0 || !scalarPath(path)) throw new Error("文件提及路径为空或Unicode无效。");
  return /[\s"\\]/u.test(path) ? "@" + JSON.stringify(path) : "@" + path;
}

/** Original user text is retained separately; this returns only explicit ordered references. */
export function parseFileMentions(text: string): readonly { readonly path: string }[] {
  const refs: { readonly path: string }[] = [];
  for (const mention of fileMentionTokens(text)) {
    if (mention.error !== undefined) throw new Error(mention.error);
    if (mention.path.length === 0) {
      if (mention.quoted) throw new Error("文件提及路径不能为空。");
      continue;
    }
    refs.push(Object.freeze({ path: mention.path }));
  }
  return Object.freeze(refs);
}
