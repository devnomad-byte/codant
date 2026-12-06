// Render-only Ink/ScreenModel and in-memory RPC adapter. No daemon, model, socket or test cleanup.
import { createElement } from "react";
import stringWidth from "string-width";
import { expect, it, vi } from "vitest";
import { McpClientError, McpRpcError } from "@codant/api/mcp-client";
import type { McpServerSummary, McpToolSummary } from "@codant/api/mcp-protocol";
import { createTuiFeatureClients } from "../../src/tui/connection-feature-clients.js";
import { TuiRpcError } from "../../src/tui/connection-frame.js";
import { McpBrowser, mcpFailure, type McpPage } from "../../src/tui/mcp-browser.js";
import { McpDetail } from "../../src/tui/mcp-detail.js";
import type { DaemonMcp } from "../../src/tui/daemon-mcp.js";
import type { ScreenProps } from "../../src/tui/view.js";

const basicNotice = "MCP 配置未采纳，旧基线保留；请检查可信用户配置";
const detailedNotice =
  basicNotice +
  "；请使用有效的 HTTP 或 HTTPS 地址，移除地址中的账号、密码、片段和敏感查询参数；凭据使用环境变量引用";
const forbidden = async (): Promise<never> => {
  throw new Error("This render-only fixture cannot perform MCP operations");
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
  serverId: "170e672b-c90c-4b7b-90ab-07d0dcc409bd",
  name: "本地服务器",
  nameTruncated: false,
  transport: "stdio",
  status: "connected",
  enabled: true,
  operation: 1,
  inspectionOnly: false,
};
const tool: McpToolSummary = {
  serverId: server.serverId,
  toolId: "fixture-tool",
  name: "本地工具",
  nameTruncated: false,
  modelName: "fixture-tool",
  status: "available",
  identity: { connectionId: "fixture", catalogRevision: "a".repeat(64), schemaEpoch: 1 },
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
type Layer = "empty" | "servers" | "tools" | "server" | "tool";
function browserFor(layer: Layer, notice: string): McpBrowser {
  const browser = new McpBrowser(transport, () => undefined);
  browser.state = {
    ...browser.state,
    layer: layer === "empty" ? "servers" : layer,
    servers: page(layer === "empty" ? [] : [server]),
    tools: page([tool]),
    server: layer === "empty" || layer === "servers" ? undefined : server,
    tool: layer === "tool" ? tool : undefined,
    detail:
      layer === "server" || layer === "tool" ? new McpDetail({ name: "完整详情" }) : undefined,
  };
  browser.notice(notice);
  return browser;
}

it("passes only the authenticated reload diagnostic through the TUI feature client", async () => {
  expect(McpRpcError.isReloadConfigNotice(basicNotice)).toBe(true);
  const raw = new TuiRpcError(-32008, basicNotice);
  const calls: string[] = [];
  const connection: Parameters<typeof createTuiFeatureClients>[0] = {
    async call(method) {
      calls.push(method);
      throw raw;
    },
    isCurrent: () => true,
    isNotSent: () => false,
    rpcCode: (error) => (error instanceof TuiRpcError ? error.code : undefined),
    rpcMessage: (error) => (error instanceof TuiRpcError ? error.rawMessage : undefined),
    ready: true,
    instanceId: "fixture",
    capabilities: { supportsMcp: true } as NonNullable<
      Parameters<typeof createTuiFeatureClients>[0]["capabilities"]
    >,
  };
  const capture = async (work: Promise<unknown>): Promise<unknown> => {
    try {
      await work;
      throw new Error("Expected an MCP rejection");
    } catch (error) {
      return error;
    }
  };
  const client = createTuiFeatureClients(connection).mcp;
  const error = await capture(client.reload());
  expect(error).toBeInstanceOf(McpRpcError);
  expect(mcpFailure(error, transport)).toBe(basicNotice);
  const wrongMethod = await capture(client.list());
  expect(mcpFailure(wrongMethod, transport)).toContain("daemon返回MCP管理错误");
  expect(mcpFailure(wrongMethod, transport)).not.toContain(basicNotice);
  const secret = "untrusted-configuration-secret";
  expect(mcpFailure(new McpRpcError(-32008, secret), transport)).not.toContain(secret);
  expect(mcpFailure(new McpRpcError(-32602, basicNotice), transport)).not.toContain(basicNotice);
  expect(mcpFailure(new McpClientError("unknown", new Error(secret)), transport)).toContain(
    "不自动重发",
  );
  expect(calls).toEqual(["mcp/reload", "mcp/list"]);
});

it("renders complete fixed reload guidance across MCP layers and narrow Ink frames", async () => {
  // Ink may enable its development inspector at import time; this fixture never opens a terminal.
  vi.stubEnv("DEV", "false");
  vi.stubEnv("NO_COLOR", "1");
  try {
    const [{ renderToString }, { computeLayout }, { fitScreenModel, TuiView }] = await Promise.all([
      import("ink"),
      import("../../src/tui/layout.js"),
      import("../../src/tui/view.js"),
    ]);
    expect(McpRpcError.isReloadConfigNotice(detailedNotice)).toBe(true);
    const render = (columns: number, rows: number, browser: McpBrowser) => {
      const props: ScreenProps = {
        layout: computeLayout({ columns, rows, hasMessages: false }),
        ascii: false,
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
      expect(model.lines.length).toBeLessThanOrEqual(rows - 1);
      expect(
        model.lines.every(
          (line) => stringWidth(line.map((segment) => segment.text).join("")) < columns,
        ),
      ).toBe(true);
      const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
        columns,
      });
      return { model, frame };
    };
    const basic40 = render(40, 24, browserFor("empty", basicNotice));
    const basic80 = render(80, 24, browserFor("empty", basicNotice));
    expect(basic40.frame).toMatchInlineSnapshot(`
      "MCP服务器
      MCP 配置未采纳，旧基线保留；请检查可信
      用户配置

      > 输入任务草稿或 /help
      Esc返回·a操作·t工具·Enter详情·↑↓选择"
    `);
    expect(basic80.frame).toMatchInlineSnapshot(`
      "MCP服务器
      MCP 配置未采纳，旧基线保留；请检查可信用户配置

      > 输入任务草稿或 /help
      Esc返回 · a操作 · t工具 · Enter详情 · ↑↓选择 · PgUp/PgDn翻页 · r重查 · Home开头"
    `);
    for (const columns of [40, 80]) {
      for (const layer of ["empty", "servers", "tools", "server", "tool"] as const) {
        const { frame, model } = render(columns, 24, browserFor(layer, detailedNotice));
        expect(
          model.lines.map((line) => line.map((segment) => segment.text).join("")).join(""),
        ).toContain(detailedNotice);
        expect(frame.replace(/\s+/gu, "")).toContain(detailedNotice.replace(/\s+/gu, ""));
        expect(frame).not.toContain("codant serve");
        expect(frame).not.toContain("a重载可信配置");
        if (layer !== "empty")
          expect(model.mcpSelection?.kind).toBe(
            layer === "tools" || layer === "tool" ? "tool" : "server",
          );
      }
    }
    const serverFrame = render(40, 24, browserFor("servers", detailedNotice)).frame;
    const serverLines = serverFrame.split("\n");
    const serverIdLine = serverLines.findIndex((line) => line.startsWith("服务器ID: "));
    expect(serverIdLine).toBeGreaterThanOrEqual(0);
    expect(serverLines.slice(serverIdLine, serverIdLine + 2).join("")).toBe(
      `服务器ID: ${server.serverId}`,
    );
    const narrow = render(24, 10, browserFor("server", detailedNotice));
    expect(narrow.frame).toContain("请扩大窗口查看完整建议");
    expect(narrow.frame).not.toContain("codant serve");
    const critical = render(20, 8, browserFor("empty", detailedNotice));
    expect(critical.frame).toContain("窗口过小");
    const ordinary = browserFor("empty", "普通状态提示");
    expect(ordinary.state.reloadConfigNotice).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});
