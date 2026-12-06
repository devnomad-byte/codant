import type { useModelPanel } from "./model-panel.js";

/** Local navigation never consumes composer text, images or accepted task state. */
export function runModelCommand(options: {
  text: string;
  panel: ReturnType<typeof useModelPanel>;
  addMessage(text: string): void;
}): boolean {
  const match = /^\s*\/model(?=\s|$)/u.exec(options.text);
  if (match === null) return false;
  const rest = options.text.slice(match[0].length).trim();
  if (!options.text.includes("\n") && (rest === "capacity" || rest.startsWith("capacity ")))
    return false;
  if (options.text.includes("\n")) {
    options.addMessage(
      "用法：/model [别名|--inherit]；完整草稿及附件保留。/model capacity仍管理共享容量。",
    );
    return true;
  }
  options.panel.openPanel(
    rest === ""
      ? { kind: "catalog" }
      : rest === "--inherit"
        ? { kind: "inherit" }
        : { kind: "alias", alias: rest },
  );
  return true;
}
