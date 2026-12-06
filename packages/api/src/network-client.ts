/** Browser-compatible complete readonly network client; no transport or permission owner. */
import * as contract from "./network-protocol.js";
import type {
  NetworkRule,
  NetworkStatusInput,
  NetworkStatusMetadata,
  NetworkStatusResponse,
  NetworkStatusResult,
} from "./network-protocol.js";

export class NetworkClientError extends Error {
  constructor(
    readonly kind: "not_sent" | "unknown" | "invalid_response",
    cause?: unknown,
  ) {
    super(
      kind === "not_sent"
        ? "网络状态请求未发送；请检查参数并连接支持0.11的daemon"
        : kind === "unknown"
          ? "网络状态请求未确认；可显式重新读取，当前结果不能作为完整状态"
          : "网络状态响应或原快照无效；请从第一页重新读取完整状态",
      { cause },
    );
  }
}
export interface NetworkClientConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  readonly supported: boolean;
  isNotSent?(error: unknown): boolean;
  rpcCode?(error: unknown): number | undefined;
}
export interface NetworkClient {
  status(params?: NetworkStatusInput): Promise<NetworkStatusResponse>;
  statusAll(): Promise<NetworkStatusResult>;
}
function cursorIdentity(cursor: string): {
  version: 1;
  ownerId: string;
  policyId: string;
  snapshotId: string;
  offset: number;
} {
  const binary = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return contract.networkCursorSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
}
function staticIdentity(metadata: NetworkStatusMetadata): string {
  return JSON.stringify([
    metadata.ownerId,
    metadata.policyId,
    metadata.snapshotId,
    metadata.configuredMode,
    metadata.effectiveMode,
    metadata.state,
    metadata.source,
    metadata.sourceTruncated,
    metadata.restartRequired,
    metadata.scope,
    metadata.commandCapability,
    metadata.reason,
    metadata.resources.port,
    metadata.resources.unconfirmedResources,
  ]);
}

export function createNetworkClient(connection: NetworkClientConnection): NetworkClient {
  async function status(input: NetworkStatusInput = {}): Promise<NetworkStatusResponse> {
    let params: contract.NetworkStatusParams;
    try {
      params = contract.networkStatusParamsSchema.parse(input);
    } catch (cause) {
      throw new NetworkClientError("not_sent", cause);
    }
    if (!connection.supported || !connection.isCurrent()) throw new NetworkClientError("not_sent");
    let result: unknown;
    try {
      result = await connection.call("network/status", params);
    } catch (cause) {
      if (connection.isNotSent?.(cause)) throw new NetworkClientError("not_sent", cause);
      if (connection.isCurrent() && connection.rpcCode?.(cause) !== undefined)
        throw new NetworkClientError("invalid_response", cause);
      throw new NetworkClientError("unknown", cause);
    }
    if (!connection.isCurrent()) throw new NetworkClientError("unknown");
    try {
      const page = contract.networkStatusResponseSchema.parse(result);
      const expected = params.cursor === undefined ? undefined : cursorIdentity(params.cursor);
      if (
        page.offset !== (expected?.offset ?? 0) ||
        page.offset + page.data.length > page.total ||
        page.data.length > params.limit ||
        (expected !== undefined &&
          (expected.ownerId !== page.metadata.ownerId ||
            expected.policyId !== page.metadata.policyId ||
            expected.snapshotId !== page.metadata.snapshotId)) ||
        page.metadata.effectiveMode !==
          (page.metadata.state === "ready" ? page.metadata.configuredMode : "blocked")
      )
        throw new Error("响应不属于原请求的完整页");
      let denied = false;
      for (let index = 0; index < page.data.length; index++) {
        const row = page.data[index];
        if (
          row === undefined ||
          row.index !== page.offset + index ||
          (denied && row.kind === "allow")
        )
          throw new Error("规则顺序与原页不符");
        denied ||= row.kind === "deny";
      }
      if (page.nextCursor === undefined) {
        if (page.offset + page.data.length !== page.total) throw new Error("网络规则读取尚未完整");
      } else {
        const next = cursorIdentity(page.nextCursor);
        if (
          page.data.length === 0 ||
          next.offset !== page.offset + page.data.length ||
          next.offset >= page.total ||
          next.ownerId !== page.metadata.ownerId ||
          next.policyId !== page.metadata.policyId ||
          next.snapshotId !== page.metadata.snapshotId
        )
          throw new Error("网络游标无进展或混入其它状态");
      }
      return page;
    } catch (cause) {
      throw new NetworkClientError("invalid_response", cause);
    }
  }

  async function statusAll(): Promise<NetworkStatusResult> {
    const data: NetworkRule[] = [],
      cursors = new Set<string>();
    let cursor: string | undefined, identity: string | undefined, total: number | undefined;
    let denied = false;
    for (let pages = 0; pages < contract.NETWORK_RULE_LIMIT; pages++) {
      const page = await status(cursor === undefined ? {} : { cursor });
      const current = staticIdentity(page.metadata);
      if (
        (identity !== undefined && (identity !== current || total !== page.total)) ||
        page.offset !== data.length
      )
        throw new NetworkClientError("invalid_response");
      identity = current;
      total = page.total;
      for (const row of page.data) {
        if (row.index !== data.length || (denied && row.kind === "allow"))
          throw new NetworkClientError("invalid_response");
        denied ||= row.kind === "deny";
        data.push(row);
      }
      if (data.length > page.total || data.length > contract.NETWORK_RULE_LIMIT)
        throw new NetworkClientError("invalid_response");
      if (page.nextCursor === undefined) {
        if (data.length !== page.total) throw new NetworkClientError("invalid_response");
        return contract.networkStatusResultSchema.parse({ metadata: page.metadata, data });
      }
      if (page.data.length === 0 || data.length >= page.total || cursors.has(page.nextCursor))
        throw new NetworkClientError("invalid_response");
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new NetworkClientError("invalid_response");
  }
  return Object.freeze({ status, statusAll });
}
