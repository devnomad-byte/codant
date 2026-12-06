import type { WindowsGitReadScope } from "./windows-git-read-scope.js";
/** Original workspace managers borrow the daemon runtime and retain every accepted launch. */
import { realpathSync } from "node:fs";
import { dataRoot } from "../platform.js";
import {
  SANDBOX_MAX_OUTPUT_BYTES,
  SANDBOX_TIMEOUT_MS,
  combineOutput,
  executeSandboxed,
  resolvePlatformArgv,
} from "./execute.js";
import type { SandboxedExecResult } from "./execute.js";
import type { SandboxMode } from "./linux-sandbox.js";
import { SandboxProcessOwner } from "./sandbox-process-owner.js";
import type { SandboxNetworkBinding } from "./sandbox-network.js";
import { SandboxRuntime, type SandboxRuntimeExecution } from "./sandbox-runtime.js";
import type { SandboxExecutionScope } from "./metadata-layout.js";
import { LinuxReadScope } from "./linux-read-scope.js";
import { MacosReadScope } from "./macos-read-scope.js";
import { WINDOWS_STALE_CODE_REGISTRY } from "./windows-native-failure.js";

export interface SandboxAvailability {
  platform: NodeJS.Platform;
  available: boolean;
  detail?: string;
  reason?: string;
}
type SandboxExecutionIdentity = { taskId: string; agentId: string; generation: number };

export interface SandboxManagerOptions {
  workspaceRoot: string;
  tempRoot?: string;
  runtime?: SandboxRuntime;
  identity?: () => SandboxExecutionIdentity | undefined;
  executionScope?: SandboxExecutionScope;
  networkIdentity?: { ownerId: string; policyId: string };
}
export interface SandboxExecuteOptions {
  /** Original host-only Git read namespace; never a serialized tool argument. */
  readScope?: LinuxReadScope | MacosReadScope | WindowsGitReadScope;
  /** Per-launch host owner for independent hook/compaction executions, never model input. */
  executionOwner?: Readonly<SandboxExecutionIdentity & { assertCurrent(): void }>;
  mode: SandboxMode;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  proxyEnv?: Readonly<Record<string, string>>;
  network?: SandboxNetworkBinding;
  signal?: AbortSignal;
  beforeSpawn?: () => void;
  hookInput?: { stdin: string; event: string; sessionId: string };
  /** Host-only bytes for the original Unix Git read namespace, never tool input. */
  gitReadInput?: Buffer;
  ownedProcess?: SandboxProcessOwner;
}
export class SandboxManager {
  readonly workspaceRoot: string;
  readonly tempRoot: string;
  readonly #runtime: SandboxRuntime;
  readonly #owned: boolean;
  readonly #resources = new Set<SandboxRuntimeExecution>();
  readonly #pending = new Set<Promise<unknown>>();
  #stopped = false;
  constructor(private readonly options: SandboxManagerOptions) {
    this.workspaceRoot = realpathSync.native(options.workspaceRoot);
    this.#owned = options.runtime === undefined;
    this.#runtime =
      options.runtime ??
      new SandboxRuntime({
        dataDirectory: dataRoot(options.tempRoot),
        assertCurrent: () => {
          if (this.#stopped) throw new Error("Original sandbox manager stopped");
        },
      });
    this.tempRoot = this.#runtime.runtimeRoot;
  }
  availability(
    mode: SandboxMode = "read-only",
    network?: SandboxNetworkBinding,
  ): SandboxAvailability {
    const resolved = resolvePlatformArgv({
      command: "probe",
      workspaceRoot: this.workspaceRoot,
      mode,
      tempRoot: this.tempRoot,
      ...(network ? { network } : {}),
      ...(this.options.executionScope ? { executionScope: this.options.executionScope } : {}),
    });
    return resolved.kind === "ready"
      ? { platform: process.platform, available: true }
      : {
          platform: process.platform,
          available: false,
          detail: resolved.detail,
          reason: resolved.reason,
        };
  }
  execute(
    command: string | readonly string[],
    options: SandboxExecuteOptions,
  ): Promise<SandboxedExecResult> {
    if (this.#stopped) return Promise.reject(new Error("Original sandbox manager stopped"));
    if (options.gitReadInput !== undefined) {
      if (
        !Buffer.isBuffer(options.gitReadInput) ||
        options.gitReadInput.length > 32 * 1024 * 1024 ||
        options.mode !== "read-only" ||
        !(
          (process.platform === "linux" && options.readScope instanceof LinuxReadScope) ||
          (process.platform === "darwin" && options.readScope instanceof MacosReadScope)
        ) ||
        !(options.ownedProcess instanceof SandboxProcessOwner) ||
        typeof command === "string" ||
        options.network !== undefined ||
        options.proxyEnv !== undefined ||
        options.hookInput !== undefined
      )
        return Promise.reject(new Error("Invalid original Unix Git input capability"));
      options = { ...options, gitReadInput: Buffer.from(options.gitReadInput) };
    }
    const operation = this.#execute(command, options);
    this.#pending.add(operation);
    void operation.finally(() => this.#pending.delete(operation)).catch(() => undefined);
    return operation;
  }
  async #execute(
    command: string | readonly string[],
    options: SandboxExecuteOptions,
  ): Promise<SandboxedExecResult> {
    const deadline = performance.now() + (options.timeoutMs ?? SANDBOX_TIMEOUT_MS);
    const owner = options.executionOwner;
    const captured = owner ?? this.options.identity?.();
    const identity =
      captured === undefined
        ? undefined
        : { taskId: captured.taskId, agentId: captured.agentId, generation: captured.generation };
    const ordinaryWindows =
      process.platform === "win32" &&
      options.readScope === undefined &&
      this.options.executionScope?.checker === undefined;
    const launchOptions = ordinaryWindows
      ? {
          ...options,
          beforeSpawn: () => {
            if (this.#runtime.requiresWindowsCodeRegistration)
              throw new Error("原 Windows 检查器登记恢复尚未确认，命令未派发。");
            options.beforeSpawn?.();
          },
        }
      : options;
    if (
      ordinaryWindows &&
      options.ownedProcess === undefined &&
      this.#runtime.requiresWindowsCodeRegistration &&
      identity !== undefined
    )
      return this.#resumeAfterCodeRegistration(command, launchOptions, identity, deadline);

    const original = await this.#runAttempt(command, launchOptions, identity);
    if (
      !ordinaryWindows ||
      options.ownedProcess !== undefined ||
      identity === undefined ||
      !original.closedBeforeDispatch ||
      original.result.outcome !== "failed" ||
      original.result.windowsFailure?.stage !== "broker" ||
      original.result.windowsFailure.code !== WINDOWS_STALE_CODE_REGISTRY ||
      original.result.timedOut ||
      options.signal?.aborted ||
      this.#stopped
    )
      return original.result;

    return this.#resumeAfterCodeRegistration(
      command,
      launchOptions,
      identity,
      deadline,
      original.result,
    );
  }

  async #resumeAfterCodeRegistration(
    command: string | readonly string[],
    options: SandboxExecuteOptions,
    identity: SandboxExecutionIdentity,
    deadline: number,
    original?: SandboxedExecResult,
  ): Promise<SandboxedExecResult> {
    const owner = options.executionOwner;
    const sameExecution = (): boolean => {
      try {
        owner?.assertCurrent();
        options.network?.assertCurrent();
        const current = owner ?? this.options.identity?.();
        return (
          current?.taskId === identity.taskId &&
          current.agentId === identity.agentId &&
          current.generation === identity.generation
        );
      } catch {
        return false;
      }
    };
    const failure = original ?? {
      outcome: "failed" as const,
      exitCode: null,
      isError: true,
      timedOut: false,
      denied: false,
      assemblyFailure: true,
      output: "原 Windows 检查器登记恢复尚未确认，命令未派发。",
      stdout: "",
      stderr: "",
    };
    const timedOut = (): SandboxedExecResult => ({
      ...failure,
      timedOut: true,
      output: combineOutput(
        `沙箱登记恢复超过原命令时限。\n${failure.output}`,
        "",
        options.maxOutputBytes ?? SANDBOX_MAX_OUTPUT_BYTES,
      ),
    });
    if (this.#stopped || options.signal?.aborted || !sameExecution()) return failure;
    const remaining = Math.floor(deadline - performance.now());
    if (!Number.isSafeInteger(remaining) || remaining < 1) return timedOut();

    // Same action and authority, fresh physical resource only after the retired preparation.
    const timeout = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
    const recovered = await this.#runtime.recoverWindowsCodeRegistration(signal).catch(() => false);
    const timeLeft = Math.floor(deadline - performance.now());
    if (options.signal?.aborted || this.#stopped) return failure;
    if (timeout.aborted || timeLeft < 1) return timedOut();
    if (!recovered || !sameExecution()) return failure;
    const retry = await this.#runAttempt(
      command,
      {
        ...options,
        timeoutMs: timeLeft,
        beforeSpawn: () => {
          if (performance.now() >= deadline) throw new Error("原命令时限已到，未重新派发。");
          if (!sameExecution()) throw new Error("原命令执行身份已变化，未重新派发。");
          options.beforeSpawn?.();
        },
      },
      identity,
      { signal, deadline, failure },
    );
    if (!options.signal?.aborted && (timeout.aborted || performance.now() >= deadline)) {
      if (retry.closedBeforeDispatch) return timedOut();
      if (retry.result.outcome === "failed") return { ...retry.result, timedOut: true };
    }
    return retry.result;
  }

  async #runAttempt(
    command: string | readonly string[],
    options: SandboxExecuteOptions,
    identity: SandboxExecutionIdentity | undefined,
    recovery?: Readonly<{ signal: AbortSignal; deadline: number; failure: SandboxedExecResult }>,
  ): Promise<{ result: SandboxedExecResult; closedBeforeDispatch: boolean }> {
    options.executionOwner?.assertCurrent();
    const resource = await this.#runtime.prepare(
      this.workspaceRoot,
      {
        mode: options.mode,
        ...identity,
        ...(this.options.networkIdentity
          ? {
              networkOwnerId: this.options.networkIdentity.ownerId,
              networkPolicyId: this.options.networkIdentity.policyId,
            }
          : {}),
      },
      options.signal,
    );
    this.#resources.add(resource);
    if (this.#stopped) resource.stop();
    try {
      // A caller deadline may expire during allocation. Confirm the unused resource before
      // entering executeSandboxed, which would reject the already-aborted signal immediately.
      if (recovery && (recovery.signal.aborted || performance.now() >= recovery.deadline)) {
        await resource.drain();
        return { result: recovery.failure, closedBeforeDispatch: resource.confirmed };
      }
      const result = await executeSandboxed({
        ...options,
        ...(recovery === undefined ? {} : { signal: recovery.signal }),
        command,
        resource,
        workspaceRoot: this.workspaceRoot,
        tempRoot: this.tempRoot,
        ...(identity ? { identity } : {}),
        ...(this.options.executionScope ? { executionScope: this.options.executionScope } : {}),
        ...(this.options.networkIdentity ? { networkIdentity: this.options.networkIdentity } : {}),
      }).catch((error: unknown) => resource.rejectUnstarted(error));
      return { result, closedBeforeDispatch: resource.confirmed && !resource.dispatched };
    } finally {
      if (resource.confirmed) this.#resources.delete(resource);
    }
  }
  dispose(): void {
    this.#stopped = true;
    for (const resource of this.#resources) resource.stop();
    if (this.#owned) this.#runtime.stop();
  }
  assertSettled(): void {
    for (const resource of this.#resources)
      if (resource.confirmed) this.#resources.delete(resource);
    if (this.#pending.size || this.#resources.size)
      throw new Error("Original sandbox execution resources remain unconfirmed");
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.#pending]);
    const results = await Promise.allSettled(
      [...this.#resources].map(async (resource) => {
        await resource.drain();
        this.#resources.delete(resource);
      }),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (this.#owned)
      try {
        await this.#runtime.drain();
      } catch (cause) {
        failures.push(cause);
      }
    if (failures.length) throw new AggregateError(failures, "Original sandbox resources retained");
  }
}
