// NEW S4 only. ROOT executes after the exact source/helper/vendor tuple is independently frozen.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { withMcpRuntimeFixture } from "./fixtures/mcp-runtime-loader.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const observations = new Map();
function observe(original) {
  const record = { original, settled: false };
  observations.set(original, record);
  record.observer = original.then(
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
const httpConfig = { url: "https://mcp.example.invalid/mcp", protocol_mode: "modern" };
const tool = (name, extra = {}) => ({
  name,
  description: "ordinary declaration",
  inputSchema: { type: "object" },
  ...extra,
});
const completePage = (tools, ttlMs = 60_000) => ({
  resultType: "complete",
  tools,
  ttlMs,
  cacheScope: "private",
});
function modernPlan(tools, extras = []) {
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
      ...extras,
    ],
  };
}
const callCount = (f) =>
  f.state.transports.flatMap((row) => row.sent).filter((row) => row.method === "tools/call").length;

// One ordinary config declaration proves the real shared strict parser/normalizer and credential references.
test(
  "DDD23 S4 A: actual configuration, finite credential snapshot and declared model surface",
  { timeout: 12_000 },
  async () => {
    await withMcpRuntimeFixture(async (f) => {
      const config = await f.load("packages/core/src/model/config.ts");
      const schema = await f.load("packages/core/src/mcp/user-config.ts");
      const normalize = await f.load("packages/core/src/mcp/manager-state.ts");
      const credentials = await f.load("packages/core/src/mcp/credentials.ts");
      assert.equal(config.mcpServerTableSchema, schema.mcpUserConfigSchema);
      assert.equal(Object.keys(schema.mcpUserConfigSchema.shape).length, 16);
      assert.deepEqual(
        Object.keys(schema.mcpUserConfigSchema.shape).sort(),
        [
          "command",
          "args",
          "env",
          "env_vars",
          "cwd",
          "url",
          "bearer_token_env_var",
          "http_headers",
          "env_http_headers",
          "startup_timeout_sec",
          "tool_timeout_sec",
          "protocol_mode",
          "enabled",
          "enabled_tools",
          "disabled_tools",
          "capacity_groups",
        ].sort(),
      );
      const text = [
        "[mcp_servers.local]",
        'command = "ordinary-server"',
        'args = ["--locale", "zh"]',
        'cwd = "/mcp-fixture"',
        'env_vars = ["MCP_DEMO_TOKEN"]',
        'env = { MODE = "demo", TOKEN_LIMIT = "64", TOKEN_COUNT = "2" }',
        "startup_timeout_sec = 2",
        "tool_timeout_sec = 3",
        'protocol_mode = "auto"',
        "enabled = false",
        'enabled_tools = ["read"]',
        'disabled_tools = ["write"]',
        "[mcp_servers.remote]",
        'url = "https://mcp.example.invalid/mcp"',
        'bearer_token_env_var = "MCP_DEMO_TOKEN"',
        'env_http_headers = { "X-Api-Key" = "MCP_DEMO_HEADER" }',
        'http_headers = { "X-Trace" = "' + "x".repeat(5000) + '" }',
        "enabled = false",
      ].join("\n");
      f.files.put("/mcp-fixture/config.toml", text);
      const parsed = config.parseUserConfig(text, "/mcp-fixture/config.toml");
      const loaded = await config.loadUserConfig("/mcp-fixture/config.toml");
      assert.equal(loaded.configSource, "/mcp-fixture/config.toml");
      assert.deepEqual(plain(loaded.mcpServers), plain(parsed.mcp_servers));
      const { createDefaultSwarm } = await f.load("packages/api/src/default-swarm.ts");
      const factory = await createDefaultSwarm("/mcp-fixture/data");
      let factoryClosing;
      f.ownAudit({ drain: () => factoryClosing });
      assert.equal(factory.swarm.mcpManager.configSource, loaded.configSource);
      assert.equal(factory.swarm.scoutRuntime.options.mcp, factory.swarm.mcpManager);
      assert.equal(factory.swarm.scoutRuntime.sessionMcp, factory.swarm.mcpManager);
      await f.settle();
      assert.equal(factory.swarm.mcpManager.listServers().length, 2);
      assert.ok(
        factory.swarm.mcpManager.listServers().every((entry) => entry.status === "disabled"),
      );
      factoryClosing = factory.close();
      await observe(factoryClosing).then((result) => {
        if (result.error) throw result.error;
      });
      assert.equal(factory.resourcesConfirmed, true);
      assert.equal(factory.hasActiveWork, false);
      assert.equal(f.intervals.size, 0);
      const baseline = normalize.normalizeMcpConfig(f.clone(parsed.mcp_servers.local));
      assert.ok(Object.isFrozen(baseline) && Object.isFrozen(baseline.env));
      assert.equal(baseline.env.TOKEN_LIMIT, "64");
      const environment = {
        MCP_DEMO_TOKEN: "finite-demo-secret",
        MCP_DEMO_HEADER: "finite-header-secret",
      };
      const snapshot = credentials.createMcpCredentialSnapshot(
        parsed.mcp_servers.remote,
        environment,
      );
      environment.MCP_DEMO_TOKEN = "changed-after-capture";
      assert.equal(snapshot.bearerToken, "finite-demo-secret");
      assert.equal(snapshot.headers["X-Api-Key"], "finite-header-secret");
      assert.equal(snapshot.projection.text("finite-demo-secret"), "[redacted]");
      assert.equal(JSON.stringify(parsed).includes("finite-demo-secret"), false);
      const rejected = [
        { command: "ordinary-server", env: { ACCESS_TOKEN: "demo-literal" } },
        { ...httpConfig, http_headers: { "X-Api-Key": "demo-literal" } },
        { ...httpConfig, env: { MODE: "wrong-transport" } },
        { command: "ordinary-server", cwd: "relative" },
        { command: "ordinary-server", typo_enabled: false },
      ];
      for (const value of rejected) {
        assert.equal(schema.mcpUserConfigSchema.safeParse(f.clone(value)).success, false);
        assert.throws(() => normalize.normalizeMcpConfig(f.clone(value)));
      }
      assert.throws(() =>
        config.parseUserConfig("[mcp_servers.x]\ncommand = [", "/mcp-fixture/config.toml"),
      );
      assert.throws(() =>
        config.parseUserConfig(
          '[mcp_servers.x]\ncommand = "ok"\ntypo = true',
          "/mcp-fixture/config.toml",
        ),
      );
      assert.equal(
        credentials.missingMcpCredentialReference(
          { ...httpConfig, bearer_token_env_var: "MISSING" },
          {},
        ),
        true,
      );
      f.planWorker();
      f.planTransport(
        modernPlan([
          tool("ordinary", {
            inputSchema: {
              type: "object",
              properties: { password: { type: "string" }, tokenCount: { type: "integer" } },
            },
          }),
          tool("leaking-description", { description: "contains finite-demo-secret" }),
          tool("leaking-default", {
            inputSchema: {
              type: "object",
              properties: { demo: { type: "string", default: "finite-demo-secret" } },
            },
          }),
        ]),
      );
      const manager = f.own(new f.manager.McpManager(undefined, loaded.configSource));
      await manager.connect({
        declarations: { ...httpConfig, bearer_token_env_var: "MCP_DEMO_TOKEN" },
      });
      const specs = await manager.prepareTools();
      assert.equal(manager.configSource, loaded.configSource);
      assert.equal(manager.toolCatalog("declarations").raw.length, 3);
      assert.equal(specs.length, 1);
      assert.equal(manager.resolveTool(specs[0].name).rawTool, "ordinary");
      assert.equal(JSON.stringify(specs).includes("finite-demo-secret"), false);
      assert.ok(Object.hasOwn(specs[0].parameters.properties, "password"));
      assert.ok(Object.hasOwn(specs[0].parameters.properties, "tokenCount"));
      await manager.connect({ missing: { ...httpConfig, bearer_token_env_var: "MISSING" } });
      assert.equal(manager.details("missing").status, "auth_required");
      assert.equal(f.state.transports.length, 1);
      assert.equal(callCount(f), 0);
    });
  },
);

// Real action/Manager/Connection; finite Bus retains the declared global action facts.
test(
  "DDD23 S4 B: original selection, held approval, full fingerprint and acquired result order",
  { timeout: 12_000 },
  async () => {
    await withMcpRuntimeFixture(async (f) => {
      const action = await f.load("packages/core/src/ant/mcp-action.ts");
      const raw = {
        resultType: "complete",
        content: [{ type: "text", text: "ordinary completed" }],
      };
      const changed = tool("mutate", { description: "ordinary revised declaration" });
      f.planWorker();
      f.planTransport(
        modernPlan(
          [tool("mutate")],
          [
            { method: "tools/call", result: raw },
            { method: "tools/call", result: raw },
            { method: "tools/call", result: raw },
            { method: "tools/list", result: completePage([changed]) },
          ],
        ),
      );
      const manager = f.own(new f.manager.McpManager(undefined, "/mcp-fixture/config.toml"));
      await manager.connect({ action: { ...httpConfig, bearer_token_env_var: "MCP_DEMO_TOKEN" } });
      const name = manager.tools()[0].name,
        bus = f.host.makeBus(),
        approvals = [],
        captured = [];
      let held;
      const deps = {
        bus,
        ...f.host.executionPorts(bus, "confirm"),
        id: "ant-runtime",
        workspaceRoot: "/mcp-fixture",
        signal: undefined,
        authority: f.host.makeAuthority(bus),
        mcp: manager,
        grants: new Map(),
        approvalHandler: f.guard(async (request) => {
          assert.ok(approvals.length < 8);
          approvals.push(request);
          if (held) await held.promise;
          return "approved_for_session";
        }),
      };
      const makeCapture = () => ({
        mcpSelection: manager.resolveTool(name),
        mcpProjection: manager.captureToolProjection(manager.resolveTool(name)),
        mcpCallId: "finite-call-" + captured.length,
        capture: f.guard((result) => {
          captured.push(result);
          f.host.trace.push({ kind: "capture" });
        }),
        captureHook: f.guard(() => assert.fail("MCP capture must not acquire a hook")),
        persist: f.guard(async () => {
          f.host.trace.push({ kind: "persist" });
        }),
      });
      const undeclared = await action.executeMcpActionResult(
        deps,
        name,
        "{}",
        "task-runtime",
        1,
        "confirm",
      );
      assert.equal(undeclared.isError, true);
      assert.match(undeclared.output, /本轮/);
      assert.equal(approvals.length, 0);
      assert.equal(callCount(f), 0);
      assert.match(
        action.preflightMcpAction(manager, name, "{}", {
          ...makeCapture(),
          mcpSelection: {
            ...manager.resolveTool(name),
            schemaEpoch: manager.resolveTool(name).schemaEpoch + 1,
          },
        }),
        /schema|身份/,
      );
      const args = JSON.stringify({
        apiKey: "finite-demo-secret",
        tokenCount: 2,
        note: "😀".repeat(6000) + "A",
      });
      const before = args;
      for (const parameters of [args, args, args.slice(0, -3) + 'B"}']) {
        const result = await action.executeMcpActionResult(
          deps,
          name,
          parameters,
          "task-runtime",
          1,
          "confirm",
          makeCapture(),
        );
        assert.equal(result.isError, false);
        assert.equal(result.mcpAudit.outcome, "succeeded");
      }
      assert.equal(args, before);
      assert.equal(callCount(f), 3);
      assert.equal(approvals[0].execution.fingerprint, approvals[1].execution.fingerprint);
      assert.notEqual(approvals[0].execution.fingerprint, approvals[2].execution.fingerprint);
      assert.equal(approvals[1].execution.grantId, approvals[0].approvalId);
      assert.equal(approvals[2].execution.grantId, undefined);
      assert.equal(approvals[0].preview, approvals[2].preview);
      for (const request of approvals) {
        assert.ok(Buffer.byteLength(request.preview) <= 16 * 1024);
        assert.ok(request.preview.includes("截断"));
        assert.equal(request.preview.includes("\ufffd"), false);
        assert.equal(request.preview.includes("finite-demo-secret"), false);
        assert.ok(
          request.preview.includes("catalogRevision") &&
            request.preview.includes("schemaEpoch") &&
            request.preview.includes("config.toml"),
        );
      }
      assert.deepEqual(
        f.host.trace
          .filter((row) =>
            ["action-enter", "capture", "persist", "action-settle"].includes(row.kind),
          )
          .map((row) => row.kind),
        Array.from({ length: 3 }, () => [
          "action-enter",
          "capture",
          "persist",
          "action-settle",
        ]).flat(),
      );
      const old = manager.resolveTool(name);
      held = f.defer();
      const waiting = observe(
        action.executeMcpActionResult(
          deps,
          name,
          "{}",
          "task-runtime",
          1,
          "confirm",
          makeCapture(),
        ),
      );
      await f.settle();
      assert.equal(approvals.length, 4);
      assert.equal(callCount(f), 3);
      f.state.workers[0].exit(1);
      await f.settle();
      f.planWorker();
      assert.equal(await manager.refresh("action"), true);
      const current = manager.resolveTool(name);
      assert.notEqual(current.catalogRevision, old.catalogRevision);
      assert.ok(current.schemaEpoch > old.schemaEpoch);
      held.resolve();
      const rejected = await waiting;
      assert.equal(rejected.value.isError, true);
      assert.match(rejected.value.output, /审批期间变化/);
      assert.equal(callCount(f), 3);
      assert.equal(bus.actions.size, 3);
      assert.ok([...bus.actions.values()].every((row) => row.outcome === "succeeded"));
    });
  },
);

const neutralResult = (calls = [], text = "ordinary final") => ({
  text,
  toolCalls: calls,
  finishReason: calls.length ? "tool_use" : "stop",
  usage: { inputTokens: 2, outputTokens: 1 },
  model: "finite-model",
});
const streamEvents = (calls = []) => [
  ...calls.map((call) => ({ kind: "tool-call", call })),
  { kind: "text-delta", text: calls.length ? "" : "ordinary final" },
  { kind: "finish", reason: calls.length ? "tool_use" : "stop" },
];
async function until(f, predicate) {
  for (let step = 0; step < 128; step++) {
    if (predicate()) return;
    await f.settle();
  }
  assert.fail("finite original operation did not reach its observed state");
}
async function loopDeps(f, kind, manager, model, bus, action, prepare) {
  const executionPorts = f.host.executionPorts(bus, "auto");
  const { ImageFiles } = await f.load("packages/core/src/ant/image-files.ts");
  const imageFiles = f.ownAudit(new ImageFiles());
  return {
    rootTaskId: "task-runtime",
    imageFiles,
    imageDirectory: "/mcp-fixture/images",
    imageScope: {},
    caste: "worker",
    modelClient: model,
    budgetOwner: undefined,
    workspaceRoot: "/mcp-fixture",
    limits: { maxTurns: 3 },
    maxToolRounds: 3,
    memory: undefined,
    memoryWorkspaceRoot: "/mcp-fixture",
    mailbox: undefined,
    mailboxPath: undefined,
    signal: undefined,
    readFileState: { verify: f.guard(async () => []) },
    tools: { turnSearch: undefined, writeDomainContext: f.guard(() => undefined) },
    assertCurrent: f.guard(() => bus.assertExecution("task-runtime", "ant-runtime", 1)),
    resolveAlias: f.guard(async () => undefined),
    getMode: f.guard(() => "auto"),
    toolSpecs: prepare,
    skillMessagesFor: f.guard(async () => []),
    skillMessagesAreCurrent: f.guard(() => true),
    projectSkillHistory: f.guard((history) => history.slice()),
    observeSkillRequest: f.guard(() => []),
    depositSkillTrail: f.guard(() => {}),
    gitContext: f.guard(async () => undefined),
    executeTool: f.guard(async (...args) =>
      action.executeMcpActionResult(
        {
          bus,
          ...executionPorts,
          id: "ant-runtime",
          workspaceRoot: "/mcp-fixture",
          signal: undefined,
          approvalHandler: undefined,
          authority: f.host.makeAuthority(bus),
          mcp: manager,
          grants: new Map(),
        },
        args[0],
        args[1],
        args[2],
        args[3],
        "auto",
        kind === "message" ? args[5] : args[4],
      ),
    ),
  };
}
async function runLoop(f, kind, deps, history, persist, observations = new WeakMap()) {
  if (kind === "message") {
    const { runWorkerMessage } = await f.load("packages/core/src/ant/worker-message.ts");
    return runWorkerMessage(
      deps,
      {
        taskId: "task-runtime",
        sessionId: "session-runtime",
        generation: 1,
        text: "ordinary request",
        history,
        projectDoc: { content: "finite project document" },
        persistMailbox: persist,
      },
      { emit: f.guard(() => {}) },
    );
  }
  const { runWorkerTask } = await f.load("packages/core/src/ant/worker-task.ts");
  return runWorkerTask(
    deps,
    "task-runtime",
    { title: "ordinary request", acceptance: "ordinary final" },
    1,
    { history, observations, persistHistory: persist },
    { emit: f.guard(() => {}) },
  );
}

// Both original model loops use the final request subset and recheck authority after actual freshness IO.
test(
  "DDD23 S4 C: two real model rounds, adopted subset, await freshness and first partial-call persistence",
  { timeout: 12_000 },
  async () => {
    for (const kind of ["message", "task"])
      await withMcpRuntimeFixture(async (f) => {
        const action = await f.load("packages/core/src/ant/mcp-action.ts"),
          round = await f.load("packages/core/src/ant/mcp-round.ts");
        const records = [],
          history = [],
          record = await f.load("packages/core/src/ant/history-record.ts");
        f.planWorker();
        f.planTransport(
          modernPlan(
            [tool("round")],
            kind === "task"
              ? [
                  {
                    method: "tools/call",
                    result: {
                      resultType: "complete",
                      content: [{ type: "text", text: "ordinary acquired" }],
                    },
                  },
                ]
              : [],
          ),
        );
        const manager = f.own(new f.manager.McpManager());
        await manager.connect({
          rounds: { ...httpConfig, bearer_token_env_var: "MCP_DEMO_TOKEN" },
        });
        const name = manager.tools()[0].name,
          call = {
            callId: "finite-round-call",
            name,
            arguments: '{"apiKey":"finite-demo-secret","tokenCount":2}',
          };
        const model = f.host.makeModel(
          kind === "message"
            ? [{ events: streamEvents([call]) }, { events: streamEvents() }]
            : [{ result: neutralResult([call]) }, { result: neutralResult() }],
        );
        let prepared = 0;
        const prepare = f.guard(async () => {
          prepared++;
          const captured = await round.prepareMcpRound(manager, "worker");
          return kind === "message" ? { ...captured, tools: [] } : captured;
        });
        const bus = f.host.makeBus(),
          deps = await loopDeps(f, kind, manager, model, bus, action, prepare);
        const persist = f.guard(async () => {
          const batch = history.map((message, index) =>
            record.recordOf(message, message.role, { id: "finite-record-" + index, createdAt: 1 }),
          );
          const text = JSON.stringify(batch);
          assert.equal(text.includes("finite-demo-secret"), false);
          records.push(text);
        });
        const result = await runLoop(f, kind, deps, history, persist);
        assert.equal(
          kind === "message" ? result.reply : result.kind,
          kind === "message" ? "ordinary final" : "answer",
        );
        assert.equal(prepared, 2);
        assert.equal(model.requests.length, 2);
        assert.equal(callCount(f), kind === "message" ? 0 : 1);
        assert.equal(bus.actions.size, kind === "message" ? 0 : 1);
        assert.equal(model.requests[0].tools?.length ?? 0, kind === "message" ? 0 : 1);
        assert.ok(records.length > 0);
        assert.equal(call.arguments.includes("finite-demo-secret"), true);
        const answer = history.find((message) => message.role === "tool");
        assert.ok(answer);
        if (kind === "message") assert.match(answer.content, /本轮实际模型声明/);
        const scout = await round.prepareMcpRound(manager, "scout");
        assert.equal(scout.tools.length, 0);
        assert.equal(scout.selections.size, 0);
      });
    for (const kind of ["message", "task"])
      await withMcpRuntimeFixture(async (f) => {
        const action = await f.load("packages/core/src/ant/mcp-action.ts"),
          round = await f.load("packages/core/src/ant/mcp-round.ts");
        const gate = f.defer();
        f.planWorker();
        const plan = modernPlan(
          [tool("held")],
          [{ method: "tools/list", gate, result: completePage([tool("held")]) }],
        );
        plan.steps[1].result = completePage([tool("held")], 0);
        f.planTransport(plan);
        const manager = f.own(new f.manager.McpManager());
        await manager.connect({ held: httpConfig });
        const bus = f.host.makeBus(),
          model = f.host.makeModel([]),
          deps = await loopDeps(
            f,
            kind,
            manager,
            model,
            bus,
            action,
            f.guard(async () => round.prepareMcpRound(manager, "worker")),
          );
        const running = observe(
          runLoop(
            f,
            kind,
            deps,
            [],
            f.guard(async () => {}),
          ),
        );
        await until(
          f,
          () =>
            f.state.transports[0].sent.filter((item) => item.method === "tools/list").length === 2,
        );
        bus.current = false;
        gate.resolve();
        const stopped = await running;
        assert.ok(stopped.error instanceof Error);
        assert.match(stopped.error.message, /authority lost/);
        assert.equal(model.requests.length, 0);
        assert.equal(callCount(f), 0);
        assert.equal(bus.actions.size, 0);
      });
    for (const kind of ["message", "task"])
      await withMcpRuntimeFixture(async (f) => {
        const action = await f.load("packages/core/src/ant/mcp-action.ts"),
          round = await f.load("packages/core/src/ant/mcp-round.ts");
        const record = await f.load("packages/core/src/ant/history-record.ts"),
          history = [],
          first = [];
        f.planWorker();
        f.planTransport(modernPlan([tool("partial")]));
        const manager = f.own(new f.manager.McpManager());
        await manager.connect({
          partial: { ...httpConfig, bearer_token_env_var: "MCP_DEMO_TOKEN" },
        });
        const call = {
          callId: "finite-partial-call",
          name: manager.tools()[0].name,
          arguments: '{"apiKey":"finite-demo-secret"}',
        };
        const failure = new Error("ordinary finite model response failure");
        const model = f.host.makeModel(
          kind === "message"
            ? [{ events: [{ kind: "tool-call", call }], error: failure }]
            : [{ partial: neutralResult([call]), error: failure }],
        );
        const bus = f.host.makeBus(),
          deps = await loopDeps(
            f,
            kind,
            manager,
            model,
            bus,
            action,
            f.guard(async () => round.prepareMcpRound(manager, "worker")),
          );
        const persist = f.guard(async () => {
          const text = JSON.stringify(
            history.map((message, index) =>
              record.recordOf(message, message.role, { id: "partial-" + index, createdAt: 1 }),
            ),
          );
          assert.equal(text.includes("finite-demo-secret"), false);
          first.push(text);
        });
        const stopped = await observe(runLoop(f, kind, deps, history, persist));
        assert.equal(stopped.error, failure);
        await persist(); // The original finisher consumes the original partial assistant facts.
        assert.ok(
          history.some(
            (message) => message.role === "assistant" && message.toolCalls?.[0] === call,
          ),
        );
        assert.equal(
          first.some((text) => text.includes("finite-partial-call")),
          true,
        );
        assert.equal(callCount(f), 0);
        assert.equal(bus.actions.size, 0);
        assert.equal(model.requests.length, 1);
      });
  },
);

async function auditConsumer(f, kind, bus) {
  const historyModule = await f.load("packages/core/src/ant/history-manager.ts");
  const abort = new AbortController();
  if (kind === "session") {
    const { SessionHistoryWriter } = await f.load(
      "packages/core/src/ant/session-history-writer.ts",
    );
    const history = [],
      writer = f.ownAudit(new SessionHistoryWriter("/mcp-fixture/sessions", "session-runtime"));
    const entry = {
      session: { id: "session-runtime", workspaceRoot: "/mcp-fixture", history },
      persistedMessages: 0,
      persistedContext: false,
      historyWriter: writer,
      execution: f.host.makeLease(bus),
    };
    return {
      history,
      observations: new WeakMap(),
      abort,
      path: "/mcp-fixture/sessions/session-runtime.jsonl",
      closePath: "/mcp-fixture/sessions/session-runtime.jsonl",
      entry,
      persist: f.guard(() =>
        historyModule.appendSessionHistory(
          "/mcp-fixture/sessions",
          "session-runtime",
          entry,
          abort.signal,
        ),
      ),
      recover: f.guard(() =>
        historyModule.appendClosingSessionHistory(
          "/mcp-fixture/sessions",
          "session-runtime",
          entry,
        ),
      ),
      identity: (message) => historyModule.envelopesOf([message])[0].id,
    };
  }
  const { ScoutTaskHistory } = await f.load("packages/api/src/scout-task-history.ts");
  const owner = f.ownAudit(
    new ScoutTaskHistory(bus, undefined, kind === "memory" ? undefined : "/mcp-fixture/task-data"),
  );
  await owner.recoverPending();
  const original = owner.begin(
    "task-runtime",
    "/mcp-fixture",
    f.host.makeLease(bus),
    "ant-runtime",
    1,
  );
  const source = await f.load("packages/core/src/ant/history-source.ts");
  const path = "/mcp-fixture/task-data/task-history/task-runtime.jsonl";
  return {
    ...original,
    owner,
    abort,
    path,
    closePath: source.historySegmentPath(path, {
      sequence: 1,
      day: new f.Date().toISOString().slice(0, 10),
    }),
    persist: f.guard(original.persistHistory),
    recover: f.guard(() => owner.close("task-runtime", true)),
    identity: (message) => historyModule.envelopesOf([message])[0].id,
  };
}

// Both real append consumers preserve one safe raw response and release memory only on original confirmation.
test(
  "DDD23 S4 D: raw audit, two append consumers, original failed capture and bounded Unicode view",
  { timeout: 12_000 },
  async () => {
    for (const kind of ["session", "task", "memory"])
      await withMcpRuntimeFixture(async (f) => {
        const action = await f.load("packages/core/src/ant/mcp-action.ts"),
          audit = await f.load("packages/core/src/ant/mcp-audit.ts");
        const redaction = await f.load("packages/core/src/mcp/redaction.ts"),
          estimate = await f.load("packages/core/src/context/estimate.ts");
        const once = redaction.createMcpProjection(["abc", "ab", "[red", "red"]);
        assert.equal(once.text("abc ab [red"), "[redacted] [redacted] [redacted]");
        const publicFields = once.json({
          tokenCount: 2,
          tokenizer: "ordinary",
          signature: "public proof",
          accessToken: "ordinary credential",
          apiKey: "ordinary credential",
          "X-Api-Key": "ordinary credential",
        }).value;
        assert.equal(publicFields.tokenCount, 2);
        assert.equal(publicFields.tokenizer, "ordinary");
        assert.equal(publicFields.signature, "public proof");
        assert.equal(publicFields.accessToken, "[redacted]");
        assert.equal(publicFields.apiKey, "[redacted]");
        assert.equal(publicFields["X-Api-Key"], "[redacted]");
        const raw = {
          resultType: "complete",
          content: [
            { type: "text", text: "first finite-demo-secret" },
            {
              type: "resource",
              resource: {
                uri: "file:///mcp-fixture/unread",
                text: "embedded finite-demo-secret",
                mimeType: "text/plain",
              },
            },
            {
              type: "image",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV0kAAAAASUVORK5CYII=",
              mimeType: "image/png",
            },
            { type: "text", text: "last 😀汉".repeat(2000) },
          ],
          structuredContent: {
            count: "ordinary invalid output",
            apiKey: "finite-demo-secret",
            tokenCount: 2,
            tokenizer: "ordinary",
            signature: "public proof",
          },
        };
        const untouched = JSON.stringify(raw);
        f.planWorker();
        f.planTransport(
          modernPlan(
            [
              tool("audit", {
                outputSchema: {
                  type: "object",
                  required: ["count"],
                  properties: { count: { type: "integer" } },
                },
              }),
            ],
            [{ method: "tools/call", result: raw }],
          ),
        );
        const manager = f.own(new f.manager.McpManager(undefined, "/mcp-fixture/config.toml"));
        await manager.connect({ audit: { ...httpConfig, bearer_token_env_var: "MCP_DEMO_TOKEN" } });
        const name = manager.tools()[0].name,
          selection = manager.resolveTool(name),
          projection = manager.captureToolProjection(selection);
        const bus = f.host.makeBus(),
          authority = f.host.makeAuthority(bus),
          consumer = await auditConsumer(f, kind, bus);
        const images = await f.load("packages/core/src/ant/mcp-image-history.ts");
        const { ImageFiles } = await f.load("packages/core/src/ant/image-files.ts");
        const imageOwner =
          kind === "memory" ? undefined : { files: f.ownAudit(new ImageFiles()), scope: {} };
        const imageSessionId = kind === "session" ? "session-runtime" : "task-runtime";
        const call = {
          callId: "finite-audit-call",
          name,
          arguments: '{"apiKey":"finite-demo-secret","tokenCount":2}',
        };
        audit.registerMcpCall(call, projection);
        consumer.history.push({ role: "assistant", content: "ordinary call", toolCalls: [call] });
        let acquired, message;
        const capture = {
          mcpSelection: selection,
          mcpProjection: projection,
          mcpCallId: call.callId,
          capture: f.guard((result) => {
            if (acquired) {
              assert.equal(result, acquired);
              return;
            }
            acquired = result;
            message = { role: "tool", toolCallId: call.callId, name, content: result.output };
            audit.attachMcpAudit(message, result.mcpAudit);
            consumer.history.push(message);
            consumer.observations.set(message, {
              kind: "tool-result",
              mcp: {
                actionId: result.mcpAudit.actionId,
                outcome: result.mcpAudit.outcome,
                requestId: result.mcpAudit.requestId,
              },
            });
          }),
          captureHook: f.guard(() => assert.fail("unexpected MCP hook")),
          persist: f.guard(async () => {
            if (imageOwner)
              await images.storeMcpImageRefs(
                message,
                imageSessionId,
                "/mcp-fixture/mcp-images",
                imageOwner,
              );
            await consumer.persist();
          }),
        };
        const deps = {
          bus,
          ...f.host.executionPorts(bus, "auto"),
          authority,
          mcp: manager,
          id: "ant-runtime",
          workspaceRoot: "/mcp-fixture",
          signal: undefined,
          approvalHandler: undefined,
          grants: new Map(),
        };
        const closeFailure = new Error("ordinary original raw close unconfirmed");
        if (kind !== "memory")
          f.files.plan({
            operation: "close",
            suffix: consumer.closePath,
            contains: '"mcpAudit"',
            error: closeFailure,
          });
        const originalOperation = action.executeMcpActionResult(
          deps,
          name,
          call.arguments,
          "task-runtime",
          1,
          "auto",
          capture,
        );
        const completed = await observe(originalOperation);
        assert.equal(JSON.stringify(raw), untouched);
        assert.ok(acquired && message);
        assert.equal(
          acquired.mcpAudit.requestId,
          f.state.transports[0].sent.find((row) => row.method === "tools/call").id,
        );
        assert.equal(acquired.mcpAudit.outcome, "unknown");
        assert.equal(acquired.mcpAudit.outputValidation, "invalid");
        assert.equal(acquired.mcpAudit.response.content.length, raw.content.length);
        assert.equal(acquired.mcpAudit.response.structuredContent.tokenCount, 2);
        assert.equal(JSON.stringify(acquired).includes("finite-demo-secret"), false);
        assert.ok(estimate.estimateText(acquired.output) <= estimate.ITEM_LIMIT);
        assert.equal(acquired.output.includes("\ufffd"), false);
        assert.equal(
          /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(
            acquired.output,
          ),
          false,
        );
        const originalSafe = audit.readMcpAudit(message),
          record = await f.load("packages/core/src/ant/history-record.ts");
        const encode = () =>
          record.recordOf(message, "tool", {
            id: consumer.identity(message),
            createdAt: 1,
          });
        const safeBeforeEncode = JSON.stringify(originalSafe);
        let encoded;
        if (kind === "memory") {
          assert.throws(encode, /MCP 图片附件引用未确认/);
          assert.equal(message.contentParts, undefined);
        } else {
          encoded = encode();
          assert.notEqual(encoded.mcpAudit, originalSafe);
          assert.deepEqual(encoded.mcpAudit, images.projectMcpImageAudit(message, originalSafe));
          const ref = message.contentParts.find((part) => part.type === "imageRef").image;
          const bytes = Buffer.from(raw.content[2].data, "base64");
          assert.equal(ref.version, 1);
          assert.equal(ref.sourceSessionId, imageSessionId);
          assert.equal(ref.mime, raw.content[2].mimeType);
          assert.equal(ref.sizeBytes, bytes.length);
          assert.equal(ref.sha256, createHash("sha256").update(bytes).digest("hex"));
          const actualBytes = f.files.nodes.get(
            "/mcp-fixture/mcp-images/attachments/" + imageSessionId + "/" + ref.file,
          ).bytes;
          assert.equal(actualBytes.toString("base64"), raw.content[2].data);
          const expectedResponse = {
            ...originalSafe.response,
            content: originalSafe.response.content.map((block, index) =>
              index === 2 ? { ...block, data: { type: "imageRef", image: ref } } : block,
            ),
          };
          assert.deepEqual(
            plain(encoded.mcpAudit),
            plain({ ...originalSafe, response: expectedResponse }),
          );
          assert.equal(JSON.stringify(encoded).includes(raw.content[2].data), false);
        }
        assert.equal(audit.readMcpAudit(message), originalSafe);
        assert.equal(JSON.stringify(originalSafe), safeBeforeEncode);
        assert.ok(audit.readMcpAudit(message).response);
        if (kind === "memory") {
          assert.ok(completed.error instanceof Error);
          assert.equal(
            completed.error.message,
            "MCP 图片附件引用未确认；原结果与owner保留，未落盘图片像素。",
          );
          assert.equal(observations.get(originalOperation).error, completed.error);
          assert.equal(audit.hasUnconfirmedMcpCapture(authority), true);
          await f.retainCaptureFailure({
            authority,
            result: acquired,
            operation: originalOperation,
            cause: completed.error,
            capture,
            bus,
            owned: consumer.owner,
            consumer,
            message,
            raw,
          });
          assert.equal(audit.readMcpAudit(message).responseSaved, undefined);
          assert.ok(audit.readMcpAudit(message).response);
          assert.equal(f.files.trace.filter((row) => row.operation === "open").length, 0);
        } else {
          assert.ok(completed.error instanceof Error);
          assert.equal(completed.error.cause, closeFailure);
          assert.equal(audit.hasUnconfirmedMcpCapture(authority), true);
          assert.equal(audit.readMcpAudit(message), originalSafe);
          assert.equal(audit.readMcpAudit(message).responseSaved, undefined);
          const blocked = await action.executeMcpActionResult(
            deps,
            name,
            "{}",
            "task-runtime",
            1,
            "auto",
            capture,
          );
          assert.equal(blocked.isError, true);
          assert.match(blocked.output, /保存|未确认/);
          assert.equal(callCount(f), 1);
          if (kind === "session") assert.ok(consumer.entry.pendingHistory?.payload);
          consumer.abort.abort();
          await consumer.recover();
          f.files.assertRecovered(closeFailure);
          assert.equal(audit.hasUnconfirmedMcpCapture(authority), false);
          assert.equal(audit.readMcpAudit(message).response, undefined);
          assert.equal(
            audit.readMcpAudit(message).responseSaved.recordId,
            consumer.identity(message),
          );
          const { HistorySource } = await f.load("packages/core/src/ant/history-source.ts");
          const source = await HistorySource.open(consumer.path);
          let sourceClosing;
          f.ownAudit({ drain: () => sourceClosing });
          let text = "";
          for await (const line of source.lines()) text += line.raw;
          sourceClosing = source.close();
          await sourceClosing;
          const rows = text
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
          assert.equal(text.includes("finite-demo-secret"), false);
          const saved = rows.find((row) => row.mcpAudit);
          assert.equal(saved.mcpAudit.requestId, acquired.mcpAudit.requestId);
          assert.deepEqual(saved.mcpAudit.response, plain(encoded.mcpAudit.response));
          assert.equal(rows.filter((row) => row.mcpAudit?.response !== undefined).length, 1);
          if (kind === "task") {
            const assistant = rows.find((row) => row.role === "assistant");
            assert.equal(
              JSON.stringify(assistant.message),
              JSON.stringify(assistant.envelope.message),
            );
            assert.equal(saved.message.mcpAudit, undefined);
            assert.equal(saved.envelope.message.mcpAudit, undefined);
            assert.deepEqual(Object.keys(saved.observation.mcp).sort(), [
              "actionId",
              "outcome",
              "requestId",
            ]);
          }
        }
        assert.equal(callCount(f), 1);
        assert.equal(bus.actions.size, 1);
        assert.equal([...bus.actions.values()][0].outcome, "unknown");
      });
    await withMcpRuntimeFixture(async (f) => {
      const action = await f.load("packages/core/src/ant/mcp-action.ts"),
        audit = await f.load("packages/core/src/ant/mcp-audit.ts");
      f.planWorker();
      f.planTransport(
        modernPlan(
          [tool("capture")],
          [
            {
              method: "tools/call",
              result: {
                resultType: "complete",
                content: [{ type: "text", text: "ordinary acquired safe object" }],
              },
            },
          ],
        ),
      );
      const manager = f.own(new f.manager.McpManager());
      await manager.connect({ capture: httpConfig });
      const name = manager.tools()[0].name,
        bus = f.host.makeBus(),
        authority = f.host.makeAuthority(bus),
        failure = new Error("ordinary synchronous capture failed");
      let original;
      const capture = {
        mcpSelection: manager.resolveTool(name),
        mcpProjection: manager.captureToolProjection(manager.resolveTool(name)),
        mcpCallId: "capture-failed",
        capture: f.guard((result) => {
          original = result;
          throw failure;
        }),
        captureHook: f.guard(() => {}),
        persist: f.guard(async () => assert.fail("unacquired message must not persist")),
      };
      const deps = {
        bus,
        ...f.host.executionPorts(bus, "auto"),
        authority,
        mcp: manager,
        id: "ant-runtime",
        workspaceRoot: "/mcp-fixture",
        signal: undefined,
        approvalHandler: undefined,
        grants: new Map(),
      };
      const originalOperation = action.executeMcpActionResult(
        deps,
        name,
        "{}",
        "task-runtime",
        1,
        "auto",
        capture,
      );
      const stopped = await observe(originalOperation);
      assert.equal(stopped.error, failure);
      assert.ok(original.mcpAudit.response);
      assert.equal(audit.hasUnconfirmedMcpCapture(authority), true);
      const refused = await action.executeMcpActionResult(
        deps,
        name,
        "{}",
        "task-runtime",
        1,
        "auto",
        capture,
      );
      assert.equal(refused.isError, true);
      assert.equal(callCount(f), 1);
      assert.equal(bus.actions.size, 1);
      assert.equal([...bus.actions.values()][0].outcome, "unknown");
      assert.equal(original.mcpAudit.response.content[0].text, "ordinary acquired safe object");
      await f.retainCaptureFailure({
        authority,
        result: original,
        operation: originalOperation,
        cause: failure,
        capture,
        bus,
      });
      // No message was acquired, so the same original graph remains unconfirmed.
    });
  },
);
