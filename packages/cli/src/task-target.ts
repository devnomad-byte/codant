import { taskInspectParamsSchema } from "@codant/api/protocol";
import type { TaskInspectParams } from "@codant/api/protocol";

/** CLI and TUI locate the same full ID or globally unique UUID, without guessing a Session. */
export function parseTaskTarget(args: readonly string[]): TaskInspectParams {
  if (args.length === 2 && args[0] === "--submission")
    return taskInspectParamsSchema.parse({ submissionId: args[1] });
  if (args.length === 1 && args[0] !== undefined && !args[0].startsWith("-"))
    return taskInspectParamsSchema.parse({ taskId: args[0] });
  throw new Error("用法：<完整任务 ID> 或 --submission <UUID>；无需当前会话。");
}
