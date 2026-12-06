// S 组：execpolicy 规则引擎（纯 TS 零依赖，全平台）
export { check, EMPTY_POLICY, matchesPrefix, mergePolicy, strictest } from "./execpolicy.js";
export type {
  Decision,
  HostExecutable,
  NetworkRule,
  Policy,
  PolicyCheckResult,
  PrefixRule,
} from "./execpolicy.js";
export { ExecPolicyManager, parseRulesDsl } from "./policy-manager.js";
export { BANNED_PREFIXES, isDangerousCommand, isDangerousCommandWindows } from "./dangerous.js";
export {
  hasShellMetacharacters,
  splitSubCommands,
  stripEnvAssignments,
  tokenize,
} from "./parse-command.js";
export type { ParsedCommand } from "./parse-command.js";

// T 组：Windows restricted-token 沙箱（仅 win32 运行时触达，模块可全平台安全 import）
export * as win32Abi from "./win32-abi.js";
export {
  Win32Error,
  win32Ffi,
  isNullPtr,
  isInvalidHandle,
  getTempPath,
  encodePtr,
} from "./win32-ffi.js";
export type { NativePtr, Win32Ffi } from "./win32-ffi.js";
export { quoteArg, buildCommandLine, drainPipe, waitForProcessExit } from "./win32-proc.js";
export {
  openCurrentProcessToken,
  findLogonSid,
  makeWellKnownSid,
  setTokenDefaultDaclGrant,
  buildRestrictingSids,
  createRestrictedToken,
} from "./win32-token.js";
export type { RestrictingSidSet } from "./win32-token.js";
export { workspaceWriteSid, tempWriteSid } from "./win32-sid.js";
export {
  buildExplicitAccess,
  lockFilePath,
  withPathLock,
  hasExactGrant,
  grantWrite,
  revokeWrite,
} from "./win32-acl.js";
export { assertTempRootOutsideWorkspace, assertPrivateTempDisjoint } from "./win32-boundary.js";
export { AclSandbox } from "./win32-sandbox.js";
export type {
  AclSandboxOptions,
  AclSandboxSpawnOptions,
  AclSandboxChild,
  AclSandboxChildResult,
} from "./win32-sandbox.js";
export {
  RUNNER_SIGNATURE,
  RUNNER_FAILURE_EXIT,
  parseRunnerArgs,
  requireDirectory,
  runWin32Runner,
  buildWin32RunnerArgv,
  resolveWin32RunnerEntry,
  runnerFailureExit,
} from "./win32-runner.js";
export type { ParsedRunnerArgs } from "./win32-runner.js";

// U 组：Linux bubblewrap + macOS Seatbelt（纯 TS 生成器，全平台可测）
export {
  buildBwrapArgs,
  filterExistingRoots,
  procVersionIndicatesWsl1,
  isWsl1,
  findBwrapInPath,
  detectBwrap,
} from "./linux-sandbox.js";
export type { BwrapOptions, BwrapDetection, SandboxMode, NetworkMode } from "./linux-sandbox.js";
export {
  MACOS_PATH_TO_SEATBELT_EXECUTABLE,
  SEATBELT_BASE_POLICY,
  PROTECTED_METADATA_PATH_NAMES,
  seatbeltRegexForGlob,
  buildSeatbeltProfile,
  buildSeatbeltCommandArgs,
  detectSeatbelt,
} from "./macos-sandbox.js";
export type {
  SeatbeltOptions,
  SeatbeltProfile,
  SeatbeltDetection,
  SeatbeltNetworkMode,
} from "./macos-sandbox.js";

// V 组：统一执行入口 + SandboxManager
export {
  SANDBOX_TIMEOUT_MS,
  SANDBOX_MAX_OUTPUT_BYTES,
  resolvePlatformArgv,
  detectDenial,
  combineOutput,
  executeSandboxed,
} from "./execute.js";
export type {
  SandboxedExecOptions,
  SandboxedExecResult,
  PlatformArgv,
  SandboxUnavailableReason,
} from "./execute.js";
export { SandboxManager } from "./manager.js";
export type {
  SandboxManagerOptions,
  SandboxAvailability,
  SandboxExecuteOptions,
} from "./manager.js";
export { HttpConnectProxy } from "./network-proxy.js";
export { decideDomain } from "./network-proxy.js";
export type { NetworkPolicy, ProxyEvent, ProxyOptions } from "./network-proxy.js";
export { SandboxNetworkBinding } from "./sandbox-network.js";
export { NetworkAccess } from "./network-access.js";
export { normalizeNetworkHost } from "./network-policy.js";
export type {
  NetworkAccessState,
  NetworkAccessSnapshot,
  NetworkCommandCapability,
} from "./network-access.js";

export { SandboxProcessOwner } from "./sandbox-process-owner.js";

export {
  SandboxRuntime,
  SandboxRuntimeExecution,
  sandboxResourceFactSchema,
} from "./sandbox-runtime.js";
export type {
  SandboxRuntimeIdentity,
  SandboxRuntimeSnapshot,
  SandboxResourceFact,
  SandboxResourceReason,
} from "./sandbox-runtime.js";
export {
  inspectSandboxInstallation,
  sandboxInstallationDirectory,
} from "./sandbox-installation.js";
export { LinuxNativeCloseError as SandboxNativeCloseError } from "./linux-network-artifact.js";
export type { SandboxInstallation } from "./sandbox-installation.js";
export { setupWindowsSandbox } from "./windows-native-setup.js";
export type { WindowsSandboxSetupResult } from "./windows-native-setup.js";

export { GitMetadataPolicy } from "./git-metadata-policy.js";
