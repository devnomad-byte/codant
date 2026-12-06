import { MCP_META, assertBoundedJson, protocolRecord } from "./protocol.js";
import type { McpProtocolConfiguration } from "./protocol.js";
import type { McpToolInfo } from "./catalog.js";
import type { JsonRpcMessage, McpPreparedCatalog } from "./contracts.js";
import { McpRequestError } from "./request-error.js";
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_BYTES = 32 * 1024;
interface HeaderPlan {
  readonly path: readonly string[];
  readonly name: string;
  readonly type: "string" | "integer" | "boolean";
}
function encoded(value: string): string {
  return /^[ -~]*$/.test(value) &&
    value.trim() === value &&
    !(value.startsWith("=?base64?") && value.endsWith("?="))
    ? value
    : "=?base64?" + Buffer.from(value, "utf8").toString("base64") + "?=";
}
function plansFor(schema: Record<string, unknown>): readonly HeaderPlan[] {
  assertBoundedJson(schema, 64 * 1024, 32, 4096);
  const plans: HeaderPlan[] = [],
    names = new Set<string>();
  const pending: { value: unknown; path: readonly string[] | undefined }[] = [
    { value: schema, path: undefined },
  ];
  while (pending.length) {
    const item = pending.pop()!;
    if (!protocolRecord(item.value) && !Array.isArray(item.value)) continue;
    if (protocolRecord(item.value) && Object.hasOwn(item.value, "x-mcp-header")) {
      const name = item.value["x-mcp-header"],
        type = item.value.type;
      if (
        item.path === undefined ||
        typeof name !== "string" ||
        !TOKEN.test(name) ||
        name.length > 128 ||
        (type !== "string" && type !== "integer" && type !== "boolean") ||
        names.has(name.toLowerCase())
      )
        throw new Error("invalid x-mcp-header annotation");
      names.add(name.toLowerCase());
      plans.push(Object.freeze({ path: Object.freeze([...item.path]), name, type }));
      if (plans.length > 128) throw new Error("too many x-mcp-header annotations");
    }
    for (const [key, child] of Object.entries(item.value)) {
      if (key === "properties" && protocolRecord(child) && !Array.isArray(item.value)) {
        const reachable = item.path !== undefined || item.value === schema;
        for (const [property, definition] of Object.entries(child))
          pending.push({
            value: definition,
            path: reachable ? [...(item.path ?? []), property] : undefined,
          });
      } else if (child !== null && typeof child === "object")
        pending.push({ value: child, path: undefined });
    }
  }
  return Object.freeze(plans);
}
export function mcpHttpUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("MCP HTTP URL is invalid");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.hash ||
    value.length > 4096
  )
    throw new Error("MCP HTTP URL is unsafe");
  for (const [key] of url.searchParams)
    if (/(?:token|secret|password|credential|api[-_]?key|authorization|auth)/i.test(key))
      throw new Error("MCP URL credential must use trusted authorization configuration");
  return url.href;
}
export class McpHttpHeaders {
  readonly #base: Readonly<Record<string, string>>;
  #plans = new Map<string, readonly HeaderPlan[]>();
  #configured = false;
  constructor(input: { bearerToken?: string; headers?: Readonly<Record<string, string>> }) {
    const headers: Record<string, string> = Object.assign(
      Object.create(null) as Record<string, string>,
      { "content-type": "application/json", accept: "application/json, text/event-stream" },
    );
    let count = 0;
    for (const [raw, value] of Object.entries(input.headers ?? {})) {
      const name = raw.toLowerCase();
      if (
        ++count > 128 ||
        !TOKEN.test(raw) ||
        typeof value !== "string" ||
        /[^\x09\x20-\x7e]/.test(value) ||
        ["content-type", "accept", "authorization"].includes(name) ||
        name.startsWith("mcp-") ||
        Object.hasOwn(headers, name)
      )
        throw new Error("MCP custom header is invalid or reserved");
      headers[name] = value;
    }
    if (input.bearerToken !== undefined) {
      if (!input.bearerToken || /[^\x21-\x7e]/.test(input.bearerToken))
        throw new Error("MCP bearer credential is invalid");
      headers.authorization = "Bearer " + input.bearerToken;
    }
    this.#bounded(headers);
    this.#base = Object.freeze(headers);
  }
  #bounded(headers: Record<string, string>): void {
    let bytes = 0;
    for (const [key, value] of Object.entries(headers)) {
      bytes += Buffer.byteLength(key) + Buffer.byteLength(value) + 4;
      if (bytes > HEADER_BYTES || Buffer.byteLength(value) > 16 * 1024)
        throw new Error("MCP HTTP headers exceed byte limit");
    }
  }
  prepare(
    tools: readonly McpToolInfo[],
    configuration: McpProtocolConfiguration,
  ): McpPreparedCatalog {
    if (configuration.era !== "modern") return { tools, rejected: Object.freeze([]) };
    const accepted: McpToolInfo[] = [],
      rejected: { name: string; reason: string }[] = [],
      next = new Map<string, readonly HeaderPlan[]>();
    for (const tool of tools) {
      try {
        const plans = plansFor(tool.inputSchema);
        next.set(tool.name, plans);
        accepted.push(tool);
      } catch (error) {
        rejected.push(
          Object.freeze({
            name: tool.name,
            reason: error instanceof Error ? error.message.slice(0, 512) : "invalid header schema",
          }),
        );
      }
    }
    this.#plans = next;
    this.#configured = true;
    return Object.freeze({ tools: Object.freeze(accepted), rejected: Object.freeze(rejected) });
  }
  check(name: string, args: Record<string, unknown>): Record<string, string> {
    const plan = this.#plans.get(name);
    if (!this.#configured || plan === undefined)
      throw new McpRequestError("MCP HTTP tool lacks a valid current header catalog", "failed");
    const headers: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const row of plan) {
      let value: unknown = args;
      for (const key of row.path) {
        if (!protocolRecord(value) || !Object.hasOwn(value, key)) {
          value = undefined;
          break;
        }
        value = value[key];
      }
      if (value === undefined || value === null) continue;
      if (
        (row.type === "string" && typeof value !== "string") ||
        (row.type === "boolean" && typeof value !== "boolean") ||
        (row.type === "integer" && !Number.isSafeInteger(value))
      )
        throw new McpRequestError("MCP header parameter has an invalid type", "failed");
      headers["mcp-param-" + row.name.toLowerCase()] = encoded(String(value));
    }
    this.#bounded(headers);
    return headers;
  }
  build(
    message: JsonRpcMessage,
    configuration: McpProtocolConfiguration,
    sessionId?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.#base,
      "mcp-protocol-version": configuration.version,
    };
    if (configuration.era === "legacy") {
      if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
    } else {
      if (
        !protocolRecord(message.params) ||
        !protocolRecord(message.params._meta) ||
        message.params._meta[MCP_META.version] !== configuration.version ||
        typeof message.method !== "string"
      )
        throw new McpRequestError("MCP modern HTTP body metadata is invalid", "failed");
      headers["mcp-method"] = message.method;
      if (message.method === "tools/call") {
        if (typeof message.params.name !== "string" || !protocolRecord(message.params.arguments))
          throw new McpRequestError("MCP tools/call parameters are invalid", "failed");
        headers["mcp-name"] = encoded(message.params.name);
        Object.assign(headers, this.check(message.params.name, message.params.arguments));
      } else if (message.method === "resources/read" || message.method === "prompts/get") {
        const name = message.method === "resources/read" ? message.params.uri : message.params.name;
        if (typeof name !== "string")
          throw new McpRequestError("MCP standard name parameter is invalid", "failed");
        headers["mcp-name"] = encoded(name);
      }
    }
    this.#bounded(headers);
    return headers;
  }
}
