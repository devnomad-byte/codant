import { relative, sep } from "node:path";
import { z } from "zod";

import type { WriteDomain } from "../ant/write-domain.js";
import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import { estimateMessage } from "./estimate.js";

export interface WriteDomainContext {
  readonly taskId: string;
  readonly domain: WriteDomain;
}

const projection = z
  .strictObject({
    version: z.literal(1),
    source: z.literal("subtask-write-scope"),
    original: z.strictObject({
      taskId: z.string().min(1).max(512),
      record: z.literal("subtask-write-declaration"),
      location: z.literal("original-task-evidence"),
    }),
    kind: z.enum(["read-only", "files", "workspace"]),
    coordinates: z.literal("execution-root-relative-canonical"),
    targetUse: z.enum(["read-hints", "write-targets"]),
    opaqueAllowed: z.boolean(),
    canonicalTargets: z.array(z.string().min(1)).max(128),
    totalTargets: z.number().int().nonnegative().max(128),
    omittedTargets: z.number().int().nonnegative().max(128),
    truncated: z.boolean(),
    rules: z.array(z.string()).min(4).max(4),
  })
  .refine((value) => value.canonicalTargets.length + value.omittedTargets === value.totalTargets);

/** Required host scope, independent of mailbox availability and charged before optional extras. */
export function projectWriteDomain(
  input: WriteDomainContext,
  budget: number,
): Extract<NeutralMessage, { role: "system" }> {
  if (!Number.isFinite(budget)) throw new ConfigError("子任务文件声明的上下文预算无效");
  const limit = Math.min(1000, Math.floor(budget));
  const { domain, taskId } = input;
  const rules = [
    domain.kind === "read-only"
      ? "本蚁只允许本地读取，目标列表仅是读提示，不能写文件、执行Bash、MCP或命令hook。"
      : domain.kind === "files"
        ? "只能写原完整声明中的确切目标；补丁源和Move目标均受限；Bash、MCP和命令hook禁止。审批和模式不能扩大声明。"
        : "本声明允许在执行工作区内申请通配写域及Bash、MCP和命令hook；仍须通过原权限、审批、沙箱和所有权检查。",
    "文件IO使用当前执行根内的相对路径，实际IO映射回原逻辑项目；禁止用主区绝对路径绕过执行边界。",
    "最后一段符号链接名称拒写；使用已获原声明授权的canonical相对目标，父目录别名仍须重核。",
    "这是原声明快照的预算投影；省略不新增授权。完整声明按original.taskId和record定位原总线证据，task/get预览可能裁剪。",
  ];
  const view = (
    canonicalTargets: readonly string[],
  ): Extract<NeutralMessage, { role: "system" }> => ({
    role: "system",
    content: JSON.stringify(
      projection.parse({
        version: 1,
        source: "subtask-write-scope",
        original: {
          taskId,
          record: "subtask-write-declaration",
          location: "original-task-evidence",
        },
        kind: domain.kind,
        coordinates: "execution-root-relative-canonical",
        targetUse: domain.kind === "read-only" ? "read-hints" : "write-targets",
        opaqueAllowed: domain.kind === "workspace",
        canonicalTargets,
        totalTargets: domain.targets.length,
        omittedTargets: domain.targets.length - canonicalTargets.length,
        truncated: canonicalTargets.length < domain.targets.length,
        rules,
      }),
    ),
  });
  if (estimateMessage(view([])) > limit)
    throw new ConfigError(
      "必要的子任务文件范围、限制和来源无法适配system预算；请增大模型窗口或精简工具定义",
    );
  const visible: string[] = [];
  for (const target of domain.targets) {
    const path = relative(domain.root.physical, target.physical).replaceAll(sep, "/");
    if (estimateMessage(view([...visible, path])) <= limit) visible.push(path);
  }
  return view(visible);
}
