import {
  sessionWorkspaceDiffParamsSchema,
  sessionWorkspaceDiffResponseSchema,
} from "./workspace-diff-protocol.js";
import type {
  SessionWorkspaceDiffParams,
  SessionWorkspaceDiffResponse,
} from "./workspace-diff-protocol.js";

type Page = Extract<SessionWorkspaceDiffResponse, { kind: "page" }>;
export interface WorkspaceDiffClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  readonly supported: boolean;
}
export interface WorkspaceDiffClient {
  readonly supported: boolean;
  query(params: SessionWorkspaceDiffParams): Promise<SessionWorkspaceDiffResponse>;
}
interface Issued {
  readonly sessionId: string;
  readonly path: string | undefined;
  readonly queryId: string;
  readonly version: string;
  readonly capturedAt: number;
  readonly summary: string;
  nextCursor: string | undefined;
  lastCursor: string | undefined;
  last: Page;
}

/** Browser-safe original socket, query/version and forward-only cursor; unknown replies retry the same request. */
export function createWorkspaceDiffClient(
  connection: WorkspaceDiffClientConnection,
): WorkspaceDiffClient {
  const issued = new Map<string, Issued>();
  let pending = false;
  const current = (): void => {
    if (!connection.supported || !connection.isCurrent())
      throw new Error("原始字节差异需要当前协议0.13宿主，请升级并重新连接。");
  };
  return {
    get supported(): boolean {
      return connection.supported && connection.isCurrent();
    },
    async query(raw): Promise<SessionWorkspaceDiffResponse> {
      const input = sessionWorkspaceDiffParamsSchema.parse(raw);
      current();
      if (pending) throw new Error("同一差异客户端仍有读取未结算，请等待原回执。");
      const previous =
        input.kind === "open"
          ? [...issued.values()].find(
              (value) => value.sessionId === input.sessionId && value.path === input.path,
            )
          : issued.get(input.queryId);
      if (
        input.kind !== "open" &&
        (previous === undefined || previous.sessionId !== input.sessionId)
      )
        throw new Error("差异查询不属于原客户端和会话，未派发。");
      if (input.kind === "page") {
        if (previous === undefined || previous.version !== input.version)
          throw new Error("差异版本不属于原快照，未派发。");
        if (input.cursor === previous.lastCursor) return previous.last;
        if (input.cursor !== previous.nextCursor || previous.nextCursor === undefined)
          throw new Error("差异游标已过期或读完，请关闭原查询后刷新。");
      }
      if (input.kind === "open" && previous !== undefined && previous.lastCursor !== undefined)
        throw new Error("原差异快照已经分页，请继续同游标或明确关闭刷新。");
      if (input.kind === "open" && previous === undefined && issued.size >= 16)
        throw new Error("当前客户端保留16个差异查询，请先关闭原查询。");
      pending = true;
      try {
        const response = await connection.call("session/workspaceDiff", input, 30_000);
        current();
        if (new TextEncoder().encode(JSON.stringify(response)).byteLength > 32 * 1024)
          throw new Error("原差异页超过32KiB预算，本页未交付。");
        const value = sessionWorkspaceDiffResponseSchema.parse(response);
        if (input.kind === "close") {
          if (value.kind !== "closed" || value.queryId !== input.queryId)
            throw new Error("原差异查询关闭回执不符，不能当作已释放。");
          issued.delete(input.queryId);
          return value;
        }
        if (value.kind !== "page" || value.sessionId !== input.sessionId)
          throw new Error("原差异页类型或会话不符，本页未交付。");
        const summary = JSON.stringify(value.summary);
        if (
          previous !== undefined &&
          (value.queryId !== previous.queryId ||
            value.version !== previous.version ||
            value.capturedAt !== previous.capturedAt ||
            summary !== previous.summary)
        )
          throw new Error("原差异页来源、版本或完整计数已变化，不能拼接快照。");
        if (
          value.nextCursor !== undefined &&
          (value.nextCursor === (input.kind === "page" ? input.cursor : undefined) ||
            [...issued.values()].some(
              (other) => other.queryId !== value.queryId && other.nextCursor === value.nextCursor,
            ))
        )
          throw new Error("原差异继续游标重复或属于其它查询，本页未交付。");
        if (input.kind === "open") {
          if (previous !== undefined && previous.lastCursor !== undefined)
            throw new Error("原差异快照已经分页，请继续同游标或明确关闭刷新。");
          if (previous === undefined && issued.has(value.queryId))
            throw new Error("新差异范围重复了旧查询身份，本页未交付。");
          issued.set(value.queryId, {
            sessionId: value.sessionId,
            path: input.path,
            queryId: value.queryId,
            version: value.version,
            capturedAt: value.capturedAt,
            summary,
            nextCursor: value.nextCursor,
            lastCursor: undefined,
            last: value,
          });
        } else {
          if (previous === undefined) throw new Error("原差异查询身份已丢失，本页未交付。");
          previous.nextCursor = value.nextCursor;
          previous.lastCursor = input.cursor;
          previous.last = value;
        }
        return value;
      } finally {
        pending = false;
      }
    },
  };
}
