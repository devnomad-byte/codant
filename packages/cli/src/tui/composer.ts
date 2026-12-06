// 草稿编辑状态机：grapheme 级光标与编辑、CRLF/CR 规范化、Tab 对齐、粘贴整段插入、
// 64 KiB 限额。纯数据结构，无终端与 React 依赖；命令识别不在本模块（只从确认的
// 完整单行缓冲识别，由会话层执行）。

import stringWidth from "string-width";

export const MAX_DRAFT_BYTES = 64 * 1024;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function splitGraphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

export function normalizeDraftText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

export interface VisualLine {
  readonly clusters: readonly string[];
  readonly widths: readonly number[];
  readonly columns: number;
  /** 该行第一个簇在全文簇数组中的索引。 */
  readonly startIndex: number;
  /** 该行是否以硬换行（\n 簇）结束；软换行为 false。 */
  readonly hardBreak: boolean;
}

export interface VisualPosition {
  readonly row: number;
  readonly column: number;
}

export type InsertResult = "ok" | "limit";

export class Composer {
  #clusters: string[];
  #cursor: number;
  #byteLength: number;

  constructor(
    text = "",
    readonly maxBytes = MAX_DRAFT_BYTES,
  ) {
    this.#clusters = splitGraphemes(normalizeDraftText(text));
    this.#cursor = this.#clusters.length;
    this.#byteLength = Buffer.byteLength(this.#clusters.join(""), "utf8");
  }

  get text(): string {
    return this.#clusters.join("");
  }

  get cursor(): number {
    return this.#cursor;
  }

  /** Lexical file-mention spans use UTF-16; editor cursor remains grapheme based. */
  get cursorUtf16(): number {
    return this.#clusters.slice(0, this.#cursor).join("").length;
  }

  get byteLength(): number {
    return this.#byteLength;
  }

  get isEmpty(): boolean {
    return this.#clusters.length === 0;
  }

  /** 整段插入（键入字符或粘贴）；超限时整体拒绝并保留原稿。 */
  insert(raw: string): InsertResult {
    const addition = splitGraphemes(normalizeDraftText(raw));
    if (addition.length === 0) return "ok";
    const addedBytes = Buffer.byteLength(addition.join(""), "utf8");
    if (this.#byteLength + addedBytes > this.maxBytes) return "limit";
    this.#clusters.splice(this.#cursor, 0, ...addition);
    this.#cursor += addition.length;
    this.#byteLength += addedBytes;
    this.#mergeBoundary(this.#cursor - addition.length);
    this.#mergeBoundary(this.#cursor);
    return "ok";
  }

  /**
   * 跨事件组合字符：分段插入可能把一个 grapheme 拆进两个簇（如先输 👨 再输
   * ZWJ+👩）。在指定边界把相邻两簇重新按 Segmenter 归并；归并后新簇与右侧
   * 邻居占据同一边界索引，继续在原 index 重试即可向上级联（V06）。
   */
  #mergeBoundary(boundary: number): void {
    const index = boundary;
    while (index > 0 && index < this.#clusters.length) {
      const previous = this.#clusters[index - 1] ?? "";
      const current = this.#clusters[index] ?? "";
      if (previous === "" || current === "") break;
      const merged = splitGraphemes(previous + current);
      if (merged.length !== 1) break;
      this.#clusters.splice(index - 1, 2, merged[0] ?? "");
      if (this.#cursor >= index) this.#cursor -= 1;
    }
  }

  newline(): InsertResult {
    return this.insert("\n");
  }

  /** 清空草稿（提交成功后调用，光标归零）。 */
  clear(): void {
    this.#clusters.length = 0;
    this.#cursor = 0;
    this.#byteLength = 0;
  }

  backspace(): boolean {
    if (this.#cursor === 0) return false;
    this.#byteLength -= Buffer.byteLength(this.#clusters[this.#cursor - 1] ?? "", "utf8");
    this.#clusters.splice(this.#cursor - 1, 1);
    this.#cursor -= 1;
    return true;
  }

  deleteForward(): boolean {
    if (this.#cursor >= this.#clusters.length) return false;
    this.#byteLength -= Buffer.byteLength(this.#clusters[this.#cursor] ?? "", "utf8");
    this.#clusters.splice(this.#cursor, 1);
    return true;
  }

  moveLeft(): boolean {
    if (this.#cursor === 0) return false;
    this.#cursor -= 1;
    return true;
  }

  moveRight(): boolean {
    if (this.#cursor >= this.#clusters.length) return false;
    this.#cursor += 1;
    return true;
  }

  /** Home/End 按当前视觉行移动（视觉行编辑语义）。 */
  moveHome(width: number): void {
    const position = this.cursorVisual(width);
    this.moveToVisual(width, position.row, 0);
  }

  moveEnd(width: number): void {
    const position = this.cursorVisual(width);
    this.moveToVisual(width, position.row, Number.MAX_SAFE_INTEGER);
  }

  /** 视觉行（含软换行）；每行携带起始簇索引与是否硬换行。 */
  visualLines(width: number): VisualLine[] {
    const lines: VisualLine[] = [];
    let clusters: string[] = [];
    let widths: number[] = [];
    let columns = 0;
    let startIndex = 0;
    const flush = (hard: boolean): void => {
      lines.push({ clusters, widths, columns, startIndex, hardBreak: hard });
      startIndex += clusters.length + (hard ? 1 : 0);
      clusters = [];
      widths = [];
      columns = 0;
    };
    for (let i = 0; i < this.#clusters.length; i++) {
      const cluster = this.#clusters[i] ?? "";
      if (cluster === "\n") {
        flush(true);
        continue;
      }
      const w = Math.max(1, stringWidth(cluster));
      if (columns + w > width && columns > 0) flush(false);
      clusters.push(cluster);
      widths.push(w);
      columns += w;
    }
    flush(false);
    return lines;
  }

  cursorVisual(width: number): VisualPosition {
    const lines = this.visualLines(width);
    for (let row = 0; row < lines.length; row++) {
      const line = lines[row];
      if (line === undefined) continue;
      const local = this.#cursor - line.startIndex;
      if (local >= 0 && local <= line.clusters.length) {
        if (local === line.clusters.length && !line.hardBreak && row < lines.length - 1) continue;
        let column = 0;
        for (let i = 0; i < local; i++) column += line.widths[i] ?? 0;
        return { row, column };
      }
    }
    const last = lines[lines.length - 1];
    let column = 0;
    if (last !== undefined) {
      for (let i = 0; i < Math.min(this.#cursor - last.startIndex, last.clusters.length); i++) {
        column += last.widths[i] ?? 0;
      }
    }
    return { row: lines.length - 1, column };
  }

  moveUp(width: number): boolean {
    const position = this.cursorVisual(width);
    if (position.row === 0) {
      this.#cursor = 0;
      return true;
    }
    return this.moveToVisual(width, position.row - 1, position.column);
  }

  moveDown(width: number): boolean {
    const lines = this.visualLines(width);
    const position = this.cursorVisual(width);
    if (position.row >= lines.length - 1) {
      this.#cursor = this.#clusters.length;
      return true;
    }
    return this.moveToVisual(width, position.row + 1, position.column);
  }

  /** Tab：插入空格到下一个 4 列制表位（按当前视觉列计算）；超限整体拒绝。 */
  insertTab(width: number): InsertResult {
    const position = this.cursorVisual(width);
    const spaces = 4 - (position.column % 4) || 4;
    return this.insert(" ".repeat(spaces));
  }

  /** Existing editor API uses grapheme indices. */
  setCursor(offset: number): void {
    this.#cursor = Math.max(0, Math.min(this.#clusters.length, offset));
  }

  /** Clamp a lexical UTF-16 offset to its preceding whole grapheme boundary. */
  setCursorUtf16(offset: number): void {
    if (!Number.isInteger(offset)) return;
    let units = 0,
      index = 0;
    for (const cluster of this.#clusters) {
      if (units + cluster.length > offset) break;
      units += cluster.length;
      index += 1;
    }
    this.#cursor = index;
  }

  moveToVisual(width: number, row: number, column: number): boolean {
    const lines = this.visualLines(width);
    if (row < 0 || row >= lines.length) return false;
    const line = lines[row];
    if (line === undefined) return false;
    let target = line.startIndex + line.clusters.length;
    let columns = 0;
    for (let i = 0; i < line.clusters.length; i++) {
      columns += line.widths[i] ?? 0;
      if (columns > column) {
        target = line.startIndex + i;
        break;
      }
    }
    if (target === this.#cursor) return false;
    this.#cursor = target;
    return true;
  }
}
