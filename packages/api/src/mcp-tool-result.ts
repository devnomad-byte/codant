import { MCP_MESSAGE_BYTES } from "@codant/core/mcp/protocol";

/** Preserve complete tool data or explicitly refuse its output budget; never crop product fields. */
export function mcpToolResult(
  value: unknown,
  identity: Readonly<Record<string, string>> = {},
  isError = false,
): Readonly<Record<string, unknown>> {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error("Original tool result is not JSON data");
  const result = { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
  // Reserve the bounded original request ID and complete JSON-RPC/profile wrapper.
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= MCP_MESSAGE_BYTES - 8192) return result;
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          phase: "output",
          outcome: "too_large",
          ...identity,
          reason:
            "Complete result exceeds the MCP frame budget; use the original paged query and cursor",
        }),
      },
    ],
    isError: true,
  };
}
