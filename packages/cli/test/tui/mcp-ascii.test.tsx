// Render-only MCP fixture: no daemon, network, model, or filesystem operations.
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import type { McpServerSummary } from "@codant/api/mcp-protocol";
import { McpBrowser, type McpPage } from "../../src/tui/mcp-browser.js";
import { McpDetail } from "../../src/tui/mcp-detail.js";
import type { DaemonMcp } from "../../src/tui/daemon-mcp.js";
import type { ScreenProps } from "../../src/tui/view.js";

const forbidden = async (): Promise<never> => {
  throw new Error("MCP render fixture cannot perform operations");
};
const transport: DaemonMcp = {
  owner: Object.freeze({}),
  availability: "ready",
  isCurrent: () => true,
  list: forbidden,
  listAll: forbidden,
  tools: forbidden,
  allTools: forbidden,
  show: forbidden,
  tool: forbidden,
  enable: forbidden,
  disable: forbidden,
  refresh: forbidden,
  reconnect: forbidden,
  reload: forbidden,
};
const server: McpServerSummary = {
  serverId: "fixture-server",
  name: "用户服务器原名",
  nameTruncated: false,
  transport: "stdio",
  status: "connected",
  enabled: true,
  operation: 1,
  inspectionOnly: false,
};
function page<T>(data: readonly T[]): McpPage<T> {
  return {
    data,
    cursor: undefined,
    previous: [],
    evicted: false,
    nextCursor: undefined,
    total: data.length,
    viewHash: "a".repeat(64),
    selected: 0,
  };
}

it("MCP ASCII panels translate fixed guidance while preserving original content and selection", async () => {
  vi.stubEnv("DEV", "false");
  vi.stubEnv("NO_COLOR", "1");
  try {
    const [{ renderToString }, { computeLayout }, { fitScreenModel, TuiView }] = await Promise.all([
      import("ink"),
      import("../../src/tui/layout.js"),
      import("../../src/tui/view.js"),
    ]);
    const browser = new McpBrowser(transport, () => undefined);
    const render = (ascii: boolean, columns = 120, rows = 40) => {
      const props: ScreenProps = {
        layout: computeLayout({ columns, rows, hasMessages: false }),
        ascii,
        accent: undefined,
        brandFrame: 0,
        cwd: "RAM/workspace",
        version: "fixture",
        probe: { status: "ok" },
        approval: undefined,
        messages: [],
        messageScroll: 0,
        draftLines: [{ text: "" }],
        cursorVisual: { row: 0, column: 0 },
        pasteMode: false,
        mentionPanel: undefined,
        helpOpen: false,
        helpScroll: 0,
        statusOpen: false,
        contextOpen: false,
        contextData: undefined,
        compactCount: 0,
        memoryOpen: false,
        sessionsOpen: false,
        sessionList: [],
        sessionCursor: 0,
        swarm: undefined,
        exitConfirm: false,
        screenReader: false,
        mcpOpen: true,
        mcp: browser,
      };
      const model = fitScreenModel(props);
      return {
        model,
        frame: renderToString(createElement(TuiView, { model, accent: undefined }), { columns }),
      };
    };

    browser.state = { ...browser.state, servers: page([]), stale: false };
    const empty = render(true, 80, 24).frame;
    expect(empty).toContain("MCP servers");
    expect(empty).toContain("No MCP servers configured");
    expect(empty).toMatch(/Esc\s*:\s*back/u);
    expect(empty).not.toMatch(/[\u4e00-\u9fff]/u);
    expect(render(false).frame).toContain("MCP服务器");

    browser.state = { ...browser.state, servers: page([server]), stale: false };
    browser.notice("原读取仍在等待回执，请稍后按r重查");
    const list = render(true);
    expect(list.frame).toContain("The original read is awaiting a receipt");
    expect(list.frame).toContain(server.name);
    expect(list.model.mcpSelection).toMatchObject({
      owner: browser.owner,
      kind: "server",
      serverId: server.serverId,
    });

    const detail = new McpDetail({ description: "模型和用户原文" });
    browser.state = { ...browser.state, layer: "server", server, detail, notice: undefined };
    const detailFrame = render(true).frame;
    expect(detailFrame).toContain("Server details | safe view");
    expect(detailFrame).toContain("模型和用户原文");
    expect(detail.current).toContain("模型和用户原文");

    const menuToken = {};
    browser.state = {
      ...browser.state,
      layer: "servers",
      server: undefined,
      detail: undefined,
      menu: { token: menuToken, owner: browser.owner, serverId: undefined, selected: 4 },
    };
    const menu = render(true);
    expect(menu.frame).toContain("Reload all servers");
    expect(menu.frame).toContain("Reload trusted configuration");
    expect(menu.model.mcpSelection).toMatchObject({
      owner: browser.owner,
      kind: "action",
      action: "reload",
      menuToken,
    });
    const narrowMenu = render(true, 24, 16);
    expect(narrowMenu.frame).toContain("Reload all servers");
    expect(narrowMenu.model.mcpSelection).toMatchObject({
      owner: browser.owner,
      kind: "action",
      action: "reload",
      menuToken,
    });

    const diagnostic =
      "MCP 配置未采纳，旧基线保留；请检查可信用户配置；请使用有效的 HTTP 或 HTTPS 地址，移除地址中的账号、密码、片段和敏感查询参数；凭据使用环境变量引用";
    browser.state = { ...browser.state, menu: undefined, servers: page([]), notice: undefined };
    browser.notice(diagnostic);
    expect(browser.state.reloadConfigNotice).toBe(diagnostic);
    const reload = render(true).frame.replace(/\s+/gu, "");
    expect(reload).toContain("MCPconfigurationwasnotaccepted");
    expect(reload).toContain("referencecredentialsthroughenvironmentvariables");
    expect(browser.state.notice).toBe(diagnostic);
  } finally {
    vi.unstubAllEnvs();
  }
});
