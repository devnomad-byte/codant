// DDD23 S6 ordinary complete safe MCP query data. Pure bounded JSON, no Manager or tool executor substitute.
import nativeAssert from "node:assert/strict";
import { createHash } from "node:crypto";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function installMcpViews(peer, checked, { serverCount = 22, toolCount = 41 } = {}) {
  nativeAssert.equal(typeof checked, "function");
  const assert = Object.fromEntries(
    ["ok", "equal", "match"].map((name) => [
      name,
      (...args) => checked(() => nativeAssert[name](...args)),
    ]),
  );
  assert.ok(Number.isInteger(serverCount) && serverCount >= 0 && serverCount <= 32);
  assert.ok(Number.isInteger(toolCount) && toolCount >= 0 && toolCount <= 80);
  const counts = {
    discovered: toolCount,
    headerRejected: 0,
    schemaRejected: 0,
    filtered: 0,
    nameRejected: 0,
    available: toolCount,
  };
  const identity = {
    connectionId: "connection-ordinary",
    catalogRevision: "a".repeat(64),
    schemaEpoch: 1,
  };
  const viewIdentity = { ...identity, status: "connected", notification: "active", operation: 0 };
  const servers = Array.from({ length: serverCount }, (_, index) => ({
    serverId: "server_" + index,
    name: index === 0 ? "普通服务器\u001b[31m示例" : "普通服务器" + index,
    nameTruncated: false,
    transport: "http",
    status: "connected",
    enabled: true,
    operation: 0,
    inspectionOnly: false,
    counts: { ...counts },
    lastSuccessfulCounts: { ...counts },
    lastCatalog: { ...identity },
  }));
  const tools = Array.from({ length: toolCount }, (_, index) => ({
    serverId: "server_0",
    toolId: "tool_" + index,
    name: "普通工具" + index,
    nameTruncated: false,
    modelName: "mcp__ordinary__tool_" + index,
    status: "available",
    description: "普通无执行样本" + index,
    identity: { ...identity },
    inspectionOnly: false,
  }));
  const completePrefix = '{"complete":"';
  const complete =
    "a".repeat(4095 - completePrefix.length) + "😀" + "b".repeat(9000) + "普通正文尾部";
  const serverView = () => ({
    complete,
    state: servers[0],
    configuration: {
      url: "https://ordinary.invalid/mcp",
      protocol_mode: "modern",
      http_headers: { "X-Public": "普通值" },
    },
    lastCatalog: {
      identity,
      server: {
        name: "ordinary",
        version: "1",
        capabilities: { tools: {} },
        instructions: "普通说明",
      },
    },
    scope: "daemon_runtime",
    restart: "trusted_configuration_baseline",
    projected: true,
    redaction: { values: "masked" },
  });
  const toolView = (toolId) => ({
    complete,
    ...tools.find((row) => row.toolId === toolId),
    definition: {
      name: toolId,
      description: "完整定义后部字段",
      inputSchema: {
        type: "object",
        properties: { ordinary: { type: "string", description: "完整参数说明" } },
      },
      annotations: { readOnlyHint: true },
      _meta: { ordinaryTail: "完整元数据尾部" },
    },
    projected: true,
    redaction: { values: "masked" },
  });
  const offsetOf = (cursor, prefix, maximum) => {
    if (cursor === undefined) return 0;
    assert.match(cursor, new RegExp("^" + prefix + "[0-9]+$"));
    const offset = Number(cursor.slice(prefix.length));
    assert.ok(Number.isSafeInteger(offset) && offset >= 0 && offset <= maximum);
    return offset;
  };
  const page = (rows, params, prefix) => {
    const limit = params.limit ?? 20;
    assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= 100);
    const offset = offsetOf(params.cursor, prefix, rows.length);
    return {
      data: rows.slice(offset, offset + limit),
      total: rows.length,
      viewHash: hash(rows),
      ...(offset + limit < rows.length ? { nextCursor: prefix + (offset + limit) } : {}),
    };
  };
  const segment = (request, value) => {
    const bytes = Buffer.from(JSON.stringify(value), "utf8");
    assert.ok(bytes.length > 0 && bytes.length <= 64 * 1024);
    const prefix = request.method === "mcp/show" ? "server-segment-" : "tool-segment-";
    const offset = offsetOf(request.params.cursor, prefix, bytes.length);
    const end = Math.min(bytes.length, offset + 12 * 1024);
    return {
      serverId: request.params.serverId,
      ...(request.params.toolId ? { toolId: request.params.toolId } : {}),
      identity: { ...viewIdentity },
      viewHash: createHash("sha256").update(bytes).digest("hex"),
      offset,
      totalBytes: bytes.length,
      encoding: "base64_utf8_json",
      data: bytes.subarray(offset, end).toString("base64"),
      ...(end < bytes.length ? { nextCursor: prefix + end } : {}),
    };
  };
  peer.reads((request) => {
    assert.ok(request.params && typeof request.params === "object");
    if (request.method === "mcp/list")
      return { result: page(servers, request.params, "servers-page-") };
    assert.ok(servers.some((row) => row.serverId === request.params.serverId));
    if (request.method === "mcp/tools")
      return {
        result: {
          ...page(
            tools.map((row) => ({ ...row, serverId: request.params.serverId })),
            request.params,
            "tools-page-",
          ),
          serverId: request.params.serverId,
          identity: { ...viewIdentity },
        },
      };
    if (request.method === "mcp/show")
      return {
        result: segment(request, {
          ...serverView(),
          state: servers.find((row) => row.serverId === request.params.serverId),
        }),
      };
    assert.equal(request.method, "mcp/tool");
    assert.ok(tools.some((row) => row.toolId === request.params.toolId));
    return {
      result: segment(request, {
        ...toolView(request.params.toolId),
        serverId: request.params.serverId,
      }),
    };
  });
  return {
    servers,
    tools,
    identity,
    viewIdentity,
    serverView,
    toolView,
    operation(action, serverId = "server_0", extra = {}) {
      assert.ok(["enable", "disable", "refresh", "reconnect"].includes(action));
      const server = servers.find((row) => row.serverId === serverId);
      assert.ok(server);
      return { ok: true, action, scope: "daemon_runtime", server: { ...server }, ...extra };
    },
    reload(extra = {}) {
      return {
        ok: true,
        baselineAccepted: true,
        scope: "daemon_runtime",
        restart: "trusted_configuration_baseline",
        servers: servers.map((row) => ({ ...row })),
        ...extra,
      };
    },
  };
}
