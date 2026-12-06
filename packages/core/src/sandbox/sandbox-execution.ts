import { prepareWindowsGitLaunch } from "./windows-git-launch.js";
import { HuntCheckExecution } from "../ant/hunt-check-execution.js";
/** One physical launch, original IO observers and native control remain with the runtime. */
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { decodeWindowsOutput } from "./windows-output.js";
import { LinuxNativeCloseError } from "./linux-network-artifact.js";
import { prepareLinuxNativeLaunch } from "./linux-native-launch.js";
import { prepareWindowsNativeLaunch, windowsCommandFailureFact } from "./win32-native.js";
import { prepareMacosGitLaunch } from "./macos-git-launch.js";
import { prepareMacosTreeLaunch } from "./macos-tree-launch.js";
import type {
  SandboxNativeContext,
  SandboxNativeControl,
  SandboxNativeLaunch,
} from "./native-launch.js";
import type { SandboxRuntimeExecution } from "./sandbox-runtime.js";
import {
  combineOutput,
  detectDenial,
  SANDBOX_MAX_OUTPUT_BYTES,
  SANDBOX_TIMEOUT_MS,
} from "./execute.js";
import type { PlatformArgv, SandboxedExecOptions, SandboxedExecResult } from "./execute.js";

export async function runSandboxExecution(
  options: SandboxedExecOptions,
  resource: SandboxRuntimeExecution,
  resolved: Extract<PlatformArgv, { kind: "ready" }>,
): Promise<SandboxedExecResult> {
  const max = options.maxOutputBytes ?? SANDBOX_MAX_OUTPUT_BYTES;
  const timeout = options.timeoutMs ?? SANDBOX_TIMEOUT_MS;
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const sizes = { stdout: 0, stderr: 0 };
  const truncated = { stdout: false, stderr: false };
  const pending = new Set<Promise<void>>();
  const artifactFailures = new Set<LinuxNativeCloseError>();
  let child: ChildProcess | undefined,
    launch: SandboxNativeLaunch | undefined,
    control: SandboxNativeControl | undefined;
  let stopped = false,
    startingControl = false,
    childStarted = false,
    targetStarted = false,
    childClosed = false;
  const rawInput =
    options.gitReadInput ??
    (options.hookInput === undefined ? undefined : Buffer.from(options.hookInput.stdin));
  let inputComplete = rawInput === undefined,
    inputPending: Promise<void> | undefined;
  let timedOut = false,
    aborted = false,
    targetExit: number | null = null,
    failure: Error | undefined;
  let childDone: Promise<void> = Promise.resolve();
  let stoppedResolve!: () => void;
  const stopRequested = new Promise<void>((resolve) => {
    stoppedResolve = resolve;
  });
  const pipeClosures: Promise<void>[] = [];
  const fail = (cause: unknown): void => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    failure ??= error;
    const inspect = (item: unknown, depth: number): void => {
      if (depth > 8) return;
      if (item instanceof LinuxNativeCloseError) artifactFailures.add(item);
      else if (item instanceof AggregateError)
        for (const nested of item.errors as unknown[]) inspect(nested, depth + 1);
    };
    inspect(cause, 0);
    options.network?.retainNativeFailure(cause);
  };
  const stop = (): void => {
    stopped = true;
    stoppedResolve();
    try {
      if (control) control.requestStop();
      else if (!startingControl && child && !childClosed) child.kill();
    } catch (cause) {
      fail(cause);
    }
  };
  const closeOriginal = async (): Promise<void> => {
    await childDone;
    await Promise.all(pipeClosures);
    if (inputPending) await inputPending;
    await Promise.all([...pending]);
    launch?.closeArtifact();
    for (const original of artifactFailures) {
      original.confirmClose();
      artifactFailures.delete(original);
    }
    if (child) {
      if (!childClosed) throw new Error("Original child closure unconfirmed");
      if (control) {
        await control.drain();
        control.assertTreeSettled();
      } else if (childStarted)
        throw new Error("This platform cannot prove descendant tree closure");
      if (
        !inputComplete &&
        targetStarted &&
        !(failure !== undefined && control?.failedExecutionRetired === true)
      )
        throw new Error("Original target input completion unconfirmed");
      await options.ownedProcess?.drain();
    }
  };
  const physicalDrain = async (): Promise<void> => {
    // Seatbelt has no reviewed descendant-completion receipt. Retain the original observers.
    if (childStarted && !launch)
      throw new Error("This platform cannot prove descendant tree closure");
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closeOriginal(),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error("Original sandbox closure remains pending")),
            5000,
          );
        }),
      ]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  };
  resource.bind({ stop, drain: physicalDrain });
  const check = (): void => {
    resource.assertCurrent();
    options.signal?.throwIfAborted();
    if (stopped) throw new Error("Original sandbox launch stopped");
    resolved.layout?.assertCurrent();
    options.readScope?.assertCurrent();
    options.network?.assertCurrent();
    options.beforeSpawn?.();
  };
  const observe = (operation: Promise<void>): void => {
    pending.add(operation);
    void operation.then(
      () => {
        pending.delete(operation);
      },
      (cause: unknown) => {
        pending.delete(operation);
        fail(cause);
        stop();
      },
    );
  };
  const capture = (name: "stdout" | "stderr", bytes: Buffer): void => {
    if (!Buffer.isBuffer(bytes)) {
      fail(new Error("Invalid original output chunk"));
      stop();
      return;
    }
    try {
      if (child && options.ownedProcess) {
        if (launch?.output === "framed") options.ownedProcess.captureNative(name, child, bytes);
        else {
          const stream = name === "stdout" ? child.stdout : child.stderr;
          if (stream) options.ownedProcess.capture(name, stream, bytes);
        }
      }
    } catch (cause) {
      fail(cause);
      stop();
    }
    truncated[name] ||= bytes.length > max - sizes[name];
    if (sizes[name] < max) {
      const part = Buffer.from(bytes.subarray(0, max - sizes[name]));
      output[name].push(part);
      sizes[name] += part.length;
    }
  };
  let env: NodeJS.ProcessEnv = options.readScope
    ? { ...options.readScope.environment }
    : options.hookInput
      ? Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|TMP|TEMP|HOME|USERPROFILE|LANG|LC_[A-Z_]+)$/iu.test(
              key,
            ),
          ),
        )
      : { ...process.env };
  if (options.hookInput) {
    env["CODEANT_HOOK_EVENT"] = options.hookInput.event;
    env["CODEANT_SESSION_ID"] = options.hookInput.sessionId;
  }
  env = {
    ...env,
    ...options.network?.environment,
    TMPDIR: options.readScope ? "/tmp" : resource.directory,
    TMP: options.readScope ? "/tmp" : resource.directory,
    TEMP: options.readScope ? "/tmp" : resource.directory,
  };
  env = Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith("LD_") && !key.startsWith("DYLD_")),
  );
  const context: SandboxNativeContext = {
    ...(options.readScope ? { readScope: options.readScope } : {}),
    command: options.command,
    workspaceRoot: options.workspaceRoot,
    cwd: options.cwd ?? options.workspaceRoot,
    mode: options.mode,
    tempDir: resource.directory,
    dataDirectory: resource.dataDirectory,
    ownerId: resource.ownerId,
    executionId: resource.executionId,
    env,
    readOnlyRoots: resolved.layout?.readOnlyRoots ?? [],
    writableRoots: resolved.layout?.writableRoots ?? [options.workspaceRoot],
    missingReadOnlyRoots: resolved.layout?.missingRoots ?? [],
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.networkIdentity === undefined ? {} : { networkIdentity: options.networkIdentity }),
    ...(options.hookInput === undefined ? {} : { stdin: options.hookInput.stdin }),
    ...(options.gitReadInput === undefined ? {} : { gitReadInput: options.gitReadInput }),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = (): void => {
    aborted = true;
    options.ownedProcess?.revoke(options.signal?.reason);
    stop();
  };
  try {
    const scope = options.executionScope;
    if (scope?.checker !== undefined) {
      if (!("purpose" in scope.root) || scope.root.purpose !== "check")
        throw new Error("固定checker启动缺同原candidate purpose根");
      env = HuntCheckExecution.environment(scope.checker, scope.root, env);
      context.env = env;
      const { checkerCode, checkerInputs } = HuntCheckExecution.windowsPermissions(
        scope.checker,
        scope.root,
      );
      if (checkerCode !== undefined) {
        checkerCode.assertCurrent(resource.dataDirectory);
        context.checkerCode = checkerCode;
      }
      if (checkerInputs.length > 0) context.checkerInputs = checkerInputs;
    }
    check();
    if (resolved.native === "win32" && options.network && options.networkIdentity)
      context.windowsRuntime = resource.getWindowsRuntime(options.network, options.networkIdentity);
    if (resolved.native === "linux")
      launch = prepareLinuxNativeLaunch(
        context,
        resolved.file,
        resolved.args,
        options.mode === "workspace-write" ? (resolved.layout?.missingRoots ?? []) : [],
      );
    else if (resolved.native === "windows-git") launch = prepareWindowsGitLaunch(context);
    else if (resolved.native === "win32") launch = await prepareWindowsNativeLaunch(context);
    else if (resolved.native === "macos-git") launch = prepareMacosGitLaunch(context);
    else if (resolved.native === "macos-tree")
      launch = prepareMacosTreeLaunch(context, resolved.args);
    check();
    if (!launch) {
      await resource.record("dispatch");
      check();
    }
    const original = spawn(launch?.file ?? resolved.file, launch?.args ?? resolved.args, {
      cwd: options.cwd ?? options.workspaceRoot,
      stdio: launch?.stdio ?? [rawInput === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      env: launch?.env ?? env,
    });
    child = original;
    const directExit = new Promise<void>((resolve) => {
      original.once("exit", (code) => {
        if (!launch) {
          targetExit = code;
          resolve();
        }
      });
    });
    childDone = new Promise<void>((resolve) => {
      original.once("close", (code) => {
        childClosed = true;
        if (!launch) targetExit = code;
        resolve();
      });
    });
    for (const stream of original.stdio)
      if (stream && typeof stream !== "number") {
        pipeClosures.push(
          new Promise<void>((resolve) => {
            stream.once("close", resolve);
          }),
        );
        stream.on("error", (cause: Error) => {
          fail(cause);
          stop();
        });
      }
    original.on("error", (cause) => {
      fail(cause);
    });
    original.once("spawn", () => {
      childStarted = true;
      if (!launch) targetStarted = true;
      try {
        if (!launch?.retainArtifactUntilClose) launch?.closeArtifact();
      } catch (cause) {
        fail(cause);
        stop();
      }
    });
    // bind can synchronously revoke this child before start returns its original control.
    startingControl = launch !== undefined;
    options.ownedProcess?.bind(original, {
      stdin: original.stdin ? "pipe" : "ignore",
      stop,
      ...(rawInput === undefined ? {} : { input: rawInput }),
      ...(launch?.output === "framed" ? { framed: true } : {}),
    });
    if (options.ownedProcess?.hasFailure) fail(options.ownedProcess.failure);
    if (launch)
      control = launch.start(original, {
        authorize: async () => {
          check();
          await resource.record("dispatch");
          check();
        },
        state(phase, code) {
          if (phase === "spawned") targetStarted = true;
          if (phase === "target-exit") {
            targetExit = code ?? null;
            observe(resource.record("target-exit"));
          }
        },
        output: capture,
        inputComplete() {
          inputComplete = true;
          if (rawInput !== undefined) options.ownedProcess?.confirmNativeInput(original);
        },
        fail(cause) {
          fail(cause);
          stop();
        },
      });
    startingControl = false;
    if (stopped) control?.requestStop();
    if (launch?.output !== "framed") {
      original.stdout?.on("data", (chunk: Buffer) => capture("stdout", chunk));
      original.stderr?.on("data", (chunk: Buffer) => capture("stderr", chunk));
      if (rawInput !== undefined && original.stdin) {
        let settled!: () => void;
        inputPending = new Promise<void>((resolve) => {
          settled = resolve;
        });
        const complete = (): void => {
          inputComplete = true;
          settled();
        };
        if (options.ownedProcess) options.ownedProcess.endInput(complete);
        else
          original.stdin.end(rawInput, (error?: Error | null) => {
            if (error) {
              fail(error);
              stop();
            } else inputComplete = true;
            settled();
          });
        // A failed callback remains a failure fact, but physical close must not wait on a made-up callback.
        original.stdin.once("close", () => {
          if (!inputComplete) {
            fail(new Error("Original target stdin closed without confirmation"));
            settled();
          }
        });
      }
    }
    const remaining = options.readScope
      ? Math.min(timeout, options.readScope.remainingMs)
      : timeout;
    timer = setTimeout(() => {
      timedOut = true;
      options.ownedProcess?.revoke(new Error("Sandbox timed out"));
      stop();
    }, remaining);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    await Promise.race([childDone, stopRequested, ...(launch ? [] : [directExit])]);
    if (!launch && childStarted && targetExit !== null) await resource.record("target-exit");
  } catch (cause) {
    startingControl = false;
    fail(cause);
    stop();
    if (!child) options.ownedProcess?.notStarted(cause);
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
  let closed = false;
  try {
    await resource.drain();
    closed = true;
  } catch (cause) {
    fail(cause);
    resource.retain("tree_unconfirmed");
    try {
      await resource.record("unknown", "tree_unconfirmed");
    } catch (recordFailure) {
      fail(recordFailure);
    }
  }
  const decode = (name: "stdout" | "stderr"): string => {
    const bytes = Buffer.concat(output[name]);
    const decoded =
      resolved.native === "win32"
        ? decodeWindowsOutput(bytes, truncated[name])
        : truncated[name]
          ? new StringDecoder("utf8").write(bytes)
          : bytes.toString("utf8");
    if (Buffer.byteLength(decoded, "utf8") <= max) return decoded;
    // Legacy decoding or replacement characters can expand UTF8; bound delivery too.
    truncated[name] = true;
    return new StringDecoder("utf8").write(Buffer.from(decoded, "utf8").subarray(0, max));
  };
  const stdout = decode("stdout"),
    stderr = decode("stderr");
  const outcome = !closed
    ? "unknown"
    : !targetStarted || failure || aborted || timedOut || targetExit !== 0
      ? "failed"
      : "succeeded";
  let text = combineOutput(stdout, stderr, max, truncated.stdout || truncated.stderr);
  if (failure) text = `沙箱执行错误：${failure.message}\n${text}`;
  if (timedOut) text = `命令超时（${timeout / 1000}s）。\n${text}`;
  if (outcome === "unknown") text = `不能确认原进程树及资源已关闭，已保留原执行。\n${text}`;
  if (!text) text = outcome === "succeeded" ? "（命令执行成功，无输出）" : "（命令未成功，无输出）";
  const windowsFailure =
    resolved.native === "win32" ? windowsCommandFailureFact(failure, context) : undefined;
  return {
    output: combineOutput(text, "", max),
    stdout,
    stderr,
    isError: outcome !== "succeeded",
    timedOut,
    denied: detectDenial(targetExit, stderr),
    assemblyFailure: !targetStarted,
    exitCode: targetExit,
    outcome,
    ...(windowsFailure === undefined ? {} : { windowsFailure }),
  };
}
