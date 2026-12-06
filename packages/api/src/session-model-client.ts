import {
  sessionModelQueryParamsSchema,
  sessionModelQueryResponseSchema,
  sessionModelSelectParamsSchema,
  sessionModelSelectResponseSchema,
  sessionModelTargetParamsSchema,
  sessionModelTargetResponseSchema,
} from "./session-model-protocol.js";
import type {
  SessionModelQueryParams,
  SessionModelQueryResponse,
  SessionModelSelectParams,
  SessionModelSelectResponse,
  SessionModelTargetParams,
  SessionModelTargetResponse,
} from "./session-model-protocol.js";

export interface SessionModelClientConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  supported(): boolean;
  isNotSent?(error: unknown): boolean;
  rpcCode?(error: unknown): number | undefined;
}
export class SessionModelClientError extends Error {
  constructor(
    readonly kind: "not_sent" | "unknown" | "invalid_response",
    readonly sessionId: string,
    readonly selectionId: string | undefined,
    cause?: unknown,
  ) {
    super(
      kind === "not_sent"
        ? "会话选模请求未发送；请连接已协商会话选模能力的daemon。"
        : kind === "unknown"
          ? "原会话选模结果未确认；请按原sessionId/selectionId查询，勿自动重发选择。"
          : "会话选模回执来源或内容无效；请重新查询原会话与选择ID。",
      { cause },
    );
  }
}
export interface SessionModelClient {
  readonly supported: boolean;
  query(params: SessionModelQueryParams): Promise<SessionModelQueryResponse>;
  select(params: SessionModelSelectParams): Promise<SessionModelSelectResponse>;
  target(params: SessionModelTargetParams): Promise<SessionModelTargetResponse>;
}

/** One captured transport owner. A lost select receipt never starts another mutation. */
export function createSessionModelClient(
  connection: SessionModelClientConnection,
): SessionModelClient {
  async function call<T>(
    method: string,
    params: Record<string, unknown> & { sessionId: string; selectionId?: string | undefined },
    parse: (value: unknown) => T,
    belongs: (value: T) => boolean,
  ): Promise<T> {
    const error = (kind: SessionModelClientError["kind"], cause?: unknown) =>
      new SessionModelClientError(kind, params.sessionId, params.selectionId, cause);
    if (!connection.isCurrent() || !connection.supported()) throw error("not_sent");
    let raw: unknown;
    try {
      raw = await connection.call(method, params);
    } catch (cause) {
      if (connection.isNotSent?.(cause) === true) throw error("not_sent", cause);
      if (connection.isCurrent() && connection.rpcCode?.(cause) !== undefined) throw cause;
      throw error("unknown", cause);
    }
    if (!connection.isCurrent()) throw error("unknown");
    try {
      const result = parse(raw);
      if (!belongs(result)) throw new Error("Session model receipt identity mismatch");
      return result;
    } catch (cause) {
      throw error(method === "session/modelSelect" ? "unknown" : "invalid_response", cause);
    }
  }
  return {
    get supported() {
      return connection.isCurrent() && connection.supported();
    },
    async query(input) {
      const params = sessionModelQueryParamsSchema.parse(input);
      return call(
        "session/modelQuery",
        params,
        sessionModelQueryResponseSchema.parse,
        (result) =>
          result.sessionId === params.sessionId &&
          (params.selectionId === undefined
            ? result.selection === undefined
            : result.selection?.record.selectionId === params.selectionId),
      );
    },
    async select(input) {
      const params = sessionModelSelectParamsSchema.parse(input);
      return call(
        "session/modelSelect",
        params,
        sessionModelSelectResponseSchema.parse,
        (result) => {
          const record = result.selection?.record;
          return (
            result.sessionId === params.sessionId &&
            record !== undefined &&
            record.selectionId === params.selectionId &&
            record.previousSelectionId === params.expectedCurrentId &&
            JSON.stringify(record.choice) === JSON.stringify(params.choice)
          );
        },
      );
    },
    async target(input) {
      const params = sessionModelTargetParamsSchema.parse(input);
      return call(
        "session/modelTarget",
        params,
        sessionModelTargetResponseSchema.parse,
        (result) =>
          result.sessionId === params.sessionId &&
          (params.alias === undefined || result.target.alias === params.alias),
      );
    },
  };
}
