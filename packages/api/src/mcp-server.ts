/** Dedicated MCP stdio admission and original daemon observation; CLI owns daemon startup. */
import type { Readable, Writable } from "node:stream";
import { protocolRecord } from "@codant/core/mcp/protocol";

import { createMcpSessionTool, mcpSessionDefinition } from "./mcp-session-tool.js";
import type { McpSessionTool } from "./mcp-session-tool.js";
import { createMcpHuntTool, mcpHuntDefinition } from "./mcp-hunt-tool.js";
import { connectMcpDaemon } from "./mcp-daemon-owner.js";
import type { McpDaemonOwner } from "./mcp-daemon-owner.js";
import { runMcpStdio, McpStdioLifecycleError } from "./mcp-stdio.js";
import type { McpRequestContext } from "./mcp-stdio.js";
import type { McpServerRequest } from "./mcp-server-protocol.js";
import { McpUnknownToolError } from "./mcp-server-protocol.js";
import { createMcpExecTool, mcpExecDefinition } from "./mcp-exec-tool.js";
import { createMcpContextTool, mcpContextDefinition } from "./mcp-context-tool.js";
import { createMcpSwarmTool, mcpSwarmDefinition } from "./mcp-swarm-tool.js";
import { execModeSchema } from "./exec-protocol.js";
import type { ExecMode } from "./exec-protocol.js";

interface ToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const TOOLS: readonly ToolDef[] = [
  mcpSessionDefinition,
  mcpHuntDefinition,
  mcpExecDefinition,
  mcpContextDefinition,
  mcpSwarmDefinition,
];

export interface McpServerOptions {
  /** Explicit trusted host policy; tool arguments cannot raise this authority. */
  readonly hostMode?: ExecMode;
  readonly dataDirectory?: string;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly owner?: McpDaemonOwner;
}

/** Business handler is reached only through the original connection's MCP admission owner. */
export async function handleMcpRequest(
  request: McpServerRequest,
  channel: McpDaemonOwner,
  context: McpRequestContext,
  sessionTool: McpSessionTool = createMcpSessionTool(channel),
  huntTool: ReturnType<typeof createMcpHuntTool> = createMcpHuntTool(channel),
  execTool: ReturnType<typeof createMcpExecTool> = createMcpExecTool(channel),
  contextTool: ReturnType<typeof createMcpContextTool> = createMcpContextTool(channel),
  swarmTool: ReturnType<typeof createMcpSwarmTool> = createMcpSwarmTool(channel),
): Promise<Readonly<Record<string, unknown>>> {
  if (request.method === "tools/list") return { tools: TOOLS };
  if (request.method !== "tools/call") throw new Error("MCP method is not a business tool");
  const name = request.params.name;
  const supplied = request.params.arguments;
  if (typeof name !== "string" || !protocolRecord(supplied ?? {}))
    throw new Error("Invalid admitted MCP tool parameters");
  const args = protocolRecord(supplied) ? supplied : {};
  if (name === "codant_session") return sessionTool.handle(args, context);
  if (name === "codant_hunt") return huntTool.handle(args, context);
  if (name === "codant_exec") return execTool.handle(args, context);
  if (name === "codant_context") return contextTool.handle(args, context);
  if (name === "codant_swarm") return swarmTool.handle(args, context);
  throw new McpUnknownToolError();
}

/** CLI ensures the daemon; this API owns only its original client observation and stdio writes. */
export async function runMcpServer(options: McpServerOptions = {}): Promise<void> {
  const hostMode = execModeSchema.parse(options.hostMode ?? "confirm");
  // An initialization failure is propagated unchanged with its exact closeOriginal owner.
  const owner =
    options.owner ??
    (await connectMcpDaemon(
      options.dataDirectory === undefined ? {} : { dataDirectory: options.dataDirectory },
    ));
  const sessionTool = createMcpSessionTool(owner);
  const huntTool = createMcpHuntTool(owner);
  const execTool = createMcpExecTool(owner);
  const contextTool = createMcpContextTool(owner);
  const swarmTool = createMcpSwarmTool(owner);
  try {
    await runMcpStdio({
      input: options.input ?? process.stdin,
      output: options.output ?? process.stdout,
      hostMode,
      detach: () => owner.close(),
      dispatch: (request, context) =>
        handleMcpRequest(
          request,
          owner,
          context,
          sessionTool,
          huntTool,
          execTool,
          contextTool,
          swarmTool,
        ),
    });
  } catch (error) {
    // Runtime has already retained its exact cleanup owners; do not retry their unknown close.
    if (error instanceof McpStdioLifecycleError) throw error;
    try {
      await owner.close();
    } catch (closeError) {
      throw new McpStdioLifecycleError([error, closeError], [() => owner.close()]);
    }
    throw error;
  }
}
