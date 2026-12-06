/** Protocol 0.8 management contracts; inspection never grants tool execution. */
import { z } from "zod";

export const MCP_METHODS = [
  "mcp/list",
  "mcp/show",
  "mcp/tools",
  "mcp/tool",
  "mcp/enable",
  "mcp/disable",
  "mcp/refresh",
  "mcp/reconnect",
  "mcp/reload",
] as const;
export const MCP_RESULT_BYTES = 48 * 1024;
export const MCP_VIEW_BYTES = 16 * 1024 * 1024;
export const MCP_SEGMENT_BYTES = 12 * 1024;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const cursor = z.string().min(1).max(2048);
export const mcpRuntimeStatusSchema = z.enum([
  "connecting",
  "connected",
  "stale",
  "failed",
  "auth_required",
  "disabled",
  "closing",
  "close_failed",
]);
export const mcpCountsSchema = z.strictObject({
  discovered: integer,
  headerRejected: integer,
  schemaRejected: integer,
  filtered: integer,
  nameRejected: integer,
  available: integer,
});
export const mcpCatalogIdentitySchema = z.strictObject({
  connectionId: id,
  catalogRevision: hash,
  schemaEpoch: integer,
});
export const mcpViewIdentitySchema = z.strictObject({
  status: mcpRuntimeStatusSchema,
  notification: z.enum(["unknown", "active", "unsupported", "ended"]),
  operation: integer,
  connectionId: id.exactOptional(),
  catalogRevision: hash.exactOptional(),
  schemaEpoch: integer.exactOptional(),
});
export const mcpServerSummarySchema = z.strictObject({
  serverId: id,
  name: z.string().max(1024),
  nameTruncated: z.boolean(),
  transport: z.enum(["stdio", "http"]),
  status: mcpRuntimeStatusSchema,
  enabled: z.boolean(),
  runtimeOverride: z.boolean().exactOptional(),
  operation: integer,
  inspectionOnly: z.boolean(),
  counts: mcpCountsSchema.exactOptional(),
  lastSuccessfulCounts: mcpCountsSchema.exactOptional(),
  lastCatalog: mcpCatalogIdentitySchema.exactOptional(),
  modelRejected: z.strictObject({ count: integer, reason: z.string().max(1024) }).exactOptional(),
  error: z.string().max(1024).exactOptional(),
  errorTruncated: z.boolean().exactOptional(),
});
export const mcpToolSummarySchema = z.strictObject({
  serverId: id,
  toolId: id,
  name: z.string().max(1024),
  nameTruncated: z.boolean(),
  modelName: z.string().max(1024),
  status: z.enum([
    "available",
    "header_rejected",
    "schema_rejected",
    "filtered",
    "name_collision",
    "model_rejected",
  ]),
  description: z.string().max(1024).exactOptional(),
  descriptionTruncated: z.boolean().exactOptional(),
  reason: z.string().max(1024).exactOptional(),
  reasonTruncated: z.boolean().exactOptional(),
  identity: mcpCatalogIdentitySchema,
  inspectionOnly: z.boolean(),
});
const page = { cursor: cursor.exactOptional(), limit: z.int().min(1).max(100).default(20) };
export const mcpListParamsSchema = z.strictObject(page);
export const mcpToolsParamsSchema = z.strictObject({ serverId: id, ...page });
export const mcpListResponseSchema = z.strictObject({
  data: z.array(mcpServerSummarySchema).max(100),
  nextCursor: cursor.exactOptional(),
  viewHash: hash,
  total: z.int().min(0).max(32),
});
export const mcpToolsResponseSchema = z.strictObject({
  data: z.array(mcpToolSummarySchema).max(100),
  nextCursor: cursor.exactOptional(),
  viewHash: hash,
  total: z.int().min(0).max(1024),
  serverId: id,
  identity: mcpViewIdentitySchema,
});
export const mcpShowParamsSchema = z.strictObject({ serverId: id, cursor: cursor.exactOptional() });
export const mcpToolParamsSchema = z.strictObject({
  serverId: id,
  toolId: id,
  cursor: cursor.exactOptional(),
});
const segment = {
  serverId: id,
  identity: mcpViewIdentitySchema,
  viewHash: hash,
  offset: integer,
  totalBytes: z.int().min(1).max(MCP_VIEW_BYTES),
  encoding: z.literal("base64_utf8_json"),
  data: z.string().max((MCP_SEGMENT_BYTES * 4) / 3),
  nextCursor: cursor.exactOptional(),
};
export const mcpShowResponseSchema = z.strictObject(segment);
export const mcpToolResponseSchema = z.strictObject({ ...segment, toolId: id });
export const mcpEnableParamsSchema = z.strictObject({ serverId: id });
export const mcpDisableParamsSchema = mcpEnableParamsSchema;
export const mcpRefreshParamsSchema = mcpEnableParamsSchema;
export const mcpReconnectParamsSchema = mcpEnableParamsSchema;
export const mcpReloadParamsSchema = z.strictObject({});
export const mcpOperationResponseSchema = z.strictObject({
  ok: z.boolean(),
  action: z.enum(["enable", "disable", "refresh", "reconnect"]),
  scope: z.literal("daemon_runtime"),
  server: mcpServerSummarySchema,
});
export const mcpEnableResponseSchema = mcpOperationResponseSchema;
export const mcpDisableResponseSchema = mcpOperationResponseSchema;
export const mcpRefreshResponseSchema = mcpOperationResponseSchema;
export const mcpReconnectResponseSchema = mcpOperationResponseSchema;
export const mcpReloadResponseSchema = z.strictObject({
  ok: z.boolean(),
  baselineAccepted: z.boolean(),
  scope: z.literal("daemon_runtime"),
  restart: z.literal("trusted_configuration_baseline"),
  servers: z.array(mcpServerSummarySchema).max(32),
});
export const mcpProtocolSchemas = {
  mcpListParams: mcpListParamsSchema,
  mcpListResponse: mcpListResponseSchema,
  mcpShowParams: mcpShowParamsSchema,
  mcpShowResponse: mcpShowResponseSchema,
  mcpToolsParams: mcpToolsParamsSchema,
  mcpToolsResponse: mcpToolsResponseSchema,
  mcpToolParams: mcpToolParamsSchema,
  mcpToolResponse: mcpToolResponseSchema,
  mcpEnableParams: mcpEnableParamsSchema,
  mcpEnableResponse: mcpEnableResponseSchema,
  mcpDisableParams: mcpDisableParamsSchema,
  mcpDisableResponse: mcpDisableResponseSchema,
  mcpRefreshParams: mcpRefreshParamsSchema,
  mcpRefreshResponse: mcpRefreshResponseSchema,
  mcpReconnectParams: mcpReconnectParamsSchema,
  mcpReconnectResponse: mcpReconnectResponseSchema,
  mcpReloadParams: mcpReloadParamsSchema,
  mcpReloadResponse: mcpReloadResponseSchema,
};
export type McpServerSummary = z.infer<typeof mcpServerSummarySchema>;
export type McpToolSummary = z.infer<typeof mcpToolSummarySchema>;
export type McpListResponse = z.infer<typeof mcpListResponseSchema>;
export type McpToolsResponse = z.infer<typeof mcpToolsResponseSchema>;
export type McpOperationResponse = z.infer<typeof mcpOperationResponseSchema>;
export type McpReloadResponse = z.infer<typeof mcpReloadResponseSchema>;
export type McpViewIdentity = z.infer<typeof mcpViewIdentitySchema>;
