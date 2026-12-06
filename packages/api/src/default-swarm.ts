import { SandboxDiagnostics } from "./sandbox-diagnostics.js";
import { CommandRuleStore, CommandRuleStorageError } from "@codant/core/command-rules";
import type { RuntimeLogs } from "./runtime-logs.js";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { dataRoot, prepareWindowsDataRootForWrite } from "@codant/core/platform";
import {
  BusStorageError,
  inspectWindowsStartupDirectory,
  PheromoneBus,
  TaskStore,
  TaskStoreRuntimeError,
  WindowsTaskStoreRecoveryRequired,
  systemClock,
} from "@codant/core/bus";
import { loadUserConfig, ModelBudgetOwner, ModelClient } from "@codant/core/model";
import { AntRegistry, QueenAnt, Mailbox, TaskChangeStore } from "@codant/core/ant";
import type { SchedulerConfig, HuntCheckerHostSource } from "@codant/core/ant";
import { MemoryStore, CompactionAudit, JobQueue } from "@codant/core/memory";
import { initHooks } from "@codant/core/hooks";
import { GitMetadataPolicy, NetworkAccess, SandboxRuntime } from "@codant/core/sandbox";
import { McpManager } from "@codant/core/mcp";
import type { SkillGithubImporterHost } from "@codant/core/skills";

import type { SwarmDeps } from "./connection.js";
import { ScoutRuntime } from "./scout.js";
import { SessionEventRouter } from "./session-events.js";
import { SwarmHub } from "./swarm-hub.js";
import { DefaultSwarmOwner } from "./default-swarm-owner.js";
import { ModelSetupOwner } from "./model-setup-owner.js";
import { ScoutTaskHistory } from "./scout-task-history.js";
import { ScoutTaskExecutor } from "./scout-task-executor.js";
import { TaskQuery } from "./task-query.js";
import { TaskQuerySource } from "./task-query-source.js";
import { captureSessionUsageContext } from "./session-usage-context.js";
import { ExecRuntime } from "./exec-runtime.js";
import { ExecTransferPool } from "./exec-transfer.js";
import { NetworkDecisionLog } from "./network-log.js";
import { HuntArtifactInventory } from "./hunt-artifact-inventory.js";
import { SessionQueueRuntime } from "./session-queue-runtime.js";
import { SessionQueueCoordinator } from "./session-queue-coordinator.js";
import { SessionQueueGuidanceRegistry } from "./session-queue-guidance-registry.js";
import { ModelCapacityOperations } from "./model-capacity-operations.js";

interface DefaultSwarm {
  swarm: SwarmDeps;
  close(normalShutdown?: () => boolean): Promise<void>;
  readonly resourcesConfirmed: boolean;
  readonly hasActiveWork: boolean;
}

export async function createDefaultSwarm(
  dataDirectory?: string,
  onFatal?: (error: Error) => void,
  skillGithubImporterHost?: SkillGithubImporterHost,
  logs?: RuntimeLogs,
  checkerHostSource?: HuntCheckerHostSource,
): Promise<DefaultSwarm> {
  const owner = new DefaultSwarmOwner(onFatal, logs);
  try {
    return await buildDefaultSwarm(
      owner,
      dataDirectory,
      skillGithubImporterHost,
      logs,
      checkerHostSource,
    );
  } catch (error) {
    try {
      await owner.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Default swarm startup and rollback failed", {
        cause: error,
      });
    }
    throw error;
  }
}

async function buildDefaultSwarm(
  owner: DefaultSwarmOwner,
  dataDirectory?: string,
  skillGithubImporterHost?: SkillGithubImporterHost,
  logs?: RuntimeLogs,
  checkerHostSource?: HuntCheckerHostSource,
): Promise<DefaultSwarm> {
  const clock = systemClock();
  const root = dataRoot(dataDirectory);
  await prepareWindowsDataRootForWrite(root);
  owner.checkerHostSource = checkerHostSource;
  checkerHostSource?.bind(root);
  const userConfig = await loadUserConfig();
  const gitMetadataPolicy = new GitMetadataPolicy(
    userConfig.gitMetadataReadFiles ?? [],
    userConfig.configSource,
    () => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("daemon Git元数据读取准入已撤销");
    },
  );
  const taskStorePath = join(root, "task-state.sqlite");
  let bus: PheromoneBus;
  try {
    if (process.platform === "win32") inspectWindowsStartupDirectory(root);
    await mkdir(root, { recursive: true });
    owner.taskStore = new TaskStore(taskStorePath);
    bus = new PheromoneBus(clock, { store: owner.taskStore });
  } catch (cause) {
    if (cause instanceof TaskStoreRuntimeError) owner.taskStore = cause.owner;
    if (cause instanceof BusStorageError || cause instanceof WindowsTaskStoreRecoveryRequired)
      throw cause;
    throw new BusStorageError(cause);
  }
  const changes = new TaskChangeStore(root);
  let commandRules: CommandRuleStore;
  try {
    commandRules = await CommandRuleStore.open(
      join(root, "permissions", "command-rules.sqlite"),
      (creation) => {
        owner.commandRuleCreation = creation;
      },
      () => {
        owner.throwIfFailed();
        if (owner.closing) throw new Error("daemon 命令规则存储准入已撤销");
      },
    );
    owner.commandRuleCreation = undefined;
    owner.commandRules = commandRules;
  } catch (error) {
    if (error instanceof CommandRuleStorageError) owner.commandRules = error.owner;
    throw error;
  }
  owner.changes = changes;
  const inventorySource = new TaskQuerySource({
    changes,
    store: owner.taskStore,
    bus,
    readTaskHistory: (input, signal) => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("原daemon任务历史查询准入已撤销");
      const history = owner.taskHistory;
      if (history === undefined) throw new Error("原 Task 轨迹owner尚未启动");
      return history.readHistory(input, signal);
    },
    readSessionTaskHistory: (sessionId, input, signal) => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("原daemon会话任务历史查询准入已撤销");
      const runtime = owner.scoutRuntime;
      if (runtime === undefined) throw new Error("原 Session 历史owner尚未启动");
      return runtime.sessions.readTaskHistory(sessionId, input, signal);
    },
    readTaskPlan: (taskId, confirmation, signal) => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("原daemon计划查询准入已撤销");
      const history = owner.taskHistory;
      if (history === undefined) throw new Error("原 Task 轨迹owner尚未启动");
      return history.readPlan(taskId, confirmation, signal);
    },
    readSessionPlan: (sessionId, confirmation, signal) => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("原daemon会话计划查询准入已撤销");
      const runtime = owner.scoutRuntime;
      if (runtime === undefined) throw new Error("原 Session 历史owner尚未启动");
      return runtime.sessions.readPlan(sessionId, confirmation, signal);
    },
    readSessionUsage: (sessionId, matches, signal) => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("原daemon用量查询准入已撤销");
      const runtime = owner.scoutRuntime;
      if (runtime === undefined) throw new Error("原 Session 用量历史owner尚未启动");
      return runtime.sessions.readUsage(sessionId, matches, signal);
    },
    sessionUsageContext: (sessionId) => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("原daemon上下文用量查询准入已撤销");
      const runtime = owner.scoutRuntime;
      if (runtime === undefined) throw new Error("原 Session 上下文owner尚未启动");
      return captureSessionUsageContext(runtime.sessions, sessionId, clock.now());
    },
    scheduler: () => {
      const runtime = owner.scoutRuntime;
      if (runtime === undefined) throw new Error("原调度owner尚未启动");
      return runtime.schedulerObservation();
    },
    live: (taskId) => {
      const runtime = owner.scoutRuntime;
      if (runtime === undefined) throw new Error("原实时任务owner尚未启动");
      return runtime.liveObservation(taskId);
    },
  });
  const artifactInventory = new HuntArtifactInventory(inventorySource, root, () => {
    owner.throwIfFailed();
    if (owner.closing) throw new Error("原daemon库存业务准入已撤销");
  });
  owner.artifactInventory = artifactInventory;
  await artifactInventory.startup();
  owner.throwIfFailed();
  const mailbox = new Mailbox();
  owner.taskHistory = new ScoutTaskHistory(bus, mailbox, root);
  await owner.taskHistory.recoverPending();
  const modelClient = new ModelClient({
    configFile: userConfig.configSource,
    ...(logs === undefined ? {} : { requestLog: logs.modelObserver }),
    capacityStatePath: join(root, "model-capacity-state.json"),
  });
  owner.modelClient = modelClient;
  logs?.observeFailures(() => modelClient.requestLogFailures);
  await modelClient.ready();
  const modelSetup = new ModelSetupOwner(modelClient, userConfig.configSource);
  owner.modelSetup = modelSetup;
  const capacityOperations = new ModelCapacityOperations(modelClient);
  const budgetOwner = new ModelBudgetOwner(bus, userConfig?.scheduler?.shared_token_budget);
  owner.budgetOwner = budgetOwner;
  const sessionEvents = new SessionEventRouter();
  const registry = new AntRegistry();
  const swarmHub = new SwarmHub({ bus, registry, onFatal: owner.handleFatal });
  owner.swarmHub = swarmHub;
  owner.throwIfFailed();
  const memory = new MemoryStore(root);
  owner.memory = memory;
  memory.restoreSettings();
  owner.throwIfFailed();
  // Own this engine and pass its exact reference to every runtime consumer.
  owner.hooks = initHooks(userConfig);
  const extractModel = userConfig?.memory?.extract_model;
  // The daemon owns one frozen policy even before its original listener is ready.
  const networkConfig = userConfig.sandboxNetwork;
  let networkLog: NetworkDecisionLog | undefined = undefined;
  const network = new NetworkAccess(
    {
      mode: networkConfig?.mode ?? "off",
      allowedDomains: networkConfig?.allowed_domains ?? [],
      deniedDomains: networkConfig?.denied_domains ?? [],
    },
    userConfig.configSource,
    () => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("daemon网络准入已撤销");
    },
    (event) => networkLog?.record(event),
  );
  owner.network = network;
  const sandbox = new SandboxRuntime({
    dataDirectory: root,
    assertCurrent: () => {
      owner.throwIfFailed();
      if (owner.closing) throw new Error("daemon沙箱准入已撤销");
    },
  });
  owner.sandbox = sandbox;
  const sandboxDiagnostics = new SandboxDiagnostics(root, "daemon", sandbox, network);
  owner.sandboxDiagnostics = sandboxDiagnostics;
  networkLog = new NetworkDecisionLog(
    network,
    logs === undefined ? undefined : (record) => logs.network(record),
  );
  owner.networkLog = networkLog;
  const httpProxy = network.proxy;
  owner.httpProxy = httpProxy;
  // DDD23：MCP 服务器连接（[mcp_servers] 表；无配置=零连接零注入）
  const mcpConfigs = userConfig?.mcpServers ?? {};
  const mcpManager = new McpManager(undefined, userConfig.configSource, modelClient);
  owner.mcpManager = mcpManager;
  if (Object.keys(mcpConfigs).length > 0) {
    void mcpManager.connect(mcpConfigs).catch(() => undefined); // 异步连接不阻塞监听
  }
  // DDD22 B：技能配置（[skills] 表；缺省=禁用——显式启用才注入）
  const skillsConfig = userConfig?.skills?.enabled
    ? {
        enabled: true,
        implicit: userConfig.skills.implicit,
        maxActive: userConfig.skills.max_active,
        disabled: userConfig.skills.disabled,
      }
    : undefined;
  // DDD21 E：调度配置（[scheduler] 表；缺省=默认值）
  const schedulerConfig: SchedulerConfig = {
    enabled: userConfig?.scheduler?.enabled ?? true,
    maxParallelAnts: userConfig?.scheduler?.max_parallel_ants ?? 3,
    maxTurnsPerSubtask: userConfig?.scheduler?.max_turns_per_subtask ?? 20,
    thresholdPersist: userConfig?.scheduler?.threshold_persist ?? true,
  };
  // DDD19 B/D 组：压缩审计+jobs 队列（同库 memory.db；best-effort 打开失败退直扫）
  const compactionAudit = CompactionAudit.open(root);
  owner.compactionAudit = compactionAudit;
  const jobQueue = JobQueue.open(root);
  owner.jobQueue = jobQueue;
  // DDD20 B：蚁后常驻（巢穴任务+mailbox+reaper 60s——idle 蚁回收兜底；
  // reaper timer unref 不阻塞空闲自退；中断/发消息经 swarm/interrupt、swarm/message）。
  const nestTask = bus.submit({ title: "nest-调度", acceptance: "常驻" });
  owner.throwIfFailed();
  const nestLease = bus.claim(nestTask.id, "queen");
  owner.throwIfFailed();
  const queen: QueenAnt = new QueenAnt({
    registry,
    bus,
    mailbox,
    modelClient,
    taskId: nestTask.id,
    generation: nestLease.generation,
    onFatal: owner.handleFatal,
    onError: owner.handleQueenError,
    onReap: (ant, isCurrent): Promise<boolean> =>
      scoutRuntime.ownsAnt(ant.id)
        ? Promise.resolve(false)
        : scoutRuntime.sessions.reapIdleAnt(ant, isCurrent),
  });
  owner.queen = queen;
  owner.retainResident(queen, () => bus.retireResident(nestTask.id, nestLease.generation));
  owner.throwIfFailed();
  const inputQueue = new SessionQueueRuntime(root);
  owner.inputQueue = inputQueue;
  try {
    await inputQueue.open();
  } catch {
    // Keep the failed original owner. Confirmable history remains available; execution fails closed.
    try {
      process.stderr.write("输入队列暂不可用，原数据保留；可继续浏览历史，新会话输入保持关闭。\n");
    } catch {
      // A diagnostic writer cannot discard the original queue owner or prevent read-only startup.
    }
  }
  owner.throwIfFailed();
  let inputGuidance: SessionQueueGuidanceRegistry | undefined = undefined;
  const scoutRuntime: ScoutRuntime = new ScoutRuntime({
    commandRules,
    gitMetadataPolicy,
    changes,
    assertLegacySessionInput: inputQueue.assertLegacySessionInput,
    createGuidanceConsumer: (identity) => {
      if (inputGuidance === undefined) throw new Error("Original guidance registry is not ready");
      return inputGuidance.create(identity);
    },
    drainGuidanceResources: () => inputGuidance?.drain() ?? Promise.resolve(),
    artifactInventory,
    sandbox,
    network,
    taskStorePath,
    taskHistory: owner.taskHistory,
    hooks: owner.hooks,
    onFatal: owner.handleFatal,
    bus,
    modelClient,
    onDegraded: owner.handleMemoryDegraded,
    budgetOwner,
    createSink: (sessionId) => sessionEvents.sinkFor(sessionId),
    isSessionAttached: (sessionId) => sessionEvents.hasLiveSessionBinding(sessionId),
    createTaskSink: (taskId) => sessionEvents.sinkForTask(taskId),
    memory,
    registry,
    queen,
    compactionAudit,
    jobQueue,
    mailbox, // DDD20 D：与蚁后同一个 Mailbox 实例（/ant 消息可达 hunt 蚁）
    schedulerConfig, // DDD21 E
    ...(skillsConfig !== undefined ? { skillsConfig } : {}), // DDD22 B
    ...(skillGithubImporterHost === undefined ? {} : { skillGithubImporterHost }),
    ...(checkerHostSource === undefined ? {} : { checkerHostSource }),
    mcp: mcpManager, // DDD23 C（hunt 路径）
    ...(extractModel !== undefined ? { extractModelAlias: extractModel } : {}),
    dataDir: root, // DDD29 A：worktree 隔离（营地分房）
  });
  owner.scoutRuntime = scoutRuntime;
  owner.throwIfFailed();
  scoutRuntime.recoverInterruptedNotices();
  inputGuidance = new SessionQueueGuidanceRegistry({
    runtime: inputQueue,
    sessions: scoutRuntime.sessions,
    bus,
  });
  const inputCoordinator = new SessionQueueCoordinator({
    runtime: inputQueue,
    sessions: scoutRuntime.sessions,
    bus,
    guidance: inputGuidance,
  });
  owner.inputCoordinator = inputCoordinator;
  queen.startReaperCycle();
  // Preserve worktrees on restart: a directory may hold the only unmerged or uncertain result.
  // DDD21 C：会话工蚁注入委派桥（spawn_ant/wait_ants——enabled=false 时桥为 undefined）
  const delegateBridge = scoutRuntime.delegateBridge();
  if (delegateBridge !== undefined) {
    scoutRuntime.sessions.setDelegateBridge(delegateBridge);
  }
  // DDD23 C：会话工蚁注入 MCP 工具面
  scoutRuntime.sessions.setMcpManager(mcpManager);
  const execTransfers = new ExecTransferPool();
  owner.execTransfers = execTransfers;
  const execRuntime = new ExecRuntime({
    runtime: scoutRuntime,
    bus,
    modelClient,
    registry,
    events: sessionEvents,
    store: owner.taskStore,
    root,
  });
  owner.execRuntime = execRuntime;
  await scoutRuntime.sessions.recoverHeadlessHistory(join(root, "sessions"));
  await scoutRuntime.sessions.recoverHeadlessHistory(join(root, "exec-audit"));
  owner.throwIfFailed();

  // Keep lease expiry and retention independent of task execution.
  const timer = setInterval(() => {
    try {
      bus.sweep();
    } catch (error) {
      owner.handleFatal(error);
    }
  }, 100);
  owner.timer = timer;
  timer.unref();
  // Only trusted configured providers without models; listener startup stays nonblocking.
  owner.startModelDiscovery(
    (signal) => modelClient.waitForStartup(signal),
    (signal) => modelClient.discover({ bootstrap: true, signal }),
  );
  // DDD13 D3：睡眠整理周期（30 分钟扫未处理会话含 arc；restoreSettings 后 extract_model 生效）
  const memoryDirBase = resolve(memory.root, "..");
  // Recover accepted exits and discover idle sources without triggering usage deletion.
  void scoutRuntime.sweepMemories(join(memoryDirBase, "sessions"), false).catch(owner.handleFatal);
  const sweepTimer = setInterval(() => {
    void scoutRuntime.sweepMemories(join(memoryDirBase, "sessions")).catch(owner.handleFatal);
  }, 30 * 60_000);
  owner.sweepTimer = sweepTimer;
  sweepTimer.unref();
  owner.throwIfFailed();
  return {
    swarm: {
      ...(logs === undefined ? {} : { logs }),
      inputQueue,
      inputCoordinator,
      artifactInventory,
      taskQueries: new TaskQuery(inventorySource),
      taskExecutor: new ScoutTaskExecutor({
        bus,
        runtime: scoutRuntime,
        modelClient,
        registry,
        history: owner.taskHistory,
      }),
      bus,
      onFatal: owner.handleFatal,
      modelClient,
      capacityOperations,
      modelSetup,
      scoutRuntime,
      sessionEvents,
      execRuntime,
      execTransfers,
      swarmHub,
      queen,
      mcpManager,
      sandboxDiagnostics,
      network,
      networkLog,
      ...(httpProxy !== undefined ? { httpProxy } : {}),
    },
    close: (normalShutdown) => owner.close(normalShutdown),
    get resourcesConfirmed() {
      return owner.resourcesConfirmed;
    },
    get hasActiveWork() {
      return owner.hasActiveWork;
    },
  };
}
