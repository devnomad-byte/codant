// Current source adapter/capacity/collector with finite RAM transport; no product IO.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { afterEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { types as utilTypes } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const core = new URL("../../../packages/core/src/", import.meta.url);
const require = createRequire(new URL("../package.json", core));
const ts = require("typescript");
assert.equal(ts.version, "5.9.3");
const dependencies = JSON.parse(
  readFileSync(new URL("../package.json", core), "utf8"),
).dependencies;
const packageRoots = new Map();
for (const [name, version] of [
  ["zod", "4.6.5"],
  ["eventsource-parser", "4.1.1"],
]) {
  const manifest = pathToFileURL(require.resolve(`${name}/package.json`));
  assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, version);
  assert.equal(dependencies[name], version);
  packageRoots.set(name, new URL("./", manifest).href);
}
const moduleUrl = (name) => new URL(`${name}.ts`, core).href;
const sources = new Map();
// These 38 modules are the approved pure source closure, not a directory loader.
for (const name of [
  "model/anthropic",
  "ant/model-step",
  "model/capacity-config",
  "model/capacity-owner",
  "model/capacity-admission",
  "model/types",
  "model/failure",
  "model/image-request",
  "model/image-tool-bridge",
  "model/http",
  "model/sse",
  "model/tool-calls",
  "model/request-budget",
  "model/anthropic-search",
  "model/native-search",
  "model/anthropic-native",
  "model/model-endpoint",
  "model/capacity-registry",
  "model/capacity-body",
  "model/capacity-state",
  "model/capacity-probe",
  "model/capacity-view",
  "model/request-log-observer",
  "model/capacity-request-state",
  "model/image",
  "model/image-validation",
  "model/error-body",
  "context/estimate",
  "model/budget-usage",
  "model/json-body",
  "context/native-search-schema",
  "model/native-citations",
  "model/capacity-window",
  "model/capacity-adaptive",
  "model/request-log",
  "model/usage-tokens",
  "context/user-file-projection",
  "context/user-file-history",
  "context/file-attachment-schema",
  // Original stream/lifecycle collector/emitter sources, loaded whole, never instantiated Scout.
  "ant/scout",
  "ant/events",
]) {
  const url = moduleUrl(name);
  const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
    fileName: fileURLToPath(url),
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  assert.ok(!result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
  sources.set(url, result.outputText);
}

const pauseSources = new Map();
const parameterSources = new Map();
const responsesSources = new Map();
const responsesLifecycleSources = new Map();
const fixtures = new Set();
const responsesStreamAcks = new WeakMap();
export const retainedAnthropicFixtures = new Set();
let unexpected;
const contains = (error, cause) =>
  error === cause || error?.errors?.some((item) => contains(item, cause));
// One explicit fault receipt is validated both at acknowledgement and immediately before retention.
function responsesStreamCloseReceipt(h, expected) {
  const { cause, trace, body } = expected;
  if (
    !h.responsesStream ||
    cause === undefined ||
    cause === null ||
    h.state.trace !== trace ||
    trace?.done !== true ||
    trace.result !== undefined ||
    trace.failure === undefined ||
    !contains(trace.failure, cause) ||
    !Object.hasOwn(trace, "controller") ||
    trace.controller?.signal !== h.state.streamSignal ||
    !h.expectedCloseFailures.has(cause) ||
    !h.rawBodies.includes(body) ||
    !h.state.bodies.includes(body) ||
    body.readers !== 1 ||
    body.cancels !== 1 ||
    body.releases !== 1 ||
    body.waiting ||
    h.timers.size !== 0 ||
    h.capacityTimers.size !== 0 ||
    h.state.outside !== 0 ||
    h.resources.some((resource) => resource.status === "pending")
  )
    return undefined;
  const used = h.rawBodies.filter((item) => item.readers !== 0);
  if (used.length !== 1 || used[0] !== body || h.responsesOwners.length !== 1) return undefined;
  const collector = h.resources.find(
    (resource) => resource.original === trace.original && resource.role === "collectStream",
  );
  const view = h.resources.find(
    (resource) => resource.original === trace.promise && resource.role === "collectStream view",
  );
  const closed = h.resources.find((resource) => resource.original === body.reader.closed);
  const cancelled = h.resources.filter((resource) => resource.role === "reader.cancel");
  const reads = h.resources.filter((resource) => resource.role === "reader.read");
  if (
    trace.original === trace.promise ||
    collector?.status !== "rejected" ||
    collector.reason !== trace.failure ||
    view?.status !== "fulfilled" ||
    closed === undefined ||
    closed.status === "pending" ||
    cancelled.length !== 1 ||
    cancelled[0].status !== "rejected" ||
    cancelled[0].reason !== cause ||
    reads.length !== body.reads ||
    reads.length === 0 ||
    reads.some((resource) => resource.status === "pending")
  )
    return undefined;
  const base = h.responsesOwners[0];
  if (
    base.capacity !== h.capacity ||
    base.binding !== h.binding ||
    base.target.alias !== "memory-s6b2" ||
    base.target.provider !== "fixture-openai" ||
    base.target.wire !== "openai-responses" ||
    base.target.baseUrl !== "https://api.openai.com/v1" ||
    base.target.model !== "memory-model" ||
    !h.capacity.hasActiveWork ||
    h.capacity.bindingSettled(h.binding) !== false
  )
    return undefined;
  const snapshot = h.capacity.snapshot();
  if (
    snapshot.requests.length !== 1 ||
    snapshot.requests[0].phase !== "closing" ||
    typeof snapshot.requests[0].requestId !== "string" ||
    snapshot.requests[0].requestId.length === 0 ||
    snapshot.bodies.count !== 1 ||
    snapshot.bodies.bytes <= 0
  )
    return undefined;
  const receipt = {
    cause,
    trace,
    body,
    original: trace.original,
    promise: trace.promise,
    failure: trace.failure,
    controller: trace.controller,
    reader: body.reader,
    collector,
    view,
    closed,
    cancelled: cancelled[0],
    reads,
    owner: h.capacity,
    binding: h.binding,
    resourceCount: h.resources.length,
    rawBodyCount: h.rawBodies.length,
    snapshot,
    snapshotText: JSON.stringify(snapshot),
  };
  if (
    expected.snapshotText !== undefined &&
    (expected.original !== receipt.original ||
      expected.promise !== receipt.promise ||
      expected.failure !== receipt.failure ||
      expected.controller !== receipt.controller ||
      expected.reader !== receipt.reader ||
      expected.collector !== collector ||
      expected.view !== view ||
      expected.closed !== closed ||
      expected.cancelled !== cancelled[0] ||
      expected.owner !== h.capacity ||
      expected.binding !== h.binding ||
      expected.resourceCount !== h.resources.length ||
      expected.rawBodyCount !== h.rawBodies.length ||
      expected.reads.length !== reads.length ||
      expected.reads.some((item, index) => item !== reads[index]) ||
      expected.snapshotText !== receipt.snapshotText)
  )
    return undefined;
  return receipt;
}

afterEach(() => {
  for (const h of fixtures) {
    const pending = h.resources.filter((resource) => resource.status === "pending");
    if (h.responsesOwners !== undefined) {
      const acknowledged = responsesStreamAcks.get(h);
      if (acknowledged !== undefined) {
        const confirmed = responsesStreamCloseReceipt(h, acknowledged);
        if (confirmed !== undefined) {
          h.receipt = {
            status: "expected-unconfirmed",
            cause: confirmed.cause,
            trace: confirmed.trace,
            body: confirmed.body,
            snapshot: confirmed.snapshot,
          };
          retainedAnthropicFixtures.add(h);
          continue; // Retain the original graph; do not close/drain/finish or issue another cancel.
        }
      }
      const snapshots = h.responsesOwners.map(({ capacity, target }) => ({
        target,
        active: capacity.hasActiveWork,
        snapshot: capacity.snapshot(),
      }));
      const invalidBody = h.rawBodies.some((body) => {
        if (body.readers === 0)
          return body.reads !== 0 || body.cancels !== 0 || body.releases !== 0 || body.waiting;
        const originalClosed = h.resources.find(
          (resource) => resource.original === body.reader.closed,
        );
        return (
          body.readers !== 1 ||
          body.releases !== 1 ||
          body.cancels > 1 ||
          body.waiting ||
          originalClosed === undefined ||
          originalClosed.status === "pending"
        );
      });
      if (
        snapshots.some((owner) => owner.active) ||
        pending.length > 0 ||
        h.timers.size > 0 ||
        h.capacityTimers.size > 0 ||
        h.state.outside !== 0 ||
        invalidBody
      ) {
        unexpected ??= h;
        h.receipt = { status: "unexpected-unconfirmed", snapshots, pending };
        retainedAnthropicFixtures.add(h);
      } else {
        for (const { capacity } of h.responsesOwners) capacity.close();
        h.receipt = { status: "closed", snapshots };
      }
      continue;
    }
    if (h.parameterOwners !== undefined) {
      const snapshots = h.parameterOwners.map(({ capacity, target }) => ({
        target,
        active: capacity.hasActiveWork,
        snapshot: capacity.snapshot(),
      }));
      const invalidBody = h.rawBodies.some(
        (body) => body.readers !== 1 || body.releases !== 1 || body.cancels !== 0 || body.waiting,
      );
      if (
        snapshots.some((owner) => owner.active) ||
        pending.length > 0 ||
        h.timers.size > 0 ||
        h.capacityTimers.size > 0 ||
        h.state.outside !== 0 ||
        invalidBody
      ) {
        unexpected ??= h;
        h.receipt = { status: "unexpected-unconfirmed", snapshots, pending };
        retainedAnthropicFixtures.add(h);
      } else {
        for (const { capacity } of h.parameterOwners) capacity.close();
        h.receipt = { status: "closed", snapshots };
      }
      continue;
    }
    const active = h.capacity.hasActiveWork;
    const invalidPause =
      h.pause &&
      (h.state.outside !== 0 ||
        h.state.bodies.some(
          (body) => body.readers !== 1 || body.cancels !== 1 || body.releases !== 1 || body.waiting,
        ));
    const intentional =
      active &&
      h.expectedCloseFailures.size > 0 &&
      pending.length === 0 &&
      h.timers.size === 0 &&
      h.capacityTimers.size === 0 &&
      [...h.expectedCloseFailures].every((cause) => contains(h.state.trace?.failure, cause));
    if (intentional) {
      h.receipt = { status: "expected-unconfirmed", snapshot: h.capacity.snapshot() };
      retainedAnthropicFixtures.add(h);
    } else if (
      active ||
      pending.length > 0 ||
      h.timers.size > 0 ||
      h.capacityTimers.size > 0 ||
      invalidPause
    ) {
      unexpected ??= h;
      h.receipt = { status: "unexpected-unconfirmed", snapshot: h.capacity.snapshot(), pending };
      retainedAnthropicFixtures.add(h);
    } else {
      h.capacity.close(); // Only after original resources and admission/body owners are idle.
      h.receipt = { status: "closed", snapshot: h.capacity.snapshot() };
    }
  }
  fixtures.clear();
  assert.equal(
    unexpected,
    undefined,
    "Unexpected original RAM owner retained; no later fixture admitted",
  );
});

export async function createAnthropicFixture(bound, mode = "complete") {
  return createFixture(bound, mode);
}

export async function createSearchParameterFixture() {
  return createFixture(
    {
      alias: "fixture",
      provider: "misleading-name",
      wire: "openai-chat-completions",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      model: "fixture-model",
    },
    "complete",
    true,
  );
}

export async function createResponsesNativeFixture() {
  return createFixture(
    {
      alias: "memory-s6b",
      provider: "fixture-openai",
      wire: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      model: "memory-model",
    },
    "complete",
    false,
    true,
  );
}

export async function createResponsesStreamFixture() {
  return createFixture(
    {
      alias: "memory-s6b2",
      provider: "fixture-openai",
      wire: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      model: "memory-model",
    },
    "stream",
    false,
    true,
  );
}

export async function createResponsesLifecycleFixture() {
  return createFixture(
    {
      alias: "memory-s4",
      provider: "fixture",
      wire: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      model: "memory-model",
    },
    "lifecycle",
    false,
    true,
  );
}

async function createFixture(bound, mode, parameters = false, responsesNative = false) {
  const responsesLifecycle = responsesNative && mode === "lifecycle";
  assert.equal(unexpected, undefined, "An earlier unexpected owner is still retained");
  if (mode === "pause" && pauseSources.size === 0) {
    // Fixed S7 loop/context closure only. Neither caller-supplied sources nor WorkerAnt construction.
    for (const name of [
      "ant/worker-message",
      "ant/worker-task",
      "ant/hosted-search-authorization",
      "ant/task-context",
      "ant/tool-step",
      "ant/permission",
      "ant/safe-command",
      "ant/context-budget",
      "ant/caste",
      "ant/worker-role",
      "ant/plan-audit",
      "ant/mcp-round",
      "ant/session-user-files-consumer",
      "ant/image-history",
      "ant/tool-read",
      "ant/file-version",
      "context/request-view",
      "context/history-view",
      "context/git-context",
      "context/skill-package-context",
      "context/user-file-view",
      "context/ant-mail-context",
      "context/write-domain-context",
      "context/skill-context",
      "context/task-context-schema",
      "context/user-file-status",
      "context/mcp-context",
      "context/image-reference-schema",
    ]) {
      const url = moduleUrl(name);
      const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      assert.ok(!result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
      pauseSources.set(url, result.outputText);
    }
  }
  if (parameters && parameterSources.size === 0) {
    // Fixed S2 plan/Chat closure; no caller-provided modules or dependency overrides.
    for (const name of [
      "model/chat",
      "model/chat-reasoning",
      "context/chat-reasoning-schema",
      "search/plan",
      "search/kimi-input",
    ]) {
      const url = moduleUrl(name);
      const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      assert.ok(!result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
      parameterSources.set(url, result.outputText);
    }
  }
  if (responsesNative && responsesSources.size === 0) {
    for (const name of ["model/responses", "model/responses-native", "model/responses-search"]) {
      const url = moduleUrl(name);
      const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      assert.ok(!result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
      responsesSources.set(url, result.outputText);
    }
  }
  if (responsesLifecycle && responsesLifecycleSources.size === 0) {
    // Whole fixed pure sources only; no barrels, caller overrides or directory discovery.
    for (const url of [
      ...[
        "context/compact-request",
        "context/request-view",
        "context/history-view",
        "context/git-context",
        "context/skill-package-context",
        "context/user-file-view",
        "context/ant-mail-context",
        "context/write-domain-context",
        "context/skill-context",
      ].map(moduleUrl),
      ...[
        "session-events",
        "event-redaction",
        "framing",
        "daily-protocol",
        "session-event-protocol",
      ].map((name) => new URL("../../api/src/" + name + ".ts", core).href),
      new URL("../../cli/src/tui/messages.ts", core).href,
    ]) {
      const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      assert.ok(!result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
      responsesLifecycleSources.set(url, result.outputText);
    }
  }
  const fixtureSources = responsesLifecycle
    ? new Map([...sources, ...responsesSources, ...responsesLifecycleSources])
    : responsesNative
      ? new Map([...sources, ...responsesSources])
      : parameters
        ? new Map([...sources, ...parameterSources])
        : mode === "pause"
          ? new Map([...sources, ...pauseSources])
          : sources;
  const state = { outside: 0, fetches: 0, jsons: 0, http: 0, requests: [], bodies: [] };
  const resources = [];
  const own = (original, role) => {
    const resource = { original, role, status: "pending" };
    resources.push(resource);
    original.then(
      () => {
        resource.status = "fulfilled";
      },
      (reason) => {
        resource.status = "rejected";
        resource.reason = reason;
      },
    );
    return original;
  };
  const deny = () => {
    state.outside++;
    throw new Error("Outside the current Anthropic RAM fixture");
  };
  const timers = new Map();
  const capacityTimers = new Map();
  let timerId = 0;
  let capacityTimerId = 0;
  const context = createContext(
    {
      URL,
      Uint8Array,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      DOMException,
      structuredClone,
      queueMicrotask,
      Buffer: Object.freeze({ byteLength: Buffer.byteLength }),
      Date: class extends Date {
        static now() {
          return 1;
        }
      },
      fetch: deny,
      process: new Proxy({}, { get: deny }),
      setInterval: deny,
      clearInterval: deny,
      setTimeout(callback, milliseconds) {
        assert.notEqual(mode, "complete");
        assert.equal(milliseconds, 300000);
        assert.equal(timers.size, 0);
        assert.ok(++timerId <= 4096);
        timers.set(timerId, mode === "lifecycle" ? { callback, milliseconds } : callback);
        return timerId;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    ["node:crypto", { createHash, randomUUID: deny }],
    ["node:util", { types: utilTypes }],
    ["node:fs/promises", { stat: deny, open: deny, rename: deny }],
    ["node:path", { join: deny }],
    ["node:timers/promises", { setTimeout: deny }],
    [moduleUrl("model/config"), { loadProjectConfig: deny }],
    [moduleUrl("context/request-view"), { buildRequestView: deny }],
    [moduleUrl("ant/context"), { discoverProjectDoc: deny }],
    [moduleUrl("ant/tools"), { executeScoutTool: deny, scoutToolSpecs: deny }],
    [
      moduleUrl("ant/memory-tools"),
      {
        executeMemoryToolV2: deny,
        memoryToolSpecsV2: deny,
        memoryReadingEnabled: deny,
        searchWorkspaceMemory: deny,
      },
    ],
    [moduleUrl("ant/tool-step"), { runToolStep: deny, toolReadObserverFailure: deny }],
    [moduleUrl("ant/file-version"), { sameFileMetadata: deny }],
    [
      moduleUrl("ant/tool-read"),
      {
        ToolReadOwner: function () {
          deny();
        },
      },
    ],
    [moduleUrl("ant/session-user-files-consumer"), { adoptRecordedSessionUser: deny }],
    [moduleUrl("context/user-file-status"), { fileRequestSummary: deny, fileFreshnessTask: deny }],
  ]);
  if (responsesLifecycle) {
    replacements.delete(moduleUrl("context/request-view"));
    replacements.set("node:path", { join: deny, relative, sep });
  }
  if (mode === "pause") {
    for (const name of [
      "context/request-view",
      "ant/tool-step",
      "ant/file-version",
      "ant/tool-read",
      "ant/session-user-files-consumer",
      "context/user-file-status",
    ])
      replacements.delete(moduleUrl(name));
    replacements.set("node:path", { join: deny, relative, sep });
    replacements.set("node:string_decoder", { StringDecoder });
    replacements.set(moduleUrl("ant/context"), {
      discoverProjectDoc(root) {
        assert.equal(root, "memory-root");
        return own(Promise.resolve({ content: "" }), "project document");
      },
    });
    replacements.set(moduleUrl("ant/memory-tools"), {
      memoryReadingEnabled(memory) {
        assert.equal(memory, undefined);
        return false;
      },
      memoryToolSpecsV2: () => [],
      executeMemoryToolV2: deny,
      searchWorkspaceMemory: deny,
    });
    for (const [name, exports] of [
      ["ant/history-manager", { messageOfEnvelope: deny, envelope: deny, envelopesOf: deny }],
      ["ant/compact-session", { runCompact: deny, summaryAsMessage: deny }],
      ["ant/image-session", { persistImage: deny, loadImage: deny, persistedText: deny }],
      ["ant/mcp-image-history", { storeMcpImageRefs: deny }],
      [
        "ant/session-init-owner",
        {
          sessionInitialization(execution) {
            assert.equal(execution, undefined);
            return undefined;
          },
        },
      ],
      ["ant/session-init-tools", { initializationTools: deny }],
      ["ant/delegate", { DelegateCancellationReceipt: class extends Error {} }],
      ["bus/command-draft", { BusStorageError: class extends Error {} }],
      ["ant/collaboration", { isCollaborationTool: deny }],
      [
        "skills/skill-tools",
        {
          isSkillTool(name) {
            assert.equal(name, "memory_lookup");
            return false;
          },
        },
      ],
      [
        "skills/package-tools",
        {
          isSkillPackageTool(name) {
            assert.equal(name, "memory_lookup");
            return false;
          },
        },
      ],
      [
        "ant/desktop-tools",
        {
          isDesktopTool(name) {
            assert.equal(name, "memory_lookup");
            return false;
          },
          desktopDiagnosticInput: deny,
          desktopDiagnosticResult: deny,
        },
      ],
      [
        "ant/desktop-image-history",
        {
          attachDesktopReceipt: deny,
          storeDesktopImageRefs: deny,
          desktopImagesPrepared(history, selected, hydrated) {
            for (const message of [...history, ...selected, ...hydrated]) {
              assert.equal(message.contentParts, undefined);
              assert.equal(message.images, undefined);
            }
            return () => {};
          },
        },
      ],
      [
        "ant/mcp-audit",
        {
          projectAuditMessage(message) {
            for (const call of message.toolCalls ?? []) assert.equal(call.name, "memory_lookup");
            return message;
          },
          projectMcpCall(call) {
            assert.equal(call.name, "memory_lookup");
            return call;
          },
          registerMcpCall(call, projection) {
            assert.equal(call.name, "memory_lookup");
            assert.equal(projection, undefined);
          },
          attachMcpAudit: deny,
        },
      ],
    ])
      replacements.set(moduleUrl(name), exports);
  }
  const modules = new Map();
  for (const [identifier, exports] of replacements) {
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        },
        { context, identifier },
      ),
    );
  }
  const roots = [...packageRoots.values()];
  function getModule(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let code = fixtureSources.get(identifier);
    if (code === undefined) {
      if (!roots.some((root) => identifier.startsWith(root)) || !identifier.endsWith(".js"))
        return deny();
      code = readFileSync(new URL(identifier), "utf8");
    }
    const module = new SourceTextModule(code, {
      context,
      identifier,
      importModuleDynamically: deny,
    });
    modules.set(identifier, module);
    return module;
  }
  function link(specifier, referencing) {
    const parent = referencing.identifier;
    if (fixtureSources.has(parent)) {
      if (replacements.has(specifier)) return getModule(specifier);
      if (specifier === "zod") return getModule(packageRoots.get("zod") + "index.js");
      if (specifier === "eventsource-parser")
        return getModule(packageRoots.get(specifier) + "dist/index.js");
      if (specifier.startsWith(".")) {
        const url = new URL(specifier, parent).href.replace(/\.js$/, ".ts");
        if (fixtureSources.has(url) || replacements.has(url)) return getModule(url);
      }
    } else if (roots.some((root) => parent.startsWith(root)) && specifier.startsWith(".")) {
      const url = new URL(specifier, parent).href;
      if (roots.some((root) => url.startsWith(root)) && url.endsWith(".js")) return getModule(url);
    }
    return deny();
  }
  const load = async (name) => {
    const module = getModule(
      responsesLifecycle && responsesLifecycleSources.has(name) ? name : moduleUrl(name),
    );
    if (module.status === "unlinked") await module.link(link);
    if (module.status === "linked") await module.evaluate();
    return module.namespace;
  };
  if (responsesNative) {
    // Install before HTTP/adapters link: preserve the real classifier's arguments, throws and P.
    state.classified = [];
    const failure = await load("model/failure");
    const identifier = moduleUrl("model/failure");
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(failure),
        function () {
          for (const name of Object.keys(failure))
            this.setExport(
              name,
              name === "classifyModelFailure"
                ? (...args) => {
                    const original = failure.classifyModelFailure(...args);
                    if (state.classified.length === 64) state.classified.shift();
                    state.classified.push(original);
                    return original;
                  }
                : failure[name],
            );
        },
        { context, identifier },
      ),
    );
  }
  if (responsesLifecycle) {
    const events = await load("ant/events");
    const identifier = "@codant/core/ant";
    const bridge = {
      isDroppableEvent: events.isDroppableEvent,
      planIdentityOf: events.planIdentityOf,
    };
    replacements.set(identifier, bridge);
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(bridge),
        function () {
          for (const [name, value] of Object.entries(bridge)) this.setExport(name, value);
        },
        { context, identifier },
      ),
    );
  }
  if (mode === "lifecycle" || parameters) {
    const http = await load("model/http");
    const identifier = moduleUrl("model/http");
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(http),
        function () {
          for (const name of Object.keys(http))
            this.setExport(
              name,
              name === "fetchWithRetry"
                ? (...args) => {
                    state.http++;
                    return http.fetchWithRetry(...args);
                  }
                : http[name],
            );
        },
        { context, identifier },
      ),
    );
  }
  const anthropic = await load("model/anthropic");
  const { ModelCapacityOwner } = await load("model/capacity-owner");
  const { resolveCapacityConfig } = await load("model/capacity-config");
  const responsesGraph = responsesNative
    ? {
        state,
        timers,
        capacityTimers,
        resources,
        own,
        rawBodies: [],
        expectedCloseFailures: new Set(),
        responsesOwners: [],
        responsesStream: mode === "stream",
      }
    : undefined;
  if (responsesGraph) fixtures.add(responsesGraph);
  const capacity = new ModelCapacityOwner({
    now: () => 1,
    schedule(callback, delayMs) {
      assert.ok(Number.isFinite(delayMs) && delayMs > 0);
      const id = ++capacityTimerId;
      capacityTimers.set(id, { callback, delayMs });
      return () => capacityTimers.delete(id);
    },
  });
  const responseBase = responsesGraph ? { capacity, target: bound, binding: undefined } : undefined;
  if (responseBase) responsesGraph.responsesOwners.push(responseBase);
  capacity.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { [bound.provider]: { base_url: bound.baseUrl } },
      { [bound.alias]: { provider: bound.provider } },
    ),
  );
  const binding = capacity.bind({ kind: "model", name: bound.alias });
  if (responseBase) responseBase.binding = binding;
  const fetch = (url, init) => {
    if (mode === "pause") assert.ok(state.requests.length < 8);
    assert.ok(++state.fetches <= (mode === "complete" ? 32 : mode === "stream" ? 4 : 32));
    assert.equal(init.method, "POST");
    assert.equal(typeof init.body, "string");
    state.requests.push({ url: String(url), body: JSON.parse(init.body) });
    if (responsesNative && state.fetchError !== undefined)
      return own(Promise.reject(state.fetchError), "fetch");
    if (parameters) {
      const sent = state.requests.at(-1);
      assert.ok(state.requests.length <= 5);
      assert.equal(sent.body.stream, false, "No successful S2 SSE response is provided");
      assert.ok(
        h.parameterOwners.some(
          ({ target }) =>
            String(url) ===
            target.baseUrl +
              (target.wire === "anthropic-messages" ? "/v1/messages" : "/chat/completions"),
        ),
      );
      jsonReply(
        h,
        String(url).endsWith("/messages")
          ? {
              type: "message",
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: {},
            }
          : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: {} },
      );
      return own(Promise.resolve(state.reply), "fetch");
    }
    if (mode === "pause") {
      const request = state.requests.at(-1).body;
      assert.equal("nativeSearchContinuation" in request, false);
      assert.equal("onNativeSearchFailure" in request, false);
      const reply = state.replies.shift();
      assert.ok(reply, "Every pause dispatch needs an explicit RAM response");
      if (reply.fetchFailure) return own(Promise.reject(reply.fetchFailure), "fetch");
      assert.equal(reply.jsonFailure, undefined);
      if (!request.stream) {
        jsonReply(
          h,
          {
            content: reply.content,
            stop_reason: reply.reason,
            model: bound.model,
            usage: reply.usage ?? {},
            ...(reply.error ? { type: "error", error: { message: "owned model error" } } : {}),
          },
          reply.afterJson,
        );
      } else {
        const usage = reply.usage ?? {};
        const events = reply.events ?? [
          {
            type: "message_start",
            message: {
              usage: usage.input_tokens === undefined ? {} : { input_tokens: usage.input_tokens },
            },
          },
          ...reply.content.flatMap((block, index) => [
            { type: "content_block_start", index, content_block: block },
            { type: "content_block_stop", index },
          ]),
          {
            type: "message_delta",
            delta: { stop_reason: reply.reason },
            usage: usage.output_tokens === undefined ? {} : { output_tokens: usage.output_tokens },
          },
          { type: "message_stop" },
        ];
        const bytes = new TextEncoder().encode(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        );
        assert.ok(bytes.length <= 64 * 1024);
        const { body, stream } = memoryBody(h, bytes, {
          readLimit: 4096,
          tail: reply.readFailure ? "reject" : reply.wait ? "wait" : "eof",
          readFailure: reply.readFailure,
        });
        if (reply.afterCancel !== undefined) {
          const originalCancel = body.reader.cancel.bind(body.reader);
          body.reader.cancel = (reason) => {
            const original = originalCancel(reason);
            return own(
              original.then(() => reply.afterCancel()),
              "pause cancel observer",
            );
          };
        }
        state.reply = {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: stream,
          json: deny,
          text: deny,
        };
      }
      return own(Promise.resolve(state.reply), "fetch");
    }
    assert.ok(state.reply, "Every dispatch has an explicit RAM response");
    state.afterFetch?.();
    return own(Promise.resolve(state.reply), "fetch");
  };
  const step = await load("ant/model-step");
  const schema = await load("context/native-search-schema");
  const types = await load("model/types");
  const h = Object.assign(responsesGraph ?? {}, {
    state,
    timers,
    capacityTimers,
    resources,
    own,
    capacity,
    binding,
    rawBodies: responsesGraph?.rawBodies ?? [],
    expectedCloseFailures: responsesGraph?.expectedCloseFailures ?? new Set(),
    adapter: new anthropic.AnthropicMessagesAdapter(fetch, () => {
      assert.equal(
        capacity.bindingSettled(binding),
        true,
        "Never reuse an unconfirmed original owner",
      );
      return {
        owner: capacity,
        binding,
        context:
          mode === "pause"
            ? (h.capacityContext ?? { purpose: "conversation" })
            : { purpose: "conversation" },
      };
    }),
    recordFailedModelStep: step.recordFailedModelStep,
    assertModelStep: step.assertModelStep,
    nativeSearchSchema: schema.nativeSearchSchema,
    ModelFailure: types.ModelFailure,
  });
  if (responsesNative) {
    const targets = responsesLifecycle
      ? [bound, { ...bound, wire: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1" }]
      : [
          bound,
          { ...bound, provider: "other-provider" },
          { ...bound, baseUrl: "https://other.example/v1" },
          { ...bound, model: "other-model" },
        ];
    const { OpenAIResponsesAdapter } = await load("model/responses");
    const capacityFor = (candidate) => {
      const target = targets.find((target) =>
        ["wire", "alias", "provider", "baseUrl", "model"].every(
          (key) => candidate[key] === target[key],
        ),
      );
      assert.ok(
        target,
        responsesLifecycle
          ? "Lifecycle bound must match one of two fixed original sources"
          : "Responses bound must match one of four fixed original sources",
      );
      let original = h.responsesOwners.find((entry) => entry.target === target);
      if (original === undefined) {
        const owner = new ModelCapacityOwner({
          now: () => 1,
          schedule(callback, delayMs) {
            assert.ok(Number.isFinite(delayMs) && delayMs > 0);
            const id = ++capacityTimerId;
            capacityTimers.set(id, { callback, delayMs });
            return () => capacityTimers.delete(id);
          },
        });
        original = { capacity: owner, target, binding: undefined };
        h.responsesOwners.push(original); // Register before apply/bind can throw, never lose this owner.
        owner.apply(
          1,
          resolveCapacityConfig(
            undefined,
            { [target.provider]: { base_url: target.baseUrl } },
            { [target.alias]: { provider: target.provider } },
          ),
        );
        original.binding = owner.bind({ kind: "model", name: target.alias });
      }
      assert.ok(original.binding);
      assert.equal(original.capacity.bindingSettled(original.binding), true);
      return {
        owner: original.capacity,
        binding: original.binding,
        configRevision: 1,
        context: { purpose: "conversation" },
      };
    };
    const observeAdapter = (adapter) => {
      const complete = adapter.complete.bind(adapter);
      adapter.complete = (...args) => own(complete(...args), "adapter.complete");
      const stream = adapter.stream.bind(adapter);
      adapter.stream = (...args) => {
        if (h.responsesStream) h.state.streamSignal = args[1]?.signal;
        const iterator = stream(...args);
        const next = iterator.next.bind(iterator);
        iterator.next = (...values) => own(next(...values), "adapter.next");
        return iterator;
      };
      return adapter;
    };
    h.adapter = observeAdapter(
      new OpenAIResponsesAdapter(
        fetch,
        responsesLifecycle
          ? (candidate) => {
              assert.equal(candidate.wire, "openai-responses");
              return capacityFor(candidate);
            }
          : capacityFor,
      ),
    );
    if (responsesLifecycle) {
      h.responses = h.adapter;
      h.anthropic = observeAdapter(
        new anthropic.AnthropicMessagesAdapter(fetch, (candidate) => {
          assert.equal(candidate.wire, "anthropic-messages");
          return capacityFor(candidate);
        }),
      );
      h.buildCompactRequest = (await load("context/compact-request")).buildCompactRequest;
      h.toWire = (
        await load(new URL("../../api/src/session-events.ts", core).href)
      ).toWireSessionEvent;
      h.apply = (await load(new URL("../../cli/src/tui/messages.ts", core).href)).applyTuiEvent;
    }
  }
  if (parameters) {
    // Each fixed origin keeps its own actual owner/binding, even though the test alias is shared.
    h.parameterOwners = [{ capacity, binding, target: bound }];
    fixtures.add(h); // Retain this original graph if any subsequent fixed import fails.
    for (const target of [
      { ...bound, baseUrl: "https://api.z.ai/api/paas/v4" },
      { ...bound, wire: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
    ]) {
      const owner = new ModelCapacityOwner({
        now: () => 1,
        schedule(callback, delayMs) {
          assert.ok(Number.isFinite(delayMs) && delayMs > 0);
          const id = ++capacityTimerId;
          capacityTimers.set(id, { callback, delayMs });
          return () => capacityTimers.delete(id);
        },
      });
      owner.apply(
        1,
        resolveCapacityConfig(
          undefined,
          { [target.provider]: { base_url: target.baseUrl } },
          { [target.alias]: { provider: target.provider } },
        ),
      );
      h.parameterOwners.push({
        capacity: owner,
        binding: owner.bind({ kind: "model", name: target.alias }),
        target,
      });
    }
    Object.defineProperties(state, {
      httpCalls: { get: () => state.http },
      fetchCalls: { get: () => state.fetches },
      outsideCalls: { get: () => state.outside },
    });
    const { ChatCompletionsAdapter } = await load("model/chat");
    const { resolveSearchPlan } = await load("search/plan");
    const construct = (Adapter, wire, fetchImpl) => {
      assert.equal(fetchImpl, fetch);
      const adapter = new Adapter(fetchImpl, (candidate) => {
        const original = h.parameterOwners.find(({ target }) =>
          ["wire", "baseUrl", "alias", "provider", "model"].every(
            (key) => candidate[key] === target[key],
          ),
        );
        assert.ok(original, "S2 target must match an original fixed source");
        assert.equal(candidate.wire, wire);
        assert.equal(original.capacity.bindingSettled(original.binding), true);
        return {
          owner: original.capacity,
          binding: original.binding,
          context: { purpose: "conversation" },
        };
      });
      const complete = adapter.complete.bind(adapter);
      adapter.complete = (...args) => own(complete(...args), "adapter.complete");
      const stream = adapter.stream.bind(adapter);
      adapter.stream = (...args) => {
        const iterator = stream(...args);
        const next = iterator.next.bind(iterator);
        iterator.next = (...values) => own(next(...values), "adapter.next");
        return iterator;
      };
      return adapter;
    };
    h.capture = fetch;
    h.resolve = resolveSearchPlan;
    h.Chat = function (fetchImpl) {
      return construct(ChatCompletionsAdapter, "openai-chat-completions", fetchImpl);
    };
    h.Anthropic = function (fetchImpl) {
      return construct(anthropic.AnthropicMessagesAdapter, "anthropic-messages", fetchImpl);
    };
  }
  if (mode !== "complete") {
    h.collectStream = (await load("ant/scout")).collectStream;
    h.TurnEmitter = (await load("ant/events")).TurnEmitter;
  }
  if (h.responsesStream) {
    h.acknowledgeStreamCloseFailure = (cause, trace, body) => {
      assert.equal(
        responsesStreamAcks.has(h),
        false,
        "A stream graph has only one fault acknowledgement",
      );
      const receipt = responsesStreamCloseReceipt(h, { cause, trace, body });
      assert.ok(
        receipt,
        "Only the exact settled collector/cancel fault and original closing owner may be retained",
      );
      responsesStreamAcks.set(h, receipt);
    };
  }
  if (mode === "pause") {
    h.pause = true;
    state.replies = [];
    fixtures.add(h); // Preserve this exact fixture even if a fixed import fails closed.
    const message = await load("ant/worker-message");
    const task = await load("ant/worker-task");
    const view = await load("context/request-view");
    const estimate = await load("context/estimate");
    const budget = await load("ant/context-budget");
    const permission = await load("ant/permission");
    h.runWorkerMessage = message.runWorkerMessage;
    h.runWorkerTask = task.runWorkerTask;
    h.buildRequestView = view.buildRequestView;
    h.estimateMessage = estimate.estimateMessage;
    h.contextPressure = budget.contextPressure;
    h.WORKER_PROMPT = permission.WORKER_PROMPT;
    h.stripSearchCalls = types.stripSearchCalls;
  }
  fixtures.add(h);
  return h;
}

// closed belongs to the original reader and settles only on EOF, stored read error, or cancel.
export function memoryBody(
  h,
  bytes,
  {
    chunkSize = 31,
    tail = "eof",
    readFailure,
    cancelFailure,
    afterRelease,
    beforeCancel,
    json = false,
    readLimit = 65536,
  } = {},
) {
  const body = { reads: 0, readers: 0, cancels: 0, releases: 0, waiting: false, cancelled: false };
  let offset = 0;
  let pending;
  let terminal = false;
  let errored = false;
  let resolveClosed;
  let rejectClosed;
  let closed;
  const finish = (failure) => {
    if (terminal) return;
    terminal = true;
    if (failure === undefined) resolveClosed();
    else {
      errored = true;
      rejectClosed(failure);
    }
  };
  const reader = {
    get closed() {
      // A rejected pre-dispatch request never acquires a reader for its unused RAM reply.
      closed ??= h.own(
        new Promise((resolve, reject) => {
          resolveClosed = resolve;
          rejectClosed = reject;
        }),
        "reader.closed",
      );
      return closed;
    },
    read() {
      assert.ok(++body.reads <= readLimit);
      let original;
      if (body.cancelled || (terminal && !errored)) original = Promise.resolve({ done: true });
      else if (offset < bytes.length) {
        const value = bytes.slice(offset, offset + chunkSize);
        offset += value.length;
        original = Promise.resolve({ done: false, value });
      } else if (tail === "reject") {
        finish(readFailure);
        original = Promise.reject(readFailure);
      } else if (tail === "wait") {
        body.waiting = true;
        original = new Promise((resolve) => {
          pending = resolve;
        });
      } else {
        finish();
        original = Promise.resolve({ done: true });
      }
      return h.own(original, "reader.read");
    },
    cancel(reason) {
      void reader.closed;
      assert.equal(++body.cancels, 1);
      body.cancelled = true;
      body.waiting = false;
      body.reason = reason;
      beforeCancel?.(body);
      pending?.({ done: true });
      pending = undefined;
      finish();
      if (cancelFailure !== undefined) h.expectedCloseFailures.add(cancelFailure);
      return h.own(
        cancelFailure !== undefined
          ? Promise.reject(cancelFailure)
          : errored
            ? Promise.reject(readFailure)
            : Promise.resolve(),
        "reader.cancel",
      );
    },
    releaseLock() {
      assert.equal(++body.releases, 1);
      assert.equal(terminal, true, "A live reader cannot be released as closed");
      if (afterRelease !== undefined) queueMicrotask(afterRelease);
    },
  };
  body.reader = reader;
  h.rawBodies.push(body);
  if (!json) h.state.bodies.push(body);
  return {
    body,
    stream: {
      getReader() {
        assert.equal(++body.readers, 1);
        void reader.closed;
        return reader;
      },
      cancel: (reason) => reader.cancel(reason),
    },
  };
}

export function jsonReply(h, payload, afterRelease) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  assert.ok(bytes.length <= 16 * 1024 * 1024);
  const { stream } = memoryBody(h, bytes, {
    chunkSize: 65536,
    json: true,
    afterRelease: () => {
      h.state.jsons++;
      afterRelease?.();
    },
  });
  h.state.reply = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: stream,
    json: () => {
      throw new Error("Use the actual bounded JSON reader");
    },
    text: () => {
      throw new Error("No unexpected text fallback");
    },
  };
}
