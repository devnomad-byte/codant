/** Shared typed management client; its injected transport owns dispatch and never replays. */
import { isMcpReloadConfigNotice } from "@codant/core/mcp-config-diagnostic";
import * as contract from "./mcp-protocol.js";
import type {
  McpListResponse,
  McpToolsResponse,
  McpServerSummary,
  McpToolSummary,
  McpOperationResponse,
  McpReloadResponse,
} from "./mcp-protocol.js";

export class McpRpcError extends Error {
  readonly reloadConfigNotice: string | undefined;

  constructor(
    readonly code: number,
    possibleMessage?: unknown,
  ) {
    const notice =
      code === -32008 && McpRpcError.isReloadConfigNotice(possibleMessage)
        ? possibleMessage
        : undefined;
    super(notice ?? `MCP daemon returned an error (${code}); inspect current state`);
    this.reloadConfigNotice = notice;
  }

  static isReloadConfigNotice(value: unknown): value is string {
    return isMcpReloadConfigNotice(value);
  }
}
export class McpClientError extends Error {
  constructor(
    readonly kind: "not_sent" | "unknown" | "invalid_response",
    cause?: unknown,
  ) {
    super(
      kind === "not_sent"
        ? "MCP request was not sent; reconnect or upgrade daemon/client to protocol 0.8"
        : kind === "unknown"
          ? "MCP request outcome is unknown; inspect current state without replaying the operation"
          : "MCP management response or snapshot changed; obtain a fresh complete view",
      { cause },
    );
  }
}
export interface McpClientConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  readonly supported: boolean;
  isNotSent?(error: unknown): boolean;
  rpcCode?(error: unknown): number | undefined;
  rpcMessage?(error: unknown): unknown;
}
export interface McpClient {
  list(params?: { cursor?: string; limit?: number }): Promise<McpListResponse>;
  listAll(): Promise<McpServerSummary[]>;
  tools(params: { serverId: string; cursor?: string; limit?: number }): Promise<McpToolsResponse>;
  allTools(serverId: string): Promise<McpToolSummary[]>;
  show(serverId: string): Promise<unknown>;
  tool(serverId: string, toolId: string): Promise<unknown>;
  enable(serverId: string): Promise<McpOperationResponse>;
  disable(serverId: string): Promise<McpOperationResponse>;
  refresh(serverId: string): Promise<McpOperationResponse>;
  reconnect(serverId: string): Promise<McpOperationResponse>;
  reload(): Promise<McpReloadResponse>;
}

export function createMcpClient(connection: McpClientConnection): McpClient {
  async function request<T>(
    method: string,
    params: Record<string, unknown>,
    schema: { parse(value: unknown): T },
  ): Promise<T> {
    if (!connection.supported || !connection.isCurrent()) throw new McpClientError("not_sent");
    let result: unknown;
    try {
      result = await connection.call(method, params);
    } catch (error) {
      if (connection.isNotSent?.(error)) throw new McpClientError("not_sent", error);
      const code = error instanceof McpRpcError ? error.code : connection.rpcCode?.(error);
      if (code !== undefined && connection.isCurrent()) {
        let possibleMessage: unknown;
        if (method === "mcp/reload" && code === -32008) {
          try {
            possibleMessage =
              error instanceof McpRpcError
                ? error.reloadConfigNotice
                : connection.rpcMessage?.(error);
          } catch {
            // Diagnostic extraction must not change the original RPC failure.
          }
        }
        if (!connection.isCurrent()) throw new McpClientError("unknown", error);
        throw new McpRpcError(code, possibleMessage);
      }
      throw new McpClientError("unknown", error);
    }
    if (!connection.isCurrent()) throw new McpClientError("unknown");
    try {
      return schema.parse(result);
    } catch (error) {
      throw new McpClientError("invalid_response", error);
    }
  }
  async function list(params: { cursor?: string; limit?: number } = {}): Promise<McpListResponse> {
    return request(
      "mcp/list",
      contract.mcpListParamsSchema.parse(params),
      contract.mcpListResponseSchema,
    );
  }
  async function tools(params: {
    serverId: string;
    cursor?: string;
    limit?: number;
  }): Promise<McpToolsResponse> {
    const result = await request(
      "mcp/tools",
      contract.mcpToolsParamsSchema.parse(params),
      contract.mcpToolsResponseSchema,
    );
    if (result.serverId !== params.serverId) throw new McpClientError("invalid_response");
    return result;
  }
  async function listAll(): Promise<McpServerSummary[]> {
    const rows: McpServerSummary[] = [],
      ids = new Set<string>(),
      cursors = new Set<string>();
    let cursor: string | undefined, hash: string | undefined, total: number | undefined;
    for (let pages = 0; pages < 32; pages++) {
      const page = await list(cursor === undefined ? {} : { cursor });
      if (hash !== undefined && (hash !== page.viewHash || total !== page.total))
        throw new McpClientError("invalid_response");
      hash = page.viewHash;
      total = page.total;
      for (const row of page.data) {
        if (ids.has(row.serverId)) throw new McpClientError("invalid_response");
        ids.add(row.serverId);
        rows.push(row);
      }
      if (rows.length > page.total) throw new McpClientError("invalid_response");
      if (page.nextCursor === undefined) {
        if (rows.length !== page.total) throw new McpClientError("invalid_response");
        return rows;
      }
      if (page.data.length === 0 || rows.length === page.total || cursors.has(page.nextCursor))
        throw new McpClientError("invalid_response");
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new McpClientError("invalid_response");
  }
  async function allTools(serverId: string): Promise<McpToolSummary[]> {
    const rows: McpToolSummary[] = [],
      ids = new Set<string>(),
      cursors = new Set<string>();
    let cursor: string | undefined,
      hash: string | undefined,
      total: number | undefined,
      identity: string | undefined;
    for (let pages = 0; pages < 1024; pages++) {
      const page = await tools({ serverId, ...(cursor === undefined ? {} : { cursor }) });
      const current = JSON.stringify(page.identity);
      if (
        hash !== undefined &&
        (hash !== page.viewHash || total !== page.total || identity !== current)
      )
        throw new McpClientError("invalid_response");
      hash = page.viewHash;
      total = page.total;
      identity = current;
      for (const row of page.data) {
        if (row.serverId !== serverId || ids.has(row.toolId))
          throw new McpClientError("invalid_response");
        ids.add(row.toolId);
        rows.push(row);
      }
      if (rows.length > page.total) throw new McpClientError("invalid_response");
      if (page.nextCursor === undefined) {
        if (rows.length !== page.total) throw new McpClientError("invalid_response");
        return rows;
      }
      if (page.data.length === 0 || rows.length === page.total || cursors.has(page.nextCursor))
        throw new McpClientError("invalid_response");
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new McpClientError("invalid_response");
  }
  async function detail(serverId: string, toolId?: string): Promise<unknown> {
    let cursor: string | undefined,
      buffer: Uint8Array<ArrayBuffer> | undefined,
      offset = 0,
      identity: string | undefined,
      hash: string | undefined;
    const method = toolId === undefined ? "mcp/show" : "mcp/tool";
    for (let pages = 0; pages < contract.MCP_VIEW_BYTES; pages++) {
      const params = {
        serverId,
        ...(toolId === undefined ? {} : { toolId }),
        ...(cursor === undefined ? {} : { cursor }),
      };
      const page =
        toolId === undefined
          ? await request(
              method,
              contract.mcpShowParamsSchema.parse(params),
              contract.mcpShowResponseSchema,
            )
          : await request(
              method,
              contract.mcpToolParamsSchema.parse(params),
              contract.mcpToolResponseSchema,
            );
      const current = JSON.stringify(page.identity);
      if (
        page.serverId !== serverId ||
        (toolId !== undefined && (!("toolId" in page) || page.toolId !== toolId)) ||
        page.offset !== offset ||
        (buffer !== undefined &&
          (buffer.length !== page.totalBytes || identity !== current || hash !== page.viewHash))
      )
        throw new McpClientError("invalid_response");
      if (buffer === undefined) {
        buffer = new Uint8Array(page.totalBytes);
        identity = current;
        hash = page.viewHash;
      }
      let bytes: Uint8Array;
      try {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(page.data))
          throw new Error("Invalid base64");
        const binary = atob(page.data);
        if (btoa(binary) !== page.data) throw new Error("Noncanonical base64");
        bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      } catch (error) {
        throw new McpClientError("invalid_response", error);
      }
      if (
        bytes.length === 0 ||
        bytes.length > contract.MCP_SEGMENT_BYTES ||
        offset + bytes.length > buffer.length
      )
        throw new McpClientError("invalid_response");
      buffer.set(bytes, offset);
      offset += bytes.length;
      if (page.nextCursor === undefined) {
        if (offset !== buffer.length) throw new McpClientError("invalid_response");
        try {
          const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer.buffer);
          const actual = Array.from(new Uint8Array(digest), (value) =>
            value.toString(16).padStart(2, "0"),
          ).join("");
          if (!connection.isCurrent()) throw new McpClientError("unknown");
          if (actual !== hash) throw new McpClientError("invalid_response");
          return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)) as unknown;
        } catch (error) {
          if (error instanceof McpClientError) throw error;
          throw new McpClientError("invalid_response", error);
        }
      }
      if (offset === buffer.length || page.nextCursor === cursor)
        throw new McpClientError("invalid_response");
      cursor = page.nextCursor;
    }
    throw new McpClientError("invalid_response");
  }
  async function operate(
    action: "enable" | "disable" | "refresh" | "reconnect",
    serverId: string,
  ): Promise<McpOperationResponse> {
    const result = await request(
      `mcp/${action}`,
      contract.mcpEnableParamsSchema.parse({ serverId }),
      contract.mcpOperationResponseSchema,
    );
    if (result.action !== action || result.server.serverId !== serverId)
      throw new McpClientError("invalid_response");
    return result;
  }
  return {
    list,
    listAll,
    tools,
    allTools,
    show: (serverId) => detail(serverId),
    tool: (serverId, toolId) => detail(serverId, toolId),
    enable: (serverId) => operate("enable", serverId),
    disable: (serverId) => operate("disable", serverId),
    refresh: (serverId) => operate("refresh", serverId),
    reconnect: (serverId) => operate("reconnect", serverId),
    reload: () =>
      request(
        "mcp/reload",
        contract.mcpReloadParamsSchema.parse({}),
        contract.mcpReloadResponseSchema,
      ),
  };
}
