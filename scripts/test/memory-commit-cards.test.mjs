// DDD19 S5-2a NEW: actual Cards/Index/Store/Owner; author behavior remains zero.
// Only owned memory files and literal SQLite :memory: are runtime ports. No old NEW is imported.
// Pipeline/Engine/real publication/native DELETE and platform durability are outside this leaf scope.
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
    "ac9bddc3da09ef200bf5d6b9cde0cfbfcc069243b466a9e6c17c6d676b31abcf",
  "packages/api/src/default-swarm-owner.ts":
    "dbcaee7e1e215e2bf52d3a6bf1802af21906f3ac9f3c4e9be0476c8f46f5e4f7",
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

const virtualBase = path.resolve("D:/codant-memory-commit-cards-owned");
const virtualRoot = path.join(virtualBase, "memory");
const appendFlags = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
function contains(error, original, seen = new Set()) {
  if (error === original) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  return (
    contains(error.cause, original, seen) ||
    (Array.isArray(error.errors) && error.errors.some((item) => contains(item, original, seen)))
  );
}
function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, release: () => resolve(), entered: false };
}
function row(suffix = "one") {
  return {
    id: "mem-stable-" + suffix,
    scope: "user",
    topic: "stable",
    type: "project",
    title: "Original knowledge",
    importance: 5,
    strength: 3,
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-02-01T00:00:00.000Z",
    origin_session: "origin.jsonl",
    manual: 0,
    path: path.join(virtualRoot, "user", "topics", "stable-" + suffix + ".md"),
    last_used: 111,
    status: "active",
    replaced_by: null,
    usage_count: 2,
  };
}
function raw(row, content) {
  return Buffer.from(
    "\uFEFF---\r\nid: " +
      row.id +
      "\r\ntype: " +
      row.type +
      "\r\ntitle: " +
      row.title +
      "\r\nimportance: " +
      row.importance +
      "\r\nmodified: " +
      row.modified +
      "\r\nunknown_notes: |\r\n  Keep title: literal unchanged.\r\n# retained comment\r\n---\r\n" +
      content,
  );
}

// All product FS operations below target exact pre-registered memory cells. Even DELETE is
// only this Map's removal; no native FS mutation function is imported into the VM.
async function closed() {
  const state = {
    cells: new Map(),
    directories: new Set([virtualBase, virtualRoot]),
    files: new Map(),
    handles: new Set(),
    events: [],
    faults: [],
    tasks: new Set(),
    gates: new Set(),
    stamp: 1000n,
    inode: 9007199254740993n,
    uuids: 0,
    nextFD: 0,
    outside: 0,
    danger: 0,
    databaseInstances: 0,
    dbCloseAttempts: 0,
    dbCloseFailures: 0,
    sqlFault: undefined,
    currentRaw: undefined,
    candidateDirectory: undefined,
    onRename: undefined,
    onLink: undefined,
    linkFailure: undefined,
    readdirGate: undefined,
  };
  const deny = (label) => {
    state.outside++;
    throw new Error("DENY outside owned card fixture: " + label);
  };
  const danger = () => {
    state.danger++;
    return deny("native dangerous IO");
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const exists = () => Object.assign(new Error("Owned entry already exists"), { code: "EEXIST" });
  const cell = (kind, bytes = Buffer.alloc(0)) => ({
    kind,
    bytes: Buffer.from(bytes),
    dev: 18014398509481985n,
    ino: ++state.inode,
    mtimeNs: ++state.stamp,
    ctimeNs: state.stamp,
  });
  for (const name of state.directories) state.cells.set(name, cell("directory"));
  const stats = (value, bigint) => ({
    dev: bigint ? value.dev : Number(value.dev),
    ino: bigint ? value.ino : Number(value.ino),
    size: bigint ? BigInt(value.bytes.length) : value.bytes.length,
    mtimeNs: value.mtimeNs,
    ctimeNs: value.ctimeNs,
    isFile: () => value.kind === "file",
    isDirectory: () => value.kind === "directory",
    isSymbolicLink: () => false,
  });
  const ownDirectory = (name) => {
    if (!state.directories.has(name)) return deny("unlisted directory");
    const value = state.cells.get(name);
    if (!value) throw missing();
    assert.equal(value.kind, "directory");
    return value;
  };
  const registerDirectory = (relative) => {
    assert.ok(
      relative === "" || relative.split("/").every((part) => /^[A-Za-z0-9_.-]+$/.test(part)),
    );
    let current = virtualRoot;
    for (const part of relative.split("/").filter(Boolean)) {
      current = path.join(current, part);
      state.directories.add(current);
    }
    return current;
  };
  const registerCard = (snapshot) => {
    const directory = registerDirectory(path.posix.dirname(snapshot.logicalPath));
    state.candidateDirectory = directory;
    const name = path.join(directory, path.posix.basename(snapshot.logicalPath));
    state.files.set(name, { stage: "card" });
    return name;
  };
  const registerBatch = (batchId) => {
    assert.match(batchId, /^[a-f0-9]{64}$/u);
    const directory = registerDirectory("changes/" + batchId);
    registerDirectory("changes/" + batchId + "/.writes");
    for (const stream of ["plan", "receipts"]) {
      registerDirectory("changes/" + batchId + "/.writes/" + stream);
      state.files.set(path.join(directory, stream + ".jsonl"), { stage: "raw", stream });
    }
    return directory;
  };
  const uuid = () => {
    assert.ok(++state.uuids < 64);
    const id = "00000000-0000-4000-8000-" + String(state.uuids).padStart(12, "0");
    if (state.currentRaw !== undefined) {
      const owner = state.files.get(state.currentRaw);
      assert.equal(owner?.stage, "raw");
      const directory = path.join(path.dirname(state.currentRaw), ".writes", owner.stream);
      for (const extension of ["json", "done"])
        state.files.set(path.join(directory, id + "." + extension), {
          stage: extension === "json" ? "intent" : "done",
          stream: owner.stream,
        });
    } else {
      assert.ok(state.directories.has(state.candidateDirectory));
      state.files.set(path.join(state.candidateDirectory, ".memory-commit-" + id + ".tmp"), {
        stage: "candidate",
      });
    }
    assert.ok(state.files.size < 256);
    return id;
  };
  const put = (name, bytes) => {
    assert.ok(state.files.has(name));
    assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
    const value = state.cells.get(name);
    if (value) {
      value.bytes = Buffer.from(bytes);
      value.mtimeNs = value.ctimeNs = ++state.stamp;
    } else state.cells.set(name, cell("file", bytes));
  };
  const hit = (name, flags, operation, fd) => {
    const found = state.faults.find(
      (item) =>
        item.remaining > 0 &&
        (item.name === undefined || item.name === name) &&
        (item.stage === undefined || item.stage === state.files.get(name)?.stage) &&
        (item.flags === undefined || item.flags === flags) &&
        (item.fd === undefined || item.fd === fd) &&
        item.operation === operation,
    );
    if (found?.skip > 0) {
      found.skip--;
      return undefined;
    }
    if (found) {
      found.remaining--;
      if (found.captureFD) found.fd = fd;
    }
    return found;
  };
  const fault = (operation, options = {}) => {
    const error = options.error ?? new Error("Owned " + operation + " failure");
    state.faults.push({ operation, remaining: 1, ...options, error });
    return error;
  };
  const fs = {
    mkdir: async (name, options) => {
      if (!state.directories.has(name) || options?.recursive !== true) return deny("mkdir");
      if (!state.cells.has(name)) state.cells.set(name, cell("directory"));
    },
    realpath: async (name) => {
      ownDirectory(name);
      return name;
    },
    lstat: async (name, options) => {
      if (!state.directories.has(name) && !state.files.has(name)) return deny("lstat");
      const value = state.cells.get(name);
      if (!value) throw missing();
      return stats(value, options?.bigint);
    },
    readdir: async (name) => {
      ownDirectory(name);
      if (state.readdirGate?.name === name) {
        const owned = state.readdirGate;
        owned.entered = true;
        await owned.promise;
      }
      return [...state.cells.keys()]
        .filter((entry) => path.dirname(entry) === name)
        .map((entry) => path.basename(entry));
    },
    open: async (name, flags, mode) => {
      const owner = state.files.get(name);
      if (!owner) return deny("open");
      assert.ok(mode === undefined || mode === 0o600);
      assert.ok(["r", "wx", "wx+", "ax+", appendFlags].includes(flags));
      if (flags === "wx") assert.equal(owner.stage, "candidate");
      if (flags === "ax+") assert.equal(owner.stage, "raw");
      if (flags === "wx+") assert.ok(["intent", "done"].includes(owner.stage));
      const failed = hit(name, flags, "open");
      if (failed) throw failed.error;
      let value = state.cells.get(name);
      if (["wx", "wx+", "ax+"].includes(flags)) {
        if (value) throw exists();
        ownDirectory(path.dirname(name));
        value = cell("file");
        state.cells.set(name, value);
      } else if (!value) throw missing();
      if (owner.stage === "raw") state.currentRaw = name;
      state.events.push({ operation: "open", name, flags, stage: owner.stage });
      let ended = false;
      const fd = ++state.nextFD;
      const live = () => {
        if (ended) return deny("closed FD");
      };
      const handle = {
        stat: async (options) => {
          live();
          return stats(value, options?.bigint);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.ok(Buffer.isBuffer(buffer) && length <= 64 * 1024 && position >= 0);
          const failed = hit(name, flags, "read", fd);
          if (failed) throw failed.error;
          const count = Math.max(0, Math.min(length, 4093, value.bytes.length - position));
          value.bytes.copy(buffer, offset, position, position + count);
          state.events.push({ operation: "read", name, count, stage: owner.stage });
          return { bytesRead: count, buffer };
        },
        writeFile: async (bytes) => {
          live();
          assert.equal(flags, "wx");
          assert.ok(Buffer.isBuffer(bytes));
          const failed = hit(name, flags, "write", fd);
          const count = failed?.partial ?? (failed ? 0 : bytes.length);
          put(name, bytes.subarray(0, count));
          state.events.push({ operation: "write", name, count, stage: owner.stage });
          if (failed && !failed.succeedPartial) throw failed.error;
        },
        appendFile: async (bytes) => {
          live();
          assert.ok(flags !== "r" && flags !== "wx");
          assert.ok(Buffer.isBuffer(bytes));
          const failed = hit(name, flags, "append", fd);
          const count = failed?.partial ?? (failed ? 0 : bytes.length);
          assert.ok(value.bytes.length + count <= 512 * 1024);
          put(name, Buffer.concat([value.bytes, bytes.subarray(0, count)]));
          state.events.push({ operation: "append", name, count, stage: owner.stage });
          if (failed) throw failed.error;
        },
        sync: async () => {
          live();
          state.events.push({ operation: "sync", name, stage: owner.stage });
          const failed = hit(name, flags, "sync", fd);
          if (failed) throw failed.error;
        },
        close: async () => {
          if (ended) return;
          state.events.push({ operation: "close", name, flags, stage: owner.stage });
          const failed = hit(name, flags, "close", fd);
          if (failed) throw failed.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      state.handles.add(handle);
      return handle;
    },
    rename: async (from, to) => {
      assert.equal(state.files.get(from)?.stage, "candidate");
      assert.equal(state.files.get(to)?.stage, "card");
      assert.equal(path.dirname(from), path.dirname(to));
      const value = state.cells.get(from);
      assert.ok(value && state.cells.has(to));
      state.cells.set(to, value);
      state.cells.delete(from);
      state.events.push({ operation: "rename", from, to });
      state.onRename?.();
    },
    link: async (from, to) => {
      assert.equal(state.files.get(from)?.stage, "candidate");
      assert.equal(state.files.get(to)?.stage, "card");
      assert.equal(path.dirname(from), path.dirname(to));
      state.events.push({ operation: "link", from, to });
      state.onLink?.(from, to);
      if (state.linkFailure) throw state.linkFailure;
      if (state.cells.has(to)) throw exists();
      const value = state.cells.get(from);
      assert.ok(value);
      state.cells.set(to, value);
    },
    unlink: async (name) => {
      assert.equal(state.files.get(name)?.stage, "card");
      if (!state.cells.has(name)) throw missing();
      state.cells.delete(name);
      state.events.push({ operation: "unlink", name });
    },
    readFile: () => deny("unselected product readFile"),
    writeFile: () => deny("unselected product writeFile"),
    rm: danger,
    rmdir: danger,
    truncate: danger,
    copyFile: danger,
    mkdtemp: danger,
  };
  let database, access, loader;
  const databasePort = () => {
    if (database) return access;
    state.databaseInstances++;
    database = new DatabaseSync(":memory:");
    const check = (sql) => assert.ok(!/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/iu.test(sql));
    access = {
      get isOpen() {
        return database.isOpen;
      },
      exec(sql) {
        check(sql);
        state.events.push({ operation: "sql", method: "exec", sql });
        if (state.sqlFault?.kind === "initialize" && sql.includes("cards_search USING fts5")) {
          const selected = state.sqlFault;
          state.sqlFault = undefined;
          throw selected.error;
        }
        return database.exec(sql);
      },
      prepare(sql) {
        check(sql);
        const statement = database.prepare(sql);
        return Object.fromEntries(
          ["get", "all", "run"].map((method) => [
            method,
            (...args) => {
              state.events.push({ operation: "sql", method, sql });
              if (
                method === "run" &&
                state.sqlFault?.kind === "ftsInsert" &&
                sql.trimStart().startsWith("INSERT INTO cards_search")
              ) {
                const selected = state.sqlFault;
                state.sqlFault = undefined;
                throw selected.error;
              }
              return statement[method](...args);
            },
          ]),
        );
      },
      close() {
        state.dbCloseAttempts++;
        state.events.push({ operation: "dbClose" });
        if (state.dbCloseFailures > 0) {
          state.dbCloseFailures--;
          throw state.dbCloseError;
        }
        database.close();
      },
    };
    return access;
  };
  const bounded = (value) => {
    assert.ok(value.length <= 512 * 1024);
    return value;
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
      process: new Proxy(Object.create(null), { get: () => deny("process/env") }),
      fetch: () => deny("fetch"),
      setTimeout: () => deny("timer"),
      clearTimeout: () => deny("timer"),
      setInterval: () => deny("timer"),
      clearInterval: (value) => {
        assert.equal(value, undefined);
      },
      queueMicrotask: () => deny("microtask"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const source = (relative) => new URL(relative, root).href;
  class MemorySettings {
    constructor() {
      this.writeEnabled = true;
      this.readEnabled = true;
    }
    save() {
      return deny("unselected settings save");
    }
    restore() {
      return deny("unselected settings restore");
    }
  }
  class MemorySummaryReader {
    read() {
      return deny("summary");
    }
  }
  class AutomaticMemoryMutations {
    validateAutomatic() {
      return deny("automatic validation");
    }
    saveAutomatic() {
      return deny("automatic save");
    }
    update() {
      return deny("automatic update");
    }
    forget() {
      return deny("automatic forget");
    }
  }
  class UnusedBusStorageError extends Error {}
  const substitutions = new Map([
    [
      "node:crypto",
      {
        createHash: (algorithm) => {
          assert.equal(algorithm, "sha256");
          return createHash(algorithm);
        },
        randomUUID: uuid,
      },
    ],
    ["node:fs/promises", fs],
    [
      "node:fs",
      {
        constants,
        existsSync: (name) => {
          assert.equal(name, virtualBase);
          return true;
        },
        mkdirSync: danger,
      },
    ],
    [
      "node:path",
      { join: path.join, resolve: path.resolve, dirname: path.dirname, basename: path.basename },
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
    ["@codant/core/bus", { BusStorageError: UnusedBusStorageError }],
    [source("packages/core/src/memory/settings.ts"), { MemorySettings }],
    [source("packages/core/src/memory/summary.ts"), { MemorySummaryReader }],
    [source("packages/core/src/memory/automatic-mutations.ts"), { AutomaticMemoryMutations }],
    [
      source("packages/core/src/memory/card-file.ts"),
      Object.fromEntries(
        [
          "archiveMemorySource",
          "assertNewMemoryFile",
          "cardFromFile",
          "readMemorySource",
          "scanMemoryScope",
          "serializeCard",
          "topicSlug",
        ].map((name) => [name, () => deny("unselected card-file " + name)]),
      ),
    ],
    [
      source("packages/core/src/memory/scoring.ts"),
      Object.fromEntries(
        ["effectiveStrength", "ratchet", "retrievalScore"].map((name) => [
          name,
          () => deny("scoring " + name),
        ]),
      ),
    ],
    [
      source("packages/core/src/memory/compaction-trace.ts"),
      { encodeCompactionTrace: () => deny("compaction"), TRACE_MAX_CHARS: 0 },
    ],
    [
      source("packages/core/src/context/model-view-schema.ts"),
      { modelViewReferenceSchema: { parse: () => deny("model view") } },
    ],
  ]);
  const release = async () => {
    for (const owned of state.gates) owned.release();
    await Promise.allSettled([...state.tasks]);
    state.faults.length = 0;
    for (const handle of [...state.handles]) await handle.close();
    if (database?.isOpen) database.close();
    loader?.modules.clear();
    assert.equal(state.handles.size, 0);
    assert.equal(state.outside, 0);
    assert.equal(state.danger, 0);
  };
  try {
    loader = sealed(context, substitutions, deny);
    const load = async (relative) => {
      const module = loader.module(source(relative));
      if (module.status === "unlinked") await module.link(loader.link);
      if (module.status === "linked") await module.evaluate();
      return module.namespace;
    };
    const plan = await load("packages/core/src/memory/commit-plan.ts");
    const files = await load("packages/core/src/memory/commit-files.ts");
    const cards = await load("packages/core/src/memory/commit-cards.ts");
    const index = await load("packages/core/src/memory/search-index.ts");
    const jobs = await load("packages/core/src/memory/jobs.ts");
    const journal = await load("packages/core/src/memory/commit-journal.ts");
    const store = await load("packages/core/src/memory/store.ts");
    const owner = await load("packages/api/src/default-swarm-owner.ts");
    const io = new files.MemoryCommitFiles(virtualRoot);
    return {
      state,
      put,
      fault,
      registerBatch,
      registerCard,
      registerDirectory,
      databasePort,
      get database() {
        return database;
      },
      release,
      ...plan,
      cards: new cards.MemoryCommitCards(io),
      io,
      MemorySearchIndex: index.MemorySearchIndex,
      MemoryStore: store.MemoryStore,
      DefaultSwarmOwner: owner.DefaultSwarmOwner,
      MemoryCommitJournal: journal.MemoryCommitJournal,
      runMigrations: jobs.runMigrations,
      track(promise) {
        state.tasks.add(promise);
        return promise;
      },
      ownedGate(name) {
        const owned = Object.assign(gate(), { name });
        state.gates.add(owned);
        return owned;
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
function operations(h, suffix = "one") {
  const beforeRow = row(suffix);
  const afterRow = {
    ...beforeRow,
    type: "reference",
    title: "Revised knowledge",
    importance: 7,
    modified: "2026-03-01T00:00:00.000Z",
  };
  const logical = "user/topics/stable-" + suffix + ".md";
  const beforeRaw = raw(beforeRow, "Original body 原文\r\n");
  const afterRaw = raw(afterRow, "Updated body 正文\r\n");
  const before = h.captureMemorySnapshot(beforeRaw, beforeRow, logical);
  const after = h.captureMemorySnapshot(afterRaw, afterRow, logical);
  const target = h.registerCard(before);
  return {
    beforeRow,
    afterRow,
    beforeRaw,
    afterRaw,
    before,
    after,
    target,
    update: {
      opId: "owned/update",
      kind: "UPDATE",
      before,
      after,
      changedFields: ["type", "title", "importance", "modified", "content"],
      auditLine: "owned",
    },
    add: {
      opId: "owned/add",
      kind: "ADD",
      before: null,
      after,
      changedFields: [],
      auditLine: "owned",
    },
    remove: {
      opId: "owned/delete",
      kind: "DELETE",
      before: after,
      after: null,
      changedFields: [],
      auditLine: "owned",
    },
  };
}
function seedRow(h, value) {
  const keys = Object.keys(value);
  h.database
    .prepare(
      "INSERT INTO cards (" + keys.join(",") + ") VALUES (" + keys.map(() => "?").join(",") + ")",
    )
    .run(...keys.map((key) => value[key]));
}
function lookup(h, table, id) {
  assert.ok(["cards", "cards_search"].includes(table));
  const value = h.database.prepare("SELECT * FROM " + table + " WHERE id=?").get(id);
  return value === undefined ? undefined : plain(value);
}
function planFor(h, op, key = "owned-source") {
  const source = { kind: "direct", scope: "user", key, version: "1" };
  const batchId = h.memoryCommitId(source),
    issuedAt = 1728000;
  const ref = (side) => ({
    version: 1,
    batchId,
    opId: batchId + "/0",
    side,
    bytes: op[side].bytes,
    sha256: op[side].sha256,
  });
  const fact = {
    version: 2,
    changeId: batchId + "/0",
    ts: issuedAt,
    id: (op.after ?? op.before).row.id,
    scope: "user",
    op: op.kind,
    ...(op.before ? { before_ref: ref("before") } : {}),
    ...(op.after ? { after_ref: ref("after") } : {}),
  };
  const body = "# Frozen owned report\n";
  const proposal = {
    version: 1,
    source,
    batchId,
    issuedAt,
    ops: [{ ...op, opId: batchId + "/0", auditLine: JSON.stringify(fact) + "\n" }],
    report: { name: "diff-v2-" + batchId + ".md", body, sha256: hash(body) },
  };
  h.registerBatch(batchId);
  return h.decodeMemoryCommitPlan(h.encodeMemoryCommitPlan(proposal));
}
const effects = (h) =>
  h.state.events.filter((event) => ["rename", "link", "unlink"].includes(event.operation));
async function waitOwned(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("owned finite dispatch did not reach its gate");
}

test("DDD19 S5-2a: actual candidates publish complete bytes and preserve failed owners", async () => {
  await using(async (h) => {
    const op = operations(h);
    h.registerDirectory("user/topics");
    await h.io.directory("user/topics", true);
    h.put(op.target, op.beforeRaw);
    const canceled = new AbortController(),
      reason = new Error("owned late abort");
    let guards = 0;
    h.state.onRename = () => canceled.abort(reason);
    await h.cards.apply(op.update, () => {
      guards++;
      canceled.signal.throwIfAborted();
    });
    assert.ok(guards >= 3);
    assert.equal(canceled.signal.reason, reason);
    assert.deepEqual(h.state.cells.get(op.target).bytes, op.afterRaw);
    const candidate = h.state.events.find(
      (event) => event.operation === "open" && event.flags === "wx",
    ).name;
    const ordered = h.state.events
      .filter((event) => event.name === candidate || event.from === candidate)
      .map((event) => event.operation);
    assert.deepEqual(ordered.slice(0, 4), ["open", "write", "sync", "close"]);
    assert.ok(ordered.indexOf("read") > ordered.indexOf("close"));
    assert.ok(ordered.indexOf("rename") > ordered.indexOf("read"));
    const beforeEffects = effects(h).length;
    await h.cards.apply(op.update, () => canceled.signal.throwIfAborted());
    assert.equal(
      effects(h).length,
      beforeEffects,
      "after-state confirmation needs no new authorization",
    );
  });
  await using(async (h) => {
    const op = operations(h);
    await h.io.directory("user/topics", true);
    await h.cards.apply(op.add, () => {});
    const candidate = effects(h).find((event) => event.operation === "link").from;
    assert.ok(h.state.cells.has(candidate), "published ADD keeps its complete private candidate");
    assert.deepEqual(h.state.cells.get(op.target).bytes, op.afterRaw);
    assert.deepEqual(h.state.cells.get(candidate).bytes, op.afterRaw);
    const denied = new Error("owned DELETE permission denied");
    await assert.rejects(
      h.cards.apply(op.remove, () => {
        throw denied;
      }),
      (error) => error === denied,
    );
    assert.deepEqual(h.state.cells.get(op.target).bytes, op.afterRaw);
    assert.equal(effects(h).filter((event) => event.operation === "unlink").length, 0);
    await h.cards.apply(op.remove, () => {});
    assert.equal(h.state.cells.has(op.target), false);
    assert.deepEqual(h.memorySnapshotBytes(op.remove.before), op.afterRaw);
    assert.equal(effects(h).filter((event) => event.operation === "unlink").length, 1);
  });
  await using(async (h) => {
    const op = operations(h);
    await h.io.directory("user/topics", true);
    h.state.onLink = (_from, to) => h.put(to, op.afterRaw);
    await h.cards.apply(op.add, () => {}); // EEXIST is accepted only when whole after bytes match.
    assert.deepEqual(h.state.cells.get(op.target).bytes, op.afterRaw);
    assert.equal(effects(h).length, 1);
    const conflict = operations(h, "conflict"),
      foreign = Buffer.from("Owned concurrent foreign bytes");
    h.state.onLink = (_from, to) => h.put(to, foreign);
    await assert.rejects(
      h.cards.apply(conflict.add, () => {}),
      /不是原计划完整before\/after/,
    );
    assert.deepEqual(h.state.cells.get(conflict.target).bytes, foreign);
    const unsupported = operations(h, "unsupported");
    h.state.onLink = undefined;
    h.state.linkFailure = Object.assign(new Error("owned unsupported link"), { code: "ENOTSUP" });
    await assert.rejects(
      h.cards.apply(unsupported.add, () => {}),
      (error) => error === h.state.linkFailure,
    );
    assert.equal(h.state.cells.has(unsupported.target), false);
    const last = effects(h).at(-1);
    assert.equal(last.operation, "link");
    assert.ok(h.state.cells.has(last.from));
    assert.deepEqual(h.state.cells.get(last.from).bytes, unsupported.afterRaw);
    assert.equal(effects(h).filter((event) => event.operation === "rename").length, 0);
  });
  await using(async (h) => {
    const op = operations(h);
    await h.io.directory("user/topics", true);
    h.put(op.target, op.beforeRaw);
    for (const invalid of [
      op.beforeRaw.subarray(0, 13),
      Buffer.from("unknown owned current raw"),
    ]) {
      h.put(op.target, invalid);
      await assert.rejects(
        h.cards.apply(op.update, () => {}),
        /不是原计划完整before\/after/,
      );
      assert.deepEqual(h.state.cells.get(op.target).bytes, invalid);
    }
    h.put(op.target, op.beforeRaw);
    h.fault("write", { stage: "candidate", partial: 11, succeedPartial: true });
    await assert.rejects(
      h.cards.apply(op.update, () => {}),
      /完整候选原字节未确认/,
    );
    assert.deepEqual(h.state.cells.get(op.target).bytes, op.beforeRaw);
    assert.equal(effects(h).length, 0);
    const writeError = h.fault("write", { stage: "candidate", partial: 9 });
    const closeError = h.fault("close", { stage: "candidate", remaining: 2 });
    await assert.rejects(
      h.cards.apply(op.update, () => {}),
      (error) => contains(error, writeError) && contains(error, closeError),
    );
    assert.equal(h.cards.hasResources, true);
    assert.equal(h.state.handles.size, 1);
    const writes = h.state.events.filter((event) => event.operation === "write").length;
    await assert.rejects(h.cards.drain(), (error) => contains(error, closeError));
    assert.equal(h.cards.hasResources, true);
    await h.cards.drain();
    assert.equal(h.cards.hasResources, false);
    assert.equal(h.state.handles.size, 0);
    assert.equal(h.state.events.filter((event) => event.operation === "write").length, writes);
    assert.equal(effects(h).length, 0);
    assert.deepEqual(h.state.cells.get(op.target).bytes, op.beforeRaw);
    const syncError = h.fault("sync", { stage: "candidate" });
    await assert.rejects(
      h.cards.apply(op.update, () => {}),
      (error) => error === syncError,
    );
    assert.equal(h.cards.hasResources, false);
    assert.equal(effects(h).length, 0);
    assert.deepEqual(h.state.cells.get(op.target).bytes, op.beforeRaw);
  });
});

test("DDD19 S5-2a: actual index commits four knowledge columns and FTS atomically", async () => {
  await using(async (h) => {
    const db = h.databasePort();
    h.runMigrations(db);
    const index = new h.MemorySearchIndex(db),
      op = operations(h);
    const current = { ...op.beforeRow, strength: 9, last_used: 777, usage_count: 41 };
    seedRow(h, current);
    index.replace(current.id, current.title, "Original body 原文\r\n");
    index.commit(op.update, op.target);
    const expected = {
      ...current,
      type: op.afterRow.type,
      title: op.afterRow.title,
      importance: op.afterRow.importance,
      modified: op.afterRow.modified,
    };
    assert.deepEqual(lookup(h, "cards", current.id), expected);
    assert.equal(Object.keys(expected).length, 16);
    assert.deepEqual(lookup(h, "cards_search", current.id), {
      id: current.id,
      title: op.afterRow.title,
      content: "Updated body 正文\r\n",
    });
    h.database
      .prepare("UPDATE cards SET usage_count=usage_count+1,last_used=888 WHERE id=?")
      .run(current.id);
    index.commit(op.update, op.target);
    assert.deepEqual(lookup(h, "cards", current.id), {
      ...expected,
      usage_count: 42,
      last_used: 888,
    });
    const added = operations(h, "add");
    index.commit(added.add, added.target);
    assert.deepEqual(lookup(h, "cards", added.afterRow.id), added.afterRow);
    h.database
      .prepare("UPDATE cards SET usage_count=99,strength=10,last_used=999 WHERE id=?")
      .run(added.afterRow.id);
    index.commit(added.add, added.target);
    assert.deepEqual(lookup(h, "cards", added.afterRow.id), {
      ...added.afterRow,
      usage_count: 99,
      strength: 10,
      last_used: 999,
    });
    index.commit(added.remove, added.target);
    index.commit(added.remove, added.target);
    assert.equal(lookup(h, "cards", added.afterRow.id), undefined);
    assert.equal(lookup(h, "cards_search", added.afterRow.id), undefined);
    const restore = { ...added.add, after: added.before };
    index.commit(restore, added.target);
    assert.deepEqual(
      lookup(h, "cards", added.beforeRow.id),
      added.beforeRow,
      "restoration inserts the full captured row, including every usage field",
    );
    const savedRow = lookup(h, "cards", current.id);
    const savedFts = lookup(h, "cards_search", current.id);
    // Return knowledge to before without altering its current metrics, then fail after real FTS deletion.
    h.database
      .prepare("UPDATE cards SET type=?,title=?,importance=?,modified=? WHERE id=?")
      .run(
        op.beforeRow.type,
        op.beforeRow.title,
        op.beforeRow.importance,
        op.beforeRow.modified,
        current.id,
      );
    index.replace(current.id, op.beforeRow.title, "Original body 原文\r\n");
    const beforeFailure = lookup(h, "cards", current.id);
    const beforeFts = lookup(h, "cards_search", current.id);
    const failure = new Error("owned FTS insert failure");
    h.state.sqlFault = { kind: "ftsInsert", error: failure };
    assert.throws(
      () => index.commit(op.update, op.target),
      (error) => error === failure,
    );
    assert.deepEqual(lookup(h, "cards", current.id), beforeFailure);
    assert.deepEqual(lookup(h, "cards_search", current.id), beforeFts);
    assert.equal(savedRow.usage_count, beforeFailure.usage_count);
    assert.equal(savedFts.id, beforeFts.id);
    for (const [column, value] of [
      ["manual", 1],
      ["status", "superseded"],
      ["scope", "foreign"],
      ["path", op.target + ".other"],
    ]) {
      h.database.prepare("UPDATE cards SET " + column + "=? WHERE id=?").run(value, current.id);
      const protectedRow = lookup(h, "cards", current.id);
      assert.throws(() => index.commit(op.update, op.target), /不是原计划before\/after|已受保护/);
      assert.deepEqual(lookup(h, "cards", current.id), protectedRow);
      h.database
        .prepare("UPDATE cards SET " + column + "=? WHERE id=?")
        .run(beforeFailure[column], current.id);
    }
    const snapshotProtected = {
      ...op.update,
      before: { ...op.before, row: { ...op.beforeRow, status: "superseded" } },
    };
    assert.throws(
      () => index.commit(snapshotProtected, op.target),
      /不是原计划before\/after|已受保护/,
    );
    assert.deepEqual(lookup(h, "cards", current.id), beforeFailure);
    const occupied = operations(h, "occupied");
    seedRow(h, { ...occupied.beforeRow, path: op.target + ".free" });
    h.database.prepare("UPDATE cards SET path=? WHERE id=?").run(occupied.target, current.id);
    assert.throws(() => index.commit(occupied.add, occupied.target), /原位置已被其它卡片占用/);
    assert.deepEqual(lookup(h, "cards_search", current.id), beforeFts);
  });
});

test("DDD19 S5-2a: actual Store FIFO and shutdown owner retain storage and database failures", async () => {
  await using(async (h) => {
    const store = new h.MemoryStore(virtualBase);
    assert.equal(h.state.databaseInstances, 0);
    assert.equal(h.state.events.length, 0);
    assert.equal(store.hasProcessed("owned.jsonl"), false);
    const changes = h.registerDirectory("changes");
    await h.io.directory("changes", true);
    const owned = h.ownedGate(changes);
    h.state.readdirGate = owned;
    const waiting = h.track(
      store.pendingAutomatic({ kind: "direct", scope: "user", key: "no-plan", version: "1" }),
    );
    await waitOwned(() => owned.entered);
    assert.throws(() => store.close(), /尚未排空/);
    let drained = false;
    const drain = h.track(
      store.drain().then(() => {
        drained = true;
      }),
    );
    await Promise.resolve();
    assert.equal(drained, false);
    owned.release();
    assert.deepEqual(plain(await waiting), []);
    await drain;
    assert.equal(drained, true);
    assert.equal(h.state.databaseInstances, 1);
    assert.equal(effects(h).length, 0);
    store.close();
    assert.equal(h.state.dbCloseAttempts, 1);
  });
  await using(async (h) => {
    const store = new h.MemoryStore(virtualBase);
    store.hasProcessed("owned.jsonl");
    const op = operations(h),
      plan = planFor(h, op.add),
      seed = new h.MemoryCommitJournal(virtualRoot, h.databasePort);
    await seed.accept(plan);
    await seed.drain();
    const rawPath = path.join(virtualRoot, "changes", plan.batchId, "plan.jsonl");
    const originalBytes = Buffer.from(h.state.cells.get(rawPath).bytes);
    const closeError = h.fault("close", {
      name: rawPath,
      flags: "r",
      skip: 1,
      captureFD: true,
      remaining: 2,
    });
    await assert.rejects(store.pendingAutomatic(plan.source), (error) => error === closeError);
    assert.equal(h.state.handles.size, 1);
    assert.throws(() => store.close(), /尚未排空/);
    assert.equal(h.state.dbCloseAttempts, 0);
    const owner = new h.DefaultSwarmOwner();
    owner.memory = store;
    const before = h.state.events.length;
    await assert.rejects(owner.close(), (error) => contains(error, closeError));
    assert.equal(owner.closing, true);
    assert.equal(h.state.handles.size, 1);
    assert.equal(h.state.dbCloseAttempts, 0);
    assert.equal(h.database.isOpen, true);
    assert.deepEqual(h.state.cells.get(rawPath).bytes, originalBytes);
    const writes = h.state.events.filter((event) => event.operation === "append").length;
    await owner.close();
    assert.equal(owner.closing, true);
    assert.equal(h.database.isOpen, false);
    assert.equal(h.state.handles.size, 0);
    assert.equal(h.state.dbCloseAttempts, 1);
    const shutdown = h.state.events.slice(before);
    assert.ok(
      shutdown.findIndex((event) => event.operation === "close") <
        shutdown.findIndex((event) => event.operation === "dbClose"),
    );
    assert.equal(h.state.events.filter((event) => event.operation === "append").length, writes);
    assert.equal(effects(h).length, 0);
    assert.deepEqual(h.state.cells.get(rawPath).bytes, originalBytes);
  });
  await using(async (h) => {
    const store = new h.MemoryStore(virtualBase);
    store.hasProcessed("owned.jsonl");
    const owner = new h.DefaultSwarmOwner();
    owner.memory = store;
    const failure = new Error("owned database close failure");
    h.state.dbCloseError = failure;
    h.state.dbCloseFailures = 1;
    await assert.rejects(owner.close(), (error) => contains(error, failure));
    assert.equal(owner.closing, true);
    assert.equal(h.database.isOpen, true);
    assert.equal(h.state.databaseInstances, 1);
    assert.equal(h.state.dbCloseAttempts, 1);
    await owner.close();
    assert.equal(owner.closing, true);
    assert.equal(h.database.isOpen, false);
    assert.equal(h.state.databaseInstances, 1);
    assert.equal(h.state.dbCloseAttempts, 2);
  });
  await using(async (h) => {
    const store = new h.MemoryStore(virtualBase);
    const initialize = new Error("owned index initialization failure"),
      cleanup = new Error("owned initialization close failure");
    h.state.sqlFault = { kind: "initialize", error: initialize };
    h.state.dbCloseError = cleanup;
    h.state.dbCloseFailures = 1;
    let first;
    assert.throws(
      () => store.hasProcessed("owned.jsonl"),
      (error) => {
        first = error;
        return (
          contains(error, initialize) && contains(error, cleanup) && error.cause === initialize
        );
      },
    );
    assert.equal(h.database.isOpen, true);
    assert.equal(h.state.databaseInstances, 1);
    assert.throws(
      () => store.hasProcessed("owned.jsonl"),
      (error) => error === first,
    );
    store.close();
    assert.equal(h.database.isOpen, false);
    assert.equal(h.state.databaseInstances, 1);
    assert.equal(h.state.dbCloseAttempts, 2);
  });
});
