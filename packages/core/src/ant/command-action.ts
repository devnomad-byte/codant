import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { PheromoneBus } from "../bus/bus.js";
import type { ActionPermit, ActionReceipt } from "../bus/action-commands.js";
import { BusStorageError } from "../bus/command-draft.js";
import { SandboxManager } from "../sandbox/manager.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import type { ExecPolicyManager } from "../sandbox/policy-manager.js";
import { commandRuleScopeSchema, type CommandRuleMatch } from "../sandbox/command-rule-schema.js";
import { executeBash } from "./exec-tools.js";
import { checkPermission, constrainPermissionMode, type PermissionMode } from "./permission.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { ApprovalHandler } from "./worker.js";
import { canRememberBashCommand, checkBashCommandPolicy } from "./worker-policy.js";
import type { ApprovalDecision, CommandRuleCandidate, CommandRuleReader } from "./worker-types.js";
import type { WorkerWriteAuthority } from "./worker-write-authority.js";
import type { ToolResult } from "./tools.js";

export interface CommandActionDeps {
  bus: PheromoneBus;
  id: string;
  workspaceRoot: string;
  signal: AbortSignal | undefined;
  approvalHandler: ApprovalHandler | undefined;
  authority: WorkerWriteAuthority;
  activity?: number;
  bashPolicy: () => Promise<ExecPolicyManager>;
  sandbox: () => SandboxManager;
  proxyEnv: Readonly<Record<string, string>> | undefined;
  readonly network?: NetworkAccess;
  readonly getExecution?: () => ExecutionLease | undefined;
  readonly getExecutionPermissionMode?: (execution: ExecutionLease) => PermissionMode;
  grants: Map<string, string>;
  readonly commandRules?: CommandRuleReader;
}

/** Only the original sandbox class with its fixed fail-closed executor can qualify a workspace. */
export function commandScopeLocality(
  sandbox: SandboxManager,
  physical: string,
  mode: PermissionMode,
): "workspace" | "global" {
  return mode !== "full" &&
    sandbox instanceof SandboxManager &&
    sandbox.execute === SandboxManager.prototype.execute &&
    sandbox.availability === SandboxManager.prototype.availability &&
    sandbox.workspaceRoot === physical &&
    sandbox.availability().available
    ? "workspace"
    : "global";
}

/** The actual Worker bash consumer owns durable authorization, dispatch and outcome. */
export async function executeCommandActionResult(
  deps: CommandActionDeps,
  args: string,
  taskId: string,
  generation: number,
  mode: PermissionMode,
  capture?: (result: ToolResult) => void,
): Promise<ToolResult> {
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      return { output: "错误：bash 参数不是合法 JSON。", isError: true };
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      !("command" in parsed) ||
      typeof parsed.command !== "string" ||
      parsed.command.trim().length === 0
    )
      return { output: "错误：bash 需要 command 参数", isError: true };
    const command = parsed.command,
      execution = deps.getExecution?.(),
      getExecutionMode = deps.getExecutionPermissionMode;
    if (execution === undefined || getExecutionMode === undefined)
      return { output: "命令缺少原任务执行权，未执行。", isError: true };
    const currentMode = (): PermissionMode => {
      if (deps.getExecution?.() !== execution) throw new Error("原命令执行者已变化，未继续执行");
      execution.assertFor(deps.bus, taskId, deps.id, generation);
      return constrainPermissionMode(mode, getExecutionMode(execution));
    };
    currentMode();
    const fenced = deps.authority.fence(taskId, generation);
    if (fenced !== undefined) return { output: fenced, isError: true };
    const network = deps.network;
    const assertCurrent = (): void => {
      deps.signal?.throwIfAborted();
      deps.bus.assertExecution(taskId, deps.id, generation);
      network?.assertCurrent();
    };
    assertCurrent();
    const declared = deps.authority.declarationGate(deps.workspaceRoot, [], true);
    if (declared !== undefined) return { output: declared, isError: true };
    const root = resolve(deps.workspaceRoot),
      physical = realpathSync(root);
    const key = JSON.stringify([
      "bash",
      root,
      physical,
      command,
      network?.ownerId,
      network?.policyId,
    ]);
    const identity = {
      actionId: randomUUID(),
      agentId: deps.id,
      generation,
      fingerprint: createHash("sha256").update(key).digest("hex"),
    };
    const policy = await deps.bashPolicy();
    assertCurrent();
    const decisionMode = currentMode();
    const parsedScope = commandRuleScopeSchema.safeParse({
      command,
      workspaceRoot: root,
      physicalWorkspaceRoot: physical,
      cwd: root,
    });
    const scope = parsedScope.success ? Object.freeze(parsedScope.data) : undefined;
    const rules = deps.commandRules;
    const eligible = (): boolean =>
      scope !== undefined && canRememberBashCommand(command, { mode: currentMode(), policy });
    const assertRuleScene = (): void => {
      assertCurrent();
      if (!eligible() || realpathSync(root) !== physical)
        throw new Error("原命令规则场景或策略已变化，未保存或派发命令");
    };
    let commandRule: Readonly<CommandRuleMatch> | undefined;
    if (rules !== undefined && scope !== undefined && eligible()) {
      assertRuleScene();
      const found = rules.find(scope);
      if (found !== undefined) {
        rules.assertActive(found.ruleId, found.revision, scope);
        commandRule = Object.freeze({ ruleId: found.ruleId, revision: found.revision });
      }
    }
    let permit: ActionPermit = { kind: "policy" },
      grantId: string | undefined;
    const handler: ApprovalHandler | undefined =
      deps.approvalHandler === undefined
        ? undefined
        : async (request) => {
            const approvalId = randomUUID(),
              previous = deps.grants.get(key);
            assertCurrent();
            let pending = true;
            const assertCandidate = (): void => {
              if (!pending) throw new Error("原持久规则审批已结束，未采用迟到确认");
              assertRuleScene();
            };
            const candidate: CommandRuleCandidate | undefined =
              rules !== undefined && scope !== undefined && eligible()
                ? Object.freeze({
                    ...identity,
                    taskId,
                    candidateId: randomUUID(),
                    scope,
                    assertCurrent: assertCandidate,
                    onSaved: (saved: CommandRuleMatch): void => {
                      assertCandidate();
                      rules.assertActive(saved.ruleId, saved.revision, scope);
                      if (
                        commandRule !== undefined &&
                        (commandRule.ruleId !== saved.ruleId ||
                          commandRule.revision !== saved.revision)
                      )
                        throw new Error("原审批不能更换已保存规则的来源");
                      commandRule = Object.freeze({
                        ruleId: saved.ruleId,
                        revision: saved.revision,
                      });
                    },
                  })
                : undefined;
            let decision: ApprovalDecision | undefined;
            try {
              decision = await deps.approvalHandler?.({
                ...request,
                approvalId,
                ...(candidate === undefined ? {} : { commandRule: candidate }),
                execution: {
                  ...identity,
                  taskId,
                  ...(deps.signal ? { signal: deps.signal } : {}),
                  ...(previous === undefined ? {} : { grantId: previous }),
                },
              });
            } finally {
              pending = false;
            }
            assertCurrent();
            if (decision === undefined) return "abort";
            if (decision === "approved" || decision === "approved_for_session")
              permit = { kind: "approval", approvalId };
            if (decision === "approved_for_session") grantId = previous ?? approvalId;
            return decision;
          };
    const blocked =
      commandRule !== undefined
        ? undefined
        : await checkBashCommandPolicy(command, {
            mode: decisionMode,
            policy,
            sessionApproved: new Set(),
            ...(handler === undefined ? {} : { approvalHandler: handler }),
          });
    assertCurrent();
    if (blocked !== undefined) return { output: blocked, isError: true };
    const assertCommandRule = (): void => {
      if (commandRule === undefined) return;
      assertRuleScene();
      if (rules === undefined || scope === undefined) throw new Error("原命令规则来源缺失");
      rules.assertActive(commandRule.ruleId, commandRule.revision, scope);
    };
    const authorizationFailure = (): string | undefined => {
      assertCurrent();
      const current = currentMode();
      const verdict = policy.checkCommand(command, current);
      if (verdict.decision === "forbidden") return `命令被安全策略拒绝：${verdict.reason}`;
      const permission = checkPermission(current, "bash", command);
      if (permission === "deny") return "当前权限模式已禁止命令执行，未派发。";
      assertCommandRule();
      if (
        (permission === "ask" || verdict.requiresApproval) &&
        permit.kind !== "approval" &&
        commandRule === undefined
      )
        return "当前权限模式需要重新审批此命令，未派发。";
      return undefined;
    };
    const blockedByMode = authorizationFailure();
    if (blockedByMode !== undefined) return { output: blockedByMode, isError: true };
    const keys = [
      ...new Set([root, physical].map((path) => path.replaceAll(sep, "/").toLowerCase())),
    ];
    deps.bus.beginAction(
      taskId,
      {
        ...identity,
        kind: "bash",
        ...(commandRule === undefined
          ? {}
          : { policySource: { kind: "commandRule" as const, ...commandRule } }),
        resources: keys.map((resource) => ({ kind: "path", key: resource, scope: "tree" })),
      },
      permit,
    );
    if (grantId !== undefined) deps.grants.set(key, grantId);
    let entered = false,
      guardFailed = false;
    let output: string, outcome: "succeeded" | "failed" | "unknown";
    let process: ActionReceipt["process"];
    try {
      let locality: "workspace" | "global" = "global";
      const beforeSpawn = (): void => {
        try {
          deps.signal?.throwIfAborted();
          deps.bus.assertAction(taskId, identity);
          network?.assertCurrent();
          const denied = authorizationFailure();
          if (denied !== undefined) throw new Error(denied);
          if (
            realpathSync(root) !== physical ||
            (sandbox !== undefined && sandbox.workspaceRoot !== physical)
          )
            throw new Error("命令工作区在执行前发生变化，未派发命令");
          if (
            locality === "workspace" &&
            (sandbox === undefined || commandScopeLocality(sandbox, physical, mode) !== "workspace")
          )
            throw new Error("原已确认沙箱执行器在派发前变化，未执行命令");
          const scoped = deps.authority.scopeGate(taskId, generation, root, [], true, locality);
          if (scoped !== undefined) throw new Error(scoped);
        } catch (error) {
          guardFailed = true;
          throw error;
        }
      };
      deps.signal?.throwIfAborted();
      deps.bus.assertAction(taskId, identity);
      network?.assertCurrent();
      if (realpathSync(root) !== physical) throw new Error("原命令现场在沙箱初始化前变化");
      const sandbox = deps.sandbox();
      locality = commandScopeLocality(sandbox, physical, mode);
      await deps.authority.prepareScope(taskId, generation, locality);
      beforeSpawn();
      entered = true;
      const result = await executeBash({ command }, root, {
        sandbox,
        sandboxMode: "workspace-write",
        beforeSpawn: () => {
          beforeSpawn();
          deps.authority.recordEffect(
            taskId,
            generation,
            "command",
            identity.actionId,
            deps.activity,
          );
        },
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...(deps.proxyEnv === undefined ? {} : { proxyEnv: deps.proxyEnv }),
        ...(network === undefined ? {} : { network }),
      });
      output = result.output;
      outcome = result.outcome;
      process = result.process;
    } catch (error) {
      if (error instanceof BusStorageError) throw error;
      outcome = entered && !guardFailed ? "unknown" : "failed";
      output = `命令执行未完成：${error instanceof Error ? error.message : String(error)}`;
    }
    deps.authority.recordEffectOutcome(identity.actionId, outcome);
    const result = {
      output:
        outcome === "unknown"
          ? `命令结果待核查，工作区占用保留；请勿自动重试。\n${output}`
          : output,
      isError: outcome !== "succeeded",
    };
    try {
      capture?.(result);
    } finally {
      deps.bus.settleAction(taskId, {
        ...identity,
        outcome,
        ...(process === undefined ? {} : { process }),
        ...(outcome === "unknown"
          ? { message: "Command result unknown; workspace isolation retained" }
          : {}),
      });
    }
    return result;
  } finally {
    deps.authority.invalidateScope();
  }
}

export async function executeCommandAction(
  ...args: Parameters<typeof executeCommandActionResult>
): Promise<string> {
  return (await executeCommandActionResult(...args)).output;
}
