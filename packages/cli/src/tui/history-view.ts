import type { HistoryBrowserState } from "./history-browser.js";
import stringWidth from "string-width";
import { ellipsize, wrapText } from "./screen-text.js";
import { listLines, listRow } from "./list-view.js";
import { formatRelative } from "./relative-time.js";

const roleLabels: Record<string, string> = {
  user: "用户",
  assistant: "助手",
  tool: "工具结果",
  system: "系统",
};
const fieldLabels: Record<string, string> = {
  content: "正文",
  toolCallId: "调用ID",
  name: "工具名",
  "toolCalls.callId": "调用ID",
  "toolCalls.name": "工具名",
  "toolCalls.arguments": "调用参数",
};
const attachmentGroups: Record<string, string> = {
  record: "记录关联",
  contentParts: "有序内容",
  images: "图片引用",
  files: "文件选择",
  facts: "附件采集事实",
};
const sourceFields: Record<string, string> = {
  version: "记录版本",
  state: "来源状态",
  responseComplete: "响应结束",
  omittedBatches: "省略批次",
  "batch.kind": "批次类型",
  "batch.omittedEntries": "省略条目",
  "entry.kind": "条目类型",
  refer: "引用标识",
  link: "链接",
  title: "标题",
  media: "媒体",
  publish_date: "发布日期",
  icon: "图标链接",
  "issue.field": "受限字段",
  "issue.reason": "原因",
};
const sourceValues: Record<string, Readonly<Record<string, string>>> = {
  state: { observed: "已收到来源字段", unconfirmed: "来源未确认" },
  responseComplete: { true: "响应已结束", false: "响应未确认结束" },
  "batch.kind": { array: "来源列表", malformed: "批次格式无效" },
  "entry.kind": { source: "来源条目", malformed: "条目格式无效" },
  "issue.field": { content: "网页正文", title: "标题", link: "链接", icon: "图标链接" },
  "issue.reason": {
    missing: "厂商未提供",
    invalid: "字段无效",
    size_limit: "超过大小限制",
    privacy: "因隐私安全省略",
  },
};
function visibleSaved(text: string): string {
  return text.replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
function boundedVisible(text: string, ascii = false): string {
  let value = "";
  let count = 0;
  let truncated = false;
  for (const character of text) {
    if (count === 1024) {
      truncated = true;
      break;
    }
    value += character;
    count += 1;
  }
  const escaped = visibleSaved(value).replace(
    /[\n\u2028\u2029]/gu,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return truncated ? escaped + (ascii ? "... (truncated)" : "…（已截断）") : escaped;
}
export function historyBodyLines(
  state: HistoryBrowserState,
  width: number,
  ascii = false,
): string[] {
  const label = (en: string, zh: string): string => (ascii ? en : zh);
  const separator = label(" | ", " · ");
  const colon = label(": ", "：");
  const detail = state.detail,
    page = detail?.pages[detail.index];
  if (!detail || !page) return [label("No body loaded yet.", "（尚未读到正文）")];
  const metadata = new Map<
    number,
    { role?: string | undefined; compacted: boolean; valid: boolean }
  >();
  const endings = new Map<string, boolean>();
  const sourceEndings = new Map<number, boolean>();
  // Derive late metadata only from the bounded cache. No lifetime-growing record table.
  for (const cached of detail.pages)
    for (const fragment of cached.fragments)
      if (fragment.kind === "record") metadata.set(fragment.lineOffset, fragment);
      else if (fragment.kind === "attachmentEnd")
        endings.set(`${fragment.lineOffset}/${fragment.group}/${fragment.index}`, fragment.valid);
      else if (fragment.kind === "zhipuSourceEnd")
        sourceEndings.set(fragment.lineOffset, fragment.valid);
  const lines: string[] = [];
  let field: string | undefined;
  let text = "";
  let sourceValueField: string | undefined;
  let sourceValuePrefix: string | undefined;
  let sourceGroup: string | undefined;
  const flush = (): void => {
    const translated =
      ascii || sourceValueField === undefined ? undefined : sourceValues[sourceValueField]?.[text];
    if (text) lines.push(...wrapText(`${sourceValuePrefix ?? ""}${translated ?? text}`, width));
    text = "";
    sourceValueField = undefined;
    sourceValuePrefix = undefined;
  };
  for (const fragment of page.fragments) {
    if (fragment.kind === "text") {
      const record = metadata.get(fragment.lineOffset);
      const key = `${fragment.lineOffset}/${fragment.field}/${fragment.toolIndex ?? ""}`;
      if (field !== key) {
        flush();
        const role = fragment.role ?? record?.role;
        lines.push(
          ellipsize(
            [
              role
                ? ascii
                  ? role
                  : (roleLabels[role] ?? role)
                : label("Role unconfirmed", "角色待确认"),
              (ascii ? fragment.field : (fieldLabels[fragment.field] ?? fragment.field)) +
                (fragment.toolIndex !== undefined ? ` #${fragment.toolIndex + 1}` : ""),
              ...(!record ? [label("Parsing record", "记录解析中")] : []),
              ...(record?.compacted ? [label("Compacted record", "压缩记录")] : []),
              ...(record?.valid === false ? [label("Damaged record", "记录损坏")] : []),
            ].join(separator),
            width,
            ascii ? "~" : "…",
          ),
        );
        field = key;
      }
      text += fragment.text; // At most one already-bounded business page, never a whole record.
    } else if (fragment.kind === "attachment") {
      const item = `${fragment.lineOffset}/${fragment.group}/${fragment.index}`;
      const key = `${item}/${fragment.field}`;
      if (field !== key) {
        flush();
        const record = metadata.get(fragment.lineOffset),
          ending = endings.get(item);
        const status =
          !record || ending === undefined
            ? label("Parsing", "解析中")
            : !record.valid || !ending
              ? label("Damaged metadata", "元数据损坏")
              : label("Saved field", "保存字段");
        const group = ascii ? fragment.group : attachmentGroups[fragment.group];
        lines.push(
          ...wrapText(
            [`${group} #${fragment.index + 1}`, fragment.field, status].join(separator) +
              "\n" +
              [
                label("Record offset ", "原记录偏移 ") + fragment.lineOffset,
                label("Text offset ", "文本偏移 ") + fragment.textOffset,
              ].join(separator),
            width,
          ),
        );
        field = key;
      }
      text += visibleSaved(fragment.text);
    } else if (fragment.kind === "zhipuSource") {
      const key = `${fragment.lineOffset}/source/${fragment.batchIndex ?? ""}/${fragment.entryIndex ?? ""}/${fragment.issueIndex ?? ""}/${fragment.field}`;
      if (field !== key) {
        flush();
        const ending = sourceEndings.get(fragment.lineOffset);
        const record = metadata.get(fragment.lineOffset);
        const status =
          !record || ending === undefined
            ? label("Parsing", "解析中")
            : record.valid && ending
              ? label("Saved field", "保存字段")
              : label("Incomplete", "不完整");
        const group = `${fragment.lineOffset}/source/${fragment.batchIndex ?? ""}/${fragment.entryIndex ?? ""}`;
        const position =
          (fragment.batchIndex === undefined
            ? ""
            : separator +
              label(`Batch ${fragment.batchIndex + 1}`, `第${fragment.batchIndex + 1}批`)) +
          (fragment.entryIndex === undefined
            ? ""
            : separator +
              label(`Entry ${fragment.entryIndex + 1}`, `第${fragment.entryIndex + 1}条`));
        if (sourceGroup !== group) {
          lines.push(
            ...wrapText(label("Zhipu source", "智谱来源") + position + separator + status, width),
          );
          sourceGroup = group;
        }
        field = key;
        sourceValueField = fragment.field;
        sourceValuePrefix =
          (ascii ? fragment.field : (sourceFields[fragment.field] ?? fragment.field)) + colon;
      }
      text += visibleSaved(fragment.text);
    } else if (fragment.kind === "zhipuSourceEnd") {
      flush();
      field = undefined;
      sourceGroup = undefined;
      lines.push(
        ...wrapText(
          fragment.valid
            ? label(
                "Saved request observations do not verify retrieval or page content.",
                "来源记录为本次请求的观察，不证明已检索或网页内容真实。",
              )
            : label(
                "The source record is incomplete or contains protected fields",
                "来源记录不完整或含受保护字段",
              ) +
                (fragment.message ? colon + visibleSaved(fragment.message) : "") +
                label(".", "。"),
          width,
        ),
      );
    } else if (fragment.kind === "attachmentEnd") {
      flush();
      field = undefined;
      if (!fragment.valid)
        lines.push(
          ...wrapText(
            label("Notice: ", "提示：") +
              (ascii ? fragment.group : attachmentGroups[fragment.group]) +
              ` #${fragment.index + 1}` +
              label(" has damaged metadata", " 元数据损坏") +
              (fragment.message ? colon + visibleSaved(fragment.message) : "") +
              label(". You can still read the body.", "；正文仍可继续查看"),
            width,
          ),
        );
    } else if (fragment.kind === "notice") {
      flush();
      field = undefined;
      lines.push(...wrapText(label("Notice: ", "提示：") + fragment.message, width));
    } else if (!fragment.valid) {
      flush();
      field = undefined;
      lines.push(
        ellipsize(
          label("Damaged record. You can read later records.", "提示：本行损坏；继续读取后续行"),
          width,
          ascii ? "~" : "…",
        ),
      );
    }
  }
  flush();
  if (!lines.length)
    lines.push(
      page.done
        ? label("No public body on this page.", "（本页没有公开正文）")
        : label("No public body yet. PgDn to continue.", "本页尚无公开正文，PgDn继续扫描"),
    );
  return lines;
}
/** Shared by rendered detail and Root key dispatch, using the exact final content budget. */
export function historyDetailLayout(
  state: HistoryBrowserState,
  width: number,
  budget: number,
  ascii = false,
): {
  lines: string[];
  capacity: number;
  total: number;
} {
  const label = (en: string, zh: string): string => (ascii ? en : zh);
  const separator = label(" | ", " · ");
  const sourceName = (source: "sessions" | "archives"): string =>
    source === "archives" ? label("archive", "归档") : label("session", "会话");
  const fit = (line: string): string => ellipsize(line, width, ascii ? "~" : "…");
  const detail = state.detail;
  if (!detail)
    return { lines: [label("Select a history entry.", "请选择历史")], capacity: 1, total: 1 };
  const page = detail.pages[detail.index];
  const title =
    (detail.source === "archives"
      ? label("Saved archive", "归档原文")
      : label("Saved session", "会话原文")) +
    separator +
    boundedVisible(detail.id, ascii);
  if (detail.error !== undefined) {
    const action = detail.errorAction ?? (detail.terminal ? "home" : "retry");
    const shortAction =
      action === "reconnect-home"
        ? label(width < 28 ? "Reconnect + Home" : "Reconnect, then Home", "重连后Home")
        : action === "home"
          ? label("Home reopen", "Home重开")
          : label("r retry", "r重试");
    const pendingStatus = detail.pages.length
      ? label("Pages retained", "原页保留")
      : label("Not opened", "未打开");
    const status = !detail.pending
      ? shortAction
      : ascii
        ? shortAction + separator + pendingStatus
        : pendingStatus + separator + shortAction;
    const bodyAtWidth = (columns: number, includeTitle: boolean): string[] => [
      ...(detail.pending
        ? wrapText(
            label("Pending ", "待打开") +
              sourceName(detail.pending.source) +
              label(": ", "：") +
              boundedVisible(detail.pending.id, ascii),
            columns,
          )
        : []),
      ...wrapText(
        label("Notice: ", "提示：") +
          boundedVisible(
            detail.error || label("Read failed without a reason.", "读取失败，未提供原因。"),
            ascii,
          ),
        columns,
      ),
      ...(includeTitle
        ? wrapText(
            (detail.pages.length ? label("Retained ", "原页 ") : label("Unopened ", "尚未打开 ")) +
              title,
            columns,
          )
        : []),
      ...historyBodyLines(state, columns, ascii),
    ];
    if (budget <= 1) {
      const prefix = `${shortAction} `;
      const columns = width - stringWidth(prefix);
      if (columns < 2)
        return {
          lines: [fit(label("Widen for history error", "请扩窗查看历史错误"))],
          capacity: 0,
          total: 0,
        };
      const body = bodyAtWidth(columns, true);
      const start = Math.max(0, Math.min(body.length - 1, detail.errorScroll ?? 0));
      return { lines: [prefix + (body[start] ?? "")], capacity: 1, total: body.length };
    }
    const header = [fit(status), fit(title)].slice(0, budget - 1);
    const capacity = budget - header.length;
    const body = bodyAtWidth(width, header.length < 2 || stringWidth(title) > width);
    const start = Math.max(
      0,
      Math.min(Math.max(0, body.length - capacity), detail.errorScroll ?? 0),
    );
    return {
      lines: [...header, ...body.slice(start, start + capacity)],
      capacity,
      total: body.length,
    };
  }
  const header = [fit(title)];
  if (detail.pending)
    header.push(
      fit(
        (detail.loading
          ? label("Opening: ", "正在打开：")
          : label("Pending source: ", "待重试来源：")) + boundedVisible(detail.pending.id, ascii),
      ),
    );
  if (detail.opened) {
    const captured = new Date(detail.opened.capturedAt * 1000);
    header.push(
      fit(
        label("Snapshot ", "打开时快照 ") +
          (ascii
            ? Number.isFinite(captured.getTime())
              ? captured.toISOString()
              : "time unavailable"
            : captured.toLocaleString()) +
          separator +
          `${page?.progress.readBytes ?? 0}/${detail.opened.size}` +
          label(" bytes", " 字节"),
      ),
    );
  }
  if (page)
    header.push(
      ...wrapText(
        "attachments" in page
          ? label(
              "Saved attachment references do not verify file availability or model receipt.",
              "附件仅为保存的引用与采集记录，不确认当前文件存在或模型已收到。",
            )
          : label(
              "This server only shows text. Original attachments may still exist.",
              "旧服务仅提供正文；附件未提供，不代表原始附件丢失。",
            ),
        width,
      ),
    );
  if (page && !("sourceDetails" in page))
    header.push(
      fit(
        label(
          "This server cannot display saved search sources.",
          "当前服务未提供搜索来源详情，不代表原记录没有来源。",
        ),
      ),
    );
  const notice = detail.loading
    ? detail.pages.length
      ? label("Reading... Previous pages retained.", "读取中…，原页保留")
      : label("Reading...", "读取中…")
    : page?.done
      ? label(
          "Snapshot ended. Home to read additions.",
          "已到本次快照末尾，新追加内容用Home重新打开",
        )
      : undefined;
  if (notice) header.push(fit(notice));
  if (
    (!detail.pending ||
      (detail.pending.id === detail.id && detail.pending.source === detail.source)) &&
    detail.pages[0]?.cursor !== 0 &&
    detail.index === 0 &&
    detail.pages.length
  )
    header.push(
      fit(label("Earlier pages left the cache. Home reopens.", "前文已离开缓存，Home从头读取")),
    );
  const visibleHeader = header.slice(0, Math.max(0, budget - 1));
  const capacity = Math.max(1, budget - visibleHeader.length);
  const body = historyBodyLines(state, width, ascii);
  const start = Math.max(0, Math.min(Math.max(0, body.length - capacity), detail.scroll));
  return {
    lines: [...visibleHeader, ...body.slice(start, start + capacity)],
    capacity,
    total: body.length,
  };
}
export function historyCatalogLines(
  state: HistoryBrowserState,
  width: number,
  budget: number,
  ascii = false,
): ReturnType<typeof listLines> {
  const label = (en: string, zh: string): string => (ascii ? en : zh);
  const separator = label(" | ", " · ");
  const fit = (line: string): string => ellipsize(line, width, ascii ? "~" : "…");
  const catalog = state.catalog;
  const archives = catalog.source === "archives";
  const heading = archives
    ? label("Archives (read-only)", "历史归档（仅查看）")
    : label("Sessions", "历史会话");
  if (!catalog.data.length && (catalog.loading || catalog.notice))
    return {
      lines: [
        fit(heading),
        ...wrapText(catalog.notice ?? label("Loading catalog...", "读取目录中…"), width),
      ],
    };
  const compact = budget === 2 && catalog.data.length > 0;
  const compactHeading = archives ? label("Archives", "历史归档") : heading;
  const result = listLines({
    items: catalog.data,
    cursor: catalog.selected,
    width,
    budget,
    heading: compact ? compactHeading : heading,
    empty: archives
      ? label("No archives.", "（空）没有归档")
      : label("No saved sessions.", "（空）没有历史会话"),
    // Keep a stable status row when space permits, but never hide the only selectable row.
    status: compact ? undefined : { phase: "ready", notice: catalog.notice ?? " " },
    ascii,
    row: (index, selected) => {
      const entry = catalog.data[index];
      return entry
        ? listRow(
            selected ? label("> ", "▶ ") : "  ",
            archives ? entry.id : (entry.firstUserMessage ?? entry.id),
            formatRelative(entry.updatedAt * 1000, undefined, ascii) + separator,
            separator +
              (entry.messages < 0
                ? label("count pending", "待统计")
                : `${entry.messages}${label(" msgs", " 条")}`),
            width,
            ascii ? "~" : "…",
          )
        : "";
    },
  });
  if (compact && catalog.notice)
    result.lines[0] = fit(compactHeading + separator + boundedVisible(catalog.notice, ascii));
  return result;
}
