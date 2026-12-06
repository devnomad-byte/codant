import type { MemoryUsageClient } from "@codant/api/memory-usage-client";
import { useMemo, type RefObject } from "react";
import type { TuiDaemonClient } from "./connection.js";
import type { MemoryTransport } from "./memory-browser.js";

export function useDaemonMemory(
  clientRef: RefObject<TuiDaemonClient | undefined>,
): MemoryTransport & MemoryUsageClient {
  return useMemo(() => {
    async function owned<T>(read: (client: TuiDaemonClient) => Promise<T>): Promise<T> {
      const client = clientRef.current;
      if (!client?.connected) throw new Error("daemon 已断开，已读内容保留");
      const result = await read(client);
      if (clientRef.current !== client || !client.connected)
        throw new Error("读取连接已变化，请按Home重新打开");
      return result;
    }
    return {
      usage: (params) => owned((client) => client.memory.usage(params)),
      catalog: (params) => owned((client) => client.memory.catalog(params)),
      read: (params) => owned((client) => client.memory.read(params)),
      captureDeleteOwner: () => {
        const client = clientRef.current;
        const identity = client?.connectionIdentity;
        const instanceId = client?.instanceId;
        if (!client?.connected || !identity || !instanceId) return undefined;
        const current = (): boolean =>
          clientRef.current === client &&
          client.connected &&
          client.connectionIdentity === identity &&
          client.instanceId === instanceId;
        return {
          current,
          async remove(id: string): Promise<boolean> {
            if (!current()) return false;
            try {
              return (await client.memoryForget(id)).ok === true;
            } catch {
              return false;
            }
          },
        };
      },
    };
  }, [clientRef]);
}
