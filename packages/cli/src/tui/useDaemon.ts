import { useDaemonSavedQueries } from "./daemon-saved-queries.js";
import { useDaemonSessionEvents } from "./daemon-session-events.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { SqliteRuntime } from "@codant/api/client";
import type { SessionEventWire, SessionStateNotification } from "@codant/api/protocol";
import type { HookDiagnosticNotification } from "@codant/api/hook-diagnostic-protocol";
import type { ApprovalRequest, SessionState } from "./connection.js";
import type { ApprovalClosedNotification } from "@codant/api/approval-notice-protocol";
import type { BusEvent, SwarmEventWire } from "./connection.js";
import type { DaemonHook, RenderedTurn, TuiDaemonEvent, WorkspaceBinding } from "./daemon-types.js";
import { TuiDaemonClient, TuiRpcError } from "./connection.js";
import { bootstrapDaemon } from "./daemon-bootstrap.js";
import { useDaemonModelSelection } from "./daemon-model-selection.js";
import { useDaemonModelSetup } from "./daemon-model-setup.js";
import { useDaemonComputer } from "./daemon-computer.js";
import { useDaemonCapacity } from "./daemon-capacity.js";
import { capacityActivityText, capacityWaitUntil } from "../capacity-display.js";
import type { ModelCapacityActivity } from "@codant/api/model-capacity-protocol";
import { INITIAL_STATE } from "./daemon-state.js";
import { useDaemonSwarm } from "./daemon-swarm.js";
import { useDaemonSender } from "./daemon-sender.js";
import { useDaemonParallelSubmit } from "./daemon-parallel-submit.js";
import { useDaemonSessions, useDaemonInitSubmit } from "./daemon-sessions.js";
import { useDaemonContext, type ShownCompactionWarning } from "./daemon-context.js";
import { useDaemonApprovals } from "./daemon-approvals.js";
import { useDaemonControls } from "./daemon-controls.js";
import { useDaemonInventory } from "./daemon-inventory.js";
import { useDaemonRecovery, type RecoveryState } from "./daemon-recovery.js";
import { useDaemonHistory } from "./daemon-history.js";
import { useDaemonMemory } from "./daemon-memory.js";
import { useDaemonScheduler } from "./daemon-scheduler.js";
import { useDaemonSkills } from "./daemon-skills.js";
import { useDaemonSkillSubmit } from "./daemon-skill-submit.js";
import { useDaemonNetwork } from "./daemon-network.js";
import { useDaemonSandbox } from "./daemon-sandbox.js";
import { useDaemonSuggestions } from "./daemon-suggestions.js";
import { useDaemonPlans } from "./daemon-plans.js";
import { useDaemonWorkspaceDiff } from "./daemon-workspace-diff.js";
import { useDaemonUsage } from "./daemon-usage.js";
import { useDaemonInputQueue } from "./daemon-input-queue.js";
import { asciiHookDiagnostic } from "./hook-diagnostic-display.js";
import { TuiInputViews, type InputViewBudget } from "./daemon-input-views.js";
const DELTA_FLUSH_MS = 100;
export function useDaemon(
  onEvent: (event: TuiDaemonEvent) => void,
  endpoint: string,
  initialMode?: string,
  continueLast?: boolean,
  sqliteRuntime?: SqliteRuntime,
  closing?: { readonly current: boolean },
  captureMessageScene?: () => () => boolean,
  ascii = false,
): DaemonHook {
  const clientRef = useRef<TuiDaemonClient | undefined>(undefined);
  const sqliteRuntimeRef = useRef<SqliteRuntime | undefined>(undefined);
  const runtime = (sqliteRuntimeRef.current ??= sqliteRuntime ?? new SqliteRuntime());
  const sessionIdRef = useRef<string | undefined>(undefined);
  const workspaceBindingRef = useRef<WorkspaceBinding | undefined>(undefined);
  const history = useDaemonHistory(clientRef);
  const memory = useDaemonMemory(clientRef);
  const [state, setState] = useState<SessionState>(INITIAL_STATE);
  const [capacityActivity, setCapacityActivity] = useState<ModelCapacityActivity | undefined>();
  const clearCapacityActivity = useCallback(() => setCapacityActivity(undefined), []);
  /** DDD17：见过的蚁 id（≥2 时工具行显示 [蚁名] 归属——单蚁省略防噪音）。 */
  const seenAntsRef = useRef(new Set<string>());
  const busyStartRef = useRef<number | undefined>(undefined);
  const busyRef = useRef(false);
  const planTurnEpochRef = useRef(0);
  const activeTurnRef = useRef<string | undefined>(undefined);
  const finishedTurnsRef = useRef(new Set<string>());
  /** DDD17：压缩进行中（排队文案的"为什么排队"）。 */
  const compactingRef = useRef(false);
  const compactionWarningRef = useRef<ShownCompactionWarning | undefined>(undefined);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const scheduler = useDaemonScheduler(clientRef, onEventRef);
  const { swarm, refreshSwarm, startSwarm, resetSwarm, receiveSwarm, receiveSwarmBus } =
    useDaemonSwarm(clientRef, onEventRef, ascii);
  // 流式合并缓冲 + 定时器
  const deltaBufRef = useRef<{ turnId: string; text: string } | undefined>(undefined);
  const flushTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);
  // 终态去重：turn/completed 事件渲染后，RPC 回包不再重复渲染
  const renderedTurnRef = useRef<RenderedTurn | undefined>(undefined);
  // 会话事件 seq 断档检测（只提示一次/轮，终态兜底不重放）
  const lastSeqRef = useRef(new Map<string, number>());
  const seqGapNotedRef = useRef(new Set<string>());
  const sessionChangeRef = useRef<symbol | undefined>(undefined);
  const recoveryRef = useRef<RecoveryState | undefined>(undefined);
  const inputViewsRef = useRef<TuiInputViews | undefined>(undefined);
  const inputViewsEpochRef = useRef<object>({});
  const inputViewsBudgetRef = useRef<
    { sessionId: string; instanceId: string; budget: InputViewBudget } | undefined
  >(undefined);
  const stopInputViews = useCallback((): void => {
    const original = inputViewsRef.current;
    original?.stop();
    if (inputViewsRef.current === original) inputViewsRef.current = undefined;
  }, []);
  const startInputViews = useCallback(
    (client: TuiDaemonClient, sessionId: string, fresh: boolean): void => {
      stopInputViews();
      const instanceId = client.instanceId;
      const connection = client.connectionIdentity;
      if (instanceId === undefined || connection === undefined) return;
      const epoch = {};
      inputViewsEpochRef.current = epoch;
      let retained = inputViewsBudgetRef.current;
      if (retained?.sessionId !== sessionId || retained.instanceId !== instanceId) {
        retained = { sessionId, instanceId, budget: { records: new Map(), units: 0 } };
        inputViewsBudgetRef.current = retained;
      }
      const owner: TuiInputViews = new TuiInputViews(
        client,
        sessionId,
        instanceId,
        connection,
        (): boolean =>
          inputViewsRef.current === owner &&
          clientRef.current === client &&
          sessionIdRef.current === sessionId,
        () =>
          inputViewsEpochRef.current === epoch &&
          clientRef.current === client &&
          sessionIdRef.current === sessionId &&
          client.connectionIdentity === connection &&
          client.instanceId === instanceId,
        () => sessionChangeRef.current !== undefined || !client.connected,
        (event) => onEventRef.current(event),
        fresh,
        retained.budget,
        [...lastSeqRef.current.keys(), ...finishedTurnsRef.current],
      );
      inputViewsRef.current = owner;
      void owner.start().catch(() => {
        if (inputViewsRef.current !== owner) return;
        inputViewsRef.current = undefined;
        owner.stop();
        if (client.connected && sessionIdRef.current === sessionId)
          onEventRef.current({
            kind: "system",
            text: "其他客户端的输入同步未确认；请查看会话历史。",
            asciiText:
              "Input synchronization from other clients is unconfirmed. See session history.",
          });
      });
    },
    [stopInputViews],
  );
  const updateState = useCallback(
    (partial: Partial<SessionState>) => {
      const identityChanged = "sessionId" in partial;
      if (identityChanged) {
        if (partial.sessionId !== sessionIdRef.current) {
          clearCapacityActivity();
          finishedTurnsRef.current.clear();
          lastSeqRef.current.clear();
          seqGapNotedRef.current.clear();
        }
        recoveryRef.current = undefined;
        sessionIdRef.current = partial.sessionId;
      }
      setState((prev) => ({
        ...prev,
        ...(identityChanged ? { permissionMode: "confirm" } : {}),
        ...partial,
      }));
    },
    [clearCapacityActivity],
  );

  const flushDelta = useCallback((): void => {
    if (flushTimerRef.current !== undefined) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = undefined;
    }
    const buffered = deltaBufRef.current;
    deltaBufRef.current = undefined;
    if (buffered !== undefined && buffered.text.length > 0) {
      onEventRef.current({ kind: "assistant-delta", ...buffered });
    }
  }, []);

  const discardDelta = useCallback((): void => {
    if (flushTimerRef.current !== undefined) clearTimeout(flushTimerRef.current);
    flushTimerRef.current = undefined;
    deltaBufRef.current = undefined;
  }, []);

  const queueDelta = useCallback(
    (turnId: string, delta: string): void => {
      const buffered = deltaBufRef.current;
      if (buffered !== undefined && buffered.turnId !== turnId) flushDelta();
      deltaBufRef.current =
        buffered !== undefined && buffered.turnId === turnId
          ? { turnId, text: buffered.text + delta }
          : { turnId, text: delta };
      if (flushTimerRef.current === undefined) {
        flushTimerRef.current = setTimeout(() => {
          flushTimerRef.current = undefined;
          flushDelta();
        }, DELTA_FLUSH_MS);
      }
    },
    [flushDelta],
  );

  const setBusy = useCallback(
    (phase: string | undefined): void => {
      const recovery = recoveryRef.current;
      if (recovery?.client === clientRef.current && recovery?.sessionId === sessionIdRef.current) {
        if (phase === undefined && recovery?.status === "busy") phase = "蚁群工作中";
      }
      if (phase === undefined) {
        setCapacityActivity(undefined);
        flushDelta();
        busyStartRef.current = undefined;
        busyRef.current = false;
        updateState({ busy: false, elapsedMs: 0, phase: undefined });
      } else {
        busyRef.current = true;
        if (busyStartRef.current === undefined) busyStartRef.current = Date.now();
        updateState({ busy: true, phase });
      }
    },
    [flushDelta, updateState],
  );

  const {
    submit: submitInput,
    durableInputs,
    hasVolatileInputs,
    closeInputs,
    requestInFlightRef,
    resetSender,
    drainQueue,
    resumeQueue,
    hasHeld,
    notifyHeld,
    getQueueHold,
    ensureQueueHold,
    releaseQueueHold,
    pauseQueue,
  } = useDaemonSender({
    workspaceBindingRef,
    permissionMode: state.permissionMode,
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    recoveryRef,
    busyRef,
    activeTurnRef,
    finishedTurnsRef,
    compactingRef,
    renderedTurnRef,
    onEventRef,
    setBusy,
    flushDelta,
    updateState,
  });

  const handleSessionEvent = useDaemonSessionEvents({
    ascii,
    clientRef,
    onEventRef,
    planTurnEpochRef,
    activeTurnRef,
    finishedTurnsRef,
    lastSeqRef,
    seqGapNotedRef,
    seenAntsRef,
    renderedTurnRef,
    compactingRef,
    compactionWarningRef,
    recoveryRef,
    requestInFlightRef,
    flushDelta,
    queueDelta,
    setBusy,
  });

  const {
    exitSession,
    resumeSession,
    newSession,
    initializeSession,
    initialSessionOwner,
    sessionOwner,
    resetSessions,
    recoverWorkspace,
  } = useDaemonSessions({
    stopInputViews,
    startInputViews,
    workspaceBindingRef,
    continueLast,
    initialMode,
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    recoveryRef,
    busyRef,
    requestInFlightRef,
    onEventRef,
    updateState,
    setBusy,
    discardDelta,
    resetSender,
    drainQueue,
    hasHeld,
    notifyHeld,
    getQueueHold,
    ensureQueueHold,
    releaseQueueHold,
    pauseQueue,
    clearCapacityActivity,
  });
  const onRecovered = useCallback(
    (client: TuiDaemonClient, sessionId: string): void => {
      void recoverWorkspace(client, sessionId);
      startInputViews(client, sessionId, false);
    },
    [recoverWorkspace, startInputViews],
  );
  const { resetRecovery, recoverSession, receiveState } = useDaemonRecovery({
    onRecovered,
    clientRef,
    sessionIdRef,
    requestInFlightRef,
    recoveryRef,
    onEventRef,
    updateState,
    setBusy,
    resumeQueue,
  });

  const {
    approval,
    ownApprovalSettled,
    respondApproval,
    receiveApproval,
    closeApproval,
    resetApprovals,
    rules,
  } = useDaemonApprovals(clientRef, onEventRef, sessionOwner);

  const modelSelection = useDaemonModelSelection({
    ascii,
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    sessionOwner,
    state,
    updateState,
  });
  const modelSetup = useDaemonModelSetup(clientRef, state);
  const computer = useDaemonComputer({
    clientRef,
    sessionIdRef,
    state,
    onEventRef,
    initializeSession,
    sessionOwner,
  });
  const onObservedPermissionMode = useCallback(
    (permissionMode: string) => updateState({ permissionMode }),
    [updateState],
  );
  const inputQueue = useDaemonInputQueue(
    clientRef,
    sessionIdRef,
    state,
    sessionOwner,
    sessionChangeRef,
    onObservedPermissionMode,
    ascii,
  );
  const submit = useDaemonInitSubmit({
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    initializeSession,
    initialSessionOwner,
    sessionOwner,
    submit: submitInput,
  });

  const { receivePlan, disconnectPlan } = useDaemonPlans({
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    onEventRef,
    busyRef,
    planTurnEpochRef,
    state,
    queue: inputQueue.state,
    sessionOwner,
  });
  const workspaceDiff = useDaemonWorkspaceDiff(
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    sessionOwner,
  );
  const { command: capacityCommand, bind: bindCapacity } = useDaemonCapacity(
    clientRef,
    onEventRef,
    sessionIdRef,
    setCapacityActivity,
    ascii,
  );
  const showUsage = useDaemonUsage({
    ascii,
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    onEventRef,
    sessionOwner,
  });
  const networkStatus = useDaemonNetwork(clientRef, sessionOwner, ascii);
  const sandbox = useDaemonSandbox(clientRef, sessionOwner, ascii);
  const fileSuggestions = useDaemonSuggestions(
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    sessionOwner,
  );
  const { skills, resetSkills } = useDaemonSkills(
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    sessionOwner,
    ascii,
  );
  const submitSkill = useDaemonSkillSubmit({
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    initializeSession,
    initialSessionOwner,
    sessionOwner,
    submit,
  });

  const submitParallel = useDaemonParallelSubmit({
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    onEventRef,
    initializeSession,
    submit,
  });

  const { compactNow, contextBreakdown, resetContext } = useDaemonContext({
    clientRef,
    sessionIdRef,
    renderedSessionId: state.sessionId,
    busyRef,
    requestInFlightRef,
    compactingRef,
    onEventRef,
    setBusy,
    drainQueue,
    hasHeld,
    pauseQueue,
    notifyHeld,
    compactionWarningRef,
  });

  const { setMode, refresh, resetControls, noteKeystroke } = useDaemonControls({
    clientRef,
    sessionIdRef,
    renderedSessionId: state.sessionId,
    suspendPermissions: inputQueue.suspendPermissions,
    onEventRef,
    updateState,
  });

  const inventory = useDaemonInventory({
    clientRef,
    sessionIdRef,
    renderedSessionId: state.sessionId,
    sessionOwner,
    onEventRef,
  });

  // 连接初始化
  useEffect(() => {
    const client = new TuiDaemonClient(endpoint);
    clientRef.current = client;
    const detachCapacity = bindCapacity(client);
    let alive = true;
    let hasHookConfiguration = false;
    const isCurrent = (): boolean =>
      alive && clientRef.current === client && closing?.current !== true;
    const clearHookConfiguration = (): void => {
      if (!hasHookConfiguration) return;
      hasHookConfiguration = false;
      onEventRef.current({ kind: "hook-configuration-reset" });
    };

    client.on("stateChange", (status: string) => {
      if (!isCurrent()) return;
      if (status !== "connected") {
        clearHookConfiguration();
        stopInputViews();
        disconnectPlan();
        resetRecovery();
        resetApprovals();
        resetContext();
        resetControls();
        inventory.resetInventory();
        resetSkills();
        resetSessions(true);
        resetSwarm();
        discardDelta();
        resetSender();
      }
      updateState({ status: status as SessionState["status"] });
    });
    client.on("reconnecting", (attempt: number) => {
      if (!isCurrent()) return;
      updateState({ status: "reconnecting", reconnectAttempt: attempt });
    });
    client.on("connectionError", (text: string) => {
      if (isCurrent()) onEventRef.current({ kind: "system", text });
    });
    client.on("reconnected", (identity: { previousInstanceId?: string; instanceId?: string }) => {
      if (!isCurrent()) return;
      if (identity.previousInstanceId !== identity.instanceId) resetSessions();
      updateState({ status: "connected", reconnectAttempt: 0 });
      startSwarm(
        client,
        identity.instanceId !== undefined && identity.previousInstanceId === identity.instanceId,
      );
      void recoverSession(client, identity);
    });
    client.on("sessionState", (event: SessionStateNotification) => {
      if (isCurrent()) receiveState(client, event);
    });
    client.on("sessionEvent", (event: SessionEventWire) => {
      if (!isCurrent() || event.sessionId !== sessionIdRef.current) return;
      receivePlan(event);
      handleSessionEvent(event);
      inputViewsRef.current?.onTurn(event.turnId);
    });
    client.on("hookDiagnostic", (event: HookDiagnosticNotification) => {
      if (!isCurrent() || !["configured", "failed", "unknown", "rejected"].includes(event.phase))
        return;
      const hookConfiguration =
        (event.phase === "configured" || event.phase === "rejected") &&
        event.event === undefined &&
        event.sessionId === undefined &&
        event.taskId === undefined &&
        event.rootTaskId === undefined;
      if (hookConfiguration) hasHookConfiguration = true;
      onEventRef.current({
        kind: "system",
        text: `[hooks] ${event.message}`,
        asciiText: asciiHookDiagnostic(event),
        ...(hookConfiguration ? { hookConfiguration: true } : {}),
      });
    });
    client.on("hookDiagnosticError", (text: string) => {
      if (isCurrent())
        onEventRef.current({
          kind: "system",
          text,
          asciiText: "[hooks] Invalid diagnostic notification. Check daemon logs.",
        });
    });
    client.on("approvalRequest", (request: ApprovalRequest) => {
      if (!isCurrent()) return;
      receiveApproval(request);
    });
    client.on("approvalClosed", (notice: ApprovalClosedNotification) => {
      if (isCurrent()) closeApproval(notice);
    });
    client.on("commandRulesChanged", ({ revision }: { revision: number }) => {
      if (isCurrent())
        onEventRef.current({
          kind: "system",
          text: `[命令规则] 修订 ${revision}；/rules 查阅当前规则。`,
        });
    });
    client.on("swarmEvent", (event: SwarmEventWire) => {
      if (isCurrent()) receiveSwarm(client, event);
    });
    client.on("busEvent", (event: BusEvent) => {
      if (isCurrent()) receiveSwarmBus(client, event.kind);
    });

    let startupSceneCurrent = (): boolean => false;
    try {
      startupSceneCurrent = captureMessageScene?.() ?? (() => true);
    } catch {
      // A missing display identity must not prevent the daemon from starting.
    }
    void bootstrapDaemon({
      client,
      ascii,
      sqliteRuntime: runtime,
      continueLast,
      initializeSession,
      updateState,
      emit: (event) => onEventRef.current(event),
      getSessionId: () => sessionIdRef.current,
      isCurrent,
      isProgressCurrent: startupSceneCurrent,
      onReady: () => startSwarm(client),
    });

    return () => {
      alive = false;
      detachCapacity();
      stopInputViews();
      client.disconnect();
      if (clientRef.current !== client) return;
      clearHookConfiguration();
      resetApprovals();
      resetContext();
      resetControls();
      inventory.resetInventory();
      resetSkills();
      resetSessions();
      resetSwarm();
      discardDelta();
      resetSender();
      clientRef.current = undefined;
      sessionIdRef.current = undefined;
      recoveryRef.current = undefined;
    };
  }, [
    endpoint,
    ascii,
    runtime,
    stopInputViews,
    closing,
    captureMessageScene,
    bindCapacity,
    updateState,
    handleSessionEvent,
    receivePlan,
    disconnectPlan,
    initialMode,
    initializeSession,
    discardDelta,
    resetSender,
    resetSessions,
    resetContext,
    resetControls,
    inventory.resetInventory,
    resetSkills,
    receiveApproval,
    closeApproval,
    resetApprovals,
    resetRecovery,
    recoverSession,
    receiveState,
    startSwarm,
    resetSwarm,
    receiveSwarm,
    receiveSwarmBus,
  ]);

  // 耗时计时器（busy 时每秒更新）
  useEffect(() => {
    if (!state.busy) return;
    const timer = setInterval(() => {
      if (busyStartRef.current !== undefined) {
        updateState({ elapsedMs: Date.now() - busyStartRef.current });
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [state.busy, updateState]);

  const skillsToggle = useCallback(async (name: string, enabled: boolean): Promise<boolean> => {
    const client = clientRef.current;
    if (client === undefined || !client.connected) return false;
    const result = await client.skillsToggle(name, enabled).catch(() => undefined);
    return result?.ok === true;
  }, []);

  /** DDD20 A：中断当前轮（busy Esc）。 */
  const interruptTurn = useCallback(async (): Promise<void> => {
    const client = clientRef.current;
    const sessionId = state.sessionId;
    if (client === undefined || !client.connected || sessionId === undefined) return;
    await client.sessionInterrupt(sessionId).catch(() => undefined);
  }, [state.sessionId]);

  /** DDD20 D：给蚁发消息（/ant <id> <msg>）。 */
  const antMessage = useCallback(
    async (antId: string, content: string): ReturnType<DaemonHook["antMessage"]> => {
      const client = clientRef.current;
      const sessionId = sessionIdRef.current,
        scene = sessionChangeRef.current;
      if (client === undefined || !client.connected) return { ok: false, reason: "daemon 未连接" };
      let result: { ok: boolean; reason?: string; unconfirmed?: true };
      try {
        const receipt: unknown = await client.swarmMessage(antId, content);
        if (
          typeof receipt !== "object" ||
          receipt === null ||
          Array.isArray(receipt) ||
          !("ok" in receipt) ||
          typeof receipt.ok !== "boolean"
        )
          result = { ok: false, unconfirmed: true, reason: "daemon 返回了无效投递回执" };
        else
          result = receipt.ok === true ? { ok: true } : { ok: false, reason: "daemon 未受理消息" };
      } catch (error) {
        result = {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
          ...(error instanceof TuiRpcError ? {} : { unconfirmed: true as const }),
        };
      }
      if (
        clientRef.current !== client ||
        !client.connected ||
        sessionIdRef.current !== sessionId ||
        sessionChangeRef.current !== scene
      )
        return undefined;
      return result;
    },
    [],
  );

  const { memorySave, memorySet, memoryRollback, memoryForget, listSessions } =
    useDaemonSavedQueries(clientRef, onEventRef);

  const busyCapacity =
    state.busy &&
    sessionChangeRef.current === undefined &&
    capacityActivity?.sessionId === state.sessionId
      ? capacityActivity
      : undefined;
  const capacityPhase = capacityActivityText(busyCapacity, ascii);
  return {
    workspaceRoot: () =>
      workspaceBindingRef.current?.current() ? workspaceBindingRef.current.root : undefined,
    modelSetup,
    modelSelection,
    rules,
    state:
      capacityPhase === undefined
        ? state
        : { ...state, phase: capacityPhase, capacityWaitUntil: capacityWaitUntil(busyCapacity) },
    inputQueue,
    computer,
    durableInputs,
    hasVolatileInputs,
    closeInputs,
    stopRuntime: () => runtime.stop(),
    approval,
    ownApprovalSettled,
    submit,
    submitParallel,
    submitSkill,
    skills,
    scheduler,
    respondApproval,
    setMode,
    resumeSession,
    newSession,
    listSessions,
    history,
    memory,
    networkStatus,
    sandbox,
    fileSuggestions,
    memorySave,
    memorySet,
    memoryForget,
    memoryRollback,
    interruptTurn,
    antMessage,
    skillsList: inventory.skillsList,
    skillsToggle,
    mcpStatus: inventory.mcpStatus,
    mcp: inventory.mcp,
    compactNow,
    contextBreakdown,
    showUsage,
    capacityCommand,
    workspaceDiff,
    refresh,
    exitSession,
    noteKeystroke,
    swarm,
    refreshSwarm,
  };
}
