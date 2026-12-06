import { useCallback, type RefObject } from "react";
import type { SessionStateNotification } from "@codant/api/protocol";
import type { SessionState, TuiDaemonClient } from "./connection.js";
import type { TuiDaemonEvent } from "./daemon-types.js";

export interface RecoveryState {
  client: TuiDaemonClient;
  sessionId: string;
  status: "pending" | "busy" | "idle" | "unavailable";
}

interface RecoveryOptions {
  readonly onRecovered?: (client: TuiDaemonClient, sessionId: string) => void;
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  requestInFlightRef: RefObject<boolean>;
  recoveryRef: RefObject<RecoveryState | undefined>;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  updateState: (partial: Partial<SessionState>) => void;
  setBusy: (phase: string | undefined) => void;
  resumeQueue: () => void;
}

export function useDaemonRecovery(options: RecoveryOptions): {
  resetRecovery: () => void;
  recoverSession: (
    client: TuiDaemonClient,
    identity: { previousInstanceId?: string; instanceId?: string },
  ) => Promise<void>;
  receiveState: (client: TuiDaemonClient, state: SessionStateNotification) => void;
} {
  const { clientRef, sessionIdRef, requestInFlightRef, recoveryRef, onEventRef } = options;
  const { updateState, setBusy, resumeQueue } = options;
  const isCurrent = (owner: RecoveryState): boolean =>
    recoveryRef.current === owner &&
    clientRef.current === owner.client &&
    sessionIdRef.current === owner.sessionId &&
    owner.client.connected;
  const fail = (owner: RecoveryState, reason: string, asciiReason: string): void => {
    owner.status = "unavailable";
    if (!requestInFlightRef.current) setBusy(undefined);
    onEventRef.current({
      kind: "system",
      text: `会话未恢复：${reason}；未发送消息继续保留。`,
      asciiText: `Session recovery failed. ${asciiReason} Unsent messages are retained.`,
    });
  };
  const apply = (owner: RecoveryState, state: SessionStateNotification): void => {
    if (!isCurrent(owner)) return;
    if (state.status === "unavailable") {
      fail(owner, "原会话已不可用", "The original session is unavailable.");
      return;
    }
    owner.status = state.status;
    updateState({ permissionMode: state.mode });
    if (!requestInFlightRef.current) setBusy(state.status === "busy" ? "蚁群工作中" : undefined);
    if (state.status === "idle")
      queueMicrotask(() => {
        if (isCurrent(owner) && owner.status === "idle") resumeQueue();
      });
  };
  const resetRecovery = useCallback((): void => {
    const client = clientRef.current,
      sessionId = sessionIdRef.current;
    recoveryRef.current =
      client && sessionId ? { client, sessionId, status: "pending" } : undefined;
  }, []);
  const recoverSession = useCallback(
    async (
      client: TuiDaemonClient,
      identity: { previousInstanceId?: string; instanceId?: string },
    ): Promise<void> => {
      const owner = recoveryRef.current;
      if (!owner || owner.client !== client || !isCurrent(owner)) return;
      if (!identity.previousInstanceId || identity.previousInstanceId !== identity.instanceId) {
        fail(owner, "daemon 实例已变化", "The daemon instance changed.");
        return;
      }
      if (!client.supportsSessionAttachment) {
        fail(
          owner,
          "daemon 不支持活动会话重绑",
          "This daemon cannot reattach to an active session.",
        );
        return;
      }
      setBusy("正在恢复会话");
      try {
        await client.sessionAttach(owner.sessionId, (state) => apply(owner, state));
        if (isCurrent(owner) && owner.status !== "unavailable") {
          options.onRecovered?.(client, owner.sessionId);
          onEventRef.current({
            kind: "system",
            text: "活动会话已恢复（未重发已尝试的输入）",
            asciiText: "Active session restored. Previously attempted inputs were not resent.",
          });
        }
      } catch {
        if (isCurrent(owner))
          fail(owner, "无法绑定原会话", "Could not reattach to the original session.");
      }
    },
    [updateState, setBusy, resumeQueue, options.onRecovered],
  );
  const receiveState = useCallback(
    (client: TuiDaemonClient, state: SessionStateNotification): void => {
      const owner = recoveryRef.current;
      if (
        owner &&
        owner.client === client &&
        owner.sessionId === state.sessionId &&
        owner.status !== "pending" &&
        owner.status !== "unavailable"
      )
        apply(owner, state);
    },
    [updateState, setBusy, resumeQueue],
  );
  return { resetRecovery, recoverSession, receiveState };
}
