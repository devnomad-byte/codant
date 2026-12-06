import {
  memoryUsageParamsSchema,
  memoryUsageResponseSchema,
  type MemoryUsageParams,
  type MemoryUsageResponse,
} from "@codant/api/memory-usage-protocol";
import { memoryRecoveryVisible } from "./memory-recovery.js";

export const memoryUsageHelp = "memory usage [--cursor 续点] [--limit 1..20] [--run UUID]";
const memoryUsageHelpAscii = "memory usage [--cursor CURSOR] [--limit 1..20] [--run UUID]";
/** CLI and TUI accept the same explicit filter/page arguments. */
export function parseMemoryUsageArgs(args: readonly string[], ascii = false): MemoryUsageParams {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i],
      value = args[i + 1];
    if (
      !key ||
      !["--cursor", "--limit", "--run"].includes(key) ||
      flags.has(key) ||
      !value ||
      value.startsWith("--")
    )
      throw new Error(ascii ? "Usage: " + memoryUsageHelpAscii : "用法：" + memoryUsageHelp);
    flags.set(key, value);
  }
  const limit = flags.get("--limit");
  if (limit !== undefined && !/^(?:[1-9]|1\d|20)$/u.test(limit))
    throw new Error(ascii ? "Limit must be from 1 to 20." : "limit 必须为 1..20");
  const result = memoryUsageParamsSchema.safeParse({
    ...(flags.has("--run") ? { runId: flags.get("--run") } : {}),
    ...(flags.has("--cursor") ? { cursor: flags.get("--cursor") } : {}),
    ...(limit === undefined ? {} : { limit: Number(limit) }),
  });
  if (!result.success)
    throw new Error(
      ascii
        ? "Invalid memory usage filters. Use the full run UUID and the original cursor. Usage: " +
            memoryUsageHelpAscii
        : "后台用量参数无效；run 必须为完整 UUID，cursor 使用原续点。用法：" + memoryUsageHelp,
    );
  return result.data;
}
export function memoryUsageVisible(text: string, ascii = false): string {
  if (ascii) return memoryRecoveryVisible(text, true);
  return text.replace(
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
/** Render recorded fields without summing partial/unknown attempts into a purported bill. */
export function memoryUsageText(
  value: MemoryUsageResponse,
  params: MemoryUsageParams = {},
  tui = false,
  mode?: "offline" | "online",
  ascii = false,
): string {
  const page = memoryUsageResponseSchema.parse(value);
  const label = (english: string, chinese: string) => (ascii ? english : chinese);
  const visible = (text: string) => memoryUsageVisible(text, ascii);
  const lines = ascii
    ? [
        "Background memory usage is tracked separately from user tasks, only after tracking is enabled. Earlier usage and prices are omitted.",
        "actual=known usage, unknown=usage unavailable, unconfirmed=settlement unconfirmed. These states do not indicate job success.",
        `Starting sequence watermark=${page.highwater}. Later queries may fill in settlement. This is not a fixed cost total.`,
      ]
    : [
        "后台记忆独立用量：仅启用后记录，不含旧账或价格；与用户任务用量分开。",
        "actual=已知用量，unknown=用量未知，unconfirmed=结算未确认；均不代表作业成功。",
        "开始序号水位=" + page.highwater + "；后续查询可能补齐结算，不是冻结费用总计。",
      ];
  if (params.runId) {
    lines.push(label("Filter run=", "筛选 run=") + params.runId);
    lines.push(
      label(
        tui
          ? "View completion details in the system terminal: "
          : "View local completion details: ",
        tui ? "在本机系统终端查看结束详情：" : "查看本机结束详情：",
      ) +
        "codant logs memory --run " +
        params.runId,
    );
  }
  if (!page.data.length)
    lines.push(
      label(
        "No entries on this page. Earlier usage may exist.",
        "本页没有账目；不表示历史用量为零。",
      ),
    );
  for (const row of page.data) {
    const n = (v: number | null): string => (v === null ? label("unknown", "未知") : String(v));
    lines.push(
      "#" + row.seq + " " + row.state + " attempt=" + row.attempt + " phase=" + row.phase,
      "job=" + row.jobId + " run=" + row.runId,
      "request=" + row.requestId + " ticket=" + row.ticketId,
      label("source=", "来源=") +
        row.sourceKind +
        (row.sourceVersion ? " " + row.sourceVersion : label(" watermark=unknown", " 水位未知")) +
        (row.taskId ? " task=" + visible(row.taskId) : "") +
        (row.rootTaskId ? " root=" + visible(row.rootTaskId) : ""),
      label("model=", "模型=") +
        visible(row.provider) +
        "/" +
        visible(row.model) +
        " wire=" +
        row.wire,
      label("tokens input=", "tokens 输入=") +
        n(row.tokens.inputTokens) +
        label(" output=", " 输出=") +
        n(row.tokens.outputTokens) +
        label(" uncached input=", " 非缓存输入=") +
        n(row.tokens.uncachedInputTokens) +
        label(" cache read=", " 缓存读取=") +
        n(row.tokens.cacheReadTokens) +
        label(" cache write=", " 缓存写入=") +
        n(row.tokens.cacheWriteTokens) +
        label(" reasoning=", " 推理=") +
        n(row.tokens.reasoningTokens),
      label("usage source=", "usage来源=") +
        row.tokens.source +
        label(" input accounting=", " 输入计量=") +
        row.tokens.inputSemantics +
        label("; estimated input before sending=", "；发包前估算输入=") +
        row.estimate.inputTokens +
        label(" output limit=", " 输出上限=") +
        row.estimate.outputLimit +
        label(" (these are not actual usage)", "（不是实际用量）"),
      label("time (Unix seconds) start=", "时间（Unix秒） 开始=") +
        row.startedAt +
        label(" end=", " 结束=") +
        (row.finishedAt ?? label("unconfirmed", "未确认")) +
        (row.reason ? label(" reason=", " 原因=") + row.reason : ""),
    );
  }
  if (page.nextCursor !== undefined)
    lines.push(
      label("Next page: ", "下一页：") +
        (tui ? "/" : "codant ") +
        "memory usage" +
        (mode ? " --" + mode : "") +
        " --cursor " +
        visible(page.nextCursor) +
        (params.runId ? " --run " + params.runId : "") +
        (params.limit ? " --limit " + params.limit : ""),
    );
  if (tui)
    lines.push(
      label(
        "Use PgUp/PgDn to scroll or /memory usage to refresh.",
        "PgUp/PgDn 浏览完整输出；/memory usage 重新查看当前账目。",
      ),
    );
  return lines.join("\n");
}
