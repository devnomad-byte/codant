import stringWidth from "string-width";
import { splitGraphemes } from "./composer.js";

const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function sanitize(text: string): string {
  return text.replace(CONTROL_CHARS, "");
}

export function wrapText(text: string, width: number): string[] {
  const clean = sanitize(text);
  if (width <= 0) return [];
  const lines: string[] = [];
  for (const hard of clean.split("\n")) {
    let current = "";
    let columns = 0;
    for (const cluster of splitGraphemes(hard)) {
      const w = Math.max(1, stringWidth(cluster));
      if (columns + w > width && current.length > 0) {
        lines.push(current);
        current = cluster;
        columns = w;
      } else {
        current += cluster;
        columns += w;
      }
    }
    lines.push(current);
  }
  return lines;
}

export function shortenPath(path: string, width: number, marker: "…" | "~" = "…"): string {
  const clean = sanitize(path);
  if (stringWidth(clean) <= width) return clean;
  const separator = clean.includes("\\") ? "\\" : "/";
  const segments = clean.split(/[\\/]/);
  const tail = segments.slice(-2).join(separator);
  const shortened = `${segments[0] ?? ""}${marker}${tail}`;
  if (stringWidth(shortened) <= width) return shortened;
  const clusters = splitGraphemes(tail);
  let kept = "";
  let used = 1;
  for (const cluster of clusters.reverse()) {
    const size = stringWidth(cluster);
    if (used + size > width) break;
    kept = cluster + kept;
    used += size;
  }
  return width > 0 ? marker + kept : "";
}

export function ellipsize(text: string, width: number, marker: "…" | "~" = "…"): string {
  const clean = sanitize(text).replaceAll("\n", " ");
  if (stringWidth(clean) <= width) return clean;
  let kept = "";
  for (const cluster of splitGraphemes(clean)) {
    if (stringWidth(kept + cluster) > width - 1) break;
    kept += cluster;
  }
  return width > 0 ? kept + marker : "";
}

export function joinFitting(width: number, items: readonly string[], ascii = false): string {
  const separator = ascii ? "|" : "·";
  const spacedSeparator = " " + separator + " ";
  const shrink = (list: readonly string[], separator: string): string[] => {
    const kept = [...list];
    while (kept.length > 1 && stringWidth(kept.join(separator)) > width) kept.pop();
    return kept;
  };
  const spaced = shrink(items, spacedSeparator);
  // 紧凑形态（去掉键名内部空格）能多保留键位时不截断键名、不用省略号。
  const compactItems = items.map((item) => item.replaceAll(" ", ""));
  const compact = shrink(compactItems, separator);
  return compact.length > spaced.length ? compact.join(separator) : spaced.join(spacedSeparator);
}
