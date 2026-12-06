/**
 * @文件提及（DDD30 C 组）：检测/过滤/替换——composer 集成的纯函数层。
 * zcode app-file-mentions.ts 规则同构：@ 前须行首/空白；@ 至光标无空白=活动 token。
 */
import { resolve, sep } from "node:path";
import { encodeFileMention, fileMentionPrefix, fileMentionTokens } from "./file-mention-syntax.js";

export const MENTION_SIGIL = "@";

export interface ActiveMention {
  readonly triggerIndex: number;
  readonly endOffset: number;
  readonly token: string;
}

/** Cursor and token offsets are UTF-16; Composer converts grapheme indices at its boundary. */
export function activeMention(text: string, cursorOffset = text.length): ActiveMention | undefined {
  if (!Number.isInteger(cursorOffset) || cursorOffset < 0 || cursorOffset > text.length)
    return undefined;
  const mention = fileMentionTokens(text).find(
    (token) => cursorOffset > token.start && cursorOffset <= token.end,
  );
  if (mention === undefined) return undefined;
  return {
    triggerIndex: mention.start,
    endOffset: mention.end,
    token: fileMentionPrefix(text, mention, cursorOffset),
  };
}
/** 过滤建议：子串（大小写不敏感）+ 路径段前缀匹配（pk/co 匹配 packages/core）。 */
export function filterSuggestions(files: readonly string[], token: string, limit = 8): string[] {
  const q = token.toLowerCase();
  const scored: { file: string; score: number }[] = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    let score = -1;
    const direct = lower.indexOf(q);
    if (direct >= 0) score = direct === 0 ? 0 : 1;
    else if (q.includes("/")) {
      // 段匹配：token 含 / 时按段前缀比对（packages/co → packages/core/…）
      const segs = lower.split("/");
      const qSegs = q.split("/");
      let segHit = true;
      for (let i = 0; i < qSegs.length && i < segs.length; i += 1) {
        const seg = segs[i];
        const qSeg = qSegs[i];
        if (seg === undefined || qSeg === undefined || !seg.startsWith(qSeg)) {
          segHit = false;
          break;
        }
      }
      if (segHit) score = 2;
    }
    if (score >= 0) scored.push({ file, score });
  }
  scored.sort((a, b) => a.score - b.score || a.file.length - b.file.length);
  return scored.slice(0, limit).map((s) => s.file);
}

/** 选中替换：triggerIndex..endOffset 切片换为 @路径（保留 @——发送期展开按 @ 词匹配），返回新文本与新光标。 */
export function spliceMention(
  text: string,
  mention: ActiveMention,
  replacement: string,
): { text: string; cursor: number } {
  const head = text.slice(0, mention.triggerIndex);
  const tail = text.slice(mention.endOffset);
  const withSigil = encodeFileMention(replacement);
  const separator = tail.length === 0 || !/^\s/u.test(tail) ? " " : "";
  return {
    text: head + withSigil + separator + tail,
    cursor: head.length + withSigil.length + 1,
  };
}

export interface MentionExpansion {
  readonly text: string;
  readonly failures: readonly string[];
}

const EXPAND_LIMIT_FILES = 8;
const EXPAND_LIMIT_CHARS = 32 * 1024;

export interface MentionFileReader {
  (path: string): string | undefined;
}

/**
 * 发送展开（C4）：@路径 → 文件块拼入消息（≤32K/文件；>8 个或越界拒展开并收集提示）。
 * 读取失败/二进制 → [@path 读取失败] 标注不阻断。reader 由调用方注入（可测）。
 */
export function expandMentions(
  text: string,
  workspaceRoot: string,
  readFileUtf8: MentionFileReader,
): MentionExpansion {
  const words = text.split(/(\s+)/); // 保留空白分隔
  const failures: string[] = [];
  const blocks: string[] = [];
  let mentions = 0;
  const out: string[] = [];
  for (const word of words) {
    if (!word.startsWith(MENTION_SIGIL) || word.length <= 1) {
      out.push(word);
      continue;
    }
    const path = word.slice(1);
    mentions += 1;
    if (mentions > EXPAND_LIMIT_FILES) {
      failures.push(`@提及超过 ${EXPAND_LIMIT_FILES} 个上限——请分条发送`);
      out.push(word);
      continue;
    }
    const resolved = resolveSafe(workspaceRoot, path);
    if (resolved === undefined) {
      failures.push(`@${path} 超出工作区边界——已跳过`);
      out.push(word);
      continue;
    }
    const content = readFileUtf8(resolved);
    if (content === undefined) {
      failures.push(`@${path} 读取失败（二进制或不存在）——已标注`);
      out.push(`[@${path} 读取失败]`);
      continue;
    }
    const body =
      content.length > EXPAND_LIMIT_CHARS
        ? `${content.slice(0, EXPAND_LIMIT_CHARS)}\n…（已截断，全文请用 read_file 读取）`
        : content;
    blocks.push(`\n[@文件 ${path}]\n${body}`);
    out.push(`@${path}`); // 原词保留（模型可追溯引用来源）
  }
  return { text: out.join("") + blocks.join(""), failures };
}

/** 越界判定（与 read_file 同边界）：解析后必须仍在 workspace 内。 */
function resolveSafe(workspaceRoot: string, p: string): string | undefined {
  const absolute = resolve(workspaceRoot, p);
  const root = resolve(workspaceRoot);
  return absolute === root || absolute.startsWith(root + sep) ? absolute : undefined;
}
