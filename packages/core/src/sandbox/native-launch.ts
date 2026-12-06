import type { WindowsGitReadScope } from "./windows-git-read-scope.js";
/** Original platform launch ports; no JSON or model argument grants these capabilities. */
import type { ChildProcess, StdioOptions } from "node:child_process";
import type { SandboxMode } from "./linux-sandbox.js";
import type { SandboxNetworkBinding } from "./sandbox-network.js";
import type { WindowsNativeRuntime } from "./win32-native-runtime.js";
import type { LinuxReadScope } from "./linux-read-scope.js";
import type { MacosReadScope } from "./macos-read-scope.js";
import type { WindowsCheckerCodeLease } from "./windows-checker-code.js";
import type { WindowsCheckerInputLease } from "./windows-checker-input.js";

export interface NativeCheckerPermissions {
  checkerCode: WindowsCheckerCodeLease | undefined;
  checkerInputs: readonly WindowsCheckerInputLease[];
}

export interface SandboxNativeContext {
  readScope?: LinuxReadScope | MacosReadScope | WindowsGitReadScope;
  command: string | readonly string[];
  workspaceRoot: string;
  cwd: string;
  mode: SandboxMode;
  tempDir: string;
  dataDirectory: string;
  ownerId: string;
  executionId: string;
  identity?: { taskId: string; agentId: string; generation: number };
  network?: SandboxNetworkBinding;
  networkIdentity?: { ownerId: string; policyId: string };
  windowsRuntime?: WindowsNativeRuntime;
  /** Same original checker Host's native owner; plain DTOs do not grant this input. */
  checkerCode?: WindowsCheckerCodeLease;
  checkerInputs?: readonly WindowsCheckerInputLease[];
  env: NodeJS.ProcessEnv;
  stdin?: string;
  /** Finite original bytes, only for the actual Unix Git read Scope. */
  gitReadInput?: Buffer;
  readOnlyRoots: readonly string[];
  missingReadOnlyRoots: readonly string[];
  writableRoots: readonly string[];
}

export interface SandboxNativeHooks {
  authorize(): Promise<void>;
  state(phase: "prepared" | "spawned" | "target-exit", exitCode?: number | null): void;
  output(stream: "stdout" | "stderr", chunk: Buffer): void;
  inputComplete(): void;
  fail(cause: Error): void;
}

export interface SandboxNativeControl {
  /** Derived only from the original broker's failed-execution retirement receipt. */
  readonly failedExecutionRetired?: boolean;
  requestStop(): void;
  drain(): Promise<void>;
  assertTreeSettled(): void;
}

export interface SandboxNativeLaunch {
  /** Some brokers revalidate the pinned module at their later commit boundary. */
  retainArtifactUntilClose?: boolean;
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdio: StdioOptions;
  output: "direct" | "framed";
  start(child: ChildProcess, hooks: SandboxNativeHooks): SandboxNativeControl;
  closeArtifact(): void;
}
