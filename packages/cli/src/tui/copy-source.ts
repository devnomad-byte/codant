import type { Message } from "./view.js";

export interface CopySourceItem {
  readonly id: string;
  readonly kind: "user" | "assistant" | "tool" | "system" | "draft";
  readonly text: string;
  readonly completeness: "complete" | "fragment" | "preview" | "summary";
}
export type CopySelector =
  | { readonly kind: "code"; readonly index: number }
  | { readonly kind: "lines" | "chars"; readonly start: number; readonly end: number };

/** Local IDs are scoped to the current conversation; callers retain their scene when selecting. */
export function listCopySources(messages: readonly Message[], draft: string): CopySourceItem[] {
  return [
    ...messages.map((message): CopySourceItem => ({
      id: String(message.id),
      kind: message.kind ?? "system",
      text: message.copySource?.text ?? message.text,
      completeness:
        message.copySource?.completeness ??
        (message.kind === "user"
          ? "complete"
          : message.kind === "assistant"
            ? "fragment"
            : "summary"),
    })),
    { id: "draft", kind: "draft", text: draft, completeness: "fragment" },
  ];
}

export function latestCompleteCopy(messages: readonly Message[]): CopySourceItem | undefined {
  const message = messages.findLast(
    (item) => item.kind === "assistant" && item.copySource?.completeness === "complete",
  );
  return message ? listCopySources([message], "")[0] : undefined;
}

export function assertCopyText(text: string, ascii = false): string {
  if (!text.length)
    throw new Error(
      ascii
        ? "No text to copy. Choose another source or range."
        : "复制内容为空，请选择有正文的来源或范围。",
    );
  if (text.includes("\0"))
    throw new Error(
      ascii
        ? "Text contains NUL. The clipboard was not written."
        : "复制内容含 NUL，未写入剪贴板。",
    );
  if (Buffer.byteLength(text, "utf8") > 16 * 1024 * 1024)
    throw new Error(
      ascii
        ? "Text exceeds 16 MiB. Choose a smaller range."
        : "复制内容超过 16 MiB，请选择代码、行段或字符段。",
    );
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff)
      throw new Error(
        ascii
          ? "Text contains invalid Unicode. The clipboard was not written."
          : "复制内容含无效 Unicode，未写入剪贴板。",
      );
  }
  return text;
}

function position(value: number, ascii: boolean): void {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(
      ascii
        ? "Copy positions must be safe integers starting at 1."
        : "复制位置必须是从 1 开始的整数。",
    );
}

function codeBlock(text: string, index: number, ascii: boolean): string {
  position(index, ascii);
  let fence: string | undefined,
    start = 0,
    count = 0;
  for (const match of text.matchAll(/[^\n]*(?:\n|$)/gu)) {
    const line = match[0].replace(/\r?\n$/u, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!marker) continue;
    const token = marker[1] ?? "",
      suffix = marker[2] ?? "";
    if (fence === undefined) {
      if (token.startsWith("`") && suffix.includes("`")) continue;
      fence = token;
      start = match.index + match[0].length;
    } else if (token[0] === fence[0] && token.length >= fence.length && /^\s*$/u.test(suffix)) {
      if (++count === index) return text.slice(start, match.index);
      fence = undefined;
    }
  }
  throw new Error(
    ascii
      ? "No complete code block at that index. Select a text range."
      : "没有该编号的完整代码围栏，请选择原文范围。",
  );
}

/** Select source coordinates, never sanitized text or terminal-wrap coordinates. */
export function selectCopyText(text: string, selector?: CopySelector, ascii = false): string {
  if (!selector) return assertCopyText(text, ascii);
  if (selector.kind === "code")
    return assertCopyText(codeBlock(text, selector.index, ascii), ascii);
  position(selector.start, ascii);
  position(selector.end, ascii);
  if (selector.end < selector.start)
    throw new Error(ascii ? "The copy range ends before it starts." : "复制范围终点不能早于起点。");
  let start = -1,
    end = -1;
  if (selector.kind === "chars") {
    let count = 0,
      offset = 0;
    for (const character of text) {
      if (++count === selector.start) start = offset;
      offset += character.length;
      if (count === selector.end) {
        end = offset;
        break;
      }
    }
  } else {
    let line = 1,
      offset = 0;
    for (;;) {
      if (line === selector.start) start = offset;
      const newline = text.indexOf("\n", offset);
      if (line === selector.end) {
        end = newline < 0 ? text.length : newline + 1;
        break;
      }
      if (newline < 0) break;
      offset = newline + 1;
      line++;
    }
  }
  if (start < 0 || end < start)
    throw new Error(
      ascii
        ? "Copy range exceeds the source. Choose a new range."
        : "复制范围超出原文，请查看来源后重新选择。",
    );
  return assertCopyText(text.slice(start, end), ascii);
}
