import type { JsonRpcMessage, McpTransport } from "./transport.js";
import {
  MCP_PROTOCOL_VERSION,
  MCP_MODERN_PROTOCOL_VERSION,
  modernParams,
  parseLegacyInitialize,
  parseModernDiscover,
} from "./protocol.js";
import type { McpProtocolMode, McpProtocolState, McpProtocolEra } from "./protocol.js";
import { McpRequestError } from "./request-error.js";

export function mcpDeadline(timeoutMs: number): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)
    throw new McpRequestError("MCP timeout is invalid", "failed");
  return Date.now() + timeoutMs;
}
export function mcpRemaining(deadline: number): number {
  const value = deadline - Date.now();
  if (value <= 0) throw new McpRequestError("MCP operation deadline exceeded", "failed");
  return value;
}
function legacyEvidence(transport: McpTransport, error: unknown): boolean {
  if (!(error instanceof McpRequestError)) return false;
  if (error.rpcCode !== undefined && [-32020, -32021, -32022].includes(error.rpcCode)) return false;
  if (transport.kind === "stdio")
    return (
      error.timedOut === true ||
      (error.rpcCode !== undefined && [-32600, -32601, -32602].includes(error.rpcCode))
    );
  return (
    error.httpStatus === 400 ||
    (error.rpcCode === -32601 && (error.httpStatus === undefined || error.httpStatus === 404))
  );
}
export interface McpNegotiationOwner {
  readonly transport: McpTransport;
  readonly mode: McpProtocolMode;
  assertLive(): void;
  setWireEra(era: McpProtocolEra): void;
  select(state: McpProtocolState): void;
  request(message: JsonRpcMessage, timeoutMs: number, timeoutText: string): Promise<unknown>;
  sendInitialized(message: JsonRpcMessage, timeoutMs: number): Promise<void>;
}
/** The original entity is probed read-only; no extra process or automatic tool replay. */
export async function negotiateMcp(owner: McpNegotiationOwner, timeoutMs: number): Promise<void> {
  const deadline = mcpDeadline(timeoutMs),
    transport = owner.transport;
  owner.assertLive();
  if (!["legacy", "modern", "auto"].includes(owner.mode))
    throw new McpRequestError("MCP protocol mode is invalid", "failed");
  if (owner.mode === "auto" && transport.kind === undefined)
    throw new McpRequestError("MCP auto mode requires an explicit transport kind", "failed");
  if (owner.mode !== "legacy") {
    if (transport.kind === "http" && transport.configureProtocol === undefined)
      throw new McpRequestError(
        "MCP modern HTTP transport cannot configure protocol metadata",
        "failed",
      );
    owner.setWireEra("modern");
    transport.configureProtocol?.({
      era: "modern",
      version: MCP_MODERN_PROTOCOL_VERSION,
      phase: "probe",
    });
    try {
      const probeMs =
        owner.mode === "auto" && transport.kind === "stdio"
          ? Math.min(mcpRemaining(deadline), Math.max(1, Math.floor(timeoutMs / 2)))
          : mcpRemaining(deadline);
      const result = await owner.request(
        { jsonrpc: "2.0", method: "server/discover", params: modernParams() },
        probeMs,
        "MCP server/discover timed out",
      );
      owner.assertLive();
      owner.select(parseModernDiscover(result));
      return;
    } catch (error) {
      owner.assertLive();
      if (owner.mode !== "auto" || !legacyEvidence(transport, error)) throw error;
    }
  }
  owner.setWireEra("legacy");
  transport.configureProtocol?.({ era: "legacy", version: MCP_PROTOCOL_VERSION, phase: "probe" });
  const result = await owner.request(
    {
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "codant", version: "0.0.1" },
      },
    },
    mcpRemaining(deadline),
    "MCP initialize timed out",
  );
  owner.assertLive();
  owner.select(parseLegacyInitialize(result));
  await owner.sendInitialized(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    mcpRemaining(deadline),
  );
  owner.assertLive();
}
