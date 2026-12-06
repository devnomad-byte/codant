const MAX_DETAIL_BYTES = 16 * 1024 * 1024;
const FRAGMENT_UNITS = 4096;

/** One complete safe JSON text; only the current fragment is ever wrapped for Ink. */
export class McpDetail {
  readonly text: string;
  readonly offsets: readonly number[];
  fragment = 0;
  scroll = 0;
  constructor(value: unknown, bookmark?: { fragment: number; scroll: number }) {
    const text = JSON.stringify(value);
    if (text === undefined || new TextEncoder().encode(text).byteLength > MAX_DETAIL_BYTES)
      throw new Error("完整MCP安全详情超过16MiB或格式不可用");
    this.text = text;
    const offsets = [0];
    let offset = 0;
    while (offset < text.length) {
      let end = Math.min(text.length, offset + FRAGMENT_UNITS);
      if (
        end < text.length &&
        /[\uD800-\uDBFF]/u.test(text[end - 1] ?? "") &&
        /[\uDC00-\uDFFF]/u.test(text[end] ?? "")
      )
        --end;
      offsets.push(end);
      offset = end;
    }
    if (offsets.length === 1) offsets.push(0);
    this.offsets = offsets;
    this.fragment = Math.min(this.totalFragments - 1, Math.max(0, bookmark?.fragment ?? 0));
    this.scroll = Math.max(0, bookmark?.scroll ?? 0);
  }
  get totalFragments(): number {
    return this.offsets.length - 1;
  }
  get current(): string {
    return this.text.slice(this.offsets[this.fragment], this.offsets[this.fragment + 1]);
  }
  page(delta: number): void {
    this.fragment = Math.max(0, Math.min(this.totalFragments - 1, this.fragment + delta));
    this.scroll = 0;
  }
  home(): void {
    this.fragment = 0;
    this.scroll = 0;
  }
  scrollBy(delta: number, total: number, capacity: number): void {
    const max = Math.max(0, total - capacity);
    this.scroll = Math.max(0, Math.min(max, Math.min(max, this.scroll) + delta));
  }
}
