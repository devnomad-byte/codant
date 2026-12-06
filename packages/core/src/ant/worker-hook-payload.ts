import type { PheromoneBus } from "../bus/bus.js";
import type { HookPayload } from "../hooks.js";
import type { TaskToolCapture } from "./tool-step.js";
import type { ToolResult } from "./tools.js";
import { desktopDiagnosticInput, desktopDiagnosticResult, isDesktopTool } from "./desktop-tools.js";

function bounded(value: string, limit: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, "utf8");
  let end = Math.min(bytes.length, limit);
  while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", 0, end), truncated: end < bytes.length };
}

/** Identifiers come from the original bus/host, never the model's tool arguments. */
export function hookExecutionFields(
  bus: PheromoneBus,
  taskId: string,
  agentId: string,
  generation: number,
): Pick<HookPayload, "source_task_id" | "root_task_id" | "agent_id" | "generation"> {
  const task = bus.delegationHistory(taskId).task;
  return { source_task_id: taskId, root_task_id: task.rootTaskId, agent_id: agentId, generation };
}

export function hookToolInput(
  name: string,
  args: string,
  capture?: TaskToolCapture,
): Pick<HookPayload, "tool_input" | "tool_input_truncated"> {
  const actual = isDesktopTool(name)
    ? desktopDiagnosticInput(name, args)
    : name.startsWith("mcp__") && capture?.mcpProjection
      ? JSON.stringify(capture.mcpProjection.json(JSON.parse(args)).value)
      : args;
  const value = bounded(actual, 8192);
  return { tool_input: value.text, tool_input_truncated: value.truncated };
}

export function hookToolResponse(
  result: ToolResult,
  name?: string,
): Pick<HookPayload, "tool_response" | "tool_response_truncated" | "tool_is_error"> {
  const value = bounded(
    name !== undefined && isDesktopTool(name) ? desktopDiagnosticResult(result) : result.output,
    16384,
  );
  return {
    tool_response: value.text,
    tool_response_truncated: value.truncated,
    tool_is_error: result.isError === true,
  };
}
