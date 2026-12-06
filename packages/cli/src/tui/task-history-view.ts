import type { TaskHistoryBrowserState } from "./task-history-browser.js";
import { wrapText } from "./screen-text.js";

function sourceLabel(field: string, ascii: boolean): string | undefined {
  if (!field.startsWith("zhipuSource.")) return;
  const labels: Record<string, readonly [string, string]> = {
    version: ["Record version", "记录版本"],
    state: ["Source status", "来源状态"],
    responseComplete: ["Response completion", "响应结束"],
    omittedBatches: ["Omitted batches", "省略批次"],
    kind: ["Type", "类型"],
    omittedEntries: ["Omitted entries", "省略条目"],
    refer: ["Reference ID", "引用标识"],
    link: ["Link", "链接"],
    title: ["Title", "标题"],
    media: ["Media", "媒体"],
    publish_date: ["Publication date", "发布日期"],
    icon: ["Icon link", "图标链接"],
    field: ["Restricted field", "受限字段"],
    reason: ["Reason", "原因"],
    end: ["Record status", "记录状态"],
  };
  const parts = field.split(".").slice(1);
  const key = parts.at(-1) ?? "";
  const batch = parts.indexOf("batch"),
    entry = parts.indexOf("entry"),
    issue = parts.indexOf("issue");
  const name = Object.hasOwn(labels, key) ? labels[key]?.[ascii ? 0 : 1] : undefined;
  if (ascii)
    return (
      "Zhipu source" +
      (batch < 0 ? "" : ` | Batch ${Number(parts[batch + 1]) + 1}`) +
      (entry < 0 ? "" : ` | Entry ${Number(parts[entry + 1]) + 1}`) +
      (issue < 0 ? "" : ` | Restriction ${Number(parts[issue + 1]) + 1}`) +
      ` | ${name ?? key}`
    );
  return (
    "智谱来源" +
    (batch < 0 ? "" : ` · 第${Number(parts[batch + 1]) + 1}批`) +
    (entry < 0 ? "" : ` · 第${Number(parts[entry + 1]) + 1}条`) +
    (issue < 0 ? "" : ` · 限制${Number(parts[issue + 1]) + 1}`) +
    ` · ${name ?? key}`
  );
}

function sourceText(
  field: string,
  text: string,
  textOffset: number,
  end: boolean,
  ascii: boolean,
): string {
  if (textOffset !== 0 || !end) return text;
  const label = (english: string, chinese: string): string => (ascii ? english : chinese);
  if (field === "zhipuSource.state")
    return text === "observed"
      ? label("Source fields received", "已收到来源字段")
      : text === "unconfirmed"
        ? label("Source unconfirmed", "来源未确认")
        : text;
  if (field === "zhipuSource.responseComplete")
    return text === "true"
      ? label("Response completed", "响应已结束")
      : text === "false"
        ? label("Response completion unconfirmed", "响应未确认结束")
        : text;
  if (field.endsWith(".reason")) {
    const reasons: Record<string, readonly [string, string]> = {
      missing: ["Not supplied by the provider", "厂商未提供"],
      invalid: ["Invalid field", "字段无效"],
      size_limit: ["Size limit exceeded", "超过大小限制"],
      privacy: ["Omitted for privacy and safety", "因隐私安全省略"],
    };
    if (Object.hasOwn(reasons, text)) return reasons[text]?.[ascii ? 0 : 1] ?? text;
  }
  return text;
}

function textOf(
  state: TaskHistoryBrowserState,
  width: number,
  ascii: boolean,
): { lines: string[]; selectedLine?: number } {
  const label = (english: string, chinese: string): string => (ascii ? english : chinese);
  const divider = label(" | ", " · ");
  const lines: string[] = [];
  if (state.phase !== "ready")
    lines.push(
      state.phase === "loading"
        ? label("Reading original history...", "正在读取原历史…")
        : state.phase === "disconnected"
          ? label(
              "Disconnected | Keeping the history already read",
              "连接已断开 · 以下保留已读历史",
            )
          : label("Read failed | Keeping the previous page", "读取失败 · 以下保留已读页"),
    );
  if (state.error !== undefined) lines.push(state.error);
  const page = state.page;
  if (page.method === "task/catalog") {
    lines.push(
      label("Swarm history | Saved task catalog", "蚁群历史 · 原持久任务目录"),
      label(
        "Enter history | f Files | c Children | s Summary | Esc Back",
        "Enter 步骤正文 · f 文件成果 · c 子任务树 · s 概览 · Esc 返回",
      ),
      label(
        "Filter: /ants history --status completed --query keyword",
        "筛选：/ants history --status completed --query 关键词",
      ),
      `${label("Scope: ", "范围：")}${page.params.parentTaskId ?? page.params.rootTaskId ?? label("all roots", "全部根任务")}${divider}${label("Status ", "状态 ")}${page.params.status ?? label("all", "全部")}${divider}${label("Query ", "关键词 ")}${page.params.query ?? label("none", "无")}`,
    );
    if (page.result === undefined) return { lines };
    if (page.result.status !== "found") {
      if (ascii) lines.push("Saved task catalog is unavailable.");
      lines.push(page.result.reason);
      return { lines };
    }
    lines.push(
      `${label("Source: TaskStore | Through seq ", "来源：TaskStore · 固定水位 ")}${page.result.throughSeq}`,
    );
    if (page.result.data.length === 0)
      lines.push(
        label(
          "No matching tasks on this page. Press n to continue if more pages remain.",
          "此页没有匹配任务；未到末页时可继续 n 扫描。",
        ),
        ...(page.params.parentTaskId === undefined
          ? []
          : [label("h Parent task history | Esc Back", "h 查看此父任务正文 · Esc 返回上一层")]),
      );
    let selectedLine: number | undefined;
    page.result.data.forEach((item, index) => {
      if (index === state.selection) selectedLine = lines.length;
      const marker = index === state.selection ? label(">", "▸") : " ";
      const title = `${marker} ${item.status}${divider}${item.titlePreview.replace(/\s+/gu, " ")}`;
      const wrapped = wrapText(title, width);
      let heading = wrapped[0] ?? "";
      if (wrapped.length > 1) {
        const suffix = label("~", "…");
        const candidate = `${wrapText(title, Math.max(1, width - 1))[0] ?? ""}${suffix}`;
        heading = wrapText(candidate, width).length === 1 ? candidate : suffix;
      }
      lines.push(
        heading,
        `  ${item.id}`,
        `  ${label("Parent ", "父 ")}${item.parentTaskId ?? label("root task", "根任务")}${divider}${label("Attempt ", "尝试 ")}${item.attempt}`,
      );
    });
    lines.push(
      page.result.nextCursor === undefined
        ? label("End of catalog", "目录已到末页")
        : label("n Next page", "n 下一页 · p 返回已读页"),
      label(
        "History is retained. Browsing does not rerun tasks.",
        "历史长期保留；查看不会重新执行任务。",
      ),
    );
    return { lines, ...(selectedLine === undefined ? {} : { selectedLine }) };
  }
  lines.push(
    ...(ascii && width < "Task: ".length + page.params.taskId.length
      ? ["Task:", page.params.taskId]
      : [label("Task: ", "任务：") + page.params.taskId]),
    `${label("Execution history", "执行历史")}${divider}${page.params.kind ?? "all"}${divider}${page.params.source ?? "raw"}`,
    label(
      "n/p Pages | f Files | k Filter | t Live/saved | m Collaboration | e Evidence | s Summary",
      "n/p 分页 · f 文件成果 · k 分类 · t 实时/已存 · m 通信 · e 原事实 · s 概览",
    ),
  );
  if (state.liveMode) {
    lines.push(
      state.observing
        ? label(
            "Live observation | Saving unconfirmed. Use saved history to read the original text.",
            "实时观察 · 尚未确认保存，正文补读以原历史为准",
          )
        : label(
            "Live observation unavailable or disconnected | Showing the last fragments",
            "实时观察不可用或已断开，保留上次片段",
          ),
      label("t Saved history | r Refresh source", "t 返回已存历史 · r 刷新原来源"),
    );
    if (state.observationError !== undefined) lines.push(state.observationError);
    if (state.liveOmitted)
      lines.push(
        label(
          "Some live fragments were omitted or not received. Check saved history.",
          "部分实时片段已省略或未收到；请从已存历史补读。",
        ),
      );
    if (state.live.length === 0)
      lines.push(
        label(
          "No live steps observed. The task may already have run.",
          "尚无实时步骤；不能据此判断任务从未运行。",
        ),
      );
    for (const step of state.live)
      lines.push(`\n${step.turnId} #${step.seq} ${step.type}`, step.text);
    return { lines };
  }
  if (page.result === undefined) return { lines };
  if (page.result.status !== "found") {
    if (ascii)
      lines.push(
        page.result.status === "not-found"
          ? "Original task was not found."
          : "Saved task history is unavailable.",
      );
    if ("reason" in page.result) lines.push(String(page.result.reason));
    else if (!ascii) lines.push("原任务未找到。");
    return { lines };
  }
  const history = page.result.history;
  lines.push(
    label(
      `Task status: TaskStore | Through seq ${page.result.throughSeq} (captured separately from text)`,
      `任务状态来源：TaskStore · 水位 ${page.result.throughSeq}（与正文分别捕获）`,
    ),
  );
  lines.push(
    label(
      `Source: ${history.source} | Captured ${history.capturedBytes} bytes | ${history.state}`,
      `来源：${history.source} · 捕获 ${history.capturedBytes} 字节 · ${history.state}`,
    ),
    label(
      `Scanned ${history.progress.readBytes}/${history.progress.totalBytes} bytes`,
      `已扫描 ${history.progress.readBytes}/${history.progress.totalBytes} 字节`,
    ),
  );
  if (history.reason !== undefined) lines.push(history.reason);
  if (page.sourceMode === "legacy")
    lines.push(
      label(
        "This server did not provide search-source details. The original record may have sources.",
        "当前服务未提供搜索来源详情，不代表原记录没有来源。",
      ),
    );
  else if (page.sourceMode === "available")
    lines.push(
      history.source === "context-view"
        ? label(
            "The model view omits original search sources. Check the original task history.",
            "模型视图不包含原始搜索来源；请查看原任务历史。",
          )
        : label(
            "Sources are saved observations. Retrieval and page content are unverified.",
            "来源仅为保存的观察，不证明已检索或网页内容真实。",
          ),
    );
  if (history.scope === "session-wide")
    lines.push(
      label(
        "These sources belong to the original session. Older records cannot be attributed to this task.",
        "以下来源属于原会话，旧记录无法精确归到本轮任务。",
      ),
    );
  if (page.result.sessionSource !== undefined)
    lines.push(
      label("Related session: ", "关联会话：") + page.result.sessionSource.sessionId,
      page.result.sessionSource.reason,
      label(
        "Use /sessions to read the original session. This view does not resume it.",
        "原会话入口：/sessions 历史目录；此处不恢复会话执行。",
      ),
    );
  const views = [
    ...new Set(history.data.flatMap((part) => (part.viewId === undefined ? [] : [part.viewId]))),
  ];
  if (views.length > 0)
    lines.push(
      `${label("Compaction view ", "压缩视图 ")}${state.viewSelection + 1}/${views.length}${label(": ", "：")}${views[state.viewSelection] ?? views[0]}`,
      label("[ / ] Select view | v Open full summary", "[ / ] 选择压缩视图 · v 打开完整摘要"),
    );
  for (const part of history.data) {
    const source = sourceLabel(part.field, ascii);
    if (source !== undefined) {
      lines.push(
        "",
        `${source}${divider}${label("Original byte offset ", "原字节位置 ")}${part.lineOffset} @${part.textOffset}`,
        ...(part.recordId === undefined ? [] : [label("Record ", "记录 ") + part.recordId]),
        ...(part.role === "system"
          ? [label("System record: failed or unconfirmed", "系统失败或未确认记录")]
          : []),
        ...(part.valid === false
          ? [label("Source observation incomplete or unconfirmed", "来源观察不完整或未确认")]
          : []),
        sourceText(part.field, part.text, part.textOffset, part.end, ascii),
      );
      continue;
    }
    lines.push(
      "",
      `${part.kind}${divider}${label("Original byte offset ", "原字节位置 ")}${part.lineOffset}${divider}${part.field} @${part.textOffset}`,
      ...(part.recordId === undefined ? [] : [label("Record ", "记录 ") + part.recordId]),
      ...(part.callId === undefined ? [] : [label("Call ", "调用 ") + part.callId]),
      ...(part.generation === undefined
        ? []
        : [label("Execution generation ", "执行世代 ") + part.generation]),
      ...(part.valid === false
        ? [
            label(
              "Record damaged or not fully confirmed | Showing readable text",
              "记录损坏或未完整确认，保留可读内容",
            ),
          ]
        : []),
      part.text,
    );
  }
  if (history.data.length === 0)
    lines.push(
      history.complete
        ? label("No more readable text in this range.", "此范围没有更多可读正文。")
        : label(
            "No matching text in this portion. Continue to the next page.",
            "当前扫描段无匹配正文，可继续下一页。",
          ),
    );
  lines.push(
    history.nextCursor === undefined
      ? label("End of captured source | r Refresh source", "已到捕获来源末页 · r 读取最新来源")
      : label("More original text remains | n Next page", "本页结束，原正文尚有后片 · n 下一页"),
    label(
      "Original JSONL and compaction sources are retained. Browsing does not replay tasks.",
      "原JSONL及压缩来源长期保留，浏览不会重放任务。",
    ),
  );
  return { lines };
}

export function taskHistoryOverlay(
  state: TaskHistoryBrowserState,
  width: number,
  budget: number,
  ascii = false,
): {
  lines: string[];
  detailViewport: { start: number; maxStart: number; capacity: number; total: number };
} {
  const content = textOf(state, width, ascii);
  const rows: string[] = [];
  let selected = 0;
  content.lines.forEach((line, index) => {
    if (index === content.selectedLine) selected = rows.length;
    rows.push(...wrapText(line, width));
  });
  const capacity = Math.max(0, budget - 1),
    maxStart = Math.max(0, rows.length - capacity);
  const scroll =
    state.scroll ??
    (state.page.method === "task/catalog" && content.selectedLine !== undefined
      ? Math.max(0, selected - Math.floor(capacity / 2))
      : 0);
  const start = Math.max(0, Math.min(maxStart, scroll));
  return {
    lines: [
      ascii ? "Swarm | History" : "蚁群 · 历史浏览",
      ...rows.slice(start, start + capacity),
    ].slice(0, budget),
    detailViewport: { start, maxStart, capacity, total: rows.length },
  };
}
