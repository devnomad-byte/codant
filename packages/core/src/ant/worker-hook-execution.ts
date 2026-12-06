import type { HookCommandExecutor, HookCommandResult } from "../hooks.js";
import { executeHookAction } from "./hook-action.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { WorkerCaste } from "./worker-role.js";
import type { PermissionMode } from "./permission.js";
import { sessionInitialization } from "./session-init-owner.js";

export type WorkerHookInput = [
  entry: Parameters<HookCommandExecutor>[0],
  payload: Parameters<HookCommandExecutor>[1],
  taskId: string,
  generation: number,
  mode: PermissionMode,
  options: Parameters<HookCommandExecutor>[2],
];

export function executeWorkerHook(
  deps: Parameters<typeof executeHookAction>[0] & {
    readonly caste: WorkerCaste;
    readonly getExecution?: () => ExecutionLease | undefined;
    readonly assertCurrent?: () => void;
  },
  entry: Parameters<HookCommandExecutor>[0],
  payload: Parameters<HookCommandExecutor>[1],
  taskId: string,
  generation: number,
  mode: PermissionMode,
  options: Parameters<HookCommandExecutor>[2],
): Promise<HookCommandResult> {
  deps.assertCurrent?.();
  const init = sessionInitialization(deps.getExecution?.());
  if (init !== undefined) init.assertInvocation(taskId, generation, deps.workspaceRoot);
  // No existing external command hook can enforce the original create-only capability.
  if (deps.caste === "scout" || init !== undefined)
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr:
        init === undefined
          ? "侦察蚁只读执行面禁止命令 hook，未执行。"
          : "初始化命令 hook 缺同 AGENTS.md 排他创建约束，未执行。",
      timedOut: false,
      outcome: "failed",
    });
  return executeHookAction(deps, taskId, generation, mode, entry, payload, options);
}
