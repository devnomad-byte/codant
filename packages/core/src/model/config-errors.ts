import type { McpConfigHintKey } from "../mcp/config-diagnostic.js";
import { ConfigError } from "./types.js";

/** Only the schema's fixed top-level MCP reasons acquire this controlled diagnostic key. */
export class McpConfigDiagnosticError extends ConfigError {
  constructor(
    message: string,
    readonly hintKey: McpConfigHintKey,
  ) {
    super(message);
  }
}

/** Startup distinguishes reading the original user configuration from parsing it. */
export class UserConfigReadError extends ConfigError {}
export class UserConfigParseError extends ConfigError {}
