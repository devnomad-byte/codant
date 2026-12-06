import { useCallback, useRef, type RefObject } from "react";

import { mcpStatusResponseSchema, skillsListResponseSchema } from "@codant/api/protocol";

import type { TuiDaemonClient } from "./connection.js";
import type { DaemonHook, TuiDaemonEvent } from "./daemon-types.js";
import { useDaemonMcp } from "./daemon-mcp.js";

interface InventoryOptions {
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  renderedSessionId: string | undefined;
  sessionOwner: () => { owner: object; isCurrent: () => boolean };
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
}

export function useDaemonInventory(
  options: InventoryOptions,
): Pick<DaemonHook, "mcpStatus" | "skillsList" | "mcp"> & { resetInventory: () => void } {
  const { clientRef, sessionIdRef, renderedSessionId, onEventRef } = options;
  const epochRef = useRef(Symbol("inventory"));
  const resetInventory = useCallback((): void => {
    epochRef.current = Symbol("inventory");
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

  const mcp = useDaemonMcp(clientRef, options.sessionOwner, isOwner);

  const mcpStatus = useCallback(async (): ReturnType<DaemonHook["mcpStatus"]> => {
    if (!isOwner()) return undefined;
    if (renderedClient === undefined || !renderedClient.connected) {
      onEventRef.current({ kind: "system", text: "MCP 状态读取失败：daemon 未连接" });
      return undefined;
    }
    try {
      const result = await renderedClient.mcpStatus();
      if (!isOwner() || !renderedClient.connected) return undefined;
      if (!mcpStatusResponseSchema.safeParse(result).success)
        throw new Error("daemon 响应格式无效");
      return result.servers;
    } catch (error) {
      if (isOwner() && renderedClient.connected)
        onEventRef.current({
          kind: "system",
          text: `MCP 状态读取失败：${error instanceof Error ? error.message : "未知错误"}`,
        });
      return undefined;
    }
  }, [isOwner, renderedClient]);

  const skillsList = useCallback(
    async (workspaceRoot: string): ReturnType<DaemonHook["skillsList"]> => {
      if (!isOwner()) return undefined;
      if (renderedClient === undefined || !renderedClient.connected) {
        onEventRef.current({ kind: "system", text: "技能列表读取失败：daemon 未连接" });
        return undefined;
      }
      try {
        const result = await renderedClient.skillsList(workspaceRoot);
        if (!isOwner() || !renderedClient.connected) return undefined;
        if (!skillsListResponseSchema.safeParse(result).success)
          throw new Error("daemon 响应格式无效");
        return result.skills;
      } catch (error) {
        if (isOwner() && renderedClient.connected)
          onEventRef.current({
            kind: "system",
            text: `技能列表读取失败：${error instanceof Error ? error.message : "未知错误"}`,
          });
        return undefined;
      }
    },
    [isOwner, renderedClient],
  );

  return { mcpStatus, skillsList, mcp, resetInventory };
}
