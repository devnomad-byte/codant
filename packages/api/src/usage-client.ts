import {
  sessionUsageParamsSchema,
  sessionUsageResponseSchema,
  type SessionUsageParams,
  type SessionUsageResponse,
} from "./session-usage-protocol.js";

export interface UsageClientConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  readonly supported: boolean;
}
export interface UsageClient {
  readonly supported: boolean;
  read(params: SessionUsageParams): Promise<SessionUsageResponse>;
}
type AvailableUsage = Extract<SessionUsageResponse, { status: "available" }>;
interface IssuedCursor {
  readonly sessionId: string;
  readonly afterSeq: number;
  readonly snapshot: string;
  readonly offset: number;
  readonly lastStart: readonly [number, number] | undefined;
}

function snapshotOf(value: AvailableUsage): string {
  return JSON.stringify([
    value.sessionId,
    value.prefix,
    value.observation,
    value.coverage,
    value.latest,
    value.session,
    value.observed,
    value.budget,
    value.account,
    value.compaction,
    value.context.scene,
    value.totalRequests,
  ]);
}
function later(left: readonly [number, number], right: readonly [number, number]): boolean {
  return left[0] > right[0] || (left[0] === right[0] && left[1] > right[1]);
}

/** Browser-safe original ticket pages tied to one negotiated socket and issued snapshot. */
export function createUsageClient(connection: UsageClientConnection): UsageClient {
  const cursors = new Map<string, IssuedCursor>();
  let pending = false;
  const current = (): void => {
    if (!connection.isCurrent()) throw new Error("用量查询连接已改变，请保留旧观测并重新读取。");
  };
  return {
    get supported() {
      return connection.supported && connection.isCurrent();
    },
    async read(params) {
      const input = sessionUsageParamsSchema.parse(params);
      current();
      if (!connection.supported) throw new Error("原票据用量需要新版daemon，请升级并重新连接。");
      if (pending) throw new Error("同一用量客户端已有读取尚未结算，请等待原请求。");
      const issued = input.cursor === undefined ? undefined : cursors.get(input.cursor);
      if (
        input.cursor !== undefined &&
        (issued === undefined ||
          issued.sessionId !== input.sessionId ||
          (input.observedAfterSeq !== undefined && input.observedAfterSeq !== issued.afterSeq))
      )
        throw new Error("用量游标不属于原连接、会话或观察起点，请重新读取第一页。");
      pending = true;
      try {
        const raw = await connection.call("session/usage", input, 30_000);
        current();
        if (new TextEncoder().encode(JSON.stringify(raw)).byteLength > 32 * 1024)
          throw new Error("原票据用量页超过32KiB，本页未显示。");
        const value = sessionUsageResponseSchema.parse(raw);
        if (value.status === "unsupported") {
          if (issued !== undefined) throw new Error("原用量分页能力已改变，不能拼接旧快照。");
          return value;
        }
        const offset = issued?.offset ?? 0;
        const afterSeq = issued?.afterSeq ?? input.observedAfterSeq ?? 0;
        if (
          value.sessionId !== input.sessionId ||
          value.observation.afterSeq !== afterSeq ||
          afterSeq > value.prefix.throughSeq ||
          value.offset !== offset ||
          value.endOffset !== offset + value.data.length ||
          value.endOffset > value.totalRequests ||
          value.session.requests !== value.totalRequests ||
          value.data.length > (input.limit ?? 16) ||
          (value.nextCursor === undefined) !== (value.endOffset === value.totalRequests) ||
          (value.nextCursor !== undefined && value.data.length === 0)
        )
          throw new Error("用量页的原来源、水位或完整范围不符，本页未显示。");
        const snapshot = snapshotOf(value);
        if (issued !== undefined && snapshot !== issued.snapshot)
          throw new Error("原票据或上下文快照已改变，旧用量页不能续接。");
        let lastStart = issued?.lastStart;
        const tickets = new Set<string>();
        for (const request of value.data) {
          const start = [request.start.journalSeq, request.start.factIndex] as const;
          if (
            request.start.journalSeq > value.prefix.throughSeq ||
            tickets.has(request.ticketId) ||
            (lastStart !== undefined && !later(start, lastStart))
          )
            throw new Error("原请求票据顺序或身份重复，本页未显示。");
          tickets.add(request.ticketId);
          lastStart = start;
        }
        if (value.latest !== null && value.latest.start.journalSeq > value.prefix.throughSeq)
          throw new Error("最近请求来自原水位之后，本页未显示。");
        if (value.nextCursor !== undefined) {
          const known = cursors.get(value.nextCursor);
          if (
            value.nextCursor === input.cursor ||
            (known !== undefined &&
              (known.sessionId !== value.sessionId ||
                known.afterSeq !== afterSeq ||
                known.snapshot !== snapshot ||
                known.offset !== value.endOffset))
          )
            throw new Error("用量继续游标不是原快照的新范围，本页未显示。");
          if (cursors.size >= 128) {
            const oldest = cursors.keys().next().value;
            if (oldest !== undefined) cursors.delete(oldest);
          }
          cursors.set(value.nextCursor, {
            sessionId: value.sessionId,
            afterSeq,
            snapshot,
            offset: value.endOffset,
            lastStart,
          });
        }
        return value;
      } finally {
        pending = false;
      }
    },
  };
}
