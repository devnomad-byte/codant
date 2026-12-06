// S4b1/S4b2: actual guidance/history recovery, encoding, schemas and original writer reads.
// Only fixed source/compiler files are read. Every product filesystem port is RAM or deny.
// No native SQLite, model, tool, disk write/delete, directory cleanup or product daemon is loaded.
import assert from "node:assert/strict";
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
]);
const sources = new Map();
for (const name of [
  "ant/session-guidance-recovery",
  "ant/session-guidance-reader",
  "ant/history-manager",
  "ant/history-model-source",
  "ant/history-source",
  "ant/session-model-history",
  "ant/session-history-identity",
  "ant/history-append-file",
  "ant/history-segment-writer",
  "ant/model-view",
  "ant/image-files",
  "ant/image-history",
  "ant/tool-read",
  "ant/file-version",
  "model/model-endpoint",
  "model/image",
  "model/image-validation",
  "context/session-model-selection-schema",
  "context/chat-reasoning-schema",
  "context/history-segment-schema",
  "ant/history-record",
  "ant/session-history-writer",
  "ant/session-history-source",
  "model/types",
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
const hash = (value) => createHash("sha256").update(value).digest("hex");
const line = (value) => JSON.stringify(value) + "\n";
const plain = (value) => JSON.parse(JSON.stringify(value));
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const checkpoint = (raw) => ({
  sessionId: "S",
  bytes: Buffer.byteLength(raw),
  sha256: hash(raw),
});
function gate(own) {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise: own(promise, "original RAM gate"), resolve };
}

const fixtures = new Set(),
  retained = new Set(),
  expectedRetained = new Set();
beforeEach(() => assert.equal(retained.size, 0, "An unexpected original RAM graph is retained"));
afterEach(() => {
  for (const f of fixtures) if (!f.verified) retained.add(f);
  for (const f of fixtures) if (f.verified) fixtures.delete(f);
});

async function fixture(raw = "") {
  const deny = () => assert.fail("Product writes, tools and external IO are forbidden here");
  const state = {
    raw,
    stamp: 1700000000000000000n,
    view: undefined,
    viewBytes: undefined,
    opens: [],
    reads: [],
    closes: 0,
  };
  const graph = { state, jobs: [], writers: new Set(), verified: false };
  fixtures.add(graph);
  const tracked = new Map(),
    acknowledged = new Set(),
    expectedCauses = new Set();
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
  const rejects = async (original, expected) => {
    own(original, "expected business rejection");
    await own(assert.rejects(original, expected), "rejection assertion");
    acknowledged.add(original);
    expectedCauses.add(tracked.get(original).reason);
  };
  const root = "/RAM/sessions",
    rawPath = root + "/S.jsonl",
    viewPath = root + `/views/S.${uuid(40)}.json`;
  const missing = () =>
    Object.assign(new Error("RAM missing metadata directory"), { code: "ENOENT" });
  const bytesAt = (path) => (path === rawPath ? Buffer.from(state.raw) : state.viewBytes);
  const fileInfo = (path) => ({
    dev: 1n,
    ino: path === rawPath ? 2n : 3n,
    size: BigInt(bytesAt(path).length),
    mtimeNs: state.stamp,
    ctimeNs: state.stamp,
    mtimeMs: Number(state.stamp / 1000000n),
    ctimeMs: Number(state.stamp / 1000000n),
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  });
  const fs = {
    stat: deny,
    mkdir: deny,
    rename: deny,
    writeFile: deny,
    readdir: deny,
    realpath: async (path) => {
      assert.ok(path === root || path === root + "/views");
      return path;
    },
    lstat: async (path) => {
      if (path === rawPath || path === viewPath) return fileInfo(path);
      if (path === root || path === root + "/views")
        return { isDirectory: () => true, isSymbolicLink: () => false };
      if (path === root + "/.writes" || path === root + "/.segments") throw missing();
      return deny();
    },
    open: async (path, flags) => {
      assert.ok(path === rawPath || (path === viewPath && state.viewBytes !== undefined));
      assert.equal(
        flags,
        "r",
        "The real writer is restricted to read-only checkpoint/recovery here",
      );
      const file = {
        path,
        closed: false,
        stat: async () => {
          assert.equal(file.closed, false);
          return fileInfo(path);
        },
        read: async (buffer, offset, length, position) => {
          assert.equal(file.closed, false);
          assert.ok(length <= 64 * 1024);
          state.reads.push({ path, length, position });
          if (state.readFault !== undefined) {
            state.closeFailure = state.readFault.close;
            throw state.readFault.error;
          }
          const bytes = bytesAt(path);
          const count = Math.min(length, bytes.length - position);
          bytes.copy(buffer, offset, position, position + count);
          return { bytesRead: count };
        },
        close: async () => {
          state.closes++;
          state.closeEntered?.resolve();
          if (state.closeGate) await state.closeGate.promise;
          if (state.closeFailure) throw state.closeFailure;
          file.closed = true;
        },
        write: deny,
        writeFile: deny,
        sync: deny,
        truncate: deny,
      };
      for (const name of ["stat", "read", "close"]) {
        const actual = file[name];
        file[name] = (...args) =>
          own(
            actual(...args),
            path + ":" + name,
            (reason) =>
              name === "close" &&
              graph.expectedUnknown?.file === file &&
              graph.expectedUnknown.cause === reason,
          );
      }
      state.opens.push(file);
      return file;
    },
  };
  for (const [name, actual] of Object.entries(fs)) {
    fs[name] = (...args) =>
      own(
        actual(...args),
        "fs:" + name,
        (reason) =>
          reason?.code === "ENOENT" && [root + "/.writes", root + "/.segments"].includes(args[0]),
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
    {
      codeGeneration: { strings: false, wasm: false },
    },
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
    ["node:path", { ...posix, posix, win32 }],
    ["node:string_decoder", { StringDecoder }],
    ["node:fs", { constants: { O_RDWR: 2, O_APPEND: 1024 } }],
    ["node:fs/promises", fs],
    ["ant/session-history", { readSavedSessionFile: deny }],
    ["ant/image-session", { persistImage: deny, loadImage: deny, persistedText: deny }],
    ["ant/desktop-image-history", { readDesktopEvidence: () => undefined }],
    ["context/estimate", { estimateMessage: deny }],
    ["context/history-view", { normalizeHistory: deny, orderToolHooks: deny }],
    [
      "ant/session-compaction-persistence",
      { confirmPendingCompaction: deny, modelViewReferencePayload: deny },
    ],
    [
      "ant/mcp-audit",
      {
        confirmMcpAudit: deny,
        mcpAuditRecord: () => undefined,
        projectAuditMessage: (value) => value,
        projectPersistedMessage: (message) => {
          if (message.role === "assistant") {
            assert.equal(message.nativeSearch, undefined);
            assert.ok(!message.toolCalls?.some((call) => call.name.startsWith("mcp__")));
          }
          return message;
        },
      },
    ],
    ["ant/plan-audit", { readPlanFact: () => undefined }],
    ["ant/mcp-image-history", { projectMcpImageAudit: (_message, audit) => audit }],
    [
      "ant/session-file-history",
      {
        assertPendingSessionFileAttachments: deny,
        confirmPendingSessionFileAttachments: deny,
        prepareFailedSessionFileAttachments: deny,
      },
    ],
  ];
  for (const [name, values] of boundaries) {
    const key = name.startsWith("node:") || name === "zod" ? name : `ram:///${name}.js`;
    modules.set(
      key,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [name, value] of Object.entries(values)) this.setExport(name, value);
        },
        { context },
      ),
    );
  }
  const main = modules.get("ram:///ant/history-manager.js");
  await main.link((specifier, parent) => {
    const key = specifier.startsWith(".") ? new URL(specifier, parent.identifier).href : specifier;
    assert.ok(modules.has(key), `Unapproved import: ${specifier}`);
    return modules.get(key);
  });
  await main.evaluate({ timeout: 1000 });
  assert.deepEqual(Object.keys(context.process), ["platform"]);
  assert.equal(context.fetch, undefined);
  const ns = (name) => modules.get(`ram:///${name}.js`).namespace;
  const views = new (ns("ant/model-view").ModelViewFiles)();
  graph.views = views;
  function Writer(...args) {
    const writer = new (ns("ant/session-history-writer").SessionHistoryWriter)(...args);
    graph.writers.add(writer);
    for (const name of ["recover", "checkpoint", "readGuidance", "append", "drain"]) {
      const actual = writer[name];
      writer[name] = (...params) => own(actual.apply(writer, params), "writer:" + name);
    }
    return writer;
  }
  return {
    own,
    rejects,
    state,
    views,
    HistorySource: ns("ant/history-source").HistorySource,
    capture: () =>
      own(ns("ant/history-model-source").captureModelHistory(root, "S"), "actual capture"),
    expectCause: (reason) => expectedCauses.add(reason),
    history: {
      ...main.namespace,
      loadModelHistory: (...args) =>
        own(main.namespace.loadModelHistory(...args), "load without writer"),
    },
    recordOf: modules.get("ram:///ant/history-record.js").namespace.recordOf,
    schemas: modules.get("ram:///context/model-view-schema.js").namespace,
    Writer,
    load: (confirmation) =>
      own(
        (async () => {
          assert.ok(
            [...graph.writers].every((writer) => !writer.hasUnconfirmedWork),
            "A cold cut cannot replace an unconfirmed original writer",
          );
          const writer = new Writer(root, "S");
          await writer.recover();
          const port =
            confirmation === undefined
              ? writer
              : {
                  checkpoint: () =>
                    own(
                      writer.checkpoint().then(() => confirmation),
                      "explicit mismatched checkpoint receipt",
                    ),
                };
          return await own(
            main.namespace.loadModelHistory(root, "S", views, port),
            "actual history load",
          );
        })(),
        "load fixture",
      ),
    acknowledge: (writer, cause) => {
      const file = state.opens.at(-1);
      assert.equal(writer.hasUnconfirmedWork, true);
      assert.equal(file.closed, false);
      assert.equal(state.closeFailure, cause);
      assert.ok(
        graph.jobs.some(
          (job) =>
            job.label === rawPath + ":close" && job.status === "rejected" && job.reason === cause,
        ),
      );
      graph.expectedUnknown = { writer, file, cause };
    },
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
      const unknown = graph.expectedUnknown;
      assert.ok(state.opens.every((file) => file.closed || file === unknown?.file));
      for (const writer of graph.writers)
        assert.equal(writer.hasUnconfirmedWork, writer === unknown?.writer);
      assert.equal(views.hasUnconfirmedClose, false);
      if (unknown) {
        assert.equal(unknown.file.closed, false);
        assert.equal(unknown.writer.hasUnconfirmedWork, true);
        expectedRetained.add(graph);
      }
      graph.verified = true;
    },
  };
}

function guidance(f, n, files = false) {
  const source = {
    kind: "codant-guidance",
    version: 1,
    inputId: uuid(n * 10 + 1),
    revision: 1,
    contentSha256: hash(`original queued body ${n}`),
    userRecordId: uuid(n * 10 + 2),
    activity: {
      sessionId: "S",
      taskId: "original-task",
      agentId: "original-ant",
      generation: 3,
    },
  };
  const message = {
    role: "user",
    content: `指导正文 ${n} 😀`,
    ...(files ? { files: [{ path: "readme.txt" }] } : {}),
  };
  const envelope = {
    id: source.userRecordId,
    createdAt: 1000 + n,
    source: "user",
    message,
    guidance: source,
  };
  const user = f.recordOf(message, "user", envelope);
  const sidecar = files
    ? {
        ts: 1000 + n,
        role: "system",
        name: "codant_user_file_attachments",
        version: 1,
        sessionId: "S",
        userRecordId: source.userRecordId,
        files: message.files,
        facts: [
          {
            kind: "file-attachment",
            version: 1,
            recordId: uuid(n * 10 + 3),
            userRecordId: source.userRecordId,
            sessionId: "S",
            taskId: "original-task",
            rootTaskId: "original-task",
            submissionId: uuid(n * 10 + 4),
            requestedPath: "readme.txt",
            status: "omitted",
            text: "",
            reason: "RAM no file read",
          },
        ],
      }
    : undefined;
  return { source, user, sidecar, envelope };
}
function batch(prefix, item, adopted = true) {
  const user = line(item.user),
    sidecar = item.sidecar === undefined ? "" : line(item.sidecar);
  const marker = {
    ts: 2000,
    role: "system",
    name: "codant_guidance_adoption",
    version: 1,
    source: item.source,
    base: checkpoint(prefix),
    result: {
      algorithm: "append-guidance-v1",
      userRecordSha256: hash(user),
      ...(sidecar ? { attachmentSha256: hash(sidecar) } : {}),
    },
  };
  return { raw: prefix + user + sidecar + (adopted ? line(marker) : ""), marker };
}

test("S4b1 recovery preserves guidance provenance and excludes unadopted users and sidecars from the model", async () => {
  const f = await fixture();
  const ordinary = { ts: 1, recordId: "ordinary", role: "user", content: "原普通消息" };
  const prefix = line(ordinary),
    item = guidance(f, 1, true);
  assert.deepEqual(plain(item.user.guidance), item.source);
  assert.throws(() => f.recordOf(item.envelope.message, "assistant", item.envelope));
  assert.throws(() =>
    f.recordOf(item.envelope.message, "user", { ...item.envelope, id: uuid(999) }),
  );
  f.state.raw = batch(prefix, item, false).raw;
  const audit = f.state.raw;
  const pending = await f.load();
  assert.deepEqual(plain(pending.items.map((value) => value.message)), [
    { role: "user", content: ordinary.content },
  ]);
  assert.equal(f.state.raw, audit);
  assert.ok(f.state.opens.length > 0, "Actual recovery reads the original logical history");
  assert.ok(f.state.opens.every((file) => file.path === "/RAM/sessions/S.jsonl" && file.closed));
  f.state.raw = batch(prefix, item).raw;
  const adopted = await f.load();
  assert.equal(adopted.items.length, 2);
  const restored = adopted.items[1];
  assert.deepEqual(plain(restored.guidance), item.source);
  assert.equal(restored.id, item.source.userRecordId);
  assert.deepEqual(plain(restored.message.fileAttachments), item.sidecar.facts);
  assert.equal(
    adopted.items.some((value) => value.message.name === "codant_guidance_adoption"),
    false,
  );
  assert.deepEqual(plain(f.history.envelopesOf([restored.message])[0].guidance), item.source);
  const second = guidance(f, 2);
  f.state.raw = batch(f.state.raw, second, false).raw;
  assert.equal(
    (await f.load()).items.length,
    2,
    "A later unadopted body never becomes an ordinary user",
  );
  await f.rejects(f.load({ ...checkpoint(f.state.raw), sha256: "0".repeat(64) }), /writer/);
  await f.rejects(f.history.loadModelHistory("/RAM/sessions", "S"), /writer/);
  await f.verify();
});

test("S4b1 compact recovery still validates original adoption and fails closed on corrupt or foreign facts", async () => {
  const f = await fixture(),
    item = guidance(f, 3, true);
  const prefix = line({ ts: 1, role: "user", recordId: "original", content: "original" });
  const original = batch(prefix, item);
  const reference = {
    ts: 3000,
    role: "system",
    name: "codant_model_view",
    version: 1,
    sessionId: "S",
    file: `S.${uuid(40)}.json`,
    hashAlgorithm: "sha256-utf8-v1",
    hash: "1".repeat(64),
    bytes: 1,
  };
  f.state.view = {
    version: 2,
    kind: "codant-model-view",
    sessionId: "S",
    createdAt: 3000,
    sourceSnapshot: "S.arc-1.jsonl",
    input: { algorithm: "sha256-json-v1", hash: "2".repeat(64), messageCount: 2 },
    history: [
      {
        id: "summary",
        createdAt: 3000,
        source: "compaction-summary",
        message: { role: "user", content: "已压缩视图" },
      },
    ],
  };
  f.state.viewBytes = Buffer.from(JSON.stringify(f.state.view));
  reference.hash = hash(f.state.viewBytes);
  reference.bytes = f.state.viewBytes.length;
  f.state.raw = original.raw + line(reference);
  const restored = await f.load();
  assert.equal(restored.persistentView, true);
  assert.equal(restored.items.length, 1);
  assert.equal(restored.items[0].id, "summary");
  const badMarker = plain(original.marker);
  badMarker.result.userRecordSha256 = "0".repeat(64);
  f.state.raw = batch(prefix, item, false).raw + line(badMarker) + line(reference);
  await f.rejects(f.load(), /采用凭据/);
  const wrongTask = {
    ...item,
    sidecar: {
      ...item.sidecar,
      facts: item.sidecar.facts.map((fact) => ({ ...fact, taskId: "other-task" })),
    },
  };
  f.state.raw = batch(prefix, wrongTask).raw + line(reference);
  await f.rejects(f.load(), /附件与原用户或任务/);
  f.state.raw = original.raw + line(reference);
  f.state.view.history = [
    {
      ...item.envelope,
      message: { ...item.envelope.message, fileAttachments: item.sidecar.facts },
    },
  ];
  f.state.viewBytes = Buffer.from(JSON.stringify(f.state.view));
  reference.hash = hash(f.state.viewBytes);
  reference.bytes = f.state.viewBytes.length;
  f.state.raw = original.raw + line(reference);
  assert.deepEqual(plain((await f.load()).items[0].guidance), item.source);
  f.state.raw = batch(prefix, item, false).raw + line(reference);
  await f.rejects(f.load(), /未确认或缺原审计/);
  f.state.view.history[0].guidance = {
    ...item.source,
    activity: { ...item.source.activity, sessionId: "other" },
  };
  assert.equal(f.schemas.modelViewSchema.safeParse(f.state.view).success, false);
  f.state.raw = prefix + '{"guidance":';
  await f.rejects(f.load(), /JSON损坏/);
  f.state.raw = original.raw.slice(0, -1);
  await f.rejects(
    f.load(),
    (error) => error.message === "原历史末行尚未完整，不能提供指导采用基点",
  );
  f.state.raw = original.raw;
  await f.rejects(
    f.load({ ...checkpoint(f.state.raw), bytes: Buffer.byteLength(f.state.raw) - 1 }),
    /writer/,
  );
  await f.verify();
});

test("S4b1 original writer checkpoint waits for read FD close and retains failed-close or changed-source ownership", async () => {
  const f = await fixture(line({ ts: 1, role: "user", content: "原历史 😀" }));
  const writer = new f.Writer("/RAM/sessions", "S");
  await f.rejects(writer.checkpoint(), /前缀尚未确认/);
  assert.equal(f.state.opens.length, 0);
  await writer.recover();
  f.state.closeEntered = gate(f.own);
  f.state.closeGate = gate(f.own);
  let done = false;
  const reading = f.own(
    writer.checkpoint().then((value) => {
      done = true;
      return value;
    }),
    "checkpoint derived view",
  );
  await f.own(Promise.race([f.state.closeEntered.promise, reading]), "original close entry");
  assert.equal(done, false);
  assert.equal(writer.hasUnconfirmedWork, true);
  f.state.closeGate.resolve();
  assert.deepEqual(plain(await reading), checkpoint(f.state.raw));
  assert.equal(writer.hasUnconfirmedWork, false);
  delete f.state.closeEntered;
  delete f.state.closeGate;
  const failure = new Error("RAM original read FD close unknown");
  f.state.closeFailure = failure;
  await f.rejects(writer.checkpoint(), (error) => error === failure);
  const handles = f.state.opens.length;
  assert.equal(writer.hasUnconfirmedWork, true);
  await f.rejects(writer.checkpoint(), /前缀尚未确认/);
  assert.equal(f.state.opens.length, handles, "No replacement read may bypass the retained FD");
  assert.equal(f.state.opens.at(-1).closed, false);
  const incomplete = await fixture('{"role":"user","content":"tail"}');
  const other = new incomplete.Writer("/RAM/sessions", "S");
  await other.recover();
  await incomplete.rejects(other.checkpoint(), /末行尚未完整/);
  incomplete.state.raw += "\n";
  incomplete.state.stamp++;
  await incomplete.rejects(other.checkpoint(), /确认后变化/);
  assert.equal(other.hasUnconfirmedWork, false);
  assert.equal(f.state.raw, line({ ts: 1, role: "user", content: "原历史 😀" }));
  f.acknowledge(writer, failure);
  await f.verify();
  await incomplete.verify();
  // The exact failed original writer/FD/cause graph stays strongly retained; it is not closed or replaced.
});

test("S4b2 designated prepared lookup distinguishes save cuts, survives later compact tails and rejects corrupt evidence", async () => {
  const f = await fixture(),
    item = guidance(f, 5, true);
  const prefix = line({ ts: 1, role: "user", recordId: "original", content: "原基点 😀" }),
    original = batch(prefix, item),
    prepared = { source: item.source, base: checkpoint(prefix) };
  const later =
    line({
      ts: 3000,
      role: "system",
      name: "codant_model_view",
      version: 1,
      sessionId: "S",
      file: `S.${uuid(60)}.json`,
      hashAlgorithm: "sha256-utf8-v1",
      hash: "1".repeat(64),
      bytes: 1,
    }) + line({ ts: 3001, role: "assistant", content: "x".repeat(160 * 1024) });
  // Each cut represents a restart with the same raw bytes; the only FD is an explicit RAM object.
  const openAt = async (raw) => {
    f.state.raw = raw;
    f.state.stamp++;
    if (writer !== undefined) assert.equal(writer.hasUnconfirmedWork, false);
    const next = new f.Writer("/RAM/sessions", "S");
    await next.recover();
    f.state.reads.length = 0;
    return next;
  };
  let writer;
  for (const [raw, expected] of [
    [prefix, "absent"],
    [prefix + line(item.user), "historySaved"],
    [batch(prefix, item, false).raw, "historySaved"],
    [original.raw + later, "viewAdopted"],
  ]) {
    writer = await openAt(raw);
    const result = await writer.readGuidance(prepared);
    assert.equal(result.state, expected);
    assert.deepEqual(
      plain(result),
      expected === "viewAdopted"
        ? { state: expected, adoption: original.marker }
        : { state: expected },
      "The lookup returns only the original small fact, never a retained user or model view",
    );
    assert.equal(f.state.raw, raw);
    assert.equal(writer.hasUnconfirmedWork, false);
    assert.equal(f.state.opens.at(-1).closed, true);
    if (expected === "viewAdopted") {
      assert.ok(f.state.reads.every(({ length }) => length <= 64 * 1024));
      assert.ok(
        Math.max(...f.state.reads.map(({ position, length }) => position + length)) <
          Buffer.byteLength(raw),
        "Selected lookup stops before the unrelated tail, even after a later compact reference",
      );
    }
  }
  await f.rejects(
    writer.readGuidance({ ...prepared, base: { ...prepared.base, sha256: "0".repeat(64) } }),
    /完整前缀不符/,
  );
  await f.rejects(
    writer.readGuidance({
      ...prepared,
      source: { ...item.source, activity: { ...item.source.activity, generation: 4 } },
    }),
    /活动身份不符/,
  );
  const badMarker = plain(original.marker);
  badMarker.result.attachmentSha256 = "0".repeat(64);
  writer = await openAt(batch(prefix, item, false).raw + line(badMarker));
  await f.rejects(writer.readGuidance(prepared), /采用标记与原基点或确定结果不符/);
  writer = await openAt(original.raw.slice(0, -1));
  await f.rejects(writer.readGuidance(prepared), /末行未完整/);
  writer = await openAt(Buffer.concat([Buffer.from(prefix), Buffer.from([0xff, 10])]));
  await f.rejects(writer.readGuidance(prepared), /encoded data was not valid/u);
  assert.equal(writer.hasUnconfirmedWork, false);
  assert.ok(f.state.opens.every((file) => file.closed));
  await f.verify();
  // No write/apply, pending-batch replay, image/file access or physical cleanup is entered.
});

// DDD11: real capture/recovery errors and their original read FD share one close outcome.
async function confirmModelHistoryFailure(f, failure, primary, close, usesViews) {
  if (close === undefined) {
    assert.equal(failure, primary.error);
    assert.ok(f.state.opens.every((file) => file.closed));
  } else {
    assert.ok(failure instanceof AggregateError);
    assert.equal(failure.errors.length, primary === undefined ? 1 : 2);
    if (primary !== undefined) assert.equal(failure.errors[0], primary.error);
    const closing = failure.errors.at(-1);
    assert.ok(closing instanceof AggregateError);
    assert.deepEqual(closing.errors, [close]);
    assert.equal(failure.cause, primary === undefined ? closing : primary.error);
    assert.ok(failure.historySource instanceof f.HistorySource);
    const failed = f.state.opens.filter((file) => !file.closed);
    assert.equal(failed.length, 1);
    assert.equal(f.state.closes, f.state.opens.length, "No implicit second close attempt");
    assert.equal(f.views.hasUnconfirmedClose, usesViews);
    const opens = f.state.opens.length,
      reads = f.state.reads.length;
    f.state.closeFailure = undefined;
    await f.own(failure.historySource.close(), "explicit same-source close confirmation");
    assert.equal(failed[0].closed, true);
    assert.equal(f.state.opens.length, opens, "Confirmation cannot reopen the source");
    assert.equal(f.state.reads.length, reads, "Confirmation cannot reread history");
    assert.equal(f.state.closes, opens + 1);
    assert.equal(f.views.hasUnconfirmedClose, false);
    f.expectCause(close);
  }
  if (primary !== undefined) f.expectCause(primary.error);
  await f.verify();
}

test("DDD11 capture keeps the original read cause and retained source when close also fails", async () => {
  const original = line({ role: "user", content: "original unchanged" });
  const readError = Object.freeze(new Error("RAM original history read failure"));
  const closeError = new Error("RAM original history close failure");
  for (const fault of [
    { error: readError },
    { error: readError, close: closeError },
    { error: undefined, close: closeError },
  ]) {
    const f = await fixture(original);
    f.state.readFault = fault;
    let failure;
    await f.rejects(f.capture(), (error) => {
      failure = error;
      return true;
    });
    assert.equal(f.state.raw, original);
    await confirmModelHistoryFailure(f, failure, { error: fault.error }, fault.close, false);
  }
});

test("DDD11 load keeps checkpoint causes and close-only failures with the original source owner", async () => {
  const checkpointError = Object.freeze(new Error("RAM original checkpoint failure"));
  const closeError = new Error("RAM original history close failure");
  for (const fault of [
    { primary: { error: checkpointError } },
    { primary: { error: checkpointError }, close: closeError, views: true },
    { primary: { error: null }, close: closeError },
    { close: closeError },
  ]) {
    const f = await fixture();
    f.state.raw = batch("", guidance(f, 71)).raw;
    const original = f.state.raw;
    const writer = new f.Writer("/RAM/sessions", "S");
    await writer.recover();
    const checkpoint = writer.checkpoint.bind(writer);
    writer.checkpoint = () =>
      f.own(
        (async () => {
          const result = await checkpoint();
          f.state.closeFailure = fault.close;
          if (fault.primary !== undefined) throw fault.primary.error;
          return result;
        })(),
        "fault after actual original checkpoint",
      );
    let failure;
    await f.rejects(
      f.history.loadModelHistory("/RAM/sessions", "S", fault.views ? f.views : undefined, writer),
      (error) => {
        failure = error;
        return true;
      },
    );
    assert.equal(f.state.raw, original);
    await confirmModelHistoryFailure(f, failure, fault.primary, fault.close, fault.views === true);
  }
});
