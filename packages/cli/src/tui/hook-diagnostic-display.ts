import type { HookDiagnosticNotification } from "@codant/api/hook-diagnostic-protocol";

const configurationWarnings = new Map([
  [
    "hooks 必须是事件表，已停用",
    "The hooks configuration must be an event table. Hooks were disabled.",
  ],
  ["hooks 事件表超过32个字段，已停用", "The hooks table exceeds 32 fields. Hooks were disabled."],
  ["hooks 包含未知事件字段，该字段已停用", "An unrecognized hook event was disabled."],
]);

const entryWarnings = new Map([
  ["命令、参数、matcher或超时无效，已停用", "Invalid command, arguments, matcher, or timeout."],
  [
    "超过每事件16条、总64条或64KiB配置界，已停用",
    "The hook configuration exceeds 16 entries per event, 64 entries total, or 64 KiB.",
  ],
  ["不是静态配置值，已停用", "The entry must be a static configuration value."],
  [
    "必须是命令字符串、argv或最多16条命令表，已停用",
    "Expected a command string, an argument array, or up to 16 command tables.",
  ],
]);

// The protocol carries messages without reason codes. Keep the original details for unknown messages.
const configurationEntry =
  /^(notify|hooks\.(?:notify|pre_tool_use|post_tool_use|turn_start|turn_end|session_start|session_end|approval_request|pre_compact|post_compact)(?:\[[0-9]+\])?) (.+)$/u;

export function asciiHookDiagnostic(event: HookDiagnosticNotification): string {
  const { message, phase } = event;
  if (phase === "configured") {
    const counts = /^已配置([0-9]+)类\/总([0-9]+)条hooks，尚未执行验证$/u.exec(message);
    if (counts) {
      const [, types, count] = counts;
      return `[hooks] Configured ${count} ${count === "1" ? "hook" : "hooks"} across ${types} ${types === "1" ? "event type" : "event types"}. Execution has not been verified.`;
    }
  }
  if (
    phase === "rejected" &&
    event.event === undefined &&
    event.sessionId === undefined &&
    event.taskId === undefined &&
    event.rootTaskId === undefined
  ) {
    const warning = configurationWarnings.get(message);
    if (warning) return `[hooks] ${warning} Check your user config.toml.`;
    const entry = configurationEntry.exec(message);
    const reason = entry?.[2] === undefined ? undefined : entryWarnings.get(entry[2]);
    if (entry && reason) {
      return `[hooks] ${entry[1]}. ${reason} This entry was disabled. Check your user config.toml.`;
    }
    if (message === "hook 状态暂不可读；原任务仍由原执行所有者处理，请检查服务日志。") {
      return "[hooks] Status is temporarily unavailable. The original executor still owns the task. Check daemon logs.";
    }
  }
  const detail = JSON.stringify(message).replace(
    /[^ -~]/g,
    (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  const source = event.event === undefined ? "[hooks]" : `[hooks] ${event.event}`;
  return `${source} ${phase}. Check daemon logs. Details (JSON): ${detail}`;
}
