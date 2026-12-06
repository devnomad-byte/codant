import { useMemo, useRef, type RefObject } from "react";
import type { SandboxClient } from "@codant/api/sandbox";
import type { TuiDaemonClient } from "./connection.js";

/** One explicit diagnostic page, bound to the original socket and session scene. */
export function useDaemonSandbox(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  sessionOwner: () => { owner: object; isCurrent(): boolean },
  ascii = false,
): SandboxClient {
  const pending = useRef(false);
  return useMemo(() => {
    async function read<T>(query: (client: SandboxClient) => Promise<T>): Promise<T> {
      if (pending.current)
        throw new Error(
          ascii
            ? "The original sandbox query is still in progress. Try again when it finishes."
            : "原沙箱诊断尚未完成，请稍后再查。",
        );
      const client = clientRef.current,
        scene = sessionOwner();
      if (!client?.connected || !scene.isCurrent())
        throw new Error(
          ascii
            ? "Daemon disconnected. Run codant sandbox status --offline in the terminal to inspect the installation."
            : "daemon 未连接；可在终端用 codant sandbox status --offline 查看安装状态。",
        );
      pending.current = true;
      try {
        const result = await query(client.sandbox),
          current = sessionOwner();
        if (
          clientRef.current !== client ||
          !client.connected ||
          !scene.isCurrent() ||
          current.owner !== scene.owner ||
          !current.isCurrent()
        )
          throw new Error(
            ascii
              ? "The original connection or session changed. Run the sandbox query again."
              : "沙箱诊断所属连接或会话已改变，请重新查询。",
          );
        return result;
      } finally {
        pending.current = false;
      }
    }
    return {
      status: (params) => read((client) => client.status(params)),
      resources: (params) => read((client) => client.resources(params)),
    };
  }, [ascii, clientRef, sessionOwner]);
}
