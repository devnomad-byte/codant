/** Stateless safe snapshots and bounded original-identity management continuation. */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { McpManager, McpManagementServer, McpManagementTool } from "@codant/core/mcp";
import {
  MCP_RESULT_BYTES,
  MCP_VIEW_BYTES,
  MCP_SEGMENT_BYTES,
  mcpServerSummarySchema,
  mcpToolSummarySchema,
} from "./mcp-protocol.js";
import type { McpServerSummary, McpToolSummary, McpViewIdentity } from "./mcp-protocol.js";

export class McpQueryError extends Error {
  constructor(readonly kind: "stale_cursor" | "budget_unconfirmed" | "catalog_unavailable") {
    super(
      kind === "stale_cursor"
        ? "MCP snapshot changed; restart this read"
        : kind === "catalog_unavailable"
          ? "No complete successful MCP catalog; inspect the server state"
          : "MCP management view exceeds its safe response budget; inspect current state",
    );
  }
}
const continuation = z.strictObject({
  method: z.enum(["mcp/list", "mcp/tools", "mcp/show", "mcp/tool"]),
  serverId: z.string().max(128).exactOptional(),
  toolId: z.string().max(128).exactOptional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  offset: z.int().min(0).max(MCP_VIEW_BYTES),
});
export function mcpFrameBytes(id: string, result: unknown): number {
  return Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n", "utf8");
}
function preview(value: string, limit: number): { value: string; truncated: boolean } {
  let result = "",
    bytes = 2;
  for (const char of value) {
    const size = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (bytes + size > limit) break;
    result += char;
    bytes += size;
  }
  return { value: result, truncated: result.length !== value.length };
}
export function mcpServerSummary(row: McpManagementServer, compact = false): McpServerSummary {
  const name = preview(row.name, compact ? 64 : 256),
    error = row.error === undefined ? undefined : preview(row.error, compact ? 64 : 256);
  const value = mcpServerSummarySchema.parse({
    serverId: row.serverId,
    name: name.value,
    nameTruncated: name.truncated,
    transport: row.transport,
    status: row.status,
    enabled: row.enabled,
    operation: row.operation,
    inspectionOnly: row.inspectionOnly,
    ...(row.runtimeOverride === undefined ? {} : { runtimeOverride: row.runtimeOverride }),
    ...(row.counts === undefined ? {} : { counts: row.counts }),
    ...(row.lastSuccessfulCounts === undefined
      ? {}
      : { lastSuccessfulCounts: row.lastSuccessfulCounts }),
    ...(row.lastCatalog === undefined ? {} : { lastCatalog: row.lastCatalog }),
    ...(row.modelRejected === undefined
      ? {}
      : {
          modelRejected: {
            count: row.modelRejected.count,
            reason: preview(row.modelRejected.reason, compact ? 64 : 256).value,
          },
        }),
    ...(error === undefined ? {} : { error: error.value, errorTruncated: error.truncated }),
  });
  if (compact && Buffer.byteLength(JSON.stringify(value)) > 1280)
    throw new McpQueryError("budget_unconfirmed");
  return value;
}
function toolSummary(row: McpManagementTool): McpToolSummary {
  const name = preview(row.name, 256),
    description = preview(row.description, 256),
    reason = row.reason === undefined ? undefined : preview(row.reason, 256);
  return mcpToolSummarySchema.parse({
    ...row,
    name: name.value,
    nameTruncated: name.truncated,
    description: description.value,
    descriptionTruncated: description.truncated,
    ...(reason ? { reason: reason.value, reasonTruncated: reason.truncated } : {}),
  });
}
function viewIdentity(row: McpManagementServer): McpViewIdentity {
  return {
    operation: row.operation,
    status: row.status,
    notification: row.notification,
    ...(row.connectionId === undefined ? {} : { connectionId: row.connectionId }),
    ...(row.catalogRevision === undefined ? {} : { catalogRevision: row.catalogRevision }),
    ...(row.schemaEpoch === undefined ? {} : { schemaEpoch: row.schemaEpoch }),
  };
}
export class McpQueries {
  constructor(readonly manager: McpManager) {}
  #server(serverId: string): McpManagementServer {
    const row = this.manager.listManagementServers().find((item) => item.serverId === serverId);
    if (!row) this.manager.inspectServer(serverId); // Original Manager produces its fixed not-found receipt.
    return row!;
  }
  #hash(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
  }
  #cursor(
    method: "mcp/list" | "mcp/tools" | "mcp/show" | "mcp/tool",
    hash: string,
    offset: number,
    serverId?: string,
    toolId?: string,
  ): string {
    return Buffer.from(
      JSON.stringify({
        method,
        hash,
        offset,
        ...(serverId ? { serverId } : {}),
        ...(toolId ? { toolId } : {}),
      }),
    ).toString("base64url");
  }
  #offset(
    cursor: string | undefined,
    method: string,
    hash: string,
    serverId?: string,
    toolId?: string,
  ): number {
    if (!cursor) return 0;
    try {
      if (!/^[A-Za-z0-9_-]{1,2048}$/.test(cursor)) throw new Error();
      const bytes = Buffer.from(cursor, "base64url");
      if (bytes.toString("base64url") !== cursor) throw new Error();
      const value = continuation.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
      if (
        value.method !== method ||
        value.hash !== hash ||
        value.serverId !== serverId ||
        value.toolId !== toolId
      )
        throw new Error();
      return value.offset;
    } catch {
      throw new McpQueryError("stale_cursor");
    }
  }
  #page(
    id: string,
    method: "mcp/list" | "mcp/tools",
    rows: readonly unknown[],
    context: Record<string, unknown>,
    cursor: string | undefined,
    limit: number,
    serverId?: string,
    marker?: unknown,
  ): unknown {
    const hash = this.#hash({ rows, ...context, marker }),
      offset = this.#offset(cursor, method, hash, serverId);
    if (offset > rows.length) throw new McpQueryError("stale_cursor");
    let count = Math.min(limit, rows.length - offset);
    while (true) {
      const end = offset + count,
        result = {
          data: rows.slice(offset, end),
          viewHash: hash,
          total: rows.length,
          ...context,
          ...(end < rows.length ? { nextCursor: this.#cursor(method, hash, end, serverId) } : {}),
        };
      if (mcpFrameBytes(id, result) <= MCP_RESULT_BYTES) return result;
      if (count <= 1) throw new McpQueryError("budget_unconfirmed");
      count--;
    }
  }
  list(id: string, params: { cursor?: string; limit: number }): unknown {
    const servers = this.manager.listManagementServers();
    return this.#page(
      id,
      "mcp/list",
      servers.map((row) => mcpServerSummary(row)),
      {},
      params.cursor,
      params.limit,
      undefined,
      servers.map((row) => ({
        serverId: row.serverId,
        identity: viewIdentity(row),
        metadata: row.metadata,
      })),
    );
  }
  tools(id: string, params: { serverId: string; cursor?: string; limit: number }): unknown {
    const server = this.#server(params.serverId);
    if (!server.lastCatalog) throw new McpQueryError("catalog_unavailable");
    return this.#page(
      id,
      "mcp/tools",
      this.manager.listManagementTools(params.serverId).map(toolSummary),
      { serverId: params.serverId, identity: viewIdentity(server) },
      params.cursor,
      params.limit,
      params.serverId,
      { metadata: server.metadata, lastCatalog: server.lastCatalog },
    );
  }
  #segment(
    id: string,
    method: "mcp/show" | "mcp/tool",
    value: unknown,
    server: McpManagementServer,
    cursor?: string,
    toolId?: string,
  ): unknown {
    const bytes = Buffer.from(JSON.stringify(value), "utf8");
    if (bytes.length < 1 || bytes.length > MCP_VIEW_BYTES)
      throw new McpQueryError("budget_unconfirmed");
    const identity = viewIdentity(server),
      hash = this.#hash({ identity, viewHash: createHash("sha256").update(bytes).digest("hex") });
    const offset = this.#offset(cursor, method, hash, server.serverId, toolId);
    if (offset >= bytes.length) throw new McpQueryError("stale_cursor");
    let count = Math.min(MCP_SEGMENT_BYTES, bytes.length - offset);
    while (count > 0) {
      const end = offset + count,
        result = {
          serverId: server.serverId,
          ...(toolId ? { toolId } : {}),
          identity,
          viewHash: createHash("sha256").update(bytes).digest("hex"),
          offset,
          totalBytes: bytes.length,
          encoding: "base64_utf8_json",
          data: bytes.subarray(offset, end).toString("base64"),
          ...(end < bytes.length
            ? { nextCursor: this.#cursor(method, hash, end, server.serverId, toolId) }
            : {}),
        };
      if (mcpFrameBytes(id, result) <= MCP_RESULT_BYTES) return result;
      count = Math.floor(count / 2);
    }
    throw new McpQueryError("budget_unconfirmed");
  }
  show(id: string, params: { serverId: string; cursor?: string }): unknown {
    return this.#segment(
      id,
      "mcp/show",
      this.manager.inspectServer(params.serverId),
      this.#server(params.serverId),
      params.cursor,
    );
  }
  tool(id: string, params: { serverId: string; toolId: string; cursor?: string }): unknown {
    return this.#segment(
      id,
      "mcp/tool",
      this.manager.inspectTool(params.serverId, params.toolId),
      this.#server(params.serverId),
      params.cursor,
      params.toolId,
    );
  }
}
