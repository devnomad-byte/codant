import type { CopySelector } from "./copy-source.js";

export const COPY_USAGE =
  "用法：/copy [last|draft|消息ID|select] [code N|lines A:B|chars A:B]；位置从1开始。";
export function parseCopyCommand(
  text: string,
  ascii = false,
): { target: string; selector?: CopySelector } | undefined {
  if (!/^\/copy(?:\s|$)/u.test(text.trim()) || text.includes("\n")) return undefined;
  const words = text.trim().split(/\s+/u).slice(1);
  const target = words[0] ?? "last";
  const usage = ascii
    ? "Usage: /copy [last|draft|ID|select] [code N|lines A:B|chars A:B]. Positions start at 1."
    : COPY_USAGE;
  if (!/^(?:last|draft|select|0|[1-9]\d*)$/u.test(target)) throw new Error(usage);
  if (words.length <= 1) return { target };
  if (words.length !== 3 || target === "select") throw new Error(usage);
  const [, kind, range] = words;
  if (kind === "code" && /^[1-9]\d*$/u.test(range ?? ""))
    return { target, selector: { kind, index: Number(range) } };
  const match = /^([1-9]\d*):([1-9]\d*)$/u.exec(range ?? "");
  if ((kind === "lines" || kind === "chars") && match)
    return { target, selector: { kind, start: Number(match[1]), end: Number(match[2]) } };
  throw new Error(usage);
}
