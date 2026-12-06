// S4b3: actual guidance host, channel, Worker, history writer and file consumer over bounded RAM IO.
// Fixed source/compiler reads only. No product OS filesystem, daemon, DB, model or tool is loaded.
// Supervisor capture/SessionManager binding are an explicit RAM Task boundary plus real ActivityAccess.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import test, { afterEach, beforeEach } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  z = require("zod").z;
assert.equal(ts.version, "5.9.3");
// These additions are pinned after reviewing the runtime closure and its VM ports.
const addedSources = new Map([
  ["context/turn-interruption", "506df92a46fde72ba33dfec813bf18d1f06a2520d1708ca6851d11e6c5dd04e5"],
  [
    "ant/turn-interruption-history",
    "5ebac8d54958cb35950c1c5f93a57d4676ebd78f95cd8ba80b405b8327c83ffa",
  ],
  ["context/ant-mail-context", "4b8bb7d2f10c633cfefff6282e5361f2000438019a23c4eb7936dd907a38f7d4"],
  ["ant/ant-mail-history", "d8fcb1e96fb7b8f8920aeba644733a9df170458d318a96809625d0cf3477d23d"],
  ["ant/zhipu-search-audit", "9265b7484e4ac396a8babc39421d2caea8d2d40b2badc245e43b879e20bd742d"],
  [
    "model/zhipu-search-observation",
    "f7ddbcab9caab735216ba64a243d6ca37104293e5c1ed767fb645a527a493b74",
  ],
  ["model/tool-continuation", "95f5b9114ff9b2e6cc772b7e912a98763bbad0827255123820d298b7c2bbcf2f"],
  [
    "ant/task-history-redaction",
    "cff16e149b068bc1e95d6ce0a20aa2c8deccf26b26b55d766d4070f49e569c26",
  ],
  [
    "ant/task-history-encoded-path",
    "3663ead6e93e31141cacdbfc0094fc83b088788d837f2a7ff2ab9a49aad4ed41",
  ],
  [
    "ant/hosted-search-authorization",
    "8b5c7d5de24f934da4980969c6ebcf583da882e0a1c3f3562ae4415b3c3081b0",
  ],
]);
const sources = new Map();
for (const name of [
  "ant/session-guidance-history",
  "ant/session-guidance",
  "ant/session-guidance-reader",
  "ant/session-guidance-recovery",
  "ant/session-activity-access",
  "ant/session-user-file-input",
  "ant/session-file-history",
  "ant/session-file-reader",
  "ant/session-history-persistence",
  "ant/session-history-writer",
  "ant/session-history-source",
  "ant/history-manager",
  "ant/history-model-source",
  "ant/history-source",
  "ant/session-model-history",
  "ant/session-history-identity",
  "ant/history-append-file",
  "ant/history-segment-writer",
  "ant/model-view",
  "ant/image-files",
  "model/model-endpoint",
  "context/session-model-selection-schema",
  "context/chat-reasoning-schema",
  "context/history-segment-schema",
  "ant/history-record",
  "ant/file-version",
  "ant/tool-read",
  "ant/image-history",
  "ant/worker-message",
  "ant/model-step",
  "model/types",
  "model/image",
  "model/image-validation",
  "model/native-search",
  "context/session-guidance-schema",
  "context/model-view-schema",
  "context/user-file-history",
  "context/file-attachment-schema",
  "context/image-reference-schema",
  "context/native-search-schema",
  "context/compaction-adoption-schema",
  "context/compaction-attempt-schema",
  "memory/compaction-trace",
  ...addedSources.keys(),
]) {
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url));
  const pin = addedSources.get(name);
  if (pin !== undefined) assert.equal(createHash("sha256").update(source).digest("hex"), pin, name);
  sources.set(
    `ram:///${name}.js`,
    ts.transpileModule(source.toString("utf8"), {
      fileName: `${name}.ts`,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText,
  );
}
const plain = (value) => JSON.parse(JSON.stringify(value));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const png = {
  mime: "image/png",
  dataB64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
};

const fixtures = new Set(),
  retained = new Set();
beforeEach(() => assert.equal(retained.size, 0, "An unexpected original RAM graph is retained"));
afterEach(() => {
  for (const f of fixtures) if (!f.verified) retained.add(f);
  for (const f of fixtures) if (f.verified) fixtures.delete(f);
});

async function fixture(body = { text: "新的原任务指导" }) {
  const deny = () => assert.fail("Unapproved product IO or execution in S4b3");
  const root = "/RAM/sessions",
    rawPath = root + "/S.jsonl",
    workspace = "/RAM/workspace",
    attachmentPath = workspace + "/readme.txt";
  const state = {
    authorized: true,
    current: true,
    imagePending: false,
    imageStores: 0,
    attachmentReads: 0,
    rawAppends: [],
    handles: [],
    requests: [],
    skills: [],
  };
  const graph = { state, jobs: [], verified: false };
  fixtures.add(graph);
  const acknowledged = new Set(),
    expectedCauses = new Set(),
    tracked = new Map();
  const markerFailure = new Error("RAM original marker FD close unknown");
  const readFailure = new Error("RAM original attachment FD close unknown");
  const own = (original, label, allowed) => {
    if (tracked.has(original)) return original;
    const job = { original, label, status: "pending", reason: undefined, allowed };
    tracked.set(original, job);
    graph.jobs.push(job);
    job.observer = original.then(
      () => {
        job.status = "fulfilled";
      },
      (reason) => {
        job.status = "rejected";
        job.reason = reason;
      },
    );
    return original;
  };
  const watch = (object, names) => {
    for (const name of names) {
      const actual = object[name];
      object[name] = function (...args) {
        return own(actual.apply(this, args), name);
      };
    }
    return object;
  };
  const rejects = async (original, expected) => {
    own(original, "expected business rejection");
    await own(assert.rejects(original, expected), "rejection assertion");
    acknowledged.add(original);
    expectedCauses.add(tracked.get(original).reason);
  };
  let serial = 0n;
  const nodes = new Map();
  const create = (path, directory, bytes = Buffer.alloc(0)) => {
    const node = { directory, bytes, ino: ++serial, stamp: 1700000000000000000n };
    nodes.set(path, node);
    return node;
  };
  create(root, true);
  create(workspace, true);
  create(rawPath, false);
  create(attachmentPath, false, Buffer.from("RAM 附件内容\n"));
  const get = (path) => {
    assert.ok(path === workspace || path.startsWith(workspace + "/") || path.startsWith(root));
    const node = nodes.get(path);
    if (node === undefined) throw Object.assign(new Error("RAM ENOENT"), { code: "ENOENT" });
    return node;
  };
  const info = (node) => ({
    dev: 1n,
    ino: node.ino,
    size: BigInt(node.bytes.length),
    mtimeNs: node.stamp,
    ctimeNs: node.stamp,
    mtimeMs: Number(node.stamp / 1000000n),
    ctimeMs: Number(node.stamp / 1000000n),
    isFile: () => !node.directory,
    isDirectory: () => node.directory,
    isSymbolicLink: () => false,
  });
  const segmentRoot = root + "/.segments/S";
  const bucket =
    "(?:" +
    root +
    "/\\.writes/S|" +
    segmentRoot +
    "/\\.writes/(?:index|[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2}))";
  const metadata = new RegExp("^" + bucket + "/[a-f0-9-]{36}\\.(json|done)$", "u");
  const dataPath = (path) =>
    path === rawPath ||
    new RegExp("^" + segmentRoot + "/[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2}\\.jsonl$", "u").test(
      path,
    );
  const directoryPath = (path) =>
    [
      root,
      root + "/.writes",
      root + "/.writes/S",
      root + "/.segments",
      segmentRoot,
      segmentRoot + "/.writes",
    ].includes(path) || new RegExp("^" + bucket + "$", "u").test(path);
  const fs = {
    rename: deny,
    writeFile: deny,
    realpath: async (path) => {
      get(path);
      return path;
    },
    lstat: async (path) => info(get(path)),
    stat: async (path) => info(get(path)),
    mkdir: async (path) => {
      assert.ok(directoryPath(path));
      if (!nodes.has(path)) create(path, true);
    },
    readdir: async (path) => {
      assert.ok(directoryPath(path));
      get(path);
      return [...nodes.keys()]
        .filter((key) => key.startsWith(path + "/") && !key.slice(path.length + 1).includes("/"))
        .map((key) => key.slice(path.length + 1));
    },
    open: async (path, flags) => {
      assert.ok(
        path === rawPath ||
          path === attachmentPath ||
          dataPath(path) ||
          path === segmentRoot + "/index.jsonl" ||
          metadata.test(path),
      );
      if (path === attachmentPath) assert.equal(flags, 0);
      else assert.ok(["r", "wx+", "ax+", 1026].includes(flags));
      if (flags === "wx+" || flags === "ax+") {
        assert.equal(nodes.has(path), false, "Exclusive RAM create cannot replace original bytes");
        create(path, false);
      }
      const node = get(path);
      const file = {
        path,
        closed: false,
        marker: false,
        stat: async () => {
          assert.equal(file.closed, false);
          return info(node);
        },
        read: async (buffer, offset, length, position) => {
          assert.equal(file.closed, false);
          assert.ok(length <= 64 * 1024);
          const bytesRead = Math.min(length, node.bytes.length - position);
          assert.ok(bytesRead >= 0);
          node.bytes.copy(buffer, offset, position, position + bytesRead);
          if (path === attachmentPath) {
            state.attachmentReads++;
            if (state.revokeAtRead) state.authorized = false;
          }
          return { bytesRead };
        },
        appendFile: async (bytes) => {
          assert.equal(file.closed, false);
          assert.notEqual(path, attachmentPath);
          assert.notEqual(flags, "r");
          assert.ok(node.bytes.length + bytes.length <= 1024 * 1024);
          assert.ok(
            [...nodes.values()].reduce((sum, value) => sum + value.bytes.length, 0) <
              4 * 1024 * 1024,
          );
          node.bytes = Buffer.concat([node.bytes, Buffer.from(bytes)]);
          node.stamp++;
          if (dataPath(path)) {
            const text = Buffer.from(bytes).toString("utf8");
            state.rawAppends.push(text);
            file.marker = text.includes('"name":"codant_guidance_adoption"');
          }
        },
        sync: async () => assert.equal(file.closed, false),
        close: async () => {
          if (file.marker && state.failMarkerClose) throw markerFailure;
          if (path === attachmentPath && state.failReadClose) throw readFailure;
          file.closed = true;
        },
        write: deny,
        writeFile: deny,
        truncate: deny,
      };
      for (const name of ["stat", "read", "appendFile", "sync", "close"]) {
        const actual = file[name];
        file[name] = (...args) =>
          own(
            actual(...args),
            path + ":" + name,
            (reason) =>
              name === "close" &&
              file.closed &&
              (reason === markerFailure || reason === readFailure),
          );
      }
      state.handles.push(file);
      return file;
    },
  };
  for (const [name, actual] of Object.entries(fs)) {
    fs[name] = (...args) =>
      own(
        actual(...args),
        "fs:" + name,
        (reason) =>
          reason?.code === "ENOENT" &&
          (directoryPath(args[0]) ||
            metadata.test(args[0]) ||
            dataPath(args[0]) ||
            args[0] === segmentRoot + "/index.jsonl"),
      );
  }
  const context = createContext(
    {
      Error,
      TypeError,
      AggregateError,
      Buffer,
      TextEncoder,
      TextDecoder,
      URL,
      process: Object.freeze({ platform: "linux" }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  for (const [name, source] of sources)
    modules.set(
      name,
      new SourceTextModule(source, {
        context,
        identifier: name,
        importModuleDynamically: deny,
      }),
    );
  const boundaries = [
    ["zod", { z }],
    [
      "node:crypto",
      {
        createHash,
        createHmac,
        randomUUID,
        randomBytes: (size) => {
          assert.equal(size, 32, "Only the fixture's private-tool MAC key is permitted");
          return Buffer.alloc(size);
        },
      },
    ],
    ["node:string_decoder", { StringDecoder }],
    ["node:path", { ...posix, posix, win32 }],
    ["node:fs", { constants: { O_RDWR: 2, O_APPEND: 1024, O_RDONLY: 0 } }],
    ["node:fs/promises", fs],
    ["ant/session-history", { sessionsDir: () => root, readSavedSessionFile: deny }],
    // S4c6 adds a read-only recovery import. The already-green S4b3 groups never call it.
    ["ant/write-domain", { captureWriteRoot: deny }],
    [
      "ant/session-compaction-persistence",
      {
        confirmPendingCompaction: async (entry) => assert.equal(entry.pendingCompaction, undefined),
        modelViewReferencePayload: deny,
      },
    ],
    [
      "ant/read-boundary",
      {
        readBoundary: async (path) => {
          assert.equal(path, workspace);
          return { logicalRoot: workspace, realRoot: workspace };
        },
        safeResolve: async (_boundary, path) => {
          assert.equal(path, "readme.txt");
          return attachmentPath;
        },
      },
    ],
    [
      "ant/image-session",
      {
        persistImage: async (sessionId, part, directory, owner) => {
          assert.equal(sessionId, "S");
          assert.equal(directory, root);
          assert.equal(owner.scope, entry.scout);
          state.imageStores++;
          if (state.failImage) {
            state.imagePending = true;
            throw new Error("RAM original image close unknown");
          }
          return {
            version: 1,
            sourceSessionId: "S",
            file: uuid(90) + ".png",
            mime: part.mime,
            sizeBytes: Buffer.from(part.dataB64, "base64").length,
            sha256: hash(Buffer.from(part.dataB64, "base64")),
          };
        },
        loadImage: deny,
        persistedText: (text) => text,
      },
    ],
    ["context/estimate", { estimateMessage: deny }],
    [
      "context/history-view",
      { normalizeHistory: deny, orderToolHooks: deny, createPostToolHook: deny },
    ],
    [
      "ant/mcp-audit",
      {
        confirmMcpAudit: () => {},
        mcpAuditRecord: () => undefined,
        projectAuditMessage: (value) => value,
        attachMcpAudit: deny,
        projectMcpCall: deny,
        isMcpCallReplaySafe: deny,
        projectPersistedMessage: (message) => {
          if (message.role === "assistant") {
            assert.equal(message.nativeSearch, undefined);
            assert.ok(!message.toolCalls?.some((call) => call.name.startsWith("mcp__")));
          }
          return message;
        },
      },
    ],
    [
      "ant/plan-audit",
      { readPlanFact: () => undefined, attachPlanFact: deny, planSourceFor: deny },
    ],
    [
      "ant/mcp-image-history",
      { projectMcpImageAudit: (_message, audit) => audit, storeMcpImageRefs: deny },
    ],
    ["ant/mcp-round", { adoptMcpRound: (value) => value, registerMcpCalls: deny }],
    [
      "context/request-view",
      {
        buildRequestView: (input) => ({
          limits: { history: 1024 },
          dropped: 0,
          fileProjections: [],
          request: { messages: input.history.slice(), tools: input.tools },
        }),
      },
    ],
    [
      "ant/mcp-output-guard",
      {
        McpOutputFailure: class UnexpectedMcpOutputFailure extends Error {
          constructor() {
            super();
            deny();
          }
        },
        McpOutputGuard: deny,
        mcpOutputGuard: deny,
      },
    ],
    [
      "ant/desktop-image-history",
      {
        readDesktopEvidence: () => undefined,
        desktopImagesPrepared: () => () => {},
        attachDesktopReceipt: deny,
        storeDesktopImageRefs: deny,
      },
    ],
    ["ant/desktop-tools", { desktopDiagnosticInput: deny, isDesktopTool: deny }],
    [
      "ant/permission",
      {
        MODE_PROMPTS: { confirm: "RAM mode" },
        WORKER_PROMPT: "RAM worker",
        checkPermission: deny,
        constrainPermissionMode: deny,
      },
    ],
    ["ant/tool-step", { runToolStep: deny }],
    ["ant/session-user-files-consumer", { adoptRecordedSessionUser: () => false }],
    ["context/user-file-status", { fileRequestSummary: () => ({}), fileFreshnessTask: deny }],
    ["skills/skill-tools", { isSkillTool: () => false }],
    ["skills/package-tools", { isSkillPackageTool: () => false }],
    ["ant/scout", { collectStream: async (result) => result }],
    ["ant/memory-tools", { memoryReadingEnabled: () => false }],
    ["ant/caste", { getCasteConfig: deny }],
    ["ant/worker-role", { scoutSearchFailure: () => undefined }],
    ["ant/session-init-owner", { sessionInitialization: () => undefined }],
    ["ant/session-init-tools", { initializationTools: deny }],
  ];
  for (const [name, values] of boundaries) {
    const key = name.startsWith("node:") || name === "zod" ? name : `ram:///${name}.js`;
    modules.set(
      key,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context },
      ),
    );
  }
  const link = (specifier, parent) => {
    const key = specifier.startsWith(".") ? new URL(specifier, parent.identifier).href : specifier;
    assert.ok(modules.has(key), `Unapproved import: ${specifier}`);
    return modules.get(key);
  };
  for (const name of [
    "ant/session-guidance-history",
    "ant/session-guidance",
    "ant/session-activity-access",
    "ant/session-history-persistence",
    "ant/tool-read",
    "ant/worker-message",
  ]) {
    const module = modules.get(`ram:///${name}.js`);
    if (module.status === "unlinked") await module.link(link);
    if (module.status === "linked") await module.evaluate({ timeout: 1000 });
  }
  assert.deepEqual(Object.keys(context.process), ["platform"]);
  assert.equal(context.fetch, undefined);
  assert.equal(context.setTimeout, undefined);
  const ns = (name) => modules.get(`ram:///${name}.js`).namespace;
  const readOwner = watch(new (ns("ant/tool-read").ToolReadOwner)(), ["drain"]);
  const controller = new AbortController();
  const current = () => {
    assert.equal(state.current, true, "RAM original Task source changed");
    controller.signal.throwIfAborted();
  };
  const execution = {
    taskId: "T",
    generation: 3,
    signal: controller.signal,
    assertCurrent: current,
  };
  const entry = {
    session: {
      id: "S",
      taskId: "T",
      generation: 3,
      submissionId: uuid(1),
      historyDirectory: root,
      workspaceRoot: workspace,
      history: [],
    },
    scout: { id: "A", readResources: readOwner },
    execution,
    persistedMessages: 0,
    persistedContext: true,
  };
  const persistence = new (ns("ant/session-history-persistence").SessionHistoryPersistence)();
  entry.historyWriter = watch(persistence.writer(root, "S", entry), [
    "recover",
    "checkpoint",
    "readGuidance",
    "append",
    "drain",
  ]);
  Object.assign(graph, { entry, persistence, readOwner });
  await entry.historyWriter.recover();
  const turn = {
    execution,
    controller,
    returned: false,
    workspaceRoot: workspace,
    sourceExecutionRoot: workspace,
    assertSourceCurrent: current,
  };
  const images = {
    assertSettled: (scope) => {
      assert.equal(scope, entry.scout);
      if (state.imagePending) throw new Error("RAM original image owner pending");
    },
  };
  const source = {
    kind: "codant-guidance",
    version: 1,
    inputId: uuid(2),
    revision: 1,
    contentSha256: hash(JSON.stringify(body)),
    userRecordId: uuid(3),
    activity: { sessionId: "S", taskId: "T", agentId: "A", generation: 3 },
  };
  const guidance = new (ns("ant/session-guidance-history").SessionGuidanceHistory)((selected) => {
    current();
    assert.deepEqual(plain(selected), source);
    channel.assertConsuming();
    return { entry, context: { execution, turn, readOwner, scope: entry.scout } };
  }, images);
  const access = watch(
    new (ns("ant/session-activity-access").SessionActivityAccess)(new Map([["S", entry]]), {
      guidanceHistory: guidance,
    }),
    ["prepareGuidance", "applyGuidance", "reconcileGuidance"],
  );
  const authorize = () => {
    if (!state.authorized) throw new Error("RAM guidance authority revoked");
  };
  let waiting = true;
  const channel = watch(
    new (ns("ant/session-guidance").SessionGuidanceChannel)(
      {
        hasPending: () => waiting,
        consume: async () => {
          state.prepared = await access.prepareGuidance(source);
          state.adoption = await access.applyGuidance(state.prepared, body, authorize);
          waiting = false;
          if (state.checkDuplicate)
            await rejects(
              access.applyGuidance(state.prepared, body, authorize),
              /用户ID、历史游标/,
            );
        },
        settle: async () => {
          await ns("ant/session-guidance-history").settleSessionGuidance(entry);
        },
      },
      current,
      () => {},
    ),
    ["consume", "close", "retryClose"],
  );
  const raw = async () => {
    const source = await own(
      ns("ant/history-source").HistorySource.open(rawPath),
      "logical source open",
    );
    graph.source = source;
    const size = Number((await own(source.stat({ bigint: true }), "logical stat")).size);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const result = await own(
        source.read(bytes, offset, Math.min(65536, size - offset), offset),
        "logical read",
      );
      assert.ok(result.bytesRead > 0);
      offset += result.bytesRead;
    }
    await own(source.close(), "logical source close");
    return bytes.toString("utf8");
  };
  return {
    own,
    rejects,
    state,
    entry,
    source,
    access,
    channel,
    readOwner,
    persistence,
    ns,
    current,
    raw: () => own(raw(), "logical raw"),
    rows: () =>
      own(
        own(raw(), "logical raw").then((text) =>
          text
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line)),
        ),
        "logical rows",
      ),
    verify: async () => {
      for (const job of graph.jobs) {
        assert.notEqual(job.status, "pending", job.label);
        if (job.status === "rejected")
          assert.ok(
            acknowledged.has(job.original) ||
              expectedCauses.has(job.reason) ||
              job.allowed?.(job.reason),
            job.label,
          );
      }
      await Promise.all(graph.jobs.map((job) => job.observer));
      assert.ok(state.handles.every((file) => file.closed));
      assert.equal(persistence.hasActiveWork, false);
      assert.equal(readOwner.hasActiveWork, false);
      channel.assertSettled();
      graph.verified = true;
    },
    instruction: () => ns("ant/session-guidance-history").currentSessionGuidanceText(entry, "T", 3),
    pending: () => ns("ant/session-guidance-history").hasPendingSessionGuidance(entry),
  };
}

test("S4b3 actual Worker consumes one original guidance user with file facts before model preparation and Skill selection", async () => {
  const f = await fixture({ text: "只读新的指导", files: [{ path: "readme.txt" }] });
  f.state.checkDuplicate = true;
  await f.rejects(f.access.prepareGuidance(f.source), /安全消费边界/);
  const approval = new AsyncLocalStorage(),
    noninteractive = new AsyncLocalStorage();
  const authority = () => {
    f.current();
    assert.equal(approval.getStore(), "original-owner");
    assert.equal(noninteractive.getStore(), false);
  };
  const bound = { model: "RAM", contextWindow: 4096 };
  const deny = () => assert.fail("No tool/model IO in this bounded Worker scenario");
  const deps = {
    caste: "worker",
    rootTaskId: "T",
    imageFiles: {},
    imageDirectory: "RAM",
    imageScope: {},
    maxToolRounds: 1,
    assertCurrent: authority,
    resolveAlias: deny,
    modelClient: {
      scopeBound: () => bound,
      adapterFor: () => ({
        stream: (_bound, request) => {
          authority();
          f.state.requests.push(plain(request));
          return { text: "RAM answer", toolCalls: [], usage: {}, finishReason: "stop" };
        },
      }),
      resolveWebSearch: async () => ({ mode: "none", reason: "RAM" }),
    },
    readFileState: { verify: async () => [] },
    getMode: () => "confirm",
    tools: { writeDomainContext: () => undefined },
    toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
    skillMessagesFor: async (text) => {
      authority();
      f.state.skills.push(text);
      return [];
    },
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (value) => value,
    observeSkillRequest: () => [],
    gitContext: async () => undefined,
    depositSkillTrail: authority,
    executeTool: deny,
  };
  const result = await f.own(
    approval.run("original-owner", () =>
      noninteractive.run(false, () =>
        f.ns("ant/worker-message").runWorkerMessage(
          deps,
          {
            sessionId: "S",
            taskId: "T",
            generation: 3,
            text: "原轮次问题",
            projectDoc: { content: "" },
            history: f.entry.session.history,
            boundModel: bound,
            guidance: f.channel,
            currentInstruction: () => f.instruction() ?? "原轮次问题",
            prepareContext: async () => {
              authority();
              assert.equal(f.instruction(), "只读新的指导");
              return f.entry.session.history;
            },
          },
          { emit: authority },
        ),
      ),
    ),
    "Worker original",
  );
  assert.equal(result.reply, "RAM answer");
  assert.deepEqual(f.state.skills, ["只读新的指导"]);
  assert.equal(f.state.requests.length, 1);
  const records = await f.rows(),
    user = records.find((row) => row.guidance !== undefined);
  assert.equal(records.filter((row) => row.guidance !== undefined).length, 1);
  assert.equal(user.recordId, f.source.userRecordId);
  assert.deepEqual(user.guidance, f.source);
  assert.equal(records.filter((row) => row.name === "codant_guidance_adoption").length, 1);
  assert.equal(f.state.attachmentReads, 1);
  const projected = f.state.requests[0].messages.find(
    (message) => message.content === "只读新的指导",
  );
  assert.equal(projected.fileAttachments[0].text, "RAM 附件内容\n");
  assert.equal(projected.fileAttachments[0].userRecordId, f.source.userRecordId);
  assert.equal(f.pending(), false);
  f.channel.assertSettled();
  assert.equal(
    f.ns("ant/session-guidance-history").currentSessionGuidanceText(f.entry, "other", 3),
    undefined,
  );
  await f.verify();
});

test("S4b3 authorization revoked at actual file read preserves audit, excludes the unadopted user and never rereads", async () => {
  const f = await fixture({ text: "待授权指导", files: [{ path: "readme.txt" }] });
  f.state.revokeAtRead = true;
  f.channel.open();
  await f.rejects(f.channel.consume(), /authority revoked/);
  assert.equal(f.pending(), true);
  assert.equal(f.instruction(), undefined);
  assert.equal(f.state.attachmentReads, 1);
  const result = await f.access.reconcileGuidance(f.state.prepared);
  assert.equal(result.state, "historySaved");
  assert.equal(f.pending(), false);
  assert.equal(f.entry.session.history.length, 0);
  assert.equal(f.entry.persistedMessages, 0);
  assert.equal(f.state.attachmentReads, 1);
  const rows = await f.rows();
  assert.equal(rows.filter((row) => row.guidance !== undefined).length, 1);
  assert.equal(rows.filter((row) => row.name === "codant_guidance_adoption").length, 0);
  assert.equal(
    rows.find((row) => row.name === "codant_user_file_attachments").facts[0].status,
    "failed",
  );
  const raw = await f.raw();
  assert.equal((await f.access.reconcileGuidance(f.state.prepared)).state, "historySaved");
  assert.equal(await f.raw(), raw);
  assert.equal(f.state.attachmentReads, 1);
  await f.channel.close("failed");
  await f.verify();
});

test("S4b3 marker, read-FD and image unknowns retain their original owners and reconcile without duplicate user or replay", async () => {
  for (const kind of ["marker", "read", "image"]) {
    const f = await fixture({
      text: "原失败指导",
      ...(kind === "read" ? { files: [{ path: "readme.txt" }] } : {}),
      ...(kind === "image" ? { images: [png] } : {}),
    });
    if (kind === "marker") f.state.failMarkerClose = true;
    if (kind === "read") f.state.failReadClose = true;
    if (kind === "image") f.state.failImage = true;
    f.channel.open();
    await f.rejects(f.channel.consume());
    assert.equal(f.pending(), true);
    assert.equal(f.instruction(), undefined);
    assert.equal(f.persistence.hasActiveWork, true);
    const readCount = f.state.attachmentReads,
      imageCount = f.state.imageStores,
      raw = await f.raw();
    await f.rejects(f.access.reconcileGuidance(f.state.prepared));
    assert.equal(f.pending(), true);
    assert.equal(await f.raw(), raw);
    assert.equal(f.state.attachmentReads, readCount);
    assert.equal(f.state.imageStores, imageCount);
    if (kind === "marker") {
      assert.equal(f.entry.historyWriter.hasUnconfirmedWork, true);
      f.state.failMarkerClose = false;
    }
    if (kind === "read") {
      assert.equal(f.readOwner.hasActiveWork, true);
      f.state.failReadClose = false;
      assert.deepEqual(plain(await f.readOwner.drain()), []); // Only captured RAM FD close callbacks.
    }
    if (kind === "image") f.state.imagePending = false; // Original RAM image port confirms its own owner.
    const result = await f.access.reconcileGuidance(f.state.prepared);
    assert.equal(
      result.state,
      kind === "marker" ? "viewAdopted" : kind === "read" ? "historySaved" : "absent",
    );
    assert.equal(f.pending(), false);
    assert.equal(f.state.attachmentReads, readCount);
    assert.equal(f.state.imageStores, imageCount);
    assert.equal(
      (await f.rows()).filter((row) => row.guidance !== undefined).length,
      kind === "image" ? 0 : 1,
    );
    assert.equal(
      (await f.rows()).filter((row) => row.name === "codant_guidance_adoption").length,
      kind === "marker" ? 1 : 0,
    );
    assert.equal(f.entry.session.history.length, kind === "marker" ? 1 : 0);
    assert.equal(f.instruction(), kind === "marker" ? "原失败指导" : undefined);
    assert.ok(f.state.handles.every((file) => file.closed));
    await f.channel.close("failed");
    await f.verify();
  }
  // All directories, append batches, files and failed-close callbacks are RAM objects; no cleanup.
});
