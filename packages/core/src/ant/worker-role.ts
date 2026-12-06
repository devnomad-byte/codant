import { join } from "node:path";
import { loadProjectConfig } from "../model/config.js";
import { ModelFailure } from "../model/types.js";
import type { NeutralMessage, NeutralResult } from "../model/types.js";
import { canUseTool } from "./caste.js";
import { appendModelStep } from "./model-step.js";
import { isSkillTool } from "../skills/skill-tools.js";
import { isCollaborationTool } from "./collaboration.js";

export type WorkerCaste = "worker" | "scout";

export async function resolveCasteAlias(root: string, caste: string): Promise<string | undefined> {
  const project = await loadProjectConfig(join(root, "codant.toml"));
  return project.castes?.[caste];
}

/** Host input is checked at construction; a role is never inferred from a tool request. */
export function workerCaste(value: unknown): WorkerCaste {
  if (value === undefined) return "worker";
  if (value !== "worker" && value !== "scout") throw new Error("执行蚁种必须是 worker 或 scout");
  return value;
}

/** The worker retains its complete existing surface; the scout borrows only its builtin reads. */
export function workerRoleAllows(caste: WorkerCaste, name: string): boolean {
  return (
    caste === "worker" ||
    isCollaborationTool(name) ||
    canUseTool("scout", isSkillTool(name) ? "read_file" : name)
  );
}

/** Retain the acquired raw response and pair every unexecuted call before rejecting a bypass. */
export function scoutSearchFailure(
  caste: WorkerCaste,
  result: NeutralResult,
  history: NeutralMessage[],
  captured = false,
): ModelFailure | undefined {
  if (
    caste !== "scout" ||
    (result.finishReason !== "pause" &&
      (result.searchCalls?.length ?? 0) === 0 &&
      result.nativeSearch === undefined)
  )
    return undefined;
  const reason = "侦察蚁不允许原生搜索或暂停续接，响应已保留，未发送后续请求。";
  if (!captured) appendModelStep(result, history);
  for (const call of result.toolCalls)
    history.push({
      role: "tool",
      toolCallId: call.callId,
      name: call.name,
      content: `未执行：${reason}`,
    });
  history.push({ role: "system", content: `本轮未完成：${reason}` });
  return new ModelFailure("INVALID", reason);
}
