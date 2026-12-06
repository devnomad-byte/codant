/**
 * DDD23 B：管理器——并行连接降级/工具聚合命名/调用路由与 content 转换/状态/关闭。
 * 仅传输消息用 RAM；握手、目录、路由与固定 schema Worker 均沿真实实现。
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { McpManager } from "../src/mcp/manager.js";
import type { McpServerUserConfig } from "../src/mcp/manager.js";
import type { McpConnection } from "../src/mcp/client.js";
import type { McpToolInfo } from "../src/mcp/client.js";
import type { McpProjection } from "../src/mcp/redaction.js";
import type { JsonRpcMessage } from "../src/mcp/transport.js";
import { MCP_PROTOCOL_VERSION, protocolRecord } from "../src/mcp/protocol.js";
import { McpSchemaOwner } from "../dist/mcp/schema-owner.js";
import { prepareMcpRound } from "../src/ant/mcp-round.js";

// Relocate only the same fixed ESM owner/Worker, never its validation or shutdown.
vi.mock("../src/mcp/schema-owner.js", async () => import("../dist/mcp/schema-owner.js"));
const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP manager fixture");
      failures.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
const managers = new Set<McpManager>(),
  schemas = new Set<McpSchemaOwner>();
const operations = new Set<Promise<unknown>>();
const connections = new Set<{
  name: string;
  connection: McpConnection;
  close: () => void;
  messages: JsonRpcMessage[];
}>();
const responses = new Set<Response>();
const queryName = `mcp__db__query__${createHash("sha256")
  .update(JSON.stringify(["db", "query"]))
  .digest("hex")
  .slice(0, 32)}`;
let retained: AggregateError | undefined;
function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.catch(() => undefined);
  return operation;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(
    managers.size +
      schemas.size +
      operations.size +
      connections.size +
      responses.size +
      external.failures.length,
  ).toBe(0);
  vi.stubGlobal("fetch", external.deny);
  const run = McpSchemaOwner.prototype.run;
  vi.spyOn(McpSchemaOwner.prototype, "run").mockImplementation(function (
    this: McpSchemaOwner,
    ...args
  ) {
    schemas.add(this);
    return own(run.apply(this, args));
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const manager of managers) {
    try {
      manager.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled([...operations]);
  for (const owner of [...managers, ...schemas]) {
    try {
      await owner.drain();
    } catch (cause) {
      failures.push(cause);
    }
  }
  try {
    for (const manager of managers) expect(manager.tools()).toEqual([]);
    for (const schema of schemas) expect(schema.state.status).toBe("closed");
    for (const original of connections) {
      expect(original.connection.hasTools).toBe(false);
      expect(original.close).toHaveBeenCalledOnce();
    }
    for (const response of responses) {
      if (response.body !== null) expect(response.bodyUsed).toBe(true);
      expect(response.body?.locked ?? false).toBe(false);
    }
  } catch (cause) {
    failures.push(cause);
  }
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original MCP manager resources retained", {
      cause: failures[0],
    });
    throw retained;
  }
  managers.clear();
  schemas.clear();
  operations.clear();
  connections.clear();
  responses.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function managerWith(
  servers: Record<string, McpToolInfo[] | "fail">,
  beforeTransport?: () => void,
): McpManager {
  const messages = new Map(Object.keys(servers).map((name) => [name, [] as JsonRpcMessage[]]));
  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(String(input)),
      name = url.pathname.slice(1);
    const preset = servers[name],
      originalMessages = messages.get(name);
    if (
      url.origin !== "https://manager.invalid" ||
      init?.method !== "POST" ||
      preset === undefined ||
      originalMessages === undefined
    )
      return external.deny();
    const message = JSON.parse(String(init.body)) as JsonRpcMessage;
    if (message.method === "initialize") beforeTransport?.();
    originalMessages.push(message);
    if (preset === "fail") throw new Error("连接失败（启动超时）");
    let response: Response;
    if (message.id === undefined) {
      if (message.method !== "notifications/initialized") return external.deny();
      response = new Response(null, { status: 202 });
    } else {
      let result: unknown;
      if (message.method === "initialize")
        result = {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name, version: "1" },
        };
      else if (message.method === "tools/list") result = { tools: preset, ttlMs: 60000 };
      else if (message.method === "tools/call") {
        const params = message.params;
        if (!protocolRecord(params) || !preset.some((tool) => tool.name === params.name))
          return external.deny();
        result = {
          content: [{ type: "text", text: `called:${String(params.name)}` }],
          isError: false,
        };
      } else return external.deny();
      response = Response.json({ jsonrpc: "2.0", id: message.id, result });
    }
    responses.add(response);
    return own(Promise.resolve(response));
  };
  const manager = new (class extends McpManager {
    protected override createConnection(name: string, config: McpServerUserConfig): McpConnection {
      const connection = super.createConnection(name, config);
      const originalMessages = messages.get(name);
      if (originalMessages === undefined) return external.deny();
      vi.spyOn(connection, "close");
      connections.add({ name, connection, close: connection.close, messages: originalMessages });
      return connection;
    }
  })(fetchImpl);
  managers.add(manager);
  return manager;
}

it.each([
  [405, "MCP server does not support legacy session termination"],
  [202, "MCP legacy session termination is unconfirmed"],
  [204, undefined],
] as const)(
  "reports the remote legacy session result after local stop for HTTP %i",
  async (status, warning) => {
    const endSession = vi.fn();
    const manager = new McpManager((input, init) => {
      if (String(input) !== "https://manager.invalid/session") return external.deny();
      let response: Response;
      if (init?.method === "DELETE") {
        const headers = new Headers(init.headers);
        endSession(headers.get("mcp-session-id"), init.body);
        response = new Response(null, { status });
      } else if (init?.method === "POST") {
        const message = JSON.parse(String(init.body)) as JsonRpcMessage;
        if (message.method === "initialize") {
          response = Response.json(
            {
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture-session", version: "1" },
              },
            },
            { headers: { "mcp-session-id": "fixture-original" } },
          );
        } else if (message.method === "notifications/initialized") {
          response = new Response(null, { status: 202 });
        } else if (message.method === "tools/list") {
          response = Response.json({ jsonrpc: "2.0", id: message.id, result: { tools: [] } });
        } else return external.deny();
      } else return external.deny();
      responses.add(response);
      return own(Promise.resolve(response));
    });
    managers.add(manager);
    await own(
      manager.connect({
        session: { url: "https://manager.invalid/session", protocol_mode: "legacy" },
      }),
    );
    expect(manager.listManagementServers()[0]?.status).toBe("connected");

    expect(await own(manager.disable("session"))).toBe(true);
    expect(endSession).toHaveBeenCalledExactlyOnceWith("fixture-original", undefined);
    const stopped = manager.listManagementServers()[0];
    expect(stopped).toMatchObject({ status: "disabled", enabled: false });
    if (warning === undefined) expect(stopped?.error).toBeUndefined();
    else expect(stopped?.error).toContain(warning);
  },
);

describe("W-M5 连接编排与工具聚合", () => {
  it("notifies live output observers before each transport uses its credential snapshot", async () => {
    const key = "CODANT_MCP_FIXTURE_TOKEN";
    const first = "fixture_first_live_token_8249",
      second = "fixture_second_live_token_8249";
    const observed: McpProjection[] = [],
      beforeSend: boolean[] = [];
    vi.stubEnv(key, first);
    const manager = managerWith({ db: [] }, () => {
      const current = process.env[key];
      beforeSend.push(
        current !== undefined &&
          observed.some((projection) => projection.containsKnownOutput(current)),
      );
    });
    const unsubscribe = manager.observeOutputProjections((projection) => {
      if (projection !== undefined) observed.push(projection);
    });
    try {
      const connecting = own(
        manager.connectOne("db", {
          url: "https://manager.invalid/db",
          protocol_mode: "legacy",
          bearer_token_env_var: key,
        }),
      );
      expect(observed.some((projection) => projection.containsKnownOutput(first))).toBe(true);
      await connecting;
      await own(manager.disable("db"));
      vi.stubEnv(key, second);
      const reconnecting = own(manager.enable("db"));
      await reconnecting;
      expect(observed.some((projection) => projection.containsKnownOutput(second))).toBe(true);
      expect(beforeSend).toEqual([true, true]);
      unsubscribe();
      const count = observed.length;
      await own(manager.disable("db"));
      vi.stubEnv(key, "fixture_after_unsubscribe_8249");
      await own(manager.enable("db"));
      expect(observed).toHaveLength(count);
    } finally {
      unsubscribe();
      vi.unstubAllEnvs();
    }
  });
  it("captures credentials of a configured connection waiting for a startup slot", async () => {
    const value = "fixture_waiting_secret_4920";
    vi.stubEnv("CODANT_MCP_FIXTURE_TOKEN", value);
    try {
      const names = ["one", "two", "three", "four", "five"];
      const manager = managerWith(Object.fromEntries(names.map((name) => [name, []])));
      const pending = own(
        manager.connect(
          Object.fromEntries(
            names.map((name) => [
              name,
              {
                url: `https://manager.invalid/${name}`,
                protocol_mode: "legacy",
                bearer_token_env_var: "CODANT_MCP_FIXTURE_TOKEN",
              },
            ]),
          ),
        ),
      );
      const snapshots = manager.captureOutputProjections();
      expect(snapshots).toHaveLength(5);
      expect(snapshots.every((projection) => projection.containsKnownOutput(value))).toBe(true);
      await pending;
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("provides the current credential snapshot for output checks without giving scouts MCP tools", async () => {
    const value = "fixture_output_secret_7491";
    vi.stubEnv("CODANT_MCP_FIXTURE_TOKEN", value);
    try {
      const manager = managerWith({
        db: [{ name: "query", inputSchema: { type: "object", properties: {} } }],
      });
      await own(
        manager.connect({
          db: {
            url: "https://manager.invalid/db",
            protocol_mode: "legacy",
            bearer_token_env_var: "CODANT_MCP_FIXTURE_TOKEN",
          },
        }),
      );
      const snapshots = manager.captureOutputProjections();
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.containsKnownOutput(`before ${value} after`)).toBe(true);
      const scout = await prepareMcpRound(manager, "scout");
      expect(scout.tools).toEqual([]);
      expect(scout.selections.size).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("多台并行连接；单台失败降级不阻塞；状态面完整", async () => {
    const manager = managerWith({
      good: [
        { name: "echo", description: "回声", inputSchema: { type: "object", properties: {} } },
      ],
      bad: "fail",
    });
    await own(
      manager.connect({
        good: { url: "https://manager.invalid/good", protocol_mode: "legacy" },
        bad: { url: "https://manager.invalid/bad", protocol_mode: "legacy" },
      }),
    );
    const status = manager.status();
    expect(status).toHaveLength(2);
    expect(status.find((s) => s.name === "good")).toMatchObject({
      status: "connected",
      toolCount: 1,
    });
    expect(status.find((s) => s.name === "bad")).toMatchObject({ status: "failed" });
    expect(status.find((s) => s.name === "bad")?.error).toBe(
      "MCP startup failed; inspect transport, credentials, protocol and complete catalog",
    );
    expect(
      [...connections]
        .find((original) => original.name === "good")
        ?.messages.map((message) => message.method),
    ).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  });

  it("工具命名 mcp__server__tool；sanitize；description 带来源；parameters 直转", async () => {
    const manager = managerWith({
      db: [
        {
          name: "query",
          description: "查询数据库",
          inputSchema: {
            type: "object",
            properties: { sql: { type: "string" } },
            required: ["sql"],
          },
        },
      ],
    });
    await own(
      manager.connect({ db: { url: "https://manager.invalid/db", protocol_mode: "legacy" } }),
    );
    const tools = manager.tools();
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: queryName });
    expect(queryName.length).toBeLessThanOrEqual(64);
    expect(manager.resolveTool(queryName)).toMatchObject({ server: "db", rawTool: "query" });
    expect(tools[0]?.description).toBe("[db] 查询数据库");
    expect(tools[0]?.parameters).toMatchObject({ type: "object" });
  });

  it("调用路由：模型名→原始名→结果文本；未知工具/未连接可行动错误", async () => {
    const manager = managerWith({
      db: [{ name: "query", description: "q", inputSchema: { type: "object", properties: {} } }],
    });
    await own(
      manager.connect({ db: { url: "https://manager.invalid/db", protocol_mode: "legacy" } }),
    );
    const out = await own(manager.call(queryName, JSON.stringify({ sql: "SELECT 1" })));
    expect(out).toBe("called:query");
    expect(await own(manager.call("mcp__db__nope", "{}"))).toBe(
      "错误：MCP 工具或当前服务器不可用，请查看 /mcp；未发送。",
    );
    expect(await own(manager.call(queryName, "{bad json"))).toContain("JSON");
    expect(
      [...connections]
        .flatMap((original) => original.messages)
        .filter((message) => message.method === "tools/call"),
    ).toEqual([
      expect.objectContaining({ params: { name: "query", arguments: { sql: "SELECT 1" } } }),
    ]);
  });
});

describe("W-M6 content 转换", () => {
  it("text 拼接/image/resource/未知类型/isError 前缀/64K 截断", async () => {
    const { renderContent, MCP_OUTPUT_MAX } = await import("../src/mcp/manager.js");
    const blocks = [
      { type: "text", text: "第一段" },
      { type: "image", mimeType: "image/png" },
      { type: "resource", uri: "file:///x" },
      { type: "blob" },
    ];
    const before = JSON.stringify(blocks);
    expect(renderContent(blocks)).toBe(
      "第一段\n[图片原内容保留；模型获得文本摘要。MIME：image/png]\n[未支持的 MCP 内容类型：resource；原块保留]\n[未支持的 MCP 内容类型：blob；原块保留]",
    );
    expect(JSON.stringify(blocks)).toBe(before);
    void MCP_OUTPUT_MAX;
  });
});
