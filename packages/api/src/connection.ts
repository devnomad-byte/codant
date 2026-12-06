import { ModelRequests } from "./model-rpc.js";
import { DesktopRequests } from "./desktop-rpc.js";
import { CommandRuleRequests } from "./command-rule-rpc.js";
import { SessionModelRequests } from "./session-model-rpc.js";
import { ModelSetupRequests } from "./model-setup-rpc.js";
import { SwarmControlRequests } from "./swarm-control-rpc.js";
import { connectModelCapacity } from "./model-capacity-rpc.js";
import { HookDiagnostics } from "./hook-diagnostics.js";
import type { Socket } from "node:net";
import { realpath, stat } from "node:fs/promises";
import type { PermissionMode } from "@codant/core/ant";
import { randomUUID } from "node:crypto";
import { BusStorageError } from "@codant/core/bus";
import { JsonLineDecoder, MAX_FRAME_BYTES } from "./framing.js";
import { DAILY_QUERY_METHODS, DailyToolsUnavailableError } from "./daily-protocol.js";
import { DELTA_HIGH_WATER, toWireSessionEvent } from "./session-events.js";
import { connectionSessionWriter } from "./connection-session-events.js";
import { handleMemoryRequest } from "./memory-rpc.js";
import { ConnectionDrain } from "./connection-drain.js";
import { operationFailure } from "./connection-error-codes.js";
import { DaemonLifecycleRequests } from "./daemon-lifecycle-rpc.js";
import { BusSubscriptionPump } from "./bus-subscription-pump.js";
import { SessionAttachment } from "./session-attach.js";
import { SessionHistoryRequests } from "./history-rpc.js";
import { SessionFileSuggestionRequests } from "./file-suggestion-rpc.js";
import { SessionControlRequests } from "./session-control-rpc.js";
import { SessionQueueRequests } from "./session-queue-rpc.js";
import { SessionInputViewRequests } from "./session-input-view-rpc.js";
import { SessionLifecycleRequests } from "./session-lifecycle-rpc.js";
import { SessionSendRequests } from "./session-send-rpc.js";
import { SessionCompactionRequests } from "./session-compaction-rpc.js";
import { SessionInputRequests } from "./session-input-rpc.js";
import type { SessionInputTransferPool } from "./session-input-transfer.js";
import { SessionOutput, type SessionOutputBudget } from "./session-output.js";
import type { SessionOutputFallback } from "./session-output-protocol.js";
import { HuntArtifactRequests } from "./hunt-artifact-rpc.js";
import { TaskSubmissionRequests } from "./hunt-submit-rpc.js";
import { connectTaskQueries } from "./task-query-rpc.js";
import { ConnectionProtocol } from "./protocol-initialization.js";
import {
  approvalNotifierForVersion,
  approvalSubscribeParamsSchema,
} from "./approval-notice-protocol.js";
import { SkillRequests } from "./skills-rpc.js";
import { McpRequests } from "./mcp-rpc.js";
import { ExecRequests } from "./exec-rpc.js";
import { NetworkRequests } from "./network-rpc.js";
import type { SwarmEvent } from "./swarm-hub.js";
import {
  SHUTDOWN_PROTOCOL_VERSION,
  HISTORY_PROTOCOL_VERSION,
  MEMORY_PROTOCOL_VERSION,
  SCHEDULER_PROTOCOL_VERSION,
  SKILLS_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  EXEC_PROTOCOL_VERSION,
  IMAGE_PROTOCOL_VERSION,
  NETWORK_PROTOCOL_VERSION,
  HUNT_PROTOCOL_VERSION,
  DAILY_PROTOCOL_VERSION,
  sessionAttachParamsSchema,
  sessionWorkspaceMatchParamsSchema,
  swarmSubscribeParamsSchema,
  PROTOCOL_VERSION,
  requestSchema,
  taskCancelParamsSchema,
  taskGetParamsSchema,
  taskListParamsSchema,
} from "./protocol.js";
import type { TaskListResponse } from "./protocol.js";
import type { SwarmDeps } from "./connection-types.js";
export type { TaskExecutor, SwarmDeps, ScoutRuntimeLike } from "./connection-types.js";
export interface AcceptOptions {
  /** One daemon-owned bounded pool; absent means no image-upload capability. */
  readonly sessionInputs?: SessionInputTransferPool;
  readonly sessionOutputBudget?: SessionOutputBudget;
  readonly requestShutdown?: () => Promise<void>;
  readonly isStopping?: () => boolean;
  /** 每连接事件队列容量（背压，DDD 04 §7.2）；默认 1024，测试可注入小值。 */
  readonly eventQueueCapacity?: number;
  /** Absolute EOF drain deadline; runtime operations themselves are not timed or cancelled. */
  readonly drainTimeoutMs?: number;
}
export function acceptConnection(
  socket: Socket,
  instanceId: string,
  swarm: SwarmDeps,
  options: AcceptOptions = {},
): void {
  const decoder = new JsonLineDecoder();
  const drain = new ConnectionDrain(socket, options.drainTimeoutMs);
  const approvals = swarm.scoutRuntime?.approvals;
  const ownerId = randomUUID();
  let approvalClosedEnabled = false;
  const disconnectApprovals = (): void => approvals?.disconnect(ownerId);
  socket.prependOnceListener("end", disconnectApprovals);
  socket.prependOnceListener("close", disconnectApprovals);
  function run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void {
    drain.run(
      () =>
        approvals === undefined
          ? operation()
          : protocol.nonInteractive
            ? approvals.runNonInteractive(ownerId, operation)
            : approvals.run(ownerId, operation),
      onFailure,
    );
  }
  const protocol: ConnectionProtocol = new ConnectionProtocol({
    instanceId,
    available: () => ({
      modelDiscovery: typeof swarm.modelClient.discover === "function",
      modelSetup: swarm.modelSetup !== undefined,
      desktop: desktop.supported,
      commandRules: commandRules.supported,
      sessionModel: sessionModels.supported,
      memoryUsage: swarm.scoutRuntime?.memory !== undefined,
      modelCapacity: swarm.capacityOperations !== undefined && approvals !== undefined,
      runtime: swarm.scoutRuntime !== undefined,
      history: history.supported,
      shutdown: options.requestShutdown !== undefined,
      submission: swarm.scoutRuntime?.sessions.sendSubmission !== undefined,
      ...taskQueries.availableCapabilities,
      skills: skills.supported,
      mcp: mcp.supported,
      exec: exec.supported,
      imageInput: sessionInput.supported,
      network: network.supported,
      huntPlan: taskSubmissions.huntPlanSupported,
      huntArtifacts: taskArtifacts.supported,
      ...fileSuggestions.availableCapabilities,
      ...sessionSend.availableCapabilities,
      inputQueue: inputQueue.supported && swarm.inputCoordinator?.supportsInputQueue === true,
      permissionCeiling:
        sessionSend.permissionCeilingSupported &&
        sessionCompaction.permissionCeilingSupported &&
        taskSubmissions.permissionCeilingSupported &&
        exec.permissionCeilingSupported,
    }),
    connectApprovals: () =>
      approvals?.connect(
        ownerId,
        approvalNotifierForVersion(() => protocol.legacyVersion, send),
        (notice) => commandRules.notify(notice),
        () => protocol.initialized && protocol.commandRulesEnabled && !protocol.nonInteractive,
        (notice) => {
          if (approvalClosedEnabled)
            send({ jsonrpc: "2.0", method: "approval/closed", params: notice });
        },
      ),
    onInitialized: () => {
      clearTimeout(deadline);
      hookDiagnostics.refresh();
      capacity.onInitialized();
    },
    send,
    fail,
    failOperation: failBus,
  });
  const models = new ModelRequests({
    discoveryEnabled: () => protocol.modelDiscoveryEnabled,
    modelClient: swarm.modelClient,
    run,
    send,
    fail,
    failOperation: failBus,
  });
  const modelSetup = new ModelSetupRequests({
    owner: swarm.modelSetup,
    enabled: () => protocol.modelSetupEnabled,
    run,
    send,
    fail,
  });
  const capacity = connectModelCapacity(
    socket,
    instanceId,
    swarm,
    protocol,
    ownerId,
    () => currentSessionId,
    { run, send, fail, failOperation: failBus },
  );
  const history = new SessionHistoryRequests({
    sessions: swarm.scoutRuntime?.sessions,
    run,
    send,
    fail,
    failOperation: failBus,
    supports: () =>
      protocol.initialized &&
      [
        HISTORY_PROTOCOL_VERSION,
        MEMORY_PROTOCOL_VERSION,
        SCHEDULER_PROTOCOL_VERSION,
        SKILLS_PROTOCOL_VERSION,
        MCP_PROTOCOL_VERSION,
        EXEC_PROTOCOL_VERSION,
        IMAGE_PROTOCOL_VERSION,
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
      ].includes(protocol.legacyVersion),
  });
  const resourceCloseFailed = (error: unknown): void => {
    try {
      process.stderr.write(
        `Connection resource release unconfirmed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    } catch {
      // A broken diagnostic stream cannot claim that physical release succeeded.
    }
  };
  drain.attachDisposal(history, resourceCloseFailed);
  const sessionOutput = new SessionOutput(options.sessionOutputBudget, send, fail);
  drain.attachDisposal(sessionOutput, resourceCloseFailed);
  const lifecycle = new DaemonLifecycleRequests({
    instanceId,
    send,
    fail,
    supportsShutdown: () => protocol.legacyVersion === SHUTDOWN_PROTOCOL_VERSION,
    requestShutdown: options.requestShutdown,
    isStopping: options.isStopping,
  });
  let currentSessionId: string | undefined;
  let selectionRevision: object = {};
  let attachedWorkspace: { root: string; current(): boolean } | undefined;
  const desktop = new DesktopRequests({
    runtime: swarm.scoutRuntime?.desktop,
    approvals,
    ownerId,
    get sessionId() {
      return currentSessionId;
    },
    get enabled() {
      return protocol.initialized && protocol.desktopEnabled;
    },
    get interactive() {
      return protocol.initialized && !protocol.nonInteractive;
    },
    get accepting() {
      return drain.accepting && options.isStopping?.() !== true;
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  drain.attachDisposal(desktop, resourceCloseFailed);
  const commandRules = new CommandRuleRequests({
    approvals,
    ownerId,
    get enabled() {
      return protocol.initialized && protocol.commandRulesEnabled;
    },
    get interactive() {
      return protocol.initialized && !protocol.nonInteractive;
    },
    get accepting() {
      return drain.accepting && options.isStopping?.() !== true;
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  drain.attachDisposal(commandRules, resourceCloseFailed);
  const sessionModels = new SessionModelRequests({
    get sessions() {
      return swarm.scoutRuntime?.sessions;
    },
    get sessionId() {
      return currentSessionId;
    },
    get enabled() {
      return protocol.initialized && protocol.sessionModelEnabled;
    },
    get accepting() {
      return drain.accepting && options.isStopping?.() !== true;
    },
    get canReply() {
      return drain.alive && options.isStopping?.() !== true;
    },
    run,
    send,
    fail,
    failOperation: failBus,
    close: () => socket.destroy(),
  });
  drain.attachDisposal(sessionModels, resourceCloseFailed);
  const swarmControls = new SwarmControlRequests({
    queen: swarm.queen,
    run,
    send,
    fail,
    failOperation: failBus,
  });
  const hookDiagnostics = new HookDiagnostics({
    source: swarm.scoutRuntime,
    sessionId: () => currentSessionId,
    initialized: () => protocol.initialized,
    send,
  });
  socket.once("close", () => hookDiagnostics.dispose());
  let startupMode: { readonly mode: PermissionMode } | undefined;
  const fileSuggestions = new SessionFileSuggestionRequests({
    get sessions() {
      return swarm.scoutRuntime?.sessions;
    },
    get sessionId() {
      return currentSessionId;
    },
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  drain.attachDisposal(fileSuggestions, resourceCloseFailed);
  const deadline = setTimeout(() => socket.destroy(), 5000);

  // —— bus/event 订阅面：原子订阅（先快照后注册）、有界队列、溢出断连（凭 seq 可重放）。 ——
  const busPump = new BusSubscriptionPump(
    swarm.bus,
    socket,
    drain,
    send,
    options.eventQueueCapacity ?? 1024,
  );

  function send(value: unknown, onComplete?: (error?: Error | null) => void): boolean {
    if (!drain.alive) {
      onComplete?.(new Error("Original connection is closed"));
      return false;
    }
    return writeFrame(JSON.stringify(value) + "\n", onComplete);
  }

  function writeFrame(frame: string, onComplete?: (error?: Error | null) => void): boolean {
    if (socket.writableLength + Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
      socket.destroy();
      onComplete?.(new Error("Original connection frame capacity exceeded"));
      return false;
    }
    return drain.write(frame, onComplete);
  }

  function captureOutputOwner(sessionId: string): () => boolean {
    const revision = selectionRevision;
    const sessions = swarm.scoutRuntime?.sessions;
    const entry = sessions?.get?.(sessionId);
    return () =>
      drain.accepting &&
      selectionRevision === revision &&
      swarm.scoutRuntime?.sessions === sessions &&
      sessions?.get?.(sessionId) === entry;
  }

  function sendSessionOutput(
    value: unknown,
    fallback: SessionOutputFallback,
    current: () => boolean,
  ): boolean {
    if (!drain.alive) return false;
    const frame = JSON.stringify(value) + "\n";
    const bytes = Buffer.byteLength(frame);
    if (bytes <= MAX_FRAME_BYTES) return writeFrame(frame);
    return send(sessionOutput.offer(frame, bytes, fallback, current));
  }

  function fail(
    id: string | null,
    code: number,
    message: string,
    data?: unknown,
    complete?: () => void,
  ): void {
    send(
      { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } },
      complete,
    );
  }

  function sendTaskList(id: string, page: TaskListResponse): void {
    const response = { jsonrpc: "2.0", id };
    let dataBytes = Buffer.byteLength(JSON.stringify({ ...response, result: { data: [] } }) + "\n");
    let count = 0;
    let nextCursor: string | undefined;
    for (const [index, task] of page.data.entries()) {
      dataBytes += Buffer.byteLength(JSON.stringify(task)) + (index === 0 ? 0 : 1);
      if (dataBytes > MAX_FRAME_BYTES) break;
      const cursor = index + 1 < page.data.length ? task.id : page.nextCursor;
      const cursorBytes =
        cursor === undefined ? 0 : Buffer.byteLength(`,"nextCursor":${JSON.stringify(cursor)}`);
      if (dataBytes + cursorBytes <= MAX_FRAME_BYTES) {
        count = index + 1;
        nextCursor = cursor;
      }
    }
    if (count === 0 && (page.data.length > 0 || dataBytes > MAX_FRAME_BYTES)) {
      const message =
        "Task list response exceeds 64 KiB. Use codant task history to find the task.";
      const errorFrame = { ...response, error: { code: -32603, message } };
      fail(
        Buffer.byteLength(JSON.stringify(errorFrame) + "\n") <= MAX_FRAME_BYTES ? id : null,
        -32603,
        message,
      );
      return;
    }
    send({ ...response, result: { data: page.data.slice(0, count), nextCursor } });
  }

  function notifyStorageFailure(error: unknown): void {
    if (error instanceof BusStorageError) {
      try {
        swarm.onFatal?.(error);
      } catch (failure) {
        try {
          process.stderr.write(`Storage failure handler failed: ${String(failure)}\n`);
        } catch {
          // Reporting must not replace the original RPC failure.
        }
      }
    }
  }

  function failBus(id: string, error: unknown, data?: unknown, complete?: () => void): void {
    notifyStorageFailure(error);
    const { code, message } = operationFailure(error);
    fail(id, code, message, data, complete);
  }

  // DDD09: Oversized deltas are optional; the original terminal reply has its own delivery path.
  const sessionWriter = connectionSessionWriter({
    send,
    sendDroppable: (value) => {
      const frame = JSON.stringify(value) + "\n";
      if (drain.alive && Buffer.byteLength(frame) <= MAX_FRAME_BYTES) writeFrame(frame);
    },
    sendSessionOutput: (value, fallback) => {
      const sessionId = fallback.params.sessionId;
      const current = captureOutputOwner(sessionId);
      return sendSessionOutput(value, fallback, () => currentSessionId === sessionId && current());
    },
    protocolVersion: () => protocol.legacyVersion,
    supportsSearchStatusEvents: () => protocol.searchStatusEventsEnabled,
    alive: () => drain.alive,
    backlogged: () => socket.writableLength > DELTA_HIGH_WATER,
  });
  const inputViews = new SessionInputViewRequests({
    views: swarm.sessionEvents?.inputViews,
    get accepting() {
      return protocol.initialized && drain.accepting && options.isStopping?.() !== true;
    },
    capture: (sessionId) => {
      const revision = selectionRevision;
      const sessions = swarm.scoutRuntime?.sessions;
      const entry = sessions?.get?.(sessionId);
      const session = entry?.session;
      const observe = sessions?.observe;
      const status = sessions?.status;
      if (
        currentSessionId !== sessionId ||
        sessions === undefined ||
        observe === undefined ||
        status === undefined ||
        entry === undefined ||
        session === undefined
      )
        return undefined;
      const current = (): boolean => {
        if (
          !protocol.initialized ||
          !drain.accepting ||
          options.isStopping?.() === true ||
          selectionRevision !== revision ||
          currentSessionId !== sessionId ||
          swarm.scoutRuntime?.sessions !== sessions ||
          sessions.get?.(sessionId) !== entry ||
          entry.session !== session
        )
          return false;
        try {
          return status.call(sessions, sessionId).sessionId === sessionId;
        } catch {
          return false;
        }
      };
      return {
        owner: session,
        current,
        watchUnavailable: (unavailable) =>
          observe.call(sessions, sessionId, () => {
            if (!current()) unavailable();
          }),
      };
    },
    send,
    fail,
    close: () => socket.destroy(),
  });
  const attachment = new SessionAttachment((params) => {
    send({ jsonrpc: "2.0", method: "session/state", params });
  });

  function selectSession(sessionId: string): object | undefined {
    if (!drain.alive) return undefined;
    const revision = (selectionRevision = {});
    attachedWorkspace = undefined;
    inputViews.reset();
    const assertSelection = (): void => {
      if (selectionRevision !== revision)
        throw new Error("原连接的会话选择已变化，未覆盖较新现场。");
    };
    const sessions = swarm.scoutRuntime?.sessions;
    const original = sessions?.get?.(sessionId);
    desktop.select(sessionId);
    assertSelection();
    attachment.dispose();
    assertSelection();
    swarm.sessionEvents?.unbind(sessionWriter);
    assertSelection();
    swarm.sessionEvents?.bind(
      sessionId,
      sessionWriter,
      () =>
        drain.accepting &&
        currentSessionId === sessionId &&
        original !== undefined &&
        sessions?.get?.(sessionId) === original,
    );
    assertSelection();
    currentSessionId = sessionId;
    sessionModels.select(sessionId);
    assertSelection();
    hookDiagnostics.refresh();
    assertSelection();
    fileSuggestions.select(sessionId);
    assertSelection();
    return revision;
  }

  const sessionControls = new SessionControlRequests({
    get runtime() {
      return swarm.scoutRuntime;
    },
    approvals,
    ownerId,
    get sessionId() {
      return currentSessionId;
    },
    setStartupMode: (mode) => {
      startupMode = { mode };
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  const sessionLifecycle = new SessionLifecycleRequests({
    get runtime() {
      return swarm.scoutRuntime;
    },
    run,
    send,
    fail,
    failOperation: failBus,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    selectSession,
    captureSelection: () => selectionRevision,
    assertSelection: (revision) => {
      const stopping = options.isStopping?.() === true;
      if (revision !== selectionRevision || !drain.accepting || stopping)
        throw new Error("原连接已停止受理或会话绑定已变化，未选择旧现场。");
    },
    beginExitSelection: (sessionId) => {
      if (currentSessionId === sessionId) {
        selectionRevision = {};
        inputViews.reset();
      }
    },
    commitSelection: (session, revision, assertCurrent) => {
      const assertOriginal = (): void => {
        if (
          !drain.accepting ||
          options.isStopping?.() === true ||
          swarm.scoutRuntime?.sessions.get?.(session.id)?.session !== session
        )
          throw new Error("原连接或恢复会话现场已变化，未选择其它 owner。");
        assertCurrent();
      };
      if (selectionRevision !== revision) throw new Error("原连接会话绑定已变化，未覆盖较新现场。");
      assertOriginal();
      if (selectionRevision !== revision) throw new Error("原连接会话绑定已变化，未覆盖较新现场。");
      try {
        const committed = selectSession(session.id);
        if (
          committed === undefined ||
          selectionRevision !== committed ||
          currentSessionId !== session.id
        )
          throw new Error("原连接会话绑定未确认。");
        assertOriginal();
        if (selectionRevision !== committed) throw new Error("原连接会话绑定未确认。");
      } catch (error) {
        // A partial synchronous binding cannot be represented as a confirmed failure.
        socket.destroy();
        throw error;
      }
    },
    get startupMode() {
      return startupMode;
    },
    set startupMode(value) {
      startupMode = value;
    },
    notifyStorageFailure,
    releaseSession: (sessionId) => {
      if (currentSessionId !== sessionId) return;
      selectionRevision = {};
      inputViews.reset();
      desktop.select(undefined);
      attachment.dispose();
      swarm.sessionEvents?.unbind(sessionWriter);
      currentSessionId = undefined;
      sessionModels.select(undefined);
      fileSuggestions.select(undefined);
    },
  });
  const sessionSend = new SessionSendRequests({
    desktop: (sessionId, submissionId) => desktop.capture(sessionId, submissionId),
    get runtime() {
      return swarm.scoutRuntime;
    },
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    get permissionCeilingEnabled() {
      return protocol.permissionCeilingEnabled;
    },
    run,
    send,
    sendSessionOutput,
    captureOutputOwner,
    fail,
    failOperation: failBus,
  });
  const sessionCompaction = new SessionCompactionRequests({
    get runtime() {
      return swarm.scoutRuntime;
    },
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    get permissionCeilingEnabled() {
      return protocol.permissionCeilingEnabled;
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  const sessionInput = new SessionInputRequests({
    get runtime() {
      return swarm.scoutRuntime;
    },
    pool: options.sessionInputs,
    ownerId,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    get permissionCeilingEnabled() {
      return protocol.permissionCeilingEnabled;
    },
    submissions: sessionSend,
    send,
    fail,
  });
  drain.attachDisposal(sessionInput, resourceCloseFailed);
  const taskSubmissions = new TaskSubmissionRequests({
    onAccepted: (receipt) => hookDiagnostics.accepted(receipt),
    taskExecutor: swarm.taskExecutor,
    get permissionCeilingEnabled() {
      return protocol.permissionCeilingEnabled;
    },
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  const taskArtifacts = new HuntArtifactRequests({
    artifactInventory: swarm.artifactInventory,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  drain.attachDisposal(taskArtifacts, resourceCloseFailed);
  const taskQueries = connectTaskQueries(
    {
      ...(swarm.logs === undefined ? {} : { logs: swarm.logs }),
      bus: swarm.bus,
      events: swarm.sessionEvents,
      alive: () => drain.alive,
      backlogged: () => socket.writableLength > DELTA_HIGH_WATER,
      get queries() {
        return swarm.taskQueries;
      },
      run,
      send,
      fail,
      failOperation: failBus,
    },
    protocol,
    swarm.sandboxDiagnostics,
  );
  drain.attachDisposal(taskQueries, resourceCloseFailed);
  const inputQueue = new SessionQueueRequests({
    desktop: (sessionId, submissionId) => desktop.capture(sessionId, submissionId),
    runtime: swarm.scoutRuntime,
    queue: swarm.inputQueue,
    coordinator: swarm.inputCoordinator,
    ownerId,
    instanceId,
    get protocolVersion() {
      return protocol.version;
    },
    get nonInteractive() {
      return protocol.nonInteractive;
    },
    get accepting() {
      return protocol.initialized && drain.accepting;
    },
    get stopping() {
      return options.isStopping?.() === true || swarm.inputQueue?.stopping === true;
    },
    run,
    send,
    close: () => socket.destroy(),
    fail: (id, code, message, complete) => fail(id, code, message, undefined, complete),
    failOperation: (id, error, complete) => failBus(id, error, undefined, complete),
  });
  drain.attachDisposal(inputQueue, resourceCloseFailed);
  const skills = new SkillRequests({
    runtime: swarm.scoutRuntime,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    run,
    send,
    fail,
    failOperation: failBus,
  });
  drain.attachDisposal(skills, resourceCloseFailed);
  const mcp = new McpRequests({
    manager: swarm.mcpManager,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    run,
    send,
    close: () => socket.destroy(),
  });
  const network = new NetworkRequests({
    network: swarm.network,
    log: swarm.networkLog,
    get protocolVersion() {
      return protocol.version;
    },
    send,
    close: () => socket.destroy(),
  });
  const exec = new ExecRequests({
    runtime: swarm.execRuntime,
    get supportsSearchStatusEvents() {
      return protocol.searchStatusEventsEnabled;
    },
    get permissionCeilingEnabled() {
      return protocol.permissionCeilingEnabled;
    },
    pool: swarm.execTransfers,
    ownerId,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    get alive() {
      return drain.alive;
    },
    backlogged: () => socket.writableLength > DELTA_HIGH_WATER,
    run: (operation, onFailure) =>
      drain.run(() => {
        if (approvals === undefined)
          throw new Error("Original noninteractive approval owner unavailable");
        return approvals.runNonInteractive(ownerId, operation);
      }, onFailure),
    send,
    fail,
    failOperation: failBus,
  });
  drain.attachDisposal(exec, resourceCloseFailed);

  // DDD17：本连接的蚁群事件写器（swarm/subscribe 订阅后才挂上）。
  let swarmSubscribed = false;
  const swarmWriter = {
    writeNotification: (params: SwarmEvent): void => {
      send({ jsonrpc: "2.0", method: "swarm/event", params });
    },
    get alive(): boolean {
      return drain.alive && swarmSubscribed;
    },
  };

  socket.once("close", () => {
    clearTimeout(deadline);
    busPump.dispose();
    attachment.dispose();
    inputViews.dispose();
    swarm.sessionEvents?.unbind(sessionWriter);
    if (swarmSubscribed) {
      swarm.swarmHub?.unsubscribe(swarmWriter);
      swarmSubscribed = false;
    }
  });
  socket.on("error", () => socket.destroy());

  socket.on("data", (chunk: Buffer) => {
    let frames: string[];
    try {
      frames = decoder.push(chunk);
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error("Invalid frame"));
      return;
    }
    for (const frame of frames) {
      if (!drain.accepting) break;
      let value: unknown;
      try {
        value = JSON.parse(frame);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        fail(null, -32700, "Parse error");
        continue;
      }
      const parsed = requestSchema.safeParse(value);
      if (!parsed.success) {
        fail(null, -32600, "Invalid request");
        continue;
      }
      const { id, method, params } = parsed.data;
      if (id === undefined) continue; // 通知不改变连接状态（S0 语义沿用）。
      if (method === "daemon/initialize") {
        protocol.initialize(id, params);
      } else if (!protocol.initialized) fail(id, -32002, "Not initialized");
      else if (method === "approval/subscribe") {
        if (!approvalSubscribeParamsSchema.safeParse(params).success)
          fail(id, -32602, "Invalid params");
        else {
          try {
            if (approvals === undefined) throw new Error("Approval owner unavailable");
            approvals.run(ownerId, () => approvals.assertOwner());
            approvalClosedEnabled = true;
            send({ jsonrpc: "2.0", id, result: { subscribed: true } });
          } catch {
            fail(id, -32001, "Approval owner unavailable");
          }
        }
      } else if (sessionOutput.handle(id, method, params)) continue;
      else if (desktop.handle(id, method, params)) continue;
      else if (commandRules.handle(id, method, params)) continue;
      else if (sessionModels.handle(id, method, params)) continue;
      else if (modelSetup.handle(id, method, params)) continue;
      else if (inputViews.handle(id, method, params)) continue;
      else if (inputQueue.handle(id, method, params)) continue;
      else if (fileSuggestions.handle(id, method, params)) continue;
      else if (taskQueries.handle(id, method, params)) continue;
      else if ((DAILY_QUERY_METHODS as readonly string[]).includes(method))
        fail(id, -32601, new DailyToolsUnavailableError(protocol.legacyVersion).message);
      else if (lifecycle.handle(id, method, params)) continue;
      else if (history.handle(id, method, params)) continue;
      else if (sessionLifecycle.handle(id, method, params)) continue;
      else if (sessionControls.handle(id, method, params)) continue;
      else if (sessionInput.handle(id, method, params)) continue;
      else if (sessionSend.handle(id, method, params)) continue;
      else if (sessionCompaction.handle(id, method, params)) continue;
      else if (skills.handle(id, method, params)) continue;
      else if (mcp.handle(id, method, params)) continue;
      else if (network.handle(id, method, params)) continue;
      else if (exec.handle(id, method, params)) continue;
      else if (taskArtifacts.handle(id, method, params)) continue;
      else if (taskSubmissions.handle(id, method, params)) continue;
      else if (method === "task/get") {
        const input = taskGetParamsSchema.safeParse(params);
        if (!input.success) fail(id, -32602, "Invalid params");
        else {
          try {
            const view = swarm.bus.taskGet(input.data.taskId);
            send({
              jsonrpc: "2.0",
              id,
              result: {
                task: view.task,
                signals: view.signals,
                ...(view.lease !== undefined ? { lease: view.lease } : {}),
              },
            });
          } catch (error) {
            failBus(id, error);
          }
        }
      } else if (method === "task/list") {
        const input = taskListParamsSchema.safeParse(params);
        if (!input.success) fail(id, -32602, "Invalid params");
        else {
          try {
            const page = swarm.bus.taskList(input.data.cursor, input.data.limit ?? 20);
            sendTaskList(id, page);
          } catch (error) {
            failBus(id, error);
          }
        }
      } else if (method === "task/cancel") {
        const input = taskCancelParamsSchema.safeParse(params);
        if (!input.success) fail(id, -32602, "Invalid params");
        // DDD29 C1/C4：经 runtime 取消链（冻结→撤权→收束→bus.cancel→worktree 清理）；
        // ok=请求受理（≠副作用撤回证明——DDD04 §12.4）。无 runtime 时退回纯 bus.cancel。
        else if (swarm.scoutRuntime?.cancelHunt !== undefined) {
          const reason = input.data.reason ?? "用户取消";
          run(
            async () => {
              const result = await swarm.scoutRuntime?.cancelHunt?.(input.data.taskId, reason);
              if (result?.ok !== true) throw new Error("Cancellation request was not accepted");
              send({ jsonrpc: "2.0", id, result: { ok: true } });
            },
            (error: unknown) => {
              notifyStorageFailure(error);
              fail(
                id,
                -32000,
                `cancel failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            },
          );
        } else {
          try {
            swarm.bus.cancel(input.data.taskId, input.data.reason ?? "用户取消");
            send({ jsonrpc: "2.0", id, result: { ok: true } });
          } catch (error) {
            failBus(id, error);
          }
        }
      } else if (busPump.handle(id, method, params, fail, failBus)) continue;
      else if (models.handle(id, method, params)) {
        continue;
      } else if (capacity.handle(id, method, params)) {
        continue;
      } else if (method === "swarm/snapshot") {
        if (swarm.swarmHub === undefined) fail(id, -32601, "Swarm hub not available");
        else {
          send({ jsonrpc: "2.0", id, result: swarm.swarmHub.snapshot() });
        }
      } else if (method === "swarm/subscribe") {
        const parsed = swarmSubscribeParamsSchema.safeParse(params);
        if (!parsed.success) fail(id, -32602, "Invalid params");
        else {
          if (swarm.swarmHub === undefined) {
            fail(id, -32601, "Swarm hub not available");
          } else {
            const hub = swarm.swarmHub;
            if (!swarmSubscribed) {
              swarmSubscribed = true;
              hub.subscribe(swarmWriter);
            }
            const replay =
              parsed.data.fromSeq === undefined ? [] : hub.replayFrom(parsed.data.fromSeq);
            send({
              jsonrpc: "2.0",
              id,
              result: {
                subscribed: true,
                fromSeq: parsed.data.fromSeq ?? hub.snapshot().seq,
                // 缓存缺口时 replay=null——客户端应整快照重置
                replay: replay ?? null,
              },
            });
          }
        }
      } else if (swarmControls.handle(id, method, params)) continue;
      else if (method === "session/attach") {
        const parsed = sessionAttachParamsSchema.safeParse(params);
        const sessions = swarm.scoutRuntime?.sessions;
        const status = sessions?.status,
          observe = sessions?.observe;
        if (protocol.legacyVersion === PROTOCOL_VERSION) fail(id, -32601, "Method not found");
        else if (!parsed.success) fail(id, -32602, "Invalid params");
        else if (!sessions || !status || !observe || !swarm.sessionEvents)
          fail(id, -32601, "Active session attachment not available");
        else {
          try {
            const result = attachment.attach(
              parsed.data.sessionId,
              { status: status.bind(sessions), observe: observe.bind(sessions) },
              selectSession,
            );
            const entry = sessions.get?.(result.sessionId);
            const attachedSession = entry?.session;
            const revision = selectionRevision;
            if (attachedSession !== undefined) {
              attachedWorkspace = {
                root: attachedSession.workspaceRoot,
                current: () =>
                  drain.accepting &&
                  options.isStopping?.() !== true &&
                  selectionRevision === revision &&
                  currentSessionId === result.sessionId &&
                  swarm.scoutRuntime?.sessions === sessions &&
                  sessions.get?.(result.sessionId) === entry &&
                  entry?.session === attachedSession &&
                  status.call(sessions, result.sessionId).sessionId === result.sessionId,
              };
            }
            const notice = entry?.compactionPostNotice;
            send({ jsonrpc: "2.0", id, result }, (error) => {
              if (error || !drain.alive) return;
              if (currentSessionId !== result.sessionId) return;
              if (sessions.get?.(result.sessionId) !== entry) return;
              capacity.refreshActivity();
              if (!notice) return;
              if (entry?.compactionPostNotice !== notice) return;
              sessionWriter.writeNotification(toWireSessionEvent(notice));
            });
          } catch (error) {
            failBus(id, error);
          }
        }
      } else if (method === "session/workspaceMatch") {
        const parsed = sessionWorkspaceMatchParamsSchema.safeParse(params);
        if (protocol.legacyVersion === PROTOCOL_VERSION) fail(id, -32601, "Method not found");
        else if (!parsed.success) fail(id, -32602, "Invalid params");
        else {
          const owner = currentSessionId === parsed.data.sessionId ? attachedWorkspace : undefined;
          run(
            async () => {
              let matches = false;
              try {
                if (owner?.current()) {
                  // Resolve only the runtime-owned directory, never a path supplied by the peer.
                  const canonical = await realpath(owner.root);
                  matches =
                    canonical === parsed.data.workspaceRoot &&
                    (await stat(canonical)).isDirectory() &&
                    attachedWorkspace === owner &&
                    owner.current();
                }
              } catch {
                // An unavailable directory or session cannot confirm a workspace.
              }
              send({ jsonrpc: "2.0", id, result: { matches } });
            },
            (error) => failBus(id, error),
          );
        }
      } else if (method.startsWith("memory/")) {
        run(
          () =>
            handleMemoryRequest(
              method,
              params,
              swarm.scoutRuntime?.memory,
              (result) => send({ jsonrpc: "2.0", id, result }),
              (code, message, idOverride) => fail(idOverride === null ? null : id, code, message),
              swarm.scoutRuntime?.setMemoryEnabled?.bind(swarm.scoutRuntime),
              {
                id,
                protocolVersion: protocol.legacyVersion,
                memoryUsageEnabled: protocol.memoryUsageEnabled,
              },
            ),
          (error) => failBus(id, error),
        );
      } else fail(id, -32601, "Method not found");
    }
  });
}
