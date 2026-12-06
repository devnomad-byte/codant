export const MCP_ACTIONS = ["enable", "disable", "refresh", "reconnect", "reload"] as const;
export type McpAction = (typeof MCP_ACTIONS)[number];
export const MCP_ACTION_LABELS: Record<McpAction, string> = {
  enable: "启用服务器",
  disable: "停用服务器",
  refresh: "刷新服务器工具目录",
  reconnect: "重新连接服务器",
  reload: "重载可信用户配置（全部服务器）",
};
export interface McpMenu {
  readonly token: object;
  readonly owner: object;
  readonly serverId: string | undefined;
  readonly selected: number;
}
export interface McpVisibleSelection {
  readonly owner: object;
  readonly kind: "server" | "tool" | "action";
  readonly serverId?: string;
  readonly toolId?: string;
  readonly action?: McpAction;
  readonly menuToken?: object;
}
