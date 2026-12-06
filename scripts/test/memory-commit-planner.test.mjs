// DDD19 S5-2b1 NEW: actual Store FIFO -> Automatic -> Planner, source/card validation and fixed public facts.
// Runtime FS is readonly exact Map; SQLite is literal :memory:. No old test is imported.
// Journal acceptance/Engine/Pipeline/undo/publication/native IO are not covered by this planning slice.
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
  "packages/core/src/memory/commit-cards.ts":
    "8f7f13ec1544b7c95ee87f252833d08bf3e894ec2d2b91b32a140c8a0ecfec61",
  "packages/core/src/memory/search-index.ts":
    "2dfa14bff25e47d19d6a6d1fdd7bc357f6bc23950983a91024f06dcf3d5ce36f",
  "packages/core/src/memory/store.ts":
    "4e7add18cd995062f7c327f1e1ebca278ad832dcda64efbf3424ab8d785a1855",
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
  "packages/core/src/memory/commit-audit.ts":
    "7b1f944b9dd6e97ecb14e0ca7f0a716e7ca20ef84b5dcd43801d24fb2a077800",
  "packages/core/src/memory/commit-planner.ts":
    "477767519fa3a259b384a677dc0ab81e08141297decc790f8b7d9db5713a7713",
  "packages/core/src/memory/automatic-mutations.ts":
    "9e3ac53678fd74d461ce9a9d918d7ef99f25e26091a9d7e929f0932ac32ec6d6",
  "packages/core/src/memory/card-file.ts":
    "5cea7da180e4f7c29c6401cc456fa16bb96358cc51a42c034e4e0fefc93bb9ff",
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

const virtualBase = path.resolve("D:/codant-memory-planner-owned");
const virtualRoot = path.join(virtualBase, "memory");
const plain = (value) => JSON.parse(JSON.stringify(value));
const source = (key = "owned-planning") => ({ kind: "direct", scope: "user", key, version: "g1" });
const unknown =
  "notes: |\r\n  title: Nested impostor\r\n  id: mem-impostor\r\n  keep: unchanged\r\n# retained comment\nopaque: original\r\n";
function row(suffix, overrides = {}) {
  return {
    id: "mem-stable-" + suffix,
    scope: "user",
    topic: "stable-" + suffix,
    type: "project",
    title: "Original " + suffix,
    importance: 5,
    strength: 9,
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-02-01T00:00:00.000Z",
    origin_session: "original-session.jsonl",
    manual: 0,
    path: path.join(virtualRoot, "user", "topics", "stable-" + suffix + ".md"),
    last_used: 111,
    status: "active",
    replaced_by: null,
    usage_count: 17,
    ...overrides,
  };
}
function raw(value, body) {
  return Buffer.from(
    "\uFEFF---\r\nid: " +
      value.id +
      "\r\ntype: " +
      value.type +
      "\r\ntitle: " +
      value.title +
      "\r\nimportance: " +
      value.importance +
      "\r\ncreated: " +
      value.created +
      "\r\nmodified: " +
      value.modified +
      "\r\norigin_session: " +
      value.origin_session +
      "\r\nstrength: " +
      value.strength +
      "\r\n" +
      unknown +
      "---\r\n" +
      body,
  );
}
function ownedGate(name) {
  let resolve;
  return {
    name,
    entered: false,
    promise: new Promise((done) => {
      resolve = done;
    }),
    release: () => resolve(),
  };
}

// Only already-listed card bytes and directories can be read. No candidate/journal/FD is created.
async function closed() {
  const state = {
    cells: new Map(),
    allowed: new Set(),
    reads: [],
    sql: [],
    gates: new Set(),
    tasks: new Set(),
    gate: undefined,
    afterRead: undefined,
    settings: [],
    stamp: 1000,
    inode: 1,
    now: 1791158400000,
    outside: 0,
    writes: 0,
    danger: 0,
  };
  const deny = (label) => {
    state.outside++;
    throw new Error("DENY outside owned planner: " + label);
  };
  const mutation = () => {
    state.writes++;
    return deny("unselected FS mutation");
  };
  const dangerous = () => {
    state.danger++;
    return deny("unselected dangerous IO");
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const addDirectory = (name) => {
    state.allowed.add(name);
    state.cells.set(name, {
      kind: "directory",
      ino: ++state.inode,
      bytes: Buffer.alloc(0),
      stamp: ++state.stamp,
    });
  };
  for (const name of [
    virtualBase,
    virtualRoot,
    path.join(virtualRoot, "user"),
    path.join(virtualRoot, "user", "topics"),
  ])
    addDirectory(name);
  const entry = (name) => {
    if (!state.allowed.has(name)) return deny("unlisted memory path");
    const value = state.cells.get(name);
    if (value === undefined) throw missing();
    return value;
  };
  const fsPort = {
    async realpath(name) {
      entry(name);
      return name;
    },
    async lstat(name, options) {
      const value = entry(name),
        bigint = options?.bigint === true;
      return {
        dev: bigint ? 1n : 1,
        ino: bigint ? BigInt(value.ino) : value.ino,
        size: bigint ? BigInt(value.bytes.length) : value.bytes.length,
        mtimeMs: value.stamp,
        ctimeMs: value.stamp,
        mtimeNs: BigInt(value.stamp) * 1000000n,
        ctimeNs: BigInt(value.stamp) * 1000000n,
        isFile: () => value.kind === "file",
        isDirectory: () => value.kind === "directory",
        isSymbolicLink: () => false,
      };
    },
    async readFile(name, encoding) {
      const value = entry(name);
      assert.equal(value.kind, "file");
      const bytes = Buffer.from(value.bytes);
      state.reads.push(name);
      if (state.gate?.name === name && !state.gate.entered) {
        state.gate.entered = true;
        await state.gate.promise;
      }
      const afterRead = state.afterRead;
      state.afterRead = undefined;
      afterRead?.();
      assert.ok(encoding === undefined || encoding === "utf8");
      return encoding === "utf8" ? bytes.toString("utf8") : bytes;
    },
    async readdir(name) {
      assert.equal(entry(name).kind, "directory");
      return [...state.cells]
        .filter(([file, value]) => value.kind === "file" && path.dirname(file) === name)
        .map(([file]) => path.basename(file));
    },
    open: mutation,
    mkdir: mutation,
    mkdtemp: mutation,
    writeFile: mutation,
    rename: dangerous,
    rm: dangerous,
    unlink: dangerous,
    link: dangerous,
  };
  let database, loader;
  const checkSQL = (sql) => {
    assert.equal(typeof sql, "string");
    if (/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/iu.test(sql))
      return deny("external SQLite operation");
  };
  const databasePort = () => {
    database ??= new DatabaseSync(":memory:");
    return {
      get isOpen() {
        return database.isOpen;
      },
      exec(sql) {
        checkSQL(sql);
        state.sql.push(sql);
        database.exec(sql);
      },
      prepare(sql) {
        checkSQL(sql);
        const statement = database.prepare(sql);
        return Object.fromEntries(
          ["get", "all", "run"].map((method) => [
            method,
            (...args) => {
              state.sql.push(method + ":" + sql);
              return statement[method](...args);
            },
          ]),
        );
      },
      close() {
        database.close();
      },
    };
  };
  const bounded = (value) => {
    assert.ok(value.length <= 512 * 1024);
    return value;
  };
  class FixtureDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [state.now] : args));
    }
    static now() {
      return state.now;
    }
  }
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
      Date: FixtureDate,
      URL,
      TextEncoder,
      TextDecoder,
      process: new Proxy(Object.create(null), { get: () => deny("process/env") }),
      fetch: () => deny("fetch"),
      setTimeout: () => deny("timer"),
      clearTimeout: () => deny("timer"),
      setInterval: () => deny("timer"),
      clearInterval: () => deny("timer"),
      queueMicrotask: () => deny("microtask"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const url = (relative) => new URL(relative, root).href;
  class MemorySettings {
    constructor() {
      this.writeEnabled = true;
      this.readEnabled = true;
      state.settings.push(this);
    }
    save() {
      return deny("settings save");
    }
    restore() {
      return deny("settings restore");
    }
  }
  class MemorySummaryReader {
    read() {
      return deny("summary");
    }
  }
  const replacements = new Map([
    [
      "node:crypto",
      {
        createHash: (algorithm) => {
          assert.equal(algorithm, "sha256");
          return createHash(algorithm);
        },
        randomUUID: () => deny("UUID not used by planning"),
      },
    ],
    ["node:fs/promises", fsPort],
    [
      "node:fs",
      {
        constants,
        existsSync: (name) => {
          assert.equal(name, virtualBase);
          return true;
        },
        mkdirSync: mutation,
      },
    ],
    [
      "node:path",
      {
        join: path.join,
        resolve: path.resolve,
        dirname: path.dirname,
        basename: path.basename,
        relative: path.relative,
        isAbsolute: path.isAbsolute,
        sep: path.sep,
      },
    ],
    ["node:os", { homedir: () => deny("homedir") }],
    [
      "node:module",
      {
        createRequire: () => (name) => {
          if (name !== "node:sqlite") return deny("require");
          return {
            DatabaseSync: class SyntheticCtor {
              constructor(name) {
                assert.equal(name, path.join(virtualBase, "memory.db"));
                return databasePort();
              }
            },
          };
        },
      },
    ],
    [url("packages/core/src/memory/settings.ts"), { MemorySettings }],
    [url("packages/core/src/memory/summary.ts"), { MemorySummaryReader }],
    [
      url("packages/core/src/memory/scoring.ts"),
      Object.fromEntries(
        ["effectiveStrength", "ratchet", "retrievalScore"].map((name) => [
          name,
          () => deny("scoring"),
        ]),
      ),
    ],
    [
      url("packages/core/src/memory/compaction-trace.ts"),
      { encodeCompactionTrace: () => deny("compaction"), TRACE_MAX_CHARS: 0 },
    ],
    [
      url("packages/core/src/context/model-view-schema.ts"),
      { modelViewReferenceSchema: { parse: () => deny("model view") } },
    ],
  ]);
  const release = async () => {
    for (const gate of state.gates) gate.release();
    await Promise.allSettled([...state.tasks]);
    if (database?.isOpen) database.close();
    loader?.modules.clear();
    state.cells.clear();
    assert.equal(state.outside, 0);
    assert.equal(state.writes, 0);
    assert.equal(state.danger, 0);
  };
  try {
    loader = sealed(context, replacements, deny);
    const load = async (relative) => {
      const module = loader.module(url(relative));
      if (module.status === "unlinked") await module.link(loader.link);
      if (module.status === "linked") await module.evaluate();
      return module.namespace;
    };
    const storeModule = await load("packages/core/src/memory/store.ts");
    const jobs = await load("packages/core/src/memory/jobs.ts");
    const plan = await load("packages/core/src/memory/commit-plan.ts");
    const audit = await load("packages/core/src/memory/commit-audit.ts");
    const edit = await load("packages/core/src/memory/card-edit.ts");
    const cardFile = await load("packages/core/src/memory/card-file.ts");
    const store = new storeModule.MemoryStore(virtualBase);
    assert.equal(state.reads.length, 0);
    assert.equal(state.sql.length, 0);
    assert.equal(database, undefined);
    let initialized = false;
    const initialize = () => {
      if (!initialized) {
        jobs.runMigrations(databasePort());
        initialized = true;
      }
    };
    return {
      state,
      store,
      release,
      ...storeModule,
      ...plan,
      ...audit,
      ...edit,
      ...cardFile,
      seed(value, body) {
        assert.equal(path.dirname(value.path), path.join(virtualRoot, "user", "topics"));
        const bytes = raw(value, body);
        assert.ok(bytes.length <= 128 * 1024);
        state.allowed.add(value.path);
        state.cells.set(value.path, {
          kind: "file",
          bytes,
          ino: ++state.inode,
          stamp: ++state.stamp,
        });
        initialize();
        const keys = Object.keys(value);
        database
          .prepare(
            "INSERT INTO cards (" +
              keys.join(",") +
              ") VALUES (" +
              keys.map(() => "?").join(",") +
              ")",
          )
          .run(...keys.map((key) => value[key]));
        return bytes;
      },
      allowAdd(input) {
        assert.equal(input.scope, "user");
        state.allowed.add(
          path.join(
            virtualRoot,
            "user",
            "topics",
            cardFile.topicSlug(input.title) +
              "-" +
              storeModule.memoryCardId(input).slice(4) +
              ".md",
          ),
        );
      },
      tables() {
        return plain({
          cards: database.prepare("SELECT * FROM cards ORDER BY id").all(),
          fts: database.prepare("SELECT id,title,content FROM cards_search ORDER BY id").all(),
          sources: database.prepare("SELECT * FROM memory_commit_sources").all(),
        });
      },
      bytes() {
        return [...state.cells]
          .filter(([, cell]) => cell.kind === "file")
          .map(([name, cell]) => [name, cell.bytes.toString("base64")]);
      },
      track(promise) {
        state.tasks.add(promise);
        return promise;
      },
      gate(name) {
        const gate = ownedGate(name);
        state.gates.add(gate);
        state.gate = gate;
        return gate;
      },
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
    await h.release();
  }
}
function untouched(h, tables, bytes) {
  assert.deepEqual(h.tables(), tables);
  assert.deepEqual(h.bytes(), bytes);
  assert.equal(h.state.writes, 0);
  assert.equal(h.state.danger, 0);
  assert.equal(h.state.outside, 0);
}

// One production FIFO, real WeakMap provenance and whole-batch validation. No mutation entry is called.
test("DDD19 S5-2b1: actual Store FIFO prepares complete batches without business effects", async () => {
  await using(async (h) => {
    const original = row("update"),
      remove = row("delete"),
      manual = row("manual", { manual: 1 });
    const originalRaw = h.seed(original, "Original 原文\r\n");
    const deleteRaw = h.seed(remove, "Delete full body\r\n");
    h.seed(manual, "Protected body\r\n");
    const before = await h.store.show(original.id),
      deleted = await h.store.show(remove.id);
    const protectedCard = await h.store.show(manual.id);
    assert.equal(before.id, original.id);
    assert.equal(before.title, original.title);
    assert.equal(before.manual, false);
    assert.equal(protectedCard.manual, true);
    const tables = h.tables(),
      bytes = h.bytes();
    const input = {
      type: "reference",
      title: "Updated knowledge",
      content: "Updated 正文",
      importance: 7,
    };
    const add = {
      scope: "user",
      type: "feedback",
      title: "Fresh knowledge",
      content: "Fresh body",
      originSession: "new-session.jsonl",
    };
    h.allowAdd(add);
    const mutations = [
      { kind: "UPDATE", before, input },
      { kind: "ADD", input: add },
      { kind: "DELETE", before: deleted },
    ];
    const inputBefore = plain(mutations),
      producer = source();
    const gate = h.gate(original.path);
    const first = h.track(h.store.prepareAutomatic(producer, mutations));
    for (let count = 0; count < 100 && !gate.entered; count++) await Promise.resolve();
    assert.equal(gate.entered, true);
    let secondFinished = false;
    const second = h.track(
      h.store.prepareAutomatic(source("FIFO-second"), []).then((plan) => {
        secondFinished = true;
        return plan;
      }),
    );
    const reads = h.state.reads.length;
    for (let count = 0; count < 10; count++) await Promise.resolve();
    assert.equal(secondFinished, false);
    assert.equal(h.state.reads.length, reads);
    gate.release();
    const prepared = await first;
    assert.equal((await second).ops.length, 0);
    assert.deepEqual(plain(mutations), inputBefore);
    assert.deepEqual(plain(prepared.ops.map((op) => op.kind)), ["UPDATE", "ADD", "DELETE"]);
    assert.equal(prepared.batchId, h.memoryCommitId(producer));
    assert.equal(prepared.issuedAt, h.state.now);
    const update = prepared.ops[0],
      addition = prepared.ops[1],
      deletion = prepared.ops[2];
    assert.deepEqual(h.memorySnapshotBytes(update.before), originalRaw);
    assert.deepEqual(plain(update.before.row), original);
    assert.equal(Object.keys(update.before.row).length, 16);
    assert.equal(update.before.logicalPath, "user/topics/stable-update.md");
    assert.deepEqual(plain(update.after.row), {
      ...original,
      type: input.type,
      title: input.title,
      importance: input.importance,
      modified: new Date(prepared.issuedAt).toISOString(),
    });
    const afterRaw = h.memorySnapshotBytes(update.after).toString("utf8");
    assert.ok(afterRaw.startsWith("\uFEFF---\r\n"));
    assert.ok(afterRaw.includes(unknown));
    assert.ok(afterRaw.endsWith("Updated 正文\r\n"));
    assert.deepEqual(plain(update.changedFields), [
      "type",
      "title",
      "importance",
      "modified",
      "content",
    ]);
    assert.equal(addition.before, null);
    assert.equal(addition.after.row.id, h.memoryCardId(add));
    assert.equal(addition.after.row.strength, 3);
    assert.equal(addition.after.row.usage_count, 0);
    assert.equal(addition.after.row.last_used, prepared.issuedAt);
    assert.equal(addition.after.row.manual, 0);
    assert.equal(addition.after.row.origin_session, add.originSession);
    assert.equal(addition.after.row.created, addition.after.row.modified);
    assert.equal(addition.after.row.status, null);
    assert.equal(addition.after.row.replaced_by, null);
    assert.equal(Object.keys(addition.after.row).length, 16);
    assert.equal(deletion.after, null);
    assert.deepEqual(h.memorySnapshotBytes(deletion.before), deleteRaw);
    assert.deepEqual(plain(deletion.before.row), remove);
    untouched(h, tables, bytes);

    // Existing identical knowledge is deduped through actual owner.card/Store source registration.
    const duplicate = await h.store.prepareAutomatic(source("dedupe"), [
      {
        kind: "ADD",
        input: {
          scope: before.scope,
          type: before.type,
          title: before.title,
          content: before.content,
        },
      },
    ]);
    assert.equal(duplicate.ops.length, 0);
    assert.equal(duplicate.report, null);
    await assert.rejects(
      h.store.prepareAutomatic(source("bad-batch"), [
        mutations[0],
        { kind: "DELETE", before: protectedCard },
      ]),
      /手编/,
    );
    await assert.rejects(
      h.store.prepareAutomatic(source("untrusted"), [{ kind: "DELETE", before: { ...before } }]),
      /可信源/,
    );
    const controller = new AbortController(),
      reason = new Error("owned planning cancelled");
    controller.abort(reason);
    await assert.rejects(
      h.store.prepareAutomatic(source("cancel-before"), mutations, controller.signal),
      (error) => error === reason,
    );
    const readsBeforeOff = h.state.reads.length;
    h.state.settings[0].writeEnabled = false;
    await assert.rejects(h.store.prepareAutomatic(source("write-off"), mutations), /写入已关闭/);
    assert.equal(h.state.reads.length, readsBeforeOff);
    h.state.settings[0].writeEnabled = true;
    const later = new AbortController(),
      laterReason = new Error("owned cancelled after read");
    h.state.afterRead = () => later.abort(laterReason);
    await assert.rejects(
      h.store.prepareAutomatic(source("cancel-after-read"), [mutations[0]], later.signal),
      (error) => error === laterReason,
    );
    untouched(h, tables, bytes);
    const cell = h.state.cells.get(original.path);
    cell.bytes = Buffer.from(
      originalRaw.toString("utf8").replace("Original 原文", "Externally revised"),
    );
    cell.stamp++;
    const changedBytes = h.bytes();
    await assert.rejects(
      h.store.prepareAutomatic(source("changed-source"), [mutations[0]]),
      /源在模型处理期间变化/,
    );
    untouched(h, tables, changedBytes);
  });
});

// Public preview limits are JS characters; the complete private raw and its references remain intact.
test("DDD19 S5-2b1: actual audit refs and redacted report freeze full private original bytes", async () => {
  await using(async (h) => {
    const secret = "sk-1234567890ABCDEFGHIJKLMNOP";
    const original = row("public", { title: "Private " + secret });
    const body = "x".repeat(16383) + "😀" + " after\r\napi_key=" + secret + "\r\n";
    const originalRaw = h.seed(original, body);
    const before = await h.store.show(original.id);
    const tables = h.tables(),
      bytes = h.bytes();
    const input = {
      type: "reference",
      title: "Updated " + secret,
      content: "中".repeat(17000) + "\npassword=private-token",
      importance: 7,
    };
    const producer = source("public-facts");
    const prepared = await h.store.prepareAutomatic(producer, [{ kind: "UPDATE", before, input }]);
    const op = prepared.ops[0],
      fact = h.decodeMemoryChange(JSON.parse(op.auditLine));
    assert.deepEqual(h.memorySnapshotBytes(op.before), originalRaw);
    assert.ok(h.memorySnapshotBytes(op.before).toString("utf8").includes(secret));
    assert.ok(h.memorySnapshotBytes(op.after).toString("utf8").includes(unknown));
    assert.ok(op.auditLine.endsWith("\n"));
    assert.equal(op.auditLine.slice(0, -1).includes("\n"), false);
    assert.ok(Buffer.byteLength(op.auditLine) <= 256 * 1024);
    assert.equal(op.auditLine.includes(secret), false);
    assert.equal(op.auditLine.includes("private-token"), false);
    assert.equal(fact.title, "Updated [REDACTED_SECRET]");
    assert.equal(fact.changeId, op.opId);
    assert.equal(fact.ts, prepared.issuedAt);
    assert.equal(fact.manual, false);
    assert.equal(fact.op, "UPDATE");
    for (const side of ["before", "after"]) {
      const snapshot = op[side],
        full = h.redactSecrets(
          h.readMemoryEditFields(h.memorySnapshotBytes(snapshot)).fields.content,
        );
      assert.deepEqual(plain(fact[side + "_ref"]), {
        version: 1,
        batchId: prepared.batchId,
        opId: op.opId,
        side,
        bytes: snapshot.bytes,
        sha256: snapshot.sha256,
      });
      assert.equal(snapshot.sha256, hash(h.memorySnapshotBytes(snapshot)));
      assert.equal(snapshot.bytes, h.memorySnapshotBytes(snapshot).length);
      assert.equal(fact[side + "_snapshot"].hash, hash(full));
      assert.equal(fact[side + "_snapshot"].originalChars, full.length);
      assert.equal(fact[side + "_snapshot"].truncated, true);
      assert.ok(fact[side + "_content"].length <= 16384);
      assert.equal(/[\uD800-\uDBFF]$/u.test(fact[side + "_content"]), false);
    }
    assert.equal(fact.before_content.length, 16383);
    assert.equal(fact.after_content.length, 16384);
    assert.ok(Buffer.byteLength(fact.after_content) > 16384);
    assert.equal(prepared.report.name, "diff-v2-" + prepared.batchId + ".md");
    assert.equal(prepared.report.sha256, hash(prepared.report.body));
    assert.ok(prepared.report.body.includes("已截断"));
    assert.ok(prepared.report.body.includes(op.opId));
    assert.equal(prepared.report.body.includes(secret), false);
    assert.equal(prepared.report.body.includes("private-token"), false);
    assert.deepEqual(plain(h.memoryCommitReport(prepared)), plain(prepared.report));
    for (const value of [
      prepared,
      prepared.source,
      prepared.ops,
      op,
      op.before,
      op.before.row,
      op.after,
      op.after.row,
      op.changedFields,
      prepared.report,
    ])
      assert.equal(Object.isFrozen(value), true);
    const encoded = h.encodeMemoryCommitPlan(prepared);
    producer.key = "later-key";
    producer.version = "g2";
    input.content = "later proposal";
    before.content = "later display";
    h.state.now += 86400000;
    assert.equal(h.encodeMemoryCommitPlan(prepared), encoded);
    assert.deepEqual(plain(h.memoryCommitReport(prepared)), plain(prepared.report));
    assert.equal(h.encodeMemoryCommitPlan(h.decodeMemoryCommitPlan(encoded)), encoded);
    untouched(h, tables, bytes);
  });
});

// A deduped ADD still owns the actual existing identity before it becomes a no-op.
test("DDD19 S5-2b1 correction: deduped ADD conflicts with actual legacy identity in either order", async () => {
  for (const kind of ["DELETE", "UPDATE"]) {
    for (const addFirst of [false, true]) {
      await using(async (h) => {
        const original = row("legacy-conflict");
        h.seed(original, "Existing complete knowledge 原文\r\n");
        const before = await h.store.show(original.id);
        const add = {
          kind: "ADD",
          input: {
            scope: before.scope,
            type: before.type,
            title: before.title,
            content: before.content,
          },
        };
        assert.notEqual(h.memoryCardId(add.input), before.id);
        assert.equal(before.id, original.id);
        const change =
          kind === "DELETE"
            ? { kind, before }
            : {
                kind,
                before,
                input: {
                  type: "reference",
                  title: "New proposal",
                  content: "New proposed body",
                  importance: 7,
                },
              };
        const mutations = addFirst ? [add, change] : [change, add];
        const inputBefore = plain(mutations),
          tables = h.tables(),
          bytes = h.bytes();
        const cells = h.state.cells.size,
          paths = h.state.allowed.size;
        await assert.rejects(
          h.store.prepareAutomatic(source("duplicate-" + kind + "-" + addFirst), mutations),
          /整批重复卡片身份/,
        );
        assert.deepEqual(plain(mutations), inputBefore);
        untouched(h, tables, bytes);
        assert.equal(h.state.cells.size, cells);
        assert.equal(h.state.allowed.size, paths);
        assert.deepEqual(h.tables().sources, []);
      });
    }
  }
});
