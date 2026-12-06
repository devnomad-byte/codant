import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { NETWORK_PROTOCOL_VERSION } from "./network-protocol.js";
import { IMAGE_PROTOCOL_VERSION } from "./session-input-protocol.js";
/** Nine management requests use the daemon's original Manager and Connection drain. */
import { McpInspectionError, McpManagementError } from "@codant/core/mcp";
import type { McpManager } from "@codant/core/mcp";
import { MCP_PROTOCOL_VERSION } from "./protocol-initialization.js";
import { EXEC_PROTOCOL_VERSION } from "./exec-protocol.js";
import { HUNT_PROTOCOL_VERSION, mcpStatusParamsSchema } from "./protocol.js";
import * as contract from "./mcp-protocol.js";
import { McpQueries, McpQueryError, mcpFrameBytes, mcpServerSummary } from "./mcp-query.js";
import { MAX_FRAME_BYTES } from "./framing.js";

interface Dependencies {
  readonly manager: McpManager | undefined;
  readonly protocolVersion: string;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  close(): void;
}
export class McpRequests {
  constructor(readonly deps: Dependencies) {}
  get supported(): boolean {
    return this.deps.manager !== undefined;
  }
  #fail(id: string, code: number, message: string): void {
    const frame = { jsonrpc: "2.0", id, error: { code, message } };
    if (Buffer.byteLength(JSON.stringify(frame) + "\n") > MAX_FRAME_BYTES) frame.error.message = "";
    if (Buffer.byteLength(JSON.stringify(frame) + "\n") > MAX_FRAME_BYTES) {
      this.deps.close();
      return;
    }
    this.deps.send(frame);
  }
  #failure(id: string, error: unknown): void {
    if (error instanceof McpInspectionError)
      this.#fail(id, error.kind === "not_found" ? -32004 : -32008, error.message);
    else if (error instanceof McpQueryError)
      this.#fail(id, error.kind === "stale_cursor" ? -32007 : -32008, error.message);
    else if (error instanceof McpManagementError) this.#fail(id, -32008, error.message);
    else
      this.#fail(
        id,
        -32603,
        "MCP management operation unconfirmed; inspect current state without retrying tools",
      );
  }
  #respond(id: string, result: unknown): void {
    if (mcpFrameBytes(id, result) > contract.MCP_RESULT_BYTES)
      throw new McpQueryError("budget_unconfirmed");
    this.deps.send({ jsonrpc: "2.0", id, result });
  }
  handle(id: string, method: string, params: unknown): boolean {
    if (method === "mcp/status") {
      if (!mcpStatusParamsSchema.safeParse(params).success)
        this.#fail(id, -32602, "Invalid params");
      else
        this.deps.send({
          jsonrpc: "2.0",
          id,
          result: { servers: this.deps.manager?.status() ?? [] },
        });
      return true;
    }
    if (!(contract.MCP_METHODS as readonly string[]).includes(method)) return false;
    const manager = this.deps.manager;
    if (
      manager === undefined ||
      ![
        MCP_PROTOCOL_VERSION,
        EXEC_PROTOCOL_VERSION,
        IMAGE_PROTOCOL_VERSION,
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
      ].includes(this.deps.protocolVersion)
    ) {
      this.#fail(
        id,
        -32601,
        "Complete MCP management requires owned protocol 0.8; upgrade daemon/client",
      );
      return true;
    }
    const mutation = [
      "mcp/enable",
      "mcp/disable",
      "mcp/refresh",
      "mcp/reconnect",
      "mcp/reload",
    ].includes(method);
    const reserve = method === "mcp/reload" ? 42 * 1024 : 4 * 1024;
    if (mutation && mcpFrameBytes(id, " ".repeat(reserve)) > contract.MCP_RESULT_BYTES) {
      this.#fail(
        id,
        -32602,
        "MCP request ID leaves no confirmed response budget; use a shorter request ID",
      );
      return true;
    }
    const query = new McpQueries(manager);
    let operation: () => Promise<void>;
    let minimum: unknown;
    const viewHash = "0".repeat(64),
      identity = { status: "stale", notification: "ended", operation: 0 };
    if (method === "mcp/list") {
      const p = contract.mcpListParamsSchema.safeParse(params);
      if (!p.success) {
        this.#fail(id, -32602, "Invalid params");
        return true;
      }
      operation = async () =>
        this.#respond(id, contract.mcpListResponseSchema.parse(query.list(id, p.data)));
      minimum = { data: [], viewHash, total: 0 };
    } else if (method === "mcp/tools") {
      const p = contract.mcpToolsParamsSchema.safeParse(params);
      if (!p.success) {
        this.#fail(id, -32602, "Invalid params");
        return true;
      }
      operation = async () =>
        this.#respond(id, contract.mcpToolsResponseSchema.parse(query.tools(id, p.data)));
      minimum = { data: [], viewHash, total: 0, serverId: p.data.serverId, identity };
    } else if (method === "mcp/show") {
      const p = contract.mcpShowParamsSchema.safeParse(params);
      if (!p.success) {
        this.#fail(id, -32602, "Invalid params");
        return true;
      }
      operation = async () =>
        this.#respond(id, contract.mcpShowResponseSchema.parse(query.show(id, p.data)));
      minimum = {
        serverId: p.data.serverId,
        identity,
        viewHash,
        offset: 0,
        totalBytes: 1,
        encoding: "base64_utf8_json",
        data: "MA==",
      };
    } else if (method === "mcp/tool") {
      const p = contract.mcpToolParamsSchema.safeParse(params);
      if (!p.success) {
        this.#fail(id, -32602, "Invalid params");
        return true;
      }
      operation = async () =>
        this.#respond(id, contract.mcpToolResponseSchema.parse(query.tool(id, p.data)));
      minimum = {
        serverId: p.data.serverId,
        toolId: p.data.toolId,
        identity,
        viewHash,
        offset: 0,
        totalBytes: 1,
        encoding: "base64_utf8_json",
        data: "MA==",
      };
    } else if (method === "mcp/reload") {
      if (!contract.mcpReloadParamsSchema.safeParse(params).success) {
        this.#fail(id, -32602, "Invalid params");
        return true;
      }
      operation = async () => {
        const result = await manager.reloadConfiguration();
        this.#respond(
          id,
          contract.mcpReloadResponseSchema.parse({
            ...result,
            servers: result.servers.map((row) => mcpServerSummary(row, true)),
          }),
        );
      };
    } else {
      const p = contract.mcpEnableParamsSchema.safeParse(params);
      if (!p.success) {
        this.#fail(id, -32602, "Invalid params");
        return true;
      }
      const action = method.slice(4) as "enable" | "disable" | "refresh" | "reconnect";
      operation = async () => {
        const result = await manager.manageServer(p.data.serverId, action);
        this.#respond(
          id,
          contract.mcpOperationResponseSchema.parse({
            ...result,
            server: mcpServerSummary(result.server, true),
          }),
        );
      };
    }
    if (!mutation && mcpFrameBytes(id, minimum) > contract.MCP_RESULT_BYTES) {
      this.#fail(
        id,
        -32602,
        "MCP request ID leaves no confirmed response budget; use a shorter request ID",
      );
      return true;
    }
    this.deps.run(operation, (error) => this.#failure(id, error));
    return true;
  }
}
