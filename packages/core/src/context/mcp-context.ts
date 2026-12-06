import { z } from "zod";
import type { NeutralMessage } from "../model/types.js";
import type { McpServerDetails } from "../mcp/manager.js";
import { estimateText } from "./estimate.js";

const state = z.enum([
  "connecting",
  "connected",
  "stale",
  "failed",
  "auth_required",
  "disabled",
  "closing",
  "close_failed",
]);
const context = z.strictObject({
  version: z.literal(1),
  source: z.literal("mcp-runtime"),
  configured: z.int().min(0).max(32),
  availableTools: z.int().min(0).max(32768),
  states: z.array(z.strictObject({ state, count: z.int().min(1).max(32) })).max(8),
  notice: z.literal("仅本轮实际声明工具可调用；失败或失效请查看MCP管理，勿重试已发未知操作。"),
});
export function mcpStateContext(
  servers: readonly McpServerDetails[],
  availableTools: number,
): Extract<NeutralMessage, { role: "system" }> | undefined {
  if (servers.length === 0) return undefined;
  const counts = new Map<McpServerDetails["status"], number>();
  for (const server of servers) counts.set(server.status, (counts.get(server.status) ?? 0) + 1);
  const content = JSON.stringify(
    context.parse({
      version: 1,
      source: "mcp-runtime",
      configured: servers.length,
      availableTools,
      states: [...counts].map(([state, count]) => ({ state, count })),
      notice: "仅本轮实际声明工具可调用；失败或失效请查看MCP管理，勿重试已发未知操作。",
    }),
  );
  if (Buffer.byteLength(content) > 2048 || estimateText(content) > 700)
    throw new Error("MCP model status exceeds context bounds");
  return { role: "system", content };
}
