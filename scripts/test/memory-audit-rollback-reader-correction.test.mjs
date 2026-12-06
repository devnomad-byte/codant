import {
  compilerEntry,
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import { rollbackSourcePins, rollbackSourceAliases } from "./fixtures/rollback-current-sources.mjs";
import { rollbackCorePorts, rollbackClientPorts } from "./fixtures/rollback-current-ports.mjs";
import { createUnsupportedMcpFacade } from "./fixtures/mcp-unsupported-facade.mjs";
import { createUnsupportedSkillsPorts } from "./fixtures/skills-unsupported-ports.mjs";
// DDD19 S5-4 NEW: actual readers, stable-ID rollback and real RPC/CLI presentation.
// Product FS, including DELETE/link/rename, is exact owned Map. No old NEW is imported.
// Parent alone runs FIRST after author/root FULL same-SHA gates; models/Worker/network excluded.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
class FixtureDate extends Date {
  constructor(value = "2026-10-05T00:00:00.000Z") {
    super(value);
  }
  static now() {
    return Date.parse("2026-10-05T00:00:00.000Z");
  }
}
const compiler = compilerEntry;
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const root = new URL("../../", import.meta.url);
const tui = new URL("packages/cli/src/tui/", root);
const productHashes = rollbackSourcePins;
const code = new Map();
for (const [relative, expected] of Object.entries(productHashes)) {
  const identifier = new URL(relative, root).href;
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.equal(hash(raw), expected, relative);
  const output = ts.transpileModule(raw, {
    fileName: relative,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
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
    if (Object.hasOwn(rollbackSourceAliases, specifier))
      return module(new URL(rollbackSourceAliases[specifier], root).href);
    if (specifier === "@codant/api/mcp-client")
      return module(new URL("packages/api/src/mcp-client.ts", root).href);
    if (specifier === "@codant/api/mcp-protocol")
      return module(new URL("packages/api/src/mcp-protocol.ts", root).href);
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
    topic: "stable-" + suffix,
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
      state.files.set(
        path.join(virtualRoot, "diff-" + FixtureDate.now().toString(36) + "-" + id + ".md"),
        { stage: "legacyReport" },
      );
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
      if (state.files.get(name)?.stage !== "card") return deny("readFile");
      const value = state.cells.get(name);
      if (!value) throw missing();
      assert.equal(value.kind, "file");
      assert.ok(encoding === undefined || encoding === "utf8");
      state.events.push({ operation: "readFile", name });
      return encoding === "utf8" ? value.bytes.toString("utf8") : Buffer.from(value.bytes);
    },
    writeFile: async (name, bytes, encoding) => {
      if (state.files.get(name)?.stage === "legacyReport") {
        assert.deepEqual(plain(encoding), { encoding: "utf8", flag: "wx", mode: 0o600 });
        assert.equal(typeof bytes, "string");
        assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
        ownDirectory(path.dirname(name));
        if (state.cells.has(name)) throw exists();
        put(name, Buffer.from(bytes));
        state.events.push({ operation: "writeLegacyReport", name });
        return;
      }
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
      Date: FixtureDate,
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
  for (const [key, value] of rollbackCorePorts(root, deny)) substitutions.set(key, value);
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
    const auditRecord = await load("packages/core/src/memory/audit-record.ts");
    const auditReader = await load("packages/core/src/memory/audit-reader.ts");
    const filesModule = await load("packages/core/src/memory/commit-files.ts");
    const effectsModule = await load("packages/core/src/memory/commit-effects.ts");
    const workspace = await load("packages/core/src/memory/workspace.ts");
    const audit = await load("packages/core/src/memory/commit-audit.ts");
    const receipts = await load("packages/core/src/memory/commit-receipts.ts");
    substitutions.set("@codant/core/memory", {
      rollbackMemory: workspace.rollbackMemory,
      projectScope: () => deny("unselected project scope"),
    });
    const memoryRpc = await load("packages/api/src/memory-rpc.ts");
    const protocol = await load("packages/api/src/protocol.ts");
    const cardFile = await load("packages/core/src/memory/card-file.ts");
    const jobs = await load("packages/core/src/memory/jobs.ts");
    const storeModule = await load("packages/core/src/memory/store.ts");
    registerDirectory(".writes/memory_changes");
    state.files.set(path.join(virtualRoot, "memory_changes.log"), { stage: "legacy" });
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
      ...auditRecord,
      ...auditReader,
      ...filesModule,
      ...effectsModule,
      ...workspace,
      load,
      async rpc(cardId) {
        let result;
        await memoryRpc.handleMemoryRequest(
          "memory/rollback",
          { cardId },
          store,
          (value) => {
            result = protocol.memoryRollbackResponseSchema.parse(value);
          },
          (code, message) => {
            throw new Error(code + " " + message);
          },
        );
        return result;
      },
      async rpcInvalid() {
        let failed;
        await memoryRpc.handleMemoryRequest(
          "memory/rollback",
          { cardId: "" },
          store,
          () => assert.fail("Invalid request cannot reply"),
          (code, message) => {
            failed = { code, message };
          },
        );
        return failed;
      },
      registerUndo(fact) {
        const source = undoSource(fact),
          batchId = plan.memoryCommitId(source);
        registerBatch(batchId);
        return source;
      },
      legacy(facts, finalLF = true) {
        const name = path.join(virtualRoot, "memory_changes.log");
        state.files.set(name, { stage: "legacy" });
        put(
          name,
          Buffer.from(
            "\n\n" + facts.map((fact) => JSON.stringify(fact)).join("\n\n") + (finalLF ? "\n" : ""),
          ),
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
  let bodyFailure,
    bodyFailed = false;
  try {
    await operation(h);
  } catch (error) {
    bodyFailure = error;
    bodyFailed = true;
  } finally {
    try {
      await h.release();
    } catch (releaseFailure) {
      if (bodyFailed)
        throw new AggregateError(
          [bodyFailure, releaseFailure],
          "Owned fixture body and resource release failed",
          { cause: bodyFailure },
        );
      throw releaseFailure;
    }
  }
  if (bodyFailed) throw bodyFailure;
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

function undoSource(fact) {
  const fingerprint = hash(JSON.stringify(fact));
  return {
    kind: "rollback",
    scope: fact.scope,
    key: fact.version === 2 ? fact.changeId : "legacy-sha256:" + fingerprint,
    version: "sha256-v1:" + fingerprint,
  };
}
function planName(plan) {
  return path.join(virtualRoot, "changes", plan.batchId, "plan.jsonl");
}
function rowsAndFiles(h) {
  return {
    tables: h.tables(),
    cards: [...h.state.cells]
      .filter(([name]) => h.state.files.get(name)?.stage === "card")
      .map(([name, value]) => [name, hash(value.bytes)])
      .sort(),
    actions: h.knowledgeActions().length,
  };
}

test("DDD19 S5-4: real compatible readers confirm original public bytes and report receipts", async () => {
  await using(async (h) => {
    const original = h.seed("reader"),
      card = await h.store.show(original.row.id);
    const plan = await h.prepare("reader-report", [update(card)]);
    const acceptedRaw = h.encodeMemoryCommitPlan(plan);
    const auditIO = h.fault("append", {
      name: publicName,
      flags: appendFlags,
      partial: 37,
      error: new Error("owned partial public audit EIO"),
    });
    const error = await rejected(() => h.store.commitAutomatic(plan, control()));
    assert.ok(contains(error, auditIO));
    assert.equal(h.file(publicName).length, 37);
    const passive = await rejected(() => h.readChanges(virtualRoot));
    assert.ok(passive instanceof h.MemoryAuditReadError);
    assert.match(String(passive.cause), /末行未完整/);
    const before = rowsAndFiles(h),
      beforeReport = h.file(path.join(virtualRoot, plan.report.name));
    // A new concrete Effects owner discovers only the original stream's accepted intent.
    const cold = new h.MemoryCommitEffects(new h.MemoryCommitFiles(virtualRoot));
    await cold.prepareAuditRead();
    assert.equal(cold.hasResources, false);
    assert.deepEqual(h.file(publicName), Buffer.from(plan.ops[0].auditLine));
    assert.deepEqual(rowsAndFiles(h), before);
    assert.equal(beforeReport, undefined);
    assert.equal(h.file(path.join(virtualRoot, plan.report.name)), undefined);
    assert.equal(h.file(planName(plan)).toString(), acceptedRaw);
    const beforeInverse = rowsAndFiles(h),
      batchCount = h.state.batches.size;
    const incomplete = await h.store.rollback(original.row.id);
    assert.equal(incomplete.ok, false);
    assert.match(incomplete.reason, /原业务批次尚未完整确认/);
    assert.deepEqual(rowsAndFiles(h), beforeInverse);
    assert.equal(h.state.batches.size, batchCount);
    assert.equal(h.file(path.join(virtualRoot, plan.report.name)), undefined);
    assert.equal(h.file(planName(plan)).toString(), acceptedRaw);
    assert.ok(!h.receipts(plan).some((x) => x.phase === "complete"));
    const reportIO = new Error("owned report receipt EIO");
    h.state.onLink = (_from, to) => {
      if (to === path.join(virtualRoot, plan.report.name)) {
        h.state.onLink = undefined;
        h.fault("append", { name: receiptName(plan), flags: appendFlags, error: reportIO });
      }
    };
    assert.ok(contains(await rejected(() => h.store.commitAutomatic(plan, control())), reportIO));
    assert.deepEqual(
      h.file(path.join(virtualRoot, plan.report.name)),
      Buffer.from(plan.report.body),
    );
    assert.deepEqual(plain(await h.listDiffReports(virtualRoot)), []);
    assert.ok(!h.receipts(plan).some((x) => x.phase === "report"));
    const actions = h.knowledgeActions().length;
    await h.store.drain();
    assert.equal(h.knowledgeActions().length, actions);
    assert.ok(h.receipts(plan).some((x) => x.phase === "report"));
    assert.ok(
      !h.receipts(plan).some((x) => x.phase === "complete"),
      "Report receipt does not prove complete",
    );
    assert.deepEqual(plain(await h.listDiffReports(virtualRoot)), [
      { id: plan.report.name.slice(0, -3), generatedAt: plan.issuedAt },
    ]);
    await h.store.commitAutomatic(plan, control());
    assert.equal(h.file(planName(plan)).toString(), acceptedRaw);
    const legacy = h.encodeChange({
      ts: plan.issuedAt - 1,
      op: "UPDATE",
      id: "old-display",
      title: "Old evidence",
      scope: "user",
      type: "project",
      manual: false,
      before_content: "old",
      after_content: "new",
    });
    h.legacy([legacy], false);
    const stream = new h.MemoryAuditReader(new h.MemoryCommitFiles(virtualRoot));
    const physical = await stream.readStreams();
    assert.deepEqual(plain(physical.log), [plain(legacy)]);
    assert.deepEqual(plain(physical.jsonl), [
      plain(h.decodeMemoryChange(JSON.parse(plan.ops[0].auditLine))),
    ]);
    assert.deepEqual(
      plain(await h.readChanges(virtualRoot)).map((x) => x.version),
      [1, 2],
    );
    const report = await h.generateDiffReport(virtualRoot);
    const body = h.file(path.join(virtualRoot, report.id + ".md")).toString();
    assert.ok(body.includes("旧日志只证明正文资格，新版依据私有完整原像，当前保护仍须检查。"));
    assert.ok(
      body.includes(
        "  变更身份：" +
          plan.ops[0].opId +
          "；完整恢复依据私有原像及当前卡片保护。\n" +
          "  before 脱敏正文预览：完整预览\n" +
          "  after 脱敏正文预览：完整预览\n",
      ),
    );
    assert.ok(!body.includes('"rawBase64"') && !body.includes('"usage_count"'));
    const reportBytes = h.file(path.join(virtualRoot, plan.report.name));
    h.put(
      path.join(virtualRoot, plan.report.name),
      Buffer.concat([reportBytes, Buffer.from("changed")]),
    );
    const badReport = await rejected(() => h.listDiffReports(virtualRoot));
    assert.ok(badReport instanceof h.MemoryAuditReadError);
    assert.match(String(badReport.cause), /完整正文或指纹不符/);
    h.put(path.join(virtualRoot, plan.report.name), reportBytes);
    h.legacy([{ ...plain(legacy), version: 3 }], false);
    assert.ok((await rejected(() => h.readChanges(virtualRoot))) instanceof h.MemoryAuditReadError);
    h.legacy([legacy], false);
    const closeIO = h.fault("close", {
      name: publicName,
      flags: "r",
      error: new Error("owned reader close EIO"),
    });
    const closeError = await rejected(() => h.readChanges(virtualRoot));
    assert.ok(closeError instanceof h.MemoryAuditReadError && contains(closeError, closeIO));
    assert.equal(closeError.files.hasResources, true);
    await closeError.files.drain();
    assert.equal(closeError.files.hasResources, false);
    assert.deepEqual(h.file(publicName), Buffer.from(plan.ops[0].auditLine));
    h.store.close();
  });
});

test("DDD19 S5-4: actual Store reverses complete ADD UPDATE DELETE and resumes the fixed inverse", async () => {
  await using(async (h) => {
    const originalUpdate = h.seed("undo-update"),
      originalDelete = h.seed("undo-delete");
    const plan = await h.prepare("three-original-operations", [
      {
        kind: "ADD",
        input: {
          scope: "user",
          type: "project",
          title: "Added reversible knowledge",
          content: "Added 完整正文",
          importance: 6,
        },
      },
      update(await h.store.show(originalUpdate.row.id)),
      { kind: "DELETE", before: await h.store.show(originalDelete.row.id) },
    ]);
    await h.store.commitAutomatic(plan, control());
    const originalPrivate = h.file(planName(plan)),
      originalReport = h.file(path.join(virtualRoot, plan.report.name));
    const [add, changed, deleted] = plan.ops;
    const current = h.file(originalUpdate.row.path);
    const unrelated = Buffer.from(
      current
        .toString()
        .replace("# retained comment", "# Later unrelated metadata remains exactly."),
    );
    h.put(originalUpdate.row.path, unrelated);
    h.sql(
      "UPDATE cards SET usage_count=?,strength=?,last_used=? WHERE id=?",
      37,
      9,
      999,
      originalUpdate.row.id,
    );
    const changedFact = h.decodeMemoryChange(JSON.parse(changed.auditLine)),
      inverseSource = h.registerUndo(changedFact);
    const inverseReport = path.join(
      virtualRoot,
      "diff-v2-" + h.memoryCommitId(inverseSource) + ".md",
    );
    const reportIO = new Error("owned inverse report publication EIO");
    h.state.onLink = (_from, to) => {
      if (to === inverseReport) {
        h.state.onLink = undefined;
        throw reportIO;
      }
    };
    assert.ok(contains(await rejected(() => h.store.rollback(originalUpdate.row.id)), reportIO));
    const held = await h.store.knownAutomatic(inverseSource);
    assert.ok(held);
    const heldBytes = h.file(planName(held)),
      actions = h.knowledgeActions().length;
    assert.ok(!h.receipts(held).some((x) => x.phase === "complete"));
    const success = await h.store.rollback(originalUpdate.row.id);
    assert.deepEqual(plain(success), {
      ok: true,
      action: "restored",
      restoredId: originalUpdate.row.id,
    });
    assert.equal(
      h.knowledgeActions().length,
      actions,
      "Retry finishes original facts without repeating file effects",
    );
    assert.deepEqual(h.file(planName(held)), heldBytes);
    assert.ok(h.receipts(held).some((x) => x.phase === "complete"));
    assert.deepEqual(
      h.file(originalUpdate.row.path),
      Buffer.from(
        originalUpdate.bytes
          .toString()
          .replace("# retained comment", "# Later unrelated metadata remains exactly."),
      ),
    );
    assert.deepEqual(h.row(originalUpdate.row.id), {
      ...originalUpdate.row,
      usage_count: 37,
      strength: 9,
      last_used: 999,
    });
    const repeat = await h.store.rollback(originalUpdate.row.id);
    assert.equal(repeat.restoredId, originalUpdate.row.id);
    assert.match(repeat.reason, /已完成撤销/);
    assert.equal(h.knowledgeActions().length, actions);
    assert.equal(h.audits().filter((x) => x.targetChangeId === changed.opId).length, 1);
    const addFact = h.decodeMemoryChange(JSON.parse(add.auditLine));
    h.registerUndo(addFact);
    h.sql(
      "UPDATE cards SET usage_count=?,strength=?,last_used=? WHERE id=?",
      81,
      10,
      777,
      add.after.row.id,
    );
    const removed = await h.store.rollback(add.after.row.id);
    assert.deepEqual(plain(removed), { ok: true, action: "removed", restoredId: add.after.row.id });
    assert.equal(h.row(add.after.row.id), null);
    assert.equal(h.file(targetName(add)), undefined);
    assert.equal(h.fts(add.after.row.id), null);
    h.registerUndo(h.decodeMemoryChange(JSON.parse(deleted.auditLine)));
    const restored = await h.store.rollback(originalDelete.row.id);
    assert.deepEqual(plain(restored), {
      ok: true,
      action: "restored",
      restoredId: originalDelete.row.id,
    });
    assert.deepEqual(h.file(originalDelete.row.path), originalDelete.bytes);
    assert.deepEqual(h.row(originalDelete.row.id), originalDelete.row);
    assert.ok(h.fts(originalDelete.row.id).content.includes("原文"));
    assert.deepEqual(h.file(planName(plan)), originalPrivate);
    assert.deepEqual(h.file(path.join(virtualRoot, plan.report.name)), originalReport);
    assert.equal(h.audits().filter((x) => x.op === "ROLLBACK").length, 3);
    assert.equal(h.state.handles.size, 0);
    h.store.close();
  });
});

test("DDD19 S5-4: legacy eligibility current edits and conflicting streams refuse invented targets", async () => {
  await using(async (h) => {
    const old = h.seed("legacy-proof", "Legacy after 完整正文");
    await h.store.show(old.row.id);
    const legacy = h.encodeChange({
      ts: 50,
      op: "UPDATE",
      id: old.row.id,
      title: old.row.title,
      scope: "user",
      type: old.row.type,
      manual: false,
      before_content: "Legacy before 原正文",
      after_content: "Legacy after 完整正文",
    });
    h.legacy([legacy], false);
    h.registerUndo(legacy);
    const initial = rowsAndFiles(h);
    h.sql("UPDATE cards SET manual=1 WHERE id=?", old.row.id);
    const protectedCard = await h.store.rollback(old.row.id);
    assert.equal(protectedCard.ok, false);
    assert.match(protectedCard.reason, /手编或非活跃保护/);
    h.sql("UPDATE cards SET manual=0 WHERE id=?", old.row.id);
    h.put(old.row.path, Buffer.concat([old.bytes, Buffer.from("later owned body edit")]));
    const changed = await h.store.rollback(old.row.id);
    assert.equal(changed.ok, false);
    assert.match(changed.reason, /后态不符/);
    assert.equal(h.knowledgeActions().length, initial.actions);
    h.put(old.row.path, old.bytes);
    h.sql(
      "UPDATE cards SET usage_count=?,strength=?,last_used=? WHERE id=?",
      29,
      8,
      444,
      old.row.id,
    );
    const restored = await h.store.rollback(old.row.id);
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredId, old.row.id);
    const header = old.bytes.toString().slice(0, -"Legacy after 完整正文".length);
    assert.deepEqual(h.file(old.row.path), Buffer.from(header + "Legacy before 原正文"));
    assert.deepEqual(h.row(old.row.id), {
      ...old.row,
      usage_count: 29,
      strength: 8,
      last_used: 444,
    });
    const unsupported = h.seed("legacy-incomplete");
    for (const op of ["ADD", "DELETE"]) {
      const fact = h.encodeChange({
        ts: 80,
        op,
        id: unsupported.row.id,
        title: unsupported.row.title,
        scope: "user",
        type: unsupported.row.type,
        manual: false,
        ...(op === "DELETE" ? { before_content: "old body" } : { after_content: "new body" }),
      });
      h.legacy([legacy, fact], false);
      h.registerUndo(fact);
      const snapshot = rowsAndFiles(h),
        result = await h.store.rollback(unsupported.row.id);
      assert.equal(result.ok, false);
      assert.match(result.reason, /旧新增\/删除日志缺完整原像/);
      assert.deepEqual(rowsAndFiles(h), snapshot);
    }
    const mixed = h.seed("mixed-order");
    const plan = await h.prepare("mixed-modern", [update(await h.store.show(mixed.row.id))]);
    await h.store.commitAutomatic(plan, control());
    const modern = h.decodeMemoryChange(JSON.parse(plan.ops[0].auditLine));
    h.registerUndo(modern);
    const offSnapshot = rowsAndFiles(h);
    h.state.settings.writeEnabled = false;
    const off = await rejected(() => h.store.rollback(mixed.row.id));
    assert.match(String(off), /写入已关闭/);
    assert.deepEqual(rowsAndFiles(h), offSnapshot);
    h.state.settings.writeEnabled = true;
    const oldMixed = h.encodeChange({
      ts: plan.issuedAt + 1000,
      op: "UPDATE",
      id: mixed.row.id,
      title: modern.title,
      scope: "user",
      type: modern.type,
      manual: false,
      before_content: "cannot establish order",
      after_content: modern.after_content.trim(),
    });
    h.legacy([legacy, oldMixed], false);
    h.registerUndo(modern);
    h.registerUndo(oldMixed);
    const snapshot = rowsAndFiles(h),
      rejectedTarget = await h.store.rollback(mixed.row.id);
    assert.equal(rejectedTarget.ok, false);
    assert.match(rejectedTarget.reason, /新旧日志无法证明同卡最新业务变更顺序/);
    assert.deepEqual(rowsAndFiles(h), snapshot);
    const display = plain(await h.readChanges(virtualRoot));
    assert.equal(display.at(-1).version, 1, "Display timestamp does not authorize rollback");
  });
});

// Root executes its actual local command and the actual extracted input callback. Hook lifecycle,
// bootstrap and non-memory RPC domains below are bounded memory ports, not React/daemon E2E.
async function cli(h, stringWidth) {
  const cells = [],
    timers = new Map(),
    clients = [],
    pending = [];
  let cursor = 0,
    dirty = false,
    input,
    current,
    columns = 100,
    rows = 42,
    outside = 0,
    closed = false;
  const noop = () => {};
  const deny = (label) => {
    outside++;
    throw new Error("Outside S5-4 CLI fixture: " + label);
  };
  const slot = (kind, init) => {
    assert.ok(cursor < 180);
    const at = cursor++;
    if (!cells[at]) cells[at] = { kind, ...init() };
    assert.equal(cells[at].kind, kind);
    return cells[at];
  };
  const changed = (a, b) =>
    b === undefined ||
    a === undefined ||
    a.length !== b.length ||
    b.some((x, i) => !Object.is(x, a[i]));
  const React = {
    Component: class {
      constructor(props) {
        this.props = props;
      }
    },
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useRef(value) {
      return slot("ref", () => ({ value: { current: value } })).value;
    },
    useState(initial) {
      const cell = slot("state", () => ({
        value: typeof initial === "function" ? initial() : initial,
      }));
      cell.set ??= (next) => {
        cell.value = typeof next === "function" ? next(cell.value) : next;
        dirty = true;
      };
      return [cell.value, cell.set];
    },
    useReducer(reducer, initial) {
      const [value, set] = this.useState(initial);
      return [value, () => set(reducer)];
    },
    useCallback(fn, deps) {
      const cell = slot("callback", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.value = fn;
        cell.deps = [...deps];
      }
      return cell.value;
    },
    useEffect(effect, deps) {
      const cell = slot("effect", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.effect = effect;
        cell.deps = deps && [...deps];
        cell.pending = true;
      }
    },
  };
  // useReducer is imported as a standalone function; it must not depend on a synthetic receiver.
  React.useReducer = (reducer, initial) => {
    const [value, set] = React.useState(initial);
    return [value, () => set(reducer)];
  };
  const counts = { rpc: 0, reload: 0, model: 0, clipboard: 0, probe: 0, keystrokes: 0 };
  class MemoryClient extends EventEmitter {
    constructor(endpoint) {
      super();
      assert.equal(endpoint, "owned-memory-rollback");
      assert.ok(clients.length === 0);
      this.ready = true;
      clients.push(this);
    }
    get connected() {
      return this.ready;
    }
    disconnect() {
      this.ready = false;
      this.removeAllListeners();
    }
    noteKeystroke() {
      counts.keystrokes++;
    }
    memoryRollback(id) {
      counts.rpc++;
      const promise = h.rpc(id);
      pending.push(
        promise.then(
          (value) => ({ value }),
          (error) => ({ error }),
        ),
      );
      return promise;
    }
  }
  const history = { catalog: { data: [], selected: 0, status: "ready" }, view: "catalog" };
  class HistoryBrowser {
    constructor() {
      this.state = history;
    }
    disconnected() {}
    dispose() {
      return Promise.resolve();
    }
  }
  class MemoryBrowser {
    constructor() {
      this.state = { catalog: { data: [], selected: 0, status: "ready" }, view: "catalog" };
    }
    cancel() {}
    load() {
      counts.reload++;
      return Promise.resolve();
    }
  }
  const unused = rollbackClientPorts(tui, deny);
  const sender = {
    durableInputs: Object.freeze({ list: deny }),
    submit: deny,
    requestInFlightRef: { current: undefined },
    resetSender: noop,
    drainQueue: deny,
    resumeQueue: deny,
    hasHeld: () => false,
    pauseQueue: deny,
    notifyHeld: deny,
    confirmHistory: deny,
  };
  const substitutions = new Map([
    ["react", React],
    ["react/jsx-runtime", { jsx: React.createElement, jsxs: React.createElement }],
    ["string-width", stringWidth],
    [
      "ink",
      {
        Box: () => deny("unselected Ink component"),
        Text: () => deny("unselected Ink component"),
        useInput: (callback) => {
          input = callback;
        },
        useWindowSize: () => ({ columns, rows }),
        useIsScreenReaderEnabled: () => false,
        useCursor: () => ({ setCursorPosition: noop }),
        usePaste: noop,
        useStdout: () => ({ stdout: { write: () => deny("terminal write") } }),
      },
    ],
    [
      "node:path",
      {
        resolve: path.resolve,
        basename: path.basename,
        isAbsolute: path.isAbsolute,
        sep: path.sep,
      },
    ],
    ["node:fs/promises", { readFile: () => deny("native FS") }],
    ["node:fs", { existsSync: () => deny("native FS") }],
    ["@codant/core/model", { inferImageMime: () => deny("image") }],
    ["@codant/api/workspace-diff", { getWorkspaceDiff: () => deny("exec/git") }],
    [
      "@codant/api/client",
      {
        daemonEndpoint: () => "owned-memory-rollback",
        pingDaemon: () => {
          counts.probe++;
          assert.ok(counts.probe < 5);
          return Promise.resolve({ instanceId: "memory" });
        },
      },
    ],
    [
      new URL("connection.ts", tui).href,
      { TuiDaemonClient: MemoryClient, TuiRpcError: class TuiRpcError extends Error {} },
    ],
    [new URL("file-index.ts", tui).href, { scanWorkspaceFiles: () => deny("file index") }],
    [new URL("init-prompt.ts", tui).href, { INIT_PROMPT: "DENY unused model prompt" }],
    [new URL("palette.ts", tui).href, { resolveAccent: () => undefined }],
    [new URL("history-browser.ts", tui).href, { HistoryBrowser }],
    [new URL("memory-browser.ts", tui).href, { MemoryBrowser }],
    [
      new URL("inventory-commands.ts", tui).href,
      Object.fromEntries(
        ["forgetMemory", "rememberMemory", "showMcpStatus", "showSkills"].map((name) => [
          name,
          () => deny(name),
        ]),
      ),
    ],
    [new URL("daemon-draft.ts", tui).href, { useDaemonDraft: () => () => deny("model submit") }],
    [
      new URL("swarm-panel.ts", tui).href,
      { useSwarmPanel: () => ({ props: { swarmOpen: false }, openPanel: deny }) },
    ],
    [
      new URL("daemon-bootstrap.ts", tui).href,
      {
        bootstrapDaemon(options) {
          assert.ok(options.isCurrent());
          options.updateState({
            status: "connected",
            sessionId: "memory-owned-session",
            model: "fixture-model",
          });
          options.onReady();
          return Promise.resolve();
        },
      },
    ],
    [new URL("daemon-history.ts", tui).href, { useDaemonHistory: () => ({}) }],
    [
      new URL("daemon-skills.ts", tui).href,
      { useDaemonSkills: () => createUnsupportedSkillsPorts(deny) },
    ],
    [
      new URL("daemon-skill-submit.ts", tui).href,
      { useDaemonSkillSubmit: () => createUnsupportedSkillsPorts(deny).submitSkill },
    ],
    [new URL("daemon-memory.ts", tui).href, { useDaemonMemory: () => ({}) }],
    [new URL("daemon-sender.ts", tui).href, { useDaemonSender: () => sender }],
    [
      new URL("daemon-swarm.ts", tui).href,
      {
        useDaemonSwarm: () => ({
          swarm: undefined,
          refreshSwarm: deny,
          startSwarm: noop,
          resetSwarm: noop,
          receiveSwarm: deny,
          receiveSwarmBus: deny,
        }),
      },
    ],
    [
      new URL("daemon-approvals.ts", tui).href,
      {
        useDaemonApprovals: () => ({
          rules: unused.rules,
          approval: undefined,
          respondApproval: deny,
          receiveApproval: deny,
          resetApprovals: noop,
        }),
      },
    ],
    [
      new URL("daemon-recovery.ts", tui).href,
      {
        useDaemonRecovery: () => ({
          resetRecovery: noop,
          recoverSession: deny,
          receiveState: deny,
        }),
      },
    ],
    [
      new URL("daemon-sessions.ts", tui).href,
      {
        useDaemonSessions: () => ({
          initializeSession: deny,
          initialSessionOwner: () => unused.scene,
          sessionOwner: () => unused.scene,
          exitSession: deny,
          resumeSession: deny,
          newSession: deny,
          resetSessions: noop,
        }),
        useDaemonInitSubmit: () => deny,
      },
    ],
    [
      new URL("daemon-context.ts", tui).href,
      {
        useDaemonContext: () => ({ compactNow: deny, contextBreakdown: deny, resetContext: noop }),
      },
    ],
    [
      new URL("daemon-controls.ts", tui).href,
      {
        useDaemonControls: () => ({
          setMode: deny,
          refresh: deny,
          resetControls: noop,
          noteKeystroke: () => {
            counts.keystrokes++;
          },
        }),
      },
    ],
    [
      new URL("daemon-inventory.ts", tui).href,
      {
        useDaemonInventory: () => ({
          mcp: createUnsupportedMcpFacade(deny),
          mcpStatus: deny,
          skillsList: deny,
          resetInventory: noop,
        }),
      },
    ],
  ]);
  for (const [key, value] of unused.ports) substitutions.set(key, value);
  const clock = () => deny("unexpected timer");
  const context = createContext(
    {
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => {
          assert.ok(Buffer.byteLength(value) <= 512 * 1024);
          return Buffer.from(value);
        },
      }),
      URL,
      Error,
      Date: FixtureDate,
      TextEncoder,
      TextDecoder,
      AbortController,
      process: new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "cwd"
              ? () => "owned-memory-rollback"
              : key === "platform"
                ? "win32"
                : deny("process/env"),
        },
      ),
      fetch: () => deny("network"),
      setTimeout: clock,
      setInterval: clock,
      clearTimeout: (value) => {
        assert.equal(value, undefined);
      },
      clearInterval: clock,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const loader = sealed(context, substitutions, deny);
  const load = async (name) => {
    const module = loader.module(new URL(name, tui).href);
    if (module.status === "unlinked") await module.link(loader.link);
    if (module.status === "linked") await module.evaluate();
    return module.namespace;
  };
  try {
    const view = await load("view.tsx");
    const fit = view.fitScreenModel;
    const viewKey = new URL("view.tsx", tui).href;
    loader.modules.delete(viewKey);
    substitutions.set(viewKey, {
      draftTextWidth: view.draftTextWidth,
      fitScreenModel: (props) => {
        current = { props, model: fit(props) };
        return current.model;
      },
      TuiView: view.TuiView,
    });
    const rootModule = await load("root.tsx");
    // Root's callbacks depend on stable props; preserve these identities between controlled renders.
    const props = {
      copy: unused.copy,
      options: { ascii: true, animation: false },
      version: "fixture",
      cwd: () => "owned-memory-rollback",
      closing: { current: false },
      onExit: () => deny("exit"),
      onFatal: (error) => {
        throw error;
      },
    };
    const stableRender = (width = columns, height = rows) => {
      columns = width;
      rows = height;
      for (let n = 0; n < 20; n++) {
        dirty = false;
        cursor = 0;
        rootModule.Root(props);
        for (const cell of cells)
          if (cell.kind === "effect" && cell.pending) {
            cell.pending = false;
            cell.cleanup?.();
            cell.cleanup = cell.effect();
          }
        if (!dirty) return current;
      }
      assert.fail("Root hook did not stabilize");
    };
    stableRender();
    return {
      counts,
      clients,
      render: stableRender,
      get messages() {
        return stableRender().props.messages;
      },
      async command(text) {
        assert.match(text, /^\/memory rollback [A-Za-z0-9-]+$/);
        assert.ok(text.length < 160);
        input(text, {});
        stableRender();
        input("", { return: true });
        await Promise.all(pending);
        for (let n = 0; n < 12; n++) {
          await Promise.resolve();
          stableRender();
        }
      },
      async settle() {
        for (let n = 0; n < 12; n++) {
          await Promise.resolve();
          stableRender();
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        for (const cell of cells) if (cell.kind === "effect") cell.cleanup?.();
        await Promise.all(pending);
        timers.clear();
        cells.length = 0;
        loader.modules.clear();
        assert.equal(clients.length, 1);
        assert.equal(clients[0].connected, false);
        assert.equal(outside, 0);
        assert.equal(counts.model, 0);
        assert.equal(counts.clipboard, 0);
      },
    };
  } catch (error) {
    for (const cell of cells) if (cell.kind === "effect") cell.cleanup?.();
    await Promise.all(pending);
    timers.clear();
    loader.modules.clear();
    throw error;
  }
}

// Fixed 38-package Ink runtime and WASM guard mechanically copied from the prior FULL closure.
async function withInk(operation) {
  const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
  const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
  const cli = json(new URL("packages/cli/package.json", root).href);
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
  ]) {
    assert.equal(cli.dependencies[name], version);
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  }
  const report = json(runtime + "acquisition-report.json");
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((pkg) => pkg.integrity === pkg.computedIntegrity));
  const packageRoots = report.packages.map((pkg) => runtime + "node_modules/" + pkg.name + "/");
  const inRuntime = (url) => packageRoots.some((prefix) => url.startsWith(prefix));
  const yoga = runtime + "node_modules/yoga-layout/";
  assert.equal(json(yoga + "package.json").version, "3.2.1");
  const yogaSource = readFileSync(new URL(yoga + "dist/binaries/yoga-wasm-base64-esm.js"), "utf8");
  assert.equal(
    hash(yogaSource),
    "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c",
  );
  const yogaUri = /\bH="(data:application\/octet-stream;base64,[A-Za-z0-9+/=]+)"/.exec(
    yogaSource,
  )?.[1];
  assert.ok(yogaUri);
  const yogaBytes = Buffer.from(yogaUri.slice(37), "base64");
  assert.equal(yogaBytes.length, 71736);
  assert.equal(hash(yogaBytes), "7ba9c9483c8c38a468e9aef4a95ed72fad8a43594be8e5123eb3bdb6479edf5b");
  const audit = { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 };
  const deny = (kind) => {
    audit[kind]++;
    throw new Error("Outside S4c Ink fixture: " + kind);
  };
  const key = Symbol.for("codant.ddd19.compaction-feedback");
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, key);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldEnv = new Map(
    ["DEV", "NODE_ENV", "NO_COLOR", "FORCE_COLOR"].map((name) => [name, process.env[name]]),
  );
  const bridge = 'const f=globalThis[Symbol.for("codant.ddd19.compaction-feedback")];';
  const virtual = new Map([
    [
      "codant:s4c-fs",
      bridge +
        "export function existsSync(){return f.deny('fs');}export function readFileSync(){return f.deny('fs');}export function readFile(){return f.deny('fs');}export function writeFile(){return f.deny('fs');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    ["codant:s4c-tty", "export function isatty(){return false;}export default {isatty};"],
    ["codant:s4c-terminal", bridge + "export default function(){return f.deny('terminal');}"],
  ]);
  const externals = new Map([
    ["react", runtime + "node_modules/react/index.js"],
    ["react/jsx-runtime", runtime + "node_modules/react/jsx-runtime.js"],
    ["ink", runtime + "node_modules/ink/build/index.js"],
    ["string-width", runtime + "node_modules/string-width/index.js"],
  ]);
  const pureBuiltins = new Set([
    "process",
    "os",
    "assert",
    "events",
    "module",
    "util",
    "path",
    "buffer",
    "stream",
  ]);

  const wasmOperations = [],
    frames = [],
    owned = [];
  let hook,
    bodyFailure,
    wasmFetches = 0;
  const cleanupFailures = [];
  try {
    Object.assign(process.env, {
      DEV: "false",
      NODE_ENV: "production",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    });
    Object.defineProperty(globalThis, key, { configurable: true, value: { deny } });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: (url, options) => {
        if (
          url !== yogaUri ||
          options === null ||
          typeof options !== "object" ||
          Reflect.ownKeys(options).length !== 1 ||
          options.credentials !== "same-origin" ||
          wasmFetches !== 0
        )
          return deny("network");
        wasmFetches++;
        const track = (operation) => {
          wasmOperations.push(operation);
          operation.catch(() => {});
          return operation;
        };
        return track(
          Promise.resolve({
            ok: true,
            arrayBuffer: () => track(Promise.resolve(Uint8Array.from(yogaBytes).buffer)),
          }),
        );
      },
    });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (inRuntime(context.parentURL ?? "")) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:s4c-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:s4c-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:s4c-terminal", shortCircuit: true };
          if (pureBuiltins.has(builtin)) return nextResolve(specifier, context);
          if (
            specifier.startsWith("node:") ||
            [
              "net",
              "tls",
              "http",
              "https",
              "child_process",
              "koffi",
              "ws",
              "react-devtools-core",
            ].includes(builtin)
          )
            return deny("native");
          const resolved = nextResolve(specifier, context);
          if (!inRuntime(resolved.url)) return deny("imports");
          return resolved;
        }
        return deny("imports");
      },
      load(url, context, nextLoad) {
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (inRuntime(url) || url.startsWith("node:")) return nextLoad(url, context);
        return deny("imports");
      },
    });
    const React = await import("react"),
      jsx = await import("react/jsx-runtime"),
      Ink = await import("ink"),
      stringWidth = await import("string-width");
    assert.equal(typeof Ink.renderToString, "function");

    frames.push(...(await operation({ React, jsx, Ink, stringWidth })));
    assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
  } catch (error) {
    bodyFailure = error;
  } finally {
    const attempt = (fn) => {
      try {
        fn();
      } catch (error) {
        cleanupFailures.push(error);
      }
    };
    const settled = await Promise.allSettled(wasmOperations);
    if (settled.some((x) => x.status !== "fulfilled"))
      cleanupFailures.push(new Error("Owned WASM settlement failed"));
    for (const h of [...owned].reverse()) {
      try {
        await h.close();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    attempt(() => hook?.deregister());
    attempt(() => {
      if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    });
    attempt(() => {
      if (oldSymbol) Object.defineProperty(globalThis, key, oldSymbol);
      else Reflect.deleteProperty(globalThis, key);
    });
    for (const [name, value] of oldEnv)
      attempt(() => {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
  }
  if (bodyFailure || cleanupFailures.length)
    throw new AggregateError(
      [...(bodyFailure ? [bodyFailure] : []), ...cleanupFailures],
      "S4c render or owned resource settlement failed",
    );
  assert.equal(frames.length, 3);
  return frames;
}

const withoutAnsi = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => text.replace(/\s+/g, "");
test("DDD19 S5-4: actual RPC hook Root input and complete Ink frames preserve cause and stable ID", async () => {
  const frames = await withInk(async ({ React, jsx, Ink, stringWidth }) => {
    const output = [];
    await using(async (h) => {
      const original = h.seed("cli"),
        noEvidence = h.seed("cli-no-evidence");
      const plan = await h.prepare("cli-original", [update(await h.store.show(original.row.id))]);
      await h.store.commitAutomatic(plan, control());
      const source = h.registerUndo(h.decodeMemoryChange(JSON.parse(plan.ops[0].auditLine)));
      const reportName = path.join(virtualRoot, "diff-v2-" + h.memoryCommitId(source) + ".md");
      const originalError = new Error(
        "owned rollback report EIO; original complete reason remains visible",
      );
      h.state.onLink = (_from, to) => {
        if (to === reportName) {
          h.state.onLink = undefined;
          throw originalError;
        }
      };
      const ui = await cli(h, stringWidth);
      const audit = { outside: 0 };
      const deny = (label) => {
        audit.outside++;
        throw new Error("Outside S5-4 frame fixture: " + label);
      };
      const renderContext = createContext(
        {
          Date: FixtureDate,
          TextEncoder,
          TextDecoder,
          Buffer: Object.freeze({ byteLength: Buffer.byteLength }),
          process: new Proxy(
            {},
            {
              get(_target, key) {
                if (key !== "env") return deny("process");
                return new Proxy(
                  {},
                  {
                    get(_env, name) {
                      return name === "NO_COLOR" ? "1" : deny("env");
                    },
                  },
                );
              },
            },
          ),
          fetch: () => deny("network"),
          setTimeout: () => deny("timer"),
          setInterval: () => deny("timer"),
        },
        { codeGeneration: { strings: false, wasm: false } },
      );
      const renderer = sealed(
        renderContext,
        new Map([
          ["react/jsx-runtime", jsx],
          ["ink", { Box: Ink.Box, Text: Ink.Text }],
          ["string-width", stringWidth],
        ]),
        deny,
      );
      try {
        const module = renderer.module(new URL("view.tsx", tui).href);
        await module.link(renderer.link);
        await module.evaluate();
        const frame = (columns, rows, name, expected) => {
          const actual = ui.render(columns, rows);
          const value = withoutAnsi(
            Ink.renderToString(
              React.createElement(module.namespace.TuiView, {
                model: actual.model,
                accent: undefined,
              }),
              { columns },
            ),
          );
          const fitted = actual.model.lines
            .map((line) => line.map((seg) => seg.text).join(""))
            .join("\n");
          assert.equal(compact(value), compact(fitted));
          assert.ok(value.split("\n").length <= rows);
          assert.ok(value.split("\n").every((line) => stringWidth.default(line) <= columns));
          assert.ok(Buffer.byteLength(value) <= 16 * 1024);
          for (const text of expected)
            assert.ok(compact(value).includes(compact(text)), "Complete visible feedback: " + text);
          output.push({ name, frame: value });
        };
        await ui.command("/memory rollback " + original.row.id);
        const failedText = ui.messages.map((x) => x.text).join("\n");
        assert.ok(failedText.includes("回滚结果未确认：" + originalError.message));
        assert.equal(ui.counts.rpc, 1);
        assert.equal(ui.counts.reload, 0);
        assert.doesNotMatch(failedText, /已回滚/);
        frame(100, 42, "memory-rollback-unconfirmed-wide.txt", [
          "回滚结果未确认",
          originalError.message,
        ]);
        frame(60, 48, "memory-rollback-unconfirmed-narrow.txt", [
          "回滚结果未确认",
          originalError.message,
        ]);
        await ui.command("/memory rollback " + original.row.id);
        const confirmed = ui.messages.map((x) => x.text).join("\n");
        assert.ok(confirmed.includes("已回滚：恢复该记忆卡（原卡 id：" + original.row.id + "）"));
        assert.equal(ui.counts.rpc, 2);
        assert.equal(ui.counts.reload, 1);
        assert.deepEqual(h.file(original.row.path), original.bytes);
        assert.doesNotMatch(confirmed, /新 id|新卡 id|新的 id/);
        const actions = h.knowledgeActions().length;
        await ui.command("/memory rollback " + original.row.id);
        assert.equal(ui.counts.reload, 2);
        assert.ok(
          ui.messages.some(
            (x) => x.text.includes("已完成撤销") && x.text.includes(original.row.id),
          ),
        );
        assert.equal(h.knowledgeActions().length, actions);
        frame(100, 48, "memory-rollback-stable-id.txt", [
          originalError.message,
          "原卡 id：" + original.row.id,
          "已完成撤销",
        ]);
        const beforeRefusal = rowsAndFiles(h);
        await ui.command("/memory rollback " + noEvidence.row.id);
        assert.ok(
          ui.messages.some((x) => x.text === "回滚被拒绝：该卡没有原业务变更日志（无法回滚）"),
        );
        assert.equal(ui.counts.rpc, 4);
        assert.equal(ui.counts.reload, 2);
        assert.deepEqual(rowsAndFiles(h), beforeRefusal);
        assert.deepEqual(await h.rpcInvalid(), { code: -32602, message: "Invalid params" });
        ui.clients[0].ready = false;
        await ui.command("/memory rollback " + original.row.id);
        assert.ok(ui.messages.some((x) => x.text === "未发起回滚：daemon 未连接"));
        assert.equal(ui.counts.rpc, 4);
        assert.equal(ui.counts.reload, 2);
        assert.equal(audit.outside, 0);
        h.store.close();
      } finally {
        await ui.close();
        renderer.modules.clear();
      }
    });
    return output;
  });
  // Only after all own VM/Map/SQL/runtime resources have settled may FIRST write these new frames.
  assert.deepEqual(
    frames.map((x) => x.name),
    [
      "memory-rollback-unconfirmed-wide.txt",
      "memory-rollback-unconfirmed-narrow.txt",
      "memory-rollback-stable-id.txt",
    ],
  );
  const fixture = pathToFileURL(
    mkdtempSync(path.join(tmpdir(), "codant-wiki018-memory-audit-rollback-reader-correction-")) +
      path.sep,
  );
  for (const item of frames)
    writeFileSync(new URL(item.name, fixture), item.frame, { encoding: "utf8", flag: "wx" });
});
