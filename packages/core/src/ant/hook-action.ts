import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ActionPermit, ActionReceipt } from "../bus/action-commands.js";
import { BusStorageError } from "../bus/command-draft.js";
import { BusError } from "../bus/signals.js";
import type { HookCommandExecutor, HookCommandResult } from "../hooks.js";
import type { ExecPolicyManager } from "../sandbox/policy-manager.js";

import { commandScopeLocality } from "./command-action.js";
import type { CommandActionDeps } from "./command-action.js";
import { checkPermission, constrainPermissionMode, type PermissionMode } from "./permission.js";

const rejected = (stderr: string): HookCommandResult => ({
  code: null,
  stdout: "",
  stderr,
  timedOut: false,
  outcome: "failed",
});

/** Hook commands share execution policy, durable authorization and actual sandbox receipts. */
export async function executeHookAction(
  deps: CommandActionDeps,
  taskId: string,
  generation: number,
  mode: PermissionMode,
  ...[entry, payload, options]: Parameters<HookCommandExecutor>
): Promise<HookCommandResult> {
  let actionAttempted = false;
  try {
    const execution = deps.getExecution?.(),
      getExecutionMode = deps.getExecutionPermissionMode;
    if (execution === undefined || getExecutionMode === undefined)
      return rejected("hook 缺少原任务执行权，命令未派发");
    const activity = deps.authority.beginToolActivity(taskId, generation);
    const command = typeof entry.command === "string" ? entry.command : [...entry.command];
    const tokens = typeof command === "string" ? [command] : command;
    if (!tokens[0] || tokens.some((item) => typeof item !== "string" || item.includes("\0")))
      return rejected("hook 命令参数无效");
    const declared = deps.authority.declarationGate(deps.workspaceRoot, [], true);
    if (declared !== undefined) return rejected(declared);
    const root = resolve(deps.workspaceRoot),
      physical = realpathSync(root);
    if (resolve(payload.cwd) !== root) return rejected("hook 工作区与执行所有者不一致");
    const stdin = JSON.stringify(payload),
      event = payload.hook_event_name,
      sessionId = payload.session_id;
    if (Buffer.byteLength(stdin, "utf8") > 65536 || sessionId.length > 256)
      return rejected("hook 输入超过执行上限");
    const timeoutMs = options.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000)
      return rejected("hook 超时参数无效");
    const proxyEnv =
      deps.proxyEnv === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(deps.proxyEnv).filter(([key]) =>
              /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key),
            ),
          );
    const signal = AbortSignal.any([options.signal, ...(deps.signal ? [deps.signal] : [])]);
    const network = deps.network;
    const assertCurrent = (): void => {
      signal.throwIfAborted();
      if (deps.getExecution?.() !== execution) throw new Error("原 hook 执行者已变化，未继续执行");
      execution.assertFor(deps.bus, taskId, deps.id, generation);
      deps.bus.assertExecution(taskId, deps.id, generation);
      network?.assertCurrent();
    };
    const currentMode = (): PermissionMode => {
      assertCurrent();
      return constrainPermissionMode(mode, getExecutionMode(execution));
    };
    if (
      checkPermission(currentMode(), "bash", typeof command === "string" ? command : undefined) ===
      "deny"
    )
      return rejected("当前权限模式禁止执行 hook 命令");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          "hook",
          command,
          stdin,
          root,
          physical,
          timeoutMs,
          proxyEnv,
          network?.ownerId,
          network?.policyId,
        ]),
      )
      .digest("hex");
    const identity = { actionId: randomUUID(), agentId: deps.id, generation, fingerprint };
    let policy: ExecPolicyManager;
    try {
      policy = await deps.bashPolicy();
    } catch (cause) {
      if (cause instanceof BusStorageError) throw cause;
      return {
        ...rejected("hook 执行规则准备失败，命令未派发"),
        preparationFailure: { cause },
      };
    }
    assertCurrent();
    const decisionMode = currentMode();
    const permission = checkPermission(
      decisionMode,
      "bash",
      typeof command === "string" ? command : undefined,
    );
    if (permission === "deny") return rejected("当前权限模式禁止执行 hook 命令");
    const verdict =
      typeof command === "string"
        ? policy.checkCommand(command, decisionMode)
        : policy.checkArgv(command, decisionMode);
    if (verdict.decision === "forbidden") return rejected(`hook 被安全策略拒绝：${verdict.reason}`);
    let permit: ActionPermit = { kind: "policy" },
      grantId: string | undefined;
    if (permission === "ask" || verdict.requiresApproval) {
      if (!deps.approvalHandler) {
        deps.authority.recordApprovalDenied();
        return rejected("hook 需要审批，当前没有审批处理者");
      }
      const approvalId = randomUUID(),
        previous = deps.grants.get(fingerprint);
      assertCurrent();
      const decision = await deps.approvalHandler({
        approvalId,
        tool: `hook:${event}`,
        path: typeof command === "string" ? command : JSON.stringify(command),
        execution: { ...identity, taskId, signal, ...(previous ? { grantId: previous } : {}) },
      });
      assertCurrent();
      if (decision !== "approved" && decision !== "approved_for_session")
        return rejected("hook 审批未通过，命令未执行");
      permit = { kind: "approval", approvalId };
      if (decision === "approved_for_session") grantId = previous ?? approvalId;
    }
    const authorizationFailure = (): string | undefined => {
      const effective = currentMode();
      const policyDecision =
        typeof command === "string"
          ? policy.checkCommand(command, effective)
          : policy.checkArgv(command, effective);
      if (policyDecision.decision === "forbidden")
        return `hook 被安全策略拒绝：${policyDecision.reason}`;
      const current = checkPermission(
        effective,
        "bash",
        typeof command === "string" ? command : undefined,
      );
      if (current === "deny") return "当前权限模式禁止执行 hook 命令，未派发";
      if ((current === "ask" || policyDecision.requiresApproval) && permit.kind !== "approval")
        return "当前权限模式需要重新审批 hook 命令，未派发";
      return undefined;
    };
    const denied = authorizationFailure();
    if (denied !== undefined) return rejected(denied);
    actionAttempted = true;
    try {
      deps.bus.beginAction(
        taskId,
        { ...identity, kind: "hook", resources: [{ kind: "global" }] },
        permit,
      );
    } catch (error) {
      if (error instanceof BusError) return rejected("hook动作受理被拒绝，命令未派发");
      throw error;
    }
    if (grantId) deps.grants.set(fingerprint, grantId);
    let entered = false,
      guardFailed = false;
    let result: HookCommandResult;
    let process: ActionReceipt["process"];
    try {
      let locality: "workspace" | "global" = "global";
      const beforeSpawn = (): void => {
        try {
          signal.throwIfAborted();
          deps.bus.assertAction(taskId, identity);
          network?.assertCurrent();
          const denied = authorizationFailure();
          if (denied !== undefined) throw new Error(denied);
          if (realpathSync(root) !== physical || (sandbox && sandbox.workspaceRoot !== physical))
            throw new Error("hook 工作区在执行前变化，命令未派发");
          if (
            locality === "workspace" &&
            (sandbox === undefined || commandScopeLocality(sandbox, physical, mode) !== "workspace")
          )
            throw new Error("原已确认hook沙箱执行器在派发前变化，未执行命令");
          const scoped = deps.authority.scopeGate(taskId, generation, root, [], true, locality);
          if (scoped !== undefined) throw new Error(scoped);
        } catch (error) {
          guardFailed = true;
          throw error;
        }
      };
      signal.throwIfAborted();
      deps.bus.assertAction(taskId, identity);
      network?.assertCurrent();
      if (realpathSync(root) !== physical) throw new Error("原hook现场在沙箱初始化前变化");
      const sandbox = deps.sandbox();
      locality = commandScopeLocality(sandbox, physical, mode);
      await deps.authority.prepareScope(taskId, generation, locality);
      beforeSpawn();
      entered = true;
      const receipt = await sandbox.execute(command, {
        mode: "workspace-write",
        cwd: root,
        signal,
        executionOwner: { taskId, agentId: deps.id, generation, assertCurrent },
        beforeSpawn: () => {
          beforeSpawn();
          deps.authority.recordEffect(taskId, generation, "hook", identity.actionId, activity);
        },
        timeoutMs,
        maxOutputBytes: 65536,
        hookInput: { stdin, event, sessionId },
        ...(proxyEnv === undefined ? {} : { proxyEnv }),
        ...(network === undefined ? {} : { network: network.binding }),
      });
      result = {
        code: receipt.exitCode,
        stdout: receipt.stdout,
        stderr: receipt.stderr,
        timedOut: receipt.timedOut,
        outcome: receipt.outcome,
        ...(receipt.windowsFailure === undefined ? {} : { windowsFailure: receipt.windowsFailure }),
      };
      process = {
        exitCode: receipt.exitCode,
        timedOut: receipt.timedOut,
        denied: receipt.denied,
        assemblyFailure: receipt.assemblyFailure,
      };
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      result = {
        ...rejected(error instanceof Error ? error.message : String(error)),
        outcome: entered && !guardFailed ? "unknown" : "failed",
      };
    }
    deps.authority.recordEffectOutcome(identity.actionId, result.outcome);
    deps.bus.settleAction(taskId, {
      ...identity,
      outcome: result.outcome,
      ...(process === undefined ? {} : { process }),
      ...(result.outcome === "unknown"
        ? { message: "Hook result unknown; global isolation retained" }
        : {}),
    });
    return result;
  } catch (cause) {
    if (actionAttempted || cause instanceof BusStorageError) throw cause;
    return {
      ...rejected("hook 执行准备失败，命令未派发"),
      preparationFailure: { cause },
    };
  } finally {
    deps.authority.invalidateScope();
  }
}
