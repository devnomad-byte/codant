import { ellipsize, joinFitting } from "./screen-text.js";
import type { Seg } from "./view.js";
import type { MentionItem, MentionPanel } from "./mention-suggestions.js";

export interface VisibleMentionPanel {
  readonly owner: object;
  readonly key: string;
  readonly revision: number;
  readonly sourceIndex: number;
  readonly items: readonly (MentionItem & { readonly index: number })[];
  readonly selected?: MentionItem & { readonly index: number };
  readonly canPrevious: boolean;
  readonly canNext: boolean;
}
export function renderMentions(
  panel: MentionPanel | undefined,
  width: number,
  maxRows: number,
): { lines: Seg[][]; visible?: VisibleMentionPanel } {
  if (panel === undefined || maxRows < 1) return { lines: [] };
  const capacity = Math.max(0, Math.min(8, maxRows - 1));
  const items = panel.items
    .slice(panel.start, panel.start + capacity)
    .map((item, offset) => ({ ...item, index: panel.start + offset }));
  const selected = items.find((item) => item.index === panel.index) ?? items[0];
  const canPrevious = items.length > 0 && panel.start > 0;
  const canNext =
    items.length > 0 &&
    (panel.start + items.length < panel.items.length || panel.nextCursor !== undefined);
  const title =
    panel.phase === "loading"
      ? "@文件 · 读取中"
      : panel.phase === "unsupported"
        ? "@文件 · daemon需升级"
        : panel.phase === "failed"
          ? "@文件 · 未确认"
          : "@文件";
  const hint = joinFitting(width, [
    title,
    ...(items.length === 0 ? [] : ["↑↓", "Tab/Enter 补全"]),
    "Esc 关闭",
    ...(canPrevious || canNext ? ["PgUp/PgDn 更多"] : []),
    ...(panel.partial ? ["建议不完整 · 缩小路径"] : []),
  ]);
  const lines: Seg[][] = [[{ text: hint, tone: "dim" }]];
  for (const item of items) {
    const label = item.kind === "directory" ? "目录" : item.kind === "symlink" ? "链接" : "文件";
    const chosen = item.index === selected?.index;
    lines.push([
      {
        text: ellipsize(
          (chosen ? "▸ " : "  ") + JSON.stringify(item.path) + " [" + label + "]",
          width,
        ),
        ...(chosen ? { tone: "brand" as const } : {}),
      },
    ]);
  }
  if (items.length === 0 && maxRows > 1)
    lines.push([
      {
        text: ellipsize(
          panel.error ??
            (panel.phase === "loading"
              ? "正在读取原会话工作区…"
              : panel.phase === "unsupported"
                ? "升级daemon并重连后可用；原草稿保留。"
                : "没有匹配项，可输入更具体的相对路径。"),
          width,
        ),
        tone: "dim",
      },
    ]);
  return {
    lines,
    visible: {
      owner: panel.owner,
      key: panel.key,
      revision: panel.revision,
      sourceIndex: panel.index,
      items,
      canPrevious,
      canNext,
      ...(selected === undefined ? {} : { selected }),
    },
  };
}
