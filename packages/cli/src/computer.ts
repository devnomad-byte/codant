import { daemonEndpoint } from "@codant/api/client";
import { desktopStatusParamsSchema } from "@codant/api/desktop-protocol";
import { TuiDaemonClient } from "./tui/connection.js";
import { COMPUTER_HELP, computerStatusText, parseComputerCommand } from "./computer-command.js";

/** Allow stays in the same interactive TUI; short-lived connections can only inspect/revoke. */
export async function runComputerCli(
  args: readonly string[],
  version: string,
  interactive: boolean,
): Promise<number> {
  const name = args[0] ?? "help";
  if (name === "allow") {
    const command = parseComputerCommand(args);
    if (command.kind !== "allow") throw new Error("需要明确 allow 选项。");
    if (!interactive)
      throw new Error(
        "computer allow 需要交互终端与原宿主实际确认；请在现代终端运行。非交互输入不会获权。",
      );
    const { runTui } = await import("./tui/session.js");
    return runTui({ animation: true, ascii: false, computerAllow: command }, version);
  }
  if (name === "help" && args.length <= 1) {
    process.stdout.write(
      COMPUTER_HELP.replaceAll("/computer", "codant computer") +
        "\n查询/停止：codant computer status|revoke|stop --session <会话ID> [--json]\nallow 会进入并保持交互会话；退出即撤权。\n",
    );
    return 0;
  }
  if (!["status", "revoke", "stop"].includes(name)) throw new Error("用法：codant computer help");
  let sessionId: string | undefined,
    json = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--session" && sessionId === undefined) sessionId = args[++i];
    else if (args[i] === "--json" && !json) json = true;
    else throw new Error("查询/停止仅接受 --session <会话ID> 与 --json。");
  }
  const params = desktopStatusParamsSchema.parse({ sessionId });
  const client = new TuiDaemonClient(daemonEndpoint());
  try {
    await client.connect();
    await client.initialize();
    await client.busSubscribe();
    const result =
      name === "status"
        ? await client.desktop.status(params)
        : await client.desktop.revoke({ ...params, waitForClose: name === "stop" });
    process.stdout.write((json ? JSON.stringify(result) : computerStatusText(result)) + "\n");
    return name === "stop" && result.accesses.some((entry) => entry.grant.state !== "closed")
      ? 1
      : 0;
  } finally {
    client.disconnect();
  }
}
