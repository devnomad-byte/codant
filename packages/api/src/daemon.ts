import { RuntimeLogs } from "./runtime-logs.js";
import type { ShutdownDiagnostic } from "./log-protocol.js";
import { captureDaemonDiagnostics } from "./daemon-diagnostics.js";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";

import {
  BusStorageError,
  hasPendingWindowsTaskStoreRecovery,
  inspectWindowsStartupDirectory,
  prepareWindowsTaskStoreRecovery,
  WindowsTaskStoreRecoveryCloseError,
  WindowsTaskStoreRecoveryRequired,
} from "@codant/core/bus";
import { commandRuleStartupFailureDepth } from "@codant/core/command-rules";
import {
  runtimePaths,
  dataRoot,
  prepareWindowsDataRootForWrite,
  isClosedWindowsRuntimePrivacyRejection,
  WindowsDaemonLockRecoveryRequired,
} from "@codant/core/platform";
import type { RuntimePaths } from "@codant/core/platform";
import type { SkillGithubImporterHost } from "@codant/core/skills";
import type { HuntCheckerHostSource } from "@codant/core/ant";

import { acceptConnection } from "./connection.js";
import type { SwarmDeps } from "./connection.js";
import { createDefaultSwarm } from "./default-swarm.js";
import { acquireRuntimeDaemonLock } from "./daemon-lock.js";
import { DefaultSwarmCloseError } from "./default-swarm-owner.js";
import { SessionInputTransferPool } from "./session-input-transfer.js";
import { SessionOutputBudget } from "./session-output.js";
import { inspectSqliteOutbox } from "./sqlite-outbox-privacy.js";
import { describeStartupDiagnostic } from "./startup-diagnostic.js";
import type { StartupDiagnostic } from "./startup-diagnostic.js";

const startupPathFailures = new WeakMap<Error, number>();
const startupDirectoryFailures = new WeakSet<Error>();

/** The daemon records this only after its original startup resources have closed. */
export function classifyDaemonStartupFailure(error: unknown): StartupDiagnostic | undefined {
  try {
    if (!(error instanceof Error)) return undefined;
    if (error instanceof WindowsDaemonLockRecoveryRequired)
      return { version: 1, kind: "daemon_lock_recovery" };
    if (error instanceof WindowsTaskStoreRecoveryRequired)
      return { version: 1, kind: "task_store_recovery" };
    if (startupDirectoryFailures.has(error)) return { version: 1, kind: "runtime_directory" };
    const depth = startupPathFailures.get(error);
    return depth === undefined ? undefined : { version: 1, kind: "command_rule_ancestor", depth };
  } catch {
    return undefined;
  }
}

export interface Daemon {
  readonly instanceId: string;
  readonly endpoint: string;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/** Host capability retries the same retained resources and original lock only. */
export class DaemonCloseError extends AggregateError {
  constructor(
    errors: unknown[],
    readonly confirmClose: () => Promise<void>,
    cause?: unknown,
  ) {
    super(
      errors,
      "Daemon shutdown remains unconfirmed",
      cause === undefined ? undefined : { cause },
    );
  }
}

/** daemon 持有的总线+运行时对（注入测试用；类型别名保持导出面明确）。 */
export type DaemonSwarm = SwarmDeps;

export interface DaemonOptions {
  readonly dataDirectory?: string;
  /** CLI serve captures counts/classifications only; never stderr contents. */
  readonly captureStderr?: boolean;
  /** Explicit local foreground recovery; never set by automatic startup. */
  readonly recoverDaemonLock?: boolean;
  /** Explicit maintenance under the original Windows daemon lock. */
  readonly recoverTaskStore?: boolean;
  readonly skillGithubImporterHost?: SkillGithubImporterHost;
  readonly checkerHostSource?: HuntCheckerHostSource;
  /** 注入测试用依赖（注入时不自动 sweep 与自动发现）。 */
  readonly swarm?: DaemonSwarm;
  /** 空闲自退（DDD10）：最后一个客户端断开且无活跃任务后多久优雅退出；0=禁用。默认 30s。 */
  readonly idleExitMs?: number;
}

async function prepareDirectory(paths: RuntimePaths): Promise<void> {
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const directory = await lstat(paths.directory);
  if (!directory.isDirectory() || directory.isSymbolicLink()) {
    throw new Error("Runtime path must be a real directory, not a symlink");
  }
  if (paths.unixSocket && (directory.mode & 0o077) !== 0) {
    throw new Error("Runtime directory must have private permissions (0700)");
  }
}

async function checkWindowsTaskDatabase(root: string): Promise<void> {
  try {
    await inspectSqliteOutbox(
      { root, directory: root, database: join(root, "task-state.sqlite") },
      true,
    );
  } catch (cause) {
    let closedRejection = false;
    try {
      closedRejection = await isClosedWindowsRuntimePrivacyRejection(cause);
    } catch {
      // A diagnostic lookup must not replace the original failure.
    }
    const error = new Error(
      closedRejection
        ? describeStartupDiagnostic({ version: 1, kind: "runtime_directory" }, root)
        : "本次后台启动时任务库安全检查未能确认；请检查数据目录及任务库文件，保留已有数据。",
      { cause },
    );
    if (closedRejection) startupDirectoryFailures.add(error);
    throw error;
  }
}

export async function startDaemon(
  dataDirectoryOrOptions?: string | DaemonOptions,
): Promise<Daemon> {
  const options: DaemonOptions =
    typeof dataDirectoryOrOptions === "string"
      ? { dataDirectory: dataDirectoryOrOptions }
      : (dataDirectoryOrOptions ?? {});
  if (options.recoverDaemonLock && process.platform !== "win32")
    throw new Error("codant serve --recover-lock is available on Windows.");
  if (options.recoverTaskStore && (process.platform !== "win32" || options.swarm !== undefined))
    throw new Error("codant serve --recover-task-store requires the default Windows daemon.");
  const originalDataDirectory = dataRoot(options.dataDirectory);
  if (process.platform === "win32") {
    try {
      inspectWindowsStartupDirectory(runtimePaths(originalDataDirectory).directory);
    } catch (cause) {
      const error = new Error(
        describeStartupDiagnostic({ version: 1, kind: "runtime_directory" }, originalDataDirectory),
        { cause },
      );
      startupDirectoryFailures.add(error);
      throw error;
    }
  }
  await prepareWindowsDataRootForWrite(originalDataDirectory);
  const logs = new RuntimeLogs(originalDataDirectory);
  const restore = options.captureStderr ? captureDaemonDiagnostics(logs) : () => undefined;
  const closeLogs = async (): Promise<void> => {
    await logs.close();
    restore();
  };
  logs.daemon("starting");
  try {
    return await startOwnedDaemon(
      { ...options, dataDirectory: originalDataDirectory },
      logs,
      closeLogs,
    );
  } catch (error) {
    if (!logs.physicallyClosed) logs.daemon("startup_failed");
    const confirm = async (): Promise<void> => {
      if (error instanceof DaemonCloseError) await error.confirmClose();
      await closeLogs();
    };
    if (error instanceof DaemonCloseError) throw new DaemonCloseError([error], confirm, error);
    try {
      await closeLogs();
    } catch (failure) {
      try {
        logs.shutdownDiagnostic({
          component: "shutdown",
          resource: "logs",
          phase: "close",
          reason: "rejected",
        });
      } catch {
        // Preserve both original startup and log-close failures.
      }
      throw new DaemonCloseError([error, failure], confirm, error);
    }
    try {
      const depth = commandRuleStartupFailureDepth(
        error,
        join(originalDataDirectory, "permissions", "command-rules.sqlite"),
      );
      if (error instanceof Error && depth !== undefined) startupPathFailures.set(error, depth);
    } catch {
      // A diagnostic must never replace the original startup failure.
    }
    throw error;
  }
}

async function startOwnedDaemon(
  options: DaemonOptions,
  logs: RuntimeLogs,
  closeLogs: () => Promise<void>,
): Promise<Daemon> {
  const shutdownDiagnostic = (
    resource: ShutdownDiagnostic["resource"],
    phase: ShutdownDiagnostic["phase"],
    reason: ShutdownDiagnostic["reason"],
    resourcesConfirmed?: boolean,
  ): void => {
    try {
      logs.shutdownDiagnostic({
        component: "shutdown",
        resource,
        phase,
        reason,
        ...(resourcesConfirmed === undefined ? {} : { resourcesConfirmed }),
      });
    } catch {
      // Diagnostics cannot replace an original close failure or change lock ownership.
    }
  };
  if (
    options.swarm?.network !== undefined &&
    options.swarm.httpProxy !== undefined &&
    options.swarm.httpProxy !== options.swarm.network.proxy
  )
    throw new Error("Injected proxy must belong to the original network owner");
  if (
    options.swarm?.networkLog !== undefined &&
    (options.swarm.network === undefined ||
      options.swarm.networkLog.ownerId !== options.swarm.network.ownerId ||
      options.swarm.networkLog.policyId !== options.swarm.network.policyId)
  )
    throw new Error("Injected decision log must belong to the original network owner");
  const paths = runtimePaths(options.dataDirectory);
  await prepareDirectory(paths);
  const root = dataRoot(options.dataDirectory);
  const windowsDefault = process.platform === "win32" && options.swarm === undefined;
  const deferredDatabaseCheck =
    windowsDefault &&
    (options.recoverTaskStore === true || hasPendingWindowsTaskStoreRecovery(root));
  if (windowsDefault && !deferredDatabaseCheck) await checkWindowsTaskDatabase(root);
  const instanceId = logs.runtimeId;
  const owner = JSON.stringify({ pid: process.pid, instanceId });
  const lock = await acquireRuntimeDaemonLock(paths, owner, options.recoverDaemonLock === true);
  let lockReleased = false;
  const releaseOriginalLock = async (): Promise<void> => {
    if (lockReleased) return;
    await lock.release();
    lockReleased = true;
  };
  let storageFailure: Error | undefined;
  let startupPending = true;
  let startupReady = false;
  let previousCloseFailed = false;
  let closeOnFatal: (() => Promise<void>) | undefined = undefined;
  const report = (message: string): void => {
    try {
      process.stderr.write(message);
    } catch {
      // Diagnostics must not interrupt shutdown or create an unhandled rejection.
    }
  };
  const onFatal = (error: Error): void => {
    if (storageFailure) return;
    storageFailure = error;
    logs.daemon("storage_failed");
    if (!startupPending)
      void closeOnFatal?.().catch((failure: unknown) => {
        report(`Daemon storage shutdown failed: ${String(failure)}\n`);
      });
  };
  const defaultSwarm =
    options.swarm !== undefined
      ? {
          swarm: { ...options.swarm, logs },
          close: undefined,
          resourcesConfirmed: undefined,
          hasActiveWork: false,
        }
      : await (async () => {
          if (windowsDefault) {
            const recovered = await prepareWindowsTaskStoreRecovery(
              root,
              options.recoverTaskStore === true,
            );
            if (deferredDatabaseCheck || recovered) await checkWindowsTaskDatabase(root);
          }
          return createDefaultSwarm(
            options.dataDirectory,
            onFatal,
            options.skillGithubImporterHost,
            logs,
            options.checkerHostSource,
          );
        })().catch(async (error: unknown) => {
          logs.daemon("startup_failed");
          const pending: unknown[] = [error];
          let original: DefaultSwarmCloseError | undefined;
          for (let read = 0; read < 32 && pending.length > 0; read++) {
            const next = pending.pop();
            if (next instanceof DefaultSwarmCloseError) {
              original = next;
              break;
            }
            if (next instanceof AggregateError) pending.push(...next.errors.slice(0, 16));
          }
          const confirm = async (): Promise<void> => {
            const failures: unknown[] = [];
            if (original && !original.resourcesConfirmed) {
              try {
                await original.confirmClose();
              } catch (cause) {
                shutdownDiagnostic("swarm", "close", "rejected");
                failures.push(cause);
              }
            }
            if (
              error instanceof WindowsTaskStoreRecoveryCloseError ||
              (original && !original.resourcesConfirmed)
            )
              failures.push(new Error("原启动资源未确认，daemon锁保持归属"));
            else {
              let resource: "logs" | "lock" = "logs";
              try {
                await closeLogs();
                resource = "lock";
                await releaseOriginalLock();
              } catch (cause) {
                shutdownDiagnostic(resource, "close", "rejected");
                failures.push(cause);
              }
            }
            if (failures.length > 0)
              throw new DaemonCloseError([error, ...failures], confirm, error);
          };
          if (
            error instanceof WindowsTaskStoreRecoveryCloseError ||
            (original && !original.resourcesConfirmed)
          )
            throw new DaemonCloseError([error], confirm, error);
          await confirm();
          throw error;
        });
  const { swarm } = defaultSwarm;
  const sessionInputs = new SessionInputTransferPool();
  const sessionOutputBudget = new SessionOutputBudget();
  const sockets = new Set<Socket>();
  // —— 空闲自退（DDD10）：关窗=停止；进行中的围猎/轮次跑完后再退。 ——
  const idleExitMs = options.idleExitMs ?? 30_000;
  let idleTimer: NodeJS.Timeout | undefined;
  const hasActiveWork = (): boolean => {
    if (
      defaultSwarm.hasActiveWork ||
      swarm.modelClient?.hasActiveWork ||
      swarm.modelSetup?.hasActiveWork
    )
      return true;
    if (swarm.scoutRuntime?.hasActiveWork?.()) return true;
    if ((swarm.scoutRuntime?.sessions.activeTurns ?? 0) > 0) return true;
    // Idle sessions own no task card. Only the resident queen is excluded from runtime work.
    const residentTasks = new Set(swarm.queen === undefined ? [] : [swarm.queen.taskId]);
    return swarm.bus.hasActiveWork(residentTasks);
  };
  const cancelIdleExit = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  let idleClosing = false;
  const scheduleIdleExit = (): void => {
    if (idleExitMs <= 0 || idleClosing || idleTimer !== undefined) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (sockets.size > 0) return;
      try {
        if (hasActiveWork()) {
          scheduleIdleExit();
          return;
        }
      } catch (error) {
        if (!(error instanceof BusStorageError)) throw error;
        try {
          swarm.onFatal?.(error);
        } catch (failure) {
          report(`Storage failure handler failed: ${String(failure)}\n`);
        }
        onFatal(error);
        return;
      }
      void closeDaemon().catch(() => undefined);
    }, idleExitMs);
    idleTimer.unref();
  };
  // allowHalfOpen：客户端半关闭后本侧写通道保持，可继续推送（桥的 B06 语义）。
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (idleClosing || storageFailure || sockets.size >= 64) {
      socket.destroy();
      return;
    }
    cancelIdleExit();
    sockets.add(socket);
    // acceptConnection drains accepted RPCs and writes after EOF; background work stays owned by daemon.
    socket.once("close", () => {
      sockets.delete(socket);
      if (sockets.size === 0) scheduleIdleExit();
    });
    acceptConnection(socket, instanceId, swarm, {
      sessionInputs,
      sessionOutputBudget,
      requestShutdown: closeDaemon,
      isStopping: () => idleClosing,
    });
  });
  let transportClosed = false;
  server.once("close", () => {
    transportClosed = true;
  });

  let closing: Promise<void> | undefined;
  let completed: () => void = () => undefined;
  let failed: (error: unknown) => void = () => undefined;
  const closed = new Promise<void>((resolve, reject) => {
    completed = resolve;
    failed = reject;
  });
  // Callers may ignore lifecycle observation, but subscribers still receive its failure.
  void closed.catch(() => undefined);
  const closeDaemon = (): Promise<void> => {
    if (!idleClosing) logs.daemon("closing");
    idleClosing = true;
    if (closing) return closing;
    let stopped!: () => void;
    let defaultClosing: Promise<void> | undefined;
    const failures: unknown[] = [];
    let injectedConfirmed = true;
    let sessionInputsConfirmed = true;
    const originalClose = new Promise<void>((resolve) => {
      stopped = resolve;
    }).then(async () => {
      const attempt = async (
        resource: ShutdownDiagnostic["resource"],
        phase: ShutdownDiagnostic["phase"],
        dispose: () => void | Promise<void>,
      ): Promise<void> => {
        try {
          await dispose();
        } catch (error) {
          if (!defaultSwarm.close) injectedConfirmed = false;
          shutdownDiagnostic(resource, phase, "rejected");
          failures.push(error);
        }
      };
      if (defaultSwarm.close) await attempt("swarm", "close", () => defaultClosing);
      else {
        await attempt("scout", "drain", () => swarm.scoutRuntime?.drain?.());
        await attempt("mcp", "drain", () => swarm.mcpManager?.drain());
        await attempt(swarm.network === undefined ? "http_proxy" : "network", "drain", () =>
          swarm.network === undefined ? swarm.httpProxy?.drain() : swarm.network.drain(),
        );
        await attempt("network_log", "drain", () => swarm.networkLog?.drain());
        await attempt("model_setup", "drain", () => swarm.modelSetup?.drain());
        if (swarm.networkLog?.failure !== undefined) {
          shutdownDiagnostic("network_log", "verify", "rejected");
          failures.push(swarm.networkLog.failure);
        }
        await attempt("model_client", "drain", () => swarm.modelClient?.drain());
      }
      // Server close can precede the original sockets' physical close events.
      const socketCloses = Promise.allSettled(
        [...sockets].map(
          (socket) =>
            new Promise<void>((resolve, reject) => {
              const cleanup = (): void => {
                clearTimeout(timer);
                socket.removeListener("close", confirmed);
              };
              const confirmed = (): void => {
                cleanup();
                resolve();
              };
              const timer = setTimeout(() => {
                cleanup();
                reject(new Error("Original daemon socket close remains unconfirmed"));
              }, 2000);
              socket.once("close", confirmed);
              try {
                socket.destroy();
              } catch (error) {
                cleanup();
                reject(error);
              }
            }),
        ),
      );
      if (!transportClosed)
        await attempt(
          "transport",
          "close",
          () =>
            new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
            }),
        );
      const socketResults = await socketCloses;
      for (const result of socketResults)
        if (result.status === "rejected") {
          shutdownDiagnostic("transport", "close", "rejected");
          failures.push(result.reason);
        }
      const resourcesConfirmed = defaultSwarm.close
        ? defaultSwarm.resourcesConfirmed === true
        : injectedConfirmed &&
          (swarm.network === undefined || swarm.network.state === "closed") &&
          (swarm.networkLog === undefined || swarm.networkLog.snapshot.state === "closed") &&
          !swarm.modelClient?.hasActiveWork &&
          !swarm.modelSetup?.hasActiveWork &&
          !swarm.scoutRuntime?.hasActiveWork?.() &&
          (swarm.scoutRuntime?.sessions.activeTurns ?? 0) === 0;
      if (
        resourcesConfirmed &&
        sessionInputsConfirmed &&
        socketResults.every((result) => result.status === "fulfilled") &&
        transportClosed &&
        sockets.size === 0
      ) {
        logs.daemon("resources_closed");
        await attempt("logs", "close", closeLogs);
        if (logs.physicallyClosed) await attempt("lock", "close", releaseOriginalLock);
      } else failures.push(new Error("原网络或daemon资源未确认，原锁保持归属"));
      if (failures.length > 0 || storageFailure) {
        const confirmed =
          resourcesConfirmed &&
          sessionInputsConfirmed &&
          socketResults.every((result) => result.status === "fulfilled") &&
          transportClosed &&
          sockets.size === 0 &&
          logs.physicallyClosed &&
          lockReleased;
        shutdownDiagnostic(
          "daemon",
          "verify",
          storageFailure ? "fatal" : confirmed ? "rejected" : "unconfirmed",
          confirmed,
        );
      }
      if (failures.length > 0) {
        logs.daemon("close_failed");
        throw new DaemonCloseError(failures, closeDaemon);
      }
    });
    const trackedClose = originalClose.catch((error: unknown) => {
      previousCloseFailed = true;
      if (closing === trackedClose) closing = undefined;
      throw error;
    });
    closing = trackedClose;
    void trackedClose.then(() => (storageFailure ? failed(storageFailure) : completed()), failed);
    cancelIdleExit();
    try {
      swarm.network?.close();
    } catch (error) {
      if (!defaultSwarm.close) injectedConfirmed = false;
      shutdownDiagnostic("network", "stop", "rejected");
      failures.push(error);
    }
    try {
      swarm.networkLog?.close();
    } catch (error) {
      if (!defaultSwarm.close) injectedConfirmed = false;
      shutdownDiagnostic("network_log", "stop", "rejected");
      failures.push(error);
    }
    try {
      sessionInputs.close();
    } catch (error) {
      sessionInputsConfirmed = false;
      shutdownDiagnostic("session_inputs", "stop", "rejected");
      failures.push(error);
    }
    if (defaultSwarm.close) {
      try {
        defaultClosing = defaultSwarm.close(
          () =>
            startupReady &&
            !storageFailure &&
            !previousCloseFailed &&
            sessionInputsConfirmed &&
            failures.length === 0 &&
            swarm.networkLog?.failure === undefined,
        );
      } catch (error) {
        shutdownDiagnostic("swarm", "close", "rejected");
        failures.push(error);
      }
    } else {
      // Injected dependencies keep their own database ownership.
      for (const [resource, dispose] of [
        ["swarm_hub", () => swarm.swarmHub?.dispose()],
        ["scout", () => swarm.scoutRuntime?.stop?.()],
        ["queen", () => swarm.queen?.stopReaper()],
        ["mcp", () => swarm.mcpManager?.close()],
        ["http_proxy", () => (swarm.network === undefined ? swarm.httpProxy?.close() : undefined)],
      ] as const) {
        try {
          dispose();
        } catch (error) {
          injectedConfirmed = false;
          shutdownDiagnostic(resource, "stop", "rejected");
          failures.push(error);
        }
      }
    }
    stopped();
    return trackedClose;
  };
  closeOnFatal = closeDaemon;

  try {
    if (storageFailure) throw storageFailure;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.endpoint, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    if (storageFailure) throw storageFailure;
    if (paths.unixSocket) await chmod(paths.endpoint, 0o600);
    if (storageFailure) throw storageFailure;
  } catch (error) {
    startupPending = false;
    logs.daemon("startup_failed");
    const primary = storageFailure ?? error;
    try {
      await closeDaemon();
    } catch (cleanupError) {
      throw new DaemonCloseError([primary, cleanupError], closeDaemon, primary);
    }
    throw primary;
  }
  startupPending = false;
  logs.daemon("ready");
  startupReady = true;

  return {
    instanceId,
    endpoint: paths.endpoint,
    closed,
    close: closeDaemon,
  };
}
