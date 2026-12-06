import { Buffer } from "node:buffer";

import type { DelegateBridge, SchedulerConfig } from "@codant/core/ant";

/** Reject invalid requests before creating a required dependency. */
export function subtaskRejection(
  input: Parameters<DelegateBridge["spawnSubtask"]>[0],
  config: SchedulerConfig,
): string | undefined {
  if (!config.enabled) return "调度未启用（[scheduler] enabled=false）";
  if (config.maxParallelAnts === 0) return "并发为0，当前拒绝新的委派";
  if (typeof input.task !== "string" || input.task.trim().length === 0)
    return "子任务完整描述不能为空";
  if (Buffer.byteLength(input.task, "utf8") > 24_000) return "子任务描述超过24,000字节";
  if (input.caste !== "worker" && input.caste !== "scout") return "caste必须是worker或scout";
  if (!["code", "search", "review", "other"].includes(input.kind)) return "kind无效";
  if (!Number.isInteger(input.turns) || input.turns < 1 || input.turns > config.maxTurnsPerSubtask)
    return `turns必须是1～${config.maxTurnsPerSubtask}的整数`;
  if (!Array.isArray(input.files) || input.files.length > 128) return "files最多128个路径";
  let bytes = 0;
  for (const file of input.files) {
    if (typeof file !== "string" || file.trim().length === 0) return "files包含无效路径";
    const size = Buffer.byteLength(file, "utf8");
    if (size > 4096) return "单路径超过4KiB";
    bytes += size;
  }
  if (bytes > 32_768) return "files累计超过32KiB";
  if (typeof input.workspaceRoot !== "string" || input.workspaceRoot.length === 0)
    return "缺少真实宿主工作区";
  return undefined;
}
