import { requestLogQuery, requestMemoryDetail } from "@codant/api/log-query";
import { logListParamsSchema, logReadParamsSchema } from "@codant/api/log-protocol";

const usage = `codant logs help [--ascii]
codant logs status [--offline]
codant logs list [--kind model|daemon|network] [--date YYYY-MM-DD] [--task ID] [--request ID] [--cursor CURSOR] [--limit 1..16] [--offline]
codant logs read FILE_ID [--cursor CURSOR] [--offline]
codant logs memory --run UUID [--ascii]
`;
const help = `${usage}在线查询现有 daemon，不自动启动；--offline 只读本机历史，writer 状态为 unknown。
memory 按 run 查询本机记忆结束详情，仅本机只读，不启动后台。
status 计数包含记忆结束详情；list 只列出原有 model、daemon、network 日志。
list 空匹配页仍可能有 nextCursor，请带原筛选条件继续；read 固定原文件水位。
旧 run/daemon.log 原地保留原格式，新日志在 logs/YYYY-MM-DD/。
`;
const asciiHelp = `${usage}Queries the running daemon without starting it. --offline reads local history with unknown writer state.
memory reads local memory finish details by run ID without starting the daemon.
status also counts memory finish records. list includes model, daemon and network logs only.
An empty list page may have a nextCursor. Keep the original filters. read preserves the original file boundary.
Legacy run/daemon.log stays in place. New logs are under logs/YYYY-MM-DD/.
`;
export async function runLogsCommand(args: readonly string[]): Promise<number> {
  const ascii = args.at(-1) === "--ascii";
  if (args.length === 0 || args[0] === "help" || args[0] === "--help") {
    process.stdout.write(ascii ? asciiHelp : help);
    return 0;
  }
  const command = args[0],
    flags = new Map<string, string>();
  if (command === "memory") {
    const label = (english: string, chinese: string) => (ascii ? english : chinese);
    const runId = args[2];
    if (args.length !== (ascii ? 4 : 3) || args[1] !== "--run" || runId === undefined)
      throw new Error(
        label(
          "Usage: codant logs memory --run UUID [--ascii] (local, read-only)",
          "用法：codant logs memory --run UUID [--ascii]（仅本机只读，不启动后台）",
        ),
      );
    const detail = await requestMemoryDetail(runId);
    if (detail === null) {
      process.stdout.write(
        label(
          "Memory finish details are unknown. The record may be missing, stored in another data directory, dropped, or still unconfirmed. The daemon was not started.\n",
          "本机记忆结束详情未知；可能是旧版未记录、数据根不同、记录丢弃或尚未确认。本次未启动后台。\n",
        ),
      );
      return 0;
    }
    const finish = {
      stop: label(
        "Model reported a normal finish. Memory processing failed.",
        "模型报告正常结束，记忆处理仍失败",
      ),
      length: label("Model output reached its length limit.", "模型报告输出因长度未完成"),
      pause: label("Model reported a pause.", "模型报告暂停"),
      tool_use: label("Model finished in the tool-call state.", "模型以工具调用状态结束"),
      error: label("Model reported an error.", "模型报告结束异常"),
      unknown: label("Model finish reason was unrecognized.", "模型结束状态无法识别"),
    } as const;
    const observation =
      detail.observedToolCalls === null
        ? label("Unknown", "未知")
        : detail.observedToolCalls
          ? label("Observed", "观察到工具调用")
          : label("None observed", "未观察到工具调用");
    const phase =
      detail.reason === "extract_response_invalid"
        ? label("extract", "抽取")
        : label("consolidate", "巩固");
    process.stdout.write(
      [
        label(
          "Local memory finish details (read-only, daemon not started)",
          "本机记忆结束详情（只读，本次未启动后台）：",
        ),
        `run=${detail.runId} job=${detail.jobId} runtime=${detail.runtimeId}`,
        `${label("Job", "作业")}=${detail.kind} ${label("Phase", "阶段")}=${phase} ${label("Reason", "原因")}=${detail.reason}`,
        `${label("Finish status", "结束状态")}=${detail.finishReason === null ? label("Unknown", "未知") : finish[detail.finishReason]}`,
        `${label("Tool calls", "工具调用")}=${observation}`,
      ].join("\n") + "\n",
    );
    return 0;
  }
  let offline = false,
    fileId: string | undefined;
  for (let index = 1; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--offline") {
      if (offline) throw new Error("重复 --offline。");
      offline = true;
      continue;
    }
    if (
      command === "read" &&
      fileId === undefined &&
      flag !== undefined &&
      !flag.startsWith("--")
    ) {
      fileId = flag;
      continue;
    }
    if (
      flag === undefined ||
      !["--kind", "--date", "--task", "--request", "--cursor", "--limit"].includes(flag) ||
      flags.has(flag)
    )
      throw new Error(help);
    const value = args[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(help);
    flags.set(flag, value);
  }
  const input = Object.fromEntries(
    [...flags].map(([key, value]) => [
      key === "--task" ? "taskId" : key === "--request" ? "requestId" : key.slice(2),
      key === "--limit" ? Number(value) : value,
    ]),
  );
  let result: unknown;
  if (command === "status" && flags.size === 0)
    result = await requestLogQuery("log/status", {}, { offline });
  else if (command === "list")
    result = await requestLogQuery("log/list", logListParamsSchema.parse(input), { offline });
  else if (command === "read")
    result = await requestLogQuery("log/read", logReadParamsSchema.parse({ ...input, fileId }), {
      offline,
    });
  else throw new Error(help);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return 0;
}
