import type { ToolResult } from "./tools.js";
import type { SandboxManager } from "../sandbox/manager.js";
import {
  combineOutput,
  SANDBOX_MAX_OUTPUT_BYTES,
  type SandboxedExecResult,
} from "../sandbox/execute.js";
import type { SandboxMode } from "../sandbox/linux-sandbox.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import { isSafeCommand as classifySafeCommand } from "./safe-command.js";

export function isSafeCommand(command: string): boolean {
  return classifySafeCommand(command);
}

/** OS sandbox options; a missing sandbox always fails closed. */
export interface BashToolOptions {
  sandbox?: SandboxManager;
  sandboxMode?: SandboxMode;
  network?: NetworkAccess;
  proxyEnv?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  beforeSpawn?: () => void;
}

interface BashToolResult extends ToolResult {
  outcome: SandboxedExecResult["outcome"];
  process?: Pick<SandboxedExecResult, "exitCode" | "timedOut" | "denied" | "assemblyFailure">;
}

/** The actual bash adapter preserves the executor's result and execution boundary. */
export async function executeBash(
  args: unknown,
  workspaceRoot: string,
  options?: BashToolOptions,
): Promise<BashToolResult> {
  options?.signal?.throwIfAborted();
  const parsed: unknown = typeof args === "string" ? safeParse(args) : args;
  const command =
    parsed !== null &&
    typeof parsed === "object" &&
    "command" in parsed &&
    typeof parsed.command === "string"
      ? parsed.command
      : undefined;
  if (command === undefined || command.trim().length === 0) {
    return { output: "错误：bash 需要 command 参数", isError: true, outcome: "failed" };
  }
  if (options?.sandbox === undefined) {
    return { output: "错误：缺少 OS 沙箱，命令未执行。", isError: true, outcome: "failed" };
  }
  const result = await options.sandbox.execute(command, {
    mode: options.sandboxMode ?? "workspace-write",
    cwd: workspaceRoot,
    ...(options.network === undefined ? {} : { network: options.network.binding }),
    ...(options.proxyEnv !== undefined ? { proxyEnv: options.proxyEnv } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.beforeSpawn !== undefined ? { beforeSpawn: options.beforeSpawn } : {}),
  });
  const deniedHint = result.denied ? "\n[沙箱] 写权限被限制在 workspace 与私有临时目录内。" : "";
  return {
    output: combineOutput(`${result.output}${deniedHint}`, "", SANDBOX_MAX_OUTPUT_BYTES),
    isError: result.isError,
    outcome: result.outcome,
    process: {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      denied: result.denied,
      assemblyFailure: result.assemblyFailure,
    },
  };
}

export { executeWebFetch, webFetchTarget } from "./web-fetch.js";

function safeParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
