/** MCP transport ownership contracts and concrete stdio/Streamable HTTP transports. */
import { createHash } from "node:crypto";
export { StdioTransport } from "./stdio-transport.js";
export { HttpTransport } from "./http-transport.js";
export type {
  JsonRpcMessage,
  McpTransport,
  FetchLike,
  McpPreparedCatalog,
  McpCatalogRejection,
  McpNotificationStream,
} from "./contracts.js";

/** 工具名 sanitize（与 codex 同规：非法字符→-；超长截断+短哈希消歧）。 */
export function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 120);
  if (cleaned.length < 120) return cleaned;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${cleaned.slice(0, 110)}-${hash}`;
}
