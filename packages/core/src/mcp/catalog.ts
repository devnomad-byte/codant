import {
  assertBoundedJson,
  immutableProtocolRecord,
  modernComplete,
  protocolRecord,
  MCP_MESSAGE_BYTES,
} from "./protocol.js";
import type { McpProtocolEra } from "./protocol.js";

export interface McpToolInfo {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly title?: string;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations?: Readonly<Record<string, unknown>>;
  readonly _meta?: Readonly<Record<string, unknown>>;
  readonly icons?: readonly unknown[];
  readonly rawDefinition?: Readonly<Record<string, unknown>>;
}
export interface McpCatalogMetadata {
  readonly capturedAt: number;
  readonly expiresAt: number;
  readonly ttlMs: number;
  readonly cacheScope: "private" | "public";
  readonly pages: number;
  readonly bytes: number;
}
const MAX_PAGES = 64,
  MAX_TOOLS = 1024;
function schema(value: unknown): Record<string, unknown> {
  if (!protocolRecord(value)) throw new Error("MCP tool schema must be an object");
  assertBoundedJson(value, 64 * 1024, 32, 4096);
  return immutableProtocolRecord(value) as Record<string, unknown>;
}
function parseTool(value: unknown): McpToolInfo {
  if (!protocolRecord(value) || typeof value.name !== "string" || value.name.length === 0)
    throw new Error("MCP tools/list tool name is invalid");
  for (const key of ["description", "title"])
    if (value[key] !== undefined && typeof value[key] !== "string")
      throw new Error("MCP tool " + key + " is invalid");
  for (const key of ["annotations", "_meta"])
    if (value[key] !== undefined && !protocolRecord(value[key]))
      throw new Error("MCP tool metadata is invalid");
  if (
    value.icons !== undefined &&
    (!Array.isArray(value.icons) || value.icons.some((icon) => !protocolRecord(icon)))
  )
    throw new Error("MCP tool icons is invalid");
  if (protocolRecord(value.annotations)) {
    for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"])
      if (value.annotations[key] !== undefined && typeof value.annotations[key] !== "boolean")
        throw new Error("MCP tool annotation is invalid");
  }
  const raw = immutableProtocolRecord(value);
  return Object.freeze({
    name: value.name,
    description: typeof value.description === "string" ? value.description : "",
    inputSchema: schema(value.inputSchema),
    ...(value.outputSchema === undefined ? {} : { outputSchema: schema(value.outputSchema) }),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(protocolRecord(raw.annotations) ? { annotations: raw.annotations } : {}),
    ...(protocolRecord(raw._meta) ? { _meta: raw._meta } : {}),
    ...(Array.isArray(raw.icons) ? { icons: raw.icons } : {}),
    rawDefinition: raw,
  });
}
/** A complete catalog is published only after the last valid page. */
export class McpCatalogWalk {
  readonly #tools: McpToolInfo[] = [];
  readonly #names = new Set<string>();
  readonly #cursors = new Set<string>();
  #pages = 0;
  #bytes = 0;
  #scope: "private" | "public" | undefined;
  #expiresAt = Number.POSITIVE_INFINITY;
  #finished = false;
  constructor(readonly era: McpProtocolEra) {}
  consume(value: unknown, observedAt: number): string | undefined {
    if (this.#finished || this.#pages >= MAX_PAGES)
      throw new Error("MCP tools/list exceeds 64 pages");
    if (!protocolRecord(value)) throw new Error("MCP tools/list page is invalid");
    if (this.era === "modern") modernComplete(value);
    assertBoundedJson(value);
    const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (this.#bytes + bytes > MCP_MESSAGE_BYTES) throw new Error("MCP catalog exceeds 4 MiB");
    if (!Array.isArray(value.tools)) throw new Error("MCP tools/list tools is invalid");
    if (this.#tools.length + value.tools.length > MAX_TOOLS)
      throw new Error("MCP catalog exceeds 1024 tools");
    const suppliedTtl = value.ttlMs === undefined ? 0 : value.ttlMs;
    const ttl = typeof suppliedTtl === "number" ? Math.max(0, suppliedTtl) : suppliedTtl;
    const scope = value.cacheScope === undefined ? "private" : value.cacheScope;
    if (
      typeof ttl !== "number" ||
      !Number.isSafeInteger(ttl) ||
      !Number.isSafeInteger(observedAt + ttl)
    )
      throw new Error("MCP catalog ttlMs is invalid");
    if (scope !== "private" && scope !== "public")
      throw new Error("MCP catalog cacheScope is invalid");
    if (this.#scope !== undefined && scope !== this.#scope)
      throw new Error("MCP catalog page cache scopes differ");
    const cursor = value.nextCursor;
    if (cursor !== undefined && cursor !== null && typeof cursor !== "string")
      throw new Error("MCP catalog cursor is invalid");
    if (typeof cursor === "string" && this.#cursors.has(cursor))
      throw new Error("MCP catalog cursor cycle");
    const page: McpToolInfo[] = [];
    for (const raw of value.tools) {
      const tool = parseTool(raw);
      if (this.#names.has(tool.name)) throw new Error("MCP catalog duplicate tool: " + tool.name);
      this.#names.add(tool.name);
      page.push(tool);
    }
    this.#tools.push(...page);
    this.#pages += 1;
    this.#bytes += bytes;
    this.#scope = scope;
    this.#expiresAt = Math.min(this.#expiresAt, observedAt + ttl);
    if (typeof cursor === "string") {
      if (this.#pages === MAX_PAGES) throw new Error("MCP tools/list exceeds 64 pages");
      this.#cursors.add(cursor);
      return cursor;
    }
    this.#finished = true;
    return undefined;
  }
  complete(observedAt: number): { tools: McpToolInfo[]; metadata: McpCatalogMetadata } {
    if (!this.#finished) throw new Error("MCP catalog is incomplete");
    return {
      tools: Object.freeze([...this.#tools]) as unknown as McpToolInfo[],
      metadata: Object.freeze({
        capturedAt: observedAt,
        expiresAt: this.#expiresAt,
        ttlMs: Math.max(0, this.#expiresAt - observedAt),
        cacheScope: this.#scope ?? "private",
        pages: this.#pages,
        bytes: this.#bytes,
      }),
    };
  }
}
