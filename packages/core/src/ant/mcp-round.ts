import type {
  HostedToolSpec,
  ModelRequest,
  NeutralMessage,
  ToolCallBlock,
  ToolSpec,
} from "../model/types.js";
import type { McpManager, McpToolSelection } from "../mcp/manager.js";
import type { McpProjection } from "../mcp/redaction.js";
import { mcpStateContext } from "../context/mcp-context.js";
import { registerMcpCall, registerUnconfirmedMcpCall } from "./mcp-audit.js";
import type { WorkerCaste } from "./worker-role.js";

export interface McpRoundTools {
  readonly tools: (ToolSpec | HostedToolSpec)[];
  readonly selections: ReadonlyMap<string, McpToolSelection>;
  readonly projections: ReadonlyMap<string, McpProjection>;
  readonly context?: Extract<NeutralMessage, { role: "system" }>;
}
export async function prepareMcpRound(
  manager: McpManager | undefined,
  caste: WorkerCaste,
): Promise<McpRoundTools & { readonly tools: ToolSpec[] }> {
  const selections = new Map<string, McpToolSelection>(),
    projections = new Map<string, McpProjection>();
  if (!manager || caste === "scout") return { tools: [], selections, projections };
  const tools = await manager.prepareTools();
  for (const tool of tools) {
    const selection = manager.resolveTool(tool.name);
    if (!selection) continue;
    const projection = manager.captureToolProjection(selection);
    if (!projection) continue;
    selections.set(tool.name, selection);
    projections.set(tool.name, projection);
  }
  const context = mcpStateContext(manager.listServers(), selections.size);
  return Object.freeze({
    tools: tools.filter((tool) => selections.has(tool.name)),
    selections,
    projections,
    ...(context === undefined ? {} : { context }),
  });
}
/** Actual final request tools are the sole authorization subset of the prepared declaration. */
export function adoptMcpRound(round: McpRoundTools, tools: ModelRequest["tools"]): McpRoundTools {
  const names = new Set(
    (tools ?? []).flatMap((tool) =>
      "name" in tool && typeof tool.name === "string" ? [tool.name] : [],
    ),
  );
  return Object.freeze({
    ...round,
    selections: new Map([...round.selections].filter(([name]) => names.has(name))),
  });
}
export function registerMcpCalls(calls: readonly ToolCallBlock[], round: McpRoundTools): void {
  for (const call of calls) {
    const projection = round.selections.has(call.name)
      ? round.projections.get(call.name)
      : undefined;
    if (projection === undefined) registerUnconfirmedMcpCall(call);
    else registerMcpCall(call, projection);
  }
}
