import stringWidth from "string-width";
import { memoryRecoveryVisible } from "../memory-recovery.js";
import type { MemoryBrowserState, MemoryForgetFrame } from "./memory-browser.js";
import type { ScreenModel, ScreenProps } from "./view.js";
import { listLines, listRow } from "./list-view.js";
import { ellipsize, wrapText } from "./screen-text.js";

const scopes = { project: "当前项目", user: "用户记忆", all: "全部项目与用户记忆" };
const asciiScopes = { project: "Current project", user: "User memory", all: "All memory" };
const asciiNotices: ReadonlyMap<string, string> = new Map([
  ["读取目录中…，原页保留", "Loading catalog. The current page is retained."],
  ["已到目录末尾", "End of catalog."],
  ["已到目录开头", "Start of catalog."],
  ["前页已离开缓存，Home从头读取", "Previous page is out of cache. Press Home to start over."],
  ["记忆读取失败，请重试", "Memory could not be read. Press r to retry."],
  [
    "连接已变化，已读内容保留，请按Home重新打开",
    "Connection changed. Pages retained. Press Home to reopen.",
  ],
  [
    "记忆已不存在，已读内容保留，请按Home重新打开",
    "Memory no longer exists. Pages retained. Press Home to reopen.",
  ],
  [
    "记忆分段或来源已变化，请按Home重新打开",
    "The memory page or source changed. Press Home to reopen.",
  ],
  [
    "daemon 已断开，目录保留，重连后按r刷新",
    "Daemon disconnected. Catalog retained. Press r after reconnecting.",
  ],
  [
    "记忆目录或连接已变化，请按 r 刷新后重新选择",
    "Catalog or connection changed. Press r to refresh, then reselect.",
  ],
  [
    "目录连接或删除状态已变化，请在删除结束后按 r 刷新",
    "Catalog connection or deletion status changed. Press r after deletion finishes.",
  ],
]);

function noticeText(notice: string, ascii: boolean): string {
  return ascii ? (asciiNotices.get(notice) ?? memoryRecoveryVisible(notice, true)) : notice;
}
function escapedMemoryField(value: string): string {
  return (
    "转义:" +
    JSON.stringify(value).replace(
      /[\u007f-\u009f\p{Cf}\u2028\u2029]/gu,
      (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    )
  );
}
function displayMemoryId(id: string, ascii: boolean): string {
  if (ascii) return memoryRecoveryVisible(id, true);
  return /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(id) ? escapedMemoryField(id) : id;
}
function confirmationField(value: string, ascii: boolean): string {
  const encode = (part: string): string =>
    Array.from(
      { length: part.length },
      (_, index) => `\\u${part.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join("");
  const characters = ascii ? /[\u007f-\uffff]/g : /[\u007f-\u009f\p{Cf}\p{M}\u2028\u2029]/gu;
  return JSON.stringify(value).replace(characters, encode);
}

/** Full identifying fields remain reachable even when they exceed one screen. */
export function memoryForgetLayout(
  state: MemoryBrowserState,
  width: number,
  budget: number,
  terminalRows: number,
  ascii = false,
): { lines: string[]; frame: MemoryForgetFrame } | undefined {
  const confirmation = state.confirmation;
  if (confirmation === undefined || width <= 0 || budget <= 0) return undefined;
  const lines = (
    ascii
      ? [
          "Delete selected memory? Esc cancels.",
          `ID (escaped): ${confirmationField(confirmation.id, true)}`,
          `Scope (escaped): ${confirmationField(confirmation.scope, true)}`,
          `Title (escaped): ${confirmationField(confirmation.title, true)}`,
          `Source: ${confirmation.originSession === undefined ? "unknown" : confirmationField(confirmation.originSession, true)}`,
          "Deletion cannot be undone here.",
        ]
      : [
          "删除所选记忆？",
          `ID：转义:${confirmationField(confirmation.id, true)}`,
          `范围：转义:${confirmationField(confirmation.scope, true)}`,
          `标题：转义:${confirmationField(confirmation.title, false)}`,
          `来源：${confirmation.originSession === undefined ? "未知" : `转义:${confirmationField(confirmation.originSession, true)}`}`,
          "删除后无法从此处撤销。",
        ]
  ).flatMap((line) => wrapText(line, width));
  const total = lines.length;
  const start = Math.max(0, Math.min(confirmation.scroll, Math.max(0, total - budget)));
  const end = Math.min(total, start + budget);
  const layoutKey = `${width}:${budget}:${terminalRows}:${total}${ascii ? ":ascii" : ""}`;
  return {
    lines: lines.slice(start, end),
    frame: {
      token: confirmation.token,
      layoutKey,
      start,
      end,
      total,
      canDelete:
        confirmation.layoutKey === layoutKey && confirmation.seenThrough >= total && end === total,
    },
  };
}

export function memoryOverlay(
  props: ScreenProps,
  overlay: (
    options: ScreenProps,
    content: (width: number, budget: number) => readonly string[],
    footer: string | (() => string),
  ) => ScreenModel,
): ScreenModel {
  const memory = props.memory;
  if (memory === undefined) return { lines: [], cursor: undefined };
  const { ascii } = props;
  const width = props.layout.usableColumns;
  if (memory.confirmation !== undefined && !props.exitConfirm) {
    const [scrollHint, escapeHint, deleteHint] = ascii
      ? ["Up/Dn", "Esc", "y=delete"]
      : ["↑↓看", "Esc退", "y删"];
    const result: { frame?: MemoryForgetFrame | undefined } = {};
    const model = overlay(
      { ...props, helpScroll: 0 },
      (overlayWidth, overlayBudget) => {
        const layout = memoryForgetLayout(
          memory,
          overlayWidth,
          overlayBudget,
          props.terminalRows ?? props.layout.maxFrameRows + 1,
          ascii,
        );
        result.frame = layout?.frame;
        return layout?.lines ?? [];
      },
      () => `${scrollHint} · ${escapeHint}${result.frame?.canDelete ? ` · ${deleteHint}` : ""}`,
    );
    const footer =
      model.lines
        .at(-1)
        ?.map((part) => part.text)
        .join("") ?? "";
    const frame = result.frame;
    if (frame === undefined || !footer.includes(scrollHint) || !footer.includes(escapeHint))
      return model;
    return {
      ...model,
      memoryForgetFrame: { ...frame, canDelete: frame.canDelete && footer.includes(deleteHint) },
    };
  }
  const result: {
    selection?: ScreenModel["listSelection"];
    viewport?: ScreenModel["memoryViewport"];
  } = {};
  const model = overlay(
    { ...props, helpScroll: 0 },
    (overlayWidth, overlayBudget) => {
      if (memory.mode === "detail") {
        const layout = memoryDetailLayout(memory, overlayWidth, overlayBudget, ascii);
        result.viewport = { capacity: layout.capacity, total: layout.total };
        return layout.lines;
      }
      const layout = memoryCatalogLines(memory, overlayWidth, overlayBudget, ascii);
      result.selection = layout.selection ? { kind: "memory", ...layout.selection } : undefined;
      return layout.lines;
    },
    ascii
      ? memory.mode === "detail"
        ? width < 39
          ? "Esc · PgUp/PgDn · Home · r"
          : "Esc catalog · PgUp/PgDn page · Up/Down line · r retry · Home start"
        : width < 39
          ? "Esc · Up/Dn · Enter · PgUp/Dn · d"
          : "Esc back · PgUp/PgDn page · Up/Down select · Enter details · d delete · r refresh · Home start"
      : memory.mode === "detail"
        ? width < 39
          ? "Esc PgUp/PgDn Home r"
          : "Esc 目录 · PgUp/PgDn 翻页 · ↑↓ 行 · r 重试 · Home 从头"
        : width < 39
          ? "Esc ↑↓ Enter PgUp/Dn d"
          : "Esc 返回 · PgUp/PgDn 翻页 · ↑↓ 选择 · Enter 详情 · d 删除 · r 刷新 · Home 从头",
  );
  return {
    ...model,
    ...(result.selection ? { listSelection: result.selection } : {}),
    ...(result.viewport ? { memoryViewport: result.viewport } : {}),
  };
}
export function memoryCatalogLines(
  state: MemoryBrowserState,
  width: number,
  budget: number,
  ascii = false,
): ReturnType<typeof listLines> {
  const catalog = state.catalog;
  const all = catalog.scope === "all";
  const exactProject = catalog.scope === "project" && catalog.currentScope.startsWith("v2-");
  const selectedIndex = Math.max(0, Math.min(catalog.data.length - 1, catalog.selected));
  const selected = catalog.data[selectedIndex];
  const fit = (line: string) => ellipsize(line, width, ascii ? "~" : "…");
  const label = (english: string, chinese: string) => (ascii ? english : chinese);
  const separator = label(" | ", " · ");
  const heading =
    all && selected !== undefined
      ? width < 70
        ? `${label("All memory", "全部记忆")} ${displayMemoryId(selected.id, ascii)}`
        : `${label("Memory", "蚁群记忆")}${separator}${label(asciiScopes.all, scopes.all)}${separator}ID ${displayMemoryId(selected.id, ascii)}`
      : exactProject && selected !== undefined
        ? label("Project memory | Original path spelling", "项目记忆 · 按原拼写")
        : `${label("Memory", "蚁群记忆")}${separator}${label(asciiScopes[catalog.scope], scopes[catalog.scope])}`;
  const currentNotice =
    (ascii ? catalog.noticeAscii : undefined) ??
    (catalog.notice === undefined ? undefined : noticeText(catalog.notice, ascii));
  const notice = state.deleting
    ? label("Deleting. Waiting for confirmation...", "正在删除，等待确认…")
    : (currentNotice ??
      (catalog.nextCursor
        ? label("PgDn next page", "PgDn下一页")
        : label("End of catalog.", "已到目录末尾")));
  if (!catalog.data.length) {
    const guide =
      !catalog.loading &&
      catalog.notice === undefined &&
      catalog.cursor === undefined &&
      catalog.nextCursor === undefined &&
      catalog.scope === "project" &&
      /^(v2|v3)-/u.test(catalog.currentScope);
    if (guide && budget < 4) {
      const emptyProject = label("Project memory is empty", "当前项目记忆为空");
      const checkScope = label("Check /memory all", "退 /memory all 核对归属");
      const lines =
        budget >= 3
          ? [
              emptyProject,
              ...(exactProject ? [label("Uses original path spelling", "按原路径拼写查找")] : []),
              checkScope,
            ]
          : budget === 2
            ? [emptyProject, checkScope]
            : [checkScope];
      return { lines: lines.slice(0, Math.max(0, budget)).map(fit) };
    }
    const emptyStatus = catalog.loading
      ? label("Loading...", "读取中…")
      : currentNotice !== undefined
        ? currentNotice.trim() ||
          label("Memory could not be read. Press r to retry.", "记忆读取失败，请重试")
        : catalog.cursor === undefined && catalog.nextCursor === undefined
          ? label("No memory in this scope.", "（空）此范围没有记忆")
          : label("This page is empty.", "（空）本页没有记忆");
    if (budget === 1) return { lines: [fit(emptyStatus)] };
    return {
      lines: [
        heading,
        emptyStatus,
        ...(guide
          ? [
              label("Press Esc, then use /memory all", "Esc 后输 /memory all"),
              ...(exactProject ? [label("Uses original path spelling", "按原路径拼写查找")] : []),
            ]
          : []),
      ]
        .slice(0, Math.max(0, budget))
        .map(fit),
    };
  }
  const result = listLines({
    items: catalog.data,
    cursor: catalog.selected,
    width,
    budget,
    heading,
    empty: label("(empty)", "（空）"),
    ascii,
    status: { phase: "ready", notice },
    row: (index, selected) => {
      const card = catalog.data[index];
      if (card === undefined) return "";
      const hash = /^v[23]-[a-z0-9_-]{1,24}-([a-f0-9]{64})$/iu.exec(card.scope)?.[1];
      const scope =
        card.scope === "user"
          ? label("User", "用户范围")
          : hash !== undefined && width >= 56
            ? `${label("Project", "项目范围")}#${hash.slice(0, 6)}${label("~", "…")}${hash.slice(-4)}`
            : label("Project", "项目范围");
      const strength = `${separator}${label("Strength ", "强")}${card.strength}`;
      const suffix = all ? `${separator}${scope}${width >= 56 ? strength : ""}` : strength;
      const title = all ? card.title.replace(/\s+/gu, " ") : card.title;
      return listRow(
        selected ? label("> ", "▶ ") : "  ",
        ascii ? memoryRecoveryVisible(title, true) : title,
        `[${card.type}] `,
        suffix,
        width,
        ascii ? "~" : "…",
      );
    },
  });
  if (
    all &&
    selected !== undefined &&
    stringWidth(`${heading}${separator}${selectedIndex + 1}/${catalog.data.length}`) > width
  )
    result.lines[0] = fit(heading);
  return result;
}
export function memoryDetailLayout(
  state: MemoryBrowserState,
  width: number,
  budget: number,
  ascii = false,
): { lines: string[]; capacity: number; total: number } {
  const detail = state.detail,
    page = detail?.pages[detail.index],
    metadata = detail?.metadata;
  const label = (english: string, chinese: string) => (ascii ? english : chinese);
  const separator = label(" | ", " · ");
  const visible = (text: string) => (ascii ? memoryRecoveryVisible(text, true) : text);
  const notice =
    ascii && detail?.loading
      ? "Loading. The current page is retained."
      : detail?.error !== undefined
        ? noticeText(detail.error, ascii)
        : detail?.loading
          ? "读取中…，原页保留"
          : page?.nextCursor === undefined
            ? label("End of memory text.", "已到正文末尾")
            : label("PgDn continue reading", "PgDn继续读取");
  const header = [
    `${label("Memory details", "记忆详情")}${separator}${visible(metadata?.scope ?? state.catalog.currentScope)}${separator}${displayMemoryId(detail?.id ?? "", ascii)}`,
    `${page?.cursor ?? 0}${label("-", "–")}${(page?.cursor ?? 0) + (page?.content.length ?? 0)}/${page?.totalCharacters ?? 0} ${label("characters", "字符")}`,
    notice,
  ];
  if (detail?.index === 0 && page && page.cursor > 0)
    header.push(
      label(
        "Earlier text is out of cache. Press Home to start over.",
        "前文已离开缓存，Home从头读取",
      ),
    );
  // Put full metadata in the first body page so long IDs and sources remain readable.
  const content = page?.content ?? label("(Memory text has not loaded)", "（尚未读到正文）");
  const bodyText = ascii ? content.split("\n").map(visible).join("\n") : content;
  const pageText = bodyText === content ? [bodyText] : ["Text (escaped):", bodyText];
  const id = metadata === undefined ? "" : displayMemoryId(metadata.id, ascii);
  const source =
    page?.cursor === 0 && metadata
      ? [
          `${label(id === metadata.id ? "ID: " : "ID (escaped): ", "ID：")}${id}`,
          `${label("Title: ", "标题：")}${visible(metadata.title)}`,
          `${label("Scope: ", "范围：")}${visible(metadata.scope)}`,
          `${label("Type: ", "类型：")}${metadata.type}${separator}${label("Strength ", "强度 ")}${metadata.strength}/10${separator}${metadata.manual ? label("Manual", "手写") : label("Automatic", "自动")}`,
          `${label("Source: ", "来源：")}${metadata.originSession === undefined ? label("unknown", "未知") : visible(metadata.originSession)}`,
          "",
          ...pageText,
        ]
      : pageText;
  const body = source.flatMap((line) => wrapText(line, width));
  const visibleHeader = header
    .slice(0, Math.max(0, budget - 1))
    .map((line) => ellipsize(line, width, ascii ? "~" : "…"));
  const capacity = Math.max(1, budget - visibleHeader.length),
    start = Math.max(0, Math.min(Math.max(0, body.length - capacity), detail?.scroll ?? 0));
  return {
    lines: [...visibleHeader, ...body.slice(start, start + capacity)],
    capacity,
    total: body.length,
  };
}
