import stringWidth from "string-width";

import { ellipsize } from "./screen-text.js";
import type { ListStatus } from "./selectable-list.js";

export function listLines(options: {
  readonly items: readonly { readonly id: string }[];
  readonly cursor: number;
  readonly width: number;
  readonly budget: number;
  readonly heading: string;
  readonly empty: string;
  readonly status: ListStatus | undefined;
  readonly ascii?: boolean;
  readonly row: (index: number, selected: boolean) => string;
}): { lines: string[]; selection?: { id: string; index: number } } {
  const { items, width, budget, status } = options;
  const fit = (line: string): string => ellipsize(line, width, options.ascii ? "~" : "…");
  if (status?.phase === "loading")
    return { lines: [options.heading, options.ascii ? "Loading..." : "（读取中…）"].map(fit) };
  if (status?.phase === "error")
    return {
      lines: [
        options.heading,
        status.error ??
          (options.ascii ? "Read failed. Go back and retry." : "读取失败，请返回后重试"),
      ].map(fit),
    };
  if (items.length === 0) return { lines: [options.heading, options.empty].map(fit) };
  const index = Math.max(0, Math.min(items.length - 1, options.cursor));
  const separator = options.ascii ? " | " : " · ";
  const lines = [fit(`${options.heading}${separator}${index + 1}/${items.length}`)];
  if (status?.notice ?? status?.error) lines.push(fit(status?.notice ?? status?.error ?? ""));
  const capacity = Math.max(0, budget - lines.length);
  if (capacity === 0) return { lines };
  const start = Math.min(
    Math.floor(index / capacity) * capacity,
    Math.max(0, items.length - capacity),
  );
  for (let n = start; n < Math.min(items.length, start + capacity); n++)
    lines.push(options.row(n, n === index));
  const id = items[index]?.id;
  return { lines, ...(id !== undefined ? { selection: { id, index } } : {}) };
}

/** Metadata yields to a readable title on narrow terminals. */
export function listRow(
  marker: string,
  title: string,
  metadata: string,
  suffix: string,
  width: number,
  ellipsis: "…" | "~" = "…",
): string {
  const tail = stringWidth(marker + suffix) + 8 <= width ? suffix : "";
  const head = stringWidth(marker + metadata + tail) + 8 <= width ? metadata : "";
  return (
    marker +
    head +
    ellipsize(title, Math.max(0, width - stringWidth(marker + head + tail)), ellipsis) +
    tail
  );
}
