import { connectMcpClient } from "@codant/api/mcp-ipc";
import type { McpClient } from "@codant/api/mcp-client";

const HELP = `codant mcp — 当前 daemon 的 MCP 管理

  codant mcp [list] [--json]              查看全部服务器
  codant mcp show <serverId> [--json]     查看完整安全服务器详情
  codant mcp tools <serverId> [--json]    查看全部工具摘要
  codant mcp tool <serverId> <toolId> [--json]  查看完整安全工具定义
  codant mcp enable <serverId>            启用服务器
  codant mcp disable <serverId>           停用服务器
  codant mcp refresh <serverId>           刷新完整目录
  codant mcp reconnect <serverId>         重新连接服务器
  codant mcp reload                      重载可信用户配置
  codant mcp help                        查看帮助（无需连接）

serverId 取自 list，toolId 取自 tools。长名称摘要会标明省略，show/tool
取得完整安全内容；敏感值脱敏。输出为完整 JSON，可直接用于脚本。
操作共享当前 daemon；启停仅在当前 daemon 生效，不写入配置文件。
reload 采纳用户配置并保留运行时启停覆盖，重启回配置基线。
需先运行 codant serve；完整管理要求协议0.8。派发后结果未确认时，
先用 show/list 查看现场，再决定操作，不自动重复执行。
`;

const actions = ["enable", "disable", "refresh", "reconnect"] as const;
type Action = (typeof actions)[number];
type Command =
  | { kind: "help" | "list" | "reload" }
  | { kind: "show" | "tools" | Action; serverId: string }
  | { kind: "tool"; serverId: string; toolId: string };

function parse(args: readonly string[]): Command {
  if (args.length > 4) throw new Error("MCP 参数无效。\n" + HELP);
  const rest = args.filter((value) => value !== "--json");
  if (args.length - rest.length > 1) throw new Error("--json 不能重复。\n" + HELP);
  const command = rest[0] ?? "list";
  if (["help", "--help", "-h"].includes(command) && rest.length === 1) return { kind: "help" };
  if (command === "list" && rest.length <= 1) return { kind: "list" };
  if (command === "reload" && rest.length === 1) return { kind: "reload" };
  const serverId = rest[1],
    toolId = rest[2];
  const validId = (value: string | undefined): value is string =>
    value !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (!validId(serverId)) throw new Error("请使用 list 返回的 serverId。\n" + HELP);
  if (command === "tool" && rest.length === 3 && validId(toolId))
    return { kind: "tool", serverId, toolId };
  if (rest.length === 2) {
    if (command === "show" || command === "tools") return { kind: command, serverId };
    if (actions.includes(command as Action)) return { kind: command as Action, serverId };
  }
  throw new Error("MCP 命令或参数无效。\n" + HELP);
}

async function invoke(
  client: McpClient,
  command: Exclude<Command, { kind: "help" }>,
): Promise<unknown> {
  switch (command.kind) {
    case "list":
      return client.listAll();
    case "show":
      return client.show(command.serverId);
    case "tools":
      return client.allTools(command.serverId);
    case "tool":
      return client.tool(command.serverId, command.toolId);
    case "reload":
      return client.reload();
    case "enable":
    case "disable":
    case "refresh":
    case "reconnect":
      return client[command.kind](command.serverId);
    default:
      throw new Error("MCP 请求无效，未发送");
  }
}

/** Parse offline; all business work is an API call to the current daemon. */
export async function runMcpCommand(args: readonly string[]): Promise<number> {
  const command = parse(args);
  if (command.kind === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  const connection = await connectMcpClient();
  try {
    const result = await invoke(connection.client, command);
    // JSON escaping also keeps terminal control characters out of direct display.
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return typeof result === "object" && result !== null && "ok" in result && result.ok === false
      ? 1
      : 0;
  } finally {
    // Closing this client never cancels already accepted daemon management.
    connection.close();
  }
}
