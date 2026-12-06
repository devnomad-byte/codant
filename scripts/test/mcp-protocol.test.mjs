// DDD23 S1 NEW only. Native child/network/filesystem business execution is not available.
import assert from "node:assert/strict";
import test from "node:test";
import { withProtocolFixture } from "./fixtures/mcp-protocol-loader.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const legacyInfo = (
  protocolVersion = "2025-11-25",
  capabilities = { tools: { listChanged: true } },
) => ({
  protocolVersion,
  serverInfo: { name: "fixture-server", version: "1.0" },
  capabilities,
});
const tool = (name = "lookup") => ({
  name,
  description: "Finite tool",
  inputSchema: { type: "object", properties: {} },
});
const failed = (error) => error?.outcome === "failed";
const unknown = (error) => error?.outcome === "unknown";
const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "codant", version: "0.0.1" },
};
const discovered = () => ({
  resultType: "complete",
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: { listChanged: true } },
  _meta: { "io.modelcontextprotocol/serverInfo": { name: "modern-fixture", version: "2.0" } },
});

function connection(h, options = {}) {
  const peer = h.peer(options);
  const client = h.own(new h.api.McpConnection(peer.transport, options.mode ?? "legacy"));
  return { peer, client };
}
async function legacy(h, options = {}) {
  const pair = connection(h, options);
  pair.peer.respond("initialize", legacyInfo(options.version, options.capabilities));
  pair.peer.step("notifications/initialized");
  await pair.client.initialize(100);
  return pair;
}
async function modern(h, options = {}) {
  const pair = connection(h, { mode: "modern", ...options });
  pair.peer.respond("server/discover", discovered());
  await pair.client.initialize(100);
  return pair;
}

test("DDD23 S1 A: strict eras, capabilities, request metadata and pre-IO protocol rejection", async () => {
  await withProtocolFixture(async (h) => {
    for (const version of ["2025-06-18", "2025-11-25"]) {
      const { peer, client } = await legacy(h, { version });
      assert.equal(client.protocolEra, "legacy");
      assert.equal(client.negotiatedVersion, version);
      assert.equal(client.serverName, "fixture-server");
      assert.equal(client.hasTools, true);
      assert.equal(client.supportsToolsListChanged, true);
      assert.deepEqual(plain(client.serverCapabilities), { tools: { listChanged: true } });
      assert.equal(peer.messages[0].params.protocolVersion, "2025-11-25");
      assert.deepEqual(plain(peer.messages[0].params.capabilities), {});
      assert.deepEqual(plain(peer.messages[0].params.clientInfo), {
        name: "codant",
        version: "0.0.1",
      });
      assert.equal(peer.messages[1].method, "notifications/initialized");
    }
    const noTools = await legacy(h, { capabilities: {} });
    const beforeNoTools = noTools.peer.messages.length;
    assert.deepEqual(plain(await noTools.client.listTools(100)), []);
    await assert.rejects(noTools.client.callTool("lookup", {}, 100), failed);
    assert.equal(
      noTools.peer.messages.length,
      beforeNoTools,
      "No tools capability means no tools IO",
    );

    const invalid = [
      null,
      { ...legacyInfo(), protocolVersion: "2024-11-05" },
      { ...legacyInfo(), protocolVersion: "future" },
      { ...legacyInfo(), capabilities: [] },
      { ...legacyInfo(), capabilities: { tools: true } },
      { ...legacyInfo(), serverInfo: { name: "fixture-server" } },
    ];
    for (const reply of invalid) {
      const { peer, client } = connection(h);
      peer.respond("initialize", reply);
      await assert.rejects(client.initialize(100));
      assert.deepEqual(
        peer.messages.map((row) => row.method),
        ["initialize"],
      );
      await assert.rejects(client.listTools(100), failed);
      assert.equal(peer.messages.length, 1, "Failed initialization never admits directory IO");
    }
    for (const mode of ["modern", "auto"]) {
      const { peer, client } = connection(h, { mode, kind: "http", configure: false });
      await assert.rejects(client.initialize(100), failed);
      assert.equal(peer.messages.length, 0, "HTTP mode configuration is required before sending");
    }
    const unknowable = connection(h, { mode: "auto", kind: null });
    await assert.rejects(unknowable.client.initialize(100), failed);
    assert.equal(unknowable.peer.messages.length, 0);
    for (const kind of ["stdio", "http"]) {
      const { peer, client } = await modern(h, { kind });
      assert.equal(client.protocolEra, "modern");
      assert.equal(client.negotiatedVersion, "2026-07-28");
      assert.equal(client.serverName, "modern-fixture");
      assert.deepEqual(plain(peer.messages[0].params._meta), modernMeta);
      assert.ok(
        peer.owned.configure.some((row) => row.era === "modern" && row.phase === "selected"),
      );
      peer.respond("tools/list", { resultType: "complete", tools: [] });
      assert.deepEqual(plain(await client.listTools(100)), []);
      assert.deepEqual(plain(peer.messages[1].params._meta), modernMeta);
      assert.ok(
        peer.messages.every(
          (row) => !["initialize", "notifications/initialized"].includes(row.method),
        ),
      );
    }
    for (const reply of [
      { ...discovered(), supportedVersions: ["2099-01-01"] },
      { ...discovered(), resultType: "input_required" },
      { ...discovered(), capabilities: { tools: "yes" } },
    ]) {
      const { peer, client } = connection(h, { mode: "modern" });
      peer.respond("server/discover", reply);
      await assert.rejects(client.initialize(100));
      assert.equal(peer.messages.length, 1, "Explicit modern never falls back");
    }
    const automatic = connection(h, { mode: "auto" });
    automatic.peer.step("server/discover", (message) =>
      automatic.peer.error(message, -32601, "Method not found"),
    );
    automatic.peer.respond("initialize", legacyInfo("2025-06-18"));
    automatic.peer.step("notifications/initialized");
    await automatic.client.initialize(100);
    assert.equal(automatic.client.protocolEra, "legacy");
    assert.deepEqual(
      automatic.peer.messages.map((row) => row.method),
      ["server/discover", "initialize", "notifications/initialized"],
    );
    const badAuto = connection(h, { mode: "auto", kind: "http" });
    badAuto.peer.respond("server/discover", {
      resultType: "complete",
      supportedVersions: "invalid",
    });
    await assert.rejects(badAuto.client.initialize(100));
    assert.equal(
      badAuto.peer.messages.length,
      1,
      "Invalid successful discovery is not legacy evidence",
    );
    assert.equal(h.timerCount(), 0);
  });
});

test("DDD23 S1 B: complete bounded catalog, literal cursors, metadata and modern cache", async () => {
  await withProtocolFixture(async (h) => {
    const { peer, client } = await legacy(h);
    const definition = {
      ...tool("first"),
      title: "完整工具",
      inputSchema: {
        type: "object",
        properties: { value: { anyOf: [{ type: "string" }, { type: "number" }] } },
      },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      annotations: { readOnlyHint: true, title: "External hint" },
      _meta: { source: "external" },
      icons: [{ src: "https://example.invalid/icon.png", mimeType: "image/png" }],
      futureExtension: { retained: true },
    };
    peer.step("tools/list", (message) => {
      assert.equal(Object.hasOwn(message.params, "cursor"), false);
      peer.result(message, { tools: [definition], nextCursor: "" });
    });
    peer.step("tools/list", (message) => {
      assert.equal(message.params.cursor, "");
      peer.result(message, { tools: [tool("second")], nextCursor: null });
    });
    const catalog = await client.listTools(100);
    assert.deepEqual(
      Array.from(catalog, (row) => row.name),
      ["first", "second"],
    );
    for (const field of ["inputSchema", "outputSchema", "annotations", "_meta", "icons"])
      assert.deepEqual(plain(catalog[0][field]), definition[field], field);
    assert.equal(catalog[0].title, "完整工具");
    assert.deepEqual(plain(catalog[0].rawDefinition), definition);

    const loop = await legacy(h);
    loop.peer.respond("tools/list", { tools: [tool("a")], nextCursor: "same" });
    loop.peer.respond("tools/list", { tools: [tool("b")], nextCursor: "same" });
    await assert.rejects(loop.client.listTools(100));
    assert.equal(loop.peer.messages.filter((row) => row.method === "tools/list").length, 2);

    const duplicate = await legacy(h);
    duplicate.peer.respond("tools/list", { tools: [tool("same")], nextCursor: "next" });
    duplicate.peer.respond("tools/list", { tools: [tool("same")] });
    await assert.rejects(duplicate.client.listTools(100));
    for (const page of [
      { tools: "bad" },
      { tools: [tool("")] },
      { tools: [{ ...tool(), inputSchema: [] }] },
      { tools: [tool()], nextCursor: false },
      { tools: [tool("same"), tool("same")] },
    ]) {
      const item = await legacy(h);
      item.peer.respond("tools/list", page);
      await assert.rejects(item.client.listTools(100));
    }
    const pages = await legacy(h);
    for (let index = 0; index < 64; index++)
      pages.peer.respond("tools/list", {
        tools: [tool("page" + index)],
        nextCursor: "cursor" + index,
      });
    await assert.rejects(pages.client.listTools(100));
    assert.equal(pages.peer.messages.filter((row) => row.method === "tools/list").length, 64);
    const count = await legacy(h);
    count.peer.respond("tools/list", {
      tools: Array.from({ length: 1025 }, (_, index) => tool("n" + index)),
    });
    await assert.rejects(count.client.listTools(100));
    const bytes = await legacy(h);
    bytes.peer.respond("tools/list", {
      tools: [{ ...tool(), description: "x".repeat(4 * 1024 * 1024) }],
    });
    await assert.rejects(bytes.client.listTools(100));

    const cache = await modern(h);
    cache.peer.respond("tools/list", {
      resultType: "complete",
      tools: [tool("c1")],
      nextCursor: "two",
      ttlMs: 1000,
      cacheScope: "private",
    });
    cache.peer.respond("tools/list", {
      resultType: "complete",
      tools: [tool("c2")],
      ttlMs: 250,
      cacheScope: "private",
    });
    assert.equal((await cache.client.listTools(100)).length, 2);
    assert.equal(cache.client.catalogMetadata.cacheScope, "private");
    assert.equal(cache.client.catalogMetadata.ttlMs, 250);
    assert.equal(cache.client.catalogMetadata.expiresAt, 1_000_250);
    for (const ttl of [undefined, -1]) {
      const item = await modern(h);
      item.peer.respond("tools/list", {
        resultType: "complete",
        tools: [],
        cacheScope: "public",
        ...(ttl === undefined ? {} : { ttlMs: ttl }),
      });
      await item.client.listTools(100);
      assert.equal(item.client.catalogMetadata.ttlMs, 0);
      assert.equal(item.client.catalogMetadata.expiresAt, 1_000_000);
    }
    const mixed = await modern(h);
    mixed.peer.respond("tools/list", {
      resultType: "complete",
      tools: [],
      nextCursor: "next",
      ttlMs: 1000,
      cacheScope: "public",
    });
    mixed.peer.respond("tools/list", {
      resultType: "complete",
      tools: [],
      ttlMs: 1000,
      cacheScope: "private",
    });
    await assert.rejects(mixed.client.listTools(100));
    const scope = await modern(h);
    scope.peer.respond("tools/list", {
      resultType: "complete",
      tools: [],
      ttlMs: 1000,
      cacheScope: "global",
    });
    await assert.rejects(scope.client.listTools(100));
    assert.equal(h.timerCount(), 0);
  });
});

test("DDD23 S1 C: faithful results, input_required and original send/unknown ownership", async () => {
  await withProtocolFixture(async (h) => {
    const { peer, client } = await legacy(h);
    const raw = {
      content: [
        { type: "text", text: "真实结果😀" },
        { type: "image", data: "AA==", mimeType: "image/png" },
        { type: "audio", data: "AA==", mimeType: "audio/wav" },
        { type: "resource_link", uri: "https://example.invalid/not-fetched", name: "link" },
        {
          type: "resource",
          resource: { uri: "fixture://resource", text: "原嵌套文本", mimeType: "text/plain" },
        },
      ],
      isError: true,
      structuredContent: { ok: false, nested: ["完整", 2] },
      _meta: { original: "retained" },
    };
    peer.respond("tools/call", raw);
    const actual = await client.callTool("lookup", { key: "unchanged" }, 100);
    assert.deepEqual(plain(actual.rawResult), raw);
    assert.deepEqual(plain(actual.content), raw.content);
    assert.deepEqual(plain(actual.structuredContent), raw.structuredContent);
    assert.equal(actual.isError, true);
    assert.deepEqual(plain(peer.messages.at(-1).params), {
      name: "lookup",
      arguments: { key: "unchanged" },
    });

    const modernPair = await modern(h);
    const complete = {
      resultType: "complete",
      content: [{ type: "text", text: "modern" }],
      structuredContent: { ok: true },
    };
    modernPair.peer.respond("tools/call", complete);
    const completed = await modernPair.client.callTool("lookup", {}, 100);
    assert.deepEqual(plain(completed.rawResult), complete);
    assert.deepEqual(plain(modernPair.peer.messages.at(-1).params._meta), modernMeta);
    const required = {
      resultType: "input_required",
      inputRequests: [{ name: "approval", message: "External request" }],
      _meta: { original: true },
    };
    modernPair.peer.respond("tools/call", required);
    await assert.rejects(modernPair.client.callTool("lookup", {}, 100), (error) => {
      assert.equal(error.outcome, "unknown");
      assert.deepEqual(plain(error.rawResult), required);
      assert.equal(error.requestId, modernPair.peer.messages.at(-1).id);
      return true;
    });
    assert.equal(
      modernPair.peer.messages.filter((row) => row.method === "tools/call").length,
      2,
      "No automatic input_required replay",
    );
    modernPair.peer.respond("tools/call", { content: [] });
    await assert.rejects(modernPair.client.callTool("lookup", {}, 100), unknown);

    const abortBefore = new AbortController();
    abortBefore.abort(new Error("pre-abort"));
    const callCount = peer.messages.length;
    await assert.rejects(client.callTool("write", {}, 100, { signal: abortBefore.signal }), failed);
    const guardFailure = new Error("Original storage guard failure");
    let guardVisits = 0;
    await assert.rejects(
      client.callTool("write", {}, 100, {
        beforeSend() {
          if (++guardVisits === 2) throw guardFailure;
        },
      }),
      (error) => error === guardFailure,
    );
    assert.equal(guardVisits, 2);
    assert.equal(
      peer.messages.length,
      callCount,
      "Last send guard fails before finite wire delivery",
    );

    for (const trigger of ["abort", "timeout"]) {
      const controller = new AbortController();
      peer.step("tools/call");
      peer.step("notifications/cancelled", (message) => {
        assert.equal(message.params.requestId, targetId);
      });
      const operation = client.callTool("write", {}, 10, { signal: controller.signal });
      const targetId = peer.messages.at(-1).id;
      const rejected = assert.rejects(operation, unknown);
      if (trigger === "abort") controller.abort(new Error("User cancelled"));
      else await h.advance(10);
      await rejected;
      peer.receive({ jsonrpc: "2.0", id: targetId, result: { content: [] } });
      await h.settle();
      assert.equal(h.timerCount(), 0);
    }
    for (const reply of [
      { result: { content: [], isError: "false" } },
      { result: { content: [] }, error: { code: -1, message: "both" } },
      { error: { code: -32603, message: "Original server failure" } },
    ]) {
      peer.step("tools/call", (message) =>
        peer.receive({ jsonrpc: "2.0", id: message.id, ...reply }),
      );
      await assert.rejects(client.callTool("write", {}, 100), unknown);
    }

    const heldSend = h.defer();
    peer.step("tools/call", async (message) => {
      peer.result(message, {
        content: [{ type: "text", text: "Logical response precedes send settlement" }],
      });
      await heldSend.promise;
    });
    const early = await client.callTool("lookup", {}, 100);
    assert.equal(early.content[0].text, "Logical response precedes send settlement");
    let drainFinished = false;
    const originalDrain = client.drain().then(() => {
      drainFinished = true;
    });
    await h.settle();
    assert.equal(
      drainFinished,
      false,
      "Connection retains its original send even when transport drain is already resolved",
    );
    heldSend.resolve();
    await originalDrain;
    assert.equal(drainFinished, true);

    const capacity = await legacy(h);
    const pending = [];
    for (let index = 0; index < 64; index++) {
      capacity.peer.step("tools/call");
      pending.push(capacity.client.callTool("write", { index }, 100));
    }
    const drained = Promise.allSettled(pending);
    await assert.rejects(capacity.client.callTool("write", {}, 100), failed);
    assert.equal(capacity.peer.messages.filter((row) => row.method === "tools/call").length, 64);
    capacity.peer.transport.close();
    const outcomes = await drained;
    assert.ok(
      outcomes.every((row) => row.status === "rejected" && row.reason.outcome === "unknown"),
    );
    assert.equal(h.timerCount(), 0);
  });
});

test("DDD23 S1 D: request/notification isolation and actual subscription/lifecycle ownership", async () => {
  await withProtocolFixture(async (h) => {
    const { peer, client } = await legacy(h);
    let changed = 0,
      closed = 0;
    const off = client.onToolsChanged(() => {
      changed++;
    });
    client.onClose(() => {
      closed++;
    });
    peer.step("tools/call", (message) => {
      peer.receive({ jsonrpc: "2.0", id: message.id, method: "ping", params: {} });
      peer.receive({ jsonrpc: "2.0", id: "server-id", method: "roots/list", params: {} });
      peer.receive({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      peer.result(message, {
        content: [{ type: "text", text: "Only this is the original reply" }],
      });
    });
    peer.step("<response>", (message) => {
      assert.equal(message.id, peer.messages.find((row) => row.method === "tools/call").id);
      assert.deepEqual(plain(message.result), {});
    });
    peer.step("<response>", (message) => {
      assert.equal(message.id, "server-id");
      assert.equal(message.error.code, -32601);
    });
    const result = await client.callTool("lookup", {}, 100);
    assert.equal(result.content[0].text, "Only this is the original reply");
    assert.equal(changed, 1);
    off();
    peer.receive({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    assert.equal(changed, 1);
    peer.transport.close();
    peer.transport.close();
    assert.equal(closed, 1);
    const calls = peer.messages.length;
    await assert.rejects(client.callTool("lookup", {}, 100), failed);
    assert.equal(peer.messages.length, calls);

    const active = await modern(h);
    let modernChanged = 0;
    active.client.onToolsChanged(() => {
      modernChanged++;
    });
    let subscriptionId;
    active.peer.step("subscriptions/listen", (message) => {
      subscriptionId = message.id;
      assert.deepEqual(plain(message.params.notifications), { toolsListChanged: true });
      assert.deepEqual(plain(message.params._meta), modernMeta);
      active.peer.receive({
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: {
          _meta: { "io.modelcontextprotocol/subscriptionId": message.id },
          notifications: { toolsListChanged: true },
        },
      });
    });
    const subscription = await active.client.listenToolsChanged(100);
    assert.deepEqual(plain(subscription.honoredFilter), { toolsListChanged: true });
    let ended = false;
    const closedResult = subscription.closed.then((value) => {
      ended = true;
      return value;
    });
    active.peer.receive({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
      params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId + 1000 } },
    });
    active.peer.receive({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
      params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId } },
    });
    await h.settle();
    assert.equal(modernChanged, 1, "Only the current acknowledged subscription may publish change");
    assert.equal(ended, false, "Acknowledgement is not terminal");
    active.peer.receive({
      jsonrpc: "2.0",
      id: subscriptionId,
      result: {
        resultType: "complete",
        _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
      },
    });
    assert.equal(await closedResult, "graceful");
    active.peer.receive({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
      params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId } },
    });
    assert.equal(modernChanged, 1, "Finished subscription cannot publish late events");
    const local = await modern(h, { kind: "http" });
    local.peer.step("subscriptions/listen", (message) =>
      local.peer.receive({
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: {
          _meta: { "io.modelcontextprotocol/subscriptionId": message.id },
          notifications: { toolsListChanged: true },
        },
      }),
    );
    const localSubscription = await local.client.listenToolsChanged(100);
    await localSubscription.close();
    assert.equal(await localSubscription.closed, "local");
    assert.deepEqual(
      local.peer.messages.map((row) => row.method),
      ["server/discover", "subscriptions/listen"],
      "Modern HTTP logical close sends no legacy cancellation POST",
    );

    const reverse = await modern(h);
    reverse.peer.step("tools/call", (message) =>
      reverse.peer.receive({ jsonrpc: "2.0", id: message.id, method: "ping", params: {} }),
    );
    await assert.rejects(reverse.client.callTool("lookup", {}, 100), unknown);
    assert.equal(reverse.peer.owned.closed, true);
    assert.ok(
      reverse.peer.messages.every((row) => row.method !== undefined),
      "Modern reverse request is not replied to or confused with a result",
    );
    assert.equal(h.timerCount(), 0);
  });
});
