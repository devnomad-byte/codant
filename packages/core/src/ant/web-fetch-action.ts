/** One URL authorization and dispatch on the original Worker/task/network owners. */
import { resolve } from "node:path";
import type { PheromoneBus } from "../bus/bus.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import { checkPermission, constrainPermissionMode, type PermissionMode } from "./permission.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { ApprovalHandler } from "./worker.js";
import type { ToolResult } from "./tools.js";
import { executeWebFetch, WebFetchPermissionError, webFetchTarget } from "./web-fetch.js";

interface WebFetchActionDeps {
  readonly bus: PheromoneBus;
  readonly id: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal | undefined;
  readonly network?: NetworkAccess;
  readonly approvalHandler: ApprovalHandler | undefined;
  readonly getExecution?: () => ExecutionLease | undefined;
  readonly getExecutionPermissionMode: (execution: ExecutionLease) => PermissionMode;
}
export async function executeWebFetchAction(
  args: unknown,
  mode: PermissionMode,
  taskId: string,
  generation: number,
  deps: WebFetchActionDeps,
  sessionApproved: Set<string>,
  markReadOnly: () => void,
  observe: (result: ToolResult) => Promise<void>,
): Promise<ToolResult> {
  const target = webFetchTarget(args);
  if (target === undefined)
    return { output: "错误：web_fetch 需要有效且不含凭证的 HTTP(S) url 参数。", isError: true };
  const network = deps.network;
  if (network === undefined || network.policy.mode === "off")
    return {
      output:
        "错误：工具网络已关闭或缺少可信出口，GET 未派发；查看 /network 或修改可信配置后重启。",
      isError: true,
    };
  const execution = deps.getExecution?.();
  if (execution === undefined)
    return { output: "联网读取缺少原任务执行权，未派发。", isError: true };
  const assertCurrent = (): void => {
    deps.signal?.throwIfAborted();
    if (deps.getExecution?.() !== execution) throw new Error("原联网执行者已变化");
    execution.assertFor(deps.bus, taskId, deps.id, generation);
    network.assertCurrent();
  };
  assertCurrent();
  const key = JSON.stringify([
    "web_fetch",
    resolve(deps.workspaceRoot),
    target,
    network.ownerId,
    network.policyId,
  ]);
  const permission = () => {
    assertCurrent();
    return checkPermission(
      constrainPermissionMode(mode, deps.getExecutionPermissionMode(execution)),
      "web_fetch",
    );
  };
  let approved = sessionApproved.has(key),
    remember = false;
  const initial = permission();
  if (initial === "deny") return { output: "当前权限模式已禁止联网读取，未派发。", isError: true };
  if (initial === "ask" && !approved) {
    const handler = deps.approvalHandler;
    if (handler === undefined)
      return { output: "错误：当前操作需要审批，但没有可用的审批处理者，未执行。", isError: true };
    const decision = await handler({
      approvalId: `approval-${Math.random().toString(36).slice(2, 10)}`,
      tool: "web_fetch",
      path: target,
      preview: "HTTP GET；本会话批准仅适用于此 URL 和原网络政策，不包含重定向目标。",
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    assertCurrent();
    if (decision === "abort") throw new Error("审批已中止（Abort，来源未确认）");
    if (decision !== "approved" && decision !== "approved_for_session")
      return { output: "操作被用户拒绝（Denied）。请调整方法，不要绕过此拒绝。", isError: true };
    approved = true;
    remember = decision === "approved_for_session";
  }
  const permissionFailure = (): string | undefined => {
    const current = permission();
    if (current === "deny") return "当前权限模式已禁止联网读取，未继续派发。";
    if (current === "ask" && !approved) return "当前权限模式需要重新审批该 URL，未继续派发。";
    return undefined;
  };
  const denied = permissionFailure();
  if (denied !== undefined) return { output: denied, isError: true };
  if (remember) sessionApproved.add(key);
  const beforeDispatch = (): void => {
    const failure = permissionFailure();
    if (failure !== undefined) throw new WebFetchPermissionError(failure);
  };
  markReadOnly();
  const result = await executeWebFetch({ url: target }, deps.signal, {
    network,
    assertCurrent,
    beforeDispatch,
  });
  // The original read owner gets any close capability before storage or late owner assertions.
  await observe(result);
  assertCurrent();
  return { ...result, isError: result.isError ?? false };
}
