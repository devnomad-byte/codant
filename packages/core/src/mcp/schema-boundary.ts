/** JSON-only boundary; Ajv and native regular expressions never run on the caller thread. */
import { assertBoundedJson, protocolRecord } from "./protocol.js";

export const MCP_SCHEMA_BYTES = 64 * 1024;
export const MCP_SCHEMA_DATA_BYTES = 256 * 1024;
export const MCP_SCHEMA_JOB_MS = 2000;
export interface McpSchemaDefinition {
  readonly name: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
}
export interface McpSchemaDecision {
  readonly name: string;
  readonly accepted: boolean;
  readonly reason?: string;
}
export type McpSchemaTask =
  | {
      readonly kind: "prepare";
      readonly scope: string;
      readonly tools: readonly McpSchemaDefinition[];
    }
  | {
      readonly kind: "validate";
      readonly scope: string;
      readonly schema: Record<string, unknown>;
      readonly value: unknown;
    };
export type McpSchemaReply =
  | { readonly kind: "prepare"; readonly decisions: readonly McpSchemaDecision[] }
  | { readonly kind: "validate"; readonly valid: boolean; readonly reason?: string };

export function assertMcpSchema(schema: unknown): asserts schema is Record<string, unknown> {
  if (!protocolRecord(schema)) throw new Error("MCP schema must be an object");
  assertBoundedJson(schema, MCP_SCHEMA_BYTES, 32, 4096);
}
export function assertMcpSchemaTask(task: McpSchemaTask): void {
  if (typeof task.scope !== "string" || task.scope.length > 512)
    throw new Error("MCP schema identity exceeds limit");
  if (task.kind === "prepare") {
    if (!Array.isArray(task.tools) || task.tools.length > 1024)
      throw new Error("MCP schema catalog exceeds 1024 tools");
    for (const tool of task.tools) {
      if (typeof tool.name !== "string" || !tool.name)
        throw new Error("MCP schema tool identity is invalid");
      assertMcpSchema(tool.inputSchema);
      if (tool.outputSchema !== undefined) assertMcpSchema(tool.outputSchema);
    }
    assertBoundedJson(task.tools, 4 * 1024 * 1024, 36, 65_536);
    // The original declarations remain capped at 4 MiB; bounded scope/kind are a job envelope.
    assertBoundedJson(task, 4 * 1024 * 1024 + 1024, 36, 65_536);
  } else if (task.kind === "validate") {
    assertMcpSchema(task.schema);
    assertBoundedJson(task.value, MCP_SCHEMA_DATA_BYTES, 32, 16_384);
    assertBoundedJson(task, 512 * 1024, 36, 24_576);
  } else throw new Error("MCP schema job kind is invalid");
}
export function assertMcpSchemaReply(
  reply: unknown,
  task: McpSchemaTask,
): asserts reply is McpSchemaReply {
  // Complete names already fit the 4 MiB catalog; 1024 bounded diagnostics add <=512 KiB.
  assertBoundedJson(reply, 5 * 1024 * 1024, 8, 8192);
  if (!protocolRecord(reply) || reply.kind !== task.kind)
    throw new Error("MCP schema worker reply kind is invalid");
  if (task.kind === "prepare") {
    if (!Array.isArray(reply.decisions) || reply.decisions.length !== task.tools.length)
      throw new Error("MCP schema worker catalog reply is incomplete");
    for (let i = 0; i < task.tools.length; i++) {
      const decision: unknown = reply.decisions[i];
      if (
        !protocolRecord(decision) ||
        decision.name !== task.tools[i]!.name ||
        typeof decision.accepted !== "boolean" ||
        (decision.reason !== undefined &&
          (typeof decision.reason !== "string" || decision.reason.length > 512))
      )
        throw new Error("MCP schema worker catalog identity is invalid");
    }
  } else if (
    typeof reply.valid !== "boolean" ||
    (reply.reason !== undefined && (typeof reply.reason !== "string" || reply.reason.length > 512))
  )
    throw new Error("MCP schema worker validation reply is invalid");
}
