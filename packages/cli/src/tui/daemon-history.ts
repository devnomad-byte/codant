import { useMemo } from "react";
import type { RefObject } from "react";
import type { TuiDaemonClient } from "./connection.js";
import type { HistoryTransport } from "./history-browser.js";
import { withEnglishHistoryMessage } from "./history-browser.js";
import { TuiNotSentError } from "./connection-frame.js";

/** A reader belongs to the client and physical socket captured when it was opened. */
export function useDaemonHistory(
  clientRef: RefObject<TuiDaemonClient | undefined>,
): HistoryTransport {
  return useMemo(() => {
    const client = (): TuiDaemonClient => {
      const value = clientRef.current;
      if (!value?.connected)
        throw withEnglishHistoryMessage(
          new Error("daemon 已断开，已读内容保留，重连后按Home重新打开。"),
          "Disconnected. Pages retained. Reconnect, then press Home.",
        );
      return value;
    };
    return {
      catalog: (params) => client().historyCatalog(params),
      capture: () => {
        const owner = client();
        const identity = owner.connectionIdentity;
        if (!identity)
          throw withEnglishHistoryMessage(
            new Error("daemon 已断开，已读内容保留，重连后按Home重新打开。"),
            "Disconnected. Pages retained. Reconnect, then press Home.",
          );
        const current = (): boolean =>
          clientRef.current === owner && owner.connected && owner.connectionIdentity === identity;
        const run = async <T>(operation: () => Promise<T>): Promise<T> => {
          if (!current())
            throw withEnglishHistoryMessage(
              new TuiNotSentError("历史读取连接已变化，原资源关闭未确认。"),
              "The history connection changed. Reader close is unconfirmed.",
              "reconnect-home",
            );
          const result = await operation();
          if (!current())
            throw withEnglishHistoryMessage(
              new Error("历史读取连接已变化，原资源关闭未确认。"),
              "The history connection changed. Reader close is unconfirmed.",
              "reconnect-home",
            );
          return result;
        };
        return {
          identity,
          current,
          open: (id, source) => run(() => owner.historyOpen(id, source)),
          read: (handle, cursor) => run(() => owner.historyRead(handle, cursor)),
          close: (handle) => run(() => owner.historyClose(handle)),
        };
      },
    };
  }, [clientRef]);
}
