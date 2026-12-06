import {
  sessionFileSuggestionsParamsSchema,
  sessionFileSuggestionsResponseSchema,
} from "./file-suggestion-protocol.js";
import type {
  SessionFileSuggestionsParams,
  SessionFileSuggestionsResponse,
} from "./file-suggestion-protocol.js";

export interface FileSuggestionConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  readonly supported: boolean;
}
export interface FileSuggestionClient {
  readonly supported: boolean;
  query(params: SessionFileSuggestionsParams): Promise<SessionFileSuggestionsResponse>;
}

/** One negotiated transport owner; original cursors cannot be replayed or move to another query. */
export function createFileSuggestionClient(
  connection: FileSuggestionConnection,
): FileSuggestionClient {
  const cursors = new Map<
    string,
    {
      readonly queryId: string;
      readonly sessionId: string;
      readonly query: string;
      readonly revision: number;
    }
  >();
  let pending = false;
  return {
    get supported(): boolean {
      return connection.supported && connection.isCurrent();
    },
    async query(raw): Promise<SessionFileSuggestionsResponse> {
      if (!connection.supported || !connection.isCurrent())
        throw new Error("文件建议需要当前会话的新版daemon，请升级并重新连接。");
      if (pending) throw new Error("原建议页仍在读取，请等待其回执。");
      const input = sessionFileSuggestionsParamsSchema.parse(raw);
      const previous = input.cursor === undefined ? undefined : cursors.get(input.cursor);
      if (
        input.cursor !== undefined &&
        (previous === undefined ||
          previous.sessionId !== input.sessionId ||
          previous.query !== input.query ||
          previous.revision !== input.revision)
      )
        throw new Error("建议游标不属于当前连接、会话或查询，请修改路径后重新读取。");
      if (input.cursor === undefined) {
        for (const [cursor, original] of cursors)
          if (original.sessionId === input.sessionId) cursors.delete(cursor);
      }
      // A possibly consumed original cursor is never replayed after an unknown reply.
      if (input.cursor !== undefined) cursors.delete(input.cursor);
      pending = true;
      try {
        const rawResult = await connection.call("session/fileSuggestions", input, 5000);
        if (!connection.isCurrent()) throw new Error("原建议连接已变化，本页未显示。");
        if (new TextEncoder().encode(JSON.stringify(rawResult)).byteLength > 16 * 1024)
          throw new Error("原文件建议页超过16KiB预算，本页未显示。");
        const result = sessionFileSuggestionsResponseSchema.parse(rawResult);
        if (
          result.sessionId !== input.sessionId ||
          result.revision !== input.revision ||
          (previous !== undefined && result.queryId !== previous.queryId)
        )
          throw new Error("原建议页会话、查询或版本不符，本页未显示。");
        if (result.nextCursor !== undefined) {
          if (
            result.nextCursor === input.cursor ||
            cursors.has(result.nextCursor) ||
            cursors.size >= 16
          )
            throw new Error("原建议游标重复或超过保留预算，本页未显示。");
          cursors.set(result.nextCursor, {
            queryId: result.queryId,
            sessionId: input.sessionId,
            query: input.query,
            revision: input.revision,
          });
        }
        return result;
      } finally {
        pending = false;
      }
    },
  };
}
