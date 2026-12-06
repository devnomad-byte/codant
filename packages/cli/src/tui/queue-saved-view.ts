import type { QueuePanelState, QueueSelection } from "./queue-panel.js";
import type { SavedQueuePanelState } from "./queue-saved-panel.js";
import type { ScreenModel, ScreenProps } from "./view.js";
import { listLines, listRow } from "./list-view.js";
import { ellipsize, wrapText } from "./screen-text.js";

export function savedQueueOverlay(
  props: ScreenProps,
  panel: QueuePanelState,
  state: SavedQueuePanelState,
  overlay: (
    props: ScreenProps,
    content: (width: number, budget: number) => readonly string[],
    footer: string,
  ) => ScreenModel,
): ScreenModel {
  const { ascii } = props;
  const label = (english: string, chinese: string): string => (ascii ? english : chinese);
  const ellipsis = ascii ? "~" : "…";
  const entries = state.page?.entries ?? [];
  const entry = entries[state.selected];
  let selection: QueueSelection | undefined;
  const model = overlay(
    { ...props, helpScroll: 0, mentionPanel: undefined },
    (width, budget) => {
      const header = [
        label("Saved inputs | This workspace | Read only", "已保存输入 · 当前工作区 · 只读"),
        state.notice ??
          (state.busy
            ? label("Verifying the original records...", "正在核验原记录…")
            : label("r first  p previous  n next", "r 首页  p 上一页  n 下一页")),
      ].map((line) => ellipsize(line, width, ellipsis));
      const capacity = Math.max(0, budget - header.length);
      if (state.detail && entry !== undefined) {
        const lines = [
          label("Original session ", "原会话 ") + entry.sessionId,
          label("Input ", "输入 ") + entry.inputId + " r" + entry.revision,
          label("Delivery ", "投递 ") + entry.delivery + " | Task " + entry.taskOutcome,
          label("Physical ", "物理 ") +
            entry.physicalState +
            label(" | Adoption ", " · 采用 ") +
            entry.adoption,
          ...(state.body === undefined
            ? [label("Preview", "预览"), entry.preview]
            : [
                label("Images ", "原图片 ") +
                  state.body.images +
                  label(" | File references ", " · 文件引用 ") +
                  state.body.files.length,
                ...state.body.files,
                label("Original text", "原正文"),
                state.body.text,
              ]),
        ].flatMap((line) => wrapText(line, width));
        const maxStart = Math.max(0, lines.length - capacity);
        const start = Math.min(state.scroll, maxStart);
        if (capacity > 0)
          selection = {
            revision: panel.revision,
            inputId: entry.inputId,
            detailViewport: { start, maxStart },
          };
        return [...header, ...lines.slice(start, start + capacity)].slice(0, budget);
      }
      const list = listLines({
        items: entries.map(({ inputId }) => ({ id: inputId })),
        cursor: state.selected,
        width,
        budget: capacity,
        heading: label("Original inputs", "原输入"),
        empty:
          state.page?.nextCursor !== undefined
            ? label(
                "No matches on this page. Press n to continue.",
                "本页未找到此工作区的记录。按 n 继续查阅。",
              )
            : state.page === undefined
              ? label("No verified page loaded.", "尚无已核验页面。")
              : label("No saved inputs on this page.", "本页没有已保存输入。"),
        status: undefined,
        ascii,
        row: (index, selected) => {
          const item = entries[index];
          return item === undefined
            ? ""
            : listRow(
                selected ? "> " : "  ",
                item.preview,
                item.delivery + " ",
                " | " + item.taskOutcome + " r" + item.revision,
                width,
                ellipsis,
              );
        },
      });
      if (list.selection) selection = { revision: panel.revision, inputId: list.selection.id };
      return [...header, ...list.lines].slice(0, budget);
    },
    state.detail
      ? label("Up/Down scroll · Esc list", "↑↓ 滚动 · Esc 列表")
      : label("Enter body · Up/Dn · Esc queue", "Enter 原文 · ↑↓ 选择 · Esc 返回队列"),
  );
  return { ...model, ...(selection ? { queueSelection: selection } : {}) };
}
