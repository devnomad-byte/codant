import type { WindowsGitReadScope } from "./windows-git-read-scope.js";
/**
 * 沙箱执行统一入口（DDD16 V1）：平台分派 + 输出截断 + 超时击杀 +
 * denied 检测。L1（execpolicy）与 L2（审批）已在上游完成——本层只做
 * L3 强制。fail-closed 红线：平台沙箱不可用→返回 unavailable 错误，
 * 绝不降级为无沙箱执行。
 */
import { StringDecoder } from "node:string_decoder";
import { SandboxProcessOwner } from "./sandbox-process-owner.js";

import type { SandboxMode } from "./linux-sandbox.js";
import { resolvePlatformArgv } from "./platform-launch.js";
export { resolvePlatformArgv } from "./platform-launch.js";
import type { SandboxNetworkBinding } from "./sandbox-network.js";
import { runSandboxExecution } from "./sandbox-execution.js";
import type { SandboxRuntimeExecution } from "./sandbox-runtime.js";
import type { SandboxMetadataLayout, SandboxExecutionScope } from "./metadata-layout.js";
import { LinuxNativeCloseError } from "./linux-network-artifact.js";
import { LinuxReadScope } from "./linux-read-scope.js";
import { MacosReadScope } from "./macos-read-scope.js";
import type { WindowsNativeFailureFact } from "./windows-native-failure.js";

export const SANDBOX_TIMEOUT_MS = 30_000;
export const SANDBOX_MAX_OUTPUT_BYTES = 64 * 1024;

/** 平台不可用原因（fail-closed 报告给上层与用户）。 */
export type SandboxUnavailableReason =
  | "not-win32-runner"
  | "network-isolation-unavailable"
  | "metadata-isolation-unavailable"
  | "bwrap-missing"
  | "wsl1"
  | "seatbelt-missing"
  | "unknown-platform";

/** 平台 argv 解析结果：就绪 或 不可用（含原因）。 */
export type PlatformArgv =
  | {
      kind: "ready";
      file: string;
      args: string[];
      native?: "linux" | "win32" | "windows-git" | "macos-git" | "macos-tree";
      layout?: SandboxMetadataLayout;
    }
  | {
      kind: "unavailable";
      reason: SandboxUnavailableReason;
      detail: string;
      unconfirmedResource?: true;
    };

export interface SandboxedExecOptions {
  readScope?: LinuxReadScope | MacosReadScope | WindowsGitReadScope;
  resource?: SandboxRuntimeExecution;
  layout?: SandboxMetadataLayout;
  executionScope?: SandboxExecutionScope;
  identity?: { taskId: string; agentId: string; generation: number };
  networkIdentity?: { ownerId: string; policyId: string };
  /** shell 命令行（已过 L1/L2）。 */
  command: string | readonly string[];
  /** 规范 workspace 根（win32 SID 派生与 runner --workspace）。 */
  workspaceRoot: string;
  mode: SandboxMode;
  /** temp 根（win32 runner 自建私有子目录；其余平台忽略）。 */
  tempRoot: string;
  /** Internal: Manager-owned per-execution directory for macOS workspace-write. */
  tempDir?: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** 平台覆盖（测试注入）。 */
  platform?: NodeJS.Platform;
  /** 是否已有可用 bwrap/沙箱（测试注入覆盖探测）。 */
  bwrapPath?: string;
  runnerEntry?: string;
  /** Legacy proxy parameters alone cannot grant an OS network capability. */
  proxyEnv?: Readonly<Record<string, string>>;
  /** Only the trusted runtime can issue this original policy/owner binding. */
  network?: SandboxNetworkBinding;
  signal?: AbortSignal;
  /** Synchronous owner check immediately before process creation. */
  beforeSpawn?: () => void;
  /** Fixed hook metadata is independent from network authorization. */
  hookInput?: { stdin: string; event: string; sessionId: string };
  /** Host-only original Unix Git bytes; authorized by the actual read Scope. */
  gitReadInput?: Buffer;
  /** Optional fixed-check owner; ordinary consumers retain the existing executor defaults. */
  ownedProcess?: SandboxProcessOwner;
}

export interface SandboxedExecResult {
  /** 组合输出（stdout + [stderr] 段，截断至 maxOutputBytes）。 */
  output: string;
  stdout: string;
  stderr: string;
  isError: boolean;
  timedOut: boolean;
  /** 沙箱写拒绝被检出（EPERM/EACCES/Access denied）。 */
  denied: boolean;
  /** 沙箱装配失败签名命中（runner 127 + 签名）。 */
  assemblyFailure: boolean;
  exitCode: number | null;
  unavailableReason?: SandboxUnavailableReason;
  /** Original validated Windows command broker diagnostic for internal consumers. */
  windowsFailure?: WindowsNativeFailureFact;
  /** Unknown results must retain the caller's durable resource isolation. */
  outcome: "succeeded" | "failed" | "unknown";
}

const DENIED_PATTERNS: readonly RegExp[] = [
  /EACCES/u,
  /EPERM/u,
  /Access is denied/iu,
  /操作被拒绝|拒绝访问|不允许访问/u,
  /Operation not permitted/iu,
];

/** 检出沙箱写拒绝（stderr 命中且非零退出）。 */
export function detectDenial(exitCode: number | null, stderr: string): boolean {
  if (exitCode === 0) return false;
  return DENIED_PATTERNS.some((pattern) => pattern.test(stderr));
}

/** 组合并截断输出（对齐 DDD07 bash 工具的格式）。 */
export function combineOutput(
  stdout: string,
  stderr: string,
  maxBytes: number,
  truncated = false,
): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("Invalid sandbox output byte budget");
  const parts = [stdout, stderr.length > 0 ? `[stderr]\n${stderr}` : ""].filter(
    (part) => part.length > 0,
  );
  const joined = parts.join("\n");
  const bytes = Buffer.from(joined, "utf8");
  if (!truncated && bytes.length <= maxBytes) return joined;
  const marker = `\n[已截断至 ${maxBytes} 字节]`;
  const suffix = Buffer.byteLength(marker, "utf8") <= maxBytes ? marker : maxBytes >= 3 ? "…" : "";
  return (
    new StringDecoder("utf8").write(
      bytes.subarray(0, maxBytes - Buffer.byteLength(suffix, "utf8")),
    ) + suffix
  );
}

/**
 * 在 OS 沙箱内执行 shell 命令。超时击杀外层进程（win32=runner，
 * kill-on-close Job 连坐受限子进程；linux=bwrap，--die-with-parent
 * 连坐；darwin=sandbox-exec）。不可用即 fail-closed 返回错误结果。
 */
export async function executeSandboxed(
  options: SandboxedExecOptions,
): Promise<SandboxedExecResult> {
  if (options.ownedProcess !== undefined) {
    if (!(options.ownedProcess instanceof SandboxProcessOwner))
      throw new Error("Invalid original process owner");
    options.ownedProcess.assertAvailable();
  }
  options.signal?.throwIfAborted();
  const command =
    typeof options.command === "string" ? options.command : Object.freeze([...options.command]);
  const tokens = typeof command === "string" ? [command] : command;
  if (!tokens[0] || tokens.some((token) => typeof token !== "string" || token.includes("\0")))
    throw new Error("Invalid sandbox command arguments");
  const hookInput = options.hookInput === undefined ? undefined : { ...options.hookInput };
  if (
    hookInput &&
    (typeof hookInput.stdin !== "string" ||
      hookInput.stdin.includes("\0") ||
      Buffer.byteLength(hookInput.stdin) > 65536 ||
      typeof hookInput.event !== "string" ||
      hookInput.event.length > 128 ||
      hookInput.event.includes("\0") ||
      typeof hookInput.sessionId !== "string" ||
      hookInput.sessionId.length > 256 ||
      hookInput.sessionId.includes("\0"))
  )
    throw new Error("Invalid hook input");
  let gitReadInput: Buffer | undefined;
  if (options.gitReadInput !== undefined) {
    const platform = options.platform ?? process.platform;
    if (
      !Buffer.isBuffer(options.gitReadInput) ||
      options.gitReadInput.length > 32 * 1024 * 1024 ||
      options.mode !== "read-only" ||
      !(
        (platform === "linux" && options.readScope instanceof LinuxReadScope) ||
        (platform === "darwin" && options.readScope instanceof MacosReadScope)
      ) ||
      !(options.ownedProcess instanceof SandboxProcessOwner) ||
      typeof command === "string" ||
      options.network !== undefined ||
      options.proxyEnv !== undefined ||
      hookInput !== undefined
    )
      throw new Error("Invalid original Unix Git input capability");
    gitReadInput = Buffer.from(options.gitReadInput);
  }
  const max = options.maxOutputBytes ?? SANDBOX_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError("Invalid output byte budget");
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
  )
    throw new RangeError("Invalid sandbox timeout");
  // Managers retain standalone and daemon resources alike, including unknown closures.
  const resource = options.resource;
  if (!resource)
    throw new Error("Sandbox execution requires its original Manager runtime resource");
  options = {
    ...options,
    command,
    tempDir: resource.directory,
    ...(hookInput ? { hookInput } : {}),
    ...(gitReadInput === undefined ? {} : { gitReadInput }),
  };
  let resolved: PlatformArgv;
  try {
    resolved = resolvePlatformArgv(options);
  } catch (cause) {
    options.ownedProcess?.notStarted(cause);
    resource.bind({
      stop() {},
      async drain() {
        if (cause instanceof LinuxNativeCloseError) cause.confirmClose();
      },
    });
    try {
      await resource.drain();
    } catch {
      resource.retain("close_failed");
    }
    throw cause;
  }
  if (resolved.kind === "unavailable") {
    options.ownedProcess?.notStarted(new Error(resolved.detail));
    resource.bind({ stop() {}, async drain() {} });
    await resource.drain();
    return {
      output: combineOutput(`沙箱不可用（命令未执行）：${resolved.detail}`, "", max),
      stdout: "",
      stderr: resolved.detail,
      isError: true,
      timedOut: false,
      denied: false,
      assemblyFailure: false,
      exitCode: null,
      unavailableReason: resolved.reason,
      outcome: resolved.unconfirmedResource ? "unknown" : "failed",
    };
  }
  return runSandboxExecution(options, resource, resolved);
}
