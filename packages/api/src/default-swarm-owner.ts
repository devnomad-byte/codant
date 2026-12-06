import type { RuntimeLogs } from "./runtime-logs.js";
import type { ShutdownDiagnostic } from "./log-protocol.js";
import type { SandboxDiagnostics } from "./sandbox-diagnostics.js";
import type { CommandRuleStore } from "@codant/core/command-rules";
import type { QueenAnt, TaskChangeStore, HuntCheckerHostSource } from "@codant/core/ant";
import type { McpManager } from "@codant/core/mcp";
import type { HookEngine } from "@codant/core/hooks";
import type { CompactionAudit, JobQueue, MemoryStore } from "@codant/core/memory";
import type { HttpConnectProxy, NetworkAccess, SandboxRuntime } from "@codant/core/sandbox";
import { BusError, BusStorageError } from "@codant/core/bus";
import type { TaskStore } from "@codant/core/bus";
import { ModelDiscoveryFailure } from "@codant/core/model";
import type { DiscoverReport, ModelBudgetOwner, ModelClient } from "@codant/core/model";

import type { SwarmHub } from "./swarm-hub.js";
import type { ScoutRuntime } from "./scout.js";
import type { ScoutTaskHistory } from "./scout-task-history.js";
import type { ExecRuntime } from "./exec-runtime.js";
import type { ExecTransferPool } from "./exec-transfer.js";
import type { MemoryDegradedNotice } from "./scout-memory.js";
import type { HuntArtifactInventory } from "./hunt-artifact-inventory.js";
import { redactEventText } from "./event-redaction.js";
import type { NetworkDecisionLog } from "./network-log.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import type { SessionQueueCoordinator } from "./session-queue-coordinator.js";
import type { ModelSetupOwner } from "./model-setup-owner.js";

/** A failed shutdown retains the original owner through its explicit close capability. */
export class DefaultSwarmCloseError extends AggregateError {
  constructor(
    errors: unknown[],
    readonly confirmClose: () => Promise<void>,
    cause?: unknown,
    private readonly isConfirmed: () => boolean = () => false,
  ) {
    super(errors, "Default swarm shutdown failed", cause === undefined ? undefined : { cause });
  }
  get resourcesConfirmed(): boolean {
    return this.isConfirmed();
  }
}

/** Resources constructed by the default factory, including partial startup. */
export class DefaultSwarmOwner {
  commandRules: CommandRuleStore | undefined;
  commandRuleCreation: { drain(): Promise<void> } | undefined;
  inputQueue: SessionQueueRuntime | undefined;
  inputCoordinator: SessionQueueCoordinator | undefined;
  timer: NodeJS.Timeout | undefined;
  sweepTimer: NodeJS.Timeout | undefined;
  swarmHub: SwarmHub | undefined;
  scoutRuntime: ScoutRuntime | undefined;
  execRuntime: ExecRuntime | undefined;
  execTransfers: ExecTransferPool | undefined;
  queen: QueenAnt | undefined;
  mcpManager: McpManager | undefined;
  hooks: HookEngine | undefined;
  httpProxy: HttpConnectProxy | undefined;
  network: NetworkAccess | undefined;
  sandbox: SandboxRuntime | undefined;
  sandboxDiagnostics: SandboxDiagnostics | undefined;
  networkLog: NetworkDecisionLog | undefined;
  memory: MemoryStore | undefined;
  jobQueue: JobQueue | undefined;
  compactionAudit: CompactionAudit | undefined;
  taskStore: TaskStore | undefined;
  artifactInventory: HuntArtifactInventory | undefined;
  taskHistory: ScoutTaskHistory | undefined;
  changes: TaskChangeStore | undefined;
  budgetOwner: ModelBudgetOwner | undefined;
  modelClient: ModelClient | undefined;
  modelSetup: ModelSetupOwner | undefined;
  checkerHostSource: HuntCheckerHostSource | undefined;
  #closing: Promise<void> | undefined;
  #stopping = false;
  #resourcesConfirmed = false;
  #closeFailed = false;
  #modelDiscovery: Promise<void> | undefined;
  #modelDiscoveryController: AbortController | undefined;
  #modelDiscoveryPending = false;
  #modelDiscoveryUnconfirmed = false;
  #fatal: BusStorageError | undefined;
  readonly #fatalCleanupErrors: unknown[] = [];
  #resident:
    | { queen: QueenAnt; retire: () => void; attempted: boolean; failed: boolean; error?: unknown }
    | undefined;

  constructor(
    private readonly onFatal?: (error: Error) => void,
    private readonly logs?: RuntimeLogs,
  ) {}

  throwIfFailed(): void {
    if (this.#fatal) throw this.#fatal;
  }

  /** The factory retains the exact resident and lease it created; never look it up by title. */
  retainResident(queen: QueenAnt, retire: () => void): void {
    if (this.#stopping || this.queen !== queen || this.#resident !== undefined)
      throw new Error("蚁后常驻任务归属不符，未登记关闭能力。");
    this.#resident = { queen, retire, attempted: false, failed: false };
  }

  /** One trusted startup operation; shutdown owns its exact promise and cancellation. */
  startModelDiscovery(
    prepare: (signal: AbortSignal) => Promise<void>,
    operation: (signal: AbortSignal) => Promise<readonly DiscoverReport[]>,
  ): void {
    if (this.#stopping || this.#modelDiscovery !== undefined)
      throw new Error("原启动模型发现准入已关闭");
    const controller = new AbortController();
    this.#modelDiscoveryController = controller;
    const original = Promise.resolve().then(async () => {
      try {
        if (controller.signal.aborted) return;
        // Waiting for startup admission is cancellable preparation, not active work.
        await prepare(controller.signal);
        if (controller.signal.aborted || this.#stopping) return;
        this.#modelDiscoveryPending = true;
        const reports = await operation(controller.signal);
        if (reports.some((report) => report.status === "failed"))
          this.#report("启动模型发现未完成；请使用 codant model discover 检查所选服务与鉴权。\n");
      } catch (error) {
        if (error instanceof ModelDiscoveryFailure && error.streamUnconfirmed) {
          this.#modelDiscoveryUnconfirmed = true;
          this.#report("原模型发现流关闭未确认；daemon 保留原发现 owner。\n");
          throw error;
        }
        if (!controller.signal.aborted)
          this.#report("启动模型发现未完成；请使用 codant model discover 检查配置与服务。\n");
      } finally {
        this.#modelDiscoveryPending = false;
      }
    });
    this.#modelDiscovery = original;
    // Observe rejection without replacing the original operation awaited by shutdown.
    void original.catch(() => undefined);
  }

  #stopModelDiscovery(): void {
    this.#modelDiscoveryController?.abort();
  }

  async #drainModelDiscovery(): Promise<void> {
    await this.#modelDiscovery;
  }

  get hasActiveWork(): boolean {
    return (
      this.#modelDiscoveryPending ||
      this.#modelDiscoveryUnconfirmed ||
      (this.inputQueue?.hasActiveWork ?? false) ||
      (this.inputCoordinator?.hasActiveWork ?? false) ||
      (this.modelClient?.hasActiveWork ?? false) ||
      (this.modelSetup?.hasActiveWork ?? false) ||
      (this.checkerHostSource?.hasActiveWork ?? false) ||
      (this.changes?.hasActiveWork ?? false) ||
      (this.sandbox?.hasActiveWork ?? false)
    );
  }

  readonly handleFatal = (error: unknown): void => {
    if (!(error instanceof BusStorageError) || this.#fatal) return;
    this.#fatal = error;
    for (const [resource, stop] of [
      ["input_coordinator", () => this.inputCoordinator?.stop()],
      ["input_queue", () => this.inputQueue?.stop()],
      ["model_discovery", () => this.#stopModelDiscovery()],
      ["model_setup", () => this.modelSetup?.stop()],
      ["checker_host", () => this.checkerHostSource?.stop()],
      ["sandbox", () => this.sandbox?.stop()],
      ["sandbox_diagnostics", () => this.sandboxDiagnostics?.stop()],
      ["network", () => this.network?.close()],
      ["network_log", () => this.networkLog?.close()],
      ["queen", () => this.queen?.close()],
      ["exec", () => this.execRuntime?.stop()],
      ["exec_transfers", () => this.execTransfers?.close()],
      ["scout", () => this.scoutRuntime?.stop()],
    ] as const) {
      try {
        stop();
      } catch (failure) {
        this.#diagnostic(resource, "stop", "rejected");
        this.#fatalCleanupErrors.push(failure);
      }
    }
    this.#report(`Task storage failed; stopping daemon: ${error.message}\n`);
    void this.close().catch((failure: unknown) => {
      this.#report(`Task storage shutdown failed: ${String(failure)}\n`);
    });
    try {
      this.onFatal?.(error);
    } catch (failure) {
      this.#diagnostic("daemon", "stop", "rejected");
      this.#fatalCleanupErrors.push(failure);
    }
  };

  readonly handleQueenError = (error: unknown): void => {
    if (error instanceof BusStorageError) this.handleFatal(error);
    else this.#report(`Idle ant resources remain owned: ${String(error)}\n`);
  };

  readonly handleMemoryDegraded = (notice: MemoryDegradedNotice): void => {
    const failure = notice.failure;
    this.logs?.memoryDiagnostic({
      component: "memory",
      reason: notice.reason,
      ...(failure === undefined
        ? {}
        : {
            failure: {
              kind: failure.kind,
              jobId: failure.jobId,
              runId: failure.runId,
              reason: failure.reason,
            },
          }),
    });
    if (failure?.modelDetail !== undefined)
      this.logs?.memoryDetail({
        kind: failure.kind,
        jobId: failure.jobId,
        runId: failure.runId,
        reason: failure.reason,
        ...failure.modelDetail,
      });
    this.#report(
      `Memory scheduling ${notice.reason}: ${redactEventText(notice.message).slice(0, 1024)}\n`,
    );
  };

  #report(message: string): void {
    try {
      process.stderr.write(message);
    } catch {
      // A broken diagnostic stream must not prevent shutdown or notification.
    }
  }

  #diagnostic(
    resource: ShutdownDiagnostic["resource"],
    phase: ShutdownDiagnostic["phase"],
    reason: ShutdownDiagnostic["reason"],
    resourcesConfirmed?: boolean,
  ): void {
    try {
      this.logs?.shutdownDiagnostic({
        component: "shutdown",
        resource,
        phase,
        reason,
        ...(resourcesConfirmed === undefined ? {} : { resourcesConfirmed }),
      });
    } catch {
      // Diagnostic failures cannot replace the original resource error or stop its close.
    }
  }

  get closing(): boolean {
    return this.#stopping;
  }
  /** Host-only physical confirmation; retained fatal causes are reported separately. */
  get resourcesConfirmed(): boolean {
    return this.#resourcesConfirmed;
  }

  close(normalShutdown?: () => boolean): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#stopping = true;
    this.#resourcesConfirmed = false;
    let stopsConfirmed = true;
    let stopped!: () => void;
    const failures: unknown[] = [...this.#fatalCleanupErrors];
    const normalShutdownConfirmed = (): boolean => {
      if (
        this.#closeFailed ||
        normalShutdown === undefined ||
        this.networkLog?.failure !== undefined
      )
        return false;
      try {
        return normalShutdown() === true;
      } catch {
        return false;
      }
    };
    const resident = this.#resident;
    const quiesceResident =
      resident !== undefined &&
      this.queen === resident.queen &&
      !this.#fatal &&
      normalShutdownConfirmed();
    let queenCloseAttempted = false;
    const originalClose = new Promise<void>((resolve) => {
      stopped = resolve;
    })
      .then(async () => {
        let drainsConfirmed = true;
        for (const [resource, drain] of [
          ["command_rules", () => this.commandRuleCreation?.drain()],
          ["model_discovery", () => this.#drainModelDiscovery()],
          ["queen", () => this.queen?.drain()],
          ["exec", () => this.execRuntime?.drain()],
          [
            this.scoutRuntime === undefined ? "task_history" : "scout",
            () =>
              this.scoutRuntime === undefined
                ? this.taskHistory?.drain()
                : this.scoutRuntime.drain(),
          ],
          ["exec", () => this.execRuntime?.drain()],
          ["artifact_inventory", () => this.artifactInventory?.drain()],
          ["changes", () => this.changes?.drain()],
          ["input_coordinator", () => this.inputCoordinator?.drain()],
          ["checker_host", () => this.checkerHostSource?.drain()],
        ] as const) {
          try {
            await drain();
          } catch (error) {
            drainsConfirmed = false;
            this.#diagnostic(resource, "drain", "rejected");
            failures.push(error);
          }
        }
        let resourcesConfirmed =
          stopsConfirmed &&
          drainsConfirmed &&
          !this.#modelDiscoveryPending &&
          !this.#modelDiscoveryUnconfirmed &&
          !this.queen?.hasActiveWork &&
          !this.execRuntime?.hasActiveWork &&
          !this.scoutRuntime?.hasActiveWork() &&
          !this.taskHistory?.hasActiveWork &&
          !this.changes?.hasActiveWork &&
          (this.artifactInventory === undefined || this.artifactInventory.resourcesConfirmed);
        for (const [resource, drain] of [
          ["sandbox", () => this.sandbox?.drain()],
          ["sandbox_diagnostics", () => this.sandboxDiagnostics?.drain()],
          ["hooks", () => this.hooks?.drain()],
          ["mcp", () => this.mcpManager?.drain()],
          [
            this.network === undefined ? "http_proxy" : "network",
            () => (this.network === undefined ? this.httpProxy?.drain() : this.network.drain()),
          ],
          ["network_log", () => this.networkLog?.drain()],
          ["memory", () => this.memory?.drain()],
          ["model_setup", () => this.modelSetup?.drain()],
          ["model_client", () => this.modelClient?.drain()],
        ] as const) {
          try {
            await drain();
          } catch (error) {
            resourcesConfirmed = false;
            this.#diagnostic(resource, "drain", "rejected");
            failures.push(error);
          }
        }
        if (this.hasActiveWork) resourcesConfirmed = false;
        if (
          resourcesConfirmed &&
          !this.#fatal &&
          failures.length === 0 &&
          normalShutdownConfirmed() &&
          this.modelClient !== undefined &&
          this.scoutRuntime !== undefined
        ) {
          try {
            await this.scoutRuntime.settleMemoryShutdownUnsent(
              this.modelClient,
              () =>
                resourcesConfirmed &&
                stopsConfirmed &&
                drainsConfirmed &&
                !this.#fatal &&
                failures.length === 0 &&
                normalShutdownConfirmed() &&
                !this.hasActiveWork,
            );
          } catch (error) {
            resourcesConfirmed = false;
            this.#diagnostic("memory", "drain", "rejected");
            failures.push(error);
          }
        }
        if (resourcesConfirmed) {
          try {
            await this.inputQueue?.close();
          } catch (error) {
            this.#diagnostic("input_queue", "close", "rejected");
            failures.push(error);
          }
          resourcesConfirmed &&= this.inputQueue === undefined || this.inputQueue.physicallyClosed;
        }
        if (
          resourcesConfirmed &&
          failures.length === 0 &&
          !this.#fatal &&
          normalShutdownConfirmed() &&
          resident !== undefined &&
          this.queen === resident.queen &&
          !resident.attempted
        ) {
          // A failed or unconfirmed commit is never retried on this owner.
          resident.attempted = true;
          try {
            resident.retire();
          } catch (error) {
            resident.failed = true;
            resident.error = error;
          }
        }
        if (resident?.failed) {
          const rejected = resident.error instanceof BusError;
          if (!rejected) resourcesConfirmed = false;
          this.#diagnostic("queen", "close", rejected ? "rejected" : "unconfirmed");
          failures.push(resident.error);
        }
        queenCloseAttempted = true;
        try {
          if (quiesceResident) resident.queen.close();
          else this.queen?.close();
        } catch (error) {
          resourcesConfirmed = false;
          this.#diagnostic("queen", "close", "rejected");
          failures.push(error);
        }
        if (!resourcesConfirmed) failures.push(new Error("原资源排空未确认，数据库保持打开。"));
        for (const [resource, dispose] of resourcesConfirmed
          ? ([
              ["job_queue", () => this.jobQueue?.close()],
              ["compaction_audit", () => this.compactionAudit?.close()],
              ["memory", () => this.memory?.close()],
              ["task_store", () => this.taskStore?.close()],
              ["command_rules", () => this.commandRules?.close()],
            ] as const)
          : []) {
          try {
            dispose();
          } catch (error) {
            resourcesConfirmed = false;
            this.#diagnostic(resource, "close", "rejected");
            failures.push(error);
          }
        }
        this.#resourcesConfirmed = resourcesConfirmed;
        if (this.networkLog?.failure !== undefined) {
          this.#diagnostic("network_log", "verify", "rejected");
          failures.push(this.networkLog.failure);
        }
        if (failures.length > 0 || this.#fatal) {
          this.#diagnostic(
            "swarm",
            "verify",
            this.#fatal ? "fatal" : resourcesConfirmed ? "rejected" : "unconfirmed",
            resourcesConfirmed,
          );
          throw new DefaultSwarmCloseError(
            this.#fatal ? [this.#fatal, ...failures] : failures,
            () => this.close(),
            this.#fatal,
            () => this.#resourcesConfirmed,
          );
        }
      })
      .catch((error: unknown) => {
        // A later explicit shutdown retries retained resources; the daemon stays stopped.
        this.#closeFailed = true;
        if (this.#closing === originalClose) this.#closing = undefined;
        if (quiesceResident && !queenCloseAttempted) {
          try {
            resident.queen.close();
          } catch (closeError) {
            this.#diagnostic("queen", "close", "unconfirmed");
            throw new AggregateError([error, closeError], "蚁后关闭及原关闭过程均未确认", {
              cause: error,
            });
          }
        }
        throw error;
      });
    this.#closing = originalClose;
    for (const [resource, dispose] of [
      ["input_coordinator", () => this.inputCoordinator?.stop()],
      ["input_queue", () => this.inputQueue?.stop()],
      ["model_discovery", () => this.#stopModelDiscovery()],
      ["model_setup", () => this.modelSetup?.stop()],
      ["checker_host", () => this.checkerHostSource?.stop()],
      ["sandbox", () => this.sandbox?.stop()],
      ["sandbox_diagnostics", () => this.sandboxDiagnostics?.stop()],
      ["network", () => this.network?.close()],
      ["network_log", () => this.networkLog?.close()],
      ["budget", () => this.budgetOwner?.close()],
      ["timer", () => clearInterval(this.timer)],
      ["sweep_timer", () => clearInterval(this.sweepTimer)],
      ["swarm_hub", () => this.swarmHub?.dispose()],
      ["queen", () => (quiesceResident ? resident.queen.quiesce() : this.queen?.close())],
      ["exec", () => this.execRuntime?.stop()],
      ["exec_transfers", () => this.execTransfers?.close()],
      ["scout", () => this.scoutRuntime?.stop()],
      ["artifact_inventory", () => this.artifactInventory?.stop()],
      ["changes", () => this.changes?.stop()],
      ["hooks", () => this.hooks?.close()],
      ["mcp", () => this.mcpManager?.close()],
      ["http_proxy", () => (this.network === undefined ? this.httpProxy?.close() : undefined)],
    ] as const) {
      try {
        dispose();
      } catch (error) {
        stopsConfirmed = false;
        this.#diagnostic(resource, "stop", "rejected");
        failures.push(error);
      }
    }
    stopped();
    return originalClose;
  }
}
