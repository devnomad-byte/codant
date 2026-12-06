import { useMemo, type RefObject } from "react";
import { McpClientError, type McpClient } from "@codant/api/mcp-client";
import type { TuiDaemonClient } from "./connection.js";

export interface DaemonMcp extends McpClient {
  readonly owner: object;
  readonly availability: "ready" | "disconnected" | "unsupported";
  isCurrent(): boolean;
}

/** The existing inventory epoch and scene own this facade; it never owns a daemon. */
export function useDaemonMcp(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  sessionOwner: () => { owner: object; isCurrent: () => boolean },
  inventoryCurrent: () => boolean,
): DaemonMcp {
  const client = clientRef.current,
    session = sessionOwner();
  const availability = !client?.connected
    ? "disconnected"
    : client.supportsMcpManagement
      ? "ready"
      : "unsupported";
  return useMemo(() => {
    const owner = {},
      transport = client?.connected ? client.mcp : undefined;
    const isCurrent = (): boolean => {
      const current = sessionOwner();
      return (
        clientRef.current === client &&
        client?.connected === true &&
        current.owner === session.owner &&
        current.isCurrent() &&
        inventoryCurrent()
      );
    };
    const owned = async <T>(run: (current: McpClient) => Promise<T>): Promise<T> => {
      const original = sessionOwner();
      if (!isCurrent() || !original.isCurrent() || !transport || availability !== "ready")
        throw new McpClientError("not_sent");
      const result = await run(transport);
      if (!isCurrent() || !original.isCurrent()) throw new McpClientError("unknown");
      return result;
    };
    return {
      owner,
      availability,
      isCurrent,
      list: (params) => owned((current) => current.list(params)),
      listAll: () => owned((current) => current.listAll()),
      tools: (params) => owned((current) => current.tools(params)),
      allTools: (serverId) => owned((current) => current.allTools(serverId)),
      show: (serverId) => owned((current) => current.show(serverId)),
      tool: (serverId, toolId) => owned((current) => current.tool(serverId, toolId)),
      enable: (serverId) => owned((current) => current.enable(serverId)),
      disable: (serverId) => owned((current) => current.disable(serverId)),
      refresh: (serverId) => owned((current) => current.refresh(serverId)),
      reconnect: (serverId) => owned((current) => current.reconnect(serverId)),
      reload: () => owned((current) => current.reload()),
    } satisfies DaemonMcp;
  }, [client, session.owner, availability, inventoryCurrent, clientRef, sessionOwner]);
}
