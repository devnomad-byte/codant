import { useCallback, type RefObject } from "react";
import { TuiRpcError, type TuiDaemonClient } from "./connection.js";
import { memoryRecoveryVisible } from "../memory-recovery.js";
import type { TuiDaemonEvent } from "./daemon-types.js";

/** Existing saved-record operations, separated to keep the connection owner bounded. */
export function useDaemonSavedQueries(
  clientRef: RefObject<TuiDaemonClient | undefined>,
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>,
) {
  /** DDD12：/remember 显式保存。 */
  const memorySave = useCallback(
    async (text: string, scope: "project" | "user" = "project"): Promise<void> => {
      const client = clientRef.current;
      if (client === undefined || !client.connected) {
        onEventRef.current({
          kind: "system",
          text: "daemon 未连接，无法保存记忆",
          asciiText: "Daemon is disconnected. Memory save was not sent.",
        });
        return;
      }
      try {
        const saved = await client.memorySave(text, scope);
        if (client !== clientRef.current || !client.connected)
          throw new Error("保存期间 daemon 连接已变化");
        if (
          !saved ||
          typeof saved.id !== "string" ||
          !saved.id.trim() ||
          typeof saved.title !== "string" ||
          !saved.title.trim()
        )
          throw new Error("保存回执无效");
        const id = memoryRecoveryVisible(saved.id, true);
        const title = memoryRecoveryVisible(saved.title, true);
        const asciiScope =
          scope === "user" ? "user memory (across projects)" : "the current project";
        const idLabel = id === saved.id ? "ID" : "Escaped ID";
        const titleLabel = title === saved.title ? "Title" : "Escaped title";
        onEventRef.current({
          kind: "system",
          text: `已记住（${scope === "user" ? "用户记忆（跨项目）" : "当前项目"}）：${saved.id} · ${saved.title}`,
          asciiText: `Saved to ${asciiScope}. ${idLabel}: ${id} | ${titleLabel}: ${title}`,
        });
      } catch (error) {
        const detail =
          error instanceof TuiRpcError &&
          error.code === -32603 &&
          error.rawMessage.startsWith("Internal error: ")
            ? error.rawMessage.slice("Internal error: ".length).trim()
            : "";
        const message = error instanceof Error ? error.message : undefined;
        const asciiDetail =
          detail === "记忆写入已关闭，请检查 /memory write on 与 daemon 的 CODANT_MEMORY=off"
            ? "Memory writes are disabled. Check /memory write on and CODANT_MEMORY=off."
            : memoryRecoveryVisible(detail || (message ?? "Reply unavailable."), true);
        onEventRef.current({
          kind: "system",
          text: detail
            ? `保存结果未确认：${detail}；请在 /memory ${scope} 核实后再决定是否重试`
            : `保存结果未确认，请在 /memory ${scope} 核实后再决定是否重试：${message ?? "回执不可用"}`,
          asciiText: `Memory save result unconfirmed. Check /memory ${scope} before retrying. ${asciiDetail}`,
        });
      }
    },
    [],
  );

  const memorySet = useCallback(
    async (options: {
      write?: boolean;
      read?: boolean;
    }): Promise<{ write: boolean; read: boolean }> => {
      const client = clientRef.current;
      if (client === undefined || !client.connected)
        throw new Error("daemon 未连接，记忆设置尚未发送");
      const result = await client.memorySet(options);
      if (client !== clientRef.current || !client.connected)
        throw new Error("daemon 连接已变化，设置结果未确认");
      return result;
    },
    [],
  );

  /** DDD19：记忆回滚（/memory rollback <id>）。 */
  const memoryRollback = useCallback(
    async (
      cardId: string,
    ): Promise<
      | { ok: boolean; action: "restored" | "removed"; restoredId?: string; reason?: string }
      | undefined
    > => {
      const client = clientRef.current;
      if (client === undefined || !client.connected) return undefined;
      return client.memoryRollback(cardId);
    },
    [],
  );

  const memoryForget = useCallback(async (id: string): Promise<boolean> => {
    const client = clientRef.current;
    if (client === undefined || !client.connected) return false;
    const result = await client.memoryForget(id).catch(() => undefined);
    return result?.ok === true;
  }, []);

  /** DDD11：/sessions——历史会话列表。 */
  const listSessions = useCallback(async (): Promise<
    {
      id: string;
      messages: number;
      size: number;
      updatedAt: number;
      firstUserMessage?: string | undefined;
    }[]
  > => {
    const client = clientRef.current;
    if (client === undefined || !client.connected) throw new Error("daemon 已断开");
    return (await client.sessionList()).sessions;
  }, []);

  return { memorySave, memorySet, memoryRollback, memoryForget, listSessions };
}
