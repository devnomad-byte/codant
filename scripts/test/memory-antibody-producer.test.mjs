// DDD19 S5-3c2 NEW: actual Supervisor/ScoutMemory -> Queue/Scheduler -> Pipeline/commit facts.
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
  "packages/core/src/memory/scheduler.ts":
    "79bd7dcad35672a423fb4ed032bc8c0cae3c1e4576006b00157d95a224ac1f25",
  "packages/core/src/bus/command-draft.ts":
    "c800bebbb1146ce4777163303c0577d67d29bc44960489ac2898aa89f6c39eca",
  "packages/core/src/memory/pipeline.ts":
    "a8722793cbef78b5d7ef0e57b210874daae620e51e281ee6d88af8fe98bffdd1",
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
    "be33aadb57a699a77c736dc7d0bb3da61a4c72a1b15628abc651072aeb14f849",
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
  "packages/core/src/memory/antibody-source.ts":
    "119de220aa2da1497651125434c26213130ab92fe27376ea9db451f60da7d039",
  "packages/core/src/ant/session-turn-supervisor.ts":
    "cf426a1cc1a717f942cd9a7009a4b6a6fc314b7313637a6ee5bd24c1559234da",
  "packages/core/src/ant/execution-lease.ts":
    "5e96b641807ea2dcbcfdb79ec562a8c76a526fcbd607cc340c1a05cbe7933814",
  "packages/api/src/scout-memory.ts":
    "27c731cfdeaecc086153ba55ce6d8b484bd9bfa416e6366c9698d6d18e26e6c1",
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
// Caller/type/barrel wiring is source-only; no Scout/Worker/worktree is constructed.
const staticHashes = {
  "packages/api/src/scout.ts": "2a06db458fcf5ee15c7a09699f6039e1cf370557e38ebdeeeb530510e5f1ae61",
  "packages/core/src/ant/session-types.ts":
    "c7f17b2e4644104c756a8c34e3130fad627ade7e010a824da7584b083848a93e",
  "packages/core/src/memory/index.ts":
    "b888304b3df27abe7d88ab67f3886b69bc6ec587e2cb36df72da4cbffe2454f0",
};
const staticSources = new Map();
for (const [relative, expected] of Object.entries(staticHashes)) {
  const raw = readFileSync(new URL(relative, root), "utf8");
  assert.equal(hash(raw), expected, relative);
  staticSources.set(relative, raw);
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
    intervals: new Set(),
    now: Date.parse("2026-10-05T00:00:00.000Z"),
    intervalCreated: 0,
    intervalCleared: 0,
    intervalUnrefs: 0,
    heartbeatFires: 0,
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
              if (
                method === "run" &&
                state.sqlFault?.kind === "antibodyRegister" &&
                sql.trimStart().startsWith("INSERT INTO memory_antibody_tasks")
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
  class MemoryDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [state.now] : args));
    }
    static now() {
      return state.now;
    }
  }
  const context = createContext(
    {
      Date: MemoryDate,
      AbortController,
      AbortSignal,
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
      setInterval: (callback, delay) => {
        assert.equal(typeof callback, "function");
        assert.ok([30_000, 300_000].includes(delay));
        assert.ok(state.intervals.size < 4 && state.intervalCreated < 8);
        const owned = {
          callback,
          delay,
          unref() {
            assert.ok(state.intervals.has(owned));
            state.intervalUnrefs++;
            return owned;
          },
        };
        state.intervals.add(owned);
        state.intervalCreated++;
        return owned;
      },
      clearInterval: (value) => {
        if (value === undefined) return;
        assert.ok(state.intervals.delete(value));
        state.intervalCleared++;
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
    [
      source("packages/core/src/bus/audit-event.ts"),
      { parseAuditEnvelope: () => deny("unused bus audit") },
    ],
    [
      source("packages/core/src/bus/journal.ts"),
      Object.fromEntries(
        ["parseFactBatch", "parseProjectionRow", "projectFacts"].map((name) => [
          name,
          () => deny("unused bus journal " + name),
        ]),
      ),
    ],
    [
      source("packages/core/src/bus/signals.ts"),
      {
        BusError: class {
          constructor() {
            deny("unused bus command");
          }
        },
      },
    ],
    [
      source("packages/core/src/bus/task-store-query.ts"),
      Object.fromEntries(
        ["signalsFromStore", "taskTreeFromStore"].map((name) => [
          name,
          () => deny("unused bus store " + name),
        ]),
      ),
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
    state.intervals.clear();
    state.faults.length = 0;
    for (const handle of [...state.handles]) await handle.close();
    if (database?.isOpen) database.close();
    loader?.modules.clear();
    assert.equal(state.handles.size, 0);
    assert.equal(state.intervals.size, 0);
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
    const schedulerModule = await load("packages/core/src/memory/scheduler.ts");
    const sessionModule = await load("packages/core/src/memory/session-source.ts");
    const engineModule = await load("packages/core/src/memory/commit-engine.ts");
    const antibody = await load("packages/core/src/memory/antibody-source.ts");
    const busModule = await load("packages/core/src/bus/command-draft.ts");
    const modelTypes = await load("packages/core/src/model/types.ts");
    substitutions.set("@codant/core/bus", { BusStorageError: busModule.BusStorageError });
    substitutions.set("@codant/core/memory", {
      MemoryPipeline: pipelineModule.MemoryPipeline,
      MemoryScheduler: schedulerModule.MemoryScheduler,
      MemoryAntibodyBindingError: antibody.MemoryAntibodyBindingError,
      memoryAntibodyWatermark: antibody.memoryAntibodyWatermark,
    });
    const scoutMemoryModule = await load("packages/api/src/scout-memory.ts");
    const supervisorModule = await load("packages/core/src/ant/session-turn-supervisor.ts");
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
      ...schedulerModule,
      ...antibody,
      ...supervisorModule,
      BusStorageError: busModule.BusStorageError,
      error: (message) => new (Object.getPrototypeOf(modelTypes.ConfigError))(message),
      owned(promise) {
        state.tasks.add(promise);
        void promise.then(
          () => state.tasks.delete(promise),
          () => state.tasks.delete(promise),
        );
        return promise;
      },
      emptySessions() {
        const directory = path.join(virtualBase, "sessions");
        state.directories.add(directory);
        if (!state.cells.has(directory)) state.cells.set(directory, cell("directory"));
        return directory;
      },
      antibody(taskId, workspace, failure, candidates = []) {
        const scope = storeModule.projectScope(workspace);
        registerDirectory("projects/" + scope + "/topics");
        for (const directory of state.directories)
          if (!state.cells.has(directory)) state.cells.set(directory, cell("directory"));
        state.files.set(path.join(virtualRoot, "projects", scope, "MEMORY.md"), {
          stage: "indexDoc",
        });
        const identity = {
          kind: "antibody",
          scope,
          key: taskId,
          version: antibody.memoryAntibodyWatermark(failure),
        };
        const batchId = plan.memoryCommitId(identity);
        registerBatch(batchId);
        for (const candidate of candidates) {
          const input = { ...candidate, scope };
          registerCard({
            logicalPath:
              "projects/" +
              scope +
              "/topics/" +
              cardFile.topicSlug(input.title) +
              "-" +
              storeModule.memoryCardId(input).slice(4) +
              ".md",
          });
        }
        return { identity, batchId, scope, workspace, taskId };
      },
      makeQueue() {
        initialize();
        return new jobs.JobQueue(databasePort());
      },
      jobRow(kind, key) {
        return plain(
          database.prepare("SELECT * FROM jobs WHERE kind=? AND job_key=?").get(kind, key) ?? null,
        );
      },
      fireHeartbeat() {
        assert.equal(state.intervals.size, 1);
        assert.ok(++state.heartbeatFires <= 4);
        [...state.intervals][0].callback();
      },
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
          memory(bus, queue, onFatal) {
            return new scoutMemoryModule.ScoutMemory({
              bus,
              memory: store,
              jobQueue: queue,
              modelClient,
              extractModelAlias: bound.alias,
              ...(onFatal ? { onFatal } : {}),
            });
          },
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

// The Bus/Worker port is finite memory only; actual Supervisor and ExecutionLease own its lifecycle.
function busPort(h) {
  const tasks = new Map(),
    events = [];
  let next = 0;
  const add = (id, extra = {}) => {
    assert.ok(tasks.size < 32 && /^[a-z0-9-]+$/u.test(id));
    const task = { id, title: "Actual bounded task " + id, status: "pending", ...extra };
    tasks.set(id, task);
    return task;
  };
  const find = (id) => {
    const task = tasks.get(id);
    if (!task) throw h.error("Original failed task has been reclaimed");
    return task;
  };
  const record = (kind, id, detail) => {
    assert.ok(events.length < 256);
    events.push({ kind, id, detail });
  };
  const bus = {
    tasks,
    events,
    add,
    onEvidence: undefined,
    submit(input) {
      assert.ok(++next <= 8 && typeof input.title === "string");
      const task = add("root-" + next, { title: input.title });
      record("submit", task.id);
      return task;
    },
    claim(id, agentId) {
      const task = find(id);
      assert.equal(task.status, "pending");
      task.status = "claimed";
      task.lease = { agentId, generation: 1 };
      record("claim", id);
      return { generation: 1 };
    },
    assertExecution(id, agentId, generation) {
      const task = find(id);
      assert.equal(task.status, "claimed");
      assert.equal(task.lease?.agentId, agentId);
      assert.equal(task.lease?.generation, generation);
      assert.equal(task.execution?.cancel, undefined);
    },
    renew(id, agentId, generation) {
      this.assertExecution(id, agentId, generation);
      record("renew", id);
    },
    executionSnapshot(id) {
      const task = find(id);
      return { status: task.status, lease: task.lease, execution: task.execution };
    },
    state(id) {
      find(id);
      return { tasks: [...tasks.values()] };
    },
    taskGet(id) {
      record("lookup", id);
      return { task: find(id) };
    },
    appendEvidence(id, text) {
      assert.ok(text.length > 0 && text.length <= 1000);
      find(id);
      record("evidence", id, text);
      this.onEvidence?.(id);
    },
    complete(id, agentId, generation, reply) {
      this.assertExecution(id, agentId, generation);
      find(id).status = "done";
      delete find(id).lease;
      record("complete", id, reply);
    },
    fail(id, agentId, generation, failure) {
      this.assertExecution(id, agentId, generation);
      Object.assign(find(id), { status: "failed", failure });
      delete find(id).lease;
      record("fail", id);
    },
    cancel(id, reason) {
      assert.equal(
        [...tasks.values()].some((task) => task.parentTaskId === id),
        false,
      );
      find(id).status = "cancelled";
      delete find(id).lease;
      record("cancel", id, reason);
    },
    requestCancel(id, reason) {
      find(id).execution = { cancel: reason };
      record("requestCancel", id);
    },
  };
  return bus;
}
async function rejected(operation) {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail("Expected controlled rejection");
}
const workspace = path.join(virtualBase, "antibody-workspace");
const otherWorkspace = path.join(virtualBase, "other-antibody-workspace");
const antibodyKind = "memory-antibody";
const exitKind = "memory-session-exit";
const privatePlanName = (id) => path.join(virtualRoot, "changes", id, "plan.jsonl");
const publicName = path.join(virtualRoot, "memory_changes.jsonl");
const jobKey = (source) =>
  JSON.stringify({
    version: 1,
    taskId: source.taskId,
    workspaceRoot: source.workspace,
    watermark: source.identity.version,
  });
function completed(h, plan) {
  assert.equal(h.source(plan).state, "complete");
  const expected = plan.ops.flatMap((op) => [
    ["file", op.opId],
    ["index", op.opId],
    ["audit", op.opId],
  ]);
  if (plan.report) expected.push(["report", null]);
  expected.push(["complete", null]);
  assert.deepEqual(
    h.receipts(plan).map((fact) => [fact.phase, fact.opId]),
    plain(expected),
  );
  for (const op of plan.ops) {
    assert.equal(h.audits().filter((fact) => fact.changeId === op.opId).length, 1);
    assert.deepEqual(
      h.file(path.join(virtualRoot, op.after.logicalPath)),
      h.memorySnapshotBytes(op.after),
    );
    assert.deepEqual(h.row(op.after.row.id), plain(op.after.row));
    assert.equal(h.fts(op.after.row.id).title, op.after.row.title);
  }
  if (plan.report)
    assert.deepEqual(
      h.file(path.join(virtualRoot, plan.report.name)),
      Buffer.from(plan.report.body),
    );
}

test("DDD19 S5-3c2: actual root producer fences IO binding fatal cancellation and preclaim leaf ownership", async () => {
  const caller = staticSources.get("packages/api/src/scout.ts");
  assert.match(caller, /onMemoryTaskStarted:[\s\S]*?recordAntibodyTask\(taskId, workspaceRoot\)/u);
  const child = caller.slice(
    caller.indexOf("async #runSubtask("),
    caller.indexOf("async #runHunt("),
  );
  assert.ok(child.indexOf("prepareAntibodyTask(") >= 0);
  assert.ok(child.indexOf("prepareAntibodyTask(") < child.indexOf("await prepareWorktree("));
  assert.match(
    staticSources.get("packages/core/src/ant/session-types.ts"),
    /onMemoryTaskStarted\?/u,
  );
  assert.match(
    staticSources.get("packages/core/src/memory/index.ts"),
    /MemoryAntibodyBindingError/u,
  );
  for (const scenario of ["io", "binding", "fatal", "cancel"]) {
    await using(async (h) => {
      const queue = h.makeQueue(),
        bus = busPort(h),
        work = h.pipeline([]);
      const fatal = [],
        memory = work.memory(bus, queue, (error) => fatal.push(error));
      const shutdown = new AbortController();
      const reason =
        scenario === "fatal"
          ? new h.BusStorageError(h.error("Original Bus fatal"))
          : h.error("Original " + scenario + " cause");
      if (scenario === "binding") queue.registerAntibodyTask("root-1", otherWorkspace);
      if (scenario === "io" || scenario === "fatal")
        h.state.sqlFault = { kind: "antibodyRegister", error: reason };
      const entry = {
        scout: { id: "owned-worker" },
        session: { id: "own-session", workspaceRoot: workspace },
        rootTaskIds: new Set(),
      };
      let operations = 0,
        settlements = 0;
      const supervisor = new h.SessionTurnSupervisor(
        {
          bus,
          onMemoryTaskStarted: async (id, root) => {
            assert.equal(bus.tasks.get(id).status, "claimed");
            assert.equal(root, workspace);
            await h.owned(memory.recordAntibodyTask(id, root));
            if (scenario === "cancel") shutdown.abort(reason);
          },
        },
        shutdown.signal,
        (error) => fatal.push(error),
        async (actual) => {
          assert.equal(actual, entry);
          settlements++;
        },
      );
      const pending = h.owned(
        supervisor.run(entry, async (execution) => {
          operations++;
          execution.assertCurrent();
          assert.equal(bus.events.filter((event) => event.kind === "evidence").length, 1);
          return "Finite worker reply";
        }),
      );
      if (scenario === "io") {
        assert.equal(await pending, "Finite worker reply");
        assert.equal(operations, 1);
        assert.equal(bus.tasks.get("root-1").status, "done");
        assert.equal(queue.antibodyWorkspace("root-1"), undefined);
        const retained = await rejected(() => memory.drain());
        assert.ok(contains(retained, reason));
      } else {
        const error = await rejected(() => pending);
        assert.equal(operations, 0);
        assert.equal(settlements, 0);
        assert.equal(bus.events.filter((event) => event.kind === "evidence").length, 0);
        if (scenario === "binding") {
          assert.ok(error instanceof h.MemoryAntibodyBindingError);
          assert.equal(queue.antibodyWorkspace("root-1"), otherWorkspace);
          assert.equal(bus.tasks.get("root-1").status, "failed");
        } else {
          assert.equal(error, reason);
          assert.equal(
            bus.tasks.get("root-1").status,
            scenario === "fatal" ? "claimed" : "cancelled",
          );
          if (scenario === "fatal")
            assert.ok(fatal.length > 0 && fatal.every((error) => error === reason));
          else assert.equal(queue.antibodyWorkspace("root-1"), workspace);
        }
      }
      assert.equal(work.models.calls.length, 0);
      assert.equal(entry.execution, undefined);
      assert.equal(entry.turnController, undefined);
      assert.equal(supervisor.captureTask("root-1"), undefined);
      assert.equal(h.state.intervals.size, 0);
      assert.equal(h.state.intervalCreated, h.state.intervalCleared);
      assert.equal(h.knowledgeActions().length, 0);
    });
  }
  await using(async (h) => {
    const queue = h.makeQueue(),
      bus = busPort(h),
      work = h.pipeline([]);
    const memory = work.memory(bus, queue);
    bus.add("tree-root", { status: "claimed", lease: { agentId: "parent", generation: 1 } });
    const ids = ["leaf", "nonleaf", "foreign", "post-evidence"];
    for (const id of ids) {
      queue.registerAntibodyTask(id, otherWorkspace);
      bus.add(id, { parentTaskId: "tree-root" });
    }
    bus.add("grandchild", { parentTaskId: "nonleaf" });
    bus.tasks.get("foreign").lease = { agentId: "foreign-owner", generation: 4 };
    for (const id of ids) {
      const before = plain(bus.tasks.get(id)),
        count = bus.events.length;
      // This callback is a controlled race port; actual appendEvidence emits no explicit notification.
      bus.onEvidence =
        id === "post-evidence"
          ? (current) => {
              assert.equal(current, id);
              bus.tasks.get(current).execution = { activeAction: { owner: "later-owner" } };
            }
          : undefined;
      assert.equal(await h.owned(memory.prepareAntibodyTask(id, workspace, () => true)), false);
      assert.equal(queue.antibodyWorkspace(id), otherWorkspace);
      const events = bus.events.slice(count);
      assert.equal(
        events.filter((event) => event.kind === "evidence").length,
        id === "foreign" ? 0 : 1,
      );
      assert.equal(events.filter((event) => event.kind === "cancel").length, id === "leaf" ? 1 : 0);
      if (id === "leaf") assert.equal(bus.tasks.get(id).status, "cancelled");
      else if (id === "post-evidence")
        assert.equal(bus.tasks.get(id).execution.activeAction.owner, "later-owner");
      else assert.deepEqual(plain(bus.tasks.get(id)), before);
    }
    assert.equal(bus.tasks.get("grandchild").status, "pending");
    assert.equal(bus.tasks.get("tree-root").status, "claimed");
    assert.equal(bus.events.filter((event) => event.kind === "claim").length, 0);
    assert.equal(work.models.calls.length, 0);
    assert.equal(h.knowledgeActions().length, 0);
    h.state.settings.writeEnabled = false;
    assert.equal(await memory.recordAntibodyTask("disabled", workspace), false);
    assert.equal(queue.antibodyWorkspace("disabled"), undefined);
  });
});

test("DDD19 S5-3c2: actual durable discovery rotates twenty and Scheduler shares single-job ticks fairly", async () => {
  await using(async (h) => {
    const queue = h.makeQueue(),
      bus = busPort(h),
      directory = h.emptySessions();
    const firstWork = h.pipeline([]),
      firstOwner = firstWork.memory(bus, queue);
    const failure = {
      title: "Bound failed source",
      failure: "Actual failed evidence, not a summary.",
    };
    const failed = h.antibody("discovery-21", workspace, failure);
    for (let i = 1; i <= 21; i++) {
      const id = "discovery-" + String(i).padStart(2, "0");
      bus.add(id, { status: i === 21 ? "failed" : "running", ...(i === 21 ? failure : {}) });
      assert.equal(await firstOwner.recordAntibodyTask(id, workspace), true);
    }
    firstOwner.stop(); // Explicit owner replacement, after all accepted registrations settled.
    const rebuiltWork = h.pipeline(["[]"]),
      rebuilt = rebuiltWork.memory(bus, queue);
    assert.equal(queue.listAntibodyTasks().length, 20);
    assert.equal(
      queue.listAntibodyTasks().some((task) => task.taskId === failed.taskId),
      false,
    );
    await h.owned(rebuilt.sweepMemories(directory, false));
    assert.equal(rebuiltWork.models.calls.length, 0);
    assert.equal(h.jobRow(antibodyKind, jobKey(failed)), null);
    assert.equal(queue.listAntibodyTasks()[0].taskId, failed.taskId);
    await h.owned(rebuilt.sweepMemories(directory, false));
    assert.equal(rebuiltWork.models.calls.length, 1);
    const recovered = h.jobRow(antibodyKind, jobKey(failed));
    assert.equal(recovered.status, "done");
    assert.equal(recovered.input_watermark, failed.identity.version);
    assert.equal(recovered.retry_remaining, 3);
    const plan = h.decodeMemoryCommitPlan(h.file(privatePlanName(failed.batchId)).toString("utf8"));
    assert.equal(plan.ops.length, 0);
    completed(h, plan);
    await h.owned(rebuilt.sweepMemories(directory, false));
    assert.equal(rebuiltWork.models.calls.length, 1);
    assert.deepEqual(h.jobRow(antibodyKind, jobKey(failed)), recovered);
    assert.equal(firstWork.models.calls.length, 0);
    const scans = h.database
      .prepare("SELECT task_id, scan_order FROM memory_antibody_tasks ORDER BY task_id")
      .all();
    assert.equal(scans.length, 21);
    assert.ok(scans.every((row) => Number.isSafeInteger(row.scan_order) && row.scan_order > 0));
    // Queue/Scheduler are actual; these three bounded processors replace unrelated catalog/model work.
    const fairFailure = { title: "Fair failed source", failure: "Explicit original failed facts" };
    const fairWatermark = h.memoryAntibodyWatermark(fairFailure);
    queue.registerAntibodyTask("fair-antibody", workspace);
    const order = [];
    let phaseCalls = 0;
    const phaseWatermark = "sha256-v1:" + hash("Owned phase source");
    const scheduler = new h.MemoryScheduler({
      queue,
      store: h.store,
      maxJobsPerTick: 1,
      processor: {
        async listPending(actual) {
          assert.equal(actual, directory);
          return ["fair.jsonl"];
        },
        async runForSession(file, root, control) {
          assert.equal(file, path.join(directory, "exit.jsonl"));
          assert.equal(root, workspace);
          control.assertCurrent();
          order.push("exit");
          control.recordWatermark(phaseWatermark);
        },
        async processOne(name, actual, owner, control) {
          assert.equal(name, "fair.jsonl");
          assert.equal(actual, directory);
          assert.equal(owner, undefined);
          control.assertCurrent();
          order.push("phase");
          if (++phaseCalls === 1) throw h.error("Owned ordinary first attempt failure");
          control.recordWatermark(phaseWatermark);
          return 0;
        },
        async runAntibody(source, control) {
          assert.equal(source.taskId, "fair-antibody");
          assert.equal(source.workspaceRoot, workspace);
          assert.equal(control.expectedWatermark, fairWatermark);
          control.assertCurrent();
          order.push("antibody");
          control.recordWatermark(fairWatermark);
        },
      },
    });
    scheduler.enqueueAntibody({
      version: 1,
      taskId: "fair-antibody",
      workspaceRoot: workspace,
      watermark: fairWatermark,
    });
    scheduler.enqueueExit("exit.jsonl", workspace);
    const fairKey = JSON.stringify({
      version: 1,
      taskId: "fair-antibody",
      workspaceRoot: workspace,
      watermark: fairWatermark,
    });
    assert.equal((await scheduler.tick(directory, false)).done, 1);
    assert.deepEqual(order, ["exit"]);
    assert.equal((await scheduler.tick(directory, false)).failed, 1);
    assert.deepEqual(order, ["exit", "phase"]);
    assert.equal(h.jobRow(h.MEMORY_JOB_KIND, "fair.jsonl").retry_remaining, 2);
    assert.equal((await scheduler.tick(directory, false)).done, 1);
    assert.deepEqual(order, ["exit", "phase", "antibody"]);
    assert.equal((await scheduler.tick(directory, false)).done, 1);
    assert.deepEqual(order, ["exit", "phase", "antibody", "phase"]);
    const phase = h.jobRow(h.MEMORY_JOB_KIND, "fair.jsonl");
    assert.equal(phase.status, "done");
    assert.equal(phase.retry_remaining, 2);
    assert.equal(phase.input_watermark, phaseWatermark);
    assert.equal(h.jobRow(antibodyKind, fairKey).input_watermark, fairWatermark);
    assert.equal(h.jobRow(antibodyKind, fairKey).retry_remaining, 3);
    assert.equal(h.state.intervals.size, 0);
    assert.equal(h.state.intervalCreated, h.state.intervalCleared);
    assert.equal(h.knowledgeActions().length, 0);
  });
});

test("DDD19 S5-3c2: actual antibody full generation commits original facts before reclaimed or deferred sources", async () => {
  const candidate = {
    title: "Failure lesson",
    type: "antibody",
    importance: 7,
    content: "症状：报告写入中断。\n原因：原提交尚未确认。\n解法：恢复同批完整正文和事实。",
  };
  const g1Failure = { title: "Actual failed task", failure: "x".repeat(2200) + "original-tail" };
  const g2Failure = { ...g1Failure, failure: "x".repeat(2200) + "changed-tail" };
  for (const scenario of ["reclaimed", "new-generation"]) {
    await using(async (h) => {
      const queue = h.makeQueue(),
        directory = h.emptySessions();
      const first = h.antibody("actual-failed-task", workspace, g1Failure, [candidate]);
      const second = h.antibody(first.taskId, workspace, g2Failure);
      assert.notEqual(second.identity.version, first.identity.version);
      assert.notEqual(
        h.memoryAntibodyWatermark({ ...g1Failure, title: "Other title" }),
        first.identity.version,
      );
      assert.equal(g1Failure.failure.slice(0, 2000), g2Failure.failure.slice(0, 2000));
      queue.registerAntibodyTask(first.taskId, workspace);
      const original = h.pipeline([JSON.stringify([candidate])]);
      const io = h.error("Owned original report publication EIO");
      io.code = "EIO";
      h.state.onLink = (_from, to) => {
        if (h.state.files.get(to)?.stage === "report") h.state.linkFailure = io;
      };
      const controller = new AbortController();
      const hostControl = {
        signal: controller.signal,
        expectedWatermark: first.identity.version,
        assertCurrent() {
          controller.signal.throwIfAborted();
        },
        recordWatermark() {
          assert.fail("Failed report must not confirm input watermark");
        },
      };
      assert.equal(
        await rejected(() =>
          original.pipeline.runAntibody(
            first.taskId,
            workspace,
            async () => g1Failure,
            hostControl,
          ),
        ),
        io,
      );
      assert.equal(original.models.calls.length, 1);
      assert.equal(
        original.models.calls[0].messages[1].content,
        "失败任务：" + g1Failure.title + "\n失败信息：" + g1Failure.failure.slice(0, 2000),
      );
      const raw = h.file(privatePlanName(first.batchId));
      const plan = h.decodeMemoryCommitPlan(raw.toString("utf8"));
      assert.equal(plan.source.kind, "antibody");
      assert.equal(plan.source.key, first.taskId);
      assert.equal(plan.source.version, first.identity.version);
      assert.deepEqual(
        h.receipts(plan).map((fact) => fact.phase),
        ["file", "index", "audit"],
      );
      assert.equal(h.source(plan).state, "accepted");
      assert.equal(h.audits().length, 1);
      assert.equal(h.file(path.join(virtualRoot, plan.report.name)), undefined);
      const card = h.file(path.join(virtualRoot, plan.ops[0].after.logicalPath)),
        rows = h.tables().cards,
        fts = h.tables().fts,
        audits = h.file(publicName),
        actions = h.knowledgeActions().length;
      h.state.onLink = undefined;
      h.state.linkFailure = undefined;
      await h.store.drain(); // Explicit storage-only action: no completion/report/model retry.
      assert.equal(h.file(path.join(virtualRoot, plan.report.name)), undefined);
      const later = h.pipeline(scenario === "reclaimed" ? [] : ["[]"]);
      const source = scenario === "reclaimed" ? first : second;
      queue.enqueue(antibodyKind, jobKey(source));
      const dispatch = [];
      const scheduler = new h.MemoryScheduler({
        queue,
        store: h.store,
        maxJobsPerTick: 1,
        processor: {
          async listPending(actual) {
            assert.equal(actual, directory);
            return [];
          },
          async processOne() {
            assert.fail("No unrelated session job");
          },
          async runAntibody(actual, control) {
            assert.equal(actual.taskId, first.taskId);
            assert.equal(actual.workspaceRoot, workspace);
            assert.equal(control.expectedWatermark, source.identity.version);
            dispatch.push(control.expectedWatermark);
            assert.ok(dispatch.length <= 2);
            return later.pipeline.runAntibody(
              actual.taskId,
              actual.workspaceRoot,
              async () => (scenario === "reclaimed" ? undefined : g2Failure),
              control,
            );
          },
        },
      });
      const settled = await scheduler.tick(directory, false);
      assert.equal(settled.failed, 0);
      assert.equal(later.models.calls.length, 0);
      completed(h, plan);
      assert.deepEqual(h.file(privatePlanName(first.batchId)), raw);
      assert.deepEqual(h.file(path.join(virtualRoot, plan.ops[0].after.logicalPath)), card);
      assert.deepEqual(h.tables().cards, rows);
      assert.deepEqual(h.tables().fts, fts);
      assert.deepEqual(h.file(publicName), audits);
      assert.equal(h.knowledgeActions().length, actions);
      assert.equal(h.processed(first.taskId), null);
      let job = h.jobRow(antibodyKind, jobKey(source));
      if (scenario === "reclaimed") {
        assert.equal(settled.done, 1);
        assert.equal(job.status, "done");
        assert.equal(job.input_watermark, first.identity.version);
      } else {
        assert.equal(settled.done, 0);
        assert.equal(job.status, "pending");
        assert.equal(job.input_watermark, null);
        assert.equal(job.retry_remaining, 3);
        assert.equal(job.ownership_token, null);
        assert.equal(job.lease_until, null);
        assert.equal(h.file(privatePlanName(second.batchId)), undefined);
        assert.equal(h.source({ batchId: second.batchId }), null);
        h.state.now++;
        const next = await scheduler.tick(directory, false);
        assert.equal(next.done, 1);
        assert.equal(next.failed, 0);
        assert.equal(later.models.calls.length, 1);
        job = h.jobRow(antibodyKind, jobKey(source));
        assert.equal(job.status, "done");
        assert.equal(job.input_watermark, second.identity.version);
        assert.equal(job.retry_remaining, 3);
        const empty = h.decodeMemoryCommitPlan(
          h.file(privatePlanName(second.batchId)).toString("utf8"),
        );
        assert.equal(empty.ops.length, 0);
        assert.equal(empty.report, null);
        assert.equal(empty.source.version, second.identity.version);
        completed(h, empty);
        assert.deepEqual(h.file(privatePlanName(first.batchId)), raw);
        assert.deepEqual(h.file(publicName), audits);
        assert.equal(h.knowledgeActions().length, actions);
      }
      assert.equal(original.models.calls.length, 1);
      assert.equal(h.state.intervals.size, 0);
      assert.equal(h.state.intervalCreated, h.state.intervalCleared);
      h.store.close();
    });
  }
});
