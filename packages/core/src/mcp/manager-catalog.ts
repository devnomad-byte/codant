/** Immutable complete evidence, semantic revision, deterministic model names and exact filtering. */
import { createHash } from "node:crypto";
import { immutableProtocolRecord, assertBoundedJson } from "./protocol.js";
import type { McpCatalogMetadata, McpToolInfo } from "./catalog.js";
import type { McpCatalogRejection } from "./contracts.js";
import type { McpSchemaDecision } from "./schema-boundary.js";
import type { McpRuntimeConfig } from "./manager-state.js";
import type { ToolSpec } from "../model/types.js";

export interface McpCatalogTool {
  readonly tool: McpToolInfo;
  readonly modelName: string;
  readonly status:
    "available" | "header_rejected" | "schema_rejected" | "filtered" | "name_collision";
  readonly reason?: string;
}
export interface McpCatalogSnapshot {
  readonly connectionId: string;
  readonly revision: string;
  readonly schemaEpoch: number;
  readonly scope: string;
  readonly raw: readonly McpToolInfo[];
  readonly tools: readonly McpCatalogTool[];
  readonly specs: readonly ToolSpec[];
  readonly metadata?: McpCatalogMetadata;
  readonly bytes: number;
  readonly counts: Readonly<{
    discovered: number;
    headerRejected: number;
    schemaRejected: number;
    filtered: number;
    nameRejected: number;
    available: number;
  }>;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}
export function mcpCatalogRevision(raw: readonly McpToolInfo[], config: McpRuntimeConfig): string {
  const declarations = raw.map((tool) => tool.rawDefinition ?? tool);
  assertBoundedJson(declarations);
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonical({
          tools: [...raw]
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .map((tool) => tool.rawDefinition ?? tool),
          enabled:
            config.enabled_tools === undefined ? null : [...new Set(config.enabled_tools)].sort(),
          disabled: [...new Set(config.disabled_tools ?? [])].sort(),
        }),
      ),
    )
    .digest("hex");
}
export function mcpModelName(server: string, rawTool: string): string {
  const segment = (value: string): string =>
    value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 11) || "-";
  const hash = createHash("sha256")
    .update(JSON.stringify([server, rawTool]))
    .digest("hex")
    .slice(0, 32);
  return `mcp__${segment(server)}__${segment(rawTool)}__${hash}`;
}
export function buildMcpCatalog(input: {
  server: string;
  connectionId: string;
  revision: string;
  schemaEpoch: number;
  scope: string;
  raw: readonly McpToolInfo[];
  headerRejected: readonly McpCatalogRejection[];
  decisions: readonly McpSchemaDecision[];
  config: McpRuntimeConfig;
  metadata?: McpCatalogMetadata;
}): McpCatalogSnapshot {
  // Connection already deeply freezes its successful declarations. Retain those objects;
  // the wrapper's schema and rawDefinition refer to the same original declaration facts.
  const raw = Object.freeze(
    input.raw.map((tool) =>
      Object.isFrozen(tool) ? tool : (immutableProtocolRecord(tool) as unknown as McpToolInfo),
    ),
  );
  const declarations = raw.map((tool) => tool.rawDefinition ?? tool);
  assertBoundedJson(declarations);
  const headers = new Map(input.headerRejected.map((row) => [row.name, row.reason]));
  const decisions = new Map(input.decisions.map((row) => [row.name, row]));
  const denied = new Set(input.config.disabled_tools ?? []),
    allowed =
      input.config.enabled_tools === undefined ? undefined : new Set(input.config.enabled_tools);
  const names = raw.map((tool) => mcpModelName(input.server, tool.name));
  const collisions = new Set(names.filter((name, index) => names.indexOf(name) !== index));
  const tools = Object.freeze(
    raw.map((tool, index): McpCatalogTool => {
      const modelName = names[index]!,
        header = headers.get(tool.name),
        schema = decisions.get(tool.name);
      if (header !== undefined)
        return Object.freeze({ tool, modelName, status: "header_rejected", reason: header });
      if (schema?.accepted !== true)
        return Object.freeze({
          tool,
          modelName,
          status: "schema_rejected",
          reason: schema?.reason ?? "MCP schema was not prepared",
        });
      if (denied.has(tool.name) || (allowed !== undefined && !allowed.has(tool.name)))
        return Object.freeze({
          tool,
          modelName,
          status: "filtered",
          reason: "Excluded by exact trusted tool selection",
        });
      if (collisions.has(modelName))
        return Object.freeze({
          tool,
          modelName,
          status: "name_collision",
          reason: "MCP model-name digest collision; all affected tools rejected",
        });
      return Object.freeze({ tool, modelName, status: "available" });
    }),
  );
  const specs = Object.freeze(
    tools
      .filter((row) => row.status === "available")
      .map((row) =>
        Object.freeze({
          name: row.modelName,
          description: `[${input.server}] ${row.tool.description}`.slice(0, 1024),
          parameters: row.tool.inputSchema,
        }),
      ),
  );
  return Object.freeze({
    connectionId: input.connectionId,
    revision: input.revision,
    schemaEpoch: input.schemaEpoch,
    scope: input.scope,
    raw,
    tools,
    specs,
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    bytes: Buffer.byteLength(JSON.stringify(declarations)),
    counts: Object.freeze({
      discovered: raw.length,
      headerRejected: tools.filter((row) => row.status === "header_rejected").length,
      schemaRejected: tools.filter((row) => row.status === "schema_rejected").length,
      filtered: tools.filter((row) => row.status === "filtered").length,
      nameRejected: tools.filter((row) => row.status === "name_collision").length,
      available: specs.length,
    }),
  });
}
