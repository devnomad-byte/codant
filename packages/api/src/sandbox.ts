import { dataRoot } from "@codant/core/platform";
import { SandboxRuntime, setupWindowsSandbox } from "@codant/core/sandbox";
import { requestSandboxQuery as requestOnline } from "./task-query-client.js";
import { SandboxDiagnostics } from "./sandbox-diagnostics.js";
import { sandboxMethods } from "./sandbox-client.js";
import type { SandboxQueryMethod, SandboxQueryResult } from "./sandbox-client.js";
import type { SandboxSetupResult } from "./sandbox-protocol.js";
export { createSandboxClient } from "./sandbox-client.js";
export type { SandboxClient, SandboxClientConnection } from "./sandbox-client.js";
export { sandboxStatusParamsSchema, sandboxResourcesParamsSchema } from "./sandbox-protocol.js";
export type {
  SandboxStatusParams,
  SandboxStatusResponse,
  SandboxResourcesParams,
  SandboxResourcesResponse,
  SandboxResource,
  SandboxSetupResult,
} from "./sandbox-protocol.js";

declare const __CODANT_STANDALONE__: boolean;

const codeRegistrationReasons = {
  unavailable: "当前程序缺少固定运行时登记信息。",
  "preflight-failed": "无法核对当前程序或原生助手。",
  "spawn-failed": "Windows 未能启动原生登记助手。",
  "protocol-failed": "原生登记助手的响应未通过核验。",
  "observation-timeout": "等待原生登记助手就绪超时。",
  native_execution_failed: "Windows 原生登记助手报告准备失败。",
  cancelled: "当前版本的运行时准备已取消。",
} as const;

export class SandboxDiagnosticCloseError extends AggregateError {
  constructor(
    errors: unknown[],
    readonly confirmClose: () => Promise<void>,
  ) {
    super(errors, "原沙箱诊断文件关闭未确认；保留同一读者。");
  }
}
export async function requestSandboxQuery<M extends SandboxQueryMethod>(
  method: M,
  params: unknown,
  options: { offline?: boolean; dataDirectory?: string } = {},
): Promise<SandboxQueryResult<M>> {
  if (!options.offline) return requestOnline(method, params, options.dataDirectory);
  const diagnostics = new SandboxDiagnostics(dataRoot(options.dataDirectory), "offline");
  let failure: unknown;
  try {
    const result =
      method === "sandbox/status"
        ? await diagnostics.status(sandboxMethods["sandbox/status"][0].parse(params))
        : await diagnostics.resources(sandboxMethods["sandbox/resources"][0].parse(params));
    return sandboxMethods[method][1].parse(result) as SandboxQueryResult<M>;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await diagnostics.drain();
    } catch (error) {
      throw new SandboxDiagnosticCloseError(
        failure === undefined ? [error] : [failure, error],
        () => diagnostics.drain(),
      );
    }
  }
}
/** Explicit local CLI operation only. Never registered as an RPC or model tool. */
export async function setupSandbox(
  options: { dataDirectory?: string; signal?: AbortSignal; onCodeRegistration?: () => void } = {},
): Promise<SandboxSetupResult> {
  const signal = options.signal ?? new AbortController().signal;
  if (signal.aborted) return { state: "failed", message: "已取消，未开始沙箱准备。" };
  const root = dataRoot(options.dataDirectory);
  const system = await setupWindowsSandbox(root);
  const cancelled = "原沙箱系统配置已确认，当前版本的运行时准备已取消。";
  if (system.state === "completed" && signal.aborted)
    return { state: "failed", message: cancelled };
  if (
    system.state !== "completed" ||
    process.platform !== "win32" ||
    typeof __CODANT_STANDALONE__ === "undefined" ||
    !__CODANT_STANDALONE__
  )
    return system;

  options.onCodeRegistration?.();
  const runtime = new SandboxRuntime({
    dataDirectory: root,
    assertCurrent: () => signal.throwIfAborted(),
  });
  let result: Awaited<ReturnType<SandboxRuntime["recoverWindowsCodeRegistrationResult"]>> = {
    state: "failed",
    reason: "preflight-failed",
  };
  try {
    result = await runtime.recoverWindowsCodeRegistrationResult(signal);
  } catch {
    // The original runtime still owns its native process and close receipts.
  }
  try {
    await runtime.drain();
  } catch {
    return {
      state: "unknown",
      message:
        "原沙箱系统配置已确认，当前版本的运行时准备尚未确认关闭，请勿重复启动。 [checker-code/close-unconfirmed]",
    };
  }
  if (result.state === "ready" && !signal.aborted) return system;
  const reason = signal.aborted || result.state === "ready" ? "cancelled" : result.reason;
  const detail =
    !signal.aborted && result.state === "failed" && result.diagnostic !== undefined
      ? ` [checker-code-detail/${result.diagnostic}]`
      : "";
  return {
    state: "failed",
    message: `原沙箱系统配置已确认，${codeRegistrationReasons[reason]} [checker-code/${reason}]${detail}`,
  };
}
