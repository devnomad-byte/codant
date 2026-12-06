import { isAbsolute, join, relative, sep } from "node:path";

import type { PheromoneBus } from "../bus/bus.js";
import { BusError } from "../bus/signals.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { ModelClient } from "../model/client.js";
import type { ModelBudgetOwner } from "../model/token-budget.js";
import type { ToolSpec } from "../model/types.js";
import type { Mailbox } from "./mailbox.js";
import type { DelegateBridge } from "./delegate.js";
import type { CollaborationBridge } from "./collaboration.js";
import { SkillExecution } from "../skills/execution.js";
import { SkillTools } from "../skills/skill-tools.js";
import { SkillPackageTools } from "../skills/package-tools.js";
import type { McpManager } from "../mcp/index.js";
import type { PermissionMode } from "./permission.js";
import type { ScoutLimits } from "./scout.js";
import { toolReadObserverFailure } from "./tool-step.js";
import type { TaskToolCapture } from "./tool-step.js";
import type { ExecPolicyManager } from "../sandbox/policy-manager.js";
import { TurnEmitter } from "./events.js";
import { TurnInterrupted } from "./interrupt.js";
import { ReadFileState } from "./scout.js";
import { runWorkerMessage } from "./worker-message.js";
import { ImageFiles } from "./image-files.js";
import { sessionsDir } from "./session-history.js";
import { runWorkerTask } from "./worker-task.js";
import type { MemorySummaryProvider } from "./scout.js";
import type { GitWorkspaceContext } from "../context/git-context.js";
import { webFetchAvailability } from "../context/web-fetch-availability.js";
import {
  createTurnInterruption,
  turnInterruptionFactSchema,
  TURN_INTERRUPTION_NOTICE,
} from "../context/turn-interruption.js";
import type { WriteScopeRegistry } from "./write-scope.js";
import { hookEngine } from "../hooks.js";
import type { HookCommandExecutor, HookCommandResult, HookEngine } from "../hooks.js";
import { taskTools, workerToolSpecs as toolSpecs } from "./worker-tool-specs.js";
import { prepareMcpRound } from "./mcp-round.js";
import {
  checkBashCommandPolicy as checkBashPolicy,
  loadWorkerPolicyManager,
} from "./worker-policy.js";
import { WorkerWriteAuthority } from "./worker-write-authority.js";
import { WorkerToolExecution } from "./worker-tool-execution.js";
import { WorkerDesktopResources } from "./worker-desktop.js";
import { invokeWorkerTool } from "./worker-tool-invocation.js";
import { resolveCasteAlias, workerCaste } from "./worker-role.js";
import type { WorkerCaste } from "./worker-role.js";
import type { ToolResult } from "./tools.js";
import { ToolReadFailure, ToolReadOwner } from "./tool-read.js";
import { FilePublicationUnconfirmed } from "./edit-tools.js";
import type { RecentFileRef } from "./compact-enhanced.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import { ExecutionLease } from "./execution-lease.js";
import type {
  WorkerDeps,
  WorkerMessageInput,
  WorkerMessageResult,
  WorkerTaskOptions,
  WorkerTaskResult,
} from "./worker-types.js";
import type { ApprovalHandler } from "./worker-types.js";
export type { ApprovalRequest, ApprovalDecision, ApprovalHandler } from "./worker-types.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import { WorkerExecutionRoot } from "./worker-execution-root.js";
import { WorkerLifecycleHooks } from "./worker-lifecycle-hooks.js";
import { WorkerTurnHooks } from "./worker-turn-hooks.js";
import type { LifecycleHookSource } from "./lifecycle-hook-owner.js";

/** Only this compact consumer retains the original unconfirmed read and close capability. */
export class CompactionFileReadError extends Error {
  constructor(readonly failure: NonNullable<ToolResult["readFailure"]>) {
    super(`压缩近期文件读取未确认：${String(failure.cause)}`, { cause: failure.cause });
  }
}

export function workerToolSpecs(): ToolSpec[] {
  return toolSpecs();
}

/** 工蚁（DDD07）：写入工具+审批拦截+工蚁 prompt。 */
export class WorkerAnt {
  readonly supportsGuidance = true;
  readonly supportsDesktop = true;
  readonly #desktop = new WorkerDesktopResources();
  readonly id: string;
  readonly #caste: WorkerCaste;
  readonly readFileState: ReadFileState;
  readonly readResources: ToolReadOwner;
  readonly imageFiles: ImageFiles;
  readonly #imageDirectory: string;
  readonly #bus: PheromoneBus;
  readonly #modelClient: ModelClient;
  readonly #budgetOwner: ModelBudgetOwner | undefined;
  readonly #workspaceRoot: string;
  readonly #semanticWorkspaceRoot: string;
  readonly #executionRoot: WorkerExecutionRoot;
  readonly #limits: ScoutLimits;
  readonly #getMode: (taskId?: string) => PermissionMode;
  readonly #memory: MemorySummaryProvider | undefined;
  readonly #memoryWorkspaceRoot: string;
  /** DDD17：工具活动上报（registry.setDetail 的数据源；未注入=零开销）。 */
  readonly #onToolActivity: ((detail: string) => void) | undefined;
  /** DDD20 A：hunt 中断信号；DDD20 D：蚁后邮箱（runTask 轮间注入）。 */
  readonly #signal: AbortSignal | undefined;
  #mailbox: Mailbox | undefined;
  #mailboxPath: string | undefined;
  /** DDD21 B：委派桥与父任务锚（未注入=本蚁不可拆解）。 */
  readonly #delegate: DelegateBridge | undefined;
  readonly #collaboration: CollaborationBridge | undefined;
  readonly #skills: SkillExecution;
  readonly #skillTools: SkillTools;
  readonly #skillPackages: SkillPackageTools;
  readonly #mcp: McpManager | undefined;
  /** DDD32 A：hooks payload 用的当前会话 id（runMessage 入口记录）。 */
  #currentSessionId: string | undefined;
  /** DDD20 C：本次任务改动登记（edit/write 钩子写入；hunt 结束兵蚁审查数据源）。 */
  #changed: Map<string, { backupPath?: string }>;
  /** DDD29 B：写端互斥注册表（daemon 单例注入；未注入=零校验）。 */
  #writeScope: WriteScopeRegistry | undefined;
  readonly #tools: WorkerToolExecution;
  readonly #hooks: HookEngine;
  readonly #approvalHandler: ApprovalHandler | undefined;
  readonly #sessionApproved = new Set<string>();
  #policyManager: Promise<ExecPolicyManager> | undefined;
  #sandboxManager: SandboxManager | undefined;
  readonly #sandboxRuntime: SandboxRuntime | undefined;
  readonly #sandboxNetwork: NetworkAccess | undefined;
  readonly #webFetchAvailability: ReturnType<typeof webFetchAvailability>;
  #execution: ExecutionLease | undefined;
  #turnSignal: AbortSignal | undefined;
  readonly #onFatal: ((error: Error) => void) | undefined;
  readonly #lifecycle: WorkerLifecycleHooks;

  constructor(deps: WorkerDeps) {
    this.#sandboxRuntime = deps.sandbox;
    this.#sandboxNetwork = deps.network;
    this.#webFetchAvailability = webFetchAvailability(deps.network);
    this.#caste = workerCaste(deps.caste);
    this.#hooks = deps.hooks ?? hookEngine();
    this.#bus = deps.bus;
    this.#modelClient = deps.modelClient;
    this.#budgetOwner = deps.budgetOwner;
    this.#workspaceRoot = deps.workspaceRoot;
    this.#semanticWorkspaceRoot = deps.semanticWorkspaceRoot ?? deps.workspaceRoot;
    this.#limits = deps.limits ?? {
      maxTurns: 30,
      maxToolRounds: 10,
      trailAmount: 1,
      idleTimeoutS: 600,
    };
    this.readFileState = deps.readFileState ?? new ReadFileState();
    this.readResources = deps.readResources ?? new ToolReadOwner();
    this.imageFiles = deps.imageFiles ?? new ImageFiles();
    this.#imageDirectory = deps.imageDirectory ?? sessionsDir();
    this.id = deps.id ?? `${this.#caste}-${Math.random().toString(36).slice(2, 8)}`;
    this.#executionRoot = new WorkerExecutionRoot(deps, this.id);
    const liveMode = deps.getMode ?? (() => "confirm");
    this.#getMode = (taskId) =>
      this.#executionRoot.permissionMode(
        deps.bus,
        liveMode(),
        taskId ?? this.#execution?.taskId ?? deps.delegateTaskId,
      );
    const approvalHandler = deps.approvalHandler;
    this.#approvalHandler =
      approvalHandler === undefined
        ? undefined
        : async (request) => {
            const execution = this.#execution;
            const decision = await approvalHandler({
              ...request,
              ...(execution === undefined ? {} : { taskId: execution.taskId }),
            });
            if (decision !== "approved" && decision !== "approved_for_session")
              execution?.recordApprovalDenied();
            return decision;
          };
    this.#memory = deps.memory;
    this.#memoryWorkspaceRoot = deps.memoryWorkspaceRoot ?? this.#semanticWorkspaceRoot;
    this.#onToolActivity = deps.onToolActivity;
    this.#signal = deps.signal;
    this.#onFatal = deps.onFatal;
    this.#mailbox = deps.mailbox;
    this.#mailboxPath = deps.mailboxPath;
    this.#delegate = this.#caste === "worker" ? deps.delegate : undefined;
    this.#collaboration = deps.collaboration;
    this.#skills = new SkillExecution({
      workspaceRoot: deps.skillsWorkspaceRoot ?? this.#semanticWorkspaceRoot,
      getConfig: deps.getSkillsConfig ?? (() => deps.skillsConfig),
      getScene: () => this.#execution,
      ...(deps.skillPublicationObserver === undefined
        ? {}
        : { publicationObserver: deps.skillPublicationObserver }),
      readContext: {
        owner: this.readResources,
        scope: this,
        assertCurrent: () => this.#assertCurrent(),
      },
    });
    this.#skillTools = new SkillTools(this.#skills);
    this.#skillPackages = new SkillPackageTools({
      workspaceRoot: deps.workspaceRoot,
      projectRoot: deps.skillsWorkspaceRoot ?? this.#semanticWorkspaceRoot,
      ...(deps.skillsDataDirectory === undefined
        ? {}
        : { dataDirectory: deps.skillsDataDirectory }),
      getConfig: deps.getSkillsConfig ?? (() => deps.skillsConfig),
      getScene: () => this.#execution,
      readContext: {
        owner: this.readResources,
        scope: this,
        assertCurrent: () => this.#assertCurrent(),
      },
    });
    this.#mcp = deps.mcp;
    this.#writeScope = deps.writeScope;
    this.#changed = new Map();
    const currentSignal = () => this.#turnSignal ?? this.#execution?.signal ?? this.#signal;
    const currentTask = () => this.#execution?.taskId ?? deps.delegateTaskId;
    this.#tools = new WorkerToolExecution({
      gitMetadataPolicy: deps.gitMetadataPolicy,
      ...(deps.changes === undefined ? {} : { changes: deps.changes }),
      ordinaryCommandRules: deps.commandRules,
      modelClient: this.#modelClient,
      caste: this.#caste,
      bus: deps.bus,
      id: this.id,
      workspaceRoot: deps.workspaceRoot,
      semanticWorkspaceRoot: this.#semanticWorkspaceRoot,
      huntExecutionRoot: this.#executionRoot.root,
      sourceKind:
        this.#executionRoot.root !== undefined ? "hunt" : (deps.delegateScene ?? "session"),
      getExecution: () => this.#execution,
      getExecutionPermissionMode: (execution) => {
        if (this.#execution !== execution) throw new Error("原工具操作的执行者已变化，未继续执行");
        execution.assertFor(this.#bus, execution.taskId, this.id, execution.generation);
        this.#assertCurrent();
        return this.#getMode(execution.taskId);
      },
      getDesktop: () => this.#desktop.current,
      assertCurrent: () => this.#assertCurrent(),
      readFileState: this.readFileState,
      readResources: this.readResources,
      readScope: this,
      skills: this.#skillTools,
      skillPackages: {
        packages: this.#skillPackages,
        projectRoot: deps.skillsWorkspaceRoot ?? this.#semanticWorkspaceRoot,
        ...(deps.skillsDataDirectory === undefined
          ? {}
          : { dataDirectory: deps.skillsDataDirectory }),
        ...(deps.skillPublicationObserver === undefined
          ? {}
          : { observer: deps.skillPublicationObserver }),
        ...(deps.skillGithubImporterHost === undefined
          ? {}
          : { skillGithubImporterHost: deps.skillGithubImporterHost }),
        getConfig: deps.getSkillsConfig ?? (() => deps.skillsConfig),
      },
      approvalHandler: this.#approvalHandler,
      get signal() {
        return currentSignal();
      },
      memory: deps.memory,
      memoryWorkspaceRoot: this.#memoryWorkspaceRoot,
      bashPolicy: () => this.huntPolicyManager(),
      sandbox: () => this.#sandbox(),
      sessionApproved: this.#sessionApproved,
      searchFetch: deps.searchFetch,
      delegate: this.#delegate,
      ...(this.#collaboration === undefined ? {} : { collaboration: this.#collaboration }),
      get delegateTaskId() {
        return currentTask();
      },
      mcp: deps.mcp,
      proxyEnv: deps.proxyEnv,
      ...(deps.network === undefined ? {} : { network: deps.network }),
      authority: new WorkerWriteAuthority(
        deps.bus,
        this.id,
        currentSignal,
        deps.writeScope,
        deps.writeDomain === undefined
          ? undefined
          : { domain: deps.writeDomain, workspaceRoot: deps.workspaceRoot },
        () => this.#execution,
        () => this.#assertCurrent(),
        this.#executionRoot.scope,
      ),
      writeContext: {
        workspaceRoot: deps.workspaceRoot,
        readFileState: this.readFileState,
        backupDir:
          this.#executionRoot.root?.backupRoot ?? join(deps.workspaceRoot, ".codant-backup"),
        changed: this.#changed,
      },
    });
    this.#lifecycle = new WorkerLifecycleHooks(deps, {
      id: this.id,
      root: this.#executionRoot,
      active: () => this.#execution,
      mode: this.#getMode,
      policy: () => this.huntPolicyManager(),
      sandbox: () => this.#sandbox(),
      compact: this.#tools.executeOwnedHook.bind(this.#tools),
    });
  }

  /** 会话使用完整工蚁工具；bash沿既有审批/沙箱链，事件及用量与会话同步。 */
  async runMessage(input: WorkerMessageInput): Promise<WorkerMessageResult> {
    this.readResources.assertSettled(this);
    this.imageFiles.assertSettled(this);
    this.#desktop.assertSettled();
    if (this.#execution) throw new Error("Worker already has an active execution");
    const execution =
      input.execution ??
      new ExecutionLease({
        bus: this.#bus,
        taskId: input.taskId,
        agentId: this.id,
        generation: input.generation,
        signal: AbortSignal.any([
          ...(this.#signal ? [this.#signal] : []),
          ...(input.signal ? [input.signal] : []),
        ]),
        ...(this.#onFatal ? { onFatal: this.#onFatal } : {}),
      });
    try {
      execution.assertFor(this.#bus, input.taskId, this.id, input.generation);
    } catch (error) {
      if (input.execution === undefined) execution.close();
      if (error instanceof BusStorageError) {
        try {
          this.#onFatal?.(error);
        } catch {
          /* Preserve the storage cause. */
        }
      }
      throw error;
    }
    this.#execution = execution;
    this.#turnSignal = AbortSignal.any([
      execution.signal,
      ...(this.#signal ? [this.#signal] : []),
      ...(input.signal ? [input.signal] : []),
    ]);
    const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const emitter = new TurnEmitter(input.sessionId, turnId, input.sink, this.id);
    const startedAt = Date.now();
    this.#currentSessionId = input.sessionId;
    const executeHook: HookCommandExecutor = (entry, payload, options) =>
      this.#tools.executeHook(
        entry,
        payload,
        input.taskId,
        input.generation,
        this.#getMode(),
        options,
      );
    let turnHooks: WorkerTurnHooks | undefined;
    let restoreApprovals: (() => void) | undefined;
    try {
      turnHooks = new WorkerTurnHooks({
        bus: this.#bus,
        hooks: this.#hooks,
        input,
        agentId: this.id,
        workspaceRoot: this.#workspaceRoot,
        execution,
        execute: executeHook,
        assertCurrent: () => this.#assertCurrent(),
        assertSettled: () => {
          this.readResources.assertSettled(this);
          this.imageFiles.assertSettled(this);
        },
      });
      if (input.mailboxOnly) restoreApprovals = this.#tools.beginMailboxTurn();
      this.#assertCurrent();
      emitter.emit("turn/started");
      this.#assertCurrent();
      await turnHooks.start();
      this.#assertCurrent();
      const turn = await this.#desktop.run(input.desktop, () =>
        this.#runMessageTurn(input, emitter),
      );
      input.captureResult?.(turn);
      this.#assertCurrent();
      await turnHooks.completed(turn);
      this.#assertCurrent();
      emitter.emit("turn/completed", {
        reply: turn.reply,
        durationMs: Date.now() - startedAt,
      });
      this.#assertCurrent();
      return turn;
    } catch (error) {
      error =
        error instanceof BusStorageError ||
        error instanceof ToolReadFailure ||
        error instanceof FilePublicationUnconfirmed
          ? error
          : (execution.failure ?? error);
      if (error instanceof BusStorageError) {
        try {
          this.#onFatal?.(error);
        } catch {
          /* Preserve the storage cause. */
        }
        throw error;
      }
      // DDD20 A：中断=一等终态（≠failed，可续跑）——marker 入史让模型知情
      if (
        !(error instanceof BusError) &&
        !(error instanceof ToolReadFailure) &&
        !(error instanceof FilePublicationUnconfirmed) &&
        (input.signal?.aborted === true ||
          this.#signal?.aborted === true ||
          error instanceof TurnInterrupted)
      ) {
        const fact = turnInterruptionFactSchema.safeParse({
          sessionId: input.sessionId,
          taskId: input.taskId,
          generation: input.generation,
          agentId: this.id,
          caste: this.#caste,
        });
        input.history.push(
          fact.success
            ? createTurnInterruption(fact.data)
            : { role: "system", content: TURN_INTERRUPTION_NOTICE },
        );
        turnHooks?.interrupted();
        emitter.emit("turn/interrupted", {
          error: error instanceof Error ? error.message : "用户中断",
          durationMs: Date.now() - startedAt,
        });
        return {
          reply: "（本轮已中断——运行中的操作可能部分执行，可继续对话）",
        };
      }
      try {
        await turnHooks?.failed();
      } catch (terminal) {
        throw toolReadObserverFailure(error, terminal);
      }
      try {
        emitter.emit("turn/failed", {
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - startedAt,
        });
      } catch (observer) {
        throw toolReadObserverFailure(error, observer);
      }
      throw error;
    } finally {
      restoreApprovals?.();
      this.#skillPackages.finishScene();
      if (input.execution === undefined) execution.close();
      this.#execution = undefined;
      this.#turnSignal = undefined;
      this.#currentSessionId = undefined;
      this.#tools.turnSearch = undefined;
    }
  }

  /** Compact commands borrow this exact caller lease and the existing guarded hook action. */
  async executeCompactionHook(
    execution: ExecutionLease,
    generation: number,
    entry: Parameters<HookCommandExecutor>[0],
    payload: Parameters<HookCommandExecutor>[1],
    options: Parameters<HookCommandExecutor>[2],
    assertSource?: () => void,
  ): Promise<HookCommandResult> {
    return this.#lifecycle.compact(execution, generation, entry, payload, options, assertSource);
  }

  lifecycleHookSource(
    sessionId: string,
    mode?: PermissionMode,
    execution?: ExecutionLease,
  ): LifecycleHookSource {
    return this.#lifecycle.source(sessionId, mode ?? this.#getMode(execution?.taskId), execution);
  }

  async readCompactionFiles(
    execution: ExecutionLease,
    generation: number,
    sessionId: string,
  ): Promise<{
    files: RecentFileRef[];
    contents: Map<string, string>;
    unavailable: Map<string, string>;
  }> {
    this.readResources.assertSettled(this);
    this.imageFiles.assertSettled(this);
    execution.assertFor(this.#bus, execution.taskId, this.id, generation);
    if (this.#execution !== undefined && this.#execution !== execution)
      throw new Error("Compaction does not own this worker's active execution");
    const previous = [this.#execution, this.#turnSignal, this.#currentSessionId] as const;
    this.#execution = execution;
    this.#turnSignal = AbortSignal.any([
      execution.signal,
      ...(previous[1] ? [previous[1]] : []),
      ...(this.#signal ? [this.#signal] : []),
    ]);
    this.#currentSessionId = sessionId;
    const observed = this.readFileState.recent(); // Freeze at most five before successful rereads.
    const files: RecentFileRef[] = [],
      contents = new Map<string, string>(),
      unavailable = new Map<string, string>();
    try {
      for (const item of observed) {
        this.#assertCurrent();
        const path = relative(this.#workspaceRoot, item.path);
        const display = path.slice(0, 4096).replace(/\0/g, "�") || "(无效文件路径)";
        files.push({ path: display, tokens: 0 });
        if (
          !path ||
          path.length > 4096 ||
          path.includes("\0") ||
          path === ".." ||
          path.startsWith(`..${sep}`) ||
          isAbsolute(path)
        ) {
          unavailable.set(display, "观察路径无效或越出当前工作区；仅保留有界路径引用");
          continue;
        }
        const result = await this.#tools.executeWithHooksResult(
          "read_file",
          JSON.stringify({ path }),
          {
            taskId: execution.taskId,
            generation,
            mode: this.#getMode(execution.taskId),
            sessionId,
            engine: this.#hooks,
            compactRead: true,
          },
        );
        if (result.readFailure?.kind === "unconfirmed")
          throw new CompactionFileReadError(result.readFailure);
        this.#assertCurrent();
        if (result.isError) unavailable.set(display, result.output.slice(0, 500));
        else contents.set(display, result.output);
      }
      return { files, contents, unavailable };
    } finally {
      [this.#execution, this.#turnSignal, this.#currentSessionId] = previous;
    }
  }

  #assertCurrent(): void {
    this.#executionRoot.assertCurrent();
    this.#execution?.assertCurrent();
    this.#turnSignal?.throwIfAborted();
  }

  /** Original host checks the same issuer capability before registration and every actual dispatch. */
  assertHuntExecutionRoot(root: HuntExecutionRoot): void {
    this.#executionRoot.assertRoot(root);
  }

  async #runMessageTurn(
    input: WorkerMessageInput,
    emitter: TurnEmitter,
  ): Promise<WorkerMessageResult> {
    this.#tools.projectMemoryEvidence = input.projectMemoryEvidence;
    return runWorkerMessage(
      {
        rootTaskId: this.#bus.taskGet(input.taskId).task.rootTaskId,
        caste: this.#caste,
        webFetchNotice: this.#webFetchAvailability.notice,
        imageFiles: this.imageFiles,
        imageDirectory: this.#imageDirectory,
        imageScope: this,
        modelClient: this.#modelClient,
        budgetOwner: this.#budgetOwner,
        maxToolRounds: this.#limits.maxToolRounds,
        readFileState: this.readFileState,
        memory: this.#memory,
        memoryWorkspaceRoot: this.#memoryWorkspaceRoot,
        getMode: this.#getMode,
        tools: this.#tools,
        hooksEnabled: this.#hooks.enabled,
        signal: this.#turnSignal,
        assertCurrent: () => this.#assertCurrent(),
        resolveAlias: () => resolveCasteAlias(this.#memoryWorkspaceRoot, this.#caste),
        toolSpecs: async (plan) => {
          const round = await prepareMcpRound(this.#mcp, this.#caste);
          return {
            ...round,
            tools: taskTools(
              plan,
              this.#delegate,
              round.tools,
              this.#caste,
              [...this.#skillTools.specs(), ...this.#skillPackages.specs()],
              this.#collaboration,
              this.#desktop.current !== undefined,
              this.#webFetchAvailability.available,
            ),
          };
        },
        outputProjections: () => this.#mcp?.captureOutputProjections() ?? [],
        observeOutputProjections: (listener) =>
          this.#mcp?.observeOutputProjections(listener) ?? (() => undefined),
        ...(this.#mailbox !== undefined ? { mailbox: this.#mailbox } : {}),
        ...(this.#mailboxPath !== undefined ? { mailboxPath: this.#mailboxPath } : {}),
        skillMessagesFor: (text) => this.#skills.prepare(text),
        skillMessagesAreCurrent: () => this.#skills.current(),
        projectSkillHistory: (history) => this.#skills.projectHistory(history),
        observeSkillRequest: (messages) => this.#skills.observeRequest(messages),
        gitContext: (onUnavailable) => this.#gitContext(onUnavailable),
        depositSkillTrail: (taskId, generation) => this.#depositSkillTrail(taskId, generation),
        executeTool: (name, args, taskId, generation, turnEmitter, capture) =>
          this.#executeTool(name, args, taskId, generation, turnEmitter, capture),
      },
      input,
      emitter,
    ).finally(() => {
      this.#tools.projectMemoryEvidence = undefined;
    });
  }

  async runTask(
    taskId: string,
    alreadyClaimed = false,
    options: WorkerTaskOptions = {},
  ): Promise<WorkerTaskResult> {
    this.readResources.assertSettled(this);
    this.imageFiles.assertSettled(this);
    this.#desktop.assertSettled();
    if (this.#execution) throw new Error("Worker already has an active execution");
    const snapshot = this.#bus.taskGet(taskId);
    const card = snapshot.task;
    const lease =
      options.execution !== undefined || alreadyClaimed
        ? snapshot.lease
        : this.#bus.claim(taskId, this.id);
    if (lease === undefined || lease.agentId !== this.id)
      throw new BusError("staleLease", "Task is not leased by this worker");
    const execution =
      options.execution ??
      new ExecutionLease({
        bus: this.#bus,
        taskId,
        agentId: this.id,
        generation: lease.generation,
        ...(this.#signal !== undefined ? { signal: this.#signal } : {}),
        ...(this.#onFatal !== undefined ? { onFatal: this.#onFatal } : {}),
      });
    this.#execution = execution;
    this.#turnSignal = AbortSignal.any([execution.signal, ...(this.#signal ? [this.#signal] : [])]);
    const getMailbox = () => this.#mailbox;
    const getMailboxPath = () => this.#mailboxPath;
    const getSignal = () => this.#turnSignal;
    const emitter = options.emitter ?? TurnEmitter.forTask(taskId, lease.generation, this.id);
    try {
      execution.assertFor(this.#bus, taskId, this.id, lease.generation);
      this.#tools.projectMemoryEvidence = options.projectMemoryEvidence;
      return await this.#desktop.run(options.desktop, () =>
        runWorkerTask(
          {
            rootTaskId: this.#bus.taskGet(taskId).task.rootTaskId,
            caste: this.#caste,
            hooksEnabled: this.#hooks.enabled,
            webFetchNotice: this.#webFetchAvailability.notice,
            imageFiles: this.imageFiles,
            imageDirectory: this.#imageDirectory,
            imageScope: this,
            modelClient: this.#modelClient,
            budgetOwner: this.#budgetOwner,
            workspaceRoot: this.#workspaceRoot,
            projectWorkspaceRoot: this.#semanticWorkspaceRoot,
            limits: this.#limits,
            memory: this.#memory,
            memoryWorkspaceRoot: this.#memoryWorkspaceRoot,
            get mailbox() {
              return getMailbox();
            },
            get mailboxPath() {
              return getMailboxPath();
            },
            tools: this.#tools,
            get signal() {
              return getSignal();
            },
            assertCurrent: () => this.#assertCurrent(),
            resolveAlias: () => resolveCasteAlias(this.#memoryWorkspaceRoot, this.#caste),
            getMode: () => this.#getMode(),
            toolSpecs: async (plan) => {
              const round = await prepareMcpRound(this.#mcp, this.#caste);
              return {
                ...round,
                tools: taskTools(
                  plan,
                  this.#delegate,
                  round.tools,
                  this.#caste,
                  [...this.#skillTools.specs(), ...this.#skillPackages.specs()],
                  this.#collaboration,
                  this.#desktop.current !== undefined,
                  this.#webFetchAvailability.available,
                ),
              };
            },
            outputProjections: () => this.#mcp?.captureOutputProjections() ?? [],
            observeOutputProjections: (listener) =>
              this.#mcp?.observeOutputProjections(listener) ?? (() => undefined),
            skillMessagesFor: (text) => this.#skills.prepare(text),
            skillMessagesAreCurrent: () => this.#skills.current(),
            projectSkillHistory: (history) => this.#skills.projectHistory(history),
            observeSkillRequest: (messages) => this.#skills.observeRequest(messages),
            depositSkillTrail: (task, generation) => this.#depositSkillTrail(task, generation),
            gitContext: (onUnavailable) => this.#gitContext(onUnavailable),
            executeTool: (name, args, task, generation, capture) =>
              this.#executeTool(name, args, task, generation, emitter, capture),
          },
          taskId,
          card,
          lease.generation,
          options,
          emitter,
        ),
      );
    } catch (error) {
      throw error instanceof BusStorageError ||
        error instanceof ToolReadFailure ||
        error instanceof FilePublicationUnconfirmed
        ? error
        : (execution.failure ?? error);
    } finally {
      if (options.execution === undefined) execution.close();
      this.#skillPackages.finishScene();
      this.#execution = undefined;
      this.#turnSignal = undefined;
      this.#tools.turnSearch = undefined;
      this.#tools.projectMemoryEvidence = undefined;
      if (options.execution === undefined) this.#writeScope?.release(taskId);
    }
  }

  /** DDD20 C：取走本次任务的改动登记（读后清——hunt 结束审查用）。 */
  takeChanged(): Map<string, { backupPath?: string }> {
    const snapshot = new Map(this.#changed);
    this.#changed.clear(); // 原地清空——writeContext.changed 引用保持有效
    return snapshot;
  }

  /** Ordinary and task loops borrow the same execution-root reader. */
  async #gitContext(onUnavailable?: () => void): Promise<GitWorkspaceContext | undefined> {
    const execution = this.#execution,
      signal = this.#turnSignal;
    return this.#executionRoot.gitContext(
      this,
      this.readResources,
      signal,
      this.#caste,
      () => {
        if (this.#execution !== execution || this.#turnSignal !== signal)
          throw new Error("Git读取的原执行现场已改变");
        this.#assertCurrent();
        execution?.assertCurrent();
      },
      () => this.#sandbox(),
      onUnavailable,
    );
  }

  /** 触发留痕（信息素既有写入纪律；无租约场景静默跳过）。 */
  #depositSkillTrail(taskId: string, generation: number): void {
    for (const name of this.#skills.used()) {
      try {
        this.#bus.deposit(taskId, this.id, generation, "trail", 1, `skill:${name}`);
      } catch (error) {
        if (error instanceof BusStorageError) throw error;
        // 无租约等——best-effort
      }
    }
  }

  /** DDD20 D：运行时邮箱注入（daemon 在 hunt 蚁登记后补 path）。 */
  attachMailbox(mailbox: Mailbox, mailboxPath: string): void {
    this.#mailbox = mailbox;
    this.#mailboxPath = mailboxPath;
  }

  /** 沙箱管理器（懒初始化：首次 bash 调用时构造并缓存）。 */
  #sandbox(): SandboxManager {
    this.#sandboxManager ??= this.#executionRoot.sandbox(
      this.#sandboxRuntime,
      () => this.#execution,
      this.#sandboxNetwork,
    );
    return this.#sandboxManager;
  }
  stopSandbox(): void {
    this.#desktop.stop(this.#sandboxManager);
  }
  assertSandboxSettled(): void {
    this.#desktop.assertSettled(this.#sandboxManager);
  }
  async drainSandbox(): Promise<void> {
    await this.#desktop.drain(this.#sandboxManager);
  }

  /** The actual tool and host hunt checks share this same original policy owner. */
  huntPolicyManager(): Promise<ExecPolicyManager> {
    return (this.#policyManager ??= loadWorkerPolicyManager().catch((cause: unknown) => {
      this.#policyManager = undefined;
      throw cause;
    }));
  }

  async #executeTool(
    name: string,
    args: string,
    taskId: string,
    generation: number,
    emitter?: TurnEmitter,
    taskCapture?: TaskToolCapture,
  ): Promise<ToolResult> {
    return invokeWorkerTool(
      this.#tools,
      name,
      args,
      {
        taskId,
        generation,
        mode: this.#getMode(taskId),
        sessionId: this.#currentSessionId ?? "",
        engine: this.#hooks,
        ...(emitter === undefined ? {} : { emitter }),
        ...(taskCapture === undefined ? {} : { taskCapture }),
      },
      () => this.#assertCurrent(),
      this.#onToolActivity,
    );
  }
}

/** checkBashCommandPolicy 的依赖注入面（测试与 WorkerAnt 共用）。 */
export interface BashPolicyDeps {
  /** 权限模式（矩阵与启发式回退共同按此决定）。 */
  mode: PermissionMode;
  policy: ExecPolicyManager;
  approvalHandler?: ApprovalHandler;
  /** 会话内已批准键集合（bash:<command>）。 */
  sessionApproved: Set<string>;
}

export function checkBashCommandPolicy(
  command: string,
  deps: BashPolicyDeps,
): Promise<string | undefined> {
  return checkBashPolicy(command, deps);
}
