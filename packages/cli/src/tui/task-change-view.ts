import type { TaskChangeEntry } from "@codant/api/task-change-protocol";
import type { TaskChangeBrowserState } from "./task-change-browser.js";
import { wrapText } from "./screen-text.js";

const sourceNames = {
  writes: ["File writes", "文件工具写入"],
  candidate: ["Candidate", "候选成果"],
  delivered: ["Delivery", "交付成果"],
} as const;
const coverageLabels = {
  "file-tools-only": "Shown: file tools only",
  "candidate-tree": "Shown: candidate tree",
  "delivery-facts": "Shown: delivery records",
} as const;
const stockNotices: Record<string, string> = {
  "只覆盖真实文件工具回执；命令/MCP/hooks修改未由这些回执精确追踪。连续写入的旧项标为supersededBy，净差异保原起点；外部变化另列。":
    "Covers actual file-tool receipts. Changes from commands, MCP, and hooks are not attributed here. Later writes supersede earlier records; the net diff keeps the original baseline. External changes are listed separately.",
  "候选并不表示已交付；完整来源与排除项沿原围猎工件。":
    "Candidate files alone do not establish delivery. See the original hunt artifact for sources and exclusions.",
  "交付以原逐操作事实为准；parent目标不表示用户工作区已发布。":
    "Delivery is based on the original action records. Delivery to a parent task does not confirm publication to the user workspace.",
  "宿主没有任务成果存储与原 TaskStore。":
    "The task file results store or original TaskStore is unavailable on this host.",
  "原 TaskStore 没有该任务；未猜测成果目录。":
    "The original TaskStore does not have this task. No results directory was guessed.",
  "未保存可归因成果；可查看原任务步骤/工件及当前工作区。":
    "No attributable file results were saved. Check the original task steps, artifacts, and current workspace.",
  "成果原来源/水位未确认，未把部分内容当完整。":
    "The original source or read boundary is unconfirmed. Partial results are not marked complete.",
  "原水位中没有该成果条目。": "This file result is absent from the original read boundary.",
  "二进制没有文本diff；请选择before/after读取完整原字节。":
    "Binary content has no text diff. Select before or after to read the complete original bytes.",
  "该侧在原成果中不存在。": "This side is absent from the original file result.",
  "这是已保存的拟提交对照，尚无实际写入确认；禁止据此自动重放。":
    "This is a saved proposed change. A write has not been confirmed. Do not replay it automatically.",
  "实际交付结果未确认。": "The delivery result is unconfirmed.",
  "前后回执间存在外部变化或未确认写入，不合并为独占成果。":
    "The receipts include external changes or unconfirmed writes. This result cannot be attributed to a single write.",
  "不可变历史内容；当前磁盘可能已变化。":
    "Saved historical content is immutable. The current disk may have changed.",
  "原成果内容或水位已变化/不可读，未用当前磁盘替代。":
    "The original content or read boundary changed or could not be read. The current disk was not used as a substitute.",
};

function notice(text: string, ascii: boolean): string {
  return ascii && Object.hasOwn(stockNotices, text) ? (stockNotices[text] ?? text) : text;
}

function phaseText(phase: TaskChangeBrowserState["phase"], ascii: boolean): string | undefined {
  if (phase === "loading") return ascii ? "Reading original file result..." : "正在读取原成果…";
  if (phase === "disconnected")
    return ascii ? "Disconnected | Keeping the last results" : "连接已断开 · 保留原成果页";
  if (phase === "failed")
    return ascii ? "Read failed | Keeping the last page" : "读取失败 · 保留已读页";
  return undefined;
}
function visible(text: string): string {
  return text.replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function stats(row: TaskChangeEntry, ascii: boolean): string {
  const label = (english: string, chinese: string): string => (ascii ? english : chinese);
  if (row.stats.kind !== "text") {
    const kind =
      row.stats.kind === "binary" ? label("Binary", "二进制") : label("Unknown stats", "统计未知");
    return kind + label(" | ", " · ") + row.stats.reason;
  }
  const replacement =
    row.stats.algorithm === "full-replacement"
      ? label(" (full replacement)", "（完整替换口径）")
      : "";
  return `+${row.stats.added} / -${row.stats.deleted} ${label("lines", "行")}${replacement}`;
}

function identity(row: TaskChangeEntry, ascii: boolean): string[] {
  const label = (english: string, chinese: string): string => (ascii ? english : chinese);
  const divider = label(" | ", " · ");
  return [
    `${label("Path: ", "路径：")}${JSON.stringify(row.path)}${divider}${row.operation}`,
    [sourceNames[row.source][ascii ? 0 : 1], row.state, stats(row, ascii)].join(divider),
    `${label("Generation ", "执行世代 ")}${row.identity.generation}${divider}${label("Turn ", "轮次 ")}${row.identity.turnId ?? label("ID unavailable", "无轮次标识")}`,
    `${label("Agent ", "码蚁 ")}${row.identity.agentId}${divider}${label("Call ", "调用 ")}${row.identity.callId ?? label("none", "无")}`,
    ...(row.continuity === "external-change"
      ? [
          label(
            "This file changed externally. Separate writes cannot be attributed as one.",
            "此文件发生过外部改动；不能把各次写入合并归因。",
          ),
        ]
      : []),
    ...(row.supersededBy === undefined
      ? []
      : [
          label(
            `Later continuous write ${row.supersededBy} includes this result. It is counted once.`,
            `后续连续写入 ${row.supersededBy} 已包含本次结果；不重复汇总。`,
          ),
        ]),
    ...(row.delivery === undefined
      ? []
      : [
          [
            row.delivery.target === "parent"
              ? label("Delivery to parent task", "交给父任务")
              : label("Delivery to user workspace", "交付用户工作区"),
            row.delivery.status,
            row.delivery.resourcesClosed
              ? label("Resources closed", "资源已闭合")
              : label("Resource closure unconfirmed", "资源闭合未确认"),
          ].join(divider),
          `${label("Delivery action ", "交付动作 ")}${row.delivery.actionId}${divider}${label("Original evidence ", "原证据 ")}${row.delivery.fingerprint}`,
        ]),
    ...(row.provenance === undefined
      ? []
      : [
          `${label("Original artifact ", "原工件 ")}${row.provenance.artifactId}${divider}${label("Candidate ", "候选 ")}${row.provenance.candidateSHA256}`,
        ]),
  ];
}

function textOf(
  state: TaskChangeBrowserState,
  width: number,
  ascii: boolean,
): { lines: string[]; selectedLine?: number } {
  const label = (english: string, chinese: string): string => (ascii ? english : chinese);
  const divider = label(" | ", " · ");
  const page = state.page;
  const lines =
    ascii && width < "Task: ".length + page.params.taskId.length
      ? ["Task:", page.params.taskId]
      : [label("Task: ", "任务：") + page.params.taskId];
  const phase = phaseText(state.phase, ascii);
  if (!ascii && phase !== undefined) lines.push(phase);
  if (state.error !== undefined) lines.push(state.error);
  if (page.method === "task/changeList") {
    lines.push(
      `${sourceNames[page.params.source ?? "writes"][ascii ? 0 : 1]}${divider}${label("Generation ", "世代 ")}${page.params.generation ?? label("all", "全部")}${divider}${label("Turn ", "轮次 ")}${page.params.turnId ?? label("all", "全部")}`,
      label(
        "1 Writes / 2 Candidate / 3 Delivery | t This turn / g This generation / u All",
        "1 写入 / 2 候选 / 3 交付 · t 本轮 / g 本世代 / u 全部",
      ),
      label(
        "Enter/d Diff | b Before | a After | n/p Pages | Esc Back",
        "Enter/d 差异 · b 修改前 · a 修改后 · n/p 分页 · Esc 返回",
      ),
    );
    const result = page.result;
    if (result === undefined) return { lines };
    lines.push(notice(result.notice, ascii));
    if (result.status !== "found") {
      lines.push(label("Source status: ", "来源状态：") + result.status);
      return { lines };
    }
    let added = 0,
      deleted = 0;
    let hasConfirmedText = false;
    for (const row of result.data) {
      if (row.state !== "confirmed" || row.supersededBy !== undefined || row.stats.kind !== "text")
        continue;
      added += row.stats.added;
      deleted += row.stats.deleted;
      hasConfirmedText = true;
    }
    const totals = hasConfirmedText
      ? label(
          `Confirmed text +${added} / -${deleted} lines (this page only)`,
          `已确认文本 +${added} / -${deleted} 行（不代表任务总计）`,
        )
      : label("No confirmed text line counts to sum", "无可汇总的已确认文本行数");
    lines.push(
      label(`${result.data.length} results`, `本页 ${result.data.length} 条`) + divider + totals,
    );
    let selectedLine: number | undefined;
    result.data.forEach((row, index) => {
      if (index === state.selection) selectedLine = lines.length;
      lines.push(
        `${index === state.selection ? label(">", "▸") : " "} ${JSON.stringify(row.path)}`,
        "  " + [row.state, row.operation, stats(row, ascii)].join(divider),
        `  ${label("Generation ", "世代 ")}${row.identity.generation}${divider}${label("Turn ", "轮次 ")}${row.identity.turnId ?? label("none", "无")}${row.supersededBy === undefined ? "" : label(" | Included in a later continuous write", " · 已被连续后续记录包含")}`,
      );
      if (row.delivery !== undefined)
        lines.push(
          "  " +
            [
              row.delivery.target === "parent"
                ? label("Parent task", "父任务")
                : label("User workspace", "用户工作区"),
              row.delivery.status,
              row.delivery.resourcesClosed
                ? label("Closed", "闭合")
                : label("Closure unconfirmed", "闭合未确认"),
            ].join(divider),
        );
    });
    if (result.data.length === 0)
      lines.push(
        label(
          "No file results on this page. The task may still have changed files.",
          "此页没有可展示的成果记录；这不表示任务没有改动文件。",
        ),
      );
    lines.push(
      result.nextCursor === undefined
        ? label("End of captured source | r Refresh", "已到捕获来源末页 · r 刷新")
        : label("n Next page", "n 下一页 · p 返回已读页"),
    );
    return { lines, ...(selectedLine === undefined ? {} : { selectedLine }) };
  }
  lines.push(
    `${label("Body: ", "正文：")}${page.params.part}${divider}${label("d Diff / b Before / a After | Esc Back", "d 差异 / b 修改前 / a 修改后 · Esc 返回")}`,
  );
  const result = page.result;
  if (result === undefined) return { lines };
  lines.push(notice(result.notice, ascii));
  if (result.row !== undefined) lines.push(...identity(result.row, ascii));
  if (result.status !== "found") {
    lines.push(label("Original source status: ", "原来源状态：") + result.status);
    return { lines };
  }
  lines.push(
    `${label("Original bytes ", "原字节 ")}${result.offset}${label("-", "–")}${result.offset + result.bytes}/${result.totalBytes}${divider}${result.encoding}`,
    `SHA256 ${result.sha256 ?? label("no body", "无正文")}`,
  );
  if (result.encoding === "base64")
    lines.push(label("Original binary content (Base64)", "二进制原内容（Base64）"), result.body);
  else {
    let line = result.startLine;
    for (const text of result.body.split("\n")) {
      lines.push(
        `${line === null ? "?" : line}${label(" | ", " │ ")}${text.endsWith("\r") ? text.slice(0, -1) : text}`,
      );
      if (line !== null) line++;
    }
  }
  lines.push(
    result.nextCursor === undefined
      ? label("End of this original body", "已到此原正文末尾")
      : label("More original text remains | n Next page", "此页正文尚未结束 · n 下一页"),
  );
  return { lines };
}

export function taskChangeOverlay(
  state: TaskChangeBrowserState,
  width: number,
  budget: number,
  ascii = false,
): {
  lines: string[];
  detailViewport: { start: number; maxStart: number; capacity: number; total: number };
} {
  const content = textOf(state, width, ascii),
    rows: string[] = [];
  let selected = 0;
  content.lines.forEach((line, index) => {
    if (index === content.selectedLine) selected = rows.length;
    rows.push(...wrapText(visible(line), width));
  });
  const header = [ascii ? "Swarm | File results" : "蚁群 · 文件成果审查"];
  const phase = ascii ? phaseText(state.phase, true) : undefined;
  if (phase !== undefined) header.push(...wrapText(phase, width));
  if (ascii && state.page.method === "task/changeList" && state.page.result?.status === "found")
    header.push(...wrapText(coverageLabels[state.page.result.coverage], width));
  if (state.scopeHint !== undefined) header.push(...wrapText(state.scopeHint, width));
  const capacity = Math.max(0, budget - header.length),
    maxStart = Math.max(0, rows.length - capacity);
  const scroll = state.scroll ?? Math.max(0, selected - Math.floor(capacity / 2));
  const start = Math.max(0, Math.min(maxStart, scroll));
  return {
    lines: [...header, ...rows.slice(start, start + capacity)].slice(0, budget),
    detailViewport: { start, maxStart, capacity, total: rows.length },
  };
}
