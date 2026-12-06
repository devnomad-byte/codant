// NEW only. ROOT reviews the fixed-source and virtual actuator closure before its sole FIRST run.
import assert from "node:assert/strict";
import test from "node:test";
import { withSchemaFixture } from "./fixtures/mcp-schema-loader.mjs";

const objectSchema = { type: "object", additionalProperties: false };
const httpConfig = { url: "https://mcp.example.invalid/mcp", protocol_mode: "modern" };
const tool = (name, extra = {}) => ({
  name,
  description: "ordinary tool",
  inputSchema: objectSchema,
  ...extra,
});
const completePage = (tools, ttlMs = 60_000, extra = {}) => ({
  resultType: "complete",
  tools,
  ttlMs,
  cacheScope: "private",
  ...extra,
});
const discover = {
  resultType: "complete",
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: {} },
};
function modernPlan(tools, extras = [], options = {}) {
  return {
    kind: "http",
    steps: [
      { method: "server/discover", result: discover },
      { method: "tools/list", result: completePage(tools) },
      ...extras,
    ],
    ...options,
  };
}
const observations = new Map();
function observe(promise) {
  const record = { original: promise, settled: false };
  observations.set(promise, record);
  record.observer = promise.then(
    (value) => {
      record.settled = true;
      record.value = value;
      return { value };
    },
    (error) => {
      record.settled = true;
      record.error = error;
      return { error };
    },
  );
  return record.observer;
}
function hasError(value, expression) {
  assert.ok(value?.error instanceof Error);
  assert.match(value.error.message, expression);
}
function noBrokenUnicode(text) {
  assert.equal(text.includes("\ufffd"), false);
  for (let i = 0; i < text.length; i++) {
    const point = text.charCodeAt(i);
    if (point >= 0xd800 && point <= 0xdbff) {
      assert.ok(i + 1 < text.length);
      const low = text.charCodeAt(++i);
      assert.ok(low >= 0xdc00 && low <= 0xdfff);
    } else assert.ok(point < 0xdc00 || point > 0xdfff);
  }
}

test("DDD23 S3 A: engine real mature dialects, refs, composition, ECMA patterns and unchanged values", async () => {
  await withSchemaFixture(async (f) => {
    const engine = await f.engine();
    const validate = (schema, value, scope = "server/connection/revision") =>
      engine.execute({ kind: "validate", scope, schema, value }).valid;
    const schemas = [
      {
        type: "object",
        required: ["rows"],
        additionalProperties: false,
        properties: {
          rows: { type: "array", prefixItems: [{ $ref: "#/$defs/word" }], items: false },
        },
        $defs: { word: { allOf: [{ type: "string" }, { minLength: 2 }] } },
      },
      {
        $schema: "https://json-schema.org/draft/2019-09/schema",
        type: "object",
        required: ["rows"],
        unevaluatedProperties: false,
        properties: {
          rows: { type: "array", items: [{ $ref: "#/$defs/word" }], additionalItems: false },
        },
        $defs: { word: { anyOf: [{ const: "ok" }, { const: "yes" }] } },
      },
      {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        required: ["rows"],
        additionalProperties: false,
        properties: {
          rows: { type: "array", items: [{ $ref: "#/definitions/word" }], additionalItems: false },
        },
        definitions: { word: { oneOf: [{ const: "ok" }, { const: "yes" }] } },
      },
    ];
    const prepared = engine.execute({
      kind: "prepare",
      scope: "dialects",
      tools: schemas.map((inputSchema, i) => ({ name: String(i), inputSchema })),
    });
    assert.ok(prepared.decisions.every((row) => row.accepted));
    for (const schema of schemas) {
      assert.equal(validate(schema, { rows: ["ok"] }), true);
      assert.equal(validate(schema, { rows: ["x", "extra"] }), false);
    }
    const unchanged = { count: "1", spare: true };
    const original = JSON.stringify(unchanged);
    const immutableSchema = {
      type: "object",
      properties: { count: { type: "integer", default: 7 } },
      required: ["count"],
      additionalProperties: false,
    };
    assert.equal(validate(immutableSchema, unchanged), false);
    assert.equal(JSON.stringify(unchanged), original);
    const ordinary = {
      type: "object",
      properties: {
        literal: { const: { $ref: "https://data.example.invalid/ordinary" } },
        header: { type: "string", "x-mcp-header": "tag" },
      },
    };
    assert.equal(
      validate(ordinary, {
        literal: { $ref: "https://data.example.invalid/ordinary" },
        header: "ok",
      }),
      true,
    );
    assert.equal(validate({ type: "string", format: "not-a-format" }, "plain"), true);
    assert.equal(
      validate(
        {
          ...objectSchema,
          $schema: "https://json-schema.org/draft/2020-12/schema#",
          $async: false,
        },
        {},
      ),
      true,
    );
    const bad = engine.execute({
      kind: "prepare",
      scope: "rejected",
      tools: [
        { name: "external", inputSchema: { $ref: "https://schema.example.invalid/never-fetch" } },
        { name: "async", inputSchema: { $async: true, type: "object" } },
        { name: "invalid", inputSchema: { type: "unrecognized" } },
      ],
    });
    assert.ok(bad.decisions.every((row) => !row.accepted && row.reason.length <= 512));
    const patterns = [
      ["ab", "zabz", "ac"],
      ["^(?=a)a$", "a", "b"],
      ["^(a)\\1$", "aa", "ab"],
      ["^\\s$", "\u00a0", "x"],
      ["^\\s$", "\u2028", "x"],
      ["^.$", "😀", "\n"],
      ["a$", "a", "a\n"],
    ];
    for (const [pattern, yes, no] of patterns) {
      assert.equal(validate({ type: "string", pattern }, yes), true, pattern);
      assert.equal(validate({ type: "string", pattern }, no), false, pattern);
    }
    const propertyPatterns = {
      type: "object",
      patternProperties: { "^(?=a)a": { type: "integer" }, "^(b)\\1$": { type: "boolean" } },
      additionalProperties: false,
    };
    assert.equal(validate(propertyPatterns, { alpha: 1, bb: true }), true);
    assert.equal(validate(propertyPatterns, { alpha: "1" }), false);
    assert.equal(validate(propertyPatterns, { ba: true }), false);
    for (let i = 0; i < 65; i++) assert.equal(validate({ const: i }, i, "cache"), true);
    assert.equal(validate({ const: 0 }, 0, "cache"), true);
    assert.equal(validate({ const: 0 }, 1, "different-identity"), false);
    assert.throws(
      () => validate({ description: "x".repeat(64 * 1024) }, {}),
      /limit|bound|exceed/i,
    );
    assert.throws(
      () => validate(objectSchema, { text: "x".repeat(256 * 1024) }),
      /limit|bound|exceed/i,
    );
    assert.ok(
      f.state.vendors.has("ajv/dist/2020.js") &&
        f.state.vendors.has("ajv/dist/2019.js") &&
        f.state.vendors.has("ajv/dist/ajv.js"),
    );
  });
});

const plain = (value) => JSON.parse(JSON.stringify(value));
async function until(f, condition) {
  for (let i = 0; i < 128; i++) {
    if (condition()) return;
    await f.settle();
  }
  assert.fail("Expected finite operation did not reach its original observed state");
}
const schemaTask = (value = {}) => ({
  kind: "validate",
  scope: "owner/connection/revision",
  schema: objectSchema,
  value,
});

test("DDD23 S3 B: owner original jobs, queue deadline, invalid replies and physical double confirmation", async () => {
  await withSchemaFixture(async (f) => {
    const invalidated = [],
      owner = f.own(new f.owner.McpSchemaOwner((epoch) => invalidated.push(epoch)));
    f.planWorker({ holdJobs: true });
    const mutable = schemaTask({}),
      first = observe(owner.run(mutable));
    mutable.value.changed = true;
    const second = observe(owner.run(schemaTask({})));
    await until(f, () => f.state.workers[0]?.ready);
    const row = f.state.workers[0],
      epoch = row.epoch;
    assert.equal(row.sent.length, 1);
    assert.deepEqual(row.sent[0].value.task.value, {});
    row.deliver(0);
    await until(f, () => row.sent.length === 2);
    assert.equal((await first).value.reply.valid, true);
    row.deliver(1);
    await f.settle();
    assert.equal((await second).value.reply.valid, true);
    const malformed = observe(owner.run(schemaTask()));
    row.message({
      epoch: epoch + 1,
      id: row.sent[2].value.id,
      reply: { kind: "validate", valid: true },
    });
    hasError(await malformed, /invalid|failed/i);
    await until(f, () => owner.state.status === "idle");
    assert.deepEqual(invalidated, [epoch]);
    assert.ok(row.exitConfirmed && row.terminateConfirmed);
    f.planWorker({ holdJobs: true });
    const exited = observe(owner.run(schemaTask()));
    await until(f, () => f.state.workers[1]?.ready);
    const replacement = f.state.workers[1];
    assert.ok(replacement.epoch > epoch);
    replacement.exit(1);
    hasError(await exited, /exited/i);
    await until(f, () => owner.state.status === "idle");
    assert.equal(replacement.terminateCalls, 1);
  });
  await withSchemaFixture(async (f) => {
    const owner = f.own(new f.owner.McpSchemaOwner());
    f.planWorker({ holdJobs: true, holdExit: true, holdTerminate: true });
    const first = observe(owner.run(schemaTask()));
    await until(f, () => f.state.workers[0]?.ready);
    const row = f.state.workers[0];
    await f.advance(1000);
    const queued = observe(owner.run(schemaTask()));
    assert.equal(row.sent.length, 1);
    await f.advance(1000);
    hasError(await first, /2s.*queue/i);
    hasError(await queued, /2s.*queue/i);
    assert.equal(owner.state.status, "closing");
    assert.equal(owner.epoch, undefined);
    hasError(await observe(owner.run(schemaTask())), /closing|close_failed/i);
    assert.equal(f.state.workers.length, 1);
    row.exit();
    await f.settle();
    assert.equal(owner.state.status, "closing");
    await f.advance(2000);
    assert.equal(owner.state.status, "close_failed");
    hasError(await observe(owner.run(schemaTask())), /close_failed/i);
    assert.equal(row.terminateCalls, 1);
    assert.equal(f.state.workers.length, 1);
    f.expectUnconfirmed(row);
    await f.expectDrainFailure(
      owner,
      (error) => error instanceof AggregateError && /failed to drain/i.test(error.message),
      { kind: "worker", row },
    );
  });
  await withSchemaFixture(async (f) => {
    const owner = f.own(new f.owner.McpSchemaOwner()),
      postCause = new Error("planned bounded post failure");
    f.planWorker({
      postError: postCause,
      terminateError: new Error("planned original termination failure"),
    });
    const result = await observe(owner.run(schemaTask()));
    assert.equal(result.error, postCause);
    await until(f, () => owner.state.status === "close_failed");
    const row = f.state.workers[0];
    hasError(await observe(owner.run(schemaTask())), /close_failed/i);
    assert.equal(f.state.workers.length, 1);
    assert.equal(row.terminateCalls, 1);
    f.expectUnconfirmed(row);
    await f.expectDrainFailure(
      owner,
      (error) => error instanceof AggregateError && /failed to drain/i.test(error.message),
      { kind: "worker", row },
    );
  });
});

test("DDD23 S3 C: Manager real complete catalogs, stable identity, finite startup and current owner lifecycle", async () => {
  await withSchemaFixture(async (f) => {
    const manager = f.own(new f.manager.McpManager());
    await manager.connect({});
    assert.deepEqual(plain(manager.status()), []);
    await manager.connect({
      off: { ...httpConfig, enabled: false },
      bad: { ...httpConfig, command: "/mcp-fixture/server" },
      auth: { ...httpConfig, bearer_token_env_var: "MCP_TEST_MISSING" },
    });
    assert.equal(manager.details("off").status, "disabled");
    assert.equal(manager.details("bad").status, "failed");
    assert.equal(manager.details("auth").status, "auth_required");
    assert.equal(f.state.transports.length, 0);
    assert.equal(f.state.workers.length, 0);
  });
  await withSchemaFixture(async (f) => {
    const server = "server_" + "汉".repeat(40),
      raws = [
        tool("a/b", {
          title: "complete title",
          annotations: { readOnlyHint: true },
          _meta: { ordinary: "kept" },
          icons: [{ src: "https://icons.example.invalid/a" }],
        }),
        tool("a-b"),
        tool("汉".repeat(120)),
        tool("denied"),
        tool("bad-header", {
          inputSchema: {
            type: "object",
            properties: { tag: { type: "array", "x-mcp-header": "tag" } },
          },
        }),
        tool("bad-schema", { inputSchema: { $ref: "https://schema.example.invalid/no-fetch" } }),
      ];
    const changed = raws.map((row, i) =>
      i === 0 ? { ...row, description: "actual changed declaration" } : row,
    );
    f.planWorker();
    f.planTransport(
      modernPlan(raws, [
        { method: "tools/list", result: completePage([...raws].reverse()) },
        { method: "tools/list", result: completePage(changed) },
        { method: "tools/list", result: completePage(changed, 1000) },
        { method: "tools/list", result: completePage(changed) },
      ]),
    );
    const manager = f.own(new f.manager.McpManager());
    await manager.connect({
      [server]: {
        ...httpConfig,
        enabled_tools: raws.map((row) => row.name),
        disabled_tools: ["denied"],
      },
    });
    const snapshot = manager.toolCatalog(server),
      first = manager.details(server),
      specs = manager.tools();
    assert.equal(first.status, "connected");
    assert.deepEqual(plain(first.counts), {
      discovered: 6,
      headerRejected: 1,
      schemaRejected: 1,
      filtered: 1,
      nameRejected: 0,
      available: 3,
    });
    assert.equal(snapshot.raw.length, 6);
    assert.equal(snapshot.raw[0].title, "complete title");
    assert.equal(snapshot.raw[0]._meta.ordinary, "kept");
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.raw[0].rawDefinition));
    assert.equal(
      snapshot.bytes,
      Buffer.byteLength(JSON.stringify(snapshot.raw.map((row) => row.rawDefinition ?? row))),
    );
    assert.equal(new Set(specs.map((row) => row.name)).size, 3);
    for (const spec of specs) {
      assert.match(spec.name, /^mcp__[A-Za-z0-9_-]+$/);
      assert.ok(spec.name.length <= 64);
      const selected = manager.resolveTool(spec.name);
      assert.equal(selected.server, server);
      assert.equal(selected.catalogRevision, first.catalogRevision);
    }
    assert.equal(await manager.refresh(server), true);
    assert.equal(manager.details(server).connectionId, first.connectionId);
    assert.equal(manager.details(server).catalogRevision, first.catalogRevision);
    assert.deepEqual(
      manager
        .tools()
        .map((row) => row.name)
        .sort(),
      specs.map((row) => row.name).sort(),
    );
    assert.equal(await manager.refresh(server), true);
    assert.notEqual(manager.details(server).catalogRevision, first.catalogRevision);
    assert.equal(await manager.refresh(server), true);
    await f.advance(1000);
    assert.equal(manager.tools().length, 0);
    assert.equal(manager.details(server).status, "stale");
    assert.equal(manager.details(server).lastSuccessfulCounts.available, 3);
    assert.equal((await manager.prepareTools()).length, 3);
    assert.equal(f.state.transports.length, 1);
    assert.equal(f.state.transports[0].sent.filter((row) => row.method === "tools/call").length, 0);
  });
  await withSchemaFixture(async (f) => {
    const gates = Array.from({ length: 4 }, () => f.defer()),
      configs = {};
    f.planWorker();
    for (let i = 0; i < 6; i++) {
      configs["server" + i] = httpConfig;
      f.planTransport(
        i === 4
          ? {
              kind: "http",
              steps: [
                {
                  method: "server/discover",
                  rpcError: { code: -32601, message: "modern unsupported" },
                },
              ],
            }
          : {
              kind: "http",
              steps: [
                {
                  method: "server/discover",
                  result: discover,
                  ...(i < 4 ? { gate: gates[i] } : {}),
                },
                { method: "tools/list", result: completePage([tool("ordinary")]) },
              ],
            },
      );
    }
    const manager = f.own(new f.manager.McpManager()),
      connecting = observe(manager.connect(configs));
    await until(
      f,
      () =>
        f.state.transports.length === 4 && f.state.transports.every((row) => row.sent.length === 1),
    );
    assert.equal(manager.listServers().length, 6);
    assert.equal(f.state.transports.length, 4);
    for (const gate of gates) gate.resolve();
    assert.equal((await connecting).error, undefined);
    assert.equal(manager.details("server4").status, "failed");
    assert.equal(manager.listServers().filter((row) => row.status === "connected").length, 5);
    assert.equal(f.state.transports.length, 6);
    assert.equal(f.state.workers.length, 1);
  });
  await withSchemaFixture(async (f) => {
    const listening = f.defer(),
      firstPage = f.defer(),
      secondPage = f.defer();
    const subscriptionKey = "io.modelcontextprotocol/subscriptionId";
    f.planWorker();
    f.planTransport({
      kind: "http",
      steps: [
        {
          method: "server/discover",
          result: { ...discover, capabilities: { tools: { listChanged: true } } },
        },
        { method: "tools/list", result: completePage([tool("old")]) },
        {
          method: "subscriptions/listen",
          gate: listening,
          onSend(row, request) {
            row.receive({
              jsonrpc: "2.0",
              method: "notifications/subscriptions/acknowledged",
              params: {
                _meta: { [subscriptionKey]: request.id },
                notifications: { toolsListChanged: true },
              },
            });
          },
        },
        { method: "tools/list", gate: firstPage, result: completePage([tool("late-first")]) },
        { method: "tools/list", gate: secondPage, result: completePage([tool("late-second")]) },
        { method: "tools/list", result: completePage([tool("current")]) },
      ],
    });
    const manager = f.own(new f.manager.McpManager());
    await manager.connect({ notices: httpConfig });
    const row = f.state.transports[0],
      identity = manager.details("notices").connectionId;
    assert.equal(manager.details("notices").notification, "active");
    const listener = row.sent.find((request) => request.method === "subscriptions/listen");
    const notify = () =>
      row.receive({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
        params: { _meta: { [subscriptionKey]: listener.id } },
      });
    notify();
    await until(
      f,
      () => row.sent.filter((request) => request.method === "tools/list").length === 2,
    );
    assert.equal(manager.tools().length, 0);
    notify();
    firstPage.resolve();
    await until(
      f,
      () => row.sent.filter((request) => request.method === "tools/list").length === 3,
    );
    notify();
    secondPage.resolve();
    await f.settle();
    assert.equal(manager.details("notices").status, "stale");
    assert.equal(manager.toolCatalog("notices").raw[0].name, "old");
    assert.equal((await manager.prepareTools()).length, 1);
    assert.equal(manager.toolCatalog("notices").raw[0].name, "current");
    assert.equal(manager.details("notices").connectionId, identity);
    const stopping = observe(manager.disable("notices"));
    listening.resolve();
    assert.equal((await stopping).value, true);
    notify();
    await f.settle();
    assert.equal(manager.details("notices").status, "disabled");
    assert.equal(manager.tools().length, 0);
  });
  await withSchemaFixture(async (f) => {
    const retirement = f.defer(),
      tools = [tool("ordinary")];
    f.planWorker();
    f.planTransport(modernPlan(tools, [], { closeGate: retirement }));
    const manager = f.own(new f.manager.McpManager());
    await manager.connect({ lifecycle: httpConfig });
    const original = manager.details("lifecycle").connectionId,
      row = f.state.transports[0];
    f.planTransport(modernPlan(tools));
    const reconnecting = observe(manager.reconnect("lifecycle"));
    await until(f, () => row.closeCalls === 1);
    assert.equal(manager.tools().length, 0);
    assert.equal(f.state.transports.length, 1);
    assert.equal(await manager.enable("lifecycle"), false);
    retirement.resolve();
    assert.equal((await reconnecting).value, true);
    assert.notEqual(manager.details("lifecycle").connectionId, original);
    assert.equal(f.state.transports.length, 2);
    assert.ok(row.drainCalls >= 1);
    assert.equal(await manager.disable("lifecycle"), true);
    await until(f, () => f.state.workers[0].exitConfirmed && f.state.workers[0].terminateConfirmed);
    assert.equal(manager.details("lifecycle").runtimeOverride, false);
    f.planWorker();
    f.planTransport(modernPlan(tools));
    assert.equal(await manager.enable("lifecycle"), true);
    assert.equal(manager.details("lifecycle").runtimeOverride, true);
    await manager.reconcileConfigs({ lifecycle: httpConfig });
    assert.equal(f.state.transports.length, 3);
    assert.equal(f.state.workers.length, 2);
    assert.ok(f.state.workers[1].epoch > f.state.workers[0].epoch);
    await manager.reconcileConfigs({});
    await until(f, () => f.state.workers[1].exitConfirmed && f.state.workers[1].terminateConfirmed);
    assert.equal(manager.listServers().length, 0);
    assert.equal(manager.tools().length, 0);
  });
  await withSchemaFixture(async (f) => {
    const retirement = f.defer();
    f.planWorker();
    f.planTransport(modernPlan([tool("ordinary")], [], { closeGate: retirement }));
    const manager = f.own(new f.manager.McpManager());
    await manager.connect({ held: httpConfig });
    const original = manager.details("held").connectionId,
      reconnecting = observe(manager.reconnect("held"));
    await until(f, () => f.state.transports[0].closeCalls === 1);
    await f.advance(2000);
    assert.equal((await reconnecting).value, false);
    assert.equal(manager.details("held").status, "close_failed");
    assert.equal(manager.details("held").connectionId, original);
    assert.equal(await manager.enable("held"), false);
    assert.equal(f.state.transports.length, 1);
    retirement.resolve();
    await f.settle();
    await f.expectDrainFailure(
      manager,
      (error) =>
        error instanceof AggregateError &&
        error.message === "MCP original resources close unconfirmed" &&
        error.errors.some(
          (nested) =>
            nested instanceof AggregateError && /resources failed to drain/i.test(nested.message),
        ),
      { kind: "retirement", row: f.state.transports[0] },
    );
  });
});

test("DDD23 S3 D: raw result original IDs, output schemas, ordered blocks and bounded Unicode view", async () => {
  await withSchemaFixture(async (f) => {
    const outputSchema = {
      type: "object",
      required: ["count"],
      additionalProperties: false,
      properties: { count: { type: "integer" } },
    };
    const typed = tool("typed", { outputSchema }),
      untyped = tool("raw");
    const original = {
      resultType: "complete",
      content: [
        { type: "text", text: "FIRST" },
        { type: "image", data: "AA==", mimeType: "image/png" },
        {
          type: "resource_link",
          name: "ordinary link",
          uri: "https://resource.example.invalid/unfetched",
          description: "link detail",
        },
        {
          type: "resource",
          resource: {
            uri: "file:///mcp-fixture/unread",
            text: "embedded original text",
            mimeType: "text/plain",
          },
        },
        { type: "audio", data: "AA==", mimeType: "audio/wav" },
        {
          type: "resource",
          resource: {
            uri: "https://resource.example.invalid/blob",
            blob: "AA==",
            mimeType: "application/octet-stream",
          },
        },
        { type: "ordinary_unimplemented", detail: "original unknown block" },
      ],
      structuredContent: { count: 1 },
    };
    const badOutput = {
      resultType: "complete",
      content: [{ type: "text", text: "actually responded" }],
      structuredContent: { count: "bad" },
    };
    const serverError = {
      resultType: "complete",
      content: [{ type: "text", text: "server reports an error; partial side effects may exist" }],
      structuredContent: { count: 2 },
      isError: true,
    };
    const inputRequired = {
      resultType: "input_required",
      content: [],
      reason: "unsupported interactive capability",
    };
    const huge = {
      resultType: "complete",
      content: [{ type: "text", text: "😀汉".repeat(20_000) }],
      structuredContent: { note: "original remains" },
    };
    f.planWorker();
    f.planTransport(
      modernPlan(
        [typed, untyped],
        [
          { method: "tools/call", result: original },
          { method: "tools/call", result: badOutput },
          { method: "tools/call", result: serverError },
          { method: "tools/call", result: inputRequired },
          {
            method: "tools/call",
            rpcError: { code: -32000, message: "ordinary remote failure", data: { partial: true } },
          },
          { method: "tools/call", result: huge },
        ],
      ),
    );
    const manager = f.own(new f.manager.McpManager());
    await manager.connect({ results: httpConfig });
    const typedName = manager
      .tools()
      .find((spec) => manager.resolveTool(spec.name).rawTool === "typed").name;
    const rawName = manager
      .tools()
      .find((spec) => manager.resolveTool(spec.name).rawTool === "raw").name;
    const identity = manager.resolveTool(typedName),
      options = {
        expectedConnectionId: identity.connectionId,
        expectedCatalogRevision: identity.catalogRevision,
        expectedSchemaEpoch: identity.schemaEpoch,
      };
    const accepted = await manager.callResult(typedName, "{}", 60_000, options);
    assert.equal(accepted.outcome, "succeeded");
    assert.equal(accepted.outputValidation, "valid");
    assert.deepEqual(plain(accepted.result.rawResult), original);
    assert.equal(accepted.requestId, accepted.result.requestId);
    assert.equal(
      accepted.requestId,
      f.state.transports[0].sent.find((row) => row.method === "tools/call").id,
    );
    const markers = [
      "FIRST",
      "图片原内容",
      "资源链接",
      "embedded original text",
      "音频原内容",
      "原二进制内容",
      "未支持的 MCP 内容类型",
      "结构化结果",
    ];
    let previous = -1;
    for (const marker of markers) {
      const index = accepted.output.indexOf(marker);
      assert.ok(index > previous, marker);
      previous = index;
    }
    const invalid = await manager.callResult(typedName, "{}");
    assert.equal(invalid.outcome, "unknown");
    assert.equal(invalid.outputValidation, "invalid");
    assert.deepEqual(plain(invalid.result.rawResult), badOutput);
    assert.ok(invalid.requestId > accepted.requestId);
    const failed = await manager.callResult(typedName, "{}");
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.result.isError, true);
    assert.match(failed.output, /^错误：/);
    const unsupported = await manager.callResult(rawName, "{}");
    assert.equal(unsupported.outcome, "unknown");
    assert.deepEqual(plain(unsupported.rawResult), inputRequired);
    const rpc = await manager.callResult(rawName, "{}");
    assert.equal(rpc.outcome, "unknown");
    assert.equal(rpc.rpcCode, -32000);
    assert.deepEqual(plain(rpc.rpcData), { partial: true });
    const large = await manager.callResult(rawName, "{}");
    assert.equal(large.outcome, "succeeded");
    assert.equal(large.outputValidation, "not_declared");
    assert.equal(large.result.rawResult.content[0].text, huge.content[0].text);
    assert.match(large.output, /已截断.*完整内容保留/s);
    noBrokenUnicode(large.output);
    const estimate = await f.load("packages/core/src/context/estimate.ts");
    assert.ok(Buffer.byteLength(large.output) <= 64 * 1024);
    assert.ok(
      estimate.estimateMessage({
        role: "tool",
        name: rawName,
        toolCallId: String(large.requestId),
        content: large.output,
      }) <= estimate.ITEM_LIMIT,
    );
    const calls = f.state.transports[0].sent.filter((row) => row.method === "tools/call");
    assert.equal(calls.length, 6);
    assert.equal(new Set(calls.map((row) => row.id)).size, 6);
    assert.ok(calls.slice(0, 3).every((row) => row.params.name === "typed"));
    assert.ok(calls.slice(3).every((row) => row.params.name === "raw"));
    assert.equal((await manager.callResult(typedName, '{"extra":1}')).outcome, "failed");
    assert.equal((await manager.callResult(typedName, "{broken")).outcome, "failed");
    const guardCause = new Error("original caller final guard refused");
    const guarded = await observe(
      manager.callResult(typedName, "{}", 60_000, {
        beforeSend: () => {
          throw guardCause;
        },
      }),
    );
    assert.equal(guarded.error, guardCause);
    assert.equal(f.state.transports[0].sent.filter((row) => row.method === "tools/call").length, 6);
    assert.deepEqual(plain(accepted.result.rawResult), original);
  });
  await withSchemaFixture(async (f) => {
    const same = [tool("ordinary")],
      changed = [tool("ordinary", { description: "actual semantic change" })];
    f.planWorker();
    f.planTransport({
      kind: "http",
      steps: [
        { method: "server/discover", result: discover },
        { method: "tools/list", result: completePage(same, 0) },
        { method: "tools/list", result: completePage(same, 0) },
        { method: "tools/list", result: completePage(same, 0) },
        {
          method: "tools/call",
          result: {
            resultType: "complete",
            content: [{ type: "text", text: "single original invocation" }],
          },
        },
        { method: "tools/list", result: completePage(changed, 0) },
      ],
    });
    const manager = f.own(new f.manager.McpManager());
    await manager.connect({ zero: httpConfig });
    const name = (await manager.prepareTools())[0].name,
      selection = manager.resolveTool(name);
    assert.equal(manager.tools().length, 1);
    assert.equal((await manager.callResult(name, "{}")).outcome, "succeeded");
    assert.equal((await manager.callResult(name, "{}")).outcome, "failed");
    assert.notEqual(manager.details("zero").catalogRevision, selection.catalogRevision);
    assert.equal(f.state.transports[0].sent.filter((row) => row.method === "tools/call").length, 1);
  });
  await withSchemaFixture(async (f) => {
    f.planWorker({ holdJobs: true });
    f.planTransport({
      kind: "http",
      steps: [
        { method: "server/discover", result: discover },
        { method: "tools/list", result: completePage([tool("ordinary")], 1000) },
      ],
    });
    const manager = f.own(new f.manager.McpManager()),
      connecting = observe(manager.connect({ expiry: httpConfig }));
    await until(f, () => f.state.workers[0]?.ready);
    const worker = f.state.workers[0];
    worker.deliver(0);
    assert.equal((await connecting).error, undefined);
    const name = manager.tools()[0].name,
      calling = observe(manager.callResult(name, "{}"));
    await until(f, () => worker.sent.length === 2);
    await f.advance(1000);
    worker.deliver(1);
    assert.equal((await calling).value.outcome, "failed");
    assert.equal(f.state.transports[0].sent.filter((row) => row.method === "tools/call").length, 0);
  });
});
