import { useCallback, useRef, type RefObject } from "react";

import type { SessionState, TuiDaemonClient } from "./connection.js";
import type { DaemonHook, TuiDaemonEvent } from "./daemon-types.js";
import { asciiSubmissionDetail } from "./daemon-submission.js";

export class ModeSessionUnavailableError extends Error {
  constructor() {
    super("daemon 未连接或尚无会话，无法切换模式");
  }
}

interface ControlsOptions {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  renderedSessionId: string | undefined;
  suspendPermissions?: () => () => void;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  updateState: (partial: Partial<SessionState>) => void;
}

export function useDaemonControls(
  options: ControlsOptions,
): Pick<DaemonHook, "setMode" | "refresh" | "noteKeystroke"> & { resetControls: () => void } {
  const {
    clientRef,
    sessionIdRef,
    renderedSessionId,
    onEventRef,
    updateState,
    suspendPermissions,
  } = options;
  const epochRef = useRef(Symbol("controls"));
  const resetControls = useCallback((): void => {
    epochRef.current = Symbol("controls");
  }, []);
  const renderedClient = clientRef.current,
    renderedEpoch = epochRef.current;
  const isOwner = useCallback(
    (): boolean =>
      clientRef.current === renderedClient &&
      sessionIdRef.current === renderedSessionId &&
      epochRef.current === renderedEpoch,
    [renderedClient, renderedSessionId, renderedEpoch],
  );

  const setMode = useCallback(
    async (mode: string): Promise<void> => {
      if (!isOwner()) return;
      if (
        renderedClient === undefined ||
        !renderedClient.connected ||
        renderedSessionId === undefined
      )
        throw new ModeSessionUnavailableError();
      const resumePermissions = suspendPermissions?.() ?? (() => undefined);
      try {
        await renderedClient.modeSet(mode, renderedSessionId);
      } catch (error) {
        if (!isOwner() || !renderedClient.connected) return;
        throw error;
      } finally {
        resumePermissions();
      }
      if (!isOwner() || !renderedClient.connected) return;
      updateState({ permissionMode: mode });
      onEventRef.current({
        kind: "system",
        text: `权限模式已切换为 ${mode}。已受理轮次仍受原权限上限约束。`,
        asciiText: `Permission mode changed to ${mode}. Previously accepted turns remain subject to their original permission ceiling.`,
      });
    },
    [isOwner, renderedClient, renderedSessionId, updateState, suspendPermissions],
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (!isOwner()) return;
    if (
      renderedClient === undefined ||
      !renderedClient.connected ||
      renderedSessionId === undefined
    ) {
      onEventRef.current({
        kind: "system",
        text: "daemon 未连接或尚无会话，刷新未执行",
        asciiText: "Refresh skipped. Connect to the daemon and select a session.",
      });
      return;
    }
    try {
      await renderedClient.sessionRefresh(renderedSessionId);
    } catch (error) {
      if (isOwner() && renderedClient.connected) {
        const detail = error instanceof Error ? error.message : undefined;
        onEventRef.current({
          kind: "system",
          text: `刷新失败：${detail ?? "未知错误"}`,
          asciiText: `Refresh failed. Cache clearing was not confirmed.${detail ? " " + asciiSubmissionDetail(detail) : ""}`,
        });
      }
      return;
    }
    if (isOwner() && renderedClient.connected)
      onEventRef.current({
        kind: "system",
        text: "已清除已读缓存",
        asciiText: "File read cache cleared.",
      });
  }, [isOwner, renderedClient, renderedSessionId]);

  const noteKeystroke = useCallback((): void => {
    clientRef.current?.noteKeystroke();
  }, [clientRef]);

  return { setMode, refresh, resetControls, noteKeystroke };
}
