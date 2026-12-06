import { useMemo, type RefObject } from "react";
import type { TuiDaemonClient } from "./connection.js";
import type {
  SessionWorkspaceDiffParams,
  SessionWorkspaceDiffResponse,
} from "@codant/api/workspace-diff-protocol";

export interface WorkspaceDiffTransport {
  readonly owner: object;
  readonly sessionId: string | undefined;
  readonly supported: boolean;
  isCurrent(): boolean;
  query(input: SessionWorkspaceDiffParams): Promise<SessionWorkspaceDiffResponse>;
}

/** One captured original socket/client and selected Session scene for the entire continuation. */
export function useDaemonWorkspaceDiff(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  sessionIdRef: RefObject<string | undefined>,
  sessionChangeRef: RefObject<symbol | undefined>,
  sessionOwner: () => { owner: object; isCurrent(): boolean },
): WorkspaceDiffTransport {
  const client = clientRef.current,
    sessionId = sessionIdRef.current;
  const scene = sessionChangeRef.current,
    session = sessionOwner();
  const ready = client?.connected === true;
  return useMemo(() => {
    const reader = client?.workspaceDiff;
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
      sessionId,
      supported: reader?.supported === true,
      isCurrent,
      async query(input) {
        if (!isCurrent() || reader === undefined || input.sessionId !== sessionId)
          throw new Error("差异须使用当前已建立的原会话和连接；会话变化时旧页不能续读。");
        const value = await reader.query(input);
        if (!isCurrent()) throw new Error("原差异现场已变化，本页未显示。");
        return value;
      },
    };
  }, [client, sessionId, scene, session.owner, ready, clientRef, sessionIdRef, sessionChangeRef]);
}
