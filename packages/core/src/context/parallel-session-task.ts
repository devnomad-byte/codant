import { z } from "zod";

import type { NeutralMessage } from "../model/types.js";
import { estimateMessage } from "./estimate.js";

const directive =
  "用户明确请求并行完成本轮原始完整描述。把适合拆解的工作分成一层子任务，使用 spawn_ant 传递完整目标、完成标准、真实蚁种、轮数和 files；独立文件可并行，同文件须串行。用 wait_ants 收齐有效结果并完成原任务。失败时保留事实，只按 retry_ant/abandon_ant 的宿主规则决定。不扩大用户授权、审批、工具或沙箱权限。";
const task = z.strictObject({
  version: z.literal(1),
  source: z.literal("parallel-session-submission"),
  taskId: z.string().min(1),
  submissionId: z.string().uuid(),
  directive: z.literal(directive),
});

/** Host instruction is request-only; the user's unchanged description stays in original history. */
export function parallelSessionTask(
  taskId: string,
  submissionId: string,
): Extract<NeutralMessage, { role: "user" }> {
  const message: Extract<NeutralMessage, { role: "user" }> = {
    role: "user",
    content: JSON.stringify(
      task.parse({
        version: 1,
        source: "parallel-session-submission",
        taskId,
        submissionId,
        directive,
      }),
    ),
  };
  if (estimateMessage(message) > 1000) throw new Error("并行任务宿主指令超过当前注入预算");
  return message;
}
