// DDD19 S5-3a NEW: actual Pipeline/session-source -> Store FIFO -> complete facts -> watermark.
// All product FS, including destructive paths, only reaches finite exact owned Map cells.
// Models are finite scripted tools=[] ports; SQLite is literal :memory:. No old NEW import.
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
  "packages/core/src/memory/pipeline.ts":
    "55661e4f6458be876f1e329b9219fb1a59a9a390b8c50f1f3715565e0b124863",
  "packages/core/src/memory/session-source.ts":
    "3e08cb63cc94f2d4768b4fa484f3af303c28eaeef10d3b30da9312840b6ee6c8",
  "packages/core/src/memory/commit-cards.ts":
    "6a94c8cf330c020a0bcf8a1cac7ba28d166fbeba7e12fd679d18a08390093d30",
  "packages/core/src/memory/search-index.ts":
    "cb7d2834ad1c9594c6a0953bde1dce7d04b23edd92dcd737d51797b751398923",
  "packages/core/src/memory/store.ts":
    "4abb10bcaf481ebaa3ba3801f1177fd3eaab5b4932b5aca0b3f9c6d6a2dde1df",
  "packages/core/src/memory/commit-journal.ts":
    "425b4f155ba83fedb527531819b54bfeccf30cf3104461d6cffa78d52a1c19c8",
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
    "743d23c2e71fd27268da96ff95631cdf7deca0a1c8b0031d1d8b2db2d56bd11c",
  "packages/core/src/memory/automatic-mutations.ts":
    "9e3ac53678fd74d461ce9a9d918d7ef99f25e26091a9d7e929f0932ac32ec6d6",
  "packages/core/src/memory/card-file.ts":
    "5cea7da180e4f7c29c6401cc456fa16bb96358cc51a42c034e4e0fefc93bb9ff",
  "packages/core/src/memory/commit-engine.ts":
    "fbee1a1f209ff5289519c3613a8f7873fcdcb56770b6ca6fe8decdf829324b57",
  "packages/core/src/memory/commit-effects.ts":
    "e280cef0873d2fc27503e9aeb8ef6af0f06d0883960f17275588b2d85bd17845",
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
    batches: new Set(),
    candidateDirectories: new Set(),
    settings: undefined,
    onAppend: undefined,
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
    mtimeMs: Number(value.mtimeNs) / 1e6,
    ctimeMs: Number(value.ctimeNs) / 1e6,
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
    state.candidateDirectories.add(directory);
    const name = path.join(directory, path.posix.basename(snapshot.logicalPath));
    state.files.set(name, { stage: "card" });
    return name;
  };
  const registerBatch = (batchId) => {
    assert.match(batchId, /^[a-f0-9]{64}$/u);
    state.batches.add(batchId);
    state.files.set(path.join(virtualRoot, "diff-v2-" + batchId + ".md"), {
      stage: "report",
      batchId,
    });
    const directory = registerDirectory("changes/" + batchId);
    registerDirectory("changes/" + batchId + "/.writes");
    for (const stream of ["plan", "receipts"]) {
      registerDirectory("changes/" + batchId + "/.writes/" + stream);
      state.files.set(path.join(directory, stream + ".jsonl"), { stage: "raw", stream });
    }
    return directory;
  };
  const uuid = () => {
    assert.ok(++state.uuids < 128);
    const id = "00000000-0000-4000-8000-" + String(state.uuids).padStart(12, "0");
    // Writer allocates its identity while its one writable raw FD is live. A previous
    // read FD or a completed stream must not select a later card/report UUID's owner.
    const active = [...state.handles].filter(
      (handle) =>
        state.files.get(handle.fixtureName)?.stage === "raw" && handle.fixtureFlags !== "r",
    );
    assert.ok(active.length <= 1);
    if (active.length === 1) {
      const name = active[0].fixtureName,
        owner = state.files.get(name);
      const directory = path.join(path.dirname(name), ".writes", owner.stream);
      for (const extension of ["json", "done"])
        state.files.set(path.join(directory, id + "." + extension), {
          stage: extension === "json" ? "intent" : "done",
          stream: owner.stream,
        });
    } else {
      for (const directory of state.candidateDirectories)
        state.files.set(path.join(directory, ".memory-commit-" + id + ".tmp"), {
          stage: "candidate",
        });
      for (const batchId of state.batches)
        state.files.set(path.join(virtualRoot, "changes", batchId, ".report-" + id + ".tmp"), {
          stage: "reportCandidate",
          batchId,
        });
    }
    assert.ok(state.files.size < 2048);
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
      if (flags === "wx") assert.ok(["candidate", "reportCandidate"].includes(owner.stage));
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
      state.events.push({ operation: "open", name, flags, stage: owner.stage });
      let ended = false;
      const fd = ++state.nextFD;
      const live = () => {
        if (ended) return deny("closed FD");
      };
      const handle = {
        fixtureName: name,
        fixtureFlags: flags,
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
          state.onAppend?.(name, owner);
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
      const source = state.files.get(from),
        target = state.files.get(to);
      const card = source?.stage === "candidate" && target?.stage === "card";
      const report =
        source?.stage === "reportCandidate" &&
        target?.stage === "report" &&
        source.batchId === target.batchId;
      assert.ok(card || report);
      if (card) assert.equal(path.dirname(from), path.dirname(to));
      else assert.equal(to, path.join(virtualRoot, "diff-v2-" + source.batchId + ".md"));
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
    readFile: async (name, encoding) => {
      const stage = state.files.get(name)?.stage;
      if (stage === "session") {
        assert.ok(encoding && typeof encoding === "object");
        assert.equal(encoding.encoding, "utf8");
        assert.ok(Object.keys(encoding).every((key) => ["encoding", "signal"].includes(key)));
        encoding.signal?.throwIfAborted();
        const value = state.cells.get(name);
        if (!value) throw missing();
        assert.equal(value.kind, "file");
        state.events.push({ operation: "readSession", name });
        return value.bytes.toString("utf8");
      }
      if (stage !== "card") return deny("readFile");
      const value = state.cells.get(name);
      if (!value) throw missing();
      assert.equal(value.kind, "file");
      assert.ok(encoding === undefined || encoding === "utf8");
      state.events.push({ operation: "readFile", name });
      return encoding === "utf8" ? value.bytes.toString("utf8") : Buffer.from(value.bytes);
    },
    writeFile: async (name, bytes, encoding) => {
      if (state.files.get(name)?.stage !== "indexDoc") return deny("writeFile");
      assert.equal(encoding, "utf8");
      assert.equal(typeof bytes, "string");
      ownDirectory(path.dirname(name));
      put(name, Buffer.from(bytes));
      state.events.push({ operation: "writeIndexDoc", name });
    },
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
              if (
                method === "run" &&
                state.sqlFault?.kind === "markProcessed" &&
                sql.trimStart().startsWith("INSERT INTO processed")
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
      state.settings = this;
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
    [source("packages/core/src/memory/settings.ts"), { MemorySettings }],
    [
      source("packages/core/src/memory/workspace.ts"),
      { logChange: () => deny("antibody logChange") },
    ],
    [source("packages/core/src/memory/summary.ts"), { MemorySummaryReader }],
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
    const serializePlan = plan.encodeMemoryCommitPlan;
    const audit = await load("packages/core/src/memory/commit-audit.ts");
    const receipts = await load("packages/core/src/memory/commit-receipts.ts");
    const cardFile = await load("packages/core/src/memory/card-file.ts");
    const jobs = await load("packages/core/src/memory/jobs.ts");
    const storeModule = await load("packages/core/src/memory/store.ts");
    const pipelineModule = await load("packages/core/src/memory/pipeline.ts");
    const sessionModule = await load("packages/core/src/memory/session-source.ts");
    const engineModule = await load("packages/core/src/memory/commit-engine.ts");
    registerDirectory(".writes/memory_changes");
    state.files.set(path.join(virtualRoot, "memory_changes.jsonl"), {
      stage: "raw",
      stream: "memory_changes",
    });
    state.files.set(path.join(virtualRoot, "user", "MEMORY.md"), { stage: "indexDoc" });
    const store = new storeModule.MemoryStore(virtualBase);
    assert.equal(state.events.length, 0);
    assert.equal(state.handles.size, 0);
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
      put,
      fault,
      registerBatch,
      registerCard,
      registerDirectory,
      ...plan,
      ...audit,
      ...receipts,
      ...sessionModule,
      MemoryCommitDeferredError: engineModule.MemoryCommitDeferredError,
      session(suffix, candidates = []) {
        assert.match(suffix, /^[a-z][a-z0-9-]{0,40}$/u);
        assert.ok(candidates.length <= 2);
        const directory = path.join(virtualBase, "sessions");
        state.directories.add(directory);
        state.cells.set(directory, cell("directory"));
        const name = suffix + ".jsonl",
          filename = path.join(directory, name);
        state.files.set(filename, { stage: "session" });
        const workspace = path.join(virtualBase, "fixture-workspace"),
          scope = storeModule.projectScope(workspace);
        const records = [
          { role: "system", name: "codant_session_context", version: 1, workspaceRoot: workspace },
          {
            role: "user",
            content: "Keep project handbook instructions consistent in future work.",
          },
          {
            role: "assistant",
            content: "These conventions are stable reusable project knowledge.",
          },
        ];
        const bytes = Buffer.from(records.map((record) => JSON.stringify(record) + "\n").join(""));
        put(filename, bytes);
        registerDirectory("projects/" + scope + "/topics");
        for (const owned of state.directories)
          if (!state.cells.has(owned)) state.cells.set(owned, cell("directory"));
        state.files.set(path.join(virtualRoot, "projects", scope, "MEMORY.md"), {
          stage: "indexDoc",
        });
        const identity = { kind: "session", scope, key: name, version: "sha256-v1:" + hash(bytes) };
        const batchId = plan.memoryCommitId(identity);
        registerBatch(batchId);
        const targets = candidates.map((candidate) => {
          const input = { ...candidate, scope, originSession: name };
          const cardName =
            cardFile.topicSlug(input.title) +
            "-" +
            storeModule.memoryCardId(input).slice(4) +
            ".md";
          return registerCard({ logicalPath: "projects/" + scope + "/topics/" + cardName });
        });
        return {
          directory,
          name,
          path: filename,
          workspace,
          scope,
          bytes,
          identity,
          batchId,
          targets,
        };
      },
      appendSession(session, content = "New g2 facts arrived after the original memory batch.") {
        assert.equal(state.files.get(session.path)?.stage, "session");
        const original = state.cells.get(session.path).bytes;
        const tail = Buffer.from(JSON.stringify({ role: "user", content }) + "\n");
        put(session.path, Buffer.concat([original, tail]));
        return "sha256-v1:" + hash(state.cells.get(session.path).bytes);
      },
      pipeline(answers, afterComplete) {
        assert.ok(Array.isArray(answers) && answers.length <= 2);
        const models = { binds: 0, calls: [] };
        const bound = Object.freeze({
          alias: "fixture-extractor",
          provider: "memory-only",
          wire: "openai-chat-completions",
          model: "fixture-model",
        });
        const adapter = {
          async complete(actualBound, request) {
            assert.equal(actualBound, bound);
            assert.deepEqual(plain(request.tools), []);
            assert.equal(request.messages.length, 2);
            assert.deepEqual(plain(request.messages.map((value) => value.role)), [
              "system",
              "user",
            ]);
            assert.ok(
              request.messages.every(
                (value) => typeof value.content === "string" && value.content.length <= 16000,
              ),
            );
            request.signal?.throwIfAborted();
            assert.ok(models.calls.length < answers.length, "Unexpected additional model request");
            const text = answers[models.calls.length];
            assert.equal(typeof text, "string");
            assert.ok(Buffer.byteLength(text) <= 16384);
            models.calls.push({ messages: plain(request.messages), tools: plain(request.tools) });
            afterComplete?.(models.calls.length);
            return {
              text,
              toolCalls: [],
              finishReason: "stop",
              model: bound.model,
              usage: { inputTokens: 1, outputTokens: 1 },
            };
          },
        };
        const modelClient = {
          async bind(alias) {
            assert.equal(alias, bound.alias);
            assert.ok(++models.binds <= answers.length, "Unexpected model bind");
            return bound;
          },
          adapterFor(actualBound) {
            assert.equal(actualBound, bound);
            return adapter;
          },
        };
        return {
          models,
          pipeline: new pipelineModule.MemoryPipeline({
            store,
            modelClient,
            extractModelAlias: bound.alias,
          }),
        };
      },
      processed(name) {
        return plain(
          database.prepare("SELECT * FROM processed WHERE session_file=?").get(name) ?? null,
        );
      },
      seed(suffix, body = "Original 原文\r\n") {
        const value = { ...row(suffix), title: "Original knowledge " + suffix };
        registerCard({ logicalPath: "user/topics/" + path.basename(value.path) });
        for (const directory of state.directories)
          if (
            [path.join(virtualRoot, "user"), path.join(virtualRoot, "user", "topics")].includes(
              directory,
            ) &&
            !state.cells.has(directory)
          )
            state.cells.set(directory, cell("directory"));
        const bytes = raw(value, body);
        put(value.path, bytes);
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
        return { row: value, bytes };
      },
      async prepare(key, mutations) {
        for (const mutation of mutations)
          if (mutation.kind === "ADD") {
            const input = mutation.input;
            assert.equal(input.scope, "user");
            const name =
              cardFile.topicSlug(input.title) +
              "-" +
              storeModule.memoryCardId(input).slice(4) +
              ".md";
            registerCard({ logicalPath: "user/topics/" + name });
          }
        const result = await store.prepareAutomatic(
          { kind: "direct", scope: "user", key, version: "v1" },
          mutations,
        );
        registerBatch(result.batchId);
        for (const op of result.ops) registerCard(op.after ?? op.before);
        return result;
      },
      row(id) {
        return plain(database.prepare("SELECT * FROM cards WHERE id=?").get(id) ?? null);
      },
      fts(id) {
        return plain(
          database.prepare("SELECT id,title,content FROM cards_search WHERE id=?").get(id) ?? null,
        );
      },
      source(plan) {
        return plain(
          database
            .prepare("SELECT * FROM memory_commit_sources WHERE batch_id=?")
            .get(plan.batchId) ?? null,
        );
      },
      tables() {
        return plain({
          cards: database.prepare("SELECT * FROM cards ORDER BY id").all(),
          fts: database.prepare("SELECT id,title,content FROM cards_search ORDER BY id").all(),
          sources: database.prepare("SELECT * FROM memory_commit_sources ORDER BY rowid").all(),
        });
      },
      sql(sql, ...args) {
        return databasePort()
          .prepare(sql)
          .run(...args);
      },
      file(name) {
        const bytes = state.cells.get(name)?.bytes;
        return bytes && Buffer.from(bytes);
      },
      receipts(plan) {
        const name = path.join(virtualRoot, "changes", plan.batchId, "receipts.jsonl");
        const bytes = state.cells.get(name)?.bytes;
        if (!bytes || bytes.length === 0) return [];
        assert.equal(bytes.at(-1), 10);
        const prior = new Set();
        return bytes
          .toString("utf8")
          .slice(0, -1)
          .split("\n")
          .map((line) => {
            const fact = receipts.decodeMemoryCommitReceipt(
              line + "\n",
              plan,
              hash(serializePlan(plan)),
              prior,
            );
            prior.add(receipts.receiptKey(fact.phase, fact.opId));
            return plain(fact);
          });
      },
      audits() {
        const bytes = state.cells.get(path.join(virtualRoot, "memory_changes.jsonl"))?.bytes;
        if (!bytes || bytes.length === 0) return [];
        assert.equal(bytes.at(-1), 10);
        return bytes
          .toString("utf8")
          .slice(0, -1)
          .split("\n")
          .map((line) => plain(audit.decodeMemoryChange(JSON.parse(line))));
      },
      candidateBytes(stage = "candidate") {
        return [...state.cells]
          .filter(([name]) => state.files.get(name)?.stage === stage)
          .map(([name, value]) => [name, Buffer.from(value.bytes)]);
      },
      knowledgeActions() {
        return state.events.filter(
          (event) =>
            event.operation === "unlink" ||
            (["link", "rename"].includes(event.operation) &&
              state.files.get(event.to)?.stage === "card"),
        );
      },
      get database() {
        return database;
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
const targetName = (op) => path.join(virtualRoot, (op.after ?? op.before).logicalPath);
const receiptName = (plan) => path.join(virtualRoot, "changes", plan.batchId, "receipts.jsonl");
const publicName = path.join(virtualRoot, "memory_changes.jsonl");
function update(before, title = "Updated knowledge") {
  assert.ok(before);
  return {
    kind: "UPDATE",
    before,
    input: { type: "reference", title, importance: 8, content: "Updated 完整正文\r\n" },
  };
}
function control(overrides = {}) {
  return { assertCurrent() {}, async verifySource() {}, ...overrides };
}
async function rejected(operation) {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail("Expected controlled rejection");
}
function fullAfter(h, op, metrics) {
  const name = targetName(op);
  if (op.after === null) {
    assert.equal(h.file(name), undefined);
    assert.equal(h.row(op.before.row.id), null);
    assert.equal(h.fts(op.before.row.id), null);
    return;
  }
  assert.deepEqual(h.file(name), h.memorySnapshotBytes(op.after));
  assert.deepEqual(h.row(op.after.row.id), {
    ...plain(op.after.row),
    status: op.after.row.status ?? "active",
    ...(metrics ?? {}),
  });
  const fts = h.fts(op.after.row.id);
  assert.equal(fts.title, op.after.row.title);
  assert.ok(fts.content.includes("正文"));
}
function completed(h, plan) {
  assert.equal(h.source(plan).state, "complete");
  const expected = plan.ops.flatMap((op) => [
    ["file", op.opId],
    ["index", op.opId],
    ["audit", op.opId],
  ]);
  if (plan.report !== null) expected.push(["report", null]);
  expected.push(["complete", null]);
  assert.deepEqual(
    h.receipts(plan).map((value) => [value.phase, value.opId]),
    plain(expected),
  );
  const publicFacts = h.audits();
  for (const op of plan.ops) {
    const found = publicFacts.filter((value) => value.changeId === op.opId);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0], plain(h.decodeMemoryChange(JSON.parse(op.auditLine))));
  }
  if (plan.report !== null) {
    const bytes = h.file(path.join(virtualRoot, plan.report.name));
    assert.deepEqual(bytes, Buffer.from(plan.report.body));
    assert.equal(hash(bytes), plan.report.sha256);
  }
}

function job(expectedWatermark, recorded) {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    expectedWatermark,
    assertCurrent() {
      controller.signal.throwIfAborted();
    },
    recordWatermark(watermark) {
      assert.match(watermark, /^sha256-v1:[a-f0-9]{64}$/u);
      recorded.push(watermark);
    },
  };
}
function privatePlanName(batchId) {
  return path.join(virtualRoot, "changes", batchId, "plan.jsonl");
}
const candidate = Object.freeze({
  title: "Project conventions",
  type: "project",
  importance: 8,
  content: "固定项目约定完整正文；用于以后同项目工作。",
});
const extractedAnswer = JSON.stringify([candidate]);
const consolidateAnswer = JSON.stringify({ ops: [{ op: "ADD", candidate }] });

test("DDD19 S5-3a: actual Pipeline settles original reports before deferring new source and fences fresh acceptance", async () => {
  await using(async (h) => {
    const session = h.session("original-report", [candidate]);
    const source = await h.readMemorySession(session.path);
    assert.equal(source.watermark, session.identity.version);
    const recorded = [];
    const first = h.pipeline([extractedAnswer, consolidateAnswer]);
    const failure = Object.assign(new Error("Owned original report publication failed"), {
      code: "EIO",
    });
    h.state.onLink = (from, to) => {
      if (h.state.files.get(to)?.stage === "report") h.state.linkFailure = failure;
    };
    const error = await rejected(() =>
      first.pipeline.processOne(
        session.name,
        session.directory,
        session.workspace,
        job(source.watermark, recorded),
      ),
    );
    assert.equal(error, failure);
    assert.equal(first.models.binds, 2);
    assert.equal(first.models.calls.length, 2);
    assert.equal(h.processed(session.name), null);
    assert.deepEqual(recorded, []);
    const bytes = h.file(privatePlanName(session.batchId));
    assert.ok(bytes);
    const plan = h.decodeMemoryCommitPlan(bytes.toString("utf8"));
    assert.equal(plan.source.kind, "session");
    assert.equal(plan.source.key, session.name);
    assert.equal(plan.source.version, source.watermark);
    assert.equal(plan.source.scope, session.scope);
    assert.equal(plan.ops.length, 1);
    assert.equal(plan.ops[0].kind, "ADD");
    fullAfter(h, plan.ops[0]);
    assert.equal(h.source(plan).state, "accepted");
    assert.deepEqual(
      h.receipts(plan).map((fact) => fact.phase),
      ["file", "index", "audit"],
    );
    assert.equal(h.audits().length, 1);
    assert.equal(h.file(path.join(virtualRoot, plan.report.name)), undefined);
    assert.deepEqual(h.file(session.path), session.bytes);
    const cards = h.tables().cards,
      fts = h.tables().fts;
    const audit = h.file(publicName),
      receipts = h.file(receiptName(plan));
    const actions = h.knowledgeActions().length;
    assert.equal(actions, 1);
    h.state.linkFailure = undefined;
    h.state.onLink = undefined;
    // This explicit action closes/settles original storage only; it must not publish the report.
    await h.store.drain();
    assert.deepEqual(h.file(privatePlanName(session.batchId)), bytes);
    assert.deepEqual(h.file(receiptName(plan)), receipts);
    assert.deepEqual(h.file(publicName), audit);
    assert.equal(h.file(path.join(virtualRoot, plan.report.name)), undefined);
    assert.equal(h.knowledgeActions().length, actions);
    assert.equal(h.processed(session.name), null);
    assert.deepEqual(recorded, []);
    const g2 = h.appendSession(session);
    assert.notEqual(g2, source.watermark);
    assert.deepEqual(h.file(session.path).subarray(0, session.bytes.length), session.bytes);
    const current = await h.readMemorySession(session.path);
    assert.equal(current.watermark, g2);
    const recovered = h.pipeline([]);
    const recoveryRecorded = [];
    const deferred = await rejected(() =>
      recovered.pipeline.processOne(
        session.name,
        session.directory,
        session.workspace,
        job(g2, recoveryRecorded),
      ),
    );
    assert.ok(deferred instanceof h.MemoryCommitDeferredError);
    assert.equal(recovered.models.binds, 0);
    assert.equal(recovered.models.calls.length, 0);
    assert.deepEqual(recoveryRecorded, []);
    assert.equal(h.processed(session.name).source_watermark, source.watermark);
    assert.deepEqual(h.tables().cards, cards);
    assert.deepEqual(h.tables().fts, fts);
    assert.deepEqual(h.file(publicName), audit);
    assert.deepEqual(h.file(privatePlanName(session.batchId)), bytes);
    assert.equal(h.source(plan).plan_hash, hash(bytes));
    assert.equal(h.source(plan).issued_at, plan.issuedAt);
    completed(h, plan);
    assert.equal(h.knowledgeActions().length, actions);
    const newBatch = h.memoryCommitId({ ...session.identity, version: g2 });
    assert.equal(h.source({ batchId: newBatch }), null);
    assert.equal(h.file(privatePlanName(newBatch)), undefined);
    assert.equal(first.models.calls.length, 2);
    h.store.close();
  });
  await using(async (h) => {
    const session = h.session("fresh-source", [candidate]);
    const recorded = [];
    let g2;
    const model = h.pipeline([extractedAnswer, consolidateAnswer], (count) => {
      if (count === 2)
        g2 = h.appendSession(session, "Source changed after consolidation model returned.");
    });
    const error = await rejected(() =>
      model.pipeline.processOne(
        session.name,
        session.directory,
        session.workspace,
        job(session.identity.version, recorded),
      ),
    );
    assert.ok(error instanceof h.MemorySourceChangedError);
    assert.ok(g2 && g2 !== session.identity.version);
    assert.equal(model.models.calls.length, 2);
    assert.equal(model.models.binds, 2);
    assert.equal((await h.readMemorySession(session.path)).watermark, g2);
    assert.deepEqual(h.file(session.path).subarray(0, session.bytes.length), session.bytes);
    assert.equal(h.processed(session.name), null);
    assert.deepEqual(recorded, []);
    assert.deepEqual(h.tables().cards, []);
    assert.deepEqual(h.tables().fts, []);
    assert.deepEqual(h.tables().sources, []);
    assert.equal(h.file(privatePlanName(session.batchId)), undefined);
    assert.equal(
      h.file(path.join(virtualRoot, "changes", session.batchId, "receipts.jsonl")),
      undefined,
    );
    assert.equal(h.file(publicName), undefined);
    assert.equal(h.file(session.targets[0]), undefined);
    assert.equal(h.knowledgeActions().length, 0);
    h.store.close();
  });
});

test("DDD19 S5-3a: real completed NOOP precedes processed lookup and metadata retry without another model", async () => {
  await using(async (h) => {
    const session = h.session("noop-complete");
    const recorded = [];
    const work = h.pipeline(["[]"]);
    const failure = new Error("Owned processed SQL first run failed");
    h.state.sqlFault = { kind: "markProcessed", error: failure };
    const control = job(session.identity.version, recorded);
    const error = await rejected(() =>
      work.pipeline.processOne(session.name, session.directory, session.workspace, control),
    );
    assert.equal(error, failure);
    assert.equal(work.models.binds, 1);
    assert.equal(work.models.calls.length, 1);
    assert.equal(h.processed(session.name), null);
    assert.deepEqual(recorded, []);
    const bytes = h.file(privatePlanName(session.batchId));
    const plan = h.decodeMemoryCommitPlan(bytes.toString("utf8"));
    assert.equal(plan.ops.length, 0);
    assert.equal(plan.report, null);
    assert.equal(plan.source.version, session.identity.version);
    assert.equal(h.source(plan).state, "complete");
    assert.equal(h.source(plan).issued_at, plan.issuedAt);
    assert.equal(h.source(plan).plan_hash, hash(bytes));
    assert.deepEqual(
      h.receipts(plan).map((fact) => fact.phase),
      ["complete"],
    );
    const receipts = h.file(receiptName(plan));
    assert.equal(h.file(publicName), undefined);
    assert.equal(h.file(path.join(virtualRoot, "diff-v2-" + plan.batchId + ".md")), undefined);
    assert.equal(h.knowledgeActions().length, 0);
    const g2 = h.appendSession(
      session,
      "Later source after the original complete NOOP metadata failure.",
    );
    assert.notEqual(g2, session.identity.version);
    const currentBytes = h.file(session.path);
    assert.equal((await h.readMemorySession(session.path)).watermark, g2);
    const since = h.state.events.length;
    const result = await work.pipeline.processOne(
      session.name,
      session.directory,
      session.workspace,
      control,
    );
    assert.equal(result, 0);
    assert.equal(work.models.binds, 1);
    assert.equal(work.models.calls.length, 1);
    assert.deepEqual(recorded, [session.identity.version]);
    assert.equal(h.processed(session.name).source_watermark, session.identity.version);
    assert.deepEqual(h.file(privatePlanName(session.batchId)), bytes);
    assert.deepEqual(h.file(receiptName(plan)), receipts);
    assert.equal(h.source(plan).issued_at, plan.issuedAt);
    assert.equal(h.source(plan).plan_hash, hash(bytes));
    const events = h.state.events.slice(since);
    assert.equal(
      events.filter(
        (event) =>
          event.operation === "sql" &&
          event.method === "get" &&
          event.sql.trimStart().startsWith("SELECT 1 FROM processed"),
      ).length,
      0,
    );
    assert.equal(
      events.filter(
        (event) =>
          event.operation === "sql" &&
          event.method === "run" &&
          event.sql.trimStart().startsWith("INSERT INTO processed"),
      ).length,
      1,
    );
    assert.deepEqual(h.tables().cards, []);
    assert.deepEqual(h.tables().fts, []);
    assert.equal(h.file(publicName), undefined);
    assert.equal(h.file(path.join(virtualRoot, "diff-v2-" + plan.batchId + ".md")), undefined);
    assert.equal(h.knowledgeActions().length, 0);
    assert.deepEqual(h.file(session.path), currentBytes);
    assert.deepEqual(currentBytes.subarray(0, session.bytes.length), session.bytes);
    h.store.close();
  });
});
