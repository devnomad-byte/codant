import { useCallback, useRef, type RefObject } from "react";
import { sessionInitOperationSchema } from "@codant/api/daily-input-protocol";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { SessionState, TuiDaemonClient, TuiSessionSelection } from "./connection.js";
import { isSessionResumeWorkspaceRejection } from "./connection-frame.js";
import type { DaemonHook, TuiDaemonEvent, WorkspaceBinding } from "./daemon-types.js";
import type { RecoveryState } from "./daemon-recovery.js";

interface SessionsOptions {
  readonly stopInputViews?: () => void;
  readonly startInputViews?: (client: TuiDaemonClient, sessionId: string, fresh: boolean) => void;
  readonly workspaceBindingRef?: RefObject<WorkspaceBinding | undefined>;
  continueLast?: boolean | undefined;
  initialMode?: string | undefined;
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  sessionChangeRef: RefObject<symbol | undefined>;
  recoveryRef: RefObject<RecoveryState | undefined>;
  busyRef: RefObject<boolean>;
  requestInFlightRef: RefObject<boolean>;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  updateState: (partial: Partial<SessionState>) => void;
  setBusy: (phase: string | undefined) => void;
  discardDelta: () => void;
  resetSender: () => void;
  drainQueue: () => void;
  hasHeld: (client: TuiDaemonClient, sessionId: string) => boolean;
  notifyHeld: (client: TuiDaemonClient, sessionId: string) => void;
  getQueueHold: (client: TuiDaemonClient, sessionId: string) => object | undefined;
  ensureQueueHold: (client: TuiDaemonClient, sessionId: string, reason: string) => object;
  releaseQueueHold: (client: TuiDaemonClient, sessionId: string, hold: object) => boolean;
  pauseQueue: (client: TuiDaemonClient, sessionId: string, reason: string) => void;
  clearCapacityActivity?: () => void;
}
type StartedSession = { readonly client: TuiDaemonClient; readonly sessionId: string };
type SelectedWorkspace = StartedSession & { readonly instanceId: string; readonly root: string };

export function useDaemonSessions(options: SessionsOptions): Pick<
  DaemonHook,
  "exitSession" | "resumeSession" | "newSession"
> & {
  resetSessions: (keepWorkspaceProof?: boolean) => void;
  recoverWorkspace: (client: TuiDaemonClient, sessionId: string) => Promise<void>;
  startSession: () => Promise<StartedSession>;
  initializeSession: () => Promise<StartedSession>;
  initialSessionOwner: (promise: Promise<StartedSession>) => (() => boolean) | undefined;
  sessionOwner: () => { owner: object; isCurrent: () => boolean };
} {
  const { clientRef, sessionIdRef, sessionChangeRef, recoveryRef, busyRef, requestInFlightRef } =
    options;
  const {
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
  } = options;
  const initialSessionRef = useRef<
    | {
        client: TuiDaemonClient;
        scene: symbol | undefined;
        generation: object;
        getSessionId: () => string | undefined;
        promise: Promise<StartedSession>;
      }
    | undefined
  >(undefined);
  const { continueLast, initialMode } = options;
  const { workspaceBindingRef } = options;
  const generationRef = useRef<object>({});
  const selectedWorkspaceRef = useRef<SelectedWorkspace | undefined>(undefined);
  const selectedFirstSession = useRef(false);
  const resetSessions = useCallback(
    (keepWorkspaceProof = false): void => {
      if (workspaceBindingRef) workspaceBindingRef.current = undefined;
      if (!keepWorkspaceProof) selectedWorkspaceRef.current = undefined;
      generationRef.current = {};
      sessionChangeRef.current = undefined;
      initialSessionRef.current = undefined;
    },
    [workspaceBindingRef],
  );
  const bindWorkspace = useCallback(
    ({ client, sessionId, instanceId, root }: SelectedWorkspace): void => {
      const pair = client.inputQueue;
      const connection = client.connectionIdentity;
      if (!workspaceBindingRef || pair === undefined || connection === undefined) return;
      const generation = generationRef.current;
      workspaceBindingRef.current = {
        root,
        current: () =>
          generationRef.current === generation &&
          clientRef.current === client &&
          client.connected &&
          client.connectionIdentity === connection &&
          client.instanceId === instanceId &&
          client.inputQueue === pair &&
          sessionIdRef.current === sessionId &&
          sessionChangeRef.current === undefined &&
          recoveryRef.current?.status !== "pending" &&
          recoveryRef.current?.status !== "unavailable",
      };
    },
    [workspaceBindingRef],
  );
  const recoverWorkspace = useCallback(
    async (client: TuiDaemonClient, sessionId: string): Promise<void> => {
      const proof = selectedWorkspaceRef.current;
      const recovery = recoveryRef.current;
      const connection = client.connectionIdentity;
      if (
        proof?.client !== client ||
        proof.sessionId !== sessionId ||
        connection === undefined ||
        recovery === undefined
      )
        return;
      const current = (): boolean =>
        selectedWorkspaceRef.current === proof &&
        clientRef.current === client &&
        client.connectionIdentity === connection &&
        client.instanceId === proof.instanceId &&
        sessionIdRef.current === sessionId &&
        sessionChangeRef.current === undefined &&
        recoveryRef.current === recovery &&
        recovery.client === client &&
        recovery.sessionId === sessionId &&
        (recovery.status === "busy" || recovery.status === "idle");
      if (!current()) return;
      try {
        if ((await client.sessionWorkspaceMatches(sessionId, proof.root)) && current())
          bindWorkspace(proof);
      } catch {
        // Old daemons and failed probes leave the workspace unconfirmed.
      }
    },
    [bindWorkspace],
  );
  const changeSession = useCallback(
    async (
      action: "new" | "resume" | "exit",
      target?: string,
      onStarted?: (identity: StartedSession) => void,
      preserveDraft = false,
      startupMode?: string,
    ): Promise<boolean> => {
      const client = clientRef.current;
      if (client === undefined || !client.connected) {
        onEventRef.current({ kind: "system", text: "daemon 未连接，无法切换或退出会话" });
        return false;
      }
      const selectedId = sessionIdRef.current;
      const retryHeld =
        action === "resume" &&
        selectedId !== undefined &&
        (target === undefined || target === selectedId) &&
        hasHeld(client, selectedId);
      if (requestInFlightRef.current || (busyRef.current && !retryHeld)) {
        onEventRef.current({ kind: "system", text: "蚁群工作中，完成当前轮后再切换会话" });
        return false;
      }
      options.stopInputViews?.();
      clearCapacityActivity?.();
      const token = Symbol("session");
      const previousGeneration = generationRef.current;
      const previousWorkspaceBinding = workspaceBindingRef?.current;
      const previousWorkspace = selectedWorkspaceRef.current;
      generationRef.current = {};
      if (workspaceBindingRef) workspaceBindingRef.current = undefined;
      selectedWorkspaceRef.current = undefined;
      let ownedId = sessionIdRef.current;
      const previousId = ownedId;
      const newStartupMode =
        action === "new" && previousId === undefined && !selectedFirstSession.current
          ? initialMode
          : undefined;
      const connection = client.connectionIdentity;
      if (connection === undefined) return false;
      const restoreId =
        action === "resume" &&
        target === undefined &&
        ownedId !== undefined &&
        hasHeld(client, ownedId)
          ? ownedId
          : target;
      const isCurrent = (): boolean =>
        sessionChangeRef.current === token &&
        clientRef.current === client &&
        sessionIdRef.current === ownedId &&
        client.connected &&
        client.connectionIdentity === connection;
      sessionChangeRef.current = token;
      requestInFlightRef.current = true;
      setBusy("正在切换会话");
      let committed = false,
        confirmed = false,
        ownHold: object | undefined,
        selection: TuiSessionSelection["selection"] | undefined;
      let failureReported = false;
      const reportFailure = (error: unknown): void => {
        if (failureReported || !isCurrent()) return;
        failureReported = true;
        const reason = error instanceof Error ? error.message : "未知错误";
        onEventRef.current({
          kind: "system",
          text:
            (committed && action === "resume" && !confirmed
              ? "恢复确认未全部完成，消息继续保留；输入 /resume 重试确认"
              : "会话操作未全部完成") +
            "：" +
            reason,
          asciiText: isSessionResumeWorkspaceRejection(error)
            ? "Could not restore the saved session here. Use /sessions to inspect its history, reopen Codant in the original workspace to restore, or use /new for the current workspace."
            : (committed && action === "resume" && !confirmed
                ? "Session recovery is unconfirmed. Inputs are retained. Use /resume to check again"
                : "Session operation did not complete") +
              ": " +
              reason,
        });
      };
      try {
        if (action === "exit") {
          if (ownedId !== undefined) await client.sessionExit(ownedId);
          if (!isCurrent()) return false;
          discardDelta();
          ownedId = undefined;
          updateState({ sessionId: undefined });
          resetSender();
          return true;
        }
        const cwd = process.cwd();
        let workspaceRoot: string | undefined;
        try {
          const canonical = await realpath(cwd);
          if (
            isAbsolute(canonical) &&
            canonical.length <= 4096 &&
            (await stat(canonical)).isDirectory()
          )
            workspaceRoot = canonical;
        } catch {
          // Keep ordinary session creation available; no workspace proof is recorded.
        }
        if (!isCurrent()) return false;
        const requestedCwd = workspaceRoot ?? cwd;
        const commit = (result: { sessionId: string } & Partial<TuiSessionSelection>): void => {
          if (!isCurrent()) throw new Error("原会话选择归属已变化，未确认恢复。");
          if (
            typeof result.sessionId !== "string" ||
            result.sessionId.length === 0 ||
            (action === "resume" && restoreId !== undefined && result.sessionId !== restoreId)
          )
            throw new Error("daemon 返回的恢复会话不符，原会话与消息已保留");
          const changedSession = action !== "resume" || result.sessionId !== previousId;
          if (changedSession) {
            discardDelta();
            ownedId = result.sessionId;
            updateState({
              sessionId: result.sessionId,
              ...(newStartupMode === undefined ? {} : { permissionMode: newStartupMode }),
              usageTotals: { input: 0, output: 0, turns: 0 },
              contextRatio: undefined,
            });
            resetSender();
            requestInFlightRef.current = true;
          }
          let existingHold: object | undefined;
          if (action === "resume") {
            existingHold = getQueueHold(client, result.sessionId);
            const hold = ensureQueueHold(client, result.sessionId, "会话已选择，现场状态尚未确认");
            if (existingHold === undefined) ownHold = hold;
          }
          if (changedSession) {
            onEventRef.current(
              result.preview !== undefined && result.restored !== undefined
                ? {
                    kind: "session-restored",
                    sessionId: result.sessionId,
                    restored: result.restored,
                    preview: result.preview,
                    ...(result.selection === undefined ? {} : { selection: result.selection }),
                    ...(previousId === undefined && preserveDraft
                      ? { preserveDraft: true as const }
                      : {}),
                  }
                : {
                    kind: "session-cleared",
                    ...(previousId === undefined && preserveDraft
                      ? { preserveDraft: true as const }
                      : {}),
                  },
            );
            // The transcript was replaced; restore any original unknown-request details.
            if (existingHold !== undefined) notifyHeld(client, result.sessionId);
          }
          selectedFirstSession.current = true;
          committed = true;
        };
        if (action === "resume") {
          let modePrepared = false;
          if (previousId === undefined) {
            await client.prepareStartupMode(startupMode ?? "confirm", connection, reportFailure);
            if (!isCurrent()) throw new Error("恢复模式的原连接已变化。");
            modePrepared = true;
          }
          const selected = await client.sessionResumeSelection(
            restoreId,
            requestedCwd,
            connection,
            modePrepared && previousId === undefined,
            commit,
            reportFailure,
          );
          selection = selected.selection;
        } else {
          if (newStartupMode !== undefined) {
            await client.prepareStartupMode(newStartupMode, connection, reportFailure);
            if (!isCurrent()) throw new Error("启动模式的原连接已变化，未创建新会话。");
          }
          const result = await client.sessionStart(requestedCwd);
          commit(result);
        }
        if (!isCurrent()) return false;
        if (action === "new" && ownedId !== undefined) onStarted?.({ client, sessionId: ownedId });
        if (action === "resume") {
          const id = ownedId as string;
          setBusy("正在确认会话现场");
          await client.sessionAttach(
            id,
            (state) => {
              if (!isCurrent()) throw new Error("原会话附着归属已变化。");
              clearCapacityActivity?.();
              recoveryRef.current = { client, sessionId: id, status: state.status };
              updateState({ permissionMode: state.mode });
            },
            reportFailure,
          );
          if (!isCurrent()) return false;
          const recovery = recoveryRef.current;
          if (
            recovery?.client !== client ||
            recovery.sessionId !== id ||
            (recovery.status !== "idle" && recovery.status !== "busy")
          )
            throw new Error("会话现场状态未完整确认");
          if (ownHold !== undefined) releaseQueueHold(client, id, ownHold);
          confirmed = true;
          onStarted?.({ client, sessionId: id });
          onEventRef.current({
            kind: "system",
            text: hasHeld(client, id)
              ? "会话现场已连接；原请求或历史收束仍未确认，后续消息继续保留，不会重发已尝试的输入。"
              : selection === "live"
                ? "已连接活动现场；预览来自内存，可能缺少此前过程，尚未确认落盘。"
                : "会话现场已确认，已保留的未发送消息将按原顺序继续；不会重发已尝试的输入。",
            asciiText: hasHeld(client, id)
              ? "Session connected. The original request or history is still unconfirmed. Unsent inputs stay paused and previously attempted inputs are not resent."
              : selection === "live"
                ? "Connected to the active session. The in-memory preview may omit earlier activity and its persistence is unconfirmed."
                : "Session state confirmed. Unsent inputs continue in order. Previously attempted inputs are not resent.",
          });
        }
        const instanceId = client.instanceId;
        const sessionId = ownedId;
        if (workspaceRoot !== undefined && instanceId !== undefined && sessionId !== undefined) {
          const proof = { client, sessionId, instanceId, root: workspaceRoot };
          selectedWorkspaceRef.current = proof;
          bindWorkspace(proof);
        }
        if (sessionId !== undefined) options.startInputViews?.(client, sessionId, action === "new");
        // Switching detaches this client; it must not close a session used by another client.
        return true;
      } catch (error) {
        if (
          action === "resume" &&
          !committed &&
          previousId !== undefined &&
          isSessionResumeWorkspaceRejection(error) &&
          isCurrent()
        ) {
          generationRef.current = previousGeneration;
          if (workspaceBindingRef) workspaceBindingRef.current = previousWorkspaceBinding;
          selectedWorkspaceRef.current = previousWorkspace;
          options.startInputViews?.(client, previousId, false);
          reportFailure(error);
          return false;
        }
        if (isCurrent()) {
          if (!committed || (action === "resume" && !confirmed)) clearCapacityActivity?.();
          const reason = error instanceof Error ? error.message : "未知错误";
          if (committed && action === "resume" && !confirmed && ownedId !== undefined) {
            pauseQueue(client, ownedId, reason);
            updateState({ permissionMode: "未知" });
          }
          reportFailure(error);
          if (action === "exit" && previousId !== undefined && sessionIdRef.current === previousId)
            options.startInputViews?.(client, previousId, false);
        }
        if ((action === "resume" && !confirmed) || (action === "new" && !committed))
          client.retireConnection(connection, "会话操作未确认，原连接已退休。");
        return committed && (action !== "resume" || confirmed) && isCurrent();
      } finally {
        if (isCurrent()) {
          sessionChangeRef.current = undefined;
          requestInFlightRef.current = false;
          setBusy(undefined);
          drainQueue();
        }
      }
    },
    [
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
      initialMode,
      bindWorkspace,
      workspaceBindingRef,
      options.stopInputViews,
      options.startInputViews,
    ],
  );
  const exitSession = useCallback(async (): Promise<void> => {
    if (!(await changeSession("exit")))
      throw new Error("会话退出未全部确认，请查看错误或用 /quit 退出客户端");
    initialSessionRef.current = undefined;
  }, [changeSession]);
  const resumeSession = useCallback(
    async (id?: string): Promise<boolean> => {
      const confirmed = await changeSession("resume", id);
      if (confirmed) initialSessionRef.current = undefined;
      return confirmed;
    },
    [changeSession],
  );
  const startSession = useCallback(async (): Promise<StartedSession> => {
    let identity: StartedSession | undefined;
    if (
      !(await changeSession("new", undefined, (value) => {
        identity = value;
      })) ||
      identity === undefined
    )
      throw new Error("新会话未确认，内容未发送，草稿已保留。");
    initialSessionRef.current = undefined;
    return identity;
  }, [changeSession]);
  const initializeSession = useCallback((): Promise<StartedSession> => {
    const client = clientRef.current;
    if (!client?.connected) return Promise.reject(new Error("daemon 未连接，原会话尚未确认。"));
    const pending = initialSessionRef.current;
    if (
      pending?.client === client &&
      pending.generation === generationRef.current &&
      ((pending.scene !== undefined && sessionChangeRef.current === pending.scene) ||
        (sessionChangeRef.current === undefined && pending.getSessionId() === sessionIdRef.current))
    )
      return pending.promise;
    if (sessionChangeRef.current !== undefined)
      return Promise.reject(new Error("原会话正在切换，内容未发送，草稿已保留。"));
    const currentId = sessionIdRef.current;
    if (currentId !== undefined) return Promise.resolve({ client, sessionId: currentId });
    let ownedId: string | undefined;
    const promise = (async (): Promise<StartedSession> => {
      let identity: StartedSession | undefined;
      const changing = changeSession(
        continueLast === true ? "resume" : "new",
        undefined,
        (value) => {
          identity = value;
          ownedId = value.sessionId;
        },
        true,
        continueLast === true ? (initialMode ?? "confirm") : undefined,
      );
      const generation = generationRef.current;
      const changed = await changing;
      if (!changed || identity === undefined) {
        if (clientRef.current === client && sessionChangeRef.current === undefined)
          ownedId = sessionIdRef.current;
        throw new Error(
          continueLast === true
            ? "原会话恢复未确认，内容未发送；可用 /resume 重试确认。"
            : "新会话未确认，内容未发送；可用 /new 重新建立会话。",
        );
      }
      const sessionId = identity.sessionId;
      const isCurrent = (): boolean =>
        generationRef.current === generation &&
        clientRef.current === client &&
        client.connected &&
        sessionIdRef.current === sessionId &&
        sessionChangeRef.current === undefined;
      if (!isCurrent()) throw new Error("首次会话的原归属已变化，内容未发送。");
      return identity;
    })();
    initialSessionRef.current = {
      client,
      promise,
      scene: sessionChangeRef.current,
      generation: generationRef.current,
      getSessionId: () => ownedId,
    };
    return promise;
  }, [changeSession, continueLast, initialMode]);
  const newSession = useCallback(async (): Promise<void> => {
    await startSession();
  }, [startSession]);
  const initialSessionOwner = useCallback(
    (promise: Promise<StartedSession>): (() => boolean) | undefined => {
      const pending = initialSessionRef.current;
      if (!pending || pending.promise !== promise) return undefined;
      return () =>
        initialSessionRef.current === pending &&
        generationRef.current === pending.generation &&
        pending.client === clientRef.current &&
        pending.client.connected &&
        ((pending.scene !== undefined && sessionChangeRef.current === pending.scene) ||
          (sessionChangeRef.current === undefined &&
            pending.getSessionId() === sessionIdRef.current));
    },
    [],
  );
  const sessionOwner = useCallback((): { owner: object; isCurrent: () => boolean } => {
    const owner = generationRef.current,
      client = clientRef.current;
    const sessionId = sessionIdRef.current,
      scene = sessionChangeRef.current;
    return {
      owner,
      isCurrent: () =>
        generationRef.current === owner &&
        clientRef.current === client &&
        client?.connected === true &&
        sessionIdRef.current === sessionId &&
        sessionChangeRef.current === scene,
    };
  }, []);
  return {
    exitSession,
    resumeSession,
    newSession,
    startSession,
    initializeSession,
    initialSessionOwner,
    sessionOwner,
    resetSessions,
    recoverWorkspace,
  };
}

/** Initialize only the original ordinary init draft; retain the existing first-use owner. */
export function useDaemonInitSubmit(options: {
  clientRef: SessionsOptions["clientRef"];
  sessionIdRef: SessionsOptions["sessionIdRef"];
  sessionChangeRef: SessionsOptions["sessionChangeRef"];
  initializeSession: () => Promise<StartedSession>;
  initialSessionOwner: (promise: Promise<StartedSession>) => (() => boolean) | undefined;
  sessionOwner: () => { owner: object; isCurrent: () => boolean };
  submit: DaemonHook["submit"];
}): DaemonHook["submit"] {
  const {
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    initializeSession,
    initialSessionOwner,
    sessionOwner,
    submit,
  } = options;
  return useCallback(
    async (...args: Parameters<DaemonHook["submit"]>): Promise<void> => {
      if (args[6] === undefined) return submit(...args);
      const operation = sessionInitOperationSchema.safeParse(args[6]);
      const client = clientRef.current;
      const deliveryCurrent = (): boolean => args[7]?.current?.() ?? true;
      if (!deliveryCurrent()) {
        args[4]?.({ phase: "refused", reason: "恢复稿的原会话或工作区已变化；原稿未转交。" });
        return;
      }
      if (
        !operation.success ||
        (args[3] ?? "message") !== "message" ||
        !client?.connected ||
        !client.supportsSubmissions ||
        !client.supportsInit
      ) {
        args[4]?.({
          phase: "refused",
          reason: "初始化需要普通提交及原会话初始化受理能力，内容未发送。",
        });
        return;
      }
      const images =
        args[1] === undefined
          ? undefined
          : Object.freeze(args[1].map((image) => Object.freeze({ ...image })));
      const files =
        args[5] === undefined
          ? undefined
          : Object.freeze(args[5].map((file) => Object.freeze({ ...file })));
      const owner = sessionOwner();
      let created: StartedSession;
      try {
        const pending = initializeSession();
        const initializationOwner = initialSessionOwner(pending);
        created = await pending;
        if (
          created.client !== client ||
          clientRef.current !== client ||
          !client.connected ||
          sessionIdRef.current !== created.sessionId ||
          sessionChangeRef.current !== undefined ||
          !(initializationOwner?.() ?? owner.isCurrent()) ||
          !deliveryCurrent()
        )
          throw new Error("原初始化会话现场已变化，内容未发送，草稿保留。");
      } catch (error) {
        args[4]?.({
          phase: "refused",
          reason: error instanceof Error ? error.message : "原会话未确认，内容未发送。",
        });
        return;
      }
      await submit(
        args[0],
        images,
        args[2],
        "message",
        args[4],
        files,
        operation.data,
        args[7],
        args[8],
        args[9],
        args[10],
      );
    },
    [
      clientRef,
      sessionIdRef,
      sessionChangeRef,
      initializeSession,
      initialSessionOwner,
      sessionOwner,
      submit,
    ],
  );
}
