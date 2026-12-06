// DDD19 S5-1b2 NEW: actual Journal/index/receipt/writer/reader with owned memory files.
// Author/root FULL same-SHA gates precede root-only FIRST. No old NEW is imported or executed.
// SQLite is only :memory:; actual migration 6 alone creates the two current index objects.
// This does not execute Store/Pipeline/cards/audit/report publication, Queue or model tools.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compiler = compilerEntry;
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const root = new URL("../../", import.meta.url);
const productHashes = {
  "packages/core/src/memory/commit-journal.ts":
    "97ec28885b942e19d59b37812c4b31f5ca4e96be66089712c3a06aee0a3c333d",
  "packages/core/src/memory/commit-source-index.ts":
    "20f079faade88fc12f775ce29bc2be08eb49f5303a6102db24c7818c7f3a710a",
  "packages/core/src/memory/commit-receipts.ts":
    "9430a56cbe300775daad83f3cfeaee6b244c2cc0e31b964dc0480e2094fdd382",
  "packages/core/src/memory/jobs.ts":
    "ac11f9aeafef611494c52ae5582783c2e8076db6cf95bb03eb4f7fd4bc414477",
  "packages/core/src/memory/commit-plan.ts":
    "2ad21e77587cd31bda8f191f5417a236682d360685c55649c68c6383fc80c1c7",
  "packages/core/src/memory/card-edit.ts":
    "80bfbddf483156a346ddad1a1f7184b4d248526c1cd37a80ef7bb351e0c48765",
  "packages/core/src/memory/commit-files.ts":
    "428c04aba1a75db873ad1d22ac43b1eeca989899bac2565f6303dd0228972d03",
  "packages/core/src/ant/session-history-writer.ts":
    "266dafbc5a5382b3b0a7dd696e5a5892bf16cab1dc8b18a5db35419c19a0e389",
  "packages/core/src/ant/session-history-source.ts":
    "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "packages/core/src/model/types.ts":
    "78e5c1e9cca78a3969174a8b18a3f90dffef1a707dde8ed5e510bb3120fe537d",
};
const code = new Map();
for (const [relative, expected] of Object.entries(productHashes)) {
  const identifier = new URL(relative, root).href;
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.equal(hash(raw), expected, relative);
  const output = ts.transpileModule(raw, {
    fileName: relative,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.deepEqual(
    output.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error),
    [],
  );
  code.set(identifier, output.outputText);
}

const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
const zodCode = new Map();
function readZod(identifier) {
  if (zodCode.has(identifier)) return;
  assert.ok(identifier.startsWith(zodRoot) && identifier.endsWith(".js") && zodCode.size < 128);
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.ok(Buffer.byteLength(raw) < 512 * 1024);
  zodCode.set(identifier, raw);
  const imports = [
    ...raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm),
    ...raw.matchAll(/^\s*import\s*"([^"]+)"/gm),
  ];
  for (const match of imports) {
    assert.ok(match[1].startsWith("."));
    readZod(new URL(match[1], identifier).href);
  }
}
readZod(new URL("index.js", zodRoot).href);
assert.equal(zodCode.size, 95);
assert.equal(
  hash(
    [...zodCode]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([url, raw]) => url.slice(zodRoot.length) + "\0" + hash(raw) + "\n")
      .join(""),
  ),
  "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
);

function sealed(context, replacements, deny) {
  const modules = new Map();
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let value;
    if (replacements.has(identifier)) {
      const exports = replacements.get(identifier);
      value = new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, item] of Object.entries(exports)) this.setExport(name, item);
        },
        { context, identifier },
      );
    } else {
      const source = code.get(identifier) ?? zodCode.get(identifier);
      if (source === undefined) return deny("unlisted source");
      value = new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("dynamic import"),
      });
    }
    modules.set(identifier, value);
    return value;
  }
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      const url = new URL(specifier, parent.identifier).href;
      const candidates = parent.identifier.startsWith(zodRoot)
        ? [url]
        : [url.replace(/\.js$/, ".ts"), url.replace(/\.js$/, ".tsx")];
      for (const candidate of candidates)
        if (code.has(candidate) || zodCode.has(candidate) || replacements.has(candidate))
          return module(candidate);
    }
    return deny("unlisted import: " + specifier);
  };
  return { module, modules, link };
}

const virtualRoot = path.resolve("D:/codant-memory-commit-journal-owned");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const record = (value) => JSON.stringify(value) + "\n";
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, original, seen = new Set()) => {
  if (error === original) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  return (
    contains(error.cause, original, seen) ||
    (Array.isArray(error.errors) && error.errors.some((item) => contains(item, original, seen)))
  );
};
const originSource = (generation, key = "session-one.jsonl") => ({
  kind: "session",
  scope: "project-one",
  key,
  version: "sha256-v1:" + hash("actual owned source generation " + generation),
});

async function closed() {
  const state = {
    cells: new Map(),
    handles: new Set(),
    allowedDirs: new Set([virtualRoot, path.join(virtualRoot, "changes")]),
    allowedFiles: new Map(),
    absent: new Set(),
    events: [],
    faults: [],
    stamp: 1000n,
    inode: 9_007_199_254_740_993n,
    uuids: 0,
    databaseCalls: 0,
    outside: 0,
    danger: 0,
    lastRaw: undefined,
    sqlFault: undefined,
  };
  const deny = (label) => {
    state.outside++;
    throw new Error("DENY outside owned Journal fixture: " + label);
  };
  const dangerous = () => {
    state.danger++;
    return deny("dangerous native operation");
  };
  const missing = () => Object.assign(new Error("Owned memory entry missing"), { code: "ENOENT" });
  const collision = () => Object.assign(new Error("Owned memory entry exists"), { code: "EEXIST" });
  let database;
  let loader;
  const sourceState = (batchId) =>
    database?.prepare("SELECT state FROM memory_commit_sources WHERE batch_id=?").get(batchId)
      ?.state;
  const cell = (kind, bytes = Buffer.alloc(0)) => ({
    kind,
    bytes: Buffer.from(bytes),
    dev: 18_014_398_509_481_985n,
    ino: ++state.inode,
    mtimeNs: ++state.stamp,
    ctimeNs: state.stamp,
  });
  state.cells.set(virtualRoot, cell("directory"));
  const ownDirectory = (name) => {
    if (!state.allowedDirs.has(name)) return deny("unlisted directory");
    if (state.absent.has(name)) throw missing();
    const current = state.cells.get(name);
    if (!current) throw missing();
    return current;
  };
  const info = (value, bigint = false) => ({
    dev: bigint ? value.dev : Number(value.dev),
    ino: bigint ? value.ino : Number(value.ino),
    size: bigint ? BigInt(value.bytes.length) : value.bytes.length,
    mtimeNs: value.mtimeNs,
    ctimeNs: value.ctimeNs,
    isFile: () => value.kind === "file",
    isDirectory: () => value.kind === "directory",
    isSymbolicLink: () => false,
  });
  const registerBatch = (batchId) => {
    assert.match(batchId, /^[a-f0-9]{64}$/u);
    assert.ok(state.allowedFiles.size < 256);
    const directory = path.join(virtualRoot, "changes", batchId);
    state.allowedDirs.add(directory);
    state.allowedDirs.add(path.join(directory, ".writes"));
    for (const stream of ["plan", "receipts"]) {
      state.allowedDirs.add(path.join(directory, ".writes", stream));
      state.allowedFiles.set(path.join(directory, stream + ".jsonl"), {
        batchId,
        stream,
        stage: "raw",
      });
    }
    return directory;
  };
  const registerUUID = (raw, uuid) => {
    assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    const owner = state.allowedFiles.get(raw);
    assert.equal(owner?.stage, "raw");
    const directory = path.join(path.dirname(raw), ".writes", owner.stream);
    for (const extension of ["json", "done"])
      state.allowedFiles.set(path.join(directory, uuid + "." + extension), {
        ...owner,
        stage: extension === "json" ? "intent" : "done",
      });
  };
  const put = (name, bytes) => {
    assert.ok(state.allowedFiles.has(name), "seed only a registered owned file");
    assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
    const previous = state.cells.get(name);
    if (previous) {
      previous.bytes = Buffer.from(bytes);
      previous.mtimeNs = previous.ctimeNs = ++state.stamp;
    } else state.cells.set(name, cell("file", bytes));
  };
  const fault = (stream, stage, operation, options = {}) => {
    const error =
      options.error ?? new Error("Owned " + stream + "/" + stage + " " + operation + " failure");
    state.faults.push({ stream, stage, operation, remaining: 1, ...options, error });
    return error;
  };
  const hit = (owner, operation, appended) => {
    const found = state.faults.find(
      (item) =>
        item.remaining > 0 &&
        item.stream === owner.stream &&
        item.stage === owner.stage &&
        item.operation === operation &&
        (!item.afterAppend || appended),
    );
    if (found) found.remaining--;
    return found;
  };
  const memoryFS = {
    mkdir: async (name, options) => {
      if (!state.allowedDirs.has(name) || options?.recursive !== true)
        return deny("mkdir outside registered directory");
      if (state.absent.has(name)) throw missing();
      state.events.push({ operation: "mkdir", name });
      if (!state.cells.has(name)) state.cells.set(name, cell("directory"));
    },
    realpath: async (name) => {
      ownDirectory(name);
      return name;
    },
    lstat: async (name, options) => {
      if (state.allowedDirs.has(name)) return info(ownDirectory(name), options?.bigint);
      if (!state.allowedFiles.has(name)) return deny("lstat outside registered file");
      const value = state.cells.get(name);
      if (!value || state.absent.has(name)) throw missing();
      return info(value, options?.bigint);
    },
    readdir: async (name) => {
      ownDirectory(name);
      return [...state.cells.keys()]
        .filter((key) => path.dirname(key) === name && !state.absent.has(key))
        .map((key) => path.basename(key));
    },
    open: async (name, flags, mode) => {
      const owner = state.allowedFiles.get(name);
      if (!owner) return deny("open outside registered file");
      assert.ok(mode === undefined || mode === 0o600);
      assert.ok(["r", "ax+", "wx+", existingAppend].includes(flags));
      if (flags === "ax+") assert.equal(owner.stage, "raw");
      if (flags === "wx+") assert.notEqual(owner.stage, "raw");
      if (state.absent.has(name)) throw missing();
      const failed = hit(owner, "open", false);
      if (failed) throw failed.error;
      let value = state.cells.get(name);
      if (flags === "ax+" || flags === "wx+") {
        if (value) throw collision();
        ownDirectory(path.dirname(name));
        value = cell("file");
        state.cells.set(name, value);
      } else if (!value) throw missing(); // Numeric O_APPEND never includes O_CREAT.
      if (owner.stage === "raw") state.lastRaw = name;
      const event = { operation: "open", name, flags, ...owner };
      state.events.push(event);
      let ended = false,
        appended = false;
      const live = () => {
        if (ended) return deny("closed owned FD reuse");
      };
      const handle = {
        stat: async (options) => {
          live();
          return info(value, options?.bigint);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.ok(
            Buffer.isBuffer(buffer) &&
              Number.isSafeInteger(position) &&
              position >= 0 &&
              length <= 64 * 1024,
          );
          const failed = hit(owner, "read", appended);
          if (failed) throw failed.error;
          const count = Math.max(0, Math.min(length, 4093, value.bytes.length - position));
          value.bytes.copy(buffer, offset, position, position + count);
          state.events.push({ operation: "read", name, position, length, count, ...owner });
          return { bytesRead: count, buffer };
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          const failed = hit(owner, "append", appended),
            count = failed ? (failed.partial ?? 0) : bytes.length;
          assert.ok(
            count >= 0 && count <= bytes.length && value.bytes.length + count <= 512 * 1024,
          );
          if (count) {
            value.bytes = Buffer.concat([value.bytes, bytes.subarray(0, count)]);
            value.mtimeNs = value.ctimeNs = ++state.stamp;
          }
          appended = true;
          state.events.push({
            operation: "append",
            name,
            count,
            indexedState: sourceState(owner.batchId),
            ...owner,
          });
          if (failed) throw failed.error;
        },
        sync: async () => {
          live();
          state.events.push({ operation: "sync", name, ...owner });
          const failed = hit(owner, "sync", appended);
          if (failed) throw failed.error;
        },
        close: async () => {
          if (ended) return;
          state.events.push({ operation: "close", name, ...owner });
          const failed = hit(owner, "close", appended);
          if (failed) throw failed.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      state.handles.add(handle);
      return handle;
    },
    rm: dangerous,
    unlink: dangerous,
    rmdir: dangerous,
    rename: dangerous,
    truncate: dangerous,
    copyFile: dangerous,
    mkdtemp: dangerous,
    link: dangerous,
  };
  const sqlAccess = {
    prepare(sql) {
      assert.ok(/^(?:SELECT|INSERT INTO|UPDATE)\b/u.test(sql.trim()));
      assert.ok(sql.includes("memory_commit_sources"));
      assert.ok(!/\b(?:ATTACH|DETACH|PRAGMA|DELETE|DROP|REPLACE)\b/iu.test(sql));
      const statement = database.prepare(sql);
      return Object.fromEntries(
        ["get", "all", "run"].map((method) => [
          method,
          (...args) => {
            const selected = state.sqlFault;
            if (
              method === "run" &&
              ((selected?.kind === "beforeRegister" && sql.trimStart().startsWith("INSERT INTO")) ||
                (selected?.kind === "beforeAccepting" && sql.includes("SET state='accepting'")))
            ) {
              state.sqlFault = undefined;
              throw selected.error;
            }

            if (
              selected?.kind === "afterAccepting" &&
              selected.armed &&
              method === "get" &&
              sql.startsWith("SELECT *")
            ) {
              state.sqlFault = undefined;
              throw selected.error;
            }
            if (
              selected?.kind === "beforeComplete" &&
              method === "run" &&
              sql.includes("SET state='complete'")
            ) {
              state.sqlFault = undefined;
              throw selected.error;
            }
            const result = statement[method](...args);
            state.events.push({ operation: "sql", method, sql });
            if (
              selected?.kind === "afterAccepting" &&
              method === "run" &&
              sql.includes("SET state='accepting'")
            )
              selected.armed = true;
            return result;
          },
        ]),
      );
    },
  };
  const getDatabase = () => {
    state.databaseCalls++;
    return sqlAccess;
  };
  const bounded = (buffer) => {
    assert.ok(buffer.length <= 512 * 1024);
    return buffer;
  };
  const context = createContext(
    {
      Buffer: Object.freeze({
        from: (value, encoding) => bounded(Buffer.from(value, encoding)),
        byteLength: Buffer.byteLength.bind(Buffer),
        alloc: (length) => {
          assert.ok(Number.isSafeInteger(length) && length >= 0 && length <= 512 * 1024);
          return Buffer.alloc(length);
        },
        concat: (items) => {
          assert.ok(items.reduce((sum, item) => sum + item.length, 0) <= 512 * 1024);
          return Buffer.concat(items);
        },
      }),
      URL,
      TextEncoder,
      TextDecoder,
      process: new Proxy(Object.create(null), { get: () => deny("process/environment") }),
      fetch: () => deny("fetch"),
      setTimeout: () => deny("timer"),
      clearTimeout: () => deny("timer"),
      setInterval: () => deny("timer"),
      clearInterval: () => deny("timer"),
      queueMicrotask: () => deny("microtask"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    [
      "node:crypto",
      {
        createHash: (algorithm) => {
          assert.equal(algorithm, "sha256");
          return createHash(algorithm);
        },
        randomUUID: () => {
          assert.ok(state.uuids < 64);
          const uuid = "00000000-0000-4000-8000-" + (++state.uuids).toString(16).padStart(12, "0");
          registerUUID(state.lastRaw, uuid);
          return uuid;
        },
      },
    ],
    [
      "node:fs",
      {
        constants: Object.freeze({ O_RDWR: constants.O_RDWR, O_APPEND: constants.O_APPEND }),
        existsSync: dangerous,
        mkdirSync: dangerous,
      },
    ],
    ["node:fs/promises", memoryFS],
    ["node:path", { join: path.join, resolve: path.resolve }],
    ["node:os", { homedir: () => deny("native OS") }],
    ["node:module", { createRequire: () => deny("product native require") }],
    // These unrelated jobs exports are linked but never called: only MIGRATIONS[5].sql is used.
    [
      new URL("packages/core/src/memory/compaction-trace.ts", root).href,
      { encodeCompactionTrace: () => deny("compaction trace"), TRACE_MAX_CHARS: 0 },
    ],
    [
      new URL("packages/core/src/context/model-view-schema.ts", root).href,
      { modelViewReferenceSchema: Object.freeze({ parse: () => deny("model-view schema") }) },
    ],
  ]);
  loader = sealed(context, replacements, deny);
  const release = async () => {
    // Only this fixture's FD/SQL/module resources. Never Journal/Writer drain or other business retry.
    state.faults.length = 0;
    state.sqlFault = undefined;
    for (const handle of [...state.handles]) await handle.close();
    if (database?.isOpen) database.close();
    loader.modules.clear();
    assert.equal(state.handles.size, 0);
    assert.equal(state.outside, 0);
    assert.equal(state.danger, 0);
  };
  try {
    const module = (relative) =>
      loader.module(new URL("packages/core/src/" + relative + ".ts", root).href);
    const actual = module("memory/commit-journal");
    await actual.link(loader.link);
    await actual.evaluate();
    const jobs = module("memory/jobs");
    await jobs.link(loader.link);
    await jobs.evaluate();
    const migration = jobs.namespace.MIGRATIONS.find((value) => value.version === 6);
    assert.equal(jobs.namespace.MIGRATIONS.length, 6);
    assert.ok(
      migration &&
        !/\b(?:ATTACH|DETACH|PRAGMA|DELETE|DROP|INSERT|UPDATE|ALTER)\b/iu.test(migration.sql),
    );
    assert.equal((migration.sql.match(/CREATE /gu) ?? []).length, 2);
    database = new DatabaseSync(":memory:");
    database.exec(migration.sql);
    const Journal = actual.namespace.MemoryCommitJournal;
    const Index = module("memory/commit-source-index").namespace.MemoryCommitSourceIndex;
    const plan = module("memory/commit-plan").namespace;
    const receipts = module("memory/commit-receipts").namespace;
    const journal = new Journal(virtualRoot, getDatabase);
    const index = new Index(getDatabase);
    assert.equal(state.databaseCalls, 0);
    assert.equal(state.events.length, 0);
    assert.equal(journal.hasResources, false);
    const rawPath = (value, stream = "plan") =>
      path.join(virtualRoot, "changes", value.batchId, stream + ".jsonl");
    return {
      ...plan,
      ...receipts,
      state,
      journal,
      index,
      registerBatch,
      fault,
      put,
      rawPath,
      fresh: () => new Journal(virtualRoot, getDatabase),
      raw: (value, stream = "plan") => state.cells.get(rawPath(value, stream))?.bytes,
      sqlFault(kind) {
        const error = new Error("Owned source index " + kind + " failure");
        state.sqlFault = { kind, error, armed: false };
        return error;
      },
      sourceRows: () =>
        database
          .prepare("SELECT * FROM memory_commit_sources ORDER BY rowid")
          .all()
          .map((value) => ({ ...value })),
      hide(name) {
        assert.ok(state.allowedDirs.has(name) || state.allowedFiles.has(name));
        state.absent.add(name);
      },
      directory(value) {
        const directory = registerBatch(value.batchId);
        for (const name of [path.join(virtualRoot, "changes"), directory])
          if (!state.cells.has(name)) state.cells.set(name, cell("directory"));
        return directory;
      },
      done: release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
async function using(operation) {
  const h = await closed();
  try {
    await operation(h);
  } finally {
    await h.done();
  }
}
function proposal(h, source = originSource(1), count = 1) {
  const batchId = h.memoryCommitId(source),
    issuedAt = 1791072000000;
  h.registerBatch(batchId);
  const ops = Array.from({ length: count }, (_, index) => {
    const id = "owned-memory-" + index,
      opId = batchId + "/" + index;
    const row = {
      id,
      scope: source.scope,
      topic: "notes",
      type: "reference",
      title: "原题" + index,
      importance: 5,
      strength: 6,
      created: "2026-09-01",
      modified: "2026-10-04",
      origin_session: "actual-older-session",
      manual: 0,
      path: path.join(virtualRoot, "projects", source.scope, "topics", id + ".md"),
      last_used: 17,
      status: "active",
      replaced_by: null,
      usage_count: 3,
    };
    const raw = Buffer.from(
      "---\r\nid: " +
        id +
        "\r\ntype: reference\r\ntitle: " +
        row.title +
        "\r\nimportance: 5\r\nmodified: 2026-10-04\r\nnotes: |\r\n  未知原文🙂\r\n---\r\n\r\n完整正文🙂\r\n",
    );
    const after = h.captureMemorySnapshot(
      raw,
      row,
      "projects/" + source.scope + "/topics/" + id + ".md",
    );
    return {
      opId,
      kind: "ADD",
      before: null,
      after,
      changedFields: [],
      auditLine: record({
        version: 2,
        changeId: opId,
        ts: issuedAt,
        id,
        scope: source.scope,
        op: "ADD",
        after_ref: {
          version: 1,
          batchId,
          opId,
          side: "after",
          bytes: after.bytes,
          sha256: after.sha256,
        },
      }),
    };
  });
  const body = "# 固定候选报告\n原来源 " + batchId + "\n原题与完整事实🙂\n";
  return {
    version: 1,
    source: { ...source },
    batchId,
    issuedAt,
    ops,
    report: { name: "diff-v2-" + batchId + ".md", body, sha256: hash(body) },
  };
}
const appended = (h, stream) =>
  h.state.events
    .filter(
      (event) => event.operation === "append" && event.stage === "raw" && event.stream === stream,
    )
    .reduce((sum, event) => sum + event.count, 0);
async function allReceipts(journal, plan) {
  for (const op of plan.ops) {
    await journal.receipt(plan, "file", op.opId);
    await journal.receipt(plan, "index", op.opId);
    await journal.receipt(plan, "audit", op.opId);
  }
  await journal.receipt(plan, "report");
  await journal.receipt(plan, "complete");
}

test("DDD19 S5-1b2: accepting CAS precedes storage and original owner retains failed payload", async () => {
  await using(async (h) => {
    const input = proposal(h),
      before = plain(input),
      payload = h.encodeMemoryCommitPlan(input);
    assert.equal(h.index.register(input.source).state, "registered");
    const accepted = await h.journal.accept(input);
    assert.equal(h.index.get(input.batchId).state, "accepted");
    assert.deepEqual(plain(accepted), before);
    assert.deepEqual(plain(input), before);
    assert.ok(Object.isFrozen(accepted) && Object.isFrozen(accepted.ops[0].after.row));
    assert.equal(h.raw(input).toString(), payload);
    assert.equal(h.raw(input).length, Buffer.byteLength(payload));
    assert.ok(
      h
        .memorySnapshotBytes(accepted.ops[0].after)
        .equals(h.memorySnapshotBytes(input.ops[0].after)),
    );
    assert.ok(
      h.state.events
        .filter((event) => event.operation === "append" && event.stream === "plan")
        .every((event) => event.indexedState === "accepting"),
    );
    const bytes = appended(h, "plan"),
      uuids = h.state.uuids;
    await h.journal.accept(input);
    assert.equal(appended(h, "plan"), bytes);
    assert.equal(h.state.uuids, uuids);
    await h.journal.drain();
    assert.equal(h.journal.hasResources, false);
  });
  await using(async (h) => {
    const input = proposal(h),
      payload = h.encodeMemoryCommitPlan(input);
    const primary = h.sqlFault("afterAccepting");
    await assert.rejects(h.journal.accept(input), (error) => error === primary);
    assert.equal(h.index.get(input.batchId).state, "accepting");
    assert.equal(h.journal.hasResources, true);
    assert.equal(appended(h, "plan"), 0);
    assert.equal(h.state.uuids, 0);
    await assert.rejects(h.fresh().load(input.batchId), /缺原受理元件/u);
    const different = plain(input);
    different.report.body += "different candidate";
    different.report.sha256 = hash(different.report.body);
    await assert.rejects(h.journal.accept(different), /原owner/u);
    input.report.body += "later caller change";
    input.report.sha256 = hash(input.report.body);
    await h.journal.drain();
    assert.equal(h.raw(input).toString(), payload);
    assert.equal(h.index.get(input.batchId).planHash, hash(payload));
    assert.equal(h.index.get(input.batchId).state, "accepted");
    assert.equal(h.journal.hasResources, false);
    assert.equal(h.state.uuids, 1);
  });
  await using(async (h) => {
    const input = proposal(h),
      payload = h.encodeMemoryCommitPlan(input);
    const original = h.sqlFault("beforeAccepting");
    await assert.rejects(h.journal.accept(input), (error) => error === original);
    assert.equal(h.index.get(input.batchId).state, "registered");
    assert.equal(h.journal.hasResources, true);
    assert.equal(appended(h, "plan"), 0);
    assert.equal(await h.fresh().load(input.batchId), undefined);
    input.report.body += "caller changed before warm load";
    input.report.sha256 = hash(input.report.body);
    const restored = await h.journal.load(input.batchId);
    assert.equal(h.encodeMemoryCommitPlan(restored), payload);
    assert.equal(h.raw(input).toString(), payload);
    assert.equal(h.index.get(input.batchId).state, "accepted");
    assert.equal(h.index.get(input.batchId).planHash, hash(payload));
    assert.equal(h.state.uuids, 1);
  });
  await using(async (h) => {
    const input = proposal(h),
      payload = h.encodeMemoryCommitPlan(input);
    const original = h.sqlFault("beforeRegister");
    await assert.rejects(h.journal.accept(input), (error) => error === original);
    assert.equal(h.index.get(input.batchId), undefined);
    assert.equal(h.journal.hasResources, true);
    assert.equal(appended(h, "plan"), 0);
    assert.equal((await h.journal.pending(originSource(2, "different-producer.jsonl"))).length, 0);
    assert.equal(h.index.get(input.batchId), undefined);
    assert.equal(h.state.uuids, 0);
    input.report.body += "caller changed before warm discovery";
    input.report.sha256 = hash(input.report.body);
    const restored = await h.journal.pending(originSource(2));
    assert.deepEqual(
      [...restored].map((value) => value.batchId),
      [input.batchId],
    );
    assert.equal(h.encodeMemoryCommitPlan(restored[0]), payload);
    assert.equal(restored[0].source.version, originSource(1).version);
    assert.equal(h.raw(input).toString(), payload);
    assert.equal(h.index.get(input.batchId).state, "accepted");
    assert.equal(h.index.get(input.batchId).planHash, hash(payload));
    assert.equal(h.state.uuids, 1);
  });
  await using(async (h) => {
    const input = proposal(h),
      payload = h.encodeMemoryCommitPlan(input),
      bytes = Buffer.from(payload);
    const cut = bytes.indexOf(Buffer.from("原题")) + 1;
    assert.ok(cut > 1);
    const primary = h.fault("plan", "raw", "append", { partial: cut });
    const close = h.fault("plan", "raw", "close", { afterAppend: true });
    await assert.rejects(
      h.journal.accept(input),
      (error) => contains(error, primary) && contains(error, close),
    );
    assert.equal(h.state.handles.size, 1);
    assert.equal(h.journal.hasResources, true);
    assert.equal(h.index.get(input.batchId).state, "accepting");
    assert.ok(h.raw(input).equals(bytes.subarray(0, cut)));
    const uuidCount = h.state.uuids;
    await h.journal.drain();
    assert.ok(h.raw(input).equals(bytes));
    assert.equal(appended(h, "plan"), bytes.length);
    assert.equal(h.state.uuids, uuidCount);
    assert.equal(h.state.handles.size, 0);
    assert.equal(h.index.get(input.batchId).state, "accepted");
    assert.equal(h.journal.hasResources, false);
  });
});

test("DDD19 S5-1b2: cold accepting or accepted loss never substitutes original plan or elements", async () => {
  for (const state of ["accepting", "accepted"])
    for (const loss of ["plan", "elements"])
      await using(async (h) => {
        const input = proposal(h),
          payload = h.encodeMemoryCommitPlan(input);
        if (state === "accepting") {
          const original = h.fault("plan", "done", "sync");
          await assert.rejects(h.journal.accept(input), (error) => contains(error, original));
        } else await h.journal.accept(input);
        assert.equal(h.index.get(input.batchId).state, state);
        const bytes = appended(h, "plan"),
          uuids = h.state.uuids;
        const preserved = Buffer.from(h.raw(input));
        if (loss === "plan") h.hide(h.rawPath(input));
        else h.hide(path.join(virtualRoot, "changes", input.batchId, ".writes", "plan"));
        const cold = h.fresh();
        await assert.rejects(cold.load(input.batchId));
        await assert.rejects(cold.accept(input));
        assert.equal(h.index.get(input.batchId).state, state);
        assert.equal(h.index.get(input.batchId).planHash, hash(payload));
        assert.equal(appended(h, "plan"), bytes);
        assert.equal(h.state.uuids, uuids);
        assert.ok(h.raw(input).equals(preserved));
        assert.equal(h.state.handles.size, 0);
      });
  await using(async (h) => {
    const input = proposal(h),
      payload = h.encodeMemoryCommitPlan(input);
    assert.equal(h.index.begin(input, hash(payload)).state, "accepting");
    const cold = h.fresh();
    await assert.rejects(cold.accept(input), /缺原受理元件/u);
    assert.equal(h.index.get(input.batchId).state, "accepting");
    assert.equal(h.raw(input), undefined);
    assert.equal(appended(h, "plan"), 0);
    assert.equal(h.state.uuids, 0);
  });
});

test("DDD19 S5-1b2: producer versions retain older pending order and unindexed evidence blocks discovery", async () => {
  await using(async (h) => {
    const older = proposal(h, originSource(1)),
      next = proposal(h, originSource(2));
    const unrelated = proposal(h, originSource(1, "unrelated.jsonl"));
    await h.journal.accept(older);
    h.index.register(next.source);
    await h.journal.accept(unrelated);
    assert.deepEqual(
      [...h.index.pending(next.source)].map((value) => value.batchId),
      [older.batchId, next.batchId],
    );
    const cold = h.fresh(),
      pending = await cold.pending(next.source);
    assert.deepEqual(
      [...pending].map((value) => value.batchId),
      [older.batchId],
    );
    assert.equal(pending[0].source.version, older.source.version);
    assert.equal(h.index.get(next.batchId).state, "registered");
    assert.equal(h.raw(next), undefined);
    await allReceipts(cold, pending[0]);
    assert.equal(h.index.get(older.batchId).state, "complete");
    const acceptedNext = await cold.accept(next);
    assert.equal(acceptedNext.source.version, next.source.version);
    const resumed = await cold.pending(next.source);
    assert.deepEqual(
      [...resumed].map((value) => value.batchId),
      [next.batchId],
    );
    assert.equal(h.index.get(unrelated.batchId).state, "accepted");
    assert.equal(h.raw(older).toString(), h.encodeMemoryCommitPlan(older));
  });
  await using(async (h) => {
    const input = proposal(h);
    h.directory(input);
    const before = h.sourceRows();
    await assert.rejects(h.journal.pending(input.source), /缺来源索引/u);
    assert.deepEqual(h.sourceRows(), before);
    assert.equal(h.sourceRows().length, 0);
    assert.equal(appended(h, "plan"), 0);
    assert.equal(h.state.uuids, 0);
    assert.equal(h.state.cells.get(h.directory(input)).kind, "directory");
  });
});

test("DDD19 S5-1b2: complete receipt requires full ordered scan and index retry never duplicates stages", async () => {
  await using(async (h) => {
    const input = proposal(h, originSource(1), 2),
      accepted = await h.journal.accept(input);
    const op = accepted.ops[0].opId,
      other = accepted.ops[1].opId;
    assert.equal((await h.journal.facts(accepted)).size, 0);
    await assert.rejects(h.journal.receipt(accepted, "index", op), /前置事实/u);
    await assert.rejects(h.journal.receipt(accepted, "file", accepted.batchId + "/wrong"), /身份/u);
    for (const phase of ["file", "index", "audit"]) await h.journal.receipt(accepted, phase, op);
    await assert.rejects(h.journal.receipt(accepted, "report"), /前置事实/u);
    for (const phase of ["file", "index", "audit"]) await h.journal.receipt(accepted, phase, other);
    await assert.rejects(h.journal.receipt(accepted, "complete"), /前置事实/u);
    await h.journal.receipt(accepted, "report");
    await h.journal.receipt(accepted, "complete");
    const lines = h
      .raw(input, "receipts")
      .toString()
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map((value) => [value.phase, value.opId]),
      [
        ["file", op],
        ["index", op],
        ["audit", op],
        ["file", other],
        ["index", other],
        ["audit", other],
        ["report", null],
        ["complete", null],
      ],
    );
    assert.ok(
      lines.every(
        (value) =>
          value.version === 1 &&
          value.batchId === accepted.batchId &&
          value.planHash === hash(h.encodeMemoryCommitPlan(input)),
      ),
    );
    const bytes = appended(h, "receipts"),
      uuids = h.state.uuids;
    for (const value of lines) await h.journal.receipt(accepted, value.phase, value.opId);
    assert.equal(appended(h, "receipts"), bytes);
    assert.equal(h.state.uuids, uuids);
    assert.equal(h.index.get(accepted.batchId).state, "complete");
    assert.equal((await h.journal.facts(accepted)).size, 8);
  });
  for (const corruptTail of [false, true])
    await using(async (h) => {
      const input = proposal(h),
        accepted = await h.journal.accept(input),
        original = h.sqlFault("beforeComplete");
      await assert.rejects(allReceipts(h.journal, accepted), (error) => error === original);
      assert.equal(h.index.get(input.batchId).state, "accepted");
      assert.ok((await h.journal.facts(accepted)).has(h.receiptKey("complete", null)));
      const originalRaw = Buffer.from(h.raw(input, "receipts")),
        bytes = appended(h, "receipts"),
        uuids = h.state.uuids;
      if (corruptTail)
        h.put(
          h.rawPath(input, "receipts"),
          Buffer.concat([originalRaw, Buffer.from('{"version":1')]),
        );
      const cold = h.fresh();
      if (corruptTail) {
        await assert.rejects(cold.load(input.batchId), /末行未完整/u);
        assert.equal(h.index.get(input.batchId).state, "accepted");
        assert.ok(
          h
            .raw(input, "receipts")
            .equals(Buffer.concat([originalRaw, Buffer.from('{"version":1')])),
        );
      } else {
        const restored = await cold.load(input.batchId);
        assert.equal(h.index.get(input.batchId).state, "complete");
        assert.equal(restored.batchId, input.batchId);
        await cold.receipt(restored, "complete");
        assert.ok(h.raw(input, "receipts").equals(originalRaw));
      }
      assert.equal(appended(h, "receipts"), bytes);
      assert.equal(h.state.uuids, uuids);
      assert.equal(h.state.handles.size, 0);
    });
});
