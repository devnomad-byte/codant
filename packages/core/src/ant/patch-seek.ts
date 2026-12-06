/**
 * 补丁定位器（DDD25 §4.2）：seekSequence 四级模糊——精确→rstrip→trim→Unicode 标点归一
 * （codex seek_sequence.rs 同序，镜像 git apply 的模糊语义）；endOfFile 从尾锚定。纯函数。
 */

/** 常见排版标点→ASCII（Unicode 归一级）。 */
const PUNCTUATION_MAP: Readonly<Record<string, string>> = {
  "\u201C": '"',
  "\u201D": '"',
  "\u2018": "'",
  "\u2019": "'",
  "\u2014": "-",
  "\u2013": "-",
  "\u2026": "...",
  "\u00A0": " ",
};

function normalizeUnicode(text: string): string {
  let out = "";
  for (const ch of text) {
    out += PUNCTUATION_MAP[ch] ?? ch;
  }
  return out;
}

/** One plan shares this finite character work across all anchors, chunks and tolerance levels. */
export interface SequenceWork {
  remaining: number;
}

function charge(work: SequenceWork | undefined, left: string, right: string): void {
  if (work === undefined) return;
  work.remaining -= 1 + left.length + right.length;
  if (work.remaining < 0) throw new RangeError("补丁匹配超过 64MiB 计费字符工作上限");
}

/**
 * 在 lines 中从 start 起查找 pattern 的首个匹配位置。
 * endOfFile=true 时从尾部锚定（pattern 应出现在文件末尾）。
 */
export function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  endOfFile: boolean,
  work?: SequenceWork,
): number | undefined {
  if (!Number.isInteger(start) || start < 0 || start > lines.length) return undefined;
  if (pattern.length === 0) return endOfFile ? lines.length : start;
  if (pattern.length > lines.length) return undefined;
  const searchStart = endOfFile ? lines.length - pattern.length : start;
  if (searchStart < start) return undefined;
  // ① 精确
  for (let i = searchStart; i + pattern.length <= lines.length; i += 1) {
    let ok = true;
    for (let p = 0; p < pattern.length; p += 1) {
      charge(work, lines[i + p] ?? "", pattern[p] ?? "");
      if (lines[i + p] !== pattern[p]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  // ② rstrip
  for (let i = searchStart; i + pattern.length <= lines.length; i += 1) {
    let ok = true;
    for (let p = 0; p < pattern.length; p += 1) {
      charge(work, lines[i + p] ?? "", pattern[p] ?? "");
      if ((lines[i + p] ?? "").trimEnd() !== (pattern[p] ?? "").trimEnd()) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  // ③ trim
  for (let i = searchStart; i + pattern.length <= lines.length; i += 1) {
    let ok = true;
    for (let p = 0; p < pattern.length; p += 1) {
      charge(work, lines[i + p] ?? "", pattern[p] ?? "");
      if ((lines[i + p] ?? "").trim() !== (pattern[p] ?? "").trim()) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  // ④ Unicode 标点归一
  for (let i = searchStart; i + pattern.length <= lines.length; i += 1) {
    let ok = true;
    for (let p = 0; p < pattern.length; p += 1) {
      charge(work, lines[i + p] ?? "", pattern[p] ?? "");
      if (
        normalizeUnicode((lines[i + p] ?? "").trim()) !==
        normalizeUnicode((pattern[p] ?? "").trim())
      ) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return undefined;
}
