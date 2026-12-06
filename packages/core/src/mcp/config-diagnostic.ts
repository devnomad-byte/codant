/** Browser-safe, fixed diagnostics; configuration values never enter these strings. */
export const MCP_CONFIG_HINTS = Object.freeze({
  "MCP configuration exceeds its JSON bounds": "MCP 配置超出大小或层级限制；请减少配置项及内容长度",
  "MCP command and URL must be mutually exclusive":
    "command 和 url 必须二选一；stdio 使用 command，HTTP 使用 url",
  "MCP HTTP URL is invalid":
    "请使用有效的 HTTP 或 HTTPS 地址，移除地址中的账号、密码、片段和敏感查询参数；凭据使用环境变量引用",
  "MCP HTTP configuration contains stdio fields":
    "HTTP 配置不能包含 args、env、env_vars 或 cwd；请移除这些 stdio 字段",
  "MCP stdio configuration contains HTTP fields":
    "stdio 配置不能包含 http_headers、env_http_headers 或 bearer_token_env_var；请移除这些 HTTP 字段",
  "MCP environment references must be unique": "env_vars 中的环境变量引用不能重复",
  "MCP environment mapping exceeds 128 entries": "env 与 env_vars 合计不能超过 128 项",
  "MCP literal credential environment values require env_vars references":
    "敏感环境变量请通过 env_vars 引用，不要在 env 中填写凭据",
  "MCP environment reference conflicts with a literal value":
    "同一环境变量不能同时出现在 env 和 env_vars 中",
  "MCP header mapping exceeds 128 entries": "每个 HTTP 请求头映射不能超过 128 项",
  "MCP custom header is invalid, reserved or duplicated":
    "请检查请求头名称，避免无效名称、保留名称或重复名称",
  "MCP literal credential header values require environment references":
    "敏感请求头请通过 env_http_headers 引用环境变量；认证令牌使用 bearer_token_env_var",
  "MCP header value is invalid": "请求头值包含不支持的字符或超出长度限制",
  "MCP HTTP headers exceed their original bounds": "HTTP 请求头数量或总大小超出限制；请减少请求头",
  "MCP credential argv flags require the server's environment credential interface":
    "请移除命令参数中的凭据标志，改用服务器支持的环境变量传递凭据",
} as const);

export type McpConfigHintKey = keyof typeof MCP_CONFIG_HINTS;

export function isMcpConfigHintKey(value: unknown): value is McpConfigHintKey {
  return typeof value === "string" && Object.hasOwn(MCP_CONFIG_HINTS, value);
}

export const MCP_RELOAD_CONFIG_NOTICE = "MCP 配置未采纳，旧基线保留；请检查可信用户配置";

/** The only user-visible reload messages are built from the fixed local table. */
export function mcpReloadConfigNotice(key?: unknown): string {
  return isMcpConfigHintKey(key)
    ? `${MCP_RELOAD_CONFIG_NOTICE}；${MCP_CONFIG_HINTS[key]}`
    : MCP_RELOAD_CONFIG_NOTICE;
}

export function isMcpReloadConfigNotice(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === MCP_RELOAD_CONFIG_NOTICE ||
      Object.values(MCP_CONFIG_HINTS).some(
        (hint) => value === `${MCP_RELOAD_CONFIG_NOTICE}；${hint}`,
      ))
  );
}
