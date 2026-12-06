/** DDD23: bounded wire shapes and the two actual protocol eras. */
export const MCP_PROTOCOL_VERSION = "2025-11-25";
export const MCP_MODERN_PROTOCOL_VERSION = "2026-07-28";
export const MCP_LEGACY_VERSIONS = Object.freeze([MCP_PROTOCOL_VERSION, "2025-06-18"]);
export const MCP_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MCP_PENDING_MAX = 64;
export type McpProtocolMode = "legacy" | "modern" | "auto";
export type McpProtocolEra = "legacy" | "modern";
export interface McpProtocolConfiguration {
  readonly era: McpProtocolEra;
  readonly version: string;
  readonly phase: "probe" | "selected";
}
export interface McpProtocolState {
  readonly era: McpProtocolEra;
  readonly version: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly serverInfo: { readonly name?: string; readonly version?: string };
  readonly instructions?: string;
}
export const MCP_META = Object.freeze({
  version: "io.modelcontextprotocol/protocolVersion",
  clientInfo: "io.modelcontextprotocol/clientInfo",
  capabilities: "io.modelcontextprotocol/clientCapabilities",
  serverInfo: "io.modelcontextprotocol/serverInfo",
  subscriptionId: "io.modelcontextprotocol/subscriptionId",
});
export function protocolRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Limits precede serialization; no network references or implicit coercion. */
export function assertBoundedJson(
  value: unknown,
  maxBytes = MCP_MESSAGE_BYTES,
  maxDepth = 64,
  maxNodes = 65_536,
): void {
  const pending: { value: unknown; depth: number; exit?: object }[] = [{ value, depth: 0 }];
  const seen = new Set<object>();
  let nodes = 0,
    bytes = 0;
  while (pending.length > 0) {
    const item = pending.pop()!;
    if (item.exit !== undefined) {
      seen.delete(item.exit);
      continue;
    }
    if (++nodes > maxNodes || item.depth > maxDepth) throw new Error("MCP JSON tree exceeds limit");
    const current = item.value;
    if (
      current === null ||
      typeof current === "string" ||
      typeof current === "boolean" ||
      typeof current === "number"
    ) {
      if (typeof current === "number" && !Number.isFinite(current))
        throw new Error("MCP JSON number is invalid");
      bytes += Buffer.byteLength(JSON.stringify(current), "utf8");
    } else if (Array.isArray(current) || protocolRecord(current)) {
      if (seen.has(current)) throw new Error("MCP JSON tree is cyclic");
      seen.add(current);
      pending.push({ value: null, depth: item.depth, exit: current });
      const entries = Array.isArray(current)
        ? current.map((v) => [undefined, v] as const)
        : Object.entries(current);
      if (entries.length > maxNodes || pending.length + entries.length > maxNodes)
        throw new Error("MCP JSON tree exceeds limit");
      bytes += 2 + Math.max(0, entries.length - 1);
      for (const [key, child] of entries) {
        if (key !== undefined) bytes += Buffer.byteLength(JSON.stringify(key), "utf8") + 1;
        pending.push({ value: child, depth: item.depth + 1 });
      }
    } else throw new Error("MCP JSON contains a non-JSON value");
    if (bytes > maxBytes) throw new Error("MCP JSON exceeds byte limit");
  }
}
export function immutableProtocolRecord(value: unknown): Readonly<Record<string, unknown>> {
  if (!protocolRecord(value)) throw new Error("MCP expected an object");
  assertBoundedJson(value);
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  const pending: object[] = [copy];
  while (pending.length > 0) {
    const item = pending.pop()!;
    for (const child of Object.values(item))
      if (child !== null && typeof child === "object") pending.push(child);
    Object.freeze(item);
  }
  return copy;
}
function capabilities(value: unknown): Readonly<Record<string, unknown>> {
  if (!protocolRecord(value)) throw new Error("MCP capabilities is invalid");
  for (const key of [
    "tools",
    "resources",
    "prompts",
    "logging",
    "completions",
    "experimental",
    "tasks",
    "extensions",
  ]) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (!protocolRecord(entry)) throw new Error("MCP capability " + key + " is invalid");
    for (const flag of ["listChanged", "subscribe"])
      if (entry[flag] !== undefined && typeof entry[flag] !== "boolean")
        throw new Error("MCP capability flag is invalid");
  }
  return immutableProtocolRecord(value);
}
function serverInfo(value: unknown, required: boolean): McpProtocolState["serverInfo"] {
  if (value === undefined && !required) return Object.freeze({});
  if (
    !protocolRecord(value) ||
    typeof value.name !== "string" ||
    !value.name ||
    typeof value.version !== "string" ||
    !value.version
  ) {
    throw new Error("MCP serverInfo is invalid");
  }
  return Object.freeze({ name: value.name, version: value.version });
}
function instructions(value: Record<string, unknown>): Pick<McpProtocolState, "instructions"> {
  if (value.instructions === undefined) return {};
  if (typeof value.instructions !== "string") throw new Error("MCP instructions is invalid");
  return { instructions: value.instructions };
}
export function parseLegacyInitialize(value: unknown): McpProtocolState {
  if (!protocolRecord(value)) throw new Error("MCP initialize result is invalid");
  assertBoundedJson(value);
  if (
    typeof value.protocolVersion !== "string" ||
    !MCP_LEGACY_VERSIONS.includes(value.protocolVersion)
  )
    throw new Error("MCP legacy protocol version is unsupported");
  return Object.freeze({
    era: "legacy",
    version: value.protocolVersion,
    capabilities: capabilities(value.capabilities),
    serverInfo: serverInfo(value.serverInfo, true),
    ...instructions(value),
  });
}
export function parseModernDiscover(value: unknown): McpProtocolState {
  if (!protocolRecord(value) || value.resultType !== "complete")
    throw new Error("MCP discover result is invalid");
  assertBoundedJson(value);
  if (
    !Array.isArray(value.supportedVersions) ||
    value.supportedVersions.length === 0 ||
    value.supportedVersions.length > 32 ||
    value.supportedVersions.some((v) => typeof v !== "string" || !v || v.length > 64) ||
    new Set(value.supportedVersions).size !== value.supportedVersions.length
  )
    throw new Error("MCP supportedVersions is invalid");
  if (!value.supportedVersions.includes(MCP_MODERN_PROTOCOL_VERSION))
    throw new Error("MCP modern protocol version has no intersection");
  if (value._meta !== undefined && !protocolRecord(value._meta))
    throw new Error("MCP discover metadata is invalid");
  return Object.freeze({
    era: "modern",
    version: MCP_MODERN_PROTOCOL_VERSION,
    capabilities: capabilities(value.capabilities),
    serverInfo: serverInfo(
      protocolRecord(value._meta) ? value._meta[MCP_META.serverInfo] : undefined,
      false,
    ),
    ...instructions(value),
  });
}
export function modernParams(
  params: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  const original = params._meta;
  if (original !== undefined && !protocolRecord(original))
    throw new Error("MCP request metadata is invalid");
  return {
    ...params,
    _meta: {
      ...(original ?? {}),
      [MCP_META.version]: MCP_MODERN_PROTOCOL_VERSION,
      [MCP_META.clientInfo]: { name: "codant", version: "0.0.1" },
      [MCP_META.capabilities]: {},
    },
  };
}
export function hasToolsCapability(state: McpProtocolState | undefined): boolean {
  return state !== undefined && protocolRecord(state.capabilities.tools);
}
export function toolsListChangedCapability(state: McpProtocolState | undefined): boolean {
  return (
    hasToolsCapability(state) &&
    (state!.capabilities.tools as Record<string, unknown>).listChanged === true
  );
}
export function modernComplete(value: unknown): Record<string, unknown> {
  if (!protocolRecord(value) || value.resultType !== "complete")
    throw new Error("MCP modern resultType is not complete");
  return value;
}
