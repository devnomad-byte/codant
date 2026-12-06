import {
  sessionCatalogResponseSchema,
  sessionHistoryOpenResponseSchema,
  sessionHistoryCloseResponseSchema,
} from "@codant/api/protocol";
import type { SessionCatalogParams } from "@codant/api/protocol";
import { readSessionHistoryPage } from "@codant/api/history-attachment-client";
import { TuiNotSentError } from "./connection-frame.js";
import { withEnglishHistoryMessage } from "./history-browser.js";

interface HistoryClient {
  readonly connected: boolean;
  call<T>(method: string, params: Record<string, unknown>): Promise<T>;
}
/** Existing history reads retain their connection ownership while the shared client grows. */
export function historyReader(client: HistoryClient, supported: boolean, isCurrent: () => boolean) {
  const read = async <T>(
    method: string,
    params: Record<string, unknown>,
    parse: (value: unknown) => T,
  ): Promise<T> => {
    if (!isCurrent())
      throw withEnglishHistoryMessage(
        new TuiNotSentError("读取连接已变化，请重新打开历史。"),
        "The reader connection changed. Reopen history.",
        "reconnect-home",
      );
    if (!client.connected)
      throw withEnglishHistoryMessage(
        new TuiNotSentError("daemon 已断开，已读内容保留，重连后按Home重新打开。"),
        "Disconnected. Pages retained. Reconnect, then press Home.",
      );
    if (!supported)
      throw withEnglishHistoryMessage(
        new TuiNotSentError("原文浏览需要新版daemon，请升级并重新连接。"),
        "Update the daemon and reconnect to browse history.",
      );
    const result = await client.call(method, params);
    if (!isCurrent() || !client.connected)
      throw withEnglishHistoryMessage(
        new Error("读取连接已变化，已读内容保留，重连后按Home重新打开。"),
        "The reader connection changed. Pages retained. Reconnect, then press Home.",
      );
    return parse(result);
  };
  return {
    catalog: (params: SessionCatalogParams = {}) =>
      read("session/catalog", params, (value) => sessionCatalogResponseSchema.parse(value)),
    open: (id: string, source: "sessions" | "archives") =>
      read("session/historyOpen", { id, source }, (value) =>
        sessionHistoryOpenResponseSchema.parse(value),
      ),
    read: (handle: string, cursor: number) =>
      readSessionHistoryPage(
        (method, params) => read(method, params, (value) => value),
        handle,
        cursor,
        { includeSearchSources: true },
      ),
    close: (handle: string) =>
      read("session/historyClose", { handle }, (value) =>
        sessionHistoryCloseResponseSchema.parse(value),
      ),
  };
}
