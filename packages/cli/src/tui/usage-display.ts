import type { SessionUsageResponse } from "@codant/api/session-usage-protocol";

type AvailableUsage = Extract<SessionUsageResponse, { status: "available" }>;
type Totals = AvailableUsage["session"];
/** Keep ordinary IDs readable and preserve arbitrary diagnostic text as an ASCII JSON string. */
export function usageDetail(value: string, ascii: boolean): string {
  return ascii && /[^ -~]|["\\]/u.test(value)
    ? JSON.stringify(value).replace(
        /[^ -~]/g,
        (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
      )
    : value;
}

function subtotal(value: Totals["input"], ascii: boolean): string {
  return value.unknownRequests === 0
    ? String(value.known)
    : ascii
      ? `known ${value.known} (unknown requests: ${value.unknownRequests})`
      : `已知 ${value.known}（${value.unknownRequests} 个请求未知）`;
}
function totalsLine(value: Totals, ascii: boolean): string {
  const input = subtotal(value.input, ascii);
  const output = subtotal(value.output, ascii);
  const read = subtotal(value.cacheRead, ascii);
  const write = subtotal(value.cacheWrite, ascii);
  const reasoning = subtotal(value.reasoning, ascii);
  if (ascii)
    return (
      `Input ${input} | Output ${output}\n` +
      `Cache read ${read} | Cache write ${write} | Reasoning ${reasoning}\n` +
      `Actual requests: ${value.requests} | settled ${value.settledRequests} | unknown ${value.unknownRequests} | unconfirmed ${value.unconfirmedRequests}`
    );
  return (
    `输入 ${input} · 输出 ${output}\n` +
    `缓存读取 ${read} · 缓存写入 ${write} · 推理 ${reasoning}\n` +
    `${value.requests} 个实际请求：已结算 ${value.settledRequests} · unknown ${value.unknownRequests} · 未确认 ${value.unconfirmedRequests}`
  );
}
function timestamp(seconds: number, ascii: boolean): string {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime())
    ? ascii
      ? `Unix seconds ${seconds}`
      : `Unix秒 ${seconds}`
    : date.toISOString();
}

/** Displays actual original ticket facts; cache categories remain breakdowns, never billed twice. */
export function formatUsageSnapshot(
  value: AvailableUsage,
  retained: boolean,
  initial: boolean,
  ascii = false,
): string {
  const text = (english: string, chinese: string): string => (ascii ? english : chinese);
  const amount = (tokens: number | null): string =>
    tokens === null ? text("unknown", "未知") : String(tokens);
  const detail = (input: string): string => usageDetail(input, ascii);
  const separator = text(" | ", " · ");
  const title = retained
    ? text("Retained usage snapshot", "保留的旧用量快照")
    : text("Usage snapshot", "用量快照");
  const lines = [
    `${title}${separator}${text("session", "会话")} ${detail(value.sessionId)}`,
    `${text("Read at", "读取于")} ${timestamp(value.observedAt, ascii)}${separator}${text("journal seq", "原日志水位")} ${value.prefix.throughSeq}`,
  ];
  const recent = value.latest;
  lines.push(text("Latest request (by original start order)", "最近请求（按原开始顺序）"));
  if (recent === null)
    lines.push(
      text("No request tickets are associated with this session.", "没有已归属本会话的请求票据。"),
    );
  else {
    lines.push(
      `${text("Ticket", "票据")} ${recent.ticketId}${separator}${recent.state}${separator}${recent.purpose}`,
    );
    lines.push(
      `${detail(recent.provider)} / ${detail(recent.model)}${separator}${recent.wire}${separator}${recent.request}`,
    );
    lines.push(
      `${text("Task", "任务")} ${detail(recent.taskId)}${separator}${text("root", "根")} ${detail(recent.rootTaskId)}${separator}${text("start", "起点")} ${recent.start.journalSeq}:${recent.start.factIndex}`,
    );
    const tokens = recent.tokens;
    const input = amount(tokens.inputTokens);
    const output = amount(tokens.outputTokens);
    const inclusive = tokens.inputSemantics === "inclusive";
    lines.push(
      ascii
        ? `Input ${input} (${inclusive ? "includes cache" : "provider partitions summed"}) | Output ${output}`
        : `输入 ${input}（${inclusive ? "包含缓存" : "厂商分区合计"}）· 输出 ${output}`,
    );
    lines.push(
      `${text("Uncached input", "非缓存输入")} ${amount(tokens.uncachedInputTokens)}${separator}${text("Cache read", "缓存读取")} ${amount(tokens.cacheReadTokens)}${separator}${text("Cache write", "缓存写入")} ${amount(tokens.cacheWriteTokens)}${separator}${text("Reasoning", "推理")} ${amount(tokens.reasoningTokens)}`,
    );
    lines.push(
      `${text("Source", "来源")} ${tokens.source}${recent.reason === null ? "" : separator + detail(recent.reason)}`,
    );
  }
  lines.push(text("Session totals", "会话已知累计"), totalsLine(value.session, ascii));
  lines.push(
    ascii
      ? `Observation window: after journal seq ${value.observation.afterSeq}`
      : `本次观察区间：原日志 seq ${value.observation.afterSeq} 之后`,
    totalsLine(value.observed, ascii),
  );
  if (initial)
    lines.push(
      ascii
        ? `Observation starts after journal seq ${value.prefix.throughSeq}. This page includes facts since the session began.`
        : `首次观测已登记起点 seq ${value.prefix.throughSeq}；本页区间为会话起点，后续查询显示起点之后的事实。`,
    );
  const coverage = value.coverage;
  lines.push(
    ascii
      ? `Coverage: ${coverage.status} | session roots ${coverage.originalRoots}`
      : `覆盖：${coverage.status} · ${coverage.originalRoots} 个原会话根`,
  );
  if (coverage.status !== "verified-tickets") {
    lines.push(
      ascii
        ? `Not covered: roots without budgets ${coverage.missingBudgetRoots} | legacy budgets ${coverage.legacyBudgetRoots} | roots without session provenance ${coverage.storeRootsWithoutSessionProvenance}`
        : `未覆盖：无预算根 ${coverage.missingBudgetRoots} · 旧预算根 ${coverage.legacyBudgetRoots} · 无会话来源根 ${coverage.storeRootsWithoutSessionProvenance}`,
    );
    lines.push(
      ascii
        ? `Unlinked compaction attempts ${coverage.incompleteCompactionAttempts} | unclassified records ${coverage.unclassifiedRawRows}`
        : `压缩未关联 ${coverage.incompleteCompactionAttempts} · 无法分类原记录 ${coverage.unclassifiedRawRows}`,
    );
  }
  lines.push(
    ascii
      ? `Ticket page ${value.offset}-${value.endOffset}/${value.totalRequests}. Totals include all original tickets at this journal cutoff.`
      : `票据明细页 ${value.offset}–${value.endOffset}/${value.totalRequests}；以上累计来自固定水位的全部原票据。`,
  );
  const ctx = value.context;
  lines.push(
    retained
      ? text("Context at retained snapshot", "该旧快照的上下文")
      : text("Current context", "当前上下文"),
  );
  const bar =
    ctx.ratio === null
      ? ""
      : ` [${text("#", "█")
          .repeat(Math.max(0, Math.min(10, Math.round(ctx.ratio * 10))))
          .padEnd(10, text("-", "·"))}] ${Math.round(ctx.ratio * 100)}%`;
  lines.push(
    `${text("Used", "已用")} ${amount(ctx.usedTokens)} / ${text("window", "窗口")} ${amount(ctx.contextWindow)}${bar}`,
  );
  lines.push(
    `${text("Source", "来源")} ${ctx.source}${separator}${text("basis", "依据")} ${ctx.basis}${separator}${text("messages", "消息")} ${amount(ctx.messageCount)}${separator}${text("confirmed compactions", "已确认压缩")} ${amount(ctx.compactCount)}`,
  );
  if (ctx.reason !== null) lines.push(detail(ctx.reason));
  const budget = value.budget;
  lines.push(
    `${text("Local historical budget: pool", "本地历史预算：总池")} ${amount(budget.limit)}${separator}${text("confirmed", "已确认")} ${amount(budget.confirmedTokens)}${separator}${text("available", "可用")} ${amount(budget.availableTokens)}`,
  );
  lines.push(
    `${text("Historical unsettled reserve", "历史未结算保留")} ${amount(budget.historicalUnsettledReserved)}${separator}${text("unknown reserve", "unknown保留")} ${amount(budget.unknownReserved)}${separator}${text("roots closed to admission", "关闭准入根")} ${budget.admissionClosedRoots}`,
  );
  const compaction = value.compaction;
  lines.push(
    ascii
      ? `Auxiliary compaction attempts: ${compaction.attempts} | linked ${compaction.linkedAttempts} | unlinked ${compaction.unlinkedAttempts} (excluded from ticket totals)`
      : `压缩辅助记录：${compaction.attempts} 次 · 已关联 ${compaction.linkedAttempts} · 未关联 ${compaction.unlinkedAttempts}（不重复计入票据累计）`,
  );
  const latestCompaction = compaction.latest;
  if (latestCompaction !== null)
    lines.push(
      `${text("Latest compaction", "最近压缩")} ${latestCompaction.outcome}${separator}${detail(latestCompaction.model.provider)}/${detail(latestCompaction.model.requestModel)}${separator}${text("Input", "输入")} ${amount(latestCompaction.inputTokens)}${separator}${text("Output", "输出")} ${amount(latestCompaction.outputTokens)}${separator}${text("cache unknown", "缓存未知")}`,
    );
  if (compaction.unavailable !== null)
    lines.push(
      text("Compaction source unavailable: ", "压缩来源不可用：") + detail(compaction.unavailable),
    );
  lines.push(
    text(
      "Account quota, cost and currency: unknown. The budget above is local.",
      "账户配额、费用与币种：未知；本地预算不是账户余额。",
    ),
  );
  return lines.join("\n");
}
