import { listLines } from "./list-view.js";
import { ellipsize, wrapText } from "./screen-text.js";
import type { CopyState } from "./copy-controller.js";
import type { ScreenModel, ScreenProps } from "./view.js";

const labels = {
  complete: "完整",
  fragment: "生成片段/草稿",
  preview: "恢复预览",
  summary: "工具/系统摘要",
  history: "历史字段（待读全文）",
};
const asciiLabels: typeof labels = {
  complete: "Complete",
  fragment: "Fragment/draft",
  preview: "Restored preview",
  summary: "Tool/system summary",
  history: "History field",
};

export function copyOverlay(
  props: ScreenProps,
  state: CopyState,
  overlay: (
    props: ScreenProps,
    content: (width: number, budget: number) => string[],
    footer: string,
  ) => ScreenModel,
): ScreenModel {
  const ascii = props.ascii === true;
  const heading = ascii ? "Copy sources" : "复制固定来源";
  const ellipsis = ascii ? "~" : "…";
  const separator = ascii ? " | " : " · ";
  const completeness = ascii ? asciiLabels : labels;
  const footer = state.pending
    ? ascii
      ? "Esc cancel · Ctrl+C exit"
      : "Esc 取消复制 · Ctrl+C 退出"
    : ascii
      ? [
          "Esc back",
          ...(state.items.length > 0 ? ["Enter copy", "Up/Down select"] : []),
          ...(state.sessionId ? ["h history"] : []),
        ].join(" · ")
      : "↑↓ 选择 · Enter 复制 · h 当前会话历史 · Esc 返回";
  let selection: ScreenModel["copySelection"];
  const model = overlay(
    { ...props, helpScroll: 0, mentionPanel: undefined },
    (width, budget) => {
      if (state.pending) return wrapText(state.notice, width).slice(0, budget);
      if (!state.items.length && state.notice)
        return [ellipsize(heading, width, ellipsis), ...wrapText(state.notice, width)].slice(
          0,
          budget,
        );
      const result = listLines({
        ascii,
        items: state.items,
        cursor: state.selected,
        width,
        budget,
        heading,
        empty: ascii
          ? "No copyable fields. Go back to the history page."
          : "没有可复制字段，请回到原文页后重试。",
        status: { phase: "ready", notice: state.notice },
        row: (index, selected) => {
          const item = state.items[index];
          return item
            ? ellipsize(
                `${selected ? (ascii ? ">" : "▶") : " "} #${item.id} [${completeness[item.completeness]}] ${item.label}${item.text === undefined ? "" : separator + item.text}`,
                width,
                ellipsis,
              )
            : "";
        },
      });
      selection = result.selection;
      return result.lines;
    },
    footer,
  );
  return { ...model, ...(selection ? { copySelection: selection } : {}) };
}
