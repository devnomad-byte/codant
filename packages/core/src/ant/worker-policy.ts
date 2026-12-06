import { join, resolve } from "node:path";

import { ExecPolicyManager } from "../sandbox/policy-manager.js";
import { checkPermission } from "./permission.js";
import type { BashPolicyDeps } from "./worker.js";

/** Only an ordinary ask fallback can consume a separately confirmed exact command rule. */
export function canRememberBashCommand(
  command: string,
  deps: Pick<BashPolicyDeps, "mode" | "policy">,
): boolean {
  const verdict = deps.policy.checkCommand(command, deps.mode);
  return (
    checkPermission(deps.mode, "bash", command) === "ask" &&
    verdict.decision !== "forbidden" &&
    !verdict.requiresApproval
  );
}

/**
 * bash 统一门控（DDD16 接入，独立可测）：
 *  1. L1 检查——forbidden 一律拒（任何模式，严禁层）；
 *  2. 权限矩阵——checkPermission(mode, "bash", command)（plan=deny；
 *     confirm=ask；auto=完整已知只读命令 allow、其余 ask；full=allow）；
 *     显式策略 prompt/不可解析继续要求审批，不能被矩阵 allow 覆盖。
 *  3. ask 时走命令键审批（会话内免重复问）。
 * 返回 undefined=放行（进 L3 沙箱执行）；字符串=给模型的拒绝说明。
 */
export async function checkBashCommandPolicy(
  command: string,
  deps: BashPolicyDeps,
): Promise<string | undefined> {
  const verdict = deps.policy.checkCommand(command, deps.mode);
  if (verdict.decision === "forbidden") {
    return `命令被安全策略拒绝：${verdict.reason}。请换用更窄、更明确的命令，不要尝试绕过。`;
  }
  const check = checkPermission(deps.mode, "bash", command);
  if (check === "deny") {
    return deps.mode === "plan"
      ? "错误：当前处于计划模式（plan），命令执行已禁用。请报告你打算运行什么而不是执行。"
      : "错误：bash 被权限拒绝。";
  }
  const requiresApproval = check === "ask" || verdict.requiresApproval;
  if (requiresApproval && deps.approvalHandler === undefined) {
    return "错误：当前命令需要审批，但没有可用的审批处理者，未执行。";
  }
  if (requiresApproval && deps.approvalHandler !== undefined) {
    const sessionKey = `bash:${command}`;
    if (!deps.sessionApproved.has(sessionKey)) {
      const decision = await deps.approvalHandler({
        approvalId: `approval-${Math.random().toString(36).slice(2, 10)}`,
        tool: "bash",
        path: command,
      });
      if (decision === "denied") {
        return "操作被用户拒绝（Denied）。请调整你的方法——不要原样重试或尝试绕过此拒绝。";
      }
      if (decision === "abort") {
        throw new Error("审批已中止（Abort，来源未确认）");
      }
      if (decision === "approved_for_session") {
        deps.sessionApproved.add(sessionKey);
      }
    }
  }
  return undefined;
}

/** Same existing user rule source; shared by the original Worker tools and host hunt checks. */
export async function loadWorkerPolicyManager(): Promise<ExecPolicyManager> {
  const manager = new ExecPolicyManager();
  const { homedir } = await import("node:os");
  const root = resolve(process.env["CODANT_DATA_DIR"] ?? join(homedir(), ".codant"));
  await manager.loadRules(join(root, "execpolicy.rules"));
  return manager;
}
