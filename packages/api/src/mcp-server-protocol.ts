/** DDD31: pure admission/response owner for the two MCP protocol eras. */
import {
  assertBoundedJson,
  immutableProtocolRecord,
  MCP_LEGACY_VERSIONS,
  MCP_MESSAGE_BYTES,
  MCP_META,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_PENDING_MAX,
  MCP_PROTOCOL_VERSION,
  protocolRecord,
} from "@codant/core/mcp/protocol";

export type McpServerId = string | number;

export class McpUnknownToolError extends Error {
  constructor() {
    super("Unknown MCP tool; use tools/list for the admitted definitions");
    this.name = "McpUnknownToolError";
  }
}
type Method = "initialize" | "server/discover" | "ping" | "tools/list" | "tools/call";
export interface McpServerRequest {
  readonly id: McpServerId;
  readonly method: Method;
  readonly params: Readonly<Record<string, unknown>>;
  readonly era: "legacy" | "modern";
  readonly version: string;
  readonly progressToken?: McpServerId;
}
export interface McpServerReply {
  readonly jsonrpc: "2.0";
  readonly id?: McpServerId | null;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}
export interface McpServerNotification {
  readonly jsonrpc: "2.0";
  readonly method: "notifications/progress";
  readonly params: {
    readonly progressToken: McpServerId;
    readonly progress: number;
    readonly message: string;
  };
}
export type McpServerAdmission =
  | { readonly kind: "request"; readonly request: McpServerRequest }
  | { readonly kind: "reply"; readonly reply: McpServerReply; readonly fatal: boolean }
  | { readonly kind: "cancel"; readonly request: McpServerRequest; readonly reason?: string }
  | { readonly kind: "ignored" };
interface Pending {
  readonly request: McpServerRequest;
  readonly bytes: number;
  cancelled: boolean;
}
const SERVER_INFO = Object.freeze({ name: "codant", version: "0.0.1" });
const METHODS: readonly string[] = [
  "initialize",
  "server/discover",
  "ping",
  "tools/list",
  "tools/call",
];
const RETAINED_BYTES = 2 * MCP_MESSAGE_BYTES;
class ProtocolFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}
function isId(value: unknown): value is McpServerId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}
function keys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new ProtocolFailure(-32602, "Unsupported MCP parameter");
}
function implementation(value: unknown): void {
  if (
    !protocolRecord(value) ||
    typeof value.name !== "string" ||
    !value.name ||
    typeof value.version !== "string" ||
    !value.version
  )
    throw new ProtocolFailure(-32602, "Invalid MCP clientInfo");
}
function capabilities(value: unknown): void {
  if (!protocolRecord(value) || Object.values(value).some((entry) => !protocolRecord(entry)))
    throw new ProtocolFailure(-32602, "Invalid MCP clientCapabilities");
}
function metadata(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!protocolRecord(value)) throw new ProtocolFailure(-32602, "Invalid MCP metadata");
  if (value.progressToken !== undefined && !isId(value.progressToken))
    throw new ProtocolFailure(-32602, "Invalid MCP progress token");
  return value;
}

export class McpServerProtocol {
  #era: "legacy" | "modern" | undefined;
  #legacyVersion = MCP_PROTOCOL_VERSION;
  #phase: "new" | "initializing" | "await_initialized" | "ready" | "failed" = "new";
  #earlyInitialized = false;
  #closed = false;
  #bytes = 0;
  readonly #pending = new Map<McpServerId, Pending>();

  /** The caller parses one bounded UTF-8 frame; batches and response envelopes are rejected. */
  accept(value: unknown): McpServerAdmission {
    const notification =
      protocolRecord(value) && !Object.hasOwn(value, "id") && typeof value.method === "string";
    const id = protocolRecord(value) && isId(value.id) ? value.id : undefined;
    const modernError =
      this.#era === "modern" ||
      (this.#era === undefined &&
        protocolRecord(value) &&
        protocolRecord(value.params) &&
        protocolRecord(value.params._meta) &&
        Object.hasOwn(value.params._meta, MCP_META.version));
    try {
      assertBoundedJson(value);
      if (
        !protocolRecord(value) ||
        value.jsonrpc !== "2.0" ||
        typeof value.method !== "string" ||
        !value.method ||
        Object.keys(value).some((key) => !["jsonrpc", "id", "method", "params"].includes(key))
      )
        throw new ProtocolFailure(-32600, "Invalid MCP request");
      if (value.params !== undefined && !protocolRecord(value.params))
        throw new ProtocolFailure(-32602, "MCP params must be an object");
      const params: Record<string, unknown> = protocolRecord(value.params) ? value.params : {};
      metadata(params._meta);
      if (notification) return this.#notification(value.method, params);
      if (id === undefined) throw new ProtocolFailure(-32600, "Invalid MCP request ID");
      if (this.#closed) throw new ProtocolFailure(-32600, "MCP connection is closed");
      if (this.#pending.has(id)) {
        this.stop();
        return {
          kind: "reply",
          reply: this.#error(id, -32600, "Duplicate in-flight MCP ID"),
          fatal: true,
        };
      }
      const profile = this.#profile(value.method, params);
      if (!METHODS.includes(value.method))
        throw new ProtocolFailure(-32601, "MCP method not found");
      this.#parameters(value.method, params);
      const rawProgressToken = metadata(params._meta)?.progressToken;
      const progressToken = isId(rawProgressToken) ? rawProgressToken : undefined;
      if (
        progressToken !== undefined &&
        [...this.#pending.values()].some(
          (pending) => pending.request.progressToken === progressToken,
        )
      )
        throw new ProtocolFailure(-32602, "MCP progress token is already active");
      const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
      if (this.#pending.size >= MCP_PENDING_MAX || this.#bytes + bytes > RETAINED_BYTES)
        throw new ProtocolFailure(-32600, "MCP request capacity exceeded");
      const request: McpServerRequest = Object.freeze({
        id,
        method: value.method as Method,
        params: immutableProtocolRecord(params),
        ...profile,
        ...(progressToken === undefined ? {} : { progressToken }),
      });
      this.#pending.set(id, { request, bytes, cancelled: false });
      this.#bytes += bytes;
      if (request.method === "initialize") this.#phase = "initializing";
      return { kind: "request", request };
    } catch (error) {
      if (notification) return { kind: "ignored" };
      const failure =
        error instanceof ProtocolFailure
          ? error
          : new ProtocolFailure(-32600, "Invalid or oversized MCP JSON request");
      return {
        kind: "reply",
        reply: this.#error(id, failure.code, failure.message, failure.data, modernError),
        fatal: false,
      };
    }
  }

  #profile(
    method: string,
    params: Record<string, unknown>,
  ): Pick<McpServerRequest, "era" | "version"> {
    const meta = metadata(params._meta);
    if (method === "initialize") {
      if (meta !== undefined && Object.hasOwn(meta, MCP_META.version)) {
        this.#modern(meta);
        throw new ProtocolFailure(-32601, "Modern MCP has no initialize method");
      }
      if (this.#era === "modern" || this.#phase !== "new")
        throw new ProtocolFailure(-32600, "MCP profile is already selected");
      keys(params, ["protocolVersion", "capabilities", "clientInfo", "_meta"]);
      if (
        typeof params.protocolVersion !== "string" ||
        !params.protocolVersion ||
        params.protocolVersion.length > 64
      )
        throw new ProtocolFailure(-32602, "Invalid MCP legacy protocolVersion");
      capabilities(params.capabilities);
      implementation(params.clientInfo);
      this.#legacyVersion = MCP_LEGACY_VERSIONS.includes(params.protocolVersion)
        ? params.protocolVersion
        : MCP_PROTOCOL_VERSION;
      this.#era = "legacy";
      return { era: "legacy", version: this.#legacyVersion };
    }
    if (this.#era === "legacy") {
      if (method === "server/discover")
        throw new ProtocolFailure(-32601, "MCP discovery requires modern metadata");
      if (meta !== undefined && Object.hasOwn(meta, MCP_META.version))
        throw new ProtocolFailure(-32600, "Cannot change an initialized MCP profile");
      if (this.#phase !== "ready" && method !== "ping")
        throw new ProtocolFailure(-32600, "MCP initialized notification is required");
      return { era: "legacy", version: this.#legacyVersion };
    }
    if (this.#era === undefined && method === "ping" && meta === undefined)
      return { era: "legacy", version: MCP_PROTOCOL_VERSION };
    return this.#modern(meta);
  }

  #modern(meta: Record<string, unknown> | undefined): Pick<McpServerRequest, "era" | "version"> {
    if (this.#era === "legacy")
      throw new ProtocolFailure(-32600, "Cannot change an initialized MCP profile");
    if (
      meta === undefined ||
      typeof meta[MCP_META.version] !== "string" ||
      !protocolRecord(meta[MCP_META.capabilities])
    )
      throw new ProtocolFailure(
        -32602,
        "MCP protocolVersion and clientCapabilities metadata are required",
      );
    capabilities(meta[MCP_META.capabilities]);
    if (meta[MCP_META.clientInfo] !== undefined) implementation(meta[MCP_META.clientInfo]);
    const requested = meta[MCP_META.version];
    if (requested !== MCP_MODERN_PROTOCOL_VERSION)
      throw new ProtocolFailure(-32022, "Unsupported protocol version", {
        supported: [MCP_MODERN_PROTOCOL_VERSION],
        requested,
      });
    this.#era = "modern";
    return { era: "modern", version: MCP_MODERN_PROTOCOL_VERSION };
  }

  #parameters(method: string, params: Record<string, unknown>): void {
    if (method === "initialize") return;
    if (method === "server/discover" || method === "ping") {
      keys(params, ["_meta"]);
      return;
    }
    if (method === "tools/list") {
      keys(params, ["cursor", "_meta"]);
      if (params.cursor !== undefined)
        throw new ProtocolFailure(-32602, "This fixed MCP tool catalog has no cursor");
      return;
    }
    if (method === "tools/call") {
      keys(params, ["name", "arguments", "_meta"]);
      if (
        typeof params.name !== "string" ||
        !params.name ||
        params.name.length > 256 ||
        (params.arguments !== undefined && !protocolRecord(params.arguments))
      )
        throw new ProtocolFailure(-32602, "Invalid MCP tool call");
    }
  }

  #notification(method: string, params: Record<string, unknown>): McpServerAdmission {
    if (this.#closed) return { kind: "ignored" };
    if (method === "notifications/initialized") {
      keys(params, ["_meta"]);
      if (this.#era === "legacy" && this.#phase === "await_initialized") this.#phase = "ready";
      else if (this.#era === "legacy" && this.#phase === "initializing")
        this.#earlyInitialized = true;
      return { kind: "ignored" };
    }
    if (method !== "notifications/cancelled") return { kind: "ignored" };
    keys(params, ["requestId", "reason", "_meta"]);
    if (
      !isId(params.requestId) ||
      (params.reason !== undefined &&
        (typeof params.reason !== "string" || params.reason.length > 4096))
    )
      return { kind: "ignored" };
    const pending = this.#pending.get(params.requestId);
    if (pending === undefined || pending.cancelled || pending.request.method === "initialize")
      return { kind: "ignored" };
    pending.cancelled = true;
    return {
      kind: "cancel",
      request: pending.request,
      ...(params.reason === undefined ? {} : { reason: params.reason }),
    };
  }

  builtIn(request: McpServerRequest): Readonly<Record<string, unknown>> | undefined {
    if (!this.canEmit(request)) return undefined;
    if (request.method === "initialize")
      return {
        protocolVersion: request.version,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
    if (request.method === "server/discover")
      return {
        supportedVersions: [MCP_MODERN_PROTOCOL_VERSION],
        capabilities: { tools: {} },
      };
    if (request.method === "ping") return {};
    return undefined;
  }

  canEmit(request: McpServerRequest): boolean {
    const pending = this.#pending.get(request.id);
    return !this.#closed && pending?.request === request && !pending.cancelled;
  }

  result(request: McpServerRequest, result: Readonly<Record<string, unknown>>): McpServerReply {
    if (!this.canEmit(request)) throw new Error("MCP request is no longer active");
    if (result._meta !== undefined && !protocolRecord(result._meta))
      throw new Error("Invalid MCP response metadata");
    const reply: McpServerReply = {
      jsonrpc: "2.0",
      id: request.id,
      result:
        request.era === "modern"
          ? {
              ...result,
              resultType: "complete",
              _meta: {
                ...(protocolRecord(result._meta) ? result._meta : {}),
                [MCP_META.serverInfo]: SERVER_INFO,
              },
            }
          : result,
    };
    assertBoundedJson(reply);
    return reply;
  }

  error(request: McpServerRequest, code: number, message: string, data?: unknown): McpServerReply {
    if (!this.canEmit(request)) throw new Error("MCP request is no longer active");
    const reply = this.#error(request.id, code, message, data);
    assertBoundedJson(reply);
    return reply;
  }

  parseError(): McpServerReply {
    return this.#error(undefined, -32700, "Invalid MCP JSON frame");
  }

  #error(
    id: McpServerId | undefined,
    code: number,
    message: string,
    data?: unknown,
    modern = this.#era === "modern",
  ): McpServerReply {
    return {
      jsonrpc: "2.0",
      ...(id === undefined ? (modern ? {} : { id: null }) : { id }),
      error: { code, message, ...(data === undefined ? {} : { data }) },
    };
  }

  /** Release IDs and initialization only after the original output write has settled. */
  finish(request: McpServerRequest, delivered: boolean): void {
    const pending = this.#pending.get(request.id);
    if (pending?.request !== request) return;
    this.#pending.delete(request.id);
    this.#bytes -= pending.bytes;
    if (request.method === "initialize") {
      this.#phase =
        delivered && !this.#closed
          ? this.#earlyInitialized
            ? "ready"
            : "await_initialized"
          : "failed";
      this.#earlyInitialized = false;
    }
  }

  /** EOF/output failure seals local observation; it does not cancel daemon business. */
  stop(): void {
    this.#closed = true;
  }
}
