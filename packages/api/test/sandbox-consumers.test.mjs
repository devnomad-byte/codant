// DDD40 D: actual CLI/TUI consumers and shared protocol; ROOT alone runs after safety review.
// Host setup/daemon transport are RAM ports. No native setup, sandbox, subprocess or cleanup.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createSourceLoader, deferred, plain, sourceUrl, until } from "./fixtures/source-vm.mjs";

const { sourceGraph, inventory } = createSourceLoader();
const workspace = path.resolve("RAM sandbox workspace");
const root = path.resolve("RAM codant");
const uuid = "00000000-0000-4000-8000-000000000001";

function status(source = "daemon") {
  return {
    version: 1,
    source,
    dataRoot: root,
    platform: "win32",
    workspace,
    mode: "workspace-write",
    helper: { state: "missing", version: null, reason: "需要匹配的安装产物" },
    layout: { state: "inspected", reason: "只读目录检查" },
    setup: { state: "required", reason: "尚未初始化" },
    network: { mode: source === "offline" ? "unknown" : "off", ownerId: null, policyId: null },
    runtime: {
      ownerId: source === "offline" ? null : uuid,
      state: source === "offline" ? "unknown" : "open",
      active: 0,
      retained: 1,
      confirmed: 2,
    },
    treeClosure: "native_required",
    nativeVerification: "not_verified",
    nextStep: "安装匹配产物后，显式运行 codant sandbox setup。",
  };
}

function resources(source = "daemon", cursor) {
  return {
    version: 1,
    source,
    dataRoot: root,
    workspace,
    snapshotId: "a".repeat(64),
    data: [
      {
        id: cursor ? "execution-retained" : "sessions",
        kind: cursor ? "execution" : "directory",
        path: path.join(root, cursor ? "sandbox/runtime/retained" : "sessions"),
        purpose: cursor ? "原执行资源" : "原始对话",
        owner: cursor ? uuid : "SessionHistoryWriter",
        diskState: "present",
        retention: cursor ? "retained" : "history",
        phase: cursor ? "unknown" : null,
        reason: cursor ? "原进程树关闭未确认，保留" : "不按天数删除历史",
      },
    ],
    nextCursor: cursor ? null : "cGFnZTI",
  };
}

/** Real receipt projection only: filesystem, artifact and child/UAC are all RAM ports. */
async function setupFeedback(preflightCases) {
  const children = [];
  let closedArtifacts = 0;
  const broker = path.join(root, "native", "codant-windows-sandbox.exe");
  const setup = await sourceGraph(
    [["setupWindowsSandbox", "core/sandbox/windows-native-setup"]],
    new Map([
      [
        "node:fs/promises",
        {
          async mkdir(location) {
            assert.equal(location, root);
          },
          async lstat(location) {
            assert.equal(location, root);
            return { isSymbolicLink: () => false };
          },
          async realpath(location) {
            assert.equal(location, root);
            return root;
          },
        },
      ],
      [
        "node:child_process",
        {
          spawn(file, args, options) {
            assert.equal(file, broker);
            assert.deepEqual(plain(args), ["setup", root]);
            assert.equal(options.windowsHide, true);
            assert.deepEqual(plain(options.stdio), ["ignore", "pipe", "pipe"]);
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            children.push(child);
            return child;
          },
        },
      ],
      [
        sourceUrl("core/sandbox/windows-native-artifact"),
        {
          windowsNativeDirectory: () => path.dirname(broker),
          inspectWindowsNativeArtifact(directory) {
            assert.equal(directory, path.dirname(broker));
            return {
              broker,
              close() {
                closedArtifacts++;
              },
            };
          },
        },
      ],
    ]),
    { process: { platform: "win32", env: { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows" } } },
  );
  const cases = preflightCases ?? [
    ["cancelled", "elevation", "cancelled", "failed", /取消.*未开始/],
    ["not-started", "elevation", "launch_failed", "failed", /权限提升失败.*未开始/],
    ["partial", "network", "stage_failed", "unknown", /WFP 网络规则.*部分修改/],
    ["unknown", "verification", "completion_unconfirmed", "unknown", /安装结果核对.*部分修改/],
    [
      "configured",
      "verification",
      "complete",
      "completed",
      /已初始化.*Windows ACL.*不提供容器级全域写隔离/,
    ],
    ["missing", undefined, undefined, "unknown", /回执不完整.*部分修改/],
    ["spawn-failed", undefined, undefined, "failed", /执行器未启动.*未开始/],
  ];
  for (const [state, stage, reason, expected, message] of cases) {
    const previous = children.length;
    const pending = setup.setupWindowsSandbox(root);
    await until(() => children.length === previous + 1);
    const child = children.at(-1);
    if (state === "spawn-failed") child.emit("error", new Error("RAM spawn failure"));
    else child.emit("spawn");
    child.stderr.emit("data", Buffer.from("RAW_SETUP_DIAGNOSTIC_MUST_NOT_ESCAPE"));
    if (stage)
      child.stdout.emit(
        "data",
        Buffer.from(JSON.stringify({ version: 1, type: "setup-result", state, stage, reason })),
      );
    child.emit("close", state === "spawn-failed" ? -1 : 0);
    const result = await pending;
    assert.equal(result.state, expected, state);
    assert.match(result.message, message, state);
    assert.ok(!result.message.includes("RAW_SETUP_DIAGNOSTIC"));
    assert.equal(children.length, previous + 1, "one explicit setup never auto-retries");
    assert.equal(closedArtifacts, children.length, "each exact RAM artifact is closed");
  }
}

test("sandbox setup distinguishes bounded preflight causes without raw diagnostics", async () => {
  await setupFeedback([
    [
      "not-started",
      "preflight",
      "root_unavailable",
      "failed",
      /数据目录.*root_unavailable.*未开始/,
    ],
    [
      "not-started",
      "preflight",
      "identity_query_failed",
      "failed",
      /用户身份.*identity_query_failed.*未开始/,
    ],
    [
      "not-started",
      "preflight",
      "root_pin_failed",
      "failed",
      /原目录句柄.*root_pin_failed.*未开始/,
    ],
    [
      "not-started",
      "preflight",
      "credential_metadata_failed",
      "failed",
      /凭证文件元数据.*credential_metadata_failed.*未开始/,
    ],
    [
      "not-started",
      "preflight",
      "elevated_request_invalid",
      "failed",
      /提权初始化程序.*elevated_request_invalid.*未开始/,
    ],
    ["not-started", "preflight", "preflight_failed", "failed", /前置检查失败.*未开始/],
    ["not-started", "preflight", "UNTRUSTED_RAW_REASON", "unknown", /回执不完整.*部分修改/],
  ]);
});

async function renderFrame(t, text, columns, rows) {
  const require = createRequire(new URL("../../cli/package.json", import.meta.url));
  const React = require("react"),
    jsx = require("react/jsx-runtime"),
    ink = path.dirname(require.resolve("ink"));
  const [
    { default: renderToString },
    { default: Box },
    { default: Text },
    { default: stringWidth },
  ] = await Promise.all([
    import(pathToFileURL(path.join(ink, "render-to-string.js")).href),
    import(pathToFileURL(path.join(ink, "components/Box.js")).href),
    import(pathToFileURL(path.join(ink, "components/Text.js")).href),
    import(pathToFileURL(require.resolve("string-width")).href),
  ]);
  const stats = await sourceGraph([
    ["deriveWorkspaceDiffStats,summarizeWorkspaceDiffStats", "api/workspace-diff-stats"],
  ]);
  const view = await sourceGraph(
    [
      ["TuiView,fitScreenModel", "cli/tui/view"],
      ["computeLayout", "cli/tui/layout"],
    ],
    new Map([
      ["react", React],
      ["react/jsx-runtime", jsx],
      ["ink", { Box, Text }],
      ["string-width", { default: stringWidth }],
      ["@codant/api/workspace-diff-stats", stats],
    ]),
  );
  const model = view.fitScreenModel({
    layout: view.computeLayout({ columns, rows, hasMessages: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: workspace,
    version: "fixture",
    probe: { status: "ok" },
    messages: [{ id: 1, text, at: new Date(0) }],
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarmOpen: false,
    exitConfirm: false,
    screenReader: false,
  });
  const frame = renderToString(React.createElement(view.TuiView, { model }), { columns });
  assert.ok(frame.split("\n").length <= rows - 1);
  assert.ok(frame.split("\n").every((line) => stringWidth(line) <= columns));
  assert.ok(!frame.includes("\u202e"));
  t.diagnostic(
    `Actual sandbox transcript ${columns}x${rows}; native/daemon ports not executed:\n${frame}`,
  );
}

test("packaged setup reports readiness only after startup code registration retires", async (t) => {
  for (const kind of ["completed", "failed", "unknown", "cancelled", "system-cancelled"]) {
    await t.test(kind, async () => {
      const ready = deferred();
      const closed = deferred();
      const system = deferred();
      const pending = [];
      const calls = [];
      const terminal = new EventEmitter();
      const output = [];
      const errors = [];
      Object.assign(terminal, {
        platform: "win32",
        cwd: () => workspace,
        stdout: { write: (text) => output.push(text) },
        stderr: { write: (text) => errors.push(text) },
      });
      let signal;
      const host = await sourceGraph(
        [
          [
            "requestSandboxQuery,setupSandbox,sandboxStatusParamsSchema,sandboxResourcesParamsSchema",
            "api/sandbox",
          ],
        ],
        new Map([
          [sourceUrl("api/sandbox-diagnostics"), { SandboxDiagnostics: class {} }],
          [
            sourceUrl("api/task-query-client"),
            { requestSandboxQuery: () => assert.fail("not a query") },
          ],
          ["@codant/core/platform", { dataRoot: () => root }],
          [
            "@codant/core/sandbox",
            {
              async setupWindowsSandbox(directory) {
                assert.equal(directory, root);
                calls.push("system started");
                await system.promise;
                calls.push("configured and closed");
                return { state: "completed", message: "成立" };
              },
              SandboxRuntime: class {
                constructor(options) {
                  assert.equal(options.dataDirectory, root);
                  calls.push("owner captured");
                }
                recoverWindowsCodeRegistrationResult(current) {
                  signal = current;
                  calls.push("start registration");
                  return ready.promise;
                }
                drain() {
                  calls.push("drain");
                  return closed.promise;
                }
              },
            },
          ],
        ]),
        { __CODANT_STANDALONE__: true, process: terminal },
      );
      const cli = await sourceGraph(
        [["runSandboxCommand", "cli/sandbox-command"]],
        new Map([["@codant/api/sandbox", host]]),
        { process: terminal },
      );
      try {
        const operation = cli.runSandboxCommand(["setup", "--json"]);
        pending.push(operation);
        await until(() => calls.includes("system started"));
        if (kind === "system-cancelled") {
          terminal.emit("SIGINT");
          assert.deepEqual(output, []);
          system.resolve();
          assert.equal(await operation, 1);
          assert.deepEqual(calls, ["system started", "configured and closed"]);
          assert.equal(JSON.parse(output[0]).state, "failed");
          assert.equal(terminal.listenerCount("SIGINT"), 0);
          return;
        }
        system.resolve();
        await until(() => calls.includes("start registration"));
        assert.deepEqual(calls, [
          "system started",
          "configured and closed",
          "owner captured",
          "start registration",
        ]);
        assert.deepEqual(errors, ["[codant-setup-registering]\n"]);
        assert.deepEqual(output, []);
        if (kind === "cancelled") {
          terminal.emit("SIGINT");
          assert.equal(signal.aborted, true);
        }
        ready.resolve(
          kind === "failed" || kind === "unknown"
            ? { state: "failed", reason: "native_execution_failed" }
            : { state: "ready" },
        );
        await until(() => calls.includes("drain"));
        assert.deepEqual(output, []);
        if (kind === "unknown") closed.reject(new Error("private native failure"));
        else closed.resolve();
        assert.equal(await operation, kind === "completed" ? 0 : 1);
        const state = kind === "cancelled" ? "failed" : kind;
        const result = JSON.parse(output[0]);
        assert.equal(result.state, state);
        if (kind === "failed")
          assert.match(result.message, /\[checker-code\/native_execution_failed\]/);
        if (kind === "cancelled") assert.match(result.message, /\[checker-code\/cancelled\]/);
        if (kind === "unknown") {
          assert.match(result.message, /请勿重复启动/);
          assert.match(result.message, /\[checker-code\/close-unconfirmed\]/);
          assert.doesNotMatch(result.message, /native_execution_failed/);
        }
        assert.equal(terminal.listenerCount("SIGINT"), 0);
        assert.equal(
          errors.some((text) => text.includes("[codant-setup-unconfirmed]")),
          kind === "unknown",
        );
        assert.ok(!output.join("").includes("private native failure"));
      } finally {
        system.resolve();
        ready.resolve({ state: "failed", reason: "cancelled" });
        closed.resolve();
        await Promise.allSettled(pending);
      }
    });
  }
});

test("D: sandbox CLI/TUI share bounded diagnostics, explicit setup, original pages and visible unknown states", async (t) => {
  const protocol = await sourceGraph([
    [
      "sandboxStatusParamsSchema,sandboxResourcesParamsSchema,sandboxStatusResponseSchema,sandboxResourcesResponseSchema",
      "api/sandbox-protocol",
    ],
    ["createSandboxClient", "api/sandbox-client"],
  ]);
  const calls = [],
    output = [],
    errors = [];
  let current = true,
    queryFailure,
    held,
    setupCalls = 0,
    setupState = "completed";
  const rpcModule = await sourceGraph([["SandboxRequests", "api/sandbox-rpc"]]);
  const responses = new Map();
  let requestId = 0,
    closedReaders = 0;
  class RamDiagnostics {
    constructor(dataRoot, source) {
      assert.equal(dataRoot, root);
      this.source = source;
    }
    async status(params) {
      if (held) await held.promise;
      return { ...status(this.source), mode: params.mode ?? "workspace-write" };
    }
    async resources(params) {
      if (held) await held.promise;
      return resources(this.source, params.cursor);
    }
    async drain() {
      closedReaders++;
    }
  }
  const rpc = new rpcModule.SandboxRequests({
    diagnostics: new RamDiagnostics(root, "daemon"),
    version: "0.14",
    run(operation, onFailure) {
      void operation().catch(onFailure);
    },
    send(frame) {
      responses.get(frame.id).resolve(frame.result);
      responses.delete(frame.id);
      return true;
    },
    fail(id, code, message) {
      responses.get(id).reject(Object.assign(new Error(message), { code }));
      responses.delete(id);
    },
  });
  assert.equal(
    rpc.handle("not-a-request", "sandbox/setup", {}),
    false,
    "setup never has an RPC entry",
  );
  const connection = {
    isCurrent: () => current,
    async call(method, params) {
      calls.push({ method, params: plain(params) });
      if (queryFailure) throw queryFailure;
      const id = `ram-${++requestId}`,
        response = deferred();
      responses.set(id, response);
      assert.equal(rpc.handle(id, method, params), true);
      return response.promise;
    },
  };
  const client = protocol.createSandboxClient(connection);
  const hostPort = await sourceGraph(
    [
      [
        "requestSandboxQuery,setupSandbox,sandboxStatusParamsSchema,sandboxResourcesParamsSchema",
        "api/sandbox",
      ],
    ],
    new Map([
      [sourceUrl("api/sandbox-diagnostics"), { SandboxDiagnostics: RamDiagnostics }],
      [
        sourceUrl("api/task-query-client"),
        {
          requestSandboxQuery: async (method, params, dataDirectory) => {
            assert.equal(dataDirectory, undefined);
            return method === "sandbox/status" ? client.status(params) : client.resources(params);
          },
        },
      ],
      [
        "@codant/core/platform",
        {
          dataRoot: (directory) => {
            assert.equal(directory, undefined);
            return root;
          },
        },
      ],
      [
        "@codant/core/sandbox",
        {
          SandboxRuntime: class {
            constructor() {
              throw new Error("A source checkout must not start packaged registration");
            }
          },
          setupWindowsSandbox: async (directory) => {
            assert.equal(directory, root);
            setupCalls++;
            return {
              state: setupState,
              message:
                setupState === "completed" ? "RAM 初始化已确认" : "原生结果未确认，不能自动重试",
            };
          },
        },
      ],
    ]),
    { Error, AggregateError },
  );
  const cli = await sourceGraph(
    [
      ["runSandboxCommand", "cli/sandbox-command"],
      ["parseSandboxArgs", "cli/sandbox-args"],
      ["sandboxStatusText,sandboxResourcesText,sandboxResourcesNext", "cli/sandbox-status-view"],
    ],
    new Map([["@codant/api/sandbox", hostPort]]),
    {
      Error,
      process: {
        cwd: () => workspace,
        on() {},
        off() {},
        stdout: { write: (text) => output.push(text) },
        stderr: { write: (text) => errors.push(text) },
      },
    },
  );
  assert.equal(await cli.runSandboxCommand(["help"]), 0);
  assert.equal(calls.length, 0);
  assert.equal(await cli.runSandboxCommand(["setup", "--offline"]), 1);
  assert.equal(await cli.runSandboxCommand(["setup", "--helper", "untrusted"]), 1);
  assert.equal(setupCalls, 0);
  assert.equal(
    await cli.runSandboxCommand([
      "status",
      "--workspace",
      workspace,
      "--mode",
      "read-only",
      "--json",
    ]),
    0,
  );
  assert.equal(JSON.parse(output.at(-1)).mode, "read-only");
  assert.equal(setupCalls, 0);
  assert.equal(await cli.runSandboxCommand(["status", "--offline"]), 0);
  assert.match(output.at(-1), /运行中 未确认/);
  assert.match(output.at(-1), /原生平台验证：未验证/);
  assert.ok(!output.at(-1).includes("--mode full"));
  assert.equal(
    await cli.runSandboxCommand([
      "resources",
      "--workspace",
      workspace,
      "--limit",
      "1",
      "--offline",
      "--json",
    ]),
    0,
  );
  const firstPage = JSON.parse(output.at(-1));
  assert.equal(firstPage.data[0].retention, "history");
  assert.equal(
    await cli.runSandboxCommand([
      "resources",
      "--workspace",
      workspace,
      "--limit",
      "1",
      "--cursor",
      firstPage.nextCursor,
      "--offline",
      "--json",
    ]),
    0,
  );
  assert.equal(JSON.parse(output.at(-1)).data[0].phase, "unknown");
  assert.equal(closedReaders, 3, "each actual offline query closes its own diagnostic reader");
  assert.equal(await cli.runSandboxCommand(["resources", "--limit", "33"]), 1);
  assert.equal(await cli.runSandboxCommand(["status", "--workspace", "relative"]), 1);
  assert.equal(await cli.runSandboxCommand(["setup", "--json"]), 0);
  assert.equal(setupCalls, 1);
  setupState = "unknown";
  assert.equal(await cli.runSandboxCommand(["setup"]), 1);
  assert.equal(setupCalls, 2, "no automatic setup retry");
  queryFailure = Object.assign(new Error("method not found"), { code: -32601 });
  assert.equal(await cli.runSandboxCommand(["status"]), 1);
  assert.match(errors.at(-1), /daemon 不支持沙箱诊断/);
  assert.equal(
    calls.at(-1).method,
    "sandbox/status",
    "unsupported never substitutes an offline result",
  );
  queryFailure = undefined;
  assert.throws(() => cli.parseSandboxArgs("resources --workspace 'unfinished"));
  assert.equal(cli.parseSandboxArgs(`--workspace '${workspace}'`).kind, "status");

  let scene = {},
    sceneCurrent = true;
  const clientRef = { current: { connected: true, sandbox: client } };
  const hooks = await sourceGraph(
    [["useDaemonSandbox", "cli/tui/daemon-sandbox"]],
    new Map([
      ["react", { useRef: (value) => ({ current: value }), useMemo: (factory) => factory() }],
    ]),
    { Error, process: { cwd: () => workspace } },
  );
  const daemon = {
    sandbox: hooks.useDaemonSandbox(clientRef, () => {
      const owner = scene;
      return { owner, isCurrent: () => sceneCurrent && scene === owner };
    }),
  };
  held = deferred();
  const pending = daemon.sandbox.status();
  await assert.rejects(daemon.sandbox.resources(), /尚未完成/);
  await assert.rejects(client.resources(), (error) => error.code === -32040);
  scene = {};
  held.resolve();
  await assert.rejects(pending, /会话已改变/);
  held = undefined;
  current = false;
  await assert.rejects(daemon.sandbox.status(), /连接已改变/);
  current = true;
  clientRef.current.connected = false;
  await assert.rejects(daemon.sandbox.status(), /daemon 未连接/);
  clientRef.current.connected = true;
  sceneCurrent = true;

  const tui = await sourceGraph(
    [["runSandboxCommand", "cli/tui/sandbox-commands"]],
    new Map([["@codant/api/sandbox", hostPort]]),
    { Error, process: { cwd: () => workspace } },
  );
  const messages = [],
    composer = {
      text: "",
      clear() {
        this.text = "";
      },
    },
    composerRef = { current: composer };
  const command = (text) => {
    composer.text = text;
    assert.equal(
      tui.runSandboxCommand({
        text,
        daemon,
        composerRef,
        addMessage: (message) => messages.push(message),
      }),
      true,
    );
  };
  command("/sandbox setup");
  assert.equal(composer.text, "/sandbox setup");
  assert.equal(setupCalls, 2);
  command("/sandbox resources --offline");
  assert.equal(composer.text, "/sandbox resources --offline");
  command("/sandbox status");
  await until(() => messages.at(-1).includes("原生平台验证"));
  const statusMessage = messages.at(-1);
  assert.equal(composer.text, "");
  command(`/sandbox resources --workspace '${workspace}' --limit 1`);
  await until(() => messages.at(-1).includes("nextCursor"));
  const resourceMessage = messages.at(-1);
  const next = cli.sandboxResourcesNext(resources(), { workspace, limit: 1 }, { tui: true });
  const parsedNext = cli.parseSandboxArgs(next.slice("/sandbox".length).trim());
  assert.deepEqual(plain(parsedNext.params), { workspace, limit: 1, cursor: "cGFnZTI" });
  command(next);
  await until(() => messages.at(-1).includes("资源已到末页"));
  assert.match(messages.at(-1), /原进程树关闭未确认/);
  const suspicious = { ...status(), nextStep: "literal\u202einspection" };
  assert.ok(cli.sandboxStatusText(suspicious).includes("\\u202e"));
  const quotedWorkspace = workspace + "'quoted";
  const quotedNext = cli.sandboxResourcesNext(
    { ...resources(), workspace: quotedWorkspace },
    { workspace: quotedWorkspace, limit: 1 },
    { tui: true },
  );
  assert.equal(
    cli.parseSandboxArgs(quotedNext.slice("/sandbox".length).trim()).params.workspace,
    quotedWorkspace,
  );
  assert.equal(setupCalls, 2, "all read-only and TUI operations remain outside native setup");
  assert.equal(responses.size, 0, "all original RAM RPC replies settled");
  const disconnected = deferred(),
    disconnectDone = deferred(),
    sentAfterClose = [];
  let originalSignal;
  const originalRequest = new rpcModule.SandboxRequests({
    diagnostics: {
      async resources(params, signal) {
        originalSignal = signal;
        await disconnected.promise;
        return resources("daemon", params.cursor);
      },
    },
    version: "0.14",
    run(operation, onFailure) {
      void operation().catch(onFailure).finally(disconnectDone.resolve);
    },
    send(frame) {
      sentAfterClose.push(frame);
      return true;
    },
    fail(id, code) {
      assert.equal(id, "disconnect");
      assert.equal(code, -32040);
    },
  });
  assert.equal(originalRequest.handle("disconnect", "sandbox/resources", { limit: 1 }), true);
  await until(() => originalSignal !== undefined);
  originalRequest.dispose();
  assert.equal(
    originalSignal.aborted,
    true,
    "disconnect cancels the original resource enumeration",
  );
  disconnected.resolve();
  await disconnectDone.promise;
  assert.equal(
    sentAfterClose.length,
    0,
    "no successful late frame after original connection disposal",
  );

  const network = await sourceGraph(
    [["NetworkRequests", "api/network-rpc"]],
    new Map([
      [
        sourceUrl("api/protocol"),
        { DAILY_PROTOCOL_VERSION: "0.13", HUNT_PROTOCOL_VERSION: "0.12" },
      ],
    ]),
  );
  const networkOwner = {
    ownerId: uuid,
    policyId: "b".repeat(64),
    source: "RAM trusted configuration",
    policy: { mode: "off", allowed: [], denied: [] },
    commandCapability: {
      platform: "win32",
      availability: "runtime_dependent",
      reason: "windows_native_required",
    },
    snapshot: {
      state: "ready",
      port: 0,
      clients: 0,
      upstreams: 0,
      pendingDns: 0,
      unconfirmedResources: false,
    },
  };
  for (const version of ["0.14", "0.13", "0.11"]) {
    const frames = [];
    const query = new network.NetworkRequests({
      network: networkOwner,
      protocolVersion: version,
      send(frame) {
        frames.push(frame);
        return true;
      },
      close() {
        assert.fail("bounded network status must not close the connection");
      },
    });
    assert.equal(query.handle("capability", "network/status", {}), true);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].error, undefined);
    assert.equal(
      frames[0].result.metadata.commandCapability.reason,
      version === "0.14" ? "windows_native_required" : "windows_unavailable",
    );
    assert.equal(
      frames[0].result.metadata.commandCapability.availability,
      version === "0.14" ? "runtime_dependent" : "unavailable",
    );
  }
  await setupFeedback();
  await renderFrame(t, statusMessage, 120, 50);
  await renderFrame(t, resourceMessage, 40, 18);
  t.diagnostic(
    JSON.stringify({
      scope:
        "actual shared schemas/client/RPC/one-off offline wrapper, setup receipt projection and CLI/TUI; diagnostic source/setup FS+artifact+child/UAC/socket RAM; no native isolation claim",
      sourceInputs: inventory(),
    }),
  );
});
