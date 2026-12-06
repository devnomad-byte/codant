import { useMemo, type RefObject } from "react";
import type { TuiDaemonClient } from "./connection.js";
import type { MentionTransport } from "./mention-suggestions.js";

/** Capture the original initialized socket and Session scene before any suggestion request. */
export function useDaemonSuggestions(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  sessionIdRef: RefObject<string | undefined>,
  sessionChangeRef: RefObject<symbol | undefined>,
  sessionOwner: () => { owner: object; isCurrent(): boolean },
): MentionTransport {
  const client = clientRef.current,
    sessionId = sessionIdRef.current;
  const scene = sessionChangeRef.current,
    session = sessionOwner();
  return useMemo(() => {
    const reader = client?.fileSuggestions;
    const isCurrent = (): boolean =>
      sessionId !== undefined &&
      scene === undefined &&
      session.isCurrent() &&
      clientRef.current === client &&
      client?.connected === true &&
      sessionIdRef.current === sessionId &&
      sessionChangeRef.current === scene;
    return {
      owner: session.owner,
      supported: reader?.supported === true,
      isCurrent,
      query: async (input) => {
        if (!isCurrent() || sessionId === undefined || reader === undefined)
          throw new Error("文件建议须等待原会话建立和连接确认，请先建立会话。");
        const page = await reader.query({ ...input, sessionId });
        if (!isCurrent()) throw new Error("原建议现场已变化，本页未显示。");
        return page;
      },
    };
  }, [client, sessionId, scene, session.owner, clientRef, sessionIdRef, sessionChangeRef]);
}
