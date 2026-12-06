// DDD23 S2 only: real Connection/transports/packages, finite business ports, no native actuators.
import assert from "node:assert/strict";
import test from "node:test";
import { withTransportFixture } from "./fixtures/mcp-transport-loader.mjs";
const modernVersion = "2026-07-28",
  legacyVersion = "2025-11-25";
const plain = (value) => JSON.parse(JSON.stringify(value));
const rpc = (id, result) => ({ jsonrpc: "2.0", id, result });
const tool = (name, inputSchema = { type: "object", properties: {} }) => ({ name, inputSchema });
const discovered = () => ({
  resultType: "complete",
  supportedVersions: [modernVersion],
  capabilities: { tools: { listChanged: true } },
});
const legacyInfo = () => ({
  protocolVersion: legacyVersion,
  capabilities: { tools: { listChanged: true } },
  serverInfo: { name: "finite", version: "1" },
});
const sse = (value) =>
  JSON.stringify(value, null, 2)
    .split("\n")
    .map((line) => "data: " + line)
    .join("\r\n") + "\r\n\r\n";
const failed = (error) => error?.outcome === "failed";
const observations = new Map();
const observed = (promise) => {
  if (!observations.has(promise)) {
    const entry = { original: promise, settled: false };
    entry.observer = promise.then(
      (value) => {
        entry.settled = true;
        entry.value = value;
      },
      (cause) => {
        entry.settled = true;
        entry.cause = cause;
      },
    );
    observations.set(promise, entry);
  }
  return promise;
};
function hasCause(error, predicate) {
  const todo = [error],
    seen = new Set();
  for (let index = 0; todo.length && index < 32; index++) {
    const value = todo.shift();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    if (predicate(value)) return true;
    if (value.cause) todo.push(value.cause);
    if (Array.isArray(value.errors)) todo.push(...value.errors.slice(0, 16));
  }
  return false;
}
function reply(h, method, result, extra = {}) {
  h.fetchStep("POST", (request) => {
    assert.equal(request.json.method, method);
    return h.response({
      chunks: [
        JSON.stringify(
          rpc(request.json.id, typeof result === "function" ? result(request) : result),
        ),
      ],
      ...extra,
    });
  });
}
function pair(h, mode = "modern", options = {}) {
  const transport = new h.transports.HttpTransport({
    url: "https://mcp.example.invalid/rpc",
    fetchImpl: h.fetchImpl,
    ...options,
  });
  const client = h.own(new h.connection.McpConnection(transport, mode));
  return { client, transport };
}
async function modern(h, options) {
  const value = pair(h, "modern", options);
  reply(h, "server/discover", discovered());
  await value.client.initialize(1000);
  return value;
}
async function legacy(h) {
  const value = pair(h, "legacy");
  reply(h, "initialize", legacyInfo(), { headers: { "mcp-session-id": "fixture-session" } });
  h.fetchStep("POST", (request) => {
    assert.equal(request.json.method, "notifications/initialized");
    assert.equal(request.headers.get("mcp-session-id"), "fixture-session");
    return h.response({ status: 202, type: "", nullBody: true });
  });
  await value.client.initialize(1000);
  return value;
}
function direct(h, era = "modern") {
  const transport = h.own(
    new h.transports.HttpTransport({
      url: "https://mcp.example.invalid/rpc",
      fetchImpl: h.fetchImpl,
    }),
  );
  const version = era === "modern" ? modernVersion : legacyVersion;
  transport.configureProtocol({ era, version, phase: "probe" });
  transport.configureProtocol({ era, version, phase: "selected" });
  return transport;
}
function message(id = 900, method = "tools/list") {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": modernVersion } },
  };
}

test("DDD23 S2 A: modern HTTP catalog headers and incremental owned subscriptions", async () => {
  await withTransportFixture({}, async (h) => {
    const { client, transport } = await modern(h, {
      bearerToken: "fixture-only-token",
      headers: { "x-fixture": "safe" },
    });
    const schema = {
      type: "object",
      properties: {
        query: { type: "string", "x-mcp-header": "Query" },
        nested: {
          type: "object",
          properties: {
            count: { type: "integer", "x-mcp-header": "Count" },
            enabled: { type: "boolean", "x-mcp-header": "Flag" },
          },
        },
      },
    };
    reply(h, "tools/list", {
      resultType: "complete",
      tools: [
        tool("lookup", schema),
        tool("bad-one", {
          type: "object",
          properties: {
            a: { type: "string", "x-mcp-header": "X" },
            b: { type: "string", "x-mcp-header": "x" },
          },
        }),
        tool("bad-two", {
          type: "object",
          anyOf: [{ properties: { a: { type: "string", "x-mcp-header": "Hidden" } } }],
        }),
      ],
    });
    assert.deepEqual(
      Array.from(await client.listTools(), (value) => value.name),
      ["lookup"],
    );
    assert.deepEqual(Array.from(client.catalogRejections, (value) => value.name).sort(), [
      "bad-one",
      "bad-two",
    ]);
    const previousId = h.state.fetches.at(-1).json.id,
      before = h.state.fetches.length;
    await assert.rejects(
      client.callTool("lookup", { query: "valid", nested: { count: 1.2 } }),
      failed,
    );
    await assert.rejects(client.callTool("bad-one", {}), failed);
    assert.equal(h.state.fetches.length, before, "Known header failure allocates no wire request");
    let earlyResponse;
    const held = h.defer();
    h.fetchStep("POST", (request) => {
      assert.equal(request.json.id, previousId + 1, "Header failures allocated no request IDs");
      assert.equal(request.headers.get("mcp-protocol-version"), modernVersion);
      assert.equal(request.headers.get("mcp-method"), "tools/call");
      assert.equal(request.headers.get("mcp-name"), "lookup");
      assert.equal(
        request.headers.get("mcp-param-query"),
        "=?base64?" + Buffer.from("甲🙂 ").toString("base64") + "?=",
      );
      assert.equal(request.headers.get("mcp-param-count"), "2");
      assert.equal(request.headers.get("mcp-param-flag"), "false");
      assert.equal(request.headers.get("authorization"), "Bearer fixture-only-token");
      assert.deepEqual(request.json.params.arguments, {
        query: "甲🙂 ",
        nested: { count: 2, enabled: false },
      });
      const data = Buffer.from(
        ": keepalive\r\n\r\n" +
          sse(
            rpc(request.json.id, {
              resultType: "complete",
              content: [{ type: "text", text: "甲🙂" }],
              structuredContent: { ok: true },
            }),
          ),
      );
      const split = data.indexOf(Buffer.from("🙂")) + 2;
      earlyResponse = h.response({
        type: "text/event-stream",
        open: true,
        chunks: [data.subarray(0, split), data.subarray(split)],
        cancelGate: held,
      });
      return earlyResponse;
    });
    const result = await client.callTool("lookup", {
      query: "甲🙂 ",
      nested: { count: 2, enabled: false },
    });
    assert.equal(result.content[0].text, "甲🙂");
    assert.deepEqual(plain(result.structuredContent), { ok: true });
    assert.equal(earlyResponse.fixture.cancellations, 1);
    assert.equal(earlyResponse.fixture.ended, false);
    let drained = false;
    const originalHeldDrain = observed(client.drain());
    const drain = observed(
      originalHeldDrain.then(() => {
        drained = true;
      }),
    );
    await h.settle();
    assert.equal(drained, false, "Logical result does not release original response reader");
    held.resolve();
    await originalHeldDrain;
    await drain;
    assert.equal(earlyResponse.fixture.released, true);
    reply(h, "tools/call", (request) => {
      assert.equal(
        request.headers.get("mcp-param-query"),
        "=?base64?" + Buffer.from("=?base64?abc?=").toString("base64") + "?=",
      );
      assert.equal(request.headers.has("mcp-param-count"), false);
      return { resultType: "complete", content: [] };
    });
    await client.callTool("lookup", { query: "=?base64?abc?=", nested: { count: null } });
    let stream,
      subscriptionId,
      changes = 0;
    client.onToolsChanged(() => {
      changes++;
    });
    h.fetchStep("POST", (request) => {
      assert.equal(request.json.method, "subscriptions/listen");
      subscriptionId = request.json.id;
      stream = h.response({
        type: "text/event-stream",
        open: true,
        chunks: [
          sse({
            jsonrpc: "2.0",
            method: "notifications/subscriptions/acknowledged",
            params: {
              _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
              notifications: { toolsListChanged: true },
            },
          }),
        ],
      });
      return stream;
    });
    const subscription = await client.listenToolsChanged(1000);
    assert.equal(
      stream.fixture.cancellations,
      0,
      "Acknowledgment retains the original long-lived stream",
    );
    const comment = ":" + "x".repeat(512 * 1024) + "\n\n";
    for (let index = 0; index < 9; index++) {
      stream.push(comment);
      await h.settle();
    }
    stream.push(
      sse({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
        params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId } },
      }),
    );
    await h.settle();
    assert.equal(changes, 1, "Notification remains live after more than 4 MiB cumulatively");
    stream.push(
      sse(
        rpc(subscriptionId, {
          resultType: "complete",
          _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
        }),
      ),
    );
    assert.equal(await subscription.closed, "graceful");
    await client.drain();
    assert.equal(stream.fixture.released, true);
    assert.equal(stream.fixture.cancellations, 1);
    assert.throws(
      () =>
        transport.configureProtocol({ era: "legacy", version: legacyVersion, phase: "selected" }),
      failed,
    );
    const closeGate = h.defer();
    let closingResponse;
    h.fetchStep("POST", (request) => {
      closingResponse = h.response({
        type: "text/event-stream",
        open: true,
        cancelGate: closeGate,
        chunks: [sse(rpc(request.json.id, { resultType: "complete", content: [] }))],
      });
      return closingResponse;
    });
    await client.callTool("lookup", { query: "close-proof" });
    client.close();
    const originalRefusedDrain = observed(client.drain());
    const refusal = observed(assert.rejects(originalRefusedDrain, /unconfirmed/));
    await h.settle();
    await h.advance(2000);
    await refusal;
    assert.equal(
      h.state.deferred.size,
      1,
      "Failed close retains the original unsettled reader gate",
    );
    assert.equal(closingResponse.fixture.released, false);
    closeGate.resolve();
    await client.drain();
    assert.equal(closingResponse.fixture.released, true);
  });
});

test("DDD23 S2 B: HTTP fallback, explicit GET, framing limits and original reader failures", async () => {
  await withTransportFixture({}, async (h) => {
    const rejectedBeforeIo = h.state.fetches.length;
    for (const input of [
      { url: "https://token:secret@mcp.example.invalid/rpc" },
      { url: "https://mcp.example.invalid/rpc?api_key=secret" },
      { headers: { "MCP-Method": "spoof" } },
      { headers: { "x-value": "bad\r\nvalue" } },
    ]) {
      assert.throws(
        () =>
          new h.transports.HttpTransport({
            url: "https://mcp.example.invalid/rpc",
            fetchImpl: h.fetchImpl,
            ...input,
          }),
      );
    }
    assert.equal(h.state.fetches.length, rejectedBeforeIo);
    const fallback = pair(h, "auto");
    h.fetchStep("POST", (request) => {
      assert.equal(request.json.method, "server/discover");
      return h.response({
        status: 400,
        chunks: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.json.id,
            error: { code: -32600, message: "legacy method required" },
          }),
        ],
      });
    });
    reply(h, "initialize", legacyInfo(), { headers: { "mcp-session-id": "fallback-session" } });
    h.fetchStep("POST", (request) => {
      assert.equal(request.json.method, "notifications/initialized");
      assert.equal(request.headers.get("mcp-session-id"), "fallback-session");
      assert.equal(request.headers.get("mcp-protocol-version"), legacyVersion);
      assert.equal(request.headers.has("mcp-method"), false);
      return h.response({ status: 202, type: "", nullBody: true });
    });
    await fallback.client.initialize(1000);
    assert.equal(fallback.client.protocolEra, "legacy");
    for (const status of [401, 403, 500]) {
      const value = pair(h, "auto"),
        at = h.state.fetches.length;
      h.fetchStep("POST", () => h.response({ status, chunks: [] }));
      await assert.rejects(value.client.initialize(1000));
      assert.equal(
        h.state.fetches.length,
        at + 1,
        "Authentication/server failure cannot start a second protocol attempt",
      );
    }
    const timeout = pair(h, "auto"),
      atTimeout = h.state.fetches.length;
    h.fetchStep("POST", () => h.response({ type: "text/event-stream", open: true }));
    const timedOut = observed(
      assert.rejects(timeout.client.initialize(1000), (error) => error.timedOut === true),
    );
    await h.settle();
    await h.advance(1000);
    await timedOut;
    assert.equal(
      h.state.fetches.length,
      atTimeout + 1,
      "HTTP timeout cannot trigger a protocol fallback",
    );
    const current = await legacy(h),
      atGet = h.state.fetches.length;
    assert.equal(
      h.state.fetches.filter((value) => value.method === "GET").length,
      0,
      "No implicit standalone stream",
    );
    h.fetchStep("GET", () => h.response({ status: 405, chunks: [] }));
    await assert.rejects(current.client.openNotificationStream(), (error) => error.status === 405);
    assert.equal(h.state.fetches.length, atGet + 1);
    reply(h, "tools/list", { tools: [] });
    assert.deepEqual(Array.from(await current.client.listTools()), []);
    let stream,
      changes = 0;
    current.client.onToolsChanged(() => {
      changes++;
    });
    h.fetchStep("GET", (request) => {
      assert.equal(request.headers.get("mcp-session-id"), "fixture-session");
      stream = h.response({
        type: "text/event-stream",
        open: true,
        chunks: [sse({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })],
      });
      return stream;
    });
    const get = await current.client.openNotificationStream();
    await h.settle();
    assert.equal(changes, 1);
    await get.close();
    assert.equal(stream.fixture.released, true);
    h.fetchStep("GET", () => h.response({ status: 404, chunks: [] }));
    await assert.rejects(current.client.openNotificationStream(), (error) => error.status === 404);
    await assert.rejects(current.client.listTools(), failed);
    const modern404 = direct(h);
    h.fetchStep("POST", () => h.response({ status: 404, chunks: [] }));
    await assert.rejects(modern404.send(message()), (error) => error.status === 404);
    reply(h, "tools/list", { resultType: "complete", tools: [] });
    await modern404.send(message());
    const cases = [
      { response: { type: "text/plain", chunks: ['{"jsonrpc":"2.0"}'] }, match: /Content-Type/ },
      { response: { status: 202, type: "", nullBody: true }, match: /202/ },
      {
        response: { chunks: [JSON.stringify(rpc(901, { resultType: "complete" }))] },
        match: /belong/,
      },
      { response: { type: "text/event-stream", chunks: [": comment\n\n"] }, match: /terminal/ },
      {
        response: { type: "text/event-stream", chunks: ["data: " + "x".repeat(1024 * 1024)] },
        match: /1 MiB/,
      },
      { response: { chunks: [" ".repeat(4 * 1024 * 1024 + 1)] }, match: /4 MiB/ },
      { response: { chunks: [new Uint8Array([0xff])] }, match: /encoded data|encoding/i },
      { response: { type: "text/event-stream", chunks: [":ping\n".repeat(257)] }, match: /rate/ },
    ];
    for (const row of cases) {
      const transport = direct(h);
      h.fetchStep("POST", () => h.response(row.response));
      await assert.rejects(transport.send(message()), row.match);
    }
    const empty = direct(h, "legacy");
    h.fetchStep("POST", () => h.response({ status: 202, type: "", chunks: ["unexpected"] }));
    await assert.rejects(
      empty.send({ jsonrpc: "2.0", method: "notifications/initialized" }),
      /empty/,
    );
    const badOwner = direct(h),
      cancelCause = new Error("finite cancel refused"),
      releaseCause = new Error("finite release refused");
    let body, sendFailure, primaryCause, drainFailure;
    h.fetchStep("POST", () => {
      body = h.response({
        type: "text/plain",
        open: true,
        cancelError: cancelCause,
        releaseError: releaseCause,
      });
      return body;
    });
    const originalSend = badOwner.send(message());
    await assert.rejects(originalSend, (error) => {
      sendFailure = error;
      return (
        hasCause(error, (value) => value === cancelCause) &&
        hasCause(error, (value) => value === releaseCause) &&
        hasCause(error, (value) => {
          if (!/Content-Type/.test(value.message ?? "")) return false;
          primaryCause = value;
          return true;
        })
      );
    });
    assert.equal(body.fixture.cancellations, 1);
    assert.equal(body.fixture.releases, 1);
    const originalBadDrain = badOwner.drain();
    await assert.rejects(originalBadDrain, (error) => {
      drainFailure = error;
      return /close_failed/.test(error.message);
    });
    await h.expectDrainFailure(
      badOwner,
      (error) =>
        hasCause(error, (value) => value === cancelCause) && /close_failed/.test(error.message),
      {
        kind: "reader",
        operation: originalBadDrain,
        cause: drainFailure,
        work: originalSend,
        workCause: sendFailure,
        response: body,
        primary: primaryCause,
        cancelCause,
        releaseCause,
      },
    );
    const beforeSend = direct(h),
      original = new Error("finite owner revoked"),
      count = h.state.fetches.length;
    await assert.rejects(
      beforeSend.send(message(), {
        beforeSend() {
          throw original;
        },
      }),
      (error) => error === original,
    );
    assert.equal(h.state.fetches.length, count);
  });
});

test("DDD23 S2 C: stdio framing, write callbacks, bounded queue and actual original close", async () => {
  await withTransportFixture({}, async (h) => {
    h.argv.planChild({ writes: [{ auto: false, returned: false }] });
    const transport = h.own(
      new h.transports.StdioTransport({
        command: "/fixture/mcp",
        args: [],
        env: { API_TOKEN: "fixture-token" },
      }),
    );
    const row = h.argv.spawns.at(-1),
      messages = [],
      dispatched = [];
    transport.onMessage((value) => messages.push(plain(value)));
    const first = observed(
      transport.send(
        { jsonrpc: "2.0", id: 1, method: "first" },
        { beforeSend: () => dispatched.push(1) },
      ),
    );
    let firstDone = false;
    observed(
      first.then(
        () => {
          firstDone = true;
        },
        () => undefined,
      ),
    );
    const second = observed(
      transport.send(
        { jsonrpc: "2.0", id: 2, method: "second" },
        { beforeSend: () => dispatched.push(2) },
      ),
    );
    await h.settle();
    assert.equal(row.writes.length, 1);
    const bytes = Buffer.from(
      JSON.stringify(rpc(1, { text: "甲🙂" })) + "\n" + JSON.stringify(rpc(2, {})) + "\n",
    );
    const split = bytes.indexOf(Buffer.from("🙂")) + 2;
    row.output(bytes.subarray(0, split));
    assert.equal(messages.length, 0);
    row.output(bytes.subarray(split));
    assert.deepEqual(messages, [rpc(1, { text: "甲🙂" }), rpc(2, {})]);
    const largeFrame = Buffer.from(
      JSON.stringify(rpc(710, { text: "x".repeat(1200 * 1024) })) + "\r\n",
    );
    row.output(largeFrame);
    assert.equal(messages.length, 3);
    row.output(largeFrame.subarray(0, 600 * 1024));
    assert.equal(messages.length, 3);
    row.output(largeFrame.subarray(600 * 1024, 1200 * 1024));
    assert.equal(messages.length, 3);
    row.output(largeFrame.subarray(1200 * 1024));
    assert.equal(messages.length, 4);
    assert.deepEqual(
      messages[2],
      messages[3],
      "The same 1.2 MiB JSON frame survives single or split transport chunks",
    );
    assert.equal(messages[3].result.text.length, 1200 * 1024);
    row.ack(0);
    await h.settle();
    assert.equal(firstDone, false);
    assert.equal(row.writes.length, 1);
    row.drain();
    await first;
    await second;
    assert.deepEqual(dispatched, [1, 2]);
    row.output("credential=fixture-", "stderr");
    row.output("token\n", "stderr");
    assert.equal(transport.diagnostics.includes("fixture-token"), false);
    assert.match(transport.diagnostics, /redacted/);
    const count = row.writes.length,
      revoked = new Error("fixture beforeSend owner revoked");
    await assert.rejects(
      transport.send(
        { jsonrpc: "2.0", id: 3, method: "third" },
        {
          beforeSend: () => {
            throw revoked;
          },
        },
      ),
      (error) => error === revoked,
    );
    const signal = new AbortController();
    signal.abort(revoked);
    await assert.rejects(
      transport.send({ jsonrpc: "2.0", id: 4, method: "fourth" }, { signal: signal.signal }),
      (error) => error === revoked,
    );
    assert.equal(row.writes.length, count);
    transport.close();
    await transport.drain();
    assert.equal(row.ends, 1);
    assert.equal(row.kills.length, 0);

    h.argv.planChild({ writes: [{ auto: false }], autoCloseOnEnd: false });
    const tail = h.own(new h.transports.StdioTransport({ command: "/fixture/mcp-tail", args: [] })),
      tailRow = h.argv.spawns.at(-1);
    const originalWrite = observed(tail.send({ jsonrpc: "2.0", id: 5, method: "held" }));
    const originalRejected = assert.rejects(originalWrite);
    await h.settle();
    tail.close();
    await originalRejected;
    tailRow.close();
    let tailDone = false;
    const originalTailDrain = observed(tail.drain());
    const tailDrain = observed(
      originalTailDrain.then(() => {
        tailDone = true;
      }),
    );
    await h.settle();
    assert.equal(
      tailDone,
      false,
      "Logical rejection and child.close are not the original write callback",
    );
    tailRow.ack(0);
    await originalTailDrain;
    await tailDrain;
    assert.equal(tailDone, true);

    h.argv.planChild({ autoCloseOnEnd: false });
    const grace = h.own(
        new h.transports.StdioTransport({ command: "/fixture/mcp-grace", args: [] }),
      ),
      graceRow = h.argv.spawns.at(-1);
    grace.close();
    await h.advance(249);
    assert.equal(graceRow.kills.length, 0);
    await h.advance(1);
    assert.equal(graceRow.kills.length, 1);
    await grace.drain();
    assert.equal(graceRow.closed, true);

    for (const chunk of [
      Buffer.from([0xff]),
      Buffer.from("not json\n"),
      Buffer.from("x".repeat(4 * 1024 * 1024 + 1)),
    ]) {
      h.argv.planChild();
      const invalid = h.own(
          new h.transports.StdioTransport({ command: "/fixture/mcp-invalid", args: [] }),
        ),
        invalidRow = h.argv.spawns.at(-1);
      let count = 0;
      invalid.onMessage(() => {
        count++;
      });
      invalidRow.output(chunk);
      await invalid.drain();
      assert.equal(count, 0);
      assert.equal(invalidRow.ends, 1);
    }
    h.argv.planChild({ writes: [{ auto: false }] });
    const queue = h.own(
        new h.transports.StdioTransport({ command: "/fixture/mcp-queue", args: [] }),
      ),
      queueRow = h.argv.spawns.at(-1);
    const queued = Array.from({ length: 256 }, (_, id) =>
      observed(queue.send({ jsonrpc: "2.0", id, method: "bounded" })),
    );
    const allQueued = observed(Promise.all(queued));
    await assert.rejects(queue.send({ jsonrpc: "2.0", id: 257, method: "overflow" }), /queue/);
    await h.settle();
    assert.equal(queueRow.writes.length, 1);
    queueRow.ack(0);
    await allQueued;
    assert.equal(queueRow.writes.length, 256);
    queue.close();
    await queue.drain();

    const killFailure = new Error("finite original kill failure");
    h.argv.planChild({ autoCloseOnEnd: false, autoCloseOnKill: false, killError: killFailure });
    const unconfirmed = h.own(
        new h.transports.StdioTransport({ command: "/fixture/mcp-unconfirmed", args: [] }),
      ),
      unconfirmedRow = h.argv.spawns.at(-1);
    unconfirmed.close();
    h.argv.expectUnclosed(unconfirmedRow);
    const originalUnconfirmedDrain = unconfirmed.drain();
    let unconfirmedCause;
    const refusal = assert.rejects(originalUnconfirmedDrain, (error) => {
      unconfirmedCause = error;
      return (
        /close_failed/.test(error.message) && hasCause(error, (value) => value === killFailure)
      );
    });
    await h.advance(2000);
    await refusal;
    await h.expectDrainFailure(
      unconfirmed,
      (error) =>
        /close_failed/.test(error.message) && hasCause(error, (value) => value === killFailure),
      {
        kind: "child",
        operation: originalUnconfirmedDrain,
        cause: unconfirmedCause,
        child: unconfirmedRow,
        killCause: killFailure,
      },
    );
    assert.equal(unconfirmedRow.closed, false);
    assert.equal(unconfirmedRow.kills.length, 1);
  });
});

test("DDD23 S2 D: trusted Windows resolution and literal Unix argv use finite original IO", async () => {
  await withTransportFixture({ platform: "win32" }, async (h) => {
    h.argv.put("C:\\mcp-fixture\\bin\\node.EXE", "MZ finite executable data");
    h.argv.put("C:\\mcp-fixture\\bin\\npm.CMD", "@echo fixture");
    h.argv.put("C:\\mcp-fixture\\bin\\runner", "#!/usr/bin/env node\n// finite shebang data");
    h.argv.put("C:\\Program Files\\fixture.exe", "MZ finite executable data");
    const launch = async (command, args, extra = {}) => {
      h.argv.planChild();
      const transport = h.own(new h.transports.StdioTransport({ command, args, ...extra }));
      const row = h.argv.spawns.at(-1);
      transport.close();
      await transport.drain();
      return row;
    };
    const literal = ["two words", "a&b", "", '"quote"', "tail\\", "%DATA%", "!value!"];
    const explicit = await launch("C:\\Program Files\\fixture.exe", literal);
    assert.equal(explicit.command, "C:\\Program Files\\fixture.exe");
    assert.deepEqual(explicit.args, literal);
    assert.equal(explicit.options.shell, false);
    assert.equal(explicit.options.windowsHide, true);
    assert.equal(explicit.options.windowsVerbatimArguments, undefined);
    const batch = await launch("npm", ["two words", "a&b", ""], {
      env: { SystemRoot: "Z:\\untrusted-for-system-cmd", ComSpec: "Z:\\spoof.exe" },
    });
    assert.equal(batch.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(batch.args, [
      "/d",
      "/s",
      "/c",
      '"C:\\mcp-fixture\\bin\\npm.CMD ^"two^ words^" ^"a^&b^" ^"^""',
    ]);
    assert.equal(batch.options.shell, false);
    assert.equal(batch.options.windowsVerbatimArguments, true);
    const shebang = await launch("runner", ["literal"]);
    assert.equal(shebang.command, "C:\\mcp-fixture\\bin\\node.EXE");
    assert.deepEqual(shebang.args, ["C:\\mcp-fixture\\bin\\runner", "literal"]);
    assert.equal(shebang.options.windowsVerbatimArguments, undefined);
    h.argv.put("C:\\selected\\pick.COM", "MZ com");
    h.argv.put("C:\\selected\\pick.EXE", "MZ exe");
    h.argv.put("C:\\work\\pick.EXE", "MZ preferred cwd");
    const priority = await launch("pick", ["kept"], {
      cwd: "C:\\work",
      env: { path: "C:\\selected", PaThExT: ".COM;.EXE" },
    });
    assert.equal(priority.command, "C:\\work\\pick.EXE");
    assert.equal(priority.options.cwd, "C:\\work");
    assert.equal(priority.options.env.PATH, "C:\\selected");
    assert.equal(priority.options.env.PATHEXT, ".COM;.EXE");
    assert.equal(
      Object.keys(priority.options.env).filter((key) => key.toUpperCase() === "PATH").length,
      1,
    );
    const extension = await launch("pick", [], {
      cwd: "C:\\empty",
      env: { PATH: "C:\\selected", PATHEXT: ".COM;.EXE" },
    });
    assert.equal(extension.command, "C:\\selected\\pick.COM");
    h.argv.put("C:\\selected\\only.EXE", "MZ only");
    const beforeEmpty = h.argv.spawns.length;
    assert.throws(
      () =>
        new h.transports.StdioTransport({
          command: "only",
          args: [],
          env: { PATH: "C:\\selected", PATHEXT: "" },
        }),
      /not found/,
    );
    assert.equal(
      h.argv.spawns.length,
      beforeEmpty,
      "Empty PATHEXT cannot regain daemon default extensions",
    );
    h.argv.put("C:\\selected\\bare", "#!node.EXE\n");
    h.argv.put("C:\\selected\\node.EXE", "MZ node");
    const bare = await launch("bare", ["arg"], { env: { PATH: "C:\\selected", PATHEXT: "" } });
    assert.equal(bare.command, "C:\\selected\\node.EXE");
    assert.deepEqual(bare.args, ["C:\\selected\\bare", "arg"]);
    h.argv.put("C:\\mcp-fixture\\bin\\chain-a", "#!chain-b\n");
    h.argv.put("C:\\mcp-fixture\\bin\\chain-b", "#!node.EXE\n");
    const chain = await launch("chain-a", ["original"]);
    assert.deepEqual(chain.args, [
      "C:\\mcp-fixture\\bin\\chain-b",
      "C:\\mcp-fixture\\bin\\chain-a",
      "original",
    ]);
    const shimPath = "C:\\mcp-fixture\\node_modules\\.bin\\tool.cmd";
    h.argv.put(shimPath, "@echo shim");
    const shim = await launch(shimPath, ["a&b"]);
    assert.match(shim.args[3], /\^\^\^&/);
    const at = h.argv.spawns.length;
    for (const args of [
      ["%PATH%"],
      ["!delayed!"],
      ["line\nbreak"],
      ["bad\u0000arg"],
      ["x".repeat(8191)],
    ])
      assert.throws(() => new h.transports.StdioTransport({ command: "npm", args }));
    assert.throws(
      () => new h.transports.StdioTransport({ command: "missing.exe", args: [] }),
      /not found/,
    );
    const refusals = [
      ["complex", "#!/usr/bin/env -S node --flag\n", /explicit interpreter/],
      ["truncated", "#!" + "x".repeat(150), /prefix/],
      ["unknown", "unregistered association", /explicit interpreter/],
      ["cycle-a", "#!cycle-b\n", /cycle/],
    ];
    h.argv.put("C:\\mcp-fixture\\bin\\cycle-b", "#!cycle-a\n");
    for (const [name, text, match] of refusals) {
      h.argv.put("C:\\mcp-fixture\\bin\\" + name, text);
      assert.throws(() => new h.transports.StdioTransport({ command: name, args: [] }), match);
    }
    const readCause = new Error("finite prefix read failed"),
      closeCause = new Error("finite original descriptor close failed");
    h.argv.put("C:\\mcp-fixture\\bin\\read-fault.CMD", "@echo fixture");
    const readRow = h.argv.faultFile("C:\\mcp-fixture\\bin\\read-fault.CMD", {
      readError: readCause,
    });
    assert.throws(
      () => new h.transports.StdioTransport({ command: "read-fault", args: [] }),
      (error) => error === readCause,
    );
    assert.equal(readRow.closes, 1, "Failed prefix read still closes its original descriptor");
    h.argv.put("C:\\mcp-fixture\\bin\\both-fault.CMD", "@echo fixture");
    const closeRow = h.argv.faultFile("C:\\mcp-fixture\\bin\\both-fault.CMD", {
      readError: readCause,
      closeError: closeCause,
    });
    let descriptorFailure;
    assert.throws(
      () => new h.transports.StdioTransport({ command: "both-fault", args: [] }),
      (error) => {
        descriptorFailure = error;
        return (
          hasCause(error, (value) => value === readCause) &&
          hasCause(error, (value) => value === closeCause)
        );
      },
    );
    assert.equal(closeRow.closes, 1);
    h.argv.expectUnclosedDescriptor("C:\\mcp-fixture\\bin\\both-fault.CMD");
    h.state.descriptorFailures = [
      { row: closeRow, cause: descriptorFailure, readCause, closeCause },
    ];
    assert.equal(
      h.argv.spawns.length,
      at,
      "Refused resolution or original FD failure never spawns",
    );
    assert.equal(h.argv.process.cwd(), "C:\\mcp-fixture");
    assert.ok(h.state.vendors.has("which/which.js"));
    assert.ok(h.state.vendors.has("isexe/windows.js"));
    assert.ok(h.state.vendors.has("shebang-command/index.js"));
    assert.ok(!h.state.vendors.has("cross-spawn/index.js"));
  });
  await withTransportFixture({ platform: "linux" }, async (h) => {
    h.argv.planChild();
    const args = ["two words", "a&b", "", "%DATA%", "!value!", "line\nbreak"];
    const transport = h.own(
      new h.transports.StdioTransport({ command: "/fixture/bin/program", args }),
    );
    const row = h.argv.spawns[0];
    assert.equal(row.command, "/fixture/bin/program");
    assert.deepEqual(row.args, args);
    assert.equal(row.options.shell, false);
    transport.close();
    await transport.drain();
    assert.equal(row.ends, 1);
    assert.equal(row.kills.length, 0);
  });
});
