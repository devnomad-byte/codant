import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  daemonPaths,
  requestDaemonShutdown,
  SqliteRuntime,
  SqliteRuntimeError,
} from "@codant/api/client";
import {
  STARTUP_CHANNEL_ENV,
  describeStartupDiagnostic,
  type StartupDiagnostic,
} from "@codant/api/startup-diagnostic";
import { StartupDiagnosticCapture } from "./startup-parent-diagnostic.js";

declare const __CODANT_STANDALONE__: boolean;
const standalone = typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__ === true;

/**
 * daemon 自动拉起（DDD10）：客户端在端点不存在时后台 spawn `codant serve`。
 * 三段式（gpg-agent 按需拉起 + LSP 握手即就绪 + tmux 锁即仲裁）：
 * probe 命中→existing；否则 detached spawn（stderr 落日志）→轮询 connect。
 */

export type EnsureDaemonResult = "existing" | "spawned" | "failed";

export interface EnsureDaemonOptions {
  /** 普通 Node/Bun 运行的显式 daemon 脚本入口；编译成品不接受此选项。 */
  readonly entryPath?: string;
  readonly dataDirectory?: string;
  /** Stop this caller's startup wait while leaving any spawned daemon under its own owner. */
  readonly signal?: AbortSignal;
  /** 轮询总超时（默认 15s——冷盘/杀毒扫描下的 node 启动余量）。 */
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  /** 保留检测连接的原归属，重试时沿用首次检测结果。 */
  readonly sqliteRuntime?: SqliteRuntime;
  readonly ascii?: boolean;
  /** 接收本次候选启动的固定安全提示；不携带配置原文。 */
  readonly onStartupNotice?: (notice: string) => void;
  /** 仅报告原候选的已确认进度；其它实例仍可能正在启动。 */
  readonly onStartupProgress?: (notice: string) => void;
}

export type EndpointState = "ready" | "absent" | "unavailable";

export function probeDaemonEndpoint(endpoint: string): Promise<EndpointState> {
  return new Promise((resolve) => {
    let socket: ReturnType<typeof connect>;
    try {
      socket = connect(endpoint);
    } catch {
      resolve("unavailable");
      return;
    }
    let settled = false;
    const done = (state: EndpointState): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    };
    const timer = setTimeout(() => done("unavailable"), 300);
    socket.once("connect", () => done("ready"));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      done(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "absent" : "unavailable"),
    );
    timer.unref();
  });
}

/** Connection probe only; it does not perform the protocol handshake. */
export async function probeEndpoint(endpoint: string): Promise<boolean> {
  return (await probeDaemonEndpoint(endpoint)) === "ready";
}

export async function ensureDaemon(options: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 250;
  const ascii = options.ascii ?? false;
  if (![timeoutMs, pollMs].every((value) => Number.isFinite(value) && value > 0)) return "failed";
  let originalDataRoot: string | undefined;
  const failedStart = (diagnostic?: StartupDiagnostic): "failed" => {
    let notice = ascii
      ? "Run codant ping. If the daemon is not running, run codant serve for details or use codant logs list --offline."
      : "本次后台启动未确认；请先运行 codant ping 查看状态，确认无后台后可运行 codant serve 查看诊断，或用 codant logs list --offline 查看日志。";
    try {
      if (diagnostic !== undefined)
        notice = describeStartupDiagnostic(
          diagnostic,
          options.onStartupNotice === undefined ? undefined : originalDataRoot,
          ascii,
        );
      if (options.onStartupNotice === undefined) process.stderr.write(`${notice}\n`);
      else options.onStartupNotice(notice);
    } catch {
      /* Failure diagnostics never hide the failed startup result. */
    }
    return "failed";
  };
  if (standalone && options.entryPath !== undefined) return failedStart();
  try {
    const paths = daemonPaths(options.dataDirectory);
    originalDataRoot = dirname(paths.directory);
    const env = { ...process.env, CODANT_DATA_DIR: originalDataRoot };
    Reflect.deleteProperty(env, STARTUP_CHANNEL_ENV);
    let cwd: string | undefined;
    try {
      cwd = process.cwd();
    } catch {
      // Preserve an existing daemon probe even if the original cwd is unavailable.
    }
    const state = await probeDaemonEndpoint(paths.endpoint);
    signal?.throwIfAborted();
    if (state === "ready") return "existing";
    if (state !== "absent") return failedStart();
    (options.sqliteRuntime ?? new SqliteRuntime()).assertAvailable();
    let candidate: ReturnType<typeof spawnDaemon>;
    try {
      candidate = spawnDaemon(options, { env, cwd });
    } catch (error) {
      if (error instanceof SqliteRuntimeError) throw error;
      const fallback = await probeDaemonEndpoint(paths.endpoint);
      signal?.throwIfAborted();
      if (fallback === "ready") return "existing";
      throw error;
    }
    let exitReported = false;
    let diagnosticReported = false;
    try {
      const started = await candidate.started;
      signal?.throwIfAborted();
      if (!started) {
        const fallback = await probeDaemonEndpoint(paths.endpoint);
        signal?.throwIfAborted();
        return fallback === "ready" ? "existing" : failedStart();
      }
      const deadline = performance.now() + timeoutMs;
      for (;;) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - performance.now()))),
        );
        signal?.throwIfAborted();
        const ready = await probeEndpoint(paths.endpoint);
        signal?.throwIfAborted();
        if (ready) return "spawned";
        if (performance.now() >= deadline) return failedStart(candidate.capture?.diagnostic());
        if (options.onStartupProgress !== undefined && candidate.capture?.failedExit) {
          try {
            const diagnostic = candidate.capture.diagnostic();
            if (diagnostic !== undefined && !diagnosticReported) {
              exitReported = true;
              diagnosticReported = true;
              const details = describeStartupDiagnostic(diagnostic, originalDataRoot, ascii);
              options.onStartupProgress(
                ascii
                  ? `Startup process exited. ${details} Checking for another daemon...`
                  : `本次后台启动进程已退出：${details}；仍在检查是否已有其他后台服务。`,
              );
            } else if (!exitReported) {
              exitReported = true;
              options.onStartupProgress(
                ascii
                  ? "Startup process exited. Checking for another daemon..."
                  : "本次后台启动进程已退出，正在检查是否已有其他后台服务…",
              );
            }
          } catch {
            // Progress consumers cannot change startup arbitration or the final result.
          }
        }
      }
    } finally {
      candidate.capture?.release();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SqliteRuntimeError) throw error;
    return failedStart();
  }
}

/** Only a synchronous validation error identifying the extra pipe permits the legacy fallback. */
function unsupportedDiagnosticPipe(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string")
    return false;
  return (
    [
      "ERR_INVALID_ARG_VALUE",
      "ERR_INVALID_OPT_VALUE",
      "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
    ].includes(error.code) && /stdio|pipe|file descriptor 3|fd\s*3/iu.test(error.message)
  );
}

/** Detached child keeps its own logs; fd 3 is an optional one-shot parent pipe. */
function spawnDaemon(
  options: EnsureDaemonOptions,
  original: {
    env: NodeJS.ProcessEnv;
    cwd: string | undefined;
  },
): {
  started: Promise<boolean>;
  capture: StartupDiagnosticCapture | undefined;
} {
  const { env, cwd } = original;

  const args = standalone
    ? ["serve"]
    : [options.entryPath ?? fileURLToPath(new URL("./index.js", import.meta.url)), "serve"];
  let child;
  try {
    child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "pipe"],
      windowsHide: true,
      ...(cwd === undefined ? {} : { cwd }),
      env: { ...env, [STARTUP_CHANNEL_ENV]: "1" },
    });
  } catch (error) {
    if (!unsupportedDiagnosticPipe(error)) throw error;
    child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      ...(cwd === undefined ? {} : { cwd }),
      env,
    });
  }
  const started = new Promise<boolean>((resolve) => {
    child.once("spawn", () => resolve(true));
    child.on("error", () => resolve(false));
  });
  let capture: StartupDiagnosticCapture | undefined;
  try {
    capture = new StartupDiagnosticCapture(child);
  } catch {
    // A malformed or unsupported optional pipe must not prevent the spawned daemon starting.
    try {
      child.stdio?.[3]?.destroy();
    } catch {
      // The original optional pipe is not confirmed closed.
    }
  }
  child.unref();
  return { started, capture };
}

/** Request shutdown from the same instance; only its owner may release the lock. */
export async function stopDaemon(dataDirectory?: string, ascii = false): Promise<string> {
  const paths = daemonPaths(dataDirectory);
  let raw: string;
  try {
    raw = await readFile(paths.lock, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return ascii ? "No daemon is running." : "没有运行中的 daemon";
    throw new Error(
      ascii
        ? "Could not read the daemon lock. No shutdown request was sent."
        : "无法读取后台服务锁，未发送停止请求",
    );
  }
  let instanceId: string;
  try {
    const owner = JSON.parse(raw) as unknown;
    if (
      typeof owner !== "object" ||
      owner === null ||
      Array.isArray(owner) ||
      !("pid" in owner) ||
      typeof owner.pid !== "number" ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      !("instanceId" in owner) ||
      typeof owner.instanceId !== "string" ||
      !owner.instanceId
    )
      throw new Error("Invalid owner");
    instanceId = owner.instanceId;
  } catch {
    throw new Error(
      ascii
        ? "The daemon lock is invalid or lacks an instance ID. No shutdown request was sent."
        : "后台服务锁损坏或缺少实例身份，未发送停止请求",
    );
  }
  await requestDaemonShutdown(instanceId, dataDirectory, ascii);
  const deadline = performance.now() + 15_000;
  for (;;) {
    let current: string;
    try {
      current = await readFile(paths.lock, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        if (!ascii) return `daemon（instance ${instanceId}）已停止`;
        const visibleId = JSON.stringify(instanceId).replace(
          /[^\x20-\x7e]/g,
          (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
        );
        return `Daemon (instance ${visibleId}) stopped.`;
      }
      throw new Error(
        ascii
          ? "Shutdown was accepted, but the daemon lock is unreadable. Completion is unconfirmed."
          : "停止请求已接受，但无法读取锁，未确认停止完成",
      );
    }
    if (current !== raw)
      throw new Error(
        ascii
          ? "Shutdown was accepted, but the daemon instance changed. Completion is unconfirmed."
          : "停止请求已接受，但服务实例已变化，未确认停止完成",
      );
    const remaining = deadline - performance.now();
    if (remaining <= 0)
      throw new Error(
        ascii
          ? "Shutdown was accepted, but completion is unconfirmed after 15 seconds. Check daemon status."
          : "停止请求已接受，但排空尚未确认完成（15秒）；请检查服务状态",
      );
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
}
