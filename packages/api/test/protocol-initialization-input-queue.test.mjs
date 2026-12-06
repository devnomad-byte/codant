// S3h: actual ConnectionProtocol and strict schemas. Only fixed source/compiler reads.
// Approval registration, initialization and response callbacks are finite RAM records.
// No connection, daemon, filesystem mutation, timers, socket, model or cleanup is loaded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript"),
  zod = require("zod");
assert.equal(ts.version, "5.9.3");
const context = createContext(
  { TextEncoder, Error, TypeError },
  {
    codeGeneration: { strings: false, wasm: false },
  },
);
const allowed = new Set(
  [
    "protocol-initialization",
    "daily-protocol",
    "permission-ceiling-protocol",
    "hunt-artifact-protocol",
    "hunt-protocol",
    "mcp-protocol",
    "exec-protocol",
    "session-input-protocol",
    "network-protocol",
    "session-queue-protocol",
    "daily-input-protocol",
    "submission-protocol",
    "image-input-protocol",
    "session-event-protocol",
    "session-handshake",
    "memory-usage-protocol",
    "desktop-protocol",
    "command-rule-protocol",
    "model-capacity-protocol",
    "task-history-protocol",
    "task-change-protocol",
  ].map((name) => new URL(`../src/${name}.ts`, import.meta.url).href),
);
const core = new URL("../../core/src/context/file-attachment-schema.ts", import.meta.url).href;
allowed.add(core);
const coreAliases = new Map(
  [
    ["@codant/core/file-attachment", core],
    ["@codant/core/memory-usage", "../../core/src/context/memory-usage-schema.ts"],
    ["@codant/core/desktop/grant-schema", "../../core/src/desktop/grant-schema.ts"],
    ["@codant/core/command-rules/schema", "../../core/src/sandbox/command-rule-schema.ts"],
    ["@codant/core/task-history", "../../core/src/context/task-history-schema.ts"],
    ["@codant/core/task-change", "../../core/src/context/task-change-schema.ts"],
  ].map(([name, path]) => [name, new URL(path, import.meta.url).href]),
);
for (const url of coreAliases.values()) allowed.add(url);
const tuiHandshake = new URL("../../cli/src/tui/daemon-handshake.ts", import.meta.url).href;
allowed.add(tuiHandshake);
const cache = new Map();
const z = new SyntheticModule(
  Object.keys(zod),
  function () {
    for (const [key, value] of Object.entries(zod)) this.setExport(key, value);
  },
  { context },
);
function load(url) {
  if (cache.has(url)) return cache.get(url);
  assert.ok(allowed.has(url), `Unreviewed protocol import: ${url}`);
  const source = readFileSync(new URL(url), "utf8");
  assert.ok(source.length <= 64 * 1024);
  const compiled = ts.transpileModule(source, {
    fileName: url,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const module = new SourceTextModule(compiled, {
    context,
    identifier: url,
    importModuleDynamically() {
      assert.fail("Dynamic imports are forbidden");
    },
  });
  cache.set(url, module);
  return module;
}
const main = load(new URL("../src/protocol-initialization.ts", import.meta.url).href);
await main.link((name, parent) => {
  if (name === "zod") return z;
  if (coreAliases.has(name)) return load(coreAliases.get(name));
  assert.ok(name.startsWith("./") && name.endsWith(".js"), `External import forbidden: ${name}`);
  return load(new URL(name.replace(/\.js$/u, ".ts"), parent.identifier).href);
});
await main.evaluate({ timeout: 1000 });
assert.equal(context.process, undefined);
assert.equal(context.setTimeout, undefined);
const schema = main.namespace;
const queue = load(new URL("../src/session-queue-protocol.ts", import.meta.url).href).namespace;
const plain = (value) => JSON.parse(JSON.stringify(value));
const complete = {
  runtime: true,
  history: true,
  shutdown: true,
  submission: true,
  queries: true,
  skills: true,
  mcp: true,
  exec: true,
  imageInput: true,
  network: true,
  huntPlan: true,
  huntArtifacts: true,
  fileSuggestions: true,
  fileInput: true,
  init: true,
  taskPlan: true,
  sessionPlan: true,
  sessionUsage: true,
  workspaceDiff: true,
  taskObservation: true,
  permissionCeiling: true,
  inputQueue: true,
  memoryUsage: true,
  desktop: true,
  commandRules: true,
  modelCapacity: true,
  taskHistory: true,
  taskChanges: true,
};
function fixture(available = complete) {
  const state = { approvalFailure: undefined };
  const replies = [],
    failures = [],
    registered = [],
    initialized = [];
  const protocol = new schema.ConnectionProtocol({
    instanceId: "ram-instance",
    available: () => (typeof available === "function" ? available(protocol) : available),
    connectApprovals: () => {
      if (state.approvalFailure !== undefined) throw state.approvalFailure;
      registered.push("original-approval-owner");
    },
    onInitialized: () =>
      initialized.push({
        version: protocol.version,
        legacyVersion: protocol.legacyVersion,
        nonInteractive: protocol.nonInteractive,
      }),
    send: (value) => {
      replies.push(value);
      return true;
    },
    fail: (id, code, message) => failures.push({ id, code, message }),
    failOperation: (id, error) => failures.push({ id, error }),
  });
  return { protocol, replies, failures, registered, initialized, state };
}
const versionBoundCapabilities = (protocol) => ({
  ...complete,
  permissionCeiling: protocol.legacyVersion === "0.13",
});
const request = { protocolVersion: "0.14", requestPermissionCeiling: true };

test("S3h strict .14 selects default noninteractive once, while only an explicit initial false is interactive", () => {
  for (const explicit of [undefined, false]) {
    const f = fixture(versionBoundCapabilities);
    f.protocol.initialize("first", {
      ...request,
      ...(explicit === undefined ? {} : { nonInteractive: explicit }),
    });
    assert.equal(f.protocol.initialized, true);
    assert.equal(f.protocol.version, "0.14");
    assert.equal(f.protocol.legacyVersion, "0.13");
    assert.equal(f.protocol.nonInteractive, explicit ?? true);
    assert.equal(f.protocol.permissionCeilingEnabled, true);
    assert.equal(f.failures.length, 0);
    assert.equal(f.registered.length, 1);
    assert.deepEqual(f.initialized, [
      { version: "0.14", legacyVersion: "0.13", nonInteractive: explicit ?? true },
    ]);
    assert.ok(schema.initializeInputQueueResponseSchema.safeParse(f.replies[0].result).success);
    const original = plain(f.replies[0]);
    f.protocol.initialize("repeat", { ...request, nonInteractive: !(explicit ?? true) });
    assert.equal(f.failures[0].code, -32003);
    assert.equal(f.protocol.nonInteractive, explicit ?? true);
    assert.equal(f.replies.length, 1);
    assert.deepEqual(plain(f.replies[0]), original);
    assert.equal(f.registered.length, 1);
    assert.equal(f.initialized.length, 1);
  }
});

test("S3h incomplete queue owners reject .14 before approval registration and old strict requests retain their behavior", () => {
  for (const available of [
    { ...complete, inputQueue: false },
    { ...complete, permissionCeiling: false },
  ]) {
    const f = fixture((protocol) => ({
      ...available,
      permissionCeiling: protocol.legacyVersion === "0.13" && available.permissionCeiling,
    }));
    f.protocol.initialize("unavailable", request);
    assert.equal(f.protocol.initialized, false);
    assert.equal(f.protocol.version, "0.1");
    assert.equal(f.protocol.legacyVersion, "0.1");
    assert.equal(f.failures[0].code, -32001);
    assert.equal(f.replies.length, 0);
    assert.equal(f.registered.length, 0);
    f.protocol.initialize("supported", { protocolVersion: "0.13" });
    assert.equal(f.protocol.initialized, true);
    assert.equal(f.protocol.version, "0.13");
  }
  const registration = fixture(versionBoundCapabilities);
  const failure = new Error("RAM original approval owner unavailable");
  registration.state.approvalFailure = failure;
  registration.protocol.initialize("owner-failed", request);
  assert.equal(registration.failures[0].error, failure);
  assert.equal(registration.protocol.initialized, false);
  assert.equal(registration.protocol.version, "0.1");
  assert.equal(registration.protocol.nonInteractive, false);
  assert.equal(registration.replies.length, 0);
  registration.state.approvalFailure = undefined;
  registration.protocol.initialize("old-retry", { protocolVersion: "0.13" });
  assert.equal(registration.protocol.initialized, true);
  assert.equal(registration.protocol.version, "0.13");
  assert.equal(registration.registered.length, 1);
  for (const params of [
    { protocolVersion: "0.14" },
    { ...request, requestPermissionCeiling: false },
    { ...request, nonInteractive: "false" },
  ]) {
    const f = fixture();
    f.protocol.initialize("invalid", params);
    assert.equal(f.protocol.initialized, false);
    assert.equal(f.failures.length, 1);
    assert.equal(f.registered.length, 0);
  }
  const legacy = fixture();
  legacy.protocol.initialize("new-field", {
    protocolVersion: "0.13",
    requestPermissionCeiling: true,
    nonInteractive: false,
  });
  assert.equal(legacy.failures[0].code, -32602);
  assert.equal(legacy.protocol.initialized, false);
  legacy.protocol.initialize("old-request", {
    protocolVersion: "0.13",
    requestPermissionCeiling: true,
  });
  assert.equal(legacy.protocol.version, "0.13");
  assert.equal(legacy.protocol.legacyVersion, "0.13");
  assert.equal(legacy.protocol.nonInteractive, false);
  assert.equal(legacy.protocol.permissionCeilingEnabled, true);
  assert.ok(schema.initializeCeilingResponseSchema.safeParse(legacy.replies[0].result).success);
  for (const version of ["0.1", "0.12"]) {
    const f = fixture();
    f.protocol.initialize("legacy", { protocolVersion: version });
    assert.equal(f.protocol.legacyVersion, version);
    assert.equal(f.protocol.nonInteractive, false);
    assert.equal(f.protocol.permissionCeilingEnabled, false);
  }
});

test("S3h .14 capabilities inherit the actual filtered .13 set and add only available queue methods with required ceiling metadata", () => {
  for (const available of [
    complete,
    {
      ...complete,
      skills: false,
      exec: false,
      imageInput: false,
      taskObservation: false,
      fileInput: false,
    },
    { ...complete, inputQueue: false },
    { ...complete, permissionCeiling: false },
  ]) {
    const old = Array.from(schema.capabilitiesForProtocol("0.13", available));
    const current = Array.from(schema.capabilitiesForProtocol("0.14", available));
    const extra =
      available.inputQueue && available.permissionCeiling
        ? Array.from(queue.INPUT_QUEUE_METHODS)
        : [];
    assert.deepEqual(current, [...old, ...extra]);
    assert.equal(new Set(current).size, current.length);
    for (const method of queue.INPUT_QUEUE_METHODS) assert.equal(old.includes(method), false);
  }
  const f = fixture();
  f.protocol.initialize("complete", request);
  const response = plain(f.replies[0].result);
  for (const method of [
    "session/send-files",
    "session/init",
    "task/observe",
    "session/usage",
    "session/workspaceDiff",
    "session/input",
    "session/inputUpload/open",
  ])
    assert.ok(response.capabilities.includes(method), method);
  assert.ok(response.huntPlan);
  assert.ok(response.permissionCeiling);
  assert.ok(schema.initializeInputQueueResponseSchema.safeParse(response).success);
  assert.equal(schema.initializeCeilingResponseSchema.safeParse(response).success, false);
  delete response.permissionCeiling;
  assert.equal(schema.initializeInputQueueResponseSchema.safeParse(response).success, false);
});

test("S5a actual new and saved strict .13 initializers negotiate only after explicit schema and version rejections", async () => {
  // The protocol barrel contributes only these actual re-exports to this client. No DTO is mocked.
  const protocolBarrel = new SourceTextModule(
    `
    export * from "./protocol-initialization.js";
    export { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
    export { HUNT_PROTOCOL_VERSION } from "./hunt-protocol.js";
    export { NETWORK_PROTOCOL_VERSION } from "./network-protocol.js";
    export { IMAGE_PROTOCOL_VERSION } from "./session-input-protocol.js";
    export { EXEC_PROTOCOL_VERSION } from "./exec-protocol.js";
  `,
    { context, identifier: new URL("../src/protocol.ts", import.meta.url).href },
  );
  const handshake = load(new URL("../src/session-handshake.ts", import.meta.url).href);
  const link = (name, parent) => {
    if (name === "zod") return z;
    if (coreAliases.has(name)) return load(coreAliases.get(name));
    if (name === "@codant/api/session-handshake") return handshake;
    if (name === "./protocol.js") return protocolBarrel;
    assert.ok(name.startsWith("./") && name.endsWith(".js"), `External import forbidden: ${name}`);
    return load(new URL(name.replace(/\.js$/u, ".ts"), parent.identifier).href);
  };
  await handshake.link(link);
  await handshake.evaluate({ timeout: 1000 });
  const tui = load(tuiHandshake);
  await tui.link(link);
  await tui.evaluate({ timeout: 1000 });
  const legacySource = readFileSync(
    new URL("./fixtures/protocol-initialization-v13-class.txt", import.meta.url),
    "utf8",
  );
  assert.ok(legacySource.length < 8 * 1024);
  const legacy = new SourceTextModule(
    ts.transpileModule(legacySource, {
      fileName: "protocol-initialization-v13-fixture.ts",
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText,
    {
      context,
      identifier: new URL("../src/protocol-initialization-v13-fixture.ts", import.meta.url).href,
      importModuleDynamically() {
        assert.fail("Dynamic legacy imports are forbidden");
      },
    },
  );
  await legacy.link(link);
  await legacy.evaluate({ timeout: 1000 });
  class RpcReplyError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  const unsupported = (error) => error instanceof RpcReplyError && error.code === -32001;
  const invalid = (error) => error instanceof RpcReplyError && error.code === -32602;
  const calls = (Protocol) => {
    const requests = [],
      responses = [],
      errors = [],
      registered = [];
    const protocol = new Protocol({
      instanceId: "ram-s5a",
      available: () => complete,
      connectApprovals: () => registered.push(true),
      onInitialized() {},
      send: (value) => {
        responses.push(value);
        return true;
      },
      fail: (id, code, message) => errors.push({ id, code, message }),
      failOperation: (id, error) => {
        throw error;
      },
    });
    return {
      requests,
      responses,
      errors,
      registered,
      protocol,
      async call(method, params) {
        assert.equal(method, "daemon/initialize");
        assert.ok(
          requests.length < 18,
          "Only the exact bounded compatibility sequence is permitted",
        );
        requests.push(plain(params));
        const id = String(requests.length);
        protocol.initialize(id, params);
        const error = errors.find((value) => value.id === id);
        if (error) throw new RpcReplyError(error.code, error.message);
        const response = responses.find((value) => value.id === id);
        assert.ok(response, "The RAM transport requires an explicit response");
        return response.result;
      },
    };
  };
  const negotiate = handshake.namespace.negotiateSessionProtocol;
  // Exact modern opt-in prefixes, in their actual order; the final base request is separate.
  const prefix = [
    {
      requestMemoryUsage: true,
      requestModelCapacity: true,
      requestTaskHistory: true,
      requestTaskChanges: true,
    },
    { requestModelCapacity: true, requestTaskHistory: true, requestTaskChanges: true },
    { requestMemoryUsage: true, requestTaskHistory: true, requestTaskChanges: true },
    { requestTaskHistory: true, requestTaskChanges: true },
    { requestMemoryUsage: true, requestModelCapacity: true, requestTaskChanges: true },
    { requestModelCapacity: true, requestTaskChanges: true },
    { requestMemoryUsage: true, requestTaskChanges: true },
    { requestTaskChanges: true },
    { requestMemoryUsage: true, requestModelCapacity: true, requestTaskHistory: true },
    { requestModelCapacity: true, requestTaskHistory: true },
    { requestMemoryUsage: true, requestTaskHistory: true },
    { requestTaskHistory: true },
    { requestMemoryUsage: true, requestModelCapacity: true },
    { requestModelCapacity: true },
    { requestMemoryUsage: true },
  ].map((fields) => ({ ...request, ...fields, nonInteractive: true }));
  assert.equal(prefix.length, 15);
  const base = { ...request, nonInteractive: true };
  const modern = calls(schema.ConnectionProtocol);
  const newest = await negotiate(modern, () => true, unsupported, {
    isInvalidInitializeParams: invalid,
  });
  assert.equal(newest.protocolVersion, "0.14");
  assert.equal(newest.supportsInputQueue, true);
  assert.equal(modern.protocol.nonInteractive, true);
  assert.deepEqual(modern.requests, [prefix[0]]);
  assert.equal(newest.supportsMemoryUsage, true);
  assert.equal(newest.supportsTaskChanges, true);
  assert.equal(newest.supportsTaskHistory, true);
  assert.equal(newest.supportsModelCapacity, true);
  assert.equal(newest.supportsDesktop, false);
  assert.equal(newest.supportsCommandRules, false);
  for (const [key, value] of Object.entries(newest))
    if (key.startsWith("supports"))
      assert.equal(value, key !== "supportsDesktop" && key !== "supportsCommandRules", key);
  const interactive = calls(schema.ConnectionProtocol);
  const tuiResult = await tui.namespace.negotiateDaemonProtocol(
    interactive,
    () => true,
    unsupported,
    invalid,
  );
  assert.equal(tuiResult.supportsInputQueue, true);
  assert.equal(interactive.protocol.nonInteractive, false);
  assert.equal(tuiResult.supportsDesktop, true);
  assert.equal(tuiResult.supportsCommandRules, true);
  assert.deepEqual(interactive.requests, [
    {
      ...prefix[0],
      nonInteractive: false,
      requestDesktop: true,
      requestCommandRules: true,
    },
  ]);
  const old = calls(legacy.namespace.ConnectionProtocol);
  const result = await negotiate(old, () => true, unsupported, {
    isInvalidInitializeParams: invalid,
  });
  assert.deepEqual(old.requests, [
    ...prefix,
    base,
    { protocolVersion: "0.14" },
    { protocolVersion: "0.13" },
  ]);
  assert.equal(old.requests.length, 18);
  assert.deepEqual(
    old.errors.map(({ code }) => code),
    [...Array(16).fill(-32602), -32001],
  );
  assert.equal(old.registered.length, 1);
  assert.equal(result.protocolVersion, "0.13");
  assert.equal(result.supportsInputQueue, false);
  assert.equal(result.supportsDailyTools, true);
  assert.equal(result.supportsFileInput, true);

  // These are explicit finite RAM transport outcomes, never timers, sockets or actual retries.
  for (const failure of [
    new Error("RAM timeout or disconnect"),
    { code: -32602, message: "untrusted code object" },
  ]) {
    let count = 0;
    await assert.rejects(
      negotiate(
        {
          call: async () => {
            count++;
            throw failure;
          },
        },
        () => true,
        unsupported,
        { isInvalidInitializeParams: invalid },
      ),
      (error) => error === failure,
    );
    assert.equal(count, 1);
  }
  let malformedCalls = 0;
  await assert.rejects(
    negotiate(
      {
        call: async () => {
          malformedCalls++;
          return {};
        },
      },
      () => true,
      unsupported,
      { isInvalidInitializeParams: invalid },
    ),
    /初始化响应无效/,
  );
  assert.equal(malformedCalls, 1);
  for (const probe of ["success", "schema-rejected", "timeout"]) {
    let count = 0;
    const probeFailure =
      probe === "schema-rejected"
        ? new RpcReplyError(-32602, "Invalid params")
        : new Error("RAM probe timeout");
    await assert.rejects(
      negotiate(
        {
          call: async (method, params) => {
            assert.equal(method, "daemon/initialize");
            count++;
            if (count <= 15) {
              assert.deepEqual(plain(params), prefix[count - 1]);
              throw new RpcReplyError(-32602, "Invalid params");
            }
            if (count === 16) {
              assert.deepEqual(plain(params), base);
              throw new RpcReplyError(-32602, "Invalid params");
            }
            assert.equal(count, 17, "An ambiguous probe must never send .13");
            assert.deepEqual(plain(params), { protocolVersion: "0.14" });
            if (probe !== "success") throw probeFailure;
            return newest.initialization;
          },
        },
        () => true,
        unsupported,
        { isInvalidInitializeParams: invalid },
      ),
      (error) =>
        probe === "success"
          ? error instanceof Error &&
            /unconfirmed input-queue initialization probe/u.test(error.message)
          : error === probeFailure,
    );
    assert.equal(count, 17);
  }
  assert.equal(context.process, undefined);
  assert.equal(context.setTimeout, undefined);
});

test("S6 activation wires the complete original consumer gate and preserves explicit interactive initialization", () => {
  // Connection/factory/client entry points are read as AST evidence, never executed. This is
  // capability wiring plus actual protocol execution, not socket, approval-owner or IPC E2E.
  const source = (relative) => {
    const url = new URL(relative, import.meta.url);
    const text = readFileSync(url, "utf8");
    assert.ok(text.length < 64 * 1024);
    return ts.createSourceFile(url.href, text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
  };
  const nodes = (root, predicate) => {
    const found = [];
    const visit = (node) => {
      if (predicate(node)) found.push(node);
      ts.forEachChild(node, visit);
    };
    visit(root);
    return found;
  };
  const one = (root, predicate) => {
    const found = nodes(root, predicate);
    assert.equal(found.length, 1, "The original wiring must have exactly one matching source");
    return found[0];
  };
  const property = (root, name) =>
    one(root, (node) => ts.isPropertyAssignment(node) && node.name.getText() === name);
  const compact = (node) => node.getText().replace(/\s+/gu, "");
  const connection = source("../src/connection.ts");
  const available = property(connection, "available");
  assert.equal(
    compact(property(available.initializer, "inputQueue").initializer),
    "inputQueue.supported&&swarm.inputCoordinator?.supportsInputQueue===true",
  );
  const coordinator = source("../src/session-queue-coordinator.ts");
  const support = one(
    coordinator,
    (node) => ts.isGetAccessorDeclaration(node) && node.name.getText() === "supportsInputQueue",
  );
  assert.equal(
    compact(one(support.body, ts.isReturnStatement).expression),
    "this.ready&&this.#deps.guidance!==undefined",
  );
  const factory = source("../src/default-swarm.ts");
  const coordinatorConstruction = one(
    factory,
    (node) => ts.isNewExpression(node) && node.expression.getText() === "SessionQueueCoordinator",
  );
  assert.equal(
    property(coordinatorConstruction.arguments[0], "guidance").initializer.getText(),
    "inputGuidance",
  );
  assert.match(
    compact(property(factory, "createGuidanceConsumer").initializer),
    /inputGuidance\.create\(identity\)/u,
  );

  // Existing control authority remains a separate live owner check. Read only these existing
  // gates; this group never creates approvals, grants, sessions or models.
  const rpc = source("../src/session-queue-rpc.ts");
  assert.match(compact(property(rpc, "eligible").initializer), /&&!host\.nonInteractive$/u);
  const run = one(
    connection,
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "run",
  );
  assert.match(
    compact(run),
    /protocol\.nonInteractive\?approvals\.runNonInteractive\(ownerId,operation\):approvals\.run\(ownerId,operation\)/u,
  );
  const controls = source("../src/session-input-control.ts");
  const assertOwner = one(
    controls,
    (node) => ts.isMethodDeclaration(node) && node.name.getText() === "#assertOwner",
  );
  assert.match(compact(assertOwner), /!this\.#deps\.eligible\(\)/u);
  assert.match(compact(assertOwner), /assertInteractiveOwner\(this\.#deps\.ownerId\)/u);
  const entryModes = [
    "../../cli/src/tui/daemon-handshake.ts",
    "../../vscode/src/bridge-client.ts",
  ].map((path) => {
    const entry = source(path);
    const call = one(
      entry,
      (node) =>
        ts.isCallExpression(node) && node.expression.getText() === "negotiateSessionProtocol",
    );
    const mode = property(call.arguments[3], "nonInteractive").initializer;
    assert.equal(mode.kind, ts.SyntaxKind.FalseKeyword);
    return false;
  });

  // Finite RAM capability ports model the two statically checked producers, without claiming
  // to start either one. Missing RPC owner, unavailable store, or absent guidance rejects .14.
  for (const [rpcReady, ready, consumer] of [
    [false, true, true],
    [true, false, true],
    [true, true, false],
    [true, true, true],
  ]) {
    const enabled = rpcReady && ready && consumer;
    const f = fixture({ ...complete, inputQueue: enabled });
    f.protocol.initialize("activate", request);
    assert.equal(f.protocol.initialized, enabled);
    assert.equal(f.registered.length, enabled ? 1 : 0);
    if (!enabled) {
      assert.equal(f.failures[0].code, -32001);
      assert.equal(f.replies.length, 0);
      continue;
    }
    assert.equal(f.protocol.version, "0.14");
    assert.equal(f.protocol.nonInteractive, true);
    for (const method of queue.INPUT_QUEUE_METHODS)
      assert.ok(f.replies[0].result.capabilities.includes(method));
    f.protocol.initialize("cannot-upgrade", { ...request, nonInteractive: false });
    assert.equal(f.failures[0].code, -32003);
    assert.equal(f.protocol.nonInteractive, true);
  }
  for (const nonInteractive of entryModes) {
    const f = fixture(complete);
    f.protocol.initialize("interactive-entry", { ...request, nonInteractive });
    assert.equal(f.protocol.version, "0.14");
    assert.equal(f.protocol.nonInteractive, false);
    assert.equal(f.registered.length, 1);
  }
  // No execution resource was created: cleanup is only local RAM becoming unreachable.
  assert.equal(context.process, undefined);
  assert.equal(context.setTimeout, undefined);
});
