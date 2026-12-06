import type { RefObject } from "react";
import type { Composer } from "./composer.js";
import type { useMcpPanel, McpEntry } from "./mcp-panel.js";
import { MCP_ACTIONS, type McpAction } from "./mcp-actions.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const HELP =
  "MCP完整管理：/mcp [list|show <serverId>|tools <serverId>|tool <serverId> <toolId>|enable|disable|refresh|reconnect <serverId>|reload|help]。↑↓/Enter/Esc导航，t工具，a操作，r只读核实，PgUp/PgDn翻页或详情片段，Home开头；操作命令先开预选菜单，Enter确认。仅当前daemon启停，重启回可信配置基线。";
const ASCII_HELP =
  "MCP management: /mcp [list|show <serverId>|tools <serverId>|tool <serverId> <toolId>|enable|disable|refresh|reconnect <serverId>|reload|help]. Up/Down, Enter and Esc navigate; t tools, a actions, r check, PgUp/PgDn page, Home first. Actions open a menu for confirmation. Changes apply to this daemon; restart restores the trusted configuration baseline.";
export function runMcpCommand(options: {
  text: string;
  panel: ReturnType<typeof useMcpPanel>;
  composerRef: RefObject<Composer>;
  addMessage: (text: string) => void;
  ascii?: boolean;
}): boolean {
  const { text, panel, composerRef, addMessage } = options;
  const help = options.ascii ? ASCII_HELP : HELP;
  if (!/^\s*\/mcp(?=\s|$)/u.test(text)) return false;
  const args = text.trim().split(/\s+/u),
    verb = args[1] ?? "list";
  let entry: McpEntry | undefined;
  if (/[\r\n]/u.test(text)) {
    addMessage(help);
    return true;
  }
  if (verb === "help" && args.length === 2) {
    if (composerRef.current.text === text) composerRef.current.clear();
    addMessage(help);
    return true;
  }
  if (verb === "list" && args.length <= 2) entry = { kind: "list" };
  else if ((verb === "show" || verb === "tools") && args.length === 3 && ID.test(args[2] ?? ""))
    entry = { kind: verb, serverId: args[2]! };
  else if (verb === "tool" && args.length === 4 && ID.test(args[2] ?? "") && ID.test(args[3] ?? ""))
    entry = { kind: "tool", serverId: args[2]!, toolId: args[3]! };
  else if (verb === "reload" && args.length === 2) entry = { kind: "action", action: "reload" };
  else if (
    MCP_ACTIONS.includes(verb as McpAction) &&
    verb !== "reload" &&
    args.length === 3 &&
    ID.test(args[2] ?? "")
  )
    entry = { kind: "action", action: verb as Exclude<McpAction, "reload">, serverId: args[2]! };
  if (!entry) {
    addMessage(help);
    return true;
  }
  if (panel.browser.state.loading || (panel.browser.state.operating && entry.kind === "action")) {
    addMessage(
      options.ascii
        ? "The original MCP read or action is still awaiting a receipt. Draft and attachments are retained; check again later."
        : "原MCP读取或操作仍在等待回执；命令和附件保留，请稍后只读核实",
    );
    return true;
  }
  if (composerRef.current.text === text) composerRef.current.clear();
  panel.openPanel(entry);
  return true;
}
