import { connectMcpClient } from "@codant/api/mcp-ipc";
import { networkStatusText } from "./network-status-view.js";

const HELP = `codant network status [--json] — 查看当前daemon完整工具网络状态和规则
codant network help — 查看帮助（无需连接）
需先运行codant serve。旧daemon不支持时请升级并重连。
此命令只读；配置变更需重启daemon，网络full仍受命令审批和文件沙箱约束。
`;

export async function runNetworkCommand(args: readonly string[]): Promise<number> {
  if (args.length === 1 && ["help", "--help", "-h"].includes(args[0] ?? "")) {
    process.stdout.write(HELP);
    return 0;
  }
  const rest = args.filter((value) => value !== "--json");
  if (
    args.length > 2 ||
    args.length - rest.length > 1 ||
    rest.length > 1 ||
    (rest[0] !== undefined && rest[0] !== "status")
  )
    throw new Error("网络状态参数无效。\n" + HELP);
  const connection = await connectMcpClient().catch((cause: unknown) => {
    throw new Error("网络状态连接未确认；请先运行codant serve，再重新读取。", { cause });
  });
  try {
    const result = await connection.network.statusAll();
    process.stdout.write(
      args.includes("--json")
        ? JSON.stringify(result, null, 2) + "\n"
        : networkStatusText(result) + "\n",
    );
    return 0;
  } finally {
    connection.close();
  }
}
