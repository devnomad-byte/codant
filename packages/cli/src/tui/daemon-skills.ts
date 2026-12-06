import { useCallback, useMemo, useRef, type RefObject } from "react";
import type { TuiDaemonClient } from "./connection.js";
import type { SkillTransport } from "./skill-browser.js";

export function useDaemonSkills(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  sessionIdRef: RefObject<string | undefined>,
  sessionChangeRef: RefObject<symbol | undefined>,
  sessionOwner: () => { owner: object; isCurrent: () => boolean },
  ascii = false,
): { skills: SkillTransport; resetSkills: () => void } {
  const epochRef = useRef(Symbol("skills"));
  const resetSkills = useCallback((): void => {
    epochRef.current = Symbol("skills");
  }, []);
  const client = clientRef.current,
    sessionId = sessionIdRef.current;
  const scene = sessionChangeRef.current,
    epoch = epochRef.current;
  const session = sessionOwner();
  const skills = useMemo<SkillTransport>(() => {
    const owner = {};
    const isCurrent = (): boolean =>
      clientRef.current === client &&
      sessionIdRef.current === sessionId &&
      sessionChangeRef.current === scene &&
      epochRef.current === epoch &&
      session.isCurrent() &&
      client?.connected === true;
    const owned = async <T>(
      run: (transport: TuiDaemonClient["skills"]) => Promise<T>,
    ): Promise<T> => {
      if (!isCurrent() || !client)
        throw new Error(
          ascii
            ? "Daemon unavailable. Home retries."
            : "daemon未连接或技能现场已变化，请按Home重新读取",
        );
      if (ascii && !client.supportsSkillManagement)
        throw new Error("Skills require protocol 0.7. Upgrade the daemon.");
      const transport = client.skills;
      const result = await run(transport);
      if (!isCurrent())
        throw new Error(
          ascii
            ? "Skills connection changed. Home retries."
            : "技能连接或会话已变化，请按Home重新读取",
        );
      return result;
    };
    return {
      owner,
      isCurrent,
      catalog: (params) => owned((transport) => transport.catalog(params)),
      set: (params) => owned((transport) => transport.set(params)),
    };
  }, [
    client,
    sessionId,
    scene,
    epoch,
    session.owner,
    clientRef,
    sessionIdRef,
    sessionChangeRef,
    ascii,
  ]);
  return { skills, resetSkills };
}
