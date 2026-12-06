import { connectMcpClient } from "@codant/api/mcp-ipc";
import { CAPACITY_HELP, executeCapacityCommand, parseCapacityCommand } from "./capacity-command.js";

export async function runCapacityCommand(args: readonly string[]): Promise<number> {
  const command = parseCapacityCommand(args);
  if (command.action === "help") {
    process.stdout.write(CAPACITY_HELP + "\n");
    return 0;
  }
  if (
    command.action === "probe" &&
    (process.stdin.isTTY !== true || process.stdout.isTTY !== true)
  ) {
    process.stderr.write(
      "恢复探测需要真实交互终端；脚本可查看容量或按原操作ID查回，不能发起探测。\n",
    );
    return 1;
  }
  const connection = await connectMcpClient(undefined, { interactive: command.action === "probe" });
  try {
    return (
      await executeCapacityCommand(command, connection.capacity, (text, kind) => {
        (command.json && kind === "notice" ? process.stderr : process.stdout).write(text + "\n");
      })
    ).code;
  } finally {
    connection.close();
  }
}
