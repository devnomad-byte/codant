import { daemonEndpoint } from "@codant/api/client";
import { TuiDaemonClient } from "./tui/connection.js";
import { executeRulesCommand, parseRulesCommand, RULES_HELP } from "./rules-command.js";

export async function runRulesCli(args: readonly string[]): Promise<number> {
  const command = parseRulesCommand(args);
  if (command.kind === "help") {
    process.stdout.write(RULES_HELP + "\n");
    return 0;
  }
  const client = new TuiDaemonClient(daemonEndpoint());
  try {
    await client.connect();
    await client.initialize();
    await client.busSubscribe();
    await executeRulesCommand(command, client.rules, (text) => {
      process.stdout.write(text + "\n");
    });
    return 0;
  } finally {
    client.disconnect();
  }
}
