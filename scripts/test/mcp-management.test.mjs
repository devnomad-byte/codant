// NEW S5 only. ROOT executes after exact source/helper/vendor freeze and independent safety review.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  withMcpManagementFixture,
  observeMcpManagementOperation as observe,
} from "./fixtures/mcp-management-loader.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const httpConfig = { url: "https://mcp.example.invalid/mcp", protocol_mode: "modern" };
const tool = (name, extra = {}) => ({
  name,
  description: "ordinary declaration",
  inputSchema: { type: "object" },
  ...extra,
});
const completePage = (tools) => ({
  resultType: "complete",
  tools,
  ttlMs: 60_000,
  cacheScope: "private",
});
function modernPlan(tools, extra = []) {
  return {
    kind: "http",
    steps: [
      {
        method: "server/discover",
        result: {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        },
      },
      { method: "tools/list", result: completePage(tools) },
      ...extra,
    ],
  };
}
const callCount = (f) =>
  f.state.transports.flatMap((row) => row.sent).filter((row) => row.method === "tools/call").length;
const wireCount = (f) => f.state.transports.reduce((sum, row) => sum + row.sent.length, 0);
const isCause = (error, target) =>
  error === target ||
  error?.cause === target ||
  (error instanceof AggregateError && error.errors.some((row) => isCause(row, target)));
function requireSafe(value) {
  const raw = JSON.stringify(value);
  assert.equal(raw.includes("finite-demo-secret"), false);
  assert.equal(raw.includes("finite-header-secret"), false);
  return value;
}
function serverByName(manager, name) {
  const row = manager.listManagementServers().find((item) => item.name === name);
  assert.ok(row, "Actual original Manager entry exists");
  assert.match(row.serverId, /^[A-Za-z0-9_-]{1,128}$/);
  return row;
}
async function connected(
  f,
  manager,
  name,
  tools,
  configuration = httpConfig,
  extra = [],
  displayName = name,
) {
  if (!f.state.workers.some((row) => !row.exitConfirmed)) f.planWorker();
  f.planTransport(modernPlan(tools, extra));
  await manager.connect(f.clone({ [name]: configuration }));
  return serverByName(manager, displayName);
}
async function rpc(socket, method, params = {}, id) {
  const reply = await socket.request(method, params, id);
  assert.equal(reply.jsonrpc, "2.0");
  return reply;
}

// One original catalog proves full safe inspection, opaque routing and strict trusted reload.
test(
  "DDD23 S5 A: original Manager inspection, safe catalog identities and bounded trusted reload",
  { timeout: 12_000 },
  async () => {
    await withMcpManagementFixture(async (f) => {
      const manager = f.own(new f.manager.McpManager(undefined, f.files.sourcePath));
      const entryName = "finite-demo-secret";
      const definitions = [
        tool("read", {
          inputSchema: {
            type: "object",
            properties: { password: { type: "string" }, tokenCount: { type: "integer" } },
            dependentRequired: { password: ["tokenCount"] },
            dependencies: { password: ["tokenCount"] },
          },
          outputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
          icons: [{ src: "https://mcp.example.invalid/icon.png" }],
          _meta: { public: "retained" },
        }),
        tool("hidden"),
        tool("finite-demo-secret", {
          annotations: { tag: "first" },
          _meta: { note: "finite-demo-secret" },
        }),
        tool("finite-header-secret", {
          annotations: { tag: "second" },
          _meta: { note: "finite-header-secret" },
        }),
      ];
      const config = {
        ...httpConfig,
        bearer_token_env_var: "MCP_DEMO_TOKEN",
        env_http_headers: { "X-Api-Key": "MCP_DEMO_HEADER" },
        disabled_tools: ["hidden"],
        tool_timeout_sec: 3,
      };
      const server = await connected(f, manager, entryName, definitions, config, [], "[redacted]");
      assert.equal(server.name, "[redacted]");
      assert.equal(server.status, "connected");
      assert.equal(server.inspectionOnly, false);
      assert.equal(server.counts.discovered, 4);
      assert.equal(server.counts.filtered, 1);
      assert.equal(server.counts.available, 0);
      assert.equal(server.modelRejected.count, 3);
      const sent = wireCount(f),
        show = requireSafe(manager.inspectServer(server.serverId));
      assert.equal(show.scope, "daemon_runtime");
      assert.equal(show.configuration.env_http_headers["X-Api-Key"], "MCP_DEMO_HEADER");
      assert.equal(show.configuration.bearer_token_env_var, "MCP_DEMO_TOKEN");
      assert.equal(show.configuration.tool_timeout_sec, 3);
      const rows = requireSafe(manager.listManagementTools(server.serverId));
      assert.equal(rows.length, 4);
      assert.equal(new Set(rows.map((row) => row.toolId)).size, 4);
      const ordinary = rows.find((row) => row.name === "read"),
        hidden = rows.find((row) => row.name === "hidden");
      assert.equal(hidden.status, "filtered");
      const full = requireSafe(manager.inspectTool(server.serverId, ordinary.toolId));
      assert.deepEqual(plain(full.definition), definitions[0]);
      const secretRows = Array.from(rows).filter((row) => row.name === "[redacted]");
      assert.equal(secretRows.length, 2);
      assert.notEqual(secretRows[0].toolId, secretRows[1].toolId);
      assert.deepEqual(
        secretRows
          .map((row) => manager.inspectTool(server.serverId, row.toolId).definition.annotations.tag)
          .sort(),
        ["first", "second"],
      );
      assert.equal(
        manager.toolCatalog(entryName).raw[2].name,
        "finite-demo-secret",
        "Original raw catalog is preserved",
      );
      assert.equal(wireCount(f), sent, "Inspection sends no discovery or tool call");
      await manager.disable(entryName);
      requireSafe(manager.status());
      f.setEnvironment("MCP_DEMO_TOKEN", "new-finite-demo-secret");
      f.setEnvironment("MCP_DEMO_HEADER", "new-finite-header-secret");
      await manager.reconcileConfigs(f.clone({ [entryName]: { ...config, enabled: false } }));
      const stopped = serverByName(manager, "[redacted]");
      assert.equal(stopped.serverId, server.serverId);
      assert.equal(stopped.status, "disabled");
      assert.equal(stopped.counts.available, 0);
      assert.equal(stopped.inspectionOnly, true);
      assert.deepEqual(plain(stopped.lastCatalog), plain(server.lastCatalog));
      assert.ok(manager.listManagementTools(server.serverId).every((row) => row.inspectionOnly));
      for (const row of secretRows) requireSafe(manager.inspectTool(server.serverId, row.toolId));
      const trusted = [
        "[mcp_servers." + entryName + "]",
        'url = "https://mcp.example.invalid/mcp"',
        'protocol_mode = "modern"',
        "enabled = true",
        ...Array.from({ length: 20 }, (_, i) =>
          [
            "[mcp_servers.public" + i + "]",
            'url = "https://mcp.example.invalid/mcp"',
            "enabled = false",
            'http_headers = { "X-Public" = "' + "p".repeat(14 * 1024) + '" }',
          ].join("\n"),
        ),
      ].join("\n");
      assert.ok(Buffer.byteLength(trusted) > 256 * 1024);
      f.files.seed(trusted);
      f.files.planOpen();
      const adopted = await manager.reloadConfiguration();
      assert.equal(adopted.ok, true);
      assert.equal(adopted.baselineAccepted, true);
      assert.equal(adopted.servers.length, 21);
      const override = manager
        .listManagementServers()
        .find((row) => row.serverId === server.serverId);
      assert.equal(override.name, "[redacted]");
      assert.equal(override.enabled, false);
      assert.equal(override.runtimeOverride, false);
      const firstFile = f.files.state.handles.at(-1);
      assert.equal(firstFile.closed, true);
      assert.ok(firstFile.reads.length > 1);
      assert.ok(firstFile.reads.every((row) => row.length <= 64 * 1024));
      const baseline = plain(manager.listManagementServers()),
        beforeReloadWire = wireCount(f);
      const invalidSources = [
        "[",
        Buffer.from([0xff]),
        '[models.broken]\nprovider = "unregistered"\nmodel = "ordinary"',
      ];
      for (const source of invalidSources) {
        f.files.seed(source);
        f.files.planOpen();
        const rejected = await observe(manager.reloadConfiguration());
        assert.equal(rejected.error?.kind, "reload_unconfirmed");
        assert.equal(f.files.state.handles.at(-1).closed, true);
        assert.deepEqual(plain(manager.listManagementServers()), baseline);
      }
      for (const fault of ["openError", "readError"]) {
        const error = Object.assign(new Error("Ordinary trusted source " + fault), {
          code: fault === "openError" ? "ENOENT" : "EIO",
        });
        f.files.seed(trusted);
        f.files.planOpen({ [fault]: error });
        const count = f.files.state.handles.length,
          rejected = await observe(manager.reloadConfiguration());
        assert.equal(rejected.error?.kind, "reload_unconfirmed");
        if (fault === "openError") assert.equal(f.files.state.handles.length, count);
        else assert.equal(f.files.state.handles.at(-1).closed, true);
        assert.deepEqual(plain(manager.listManagementServers()), baseline);
      }
      f.files.seed(Buffer.alloc(16 * 1024 * 1024 + 2, 0x20));
      f.files.planOpen();
      const oversized = await observe(manager.reloadConfiguration());
      assert.equal(oversized.error?.kind, "reload_unconfirmed");
      const boundedFile = f.files.state.handles.at(-1);
      assert.equal(boundedFile.position, 16 * 1024 * 1024 + 1);
      assert.equal(boundedFile.closed, true);
      assert.deepEqual(plain(manager.listManagementServers()), baseline);
      const lateRead = f.defer();
      f.files.seed("");
      f.files.planOpen({ readGate: lateRead });
      const reading = observe(manager.reloadConfiguration());
      await f.settle();
      const original = f.files.state.handles.at(-1);
      assert.equal(manager.managementState.reload, "reading");
      assert.equal(original.closed, false);
      await f.advance(2000);
      assert.equal((await reading).error?.kind, "reload_unconfirmed");
      assert.equal(manager.managementState.reload, "close_failed");
      assert.equal(original.closed, false);
      const blocked = await observe(manager.reloadConfiguration());
      assert.equal(blocked.error?.kind, "reload_unconfirmed");
      assert.equal(
        f.files.state.handles.at(-1),
        original,
        "No new source handle while original read is unconfirmed",
      );
      lateRead.resolve();
      await f.settle();
      assert.equal(original.closed, true);
      assert.equal(manager.managementState.reload, "idle");
      assert.deepEqual(
        plain(manager.listManagementServers()),
        baseline,
        "Late original read is close-only, never adoption",
      );
      const closeError = Object.assign(new Error("Ordinary source close failure"), { code: "EIO" });
      f.files.seed("");
      f.files.planOpen({ closeError });
      const closing = await observe(manager.reloadConfiguration());
      const unclosed = f.files.state.handles.at(-1);
      assert.equal(closing.error?.kind, "reload_unconfirmed");
      assert.equal(unclosed.closed, false);
      assert.equal(manager.managementState.reload, "close_failed");
      assert.deepEqual(plain(manager.listManagementServers()), baseline);
      assert.equal(
        wireCount(f),
        beforeReloadWire,
        "Read/close/decode/parse failures never reconcile or connect",
      );
      manager.close();
      const failedDrain = await observe(manager.drain());
      assert.ok(
        isCause(failedDrain.error, closeError),
        "Original FD cause is retained through the closed Manager drain",
      );
      assert.equal(unclosed.closed, false);
      unclosed.plan.closeError = undefined;
      await f.bodyDrain(manager);
      assert.equal(unclosed.closed, true);
      assert.equal(manager.managementState.reload, "idle");
      assert.equal(callCount(f), 0);
    });
  },
);

// Real acceptConnection owns actual schema gates, management routing and EOF/write drain.
test(
  "DDD23 S5 B: actual management RPC, inherited 0.8 gates and original ConnectionDrain",
  { timeout: 12_000 },
  async () => {
    await withMcpManagementFixture(async (f) => {
      const manager = f.own(new f.manager.McpManager(undefined, f.files.sourcePath));
      await manager.connect(f.clone({ runtime: { ...httpConfig, enabled: false } }));
      const { acceptConnection } = await f.load("packages/api/src/connection.ts");
      const protocol = await f.load("packages/api/src/protocol.ts");
      const contracts = await f.load("packages/api/src/mcp-protocol.ts");
      const deps = f.host.runtime(manager);
      const open = async (version = "0.8", runtime = deps) => {
        const socket = f.sockets.socket();
        acceptConnection(socket, "fixture-instance", runtime, { drainTimeoutMs: 100 });
        const initialized = await rpc(socket, "daemon/initialize", { protocolVersion: version });
        assert.equal(initialized.error, undefined);
        return { socket, initialized: initialized.result };
      };
      const first = await open();
      protocol.initializeV8ResponseSchema.parse(f.clone(first.initialized));
      assert.equal(first.initialized.protocolVersion, "0.8");
      for (const method of contracts.MCP_METHODS)
        assert.ok(first.initialized.capabilities.includes(method));
      for (const method of [
        "session/history",
        "session/resume",
        "memory/catalog",
        "session/send",
        "scheduler/status",
        "skills/catalog",
      ])
        assert.ok(first.initialized.capabilities.includes(method));
      const list = contracts.mcpListResponseSchema.parse(
        f.clone((await rpc(first.socket, "mcp/list")).result),
      );
      const serverId = list.data[0].serverId;
      assert.equal(list.data[0].status, "disabled");
      assert.equal(
        list.data[0].counts,
        undefined,
        "No successful catalog is unknown, not a zero catalog",
      );
      const before = wireCount(f);
      assert.equal((await rpc(first.socket, "mcp/list", { unknown: true })).error.code, -32602);
      assert.equal((await rpc(first.socket, "mcp/toolCall", {})).error.code, -32601);
      assert.equal(wireCount(f), before);
      const inherited = [
        ["session/catalog", {}],
        ["session/resume", { sessionId: "session", cwd: "/mcp-fixture" }],
        ["memory/catalog", { scope: "user" }],
        [
          "session/send",
          {
            sessionId: "session",
            text: "ordinary message",
            submissionId: "123e4567-e89b-42d3-a456-426614174000",
            intent: "parallel",
          },
        ],
        ["scheduler/status", {}],
        ["skills/catalog", { workspaceRoot: "/mcp-fixture" }],
      ];
      for (const [method, params] of inherited)
        assert.equal((await rpc(first.socket, method, params)).error, undefined, method);
      assert.deepEqual(
        Array.from(f.host.calls, (row) => row.method)
          .filter((method) => method !== "history-close")
          .sort(),
        ["history", "memory", "resume", "scheduler", "skills", "submission"],
      );
      f.planWorker();
      f.planTransport(
        modernPlan(
          [tool("read")],
          [
            {
              method: "tools/list",
              result: completePage([tool("read", { description: "refreshed" })]),
            },
          ],
        ),
      );
      const enabled = contracts.mcpEnableResponseSchema.parse(
        f.clone((await rpc(first.socket, "mcp/enable", { serverId })).result),
      );
      assert.equal(enabled.ok, true);
      assert.equal(enabled.server.status, "connected");
      const originalId = enabled.server.lastCatalog.connectionId;
      const refreshed = contracts.mcpRefreshResponseSchema.parse(
        f.clone((await rpc(first.socket, "mcp/refresh", { serverId })).result),
      );
      assert.equal(refreshed.ok, true);
      assert.equal(refreshed.server.lastCatalog.connectionId, originalId);
      assert.notEqual(
        refreshed.server.lastCatalog.catalogRevision,
        enabled.server.lastCatalog.catalogRevision,
      );
      const tools = contracts.mcpToolsResponseSchema.parse(
        f.clone((await rpc(first.socket, "mcp/tools", { serverId })).result),
      );
      assert.equal(tools.data.length, 1);
      contracts.mcpShowResponseSchema.parse(
        f.clone((await rpc(first.socket, "mcp/show", { serverId })).result),
      );
      contracts.mcpToolResponseSchema.parse(
        f.clone(
          (await rpc(first.socket, "mcp/tool", { serverId, toolId: tools.data[0].toolId })).result,
        ),
      );
      const held = f.defer();
      f.planTransport(
        modernPlan(
          [tool("read")],
          [
            {
              method: "tools/list",
              gate: held,
              result: completePage([tool("read"), tool("second")]),
            },
          ],
        ),
      );
      const reconnect = contracts.mcpReconnectResponseSchema.parse(
        f.clone((await rpc(first.socket, "mcp/reconnect", { serverId })).result),
      );
      assert.equal(reconnect.ok, true);
      assert.notEqual(reconnect.server.lastCatalog.connectionId, originalId);
      assert.equal(
        f.state.transports[0].closed,
        true,
        "Original transport retires before the replacement",
      );
      const operation = serverByName(manager, "runtime").operation;
      const budgetId = "q".repeat(48 * 1024);
      const budgetReply = await rpc(first.socket, "mcp/enable", { serverId }, budgetId);
      assert.equal(budgetReply.id, budgetId);
      assert.ok(budgetReply.error);
      assert.equal(
        serverByName(manager, "runtime").operation,
        operation,
        "ID budget rejects before business work",
      );
      const overhead = Buffer.byteLength(
        JSON.stringify({ jsonrpc: "2.0", id: "", method: "mcp/list", params: {} }) + "\n",
      );
      const hardId = "x".repeat(64 * 1024 - overhead);
      const noErrorRoom = await observe(rpc(first.socket, "mcp/list", {}, hardId));
      assert.ok(noErrorRoom.error);
      assert.equal(first.socket.destroyed, true);
      assert.equal(serverByName(manager, "runtime").operation, operation);
      const second = await open();
      const pending = observe(rpc(second.socket, "mcp/refresh", { serverId }));
      await f.settle();
      assert.equal(held.settled, false);
      const queued = Array.from({ length: 31 }, () =>
        observe(manager.manageServer(serverId, "disable")),
      );
      assert.equal(manager.managementState.pending, 32);
      const overflow = await observe(manager.manageServer(serverId, "disable"));
      assert.equal(overflow.error?.kind, "queue_full");
      second.socket.inputEnd();
      await f.advance(100);
      assert.equal(second.socket.destroyed, true, "Absolute original EOF drain deadline");
      assert.equal(held.settled, false, "Disconnect does not cancel accepted management");
      held.resolve();
      await f.settle();
      const completedQueue = await Promise.all(queued);
      await f.settle();
      assert.ok(completedQueue.every((row) => row.value?.server.serverId === serverId));
      assert.equal(manager.managementState.pending, 0);
      assert.ok((await pending).error);
      assert.equal(serverByName(manager, "runtime").counts.discovered, 2);
      assert.equal(
        f.state.transports.length,
        2,
        "Unknown RPC delivery never replays the operation",
      );
      const third = await open();
      const disabled = contracts.mcpDisableResponseSchema.parse(
        f.clone((await rpc(third.socket, "mcp/disable", { serverId })).result),
      );
      assert.equal(disabled.ok, true);
      assert.equal(disabled.server.status, "disabled");
      assert.equal(disabled.server.counts.available, 0);
      assert.equal(disabled.server.inspectionOnly, true);
      f.files.seed("");
      f.files.planOpen();
      const reload = contracts.mcpReloadResponseSchema.parse(
        f.clone((await rpc(third.socket, "mcp/reload")).result),
      );
      assert.equal(reload.ok, true);
      assert.equal(reload.baselineAccepted, true);
      assert.equal(reload.servers.length, 0);
      assert.equal(f.files.state.handles.at(-1).closed, true);
      assert.ok(
        (await rpc(third.socket, "mcp/show", { serverId })).error,
        "Removed original opaque ID is unavailable",
      );
      third.socket.holdCallbacks = true;
      await rpc(third.socket, "mcp/list");
      third.socket.inputEnd();
      await f.settle();
      assert.equal(
        third.socket.destroyed,
        false,
        "Original pending write callback holds EOF drain",
      );
      third.socket.flushWrites();
      await f.settle();
      assert.equal(third.socket.destroyed, true);
      const old = await open("0.7");
      protocol.initializeV7ResponseSchema.parse(f.clone(old.initialized));
      assert.ok(!old.initialized.capabilities.includes("mcp/list"));
      assert.equal((await rpc(old.socket, "mcp/list")).error.code, -32601);
      protocol.mcpStatusResponseSchema.parse(f.clone((await rpc(old.socket, "mcp/status")).result));
      const absent = await open("0.8", f.host.runtime());
      assert.ok(!absent.initialized.capabilities.includes("mcp/list"));
      assert.equal((await rpc(absent.socket, "mcp/list")).error.code, -32601);
      assert.equal(callCount(f), 0);
    });
  },
);

// Full safe views are byte parts; ordinary Unicode/quotes cross the part boundary intact.
test(
  "DDD23 S5 C: complete bounded pages, UTF8 base64 views and stale continuation refusal",
  { timeout: 12_000 },
  async () => {
    await withMcpManagementFixture(async (f) => {
      const manager = f.own(new f.manager.McpManager());
      const disabled = Object.fromEntries(
        Array.from({ length: 31 }, (_, i) => [
          "server-" + i + "汉".repeat(100),
          { ...httpConfig, enabled: false },
        ]),
      );
      await manager.connect(f.clone(disabled));
      const longName = "tool-long-" + "汉".repeat(100);
      const definitions = Array.from({ length: 101 }, (_, i) =>
        tool(i === 0 ? longName : "ordinary-" + i, {
          description: i === 0 ? '🙂汉字\\"'.repeat(14_000) : '🙂\\"'.repeat(300),
          annotations: { readOnlyHint: true },
          _meta: { tokenCount: 7, public: "full ordinary metadata" },
        }),
      );
      const active = await connected(f, manager, "active", definitions, {
        ...httpConfig,
        http_headers: { "X-Public": "v".repeat(14 * 1024) },
      });
      const { acceptConnection } = await f.load("packages/api/src/connection.ts");
      const contract = await f.load("packages/api/src/mcp-protocol.ts");
      const socket = f.sockets.socket();
      acceptConnection(socket, "fixture-pages", f.host.runtime(manager));
      assert.equal(
        (await rpc(socket, "daemon/initialize", { protocolVersion: "0.8" })).error,
        undefined,
      );
      const sent = wireCount(f),
        allServers = [];
      let cursor, listHash, firstList;
      for (let page = 0; page < 8; page++) {
        const id = "q".repeat(40 * 1024) + page;
        const reply = await rpc(
          socket,
          "mcp/list",
          { limit: 100, ...(cursor ? { cursor } : {}) },
          id,
        );
        assert.equal(reply.error, undefined);
        assert.equal(reply.id, id);
        assert.ok(Buffer.byteLength(JSON.stringify(reply) + "\n") <= 48 * 1024);
        const result = contract.mcpListResponseSchema.parse(f.clone(reply.result));
        if (page === 0) {
          firstList = result;
          listHash = result.viewHash;
          assert.ok(result.data.length < 32);
        }
        assert.equal(result.viewHash, listHash);
        assert.equal(result.total, 32);
        assert.ok(result.data.length > 0);
        allServers.push(...result.data);
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      assert.equal(cursor, undefined);
      assert.equal(allServers.length, 32);
      assert.equal(new Set(allServers.map((row) => row.serverId)).size, 32);
      const inactive = allServers.find((row) => row.serverId !== active.serverId);
      assert.equal(inactive.nameTruncated, true);
      const unknown = await rpc(socket, "mcp/tools", { serverId: inactive.serverId });
      assert.ok(unknown.error, "No successful catalog must not become an empty complete page");
      const defaultTools = contract.mcpToolsResponseSchema.parse(
        f.clone((await rpc(socket, "mcp/tools", { serverId: active.serverId })).result),
      );
      assert.equal(defaultTools.data.length, 20);
      assert.equal(defaultTools.total, 101);
      const allTools = [];
      let toolCursor, toolHash, firstTools;
      for (let page = 0; page < 8; page++) {
        const reply = await rpc(socket, "mcp/tools", {
          serverId: active.serverId,
          limit: 100,
          ...(toolCursor ? { cursor: toolCursor } : {}),
        });
        assert.equal(reply.error, undefined);
        assert.ok(Buffer.byteLength(JSON.stringify(reply) + "\n") <= 48 * 1024);
        const result = contract.mcpToolsResponseSchema.parse(f.clone(reply.result));
        if (page === 0) {
          firstTools = result;
          toolHash = result.viewHash;
          assert.ok(result.data.length < 100);
        }
        assert.equal(result.viewHash, toolHash);
        assert.equal(result.total, 101);
        assert.ok(result.data.length > 0);
        allTools.push(...result.data);
        toolCursor = result.nextCursor;
        if (!toolCursor) break;
      }
      assert.equal(toolCursor, undefined);
      assert.equal(allTools.length, 101);
      assert.equal(new Set(allTools.map((row) => row.toolId)).size, 101);
      const longTool = allTools.find((row) => row.nameTruncated),
        secondTool = allTools.find((row) => row.toolId !== longTool.toolId);
      assert.ok(longTool.descriptionTruncated);
      async function fullView(method, selection) {
        const parts = [];
        let next,
          first,
          size = 0;
        for (let i = 0; i < 64; i++) {
          const reply = await rpc(
            socket,
            method,
            { ...selection, ...(next ? { cursor: next } : {}) },
            "part-🙂-" + i,
          );
          assert.equal(reply.error, undefined);
          assert.ok(Buffer.byteLength(JSON.stringify(reply) + "\n") <= 48 * 1024);
          const schema =
            method === "mcp/show" ? contract.mcpShowResponseSchema : contract.mcpToolResponseSchema;
          const result = schema.parse(f.clone(reply.result));
          const bytes = Buffer.from(result.data, "base64");
          assert.equal(bytes.toString("base64"), result.data);
          assert.ok(bytes.length > 0 && bytes.length <= 12 * 1024);
          assert.equal(result.offset, size);
          assert.equal(result.serverId, selection.serverId);
          if (!first) first = result;
          assert.equal(result.totalBytes, first.totalBytes);
          assert.equal(result.viewHash, first.viewHash);
          assert.deepEqual(plain(result.identity), plain(first.identity));
          parts.push(bytes);
          size += bytes.length;
          assert.ok(size <= 16 * 1024 * 1024);
          next = result.nextCursor;
          if (!next) break;
        }
        assert.equal(next, undefined);
        assert.equal(size, first.totalBytes);
        const bytes = Buffer.concat(parts);
        assert.equal(hash(bytes), first.viewHash);
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return { first, value: JSON.parse(decoded), bytes };
      }
      const show = await fullView("mcp/show", { serverId: active.serverId });
      assert.ok(show.first.nextCursor);
      assert.equal(show.value.configuration.http_headers["X-Public"].length, 14 * 1024);
      const full = await fullView("mcp/tool", {
        serverId: active.serverId,
        toolId: longTool.toolId,
      });
      assert.ok(full.first.nextCursor);
      assert.ok(full.bytes.length > 64 * 1024);
      assert.deepEqual(full.value.definition, definitions[0]);
      assert.equal(
        (
          await rpc(socket, "mcp/tool", {
            serverId: active.serverId,
            toolId: secondTool.toolId,
            cursor: full.first.nextCursor,
          })
        ).error.code,
        -32007,
      );
      assert.equal(
        (
          await rpc(socket, "mcp/show", {
            serverId: inactive.serverId,
            cursor: show.first.nextCursor,
          })
        ).error.code,
        -32007,
      );
      assert.equal(
        (
          await rpc(socket, "mcp/tools", {
            serverId: active.serverId,
            cursor: show.first.nextCursor,
          })
        ).error.code,
        -32007,
      );
      assert.equal(
        (await rpc(socket, "mcp/show", { serverId: active.serverId, cursor: "!" })).error.code,
        -32007,
      );
      assert.equal(wireCount(f), sent, "All pages and parts are pure original catalog reads");
      await manager.disable("active");
      for (const [method, params] of [
        ["mcp/list", { cursor: firstList.nextCursor }],
        ["mcp/tools", { serverId: active.serverId, cursor: firstTools.nextCursor }],
        ["mcp/show", { serverId: active.serverId, cursor: show.first.nextCursor }],
        [
          "mcp/tool",
          { serverId: active.serverId, toolId: longTool.toolId, cursor: full.first.nextCursor },
        ],
      ])
        assert.equal((await rpc(socket, method, params)).error.code, -32007, method);
      const stillInspectable = manager.inspectTool(active.serverId, longTool.toolId);
      assert.equal(stillInspectable.inspectionOnly, true);
      assert.equal(stillInspectable.definition.name, longName);
      assert.equal(callCount(f), 0);
    });
  },
);

// Shared real consumers, TUI's captured socket and the actual CLI argv entry remain bounded.
test(
  "DDD23 S5 D: actual shared consumers, TUI owner, 0.8 fallback and thin CLI argv",
  { timeout: 12_000 },
  async (t) => {
    await withMcpManagementFixture(async (f) => {
      const manager = f.own(new f.manager.McpManager(undefined, f.files.sourcePath));
      const definitions = Array.from({ length: 21 }, (_, i) =>
        tool(
          "read_" + i,
          i === 0
            ? {
                description: ('ordinary quoted \\"🙂 ' + "finite-demo-secret").repeat(2500),
                inputSchema: {
                  type: "object",
                  properties: { tokenCount: { type: "integer" }, password: { type: "string" } },
                },
                annotations: { title: "ordinary title" },
                _meta: { credential: "finite-header-secret", signature: "public signature" },
              }
            : {},
        ),
      );
      const configuration = {
        ...httpConfig,
        bearer_token_env_var: "MCP_DEMO_TOKEN",
        http_headers: { "X-Public": "p".repeat(14 * 1024) },
      };
      const active = await connected(f, manager, "active", definitions, configuration, [
        { method: "tools/list", result: completePage(definitions) },
      ]);
      await manager.connect(
        f.clone(
          Object.fromEntries(
            Array.from({ length: 20 }, (_, i) => [
              "disabled-" + i,
              { ...httpConfig, enabled: false },
            ]),
          ),
        ),
      );
      const { acceptConnection } = await f.load("packages/api/src/connection.ts");
      const api = await f.load("packages/api/src/mcp-client.ts"),
        ui = await f.load("packages/ui/src/index.ts"),
        sdk = await f.load("packages/sdk/src/index.ts");
      const protocol = await f.load("packages/api/src/protocol.ts"),
        { McpQueries } = await f.load("packages/api/src/mcp-query.ts");
      const { TuiDaemonClient, TuiRpcError } = await f.load("packages/cli/src/tui/connection.ts");
      const { ScoutApprovals } = await f.load("packages/api/src/scout-approvals.ts");
      const approvals = new ScoutApprovals(undefined, undefined, () =>
        f.deny("unrelated approval request"),
      );
      assert.equal(ui.createMcpClient, api.createMcpClient);
      assert.equal(sdk.createMcpClient, api.createMcpClient);
      const prepare = () => {
        const server = f.sockets.socket();
        const runtime = f.host.runtime(manager);
        runtime.scoutRuntime.approvals = approvals;
        acceptConnection(server, "fixture-instance", runtime, {
          drainTimeoutMs: 100,
        });
        return { server, client: f.sockets.prepareClient(server) };
      };
      const first = prepare(),
        tui = f.sockets.trackClient(new TuiDaemonClient("fixture://mcp"));
      await tui.connect();
      await tui.initialize();
      assert.equal(first.client.frames[0].method, "daemon/initialize");
      assert.equal(first.client.frames[0].params.protocolVersion, "0.14");
      assert.equal(
        first.client.frames.filter((frame) => frame.method === "approval/subscribe").length,
        1,
      );
      await tui.busSubscribe();
      assert.equal(tui.connected, true);
      assert.equal(tui.supportsSubmissions, true);
      const captured = tui.mcp,
        sent = wireCount(f);
      let sharedCalls = 0;
      for (const consumer of [api, ui, sdk]) {
        const reader = consumer.createMcpClient({
          supported: true,
          isCurrent: () => tui.connected,
          call: f.guard((method, params) => {
            assert.ok(++sharedCalls <= 128);
            return tui.call(method, params);
          }),
          rpcCode: (error) => (error instanceof TuiRpcError ? error.code : undefined),
        });
        const servers = await reader.listAll();
        assert.equal(servers.length, 21);
        assert.equal(new Set(servers.map((row) => row.serverId)).size, 21);
        const rows = await reader.allTools(active.serverId);
        assert.equal(rows.length, 21);
        requireSafe(rows);
        const shown = await reader.show(active.serverId);
        requireSafe(shown);
        assert.equal(shown.configuration.http_headers["X-Public"].length, 14 * 1024);
        const viewed = await reader.tool(active.serverId, rows[0].toolId);
        requireSafe(viewed);
        assert.ok(Buffer.byteLength(JSON.stringify(viewed)) > 64 * 1024);
        assert.equal(viewed.definition.description.includes("🙂"), true);
        assert.equal(viewed.definition._meta.signature, "public signature");
        assert.deepEqual(plain(viewed.definition.inputSchema), definitions[0].inputSchema);
      }
      assert.equal(wireCount(f), sent);
      assert.equal(callCount(f), 0);
      const oldFrameCount = first.client.frames.length;
      tui.disconnect();
      await f.settle();
      await f.advance(100);
      assert.equal((await observe(captured.list())).error.kind, "not_sent");
      assert.equal(first.client.frames.length, oldFrameCount);

      let attempts = 0;
      const denied = api.createMcpClient({
        supported: false,
        isCurrent: () => true,
        call: f.guard(async () => {
          attempts++;
          throw Error("must not dispatch");
        }),
      });
      assert.equal((await observe(denied.enable(active.serverId))).error.kind, "not_sent");
      assert.equal(attempts, 0);
      const lost = api.createMcpClient({
        supported: true,
        isCurrent: () => true,
        call: f.guard(async () => {
          attempts++;
          throw Error("ordinary lost acknowledgement");
        }),
      });
      assert.equal((await observe(lost.disable(active.serverId))).error.kind, "unknown");
      assert.equal(attempts, 1, "No automatic management replay");
      const invalid = api.createMcpClient({
        supported: true,
        isCurrent: () => true,
        call: f.guard(async () => {
          attempts++;
          return {};
        }),
      });
      assert.equal((await observe(invalid.list())).error.kind, "invalid_response");
      assert.equal(attempts, 2);
      const rejected = api.createMcpClient({
        supported: true,
        isCurrent: () => true,
        call: f.guard(async () => {
          attempts++;
          throw new api.McpRpcError(-32007);
        }),
      });
      assert.equal((await observe(rejected.show(active.serverId))).error.code, -32007);
      assert.equal(attempts, 3);
      const gate = f.defer();
      let current = true;
      const late = api.createMcpClient({
        supported: true,
        isCurrent: () => current,
        call: f.guard(async () => {
          attempts++;
          assert.ok(f.runtimeGates.has(gate));
          await gate.promise;
          return new McpQueries(manager).list("late", { limit: 20 });
        }),
      });
      const lateResult = observe(late.list());
      await f.settle();
      current = false;
      gate.resolve();
      assert.equal((await lateResult).error.kind, "unknown");
      assert.equal(attempts, 4);
      const inactive = serverByName(manager, "disabled-0"),
        whole = new McpQueries(manager).show("hash", { serverId: inactive.serverId });
      assert.equal(whole.nextCursor, undefined);
      const corrupted = api.createMcpClient({
        supported: true,
        isCurrent: () => true,
        call: f.guard(async () => {
          attempts++;
          return { ...whole, viewHash: "a".repeat(64) };
        }),
      });
      assert.equal(
        (await observe(corrupted.show(inactive.serverId))).error.kind,
        "invalid_response",
      );
      assert.equal(attempts, 5);

      const legacyServer = f.sockets.socket(),
        legacyWire = f.sockets.prepareClient(legacyServer),
        proposals = [];
      legacyServer.on(
        "data",
        f.guard((raw) => {
          const request = JSON.parse(raw);
          let response;
          if (request.method === "daemon/initialize") {
            proposals.push(request.params);
            assert.ok(proposals.length <= 9);
            response =
              request.params.protocolVersion !== "0.7"
                ? { error: { code: -32001, message: "Unsupported protocol version" } }
                : {
                    result: {
                      protocolVersion: "0.7",
                      serverVersion: "fixture",
                      instanceId: "legacy-instance",
                      capabilities: Array.from(protocol.SKILLS_CAPABILITIES),
                    },
                  };
          } else if (request.method === "approval/subscribe") {
            assert.deepEqual(request.params, {});
            response = { error: { code: -32601, message: "Unknown method" } };
          } else if (request.method === "bus/subscribe") response = { result: { lastSeq: 0 } };
          else {
            assert.equal(request.method, "mcp/status");
            response = { result: { servers: [] } };
          }
          legacyServer.write(
            JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response }) + "\n",
          );
        }),
      );
      const legacy = f.sockets.trackClient(new TuiDaemonClient("fixture://mcp"));
      await legacy.connect();
      await legacy.initialize();
      await legacy.busSubscribe();
      assert.deepEqual(
        proposals.map((params) => params.protocolVersion),
        ["0.14", "0.14", "0.13", "0.12", "0.11", "0.10", "0.9", "0.8", "0.7"],
      );
      assert.equal(proposals[0].requestSearchStatusEvents, true);
      assert.deepEqual(proposals[1], { protocolVersion: "0.14" });
      const legacyFrames = legacyWire.frames.length;
      assert.equal((await observe(legacy.mcp.list())).error.kind, "not_sent");
      assert.equal(legacyWire.frames.length, legacyFrames);
      assert.deepEqual(plain(await legacy.mcpStatus()), { servers: [] });
      legacy.disconnect();
      const handshake = await f.load("packages/api/src/session-handshake.ts"),
        failedVersions = [];
      const negotiation = await observe(
        handshake.negotiateSessionProtocol(
          {
            call: f.guard(async (_method, params) => {
              failedVersions.push(params.protocolVersion);
              throw Error("ordinary transport failure");
            }),
          },
          () => true,
          () => false,
        ),
      );
      assert.ok(negotiation.error);
      assert.deepEqual(
        failedVersions,
        ["0.14"],
        "Failure without explicit rejection never downgrades or retries",
      );

      const socketCount = f.sockets.state.sockets.length;
      const help = await f.runCli(["help"]);
      t.diagnostic("DDD23 S5 CLI help render:\n" + help.output);
      assert.equal(help.code, 0);
      assert.match(help.output, /codant mcp/);
      assert.equal(help.diagnostics, "");
      for (const args of [
        ["show", "非opaque"],
        ["list", "--json", "--json"],
      ]) {
        const failed = await f.runCli(args);
        assert.equal(failed.code, 1);
        assert.equal(failed.output, "");
        assert.ok(failed.diagnostics.length > 0);
      }
      assert.equal(
        f.sockets.state.sockets.length,
        socketCount,
        "Offline help and invalid argv never open IPC",
      );
      async function cli(args) {
        const owner = prepare();
        const result = await f.runCli(args);
        await f.settle();
        assert.equal(owner.client.destroyed, true);
        assert.equal(result.diagnostics, "");
        const value = JSON.parse(result.output);
        requireSafe(value);
        return { ...result, value, owner };
      }
      const listed = await cli([]);
      assert.equal(listed.code, 0);
      assert.equal(listed.value.length, 21);
      const shown = await cli(["show", active.serverId, "--json"]);
      assert.equal(shown.value.state.serverId, active.serverId);
      const rows = await cli(["tools", active.serverId]);
      assert.equal(rows.value.length, 21);
      const viewed = await cli(["tool", active.serverId, rows.value[0].toolId]);
      assert.ok(Buffer.byteLength(viewed.output) > 64 * 1024);
      assert.equal(
        wireCount(f),
        sent,
        "Shared and CLI inspection do not contact the upstream MCP server",
      );
      const refreshed = await cli(["refresh", active.serverId]);
      assert.equal(refreshed.value.action, "refresh");
      assert.equal(refreshed.value.ok, true);
      f.planTransport(modernPlan(definitions));
      const reconnected = await cli(["reconnect", active.serverId]);
      assert.equal(reconnected.value.ok, true);
      assert.equal(reconnected.value.server.serverId, active.serverId);
      const disabled = await cli(["disable", active.serverId]);
      assert.equal(disabled.value.server.enabled, false);
      f.planWorker();
      f.planTransport(modernPlan(definitions));
      const enabled = await cli(["enable", active.serverId]);
      assert.equal(enabled.value.server.enabled, true);
      f.files.seed(
        '[mcp_servers.active]\nurl="https://mcp.example.invalid/mcp"\nprotocol_mode="modern"\nbearer_token_env_var="MCP_DEMO_TOKEN"\n[mcp_servers.active.http_headers]\nX-Public="' +
          "p".repeat(14 * 1024) +
          '"\n',
      );
      f.files.planOpen();
      const reloaded = await cli(["reload"]);
      assert.equal(reloaded.value.baselineAccepted, true);
      assert.equal(reloaded.value.servers.length, 1);

      const unacknowledged = f.sockets.socket(),
        unknownWire = f.sockets.prepareClient(unacknowledged);
      let applied,
        unknownDispatches = 0;
      unacknowledged.on(
        "data",
        f.guard((raw) => {
          const request = JSON.parse(raw);
          if (request.method === "daemon/initialize") {
            const response =
              request.params.protocolVersion !== "0.8"
                ? { error: { code: -32001, message: "Unsupported protocol version" } }
                : {
                    result: {
                      protocolVersion: "0.8",
                      serverVersion: "fixture",
                      instanceId: "unknown-instance",
                      capabilities: Array.from(protocol.MCP_CAPABILITIES),
                    },
                  };
            unacknowledged.write(
              JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response }) + "\n",
            );
          } else {
            assert.equal(request.method, "mcp/disable");
            assert.equal(request.params.serverId, active.serverId);
            assert.equal(++unknownDispatches, 1);
            applied = observe(manager.manageServer(active.serverId, "disable"));
            applied.then(f.guard(() => unacknowledged.destroy()));
          }
        }),
      );
      const unknown = await f.runCli(["disable", active.serverId]);
      await f.settle();
      assert.equal((await applied).value.ok, true);
      assert.equal(unknown.code, 1);
      assert.equal(unknown.output, "");
      assert.match(unknown.diagnostics, /unknown/);
      assert.equal(unknownDispatches, 1);
      assert.equal(unknownWire.destroyed, true);
      assert.equal(serverByName(manager, "active").enabled, false);
      assert.equal(callCount(f), 0);
      approvals.stop();
    });
  },
);
