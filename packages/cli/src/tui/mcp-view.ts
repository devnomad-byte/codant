import type { McpServerSummary } from "@codant/api/mcp-protocol";
import { MCP_ACTIONS, MCP_ACTION_LABELS, type McpVisibleSelection } from "./mcp-actions.js";
import { listLines, listRow } from "./list-view.js";
import { ellipsize, wrapText } from "./screen-text.js";
import type { ScreenModel, ScreenProps } from "./view.js";

const STATUS: Record<McpServerSummary["status"], string> = {
  connecting: "正在连接",
  connected: "可用",
  stale: "目录失效",
  failed: "失败",
  auth_required: "需要认证",
  disabled: "停用",
  closing: "正在关闭",
  close_failed: "关闭未确认",
};
const ASCII_STATUS: Record<McpServerSummary["status"], string> = {
  connecting: "Connecting",
  connected: "Connected",
  stale: "Catalog stale",
  failed: "Failed",
  auth_required: "Authentication required",
  disabled: "Disabled",
  closing: "Closing",
  close_failed: "Close unconfirmed",
};
const ASCII_ACTIONS = {
  enable: "Enable server",
  disable: "Disable server",
  refresh: "Refresh server tools",
  reconnect: "Reconnect server",
  reload: "Reload trusted configuration (all servers)",
} as const;
const ASCII_NOTICES: ReadonlyMap<string, string> = new Map([
  [
    "完整MCP管理需要协议0.8，请升级daemon/client",
    "MCP management needs protocol 0.8. Upgrade daemon and client.",
  ],
  ["daemon未就绪，请连接后重新读取", "Daemon is not ready. Connect and read again."],
  [
    "当前连接或现场已变化，请重新读取；请求尚未发送",
    "Connection or scene changed. Request not sent; read again.",
  ],
  [
    "操作结果未确认；先按r或Home只读核实，不自动重发",
    "Action unconfirmed. Press r or Home to check; do not resend automatically.",
  ],
  [
    "MCP视图或响应已变化；按Home重新取得完整当前视图",
    "MCP view or response changed. Press Home to read the current view.",
  ],
  [
    "daemon返回MCP管理错误；按r核实当前状态、配置和原连接，不自动重发",
    "MCP request failed. Press r to check status, config and connection; no automatic resend.",
  ],
  [
    "MCP安全视图读取失败；按r或Home重新核实",
    "MCP view could not be read. Press r or Home to check.",
  ],
  [
    "连接或现场已变化；原页仅供查看，按Home重读",
    "Connection or scene changed. This page is read-only; press Home to reload.",
  ],
  [
    "原读取仍在等待回执，请稍后按r重查",
    "The original read is awaiting a receipt. Press r later to check.",
  ],
  ["读取当前MCP安全视图…", "Reading the current MCP view..."],
  [
    "此读取开始于原操作未结算时；等待原回执后按r重新核实",
    "This read began before the action settled. Wait for its receipt, then press r.",
  ],
  [
    "当前连接或现场未确认，按r或Home重读",
    "Connection or scene unconfirmed. Press r or Home to reload.",
  ],
  ["较早游标已淘汰；按Home回到开头", "Earlier cursor evicted. Press Home to start over."],
  [
    "保留原工具页与选择；按r核实当前视图",
    "Tool page and selection retained. Press r to check the current view.",
  ],
  [
    "保留原服务器页与选择；按r核实当前视图",
    "Server page and selection retained. Press r to check the current view.",
  ],
  [
    "当前视图或原操作未确认；先按r只读核实，等待原回执",
    "View or action unconfirmed. Press r to check and wait for the original receipt.",
  ],
  [
    "原操作已结算但显示现场已变化；按r只读核实，不自动重发",
    "Action settled after the view changed. Press r to check; no automatic resend.",
  ],
]);
const RELOAD_NOTICE = "MCP 配置未采纳，旧基线保留；请检查可信用户配置";
const ASCII_RELOAD_HINTS: ReadonlyMap<string, string> = new Map([
  [
    "MCP 配置超出大小或层级限制；请减少配置项及内容长度",
    "Configuration exceeds size or nesting limits; reduce entries and their length.",
  ],
  [
    "command 和 url 必须二选一；stdio 使用 command，HTTP 使用 url",
    "Choose exactly one of command or url: command for stdio, url for HTTP.",
  ],
  [
    "请使用有效的 HTTP 或 HTTPS 地址，移除地址中的账号、密码、片段和敏感查询参数；凭据使用环境变量引用",
    "Use a valid HTTP or HTTPS URL without user info, fragment or sensitive query parameters; reference credentials through environment variables.",
  ],
  [
    "HTTP 配置不能包含 args、env、env_vars 或 cwd；请移除这些 stdio 字段",
    "Remove stdio fields args, env, env_vars and cwd from HTTP configuration.",
  ],
  [
    "stdio 配置不能包含 http_headers、env_http_headers 或 bearer_token_env_var；请移除这些 HTTP 字段",
    "Remove HTTP fields http_headers, env_http_headers and bearer_token_env_var from stdio configuration.",
  ],
  ["env_vars 中的环境变量引用不能重复", "Environment references in env_vars must be unique."],
  ["env 与 env_vars 合计不能超过 128 项", "The combined env and env_vars limit is 128 entries."],
  [
    "敏感环境变量请通过 env_vars 引用，不要在 env 中填写凭据",
    "Reference sensitive environment variables with env_vars; do not put credentials in env.",
  ],
  [
    "同一环境变量不能同时出现在 env 和 env_vars 中",
    "An environment variable cannot appear in both env and env_vars.",
  ],
  ["每个 HTTP 请求头映射不能超过 128 项", "Each HTTP header mapping is limited to 128 entries."],
  [
    "请检查请求头名称，避免无效名称、保留名称或重复名称",
    "Check header names for invalid, reserved or duplicate names.",
  ],
  [
    "敏感请求头请通过 env_http_headers 引用环境变量；认证令牌使用 bearer_token_env_var",
    "Reference sensitive headers with env_http_headers; use bearer_token_env_var for bearer tokens.",
  ],
  [
    "请求头值包含不支持的字符或超出长度限制",
    "A header value contains unsupported characters or exceeds its length limit.",
  ],
  [
    "HTTP 请求头数量或总大小超出限制；请减少请求头",
    "HTTP headers exceed count or total size limits; reduce them.",
  ],
  [
    "请移除命令参数中的凭据标志，改用服务器支持的环境变量传递凭据",
    "Remove credential flags from command arguments; use the server's environment credential interface.",
  ],
]);
function noticeText(notice: string, ascii: boolean): string {
  if (!ascii) return notice;
  const known = ASCII_NOTICES.get(notice);
  if (known !== undefined) return known;
  for (const action of MCP_ACTIONS) {
    const label = MCP_ACTION_LABELS[action],
      english = ASCII_ACTIONS[action];
    if (notice === label + "：等待原daemon回执…")
      return english + ": waiting for the original daemon receipt...";
    if (notice === label + "回执已确认；按r核实完整当前视图")
      return english + " confirmed. Press r to check the current view.";
    if (notice === label + "未完成；保留真实状态，按r核实关闭/认证和配置")
      return english + " incomplete. Press r to check status, closure, authentication and config.";
  }
  return notice;
}
function reloadNoticeText(notice: string, ascii: boolean): string {
  if (!ascii) return notice;
  const base =
    "MCP configuration was not accepted; the previous baseline is retained. Check trusted user configuration.";
  if (notice === RELOAD_NOTICE) return base;
  const hint = notice.startsWith(RELOAD_NOTICE + "；")
    ? notice.slice(RELOAD_NOTICE.length + 1)
    : notice;
  const translated = ASCII_RELOAD_HINTS.get(hint);
  if (translated !== undefined) return base + " " + translated;
  // Preserve an unfamiliar authenticated diagnostic without displaying unreadable characters.
  const escaped = JSON.stringify(notice).replace(
    /[^\x20-\x7e]/gu,
    (character) => `\\u{${(character.codePointAt(0) ?? 0xfffd).toString(16)}}`,
  );
  return base + " Original diagnostic (escaped): " + escaped;
}
function counts(row: McpServerSummary, ascii: boolean): string {
  const current = row.counts?.available;
  const last = row.lastSuccessfulCounts?.available;
  return ascii
    ? "Available " +
        (current ?? "unknown") +
        (last === undefined ? "" : " | Last successful " + last)
    : "可用" + (current ?? "未知") + (last === undefined ? "" : " · 最后成功" + last);
}
export function mcpOverlay(
  props: ScreenProps,
  build: (
    content: (width: number, budget: number) => readonly string[],
    footer: string,
  ) => ScreenModel,
): ScreenModel {
  const ascii = props.ascii;
  const label = (plain: string, rich: string): string => (ascii ? plain : rich);
  const separator = label(" | ", " · ");
  const ellipsis = ascii ? "~" : "…";
  const cut = (text: string, width: number): string => ellipsize(text, width, ellipsis);
  const browser = props.mcp;
  if (!browser)
    return build(
      () => [label("MCP management is not ready", "MCP管理尚未就绪")],
      label("Esc back", "Esc返回"),
    );
  const state = browser.state,
    owner = browser.owner;
  let selection: McpVisibleSelection | undefined, viewport: ScreenModel["mcpViewport"];
  let actionsVisible = false;
  const detail = state.layer === "server" || state.layer === "tool";
  const footer = state.menu
    ? label(
        "Enter: confirm · Esc: back · Up/Down: select · r: check",
        "Enter确认 · Esc返回 · ↑↓选择 · r只读核实",
      )
    : detail
      ? label(
          "Esc: back · t: tools · a: actions · Up/Down: scroll · PgUp/PgDn: fragment · r: check · Home: start",
          "Esc返回 · t工具 · a操作 · ↑↓滚动 · PgUp/PgDn换片 · r重查 · Home开头",
        )
      : label(
          "Esc: back · a: actions · t: tools · Enter: details · Up/Down: select · PgUp/PgDn: page · r: check · Home: start",
          "Esc返回 · a操作 · t工具 · Enter详情 · ↑↓选择 · PgUp/PgDn翻页 · r重查 · Home开头",
        );
  const model = build((width, budget) => {
    const currentNotice = state.operating ? "原操作等待回执，不重复发送…" : state.notice;
    const reloadNotice =
      currentNotice !== undefined && currentNotice === state.reloadConfigNotice
        ? currentNotice
        : undefined;
    const notice =
      reloadNotice === undefined && currentNotice !== undefined
        ? state.operating
          ? label("Waiting for the original action receipt; do not resend...", currentNotice)
          : noticeText(currentNotice, ascii)
        : undefined;
    const reloadLines =
      reloadNotice === undefined ? [] : wrapText(reloadNoticeText(reloadNotice, ascii), width);
    if (reloadLines.length >= budget) {
      return [
        ...reloadLines.slice(0, Math.max(0, budget - 1)),
        cut(label("Widen window to read full guidance", "请扩大窗口查看完整建议"), width),
      ];
    }
    const contentBudget = budget - reloadLines.length;
    const withReloadNotice = (lines: readonly string[]): readonly string[] =>
      reloadLines.length === 0
        ? lines
        : lines.length === 0
          ? reloadLines
          : [...lines.slice(0, 1), ...reloadLines, ...lines.slice(1)];
    const receipt = state.receipt;
    const receiptLine = receipt
      ? ("baselineAccepted" in receipt
          ? label("Configuration baseline: ", "配置基线：") +
            (receipt.baselineAccepted
              ? label("accepted", "已采纳")
              : label("not accepted", "未采纳"))
          : ascii
            ? ASCII_ACTIONS[receipt.action]
            : MCP_ACTION_LABELS[receipt.action]) +
        separator +
        (receipt.ok ? label("confirmed", "已确认") : label("incomplete", "未完成")) +
        separator +
        receipt.scope
      : undefined;
    if (state.menu) {
      const menu = state.menu;
      const global = MCP_ACTIONS[menu.selected] === "reload";
      const server = browser.selectedServer;
      const target = global
        ? [label("Reload all servers", "重载目标：全部可信服务器")]
        : [
            cut(
              label("Target: ", "目标：") +
                (server?.name ?? label("no server selected", "未选择服务器")),
              width,
            ),
            ...(menu.serverId
              ? wrapText(label("Server ID: ", "服务器ID: ") + menu.serverId, width)
              : []),
          ];
      const targetLines = target.slice(0, Math.max(0, contentBudget - 2));
      const menuBudget = Math.max(0, contentBudget - targetLines.length);
      const result = listLines({
        items: MCP_ACTIONS.map((action) => ({ id: action })),
        cursor: menu.selected,
        width,
        budget: menuBudget,
        heading: label("MCP actions | current daemon", "MCP操作 · 当前daemon"),
        empty: "",
        ascii,
        status:
          menuBudget > 2
            ? {
                phase: "ready",
                notice:
                  notice ??
                  label(
                    "Changes do not edit config; reload retains runtime overrides",
                    "启停不写配置；reload保运行时覆盖",
                  ),
              }
            : undefined,
        row: (index, selected) => {
          const action = MCP_ACTIONS[index]!;
          return listRow(
            selected ? label("> ", "▶ ") : "  ",
            ascii ? ASCII_ACTIONS[action] : MCP_ACTION_LABELS[action],
            menu.serverId || action === "reload"
              ? ""
              : label("[No server selected] ", "[未选择服务器] "),
            "",
            width,
            ellipsis,
          );
        },
      });
      const action = result.selection && MCP_ACTIONS[menu.selected];
      if (action && targetLines.length === target.length && (menu.serverId || action === "reload"))
        selection = {
          owner,
          kind: "action",
          action,
          menuToken: menu.token,
          ...(menu.serverId ? { serverId: menu.serverId } : {}),
        };
      return withReloadNotice([...targetLines, ...result.lines]);
    }
    if (detail && state.detail) {
      const value = state.detail,
        server = state.server,
        tool = state.tool;
      const heading =
        state.layer === "server"
          ? label("Server details | safe view", "服务器完整详情 · 安全投影")
          : label("Tool details | safe view", "工具完整详情 · 安全投影");
      const headers = [
        heading,
        ascii
          ? `Fragment ${value.fragment + 1}/${value.totalFragments} | PgDn next/PgUp previous`
          : `片${value.fragment + 1}/${value.totalFragments} · PgDn续/PgUp回`,
        ...(notice ? [notice] : []),
        ...(receiptLine ? [receiptLine] : []),
        ...(server
          ? [
              (ascii ? ASCII_STATUS[server.status] : STATUS[server.status]) +
                separator +
                counts(server, ascii) +
                (server.inspectionOnly || state.stale
                  ? label(" | Last content read-only", " · 最后内容仅查看")
                  : ""),
            ]
          : []),
      ];
      const reserved = Math.min(headers.length, Math.max(1, contentBudget - 1));
      const body = wrapText(value.current, width),
        capacity = Math.max(0, contentBudget - reserved);
      const start = Math.min(value.scroll, Math.max(0, body.length - capacity));
      if (capacity > 0) {
        viewport = { total: body.length, capacity };
        if (state.layer === "server" && server)
          selection = { owner, kind: "server", serverId: server.serverId };
        else if (tool)
          selection = { owner, kind: "tool", serverId: tool.serverId, toolId: tool.toolId };
      }
      return withReloadNotice([
        ...headers.slice(0, reserved).map((line) => cut(line, width)),
        ...body.slice(start, start + capacity),
      ]);
    }
    const servers = state.layer === "servers",
      page = servers ? state.servers : state.tools;
    const rows = page.data;
    const heading = servers
      ? label("MCP servers", "MCP服务器")
      : label("Tools | ", "工具目录 · ") +
        (state.server?.name ?? label("unknown server", "未知服务器"));
    const receiptLines = receiptLine ? [cut(receiptLine, width)] : [];
    if (!rows.length) {
      const message =
        reloadNotice !== undefined
          ? undefined
          : (notice ??
            (state.loading
              ? label("Loading...", "读取中…")
              : page.total === undefined
                ? label("No catalog yet; press r to read", "尚未取得目录；按r读取")
                : servers
                  ? label(
                      "No MCP servers configured; press a for actions",
                      "未配置MCP服务器；a重载可信配置",
                    )
                  : label(
                      "Catalog is empty (after filtering/rejection); a manages servers",
                      "目录确为空（包括过滤/拒绝后）；a管理服务器",
                    )));
      actionsVisible = page.total !== undefined && !state.stale && !state.loading;
      return withReloadNotice(
        [...receiptLines, heading, ...(message === undefined ? [] : wrapText(message, width))]
          .slice(0, contentBudget)
          .map((line) => cut(line, width)),
      );
    }
    const selected = rows[page.selected];
    const idLines = selected
      ? wrapText(
          "toolId" in selected
            ? label("Tool ID: ", "工具ID: ") + selected.toolId
            : label("Server ID: ", "服务器ID: ") + selected.serverId,
          width,
        )
      : [];
    const prefix = [...receiptLines, ...idLines].slice(0, Math.max(0, contentBudget - 2));
    const listBudget = Math.max(0, contentBudget - prefix.length);
    const result = listLines({
      items: rows.map((row) => ({ id: "toolId" in row ? row.toolId : row.serverId })),
      cursor: page.selected,
      width,
      budget: listBudget,
      heading:
        heading +
        separator +
        label("total ", "总数") +
        (page.total ?? label("unknown", "未知")) +
        (state.stale ? label(" | read-only", " · 仅查看") : ""),
      empty: "",
      ascii,
      status:
        listBudget > 2
          ? {
              phase: "ready",
              notice:
                notice ??
                (page.nextCursor
                  ? label("PgDn next | r check | Home start", "PgDn下一页 · r核实 · Home开头")
                  : label("Last page | r check", "目录末页 · r核实")),
            }
          : undefined,
      row: (index, selected) => {
        const row = rows[index];
        if (!row) return "";
        const status =
          "toolId" in row ? row.status : ascii ? ASCII_STATUS[row.status] : STATUS[row.status];
        return listRow(
          selected ? label("> ", "▶ ") : "  ",
          row.name + (row.nameTruncated ? label(" (excerpt)", "（摘要）") : ""),
          "[" + status + "] ",
          "toolId" in row ? (row.reason ?? row.description ?? "") : counts(row, ascii),
          width,
          ellipsis,
        );
      },
    });
    const row = result.selection && rows[result.selection.index];
    if (row)
      selection =
        "toolId" in row
          ? { owner, kind: "tool", serverId: row.serverId, toolId: row.toolId }
          : { owner, kind: "server", serverId: row.serverId };
    return reloadLines.length === 0
      ? [...prefix, ...result.lines]
      : [...reloadLines, ...prefix, ...result.lines];
  }, footer);
  return {
    ...model,
    ...(selection ? { mcpSelection: selection } : {}),
    ...(viewport ? { mcpViewport: viewport } : {}),
    ...(actionsVisible ? { mcpActionsVisible: true } : {}),
  };
}
