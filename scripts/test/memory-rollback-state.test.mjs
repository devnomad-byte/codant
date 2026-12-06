// DDD19 S1 NEW. Author/root same-SHA FULL gates precede its first execution.
// Actual Store/workspace/card/index code; product IO stays in one owned memory Map.
// ADD forget is wholly replaced. No real deletion, model/tool/network, host write, or cleanup.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const compiler = compilerEntry;
const hash = (value) => createHash("sha256").update(value).digest("hex");
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const core = new URL("../../packages/core/src/", import.meta.url);
const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
const sourceHashes = {
  "memory/workspace": "f209335b72c5d67e046426dbbb347c351f868bda85ce49d53c92e436c51cdb46",
  "memory/store": "22894121a99d857e9a2dedec4aaff7848879a6723de4f3b92e91a34e09b40b37",
};
const sources = new Map();
for (const name of [
  "memory/workspace",
  "memory/store",
  "memory/card-file",
  "memory/search-index",
  "memory/settings",
  "memory/summary",
  "memory/scoring",
  "memory/jobs",
  "memory/compaction-trace",
  "memory/audit-record",
  "model/types",
]) {
  const url = new URL(`${name}.ts`, core);
  const raw = readFileSync(url, "utf8");
  if (sourceHashes[name]) assert.equal(hash(raw), sourceHashes[name], name);
  const result = ts.transpileModule(raw, {
    fileName: url.pathname,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal(
    result.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
    0,
  );
  sources.set(url.href, result.outputText);
}
const zodSources = new Map();
const plain = (value) => JSON.parse(JSON.stringify(value));
const base = path.resolve("/.codant-virtual-ddd19-rollback");
const root = path.join(base, "memory");
const bucket = path.join(root, "user");
const topics = path.join(bucket, "topics");
const logPath = path.join(root, "memory_changes.log");
const indexPath = path.join(bucket, "MEMORY.md");
const settingsPath = path.join(root, "settings.json");
const originalPrefix = JSON.stringify({
  ts: 1,
  op: "ADD",
  id: "kept-old",
  title: "Original audit",
});

async function closed() {
  const state = {
    outside: 0,
    dangerAttempts: 0,
    handles: 0,
    closes: 0,
    publications: 0,
    sequence: 0,
    serial: 0,
    now: Date.UTC(2026, 9, 4),
    database: undefined,
    files: new Map(),
    directories: new Set([base]),
    writes: new Set([indexPath]),
    actions: { show: 0, update: 0, save: 0, forget: 0 },
    afterShow: undefined,
    shown: undefined,
    forgotten: undefined,
    failTemporary: false,
    failAppend: false,
  };
  const failure = new Error("Owned memory fixture failure");
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD19 S1 fixture");
  };
  const dangerous = () => {
    state.dangerAttempts++;
    return outside();
  };
  const missing = () =>
    Object.assign(new Error("Owned memory entry is missing"), { code: "ENOENT" });
  const knownDirectories = new Set([base, root, bucket, topics, path.join(root, "projects")]);
  const put = (name, raw) => {
    assert.ok(state.writes.has(name) || name === logPath || name === settingsPath);
    assert.ok(Buffer.byteLength(raw) <= 256 * 1024);
    state.files.set(name, { raw: Buffer.from(raw), ino: ++state.serial, mtimeMs: state.serial });
  };
  const file = (name) => {
    if (!state.writes.has(name) && name !== logPath && name !== settingsPath) return outside();
    const entry = state.files.get(name);
    if (!entry) throw missing();
    return entry;
  };
  const mkdir = (name, options) => {
    if (!knownDirectories.has(name) || options?.recursive !== true) return outside();
    for (const directory of [root, bucket, topics])
      if (directory === name || path.relative(directory, name).startsWith("..") === false)
        state.directories.add(directory);
    state.directories.add(name);
  };
  const read = (name, encoding) => {
    const raw = Buffer.from(file(name).raw);
    if (encoding === "utf8") return raw.toString("utf8");
    if (encoding === undefined) return raw;
    return outside();
  };
  const memoryFS = {
    mkdir: async (...args) => mkdir(...args),
    readdir: async (name) => {
      if (!knownDirectories.has(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return [...state.files.keys()]
        .filter((entry) => path.dirname(entry) === name)
        .map((entry) => path.basename(entry));
    },
    realpath: async (name) => {
      if (!knownDirectories.has(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name) => {
      const entry = file(name);
      return {
        dev: 1,
        ino: entry.ino,
        size: entry.raw.length,
        mtimeMs: entry.mtimeMs,
        isFile: () => true,
        isSymbolicLink: () => false,
      };
    },
    readFile: async (...args) => read(...args),
    writeFile: async (name, raw, options) => {
      if (!state.writes.has(name) || typeof raw !== "string") return outside();
      if (name === indexPath ? options !== "utf8" : options?.encoding !== "utf8") return outside();
      if (name !== indexPath && path.basename(name).startsWith(".memory-")) {
        assert.equal(options.flag, "wx");
        assert.equal(state.files.has(name), false);
        if (state.failTemporary) throw failure;
      }
      put(name, raw);
    },
    // Only an owned temporary -> its single owned original cell; no host rename is exposed.
    rename: async (from, to) => {
      if (
        !state.writes.has(from) ||
        !path.basename(from).startsWith(".memory-owned-") ||
        to !== state.cardPath ||
        !state.files.has(to)
      )
        return dangerous();
      const temporary = file(from);
      state.files.set(to, temporary);
      state.files.delete(from);
      state.publications++;
    },
    open: async (name, flags) => {
      if (name !== logPath || flags !== "a+") return outside();
      if (!state.files.has(name)) put(name, "");
      state.handles++;
      let ended = false;
      const alive = () => {
        if (ended) return outside();
      };
      return {
        stat: async () => {
          alive();
          return { size: file(name).raw.length };
        },
        read: async (buffer, offset, length, position) => {
          alive();
          assert.equal(buffer.length, 1);
          assert.equal(offset, 0);
          assert.equal(length, 1);
          assert.equal(position, file(name).raw.length - 1);
          buffer[0] = file(name).raw[position];
          return { bytesRead: 1, buffer };
        },
        appendFile: async (raw, encoding) => {
          alive();
          assert.equal(encoding, "utf8");
          if (state.failAppend) throw failure;
          put(name, Buffer.concat([file(name).raw, Buffer.from(raw)]));
        },
        close: async () => {
          alive();
          ended = true;
          state.handles--;
          state.closes++;
        },
      };
    },
    rm: dangerous,
    unlink: dangerous,
    rmdir: dangerous,
    truncate: dangerous,
    copyFile: dangerous,
    mkdtemp: outside,
  };
  class MemoryDatabase {
    constructor(name) {
      if (name !== path.join(base, "memory.db") || state.database) return outside();
      state.database = new DatabaseSync(":memory:");
      return state.database;
    }
  }
  class MemoryDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [state.now++]));
    }
    static now() {
      return state.now++;
    }
  }
  const environment = Object.freeze({ CODANT_MEMORY: "on" });
  const context = createContext(
    {
      Date: MemoryDate,
      URL,
      Buffer: Object.freeze({
        alloc: (size) => (size === 1 ? Buffer.alloc(1) : outside()),
        byteLength: (value, encoding) => Buffer.byteLength(value, encoding),
      }),
      process: new Proxy(
        {},
        { get: (_target, name) => (name === "env" ? environment : outside()) },
      ),
      fetch: outside,
      setTimeout: outside,
      clearTimeout: outside,
      setInterval: outside,
      clearInterval: outside,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  const replacements = new Map([
    ["node:fs/promises", memoryFS],
    [
      "node:fs",
      {
        existsSync: (name) =>
          knownDirectories.has(path.resolve(name))
            ? state.directories.has(path.resolve(name))
            : outside(),
        mkdirSync: (name, options) => mkdir(path.resolve(name), options),
        readFileSync: (name, encoding) =>
          name === settingsPath ? read(name, encoding) : outside(),
      },
    ],
    [
      "node:path",
      Object.fromEntries(
        ["join", "resolve", "basename", "dirname", "relative", "isAbsolute", "sep"].map((name) => [
          name,
          path[name],
        ]),
      ),
    ],
    ["node:os", { homedir: outside }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(state.sequence < 16);
          const value = `owned-${++state.sequence}`;
          state.writes.add(path.join(topics, `.memory-${value}.tmp`));
          return value;
        },
      },
    ],
    [
      "node:module",
      {
        createRequire: () => (name) =>
          name === "node:sqlite" ? { DatabaseSync: MemoryDatabase } : outside(),
      },
    ],
  ]);
  for (const [name, exports] of replacements)
    modules.set(
      name,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let code = sources.get(identifier);
    if (code === undefined) {
      if (!identifier.startsWith(zodRoot) || !identifier.endsWith(".js")) return outside();
      if (!zodSources.has(identifier))
        zodSources.set(identifier, readFileSync(new URL(identifier), "utf8"));
      code = zodSources.get(identifier);
    }
    const value = new SourceTextModule(code, {
      context,
      identifier,
      initializeImportMeta: (meta) => {
        meta.url = identifier;
      },
      importModuleDynamically: outside,
    });
    modules.set(identifier, value);
    return value;
  }
  function link(specifier, parent) {
    if (sources.has(parent.identifier)) {
      if (replacements.has(specifier)) return modules.get(specifier);
      if (specifier === "zod") return module(new URL("index.js", zodRoot).href);
      if (specifier.startsWith(".")) {
        const identifier = new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts");
        if (sources.has(identifier)) return module(identifier);
      }
    } else if (parent.identifier.startsWith(zodRoot) && specifier.startsWith(".")) {
      const identifier = new URL(specifier, parent.identifier).href;
      if (identifier.startsWith(zodRoot) && identifier.endsWith(".js")) return module(identifier);
    }
    return outside();
  }
  const storeModule = module(new URL("memory/store.ts", core).href);
  const workspaceModule = module(new URL("memory/workspace.ts", core).href);
  await storeModule.link(link);
  await storeModule.evaluate();
  await workspaceModule.link(link);
  await workspaceModule.evaluate();
  const store = new storeModule.namespace.MemoryStore(base);
  const real = {
    show: store.show.bind(store),
    update: store.update.bind(store),
    save: store.save.bind(store),
  };
  store.show = async (id) => {
    state.actions.show++;
    const current = await real.show(id);
    state.shown = current;
    state.afterShow?.(current);
    return current;
  };
  store.update = (...args) => {
    state.actions.update++;
    return real.update(...args);
  };
  store.save = (...args) => {
    state.actions.save++;
    return real.save(...args);
  };
  store.forget = async (id, current) => {
    state.actions.forget++;
    assert.equal(current, state.shown);
    assert.equal(id, current.id);
    await store.validateAutomatic(current); // Read-only trusted-source guard; original forget is never called.
    state.forgotten = current;
    return true;
  };
  put(logPath, originalPrefix);
  const api = workspaceModule.namespace;
  const row = (id) => ({ ...state.database.prepare("SELECT * FROM cards WHERE id=?").get(id) });
  const reset = () => {
    state.actions = { show: 0, update: 0, save: 0, forget: 0 };
    state.publications = 0;
  };
  return {
    state,
    failure,
    store,
    api,
    row,
    reset,
    raw: () => file(state.cardPath).raw.toString("utf8"),
    log: () => file(logPath).raw.toString("utf8"),
    putCard: (raw) => put(state.cardPath, raw),
    writeOff: () => {
      put(settingsPath, JSON.stringify({ write: false, read: true }));
      store.restoreSettings();
    },
    async seed() {
      const input = {
        scope: "user",
        type: "project",
        title: "Stable original card",
        content: "Original body alpha",
        importance: 8,
        originSession: "original.arc-1.jsonl",
      };
      const id = storeModule.namespace.memoryCardId(input);
      state.cardPath = path.join(topics, `stable-original-card-${id.slice(4)}.md`);
      state.writes.add(state.cardPath);
      const card = await store.save(input);
      put(
        state.cardPath,
        file(state.cardPath)
          .raw.toString("utf8")
          .replace("---\n", "---\ncustom_field: exact original value\n"),
      );
      state.database
        .prepare(
          "UPDATE cards SET strength=7,usage_count=11,last_used=12345,replaced_by=? WHERE id=?",
        )
        .run("retained-marker", id);
      reset();
      return card.id;
    },
    async changed(id, content) {
      const before = await store.show(id);
      const after = await store.update(before, {
        type: before.type,
        title: before.title,
        importance: before.importance,
        content,
      });
      await api.logChange(root, {
        ts: state.now++,
        op: "UPDATE",
        id,
        title: after.title,
        scope: after.scope,
        type: after.type,
        manual: false,
        before_content: before.content,
        after_content: after.content,
      });
      return after;
    },
    async replaceLastLog(patch) {
      const records = await api.readChanges(root);
      records[records.length - 1] = { ...records.at(-1), ...patch };
      put(logPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    },
    close() {
      try {
        store.close();
      } finally {
        if (state.database?.isOpen) state.database.close();
      }
      assert.equal(state.handles, 0);
      assert.equal(state.outside, 0);
      assert.equal(state.dangerAttempts, 0);
    },
  };
}

async function using(operation) {
  const fixture = await closed();
  try {
    await operation(fixture);
  } finally {
    fixture.close();
  }
}
const noMutation = (h) => {
  assert.equal(h.state.actions.update, 0);
  assert.equal(h.state.actions.save, 0);
  assert.equal(h.state.actions.forget, 0);
  assert.equal(h.state.publications, 0);
};

test("DDD19 S1: actual two stable-ID updates roll back only the latest body", async () =>
  using(async (h) => {
    const id = await h.seed();
    await h.changed(id, "Body beta after first update");
    await h.changed(id, "Body gamma after second update");
    const before = h.row(id),
      prefix = h.log();
    h.reset();
    const result = await h.api.rollbackMemory(root, h.store, id);
    assert.deepEqual(plain(result), { ok: true, action: "restored", restoredId: id });
    const current = await h.store.show(id),
      after = h.row(id);
    assert.equal(current.content, "Body beta after first update");
    for (const key of [
      "id",
      "path",
      "created",
      "origin_session",
      "strength",
      "usage_count",
      "last_used",
      "replaced_by",
      "status",
      "importance",
    ])
      assert.equal(after[key], before[key], key);
    assert.match(h.raw(), /^custom_field: exact original value$/m);
    assert.ok(h.log().startsWith(prefix));
    const records = await h.api.readChanges(root),
      last = records.at(-1);
    assert.equal(last.op, "ROLLBACK");
    assert.equal(last.id, id);
    assert.equal(last.before_content, "Body gamma after second update");
    assert.equal(last.after_content, "Body beta after first update");
    assert.equal(records.filter((record) => record.op === "UPDATE").length, 2);
    assert.equal(h.state.actions.update, 1);
    assert.equal(h.state.actions.save, 0);
    assert.equal(h.state.actions.forget, 0);
    const saved = h.raw(),
      savedLog = h.log();
    h.reset();
    assert.equal((await h.api.rollbackMemory(root, h.store, id)).ok, false);
    noMutation(h);
    assert.equal(h.raw(), saved);
    assert.equal(h.log(), savedLog);
  }));

test("DDD19 S1: current protection, identity and full after-state reject before mutation", async () => {
  const cases = [
    [
      "current manual",
      (h, id) => h.state.database.prepare("UPDATE cards SET manual=1 WHERE id=?").run(id),
    ],
    [
      "not active",
      (h, id) =>
        h.state.database.prepare("UPDATE cards SET status='superseded' WHERE id=?").run(id),
    ],
    ["later body", (h) => h.putCard(h.raw().replace("Body beta", "Later user body"))],
    ["scope", (h) => h.replaceLastLog({ scope: "different-scope" })],
    ["type", (h) => h.replaceLastLog({ type: "feedback" })],
    ["title", (h) => h.replaceLastLog({ title: "Different title" })],
    [
      "unknown after",
      (h) =>
        h.replaceLastLog({
          after_snapshot: {
            hashAlgorithm: null,
            originalChars: null,
            hash: null,
            truncated: null,
          },
        }),
    ],
    [
      "truncated after",
      (h) =>
        h.replaceLastLog({
          after_snapshot: {
            hashAlgorithm: "sha256-utf8-v1",
            originalChars: 999,
            hash: "a".repeat(64),
            truncated: true,
          },
        }),
    ],
    ["write off", (h) => h.writeOff()],
  ];
  for (const [name, arrange] of cases)
    await using(async (h) => {
      const id = await h.seed();
      await h.changed(id, "Body beta");
      await arrange(h, id);
      h.reset();
      const original = h.raw(),
        log = h.log();
      const result = await h.api.rollbackMemory(root, h.store, id);
      assert.equal(result.ok, false, name);
      assert.ok(result.reason, name);
      noMutation(h);
      assert.equal(h.raw(), original, name);
      assert.equal(h.log(), log, name);
    });
});

test("DDD19 S1: actual source guard rejects a change after show before update", async () =>
  using(async (h) => {
    const id = await h.seed();
    await h.changed(id, "Body beta");
    h.reset();
    const log = h.log();
    h.state.afterShow = () => {
      h.state.afterShow = undefined;
      h.putCard(h.raw().replace("Body beta", "User edit after show"));
    };
    await assert.rejects(h.api.rollbackMemory(root, h.store, id), /记忆源在模型处理期间变化/);
    assert.match(h.raw(), /User edit after show/);
    assert.equal(h.log(), log);
    assert.equal(h.state.actions.update, 1);
    assert.equal(h.state.publications, 0);
    assert.equal(h.state.actions.save, 0);
    assert.equal(h.state.actions.forget, 0);
  }));

test("DDD19 S1: before-publication and after-publication log failures retain the original card", async () => {
  for (const where of ["temporary", "audit"])
    await using(async (h) => {
      const id = await h.seed();
      await h.changed(id, "Body beta");
      h.reset();
      const before = h.row(id),
        raw = h.raw(),
        log = h.log();
      h.state.failTemporary = where === "temporary";
      h.state.failAppend = where === "audit";
      await assert.rejects(h.api.rollbackMemory(root, h.store, id), (error) =>
        where === "temporary"
          ? error === h.failure
          : error.cause === h.failure && /记忆审计追加失败/.test(error.message),
      );
      assert.equal(h.row(id).id, id);
      assert.equal(h.row(id).path, before.path);
      assert.equal(h.state.actions.save, 0);
      assert.equal(h.state.actions.forget, 0);
      assert.equal(h.log(), log);
      assert.match(h.raw(), /^custom_field: exact original value$/m);
      if (where === "temporary") {
        assert.equal(h.raw(), raw);
        assert.equal(h.state.publications, 0);
      } else {
        assert.equal((await h.store.show(id)).content, "Original body alpha");
        assert.equal(h.state.publications, 1);
        assert.ok(h.state.closes > 0);
      }
    });
});

test("DDD19 S1: ADD passes the actual current snapshot only to the whole-method substitute", async () => {
  await using(async (h) => {
    const id = await h.seed(),
      current = await h.store.show(id);
    await h.api.logChange(root, {
      ts: h.state.now++,
      op: "ADD",
      id,
      scope: current.scope,
      type: current.type,
      title: current.title,
      manual: false,
      after_content: current.content,
    });
    const raw = h.raw(),
      prefix = h.log();
    h.reset();
    assert.deepEqual(plain(await h.api.rollbackMemory(root, h.store, id)), {
      ok: true,
      action: "removed",
    });
    assert.equal(h.state.forgotten, h.state.shown);
    assert.equal(h.state.forgotten.id, id);
    assert.equal(h.state.actions.forget, 1);
    assert.equal(h.state.actions.update, 0);
    assert.equal(h.state.actions.save, 0);
    assert.equal(h.raw(), raw);
    assert.ok(h.log().startsWith(prefix)); // No deletion is simulated or executed.
    assert.equal((await h.api.readChanges(root)).at(-1).op, "ROLLBACK");
  });
  for (const op of ["DELETE", "MERGE", "SUPERSEDE", "ROLLBACK"])
    await using(async (h) => {
      const id = await h.seed();
      await h.changed(id, "Body beta");
      await h.replaceLastLog({ op });
      h.reset();
      const raw = h.raw(),
        log = h.log();
      assert.equal((await h.api.rollbackMemory(root, h.store, id)).ok, false, op);
      noMutation(h);
      assert.equal(h.raw(), raw);
      assert.equal(h.log(), log);
    });
});
