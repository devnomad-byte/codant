import { ellipsize, joinFitting, wrapText } from "./screen-text.js";
import type { ScreenProps, ScreenModel } from "./view.js";

export function modelSetupOverlay(
  props: ScreenProps,
  build: (
    content: (width: number, budget: number) => readonly string[],
    footer: string,
  ) => ScreenModel,
): ScreenModel {
  const view = props.setup;
  const ascii = view?.ascii ?? props.ascii;
  if (view === undefined)
    return ascii
      ? build(() => ["Model setup is not ready"], "Esc back")
      : build(() => ["首配尚未就绪"], "Esc返回");
  let selection: ScreenModel["setupSelection"],
    viewport: ScreenModel["setupViewport"],
    field: object | undefined;
  const model = build(
    (width, budget) => {
      const details = view.details.flatMap((line) => wrapText(line, width));
      const inputIndex = view.field === undefined ? -1 : details.length;
      if (view.field)
        details.push(
          ellipsize(
            view.field.label + (ascii ? ": " : "：") + view.field.display,
            width,
            ascii ? "~" : "…",
          ),
        );
      const choiceStart = details.length;
      const all = [
        ...details,
        ...view.choices.map((item, index) =>
          ellipsize(
            (index === view.selected ? (ascii ? "> " : "› ") : "  ") + item.text,
            width,
            ascii ? "~" : "…",
          ),
        ),
      ];
      const capacity = Math.max(0, budget - 1),
        max = Math.max(0, all.length - capacity);
      const selected = choiceStart + view.selected;
      const start = view.followSelection
        ? Math.min(max, Math.max(0, selected - capacity + 1))
        : Math.min(view.scroll, max);
      viewport = { owner: view.owner, total: all.length, capacity };
      if (view.available && !view.busy) {
        const item = view.choices[view.selected];
        if (item && selected >= start && selected < start + capacity)
          selection = { owner: view.owner, action: item.id };
        if (view.field && inputIndex >= start && inputIndex < start + capacity)
          field = view.field.owner;
      }
      return [
        ellipsize(
          view.heading + (view.busy ? (ascii ? " - waiting" : " · 等待原操作") : ""),
          width,
          ascii ? "~" : "…",
        ),
        ...all.slice(start, start + capacity),
      ];
    },
    setupFooter(props.layout.usableColumns, ascii),
  );
  return {
    ...model,
    ...(selection ? { setupSelection: selection } : {}),
    ...(viewport ? { setupViewport: viewport } : {}),
    ...(field ? { setupInput: field } : {}),
  };
}

function setupFooter(width: number, ascii: boolean): string {
  const language = ascii ? "Ctrl+L Chinese" : "Ctrl+L English";
  if (!ascii && width >= 52) {
    const keys = ["Esc取消", "Enter确认", "r原ID查询", "↑↓选择", "PgUp/PgDn翻文"];
    const localized = joinFitting(width - language.length - 3, keys).replaceAll("·", "/");
    return language + " / " + localized;
  }
  const full = language + " / Esc cancel / Enter confirm / Up/Down / PgUp/PgDn / r";
  const compact = language + " / Esc Enter Up/Down PgDn r";
  if (width >= full.length) return full;
  if (width >= compact.length) return compact;
  return ascii ? "Ctrl+L ZH Esc Enter r" : "Ctrl+L EN Esc Enter r";
}
