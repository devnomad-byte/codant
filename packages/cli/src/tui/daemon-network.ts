import { useCallback, useRef, type RefObject } from "react";
import { NetworkClientError } from "@codant/api/network-client";
import type { NetworkStatusResult } from "@codant/api/network-protocol";
import type { TuiDaemonClient } from "./connection.js";

/** The current connection and scene own this read; no background polling or replay. */
export function useDaemonNetwork(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  sessionOwner: () => { owner: object; isCurrent(): boolean },
  ascii = false,
): () => Promise<NetworkStatusResult> {
  const pending = useRef(false);
  return useCallback(async () => {
    if (pending.current)
      throw new Error(
        ascii
          ? "A network status read is already pending."
          : "原网络状态读取仍在等待；请完成后再重查。",
      );
    const client = clientRef.current,
      scene = sessionOwner();
    if (!client?.connected || !scene.isCurrent()) throw new NetworkClientError("not_sent");
    pending.current = true;
    try {
      const result = await client.network.statusAll();
      const current = sessionOwner();
      if (
        clientRef.current !== client ||
        !client.connected ||
        !scene.isCurrent() ||
        current.owner !== scene.owner ||
        !current.isCurrent()
      )
        throw new NetworkClientError("unknown");
      return result;
    } finally {
      pending.current = false;
    }
  }, [ascii, clientRef, sessionOwner]);
}
