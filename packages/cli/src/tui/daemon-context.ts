import { useCallback, useRef, type RefObject } from "react";

import type { TuiDaemonClient } from "./connection.js";
import type { DaemonHook, PendingHistoryRequest, TuiDaemonEvent } from "./daemon-types.js";

export interface ShownCompactionWarning {
  readonly client: TuiDaemonClient;
  readonly sessionId: string;
  readonly warning: string;
}

interface ContextOptions {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  renderedSessionId: string | undefined;
  busyRef: RefObject<boolean>;
  requestInFlightRef: RefObject<boolean>;
  compactingRef: RefObject<boolean>;
  compactionWarningRef: RefObject<ShownCompactionWarning | undefined>;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  setBusy: (phase: string | undefined) => void;
  drainQueue: () => void;
  hasHeld: (client: TuiDaemonClient, sessionId: string) => boolean;
  pauseQueue: (
    client: TuiDaemonClient,
    sessionId: string,
    reason: string,
    request?: PendingHistoryRequest,
  ) => void;
  notifyHeld: (client: TuiDaemonClient, sessionId: string) => void;
}

export function useDaemonContext(
  options: ContextOptions,
): Pick<DaemonHook, "compactNow" | "contextBreakdown"> & { resetContext: () => void } {
  const { clientRef, sessionIdRef, busyRef, requestInFlightRef, compactingRef } = options;
  const { renderedSessionId, onEventRef, setBusy, drainQueue } = options;
  const { hasHeld, pauseQueue, notifyHeld, compactionWarningRef } = options;
  const compactTokenRef = useRef<PendingHistoryRequest | undefined>(undefined);
  const contextEpochRef = useRef(Symbol("context"));
  const resetContext = useCallback((): void => {
    const request = compactTokenRef.current;
    if (request !== undefined && !request.confirmed)
      pauseQueue(request.client, request.sessionId, "连接变化，压缩结果未确认", request);
    compactTokenRef.current = undefined;
    contextEpochRef.current = Symbol("context");
  }, [pauseQueue]);

  const compactNow = useCallback(
    async (instructions?: string): Promise<void> => {
      const client = clientRef.current;
      const sessionId = sessionIdRef.current;
      if (client === undefined || !client.connected || sessionId === undefined) {
        onEventRef.current({ kind: "system", text: "daemon 未连接" });
        return;
      }
      if (busyRef.current || requestInFlightRef.current) {
        onEventRef.current({ kind: "system", text: "蚁群工作中，完成当前轮后再压缩" });
        return;
      }
      if (hasHeld(client, sessionId)) {
        notifyHeld(client, sessionId);
        return;
      }
      compactionWarningRef.current = undefined;
      const request: PendingHistoryRequest = { client, sessionId, confirmed: false };
      compactTokenRef.current = request;
      const isCurrent = (): boolean =>
        compactTokenRef.current === request &&
        clientRef.current === client &&
        sessionIdRef.current === sessionId &&
        client.connected;
      requestInFlightRef.current = true;
      compactingRef.current = true;
      setBusy("正在压缩上下文");
      onEventRef.current({ kind: "system", text: "正在压缩上下文…" });
      try {
        const result = await client.sessionCompact(sessionId, instructions);
        request.confirmed = true;
        if (!isCurrent()) return;
        // The event callback can replace this ref while the RPC is awaited.
        const shown = compactionWarningRef.current as ShownCompactionWarning | undefined;
        const warning =
          result.compacted &&
          shown?.client === client &&
          shown.sessionId === sessionId &&
          shown.warning === result.warning
            ? undefined
            : result.warning;
        onEventRef.current({
          kind: "system",
          text: result.compacted
            ? `${result.note}${warning !== undefined ? `（${warning}）` : ""}`
            : `压缩未执行：${result.warning ?? result.note}`,
        });
      } catch (error) {
        if (!request.confirmed) {
          pauseQueue(
            client,
            sessionId,
            error instanceof Error ? error.message : "压缩结果未知",
            request,
          );
          if (clientRef.current === client && sessionIdRef.current === sessionId)
            notifyHeld(client, sessionId);
        }
      } finally {
        if (isCurrent()) {
          compactTokenRef.current = undefined;
          compactingRef.current = false;
          requestInFlightRef.current = false;
          setBusy(undefined);
          drainQueue();
        }
      }
    },
    [setBusy, drainQueue, hasHeld, pauseQueue, notifyHeld],
  );

  // Root may call this render's getter after an old compact request settles.
  const renderedClient = clientRef.current;
  const renderedEpoch = contextEpochRef.current;
  const contextBreakdown = useCallback(async (): ReturnType<DaemonHook["contextBreakdown"]> => {
    const isCurrent = (): boolean =>
      renderedClient !== undefined &&
      renderedClient.connected &&
      clientRef.current === renderedClient &&
      sessionIdRef.current === renderedSessionId &&
      contextEpochRef.current === renderedEpoch;
    if (renderedClient === undefined || renderedSessionId === undefined || !isCurrent())
      return undefined;
    const result = await renderedClient.sessionContext(renderedSessionId).catch(() => undefined);
    return isCurrent() ? result : undefined;
  }, [renderedClient, renderedSessionId, renderedEpoch]);

  return { compactNow, contextBreakdown, resetContext };
}
