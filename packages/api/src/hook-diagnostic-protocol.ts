import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const hookEventSchema = z.enum([
  "pre_tool_use",
  "post_tool_use",
  "turn_start",
  "turn_end",
  "session_start",
  "session_end",
  "approval_request",
  "pre_compact",
  "post_compact",
]);

/** Observations only: no command, output, cause, credential or execution capability. */
export const hookDiagnosticNotificationSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  event: hookEventSchema.optional(),
  sessionId: id.optional(),
  taskId: id.optional(),
  rootTaskId: id.optional(),
  phase: z.enum(["configured", "started", "succeeded", "failed", "unknown", "rejected"]),
  message: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
});

export type HookDiagnosticNotification = z.infer<typeof hookDiagnosticNotificationSchema>;

const hookTableWarnings = new Set([
  "hooks 必须是事件表，已停用",
  "hooks 事件表超过32个字段，已停用",
  "hooks 包含未知事件字段，该字段已停用",
]);

/** Accept only the fixed configuration messages emitted by normalizeHookEntries. */
export function isHookConfigurationWarning(value: HookDiagnosticNotification): boolean {
  if (
    value.seq === 0 ||
    value.phase !== "rejected" ||
    value.event !== undefined ||
    value.sessionId !== undefined ||
    value.taskId !== undefined ||
    value.rootTaskId !== undefined
  )
    return false;
  if (hookTableWarnings.has(value.message)) return true;
  const located = /^(notify|hooks\.([a-z_]+)(?:\[([0-9]|1[0-5])\])?) (.+)$/u.exec(value.message);
  if (!located) return false;
  const [, location, event, index, reason] = located;
  const knownEvent = hookEventSchema.safeParse(event).success;
  if (
    reason === "命令、参数、matcher或超时无效，已停用" ||
    reason === "超过每事件16条、总64条或64KiB配置界，已停用"
  )
    return location === "notify" || knownEvent;
  if (index !== undefined) return false;
  if (reason === "不是静态配置值，已停用") return location === "hooks.notify" || knownEvent;
  return knownEvent && reason === "必须是命令字符串、argv或最多16条命令表，已停用";
}
