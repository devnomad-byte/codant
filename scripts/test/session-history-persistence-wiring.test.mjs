// DDD19 S2b NEW: author/root FULL same-SHA gates precede FIRST. No old test is imported.
// Actual append/load/reference/Persistence/writer/schema run on owned Map bytes only.
// SessionManager/Compaction wiring is static; their models, tools and shutdown are not executed.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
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
const core = new URL("../../packages/core/src/", import.meta.url);
const productHashes = {
  "ant/history-manager": "870d9618daa93ee12f924065a7f8ce20ddafc5dafab158e01ff27197887ca134",
  "ant/session-history-persistence":
    "976737b2578637ca64a8fb90ec4192c69ab6e69da70dae623756228749a92f3d",
  "ant/session-history-writer": "266dafbc5a5382b3b0a7dd696e5a5892bf16cab1dc8b18a5db35419c19a0e389",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "81b014d0e178ec606d55caeb421402298f19e90491a7179b4b9406b6029f8f54",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
};
const code = new Map();
for (const [name, expected] of Object.entries(productHashes)) {
  const url = new URL(`${name}.ts`, core),
    raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, name);
  const compiled = ts.transpileModule(raw, {
    fileName: url.pathname,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal(
    compiled.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error).length ??
      0,
    0,
  );
  code.set(url.href, compiled.outputText);
}
const staticHashes = {
  "ant/session": "c1a2f646a701ec12bf71c7fa988ba2443251242080258a292cb98f65c43ca70c",
  "ant/session-types": "6507bf3cdb23970e1b2fb77d8e5102b4622ba901c6f879564c2d37858fbe3126",
  "ant/session-compaction": "f29fbe9d17a94feba43442d8d569223fed4ac3d115df74b93c6b8fefe783ace0",
};
const staticSources = new Map();
for (const [name, expected] of Object.entries(staticHashes)) {
  const raw = readFileSync(new URL(`${name}.ts`, core), "utf8");
  assert.equal(hash(raw), expected, name);
  staticSources.set(name, raw); // Never compiled, linked or evaluated.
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
const dir = path.resolve("/.codant-virtual-ddd19-persistence");
const workspaceRoot = path.resolve("/.codant-virtual-ddd19-workspace");
const sessionId = "owned-session";
const rawPath = path.join(dir, `${sessionId}.jsonl`);
const writesDir = path.join(dir, ".writes");
const metadataDir = path.join(writesDir, sessionId);
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function closed(saved = []) {
  const state = {
    files: new Map(),
    directories: new Set([dir]),
    allowed: new Set([rawPath]),
    handles: new Set(),
    events: [],
    faults: [],
    inode: 9_007_199_254_740_993n,
    clock: 1_000_000n,
    now: 21,
    uuids: 0,
    outside: 0,
    danger: 0,
    modelLoads: 0,
    onAppend: undefined,
  };
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD19 S2b owned memory fixture");
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const put = (name, bytes, extra = {}) => {
    if (name !== rawPath) {
      assert.equal(path.dirname(name), metadataDir);
      assert.match(path.basename(name), /^[0-9a-f-]{36}\.(?:json|done)$/);
      const batchId = path.basename(name).slice(0, -5);
      for (const suffix of ["json", "done"])
        state.allowed.add(path.join(metadataDir, `${batchId}.${suffix}`));
      state.directories.add(writesDir);
      state.directories.add(metadataDir);
    }
    assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
    const old = state.files.get(name),
      stamp = ++state.clock;
    state.files.set(name, {
      bytes: Buffer.from(bytes),
      dev: 18_014_398_509_481_985n,
      ino: old?.ino ?? ++state.inode,
      mtimeNs: stamp,
      ctimeNs: stamp,
      ...extra,
    });
  };
  for (const { name, bytes, ...fields } of saved) put(name, bytes, fields);
  const info = (cell, bigint, directory = false) => ({
    dev: bigint ? (cell?.dev ?? 1n) : Number(cell?.dev ?? 1n),
    ino: bigint ? (cell?.ino ?? 2n) : Number(cell?.ino ?? 2n),
    size: bigint ? BigInt(cell?.bytes.length ?? 0) : (cell?.bytes.length ?? 0),
    mtimeNs: cell?.mtimeNs ?? 1n,
    ctimeNs: cell?.ctimeNs ?? 1n,
    isFile: () => !directory,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  });
  const fault = (which, op, options = {}) => {
    const error = new Error(`Owned ${which} ${op} failure`);
    state.faults.push({ which, op, remaining: 1, skip: 0, ...options, error });
    return error;
  };
  const hit = (which, op) => {
    const rule = state.faults.find(
      (item) => item.which === which && item.op === op && item.remaining,
    );
    if (!rule) return undefined;
    if (rule.skip) {
      rule.skip--;
      return undefined;
    }
    rule.remaining--;
    return rule;
  };
  const memoryFS = {
    mkdir: async (name, options) => {
      if (![dir, writesDir, metadataDir].includes(name) || options?.recursive !== true)
        return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      if (![dir, writesDir, metadataDir].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if ([dir, writesDir, metadataDir].includes(name)) throw missing();
      if (!state.allowed.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    readdir: async (name) => {
      if (![writesDir, metadataDir].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      if (name === writesDir) return state.directories.has(metadataDir) ? [sessionId] : [];
      return [...state.files.keys()]
        .filter((name) => path.dirname(name) === metadataDir)
        .map((name) => path.basename(name));
    },
    open: async (name, flags, mode) => {
      if (!state.allowed.has(name)) return outside();
      assert.equal(mode, 0o600);
      assert.ok(flags === "r" || flags === "wx+" || flags === "ax+" || flags === existingAppend);
      const which = name === rawPath ? "raw" : name.endsWith(".done") ? "done" : "intent";
      state.events.push({ op: "open", name, which, flags });
      const opening = hit(which, "open");
      if (opening) throw opening.error; // No FD or owned cell is allocated on a failed open.
      let cell = state.files.get(name);
      if (flags === "wx+" || flags === "ax+") {
        assert.equal(flags === "ax+", name === rawPath);
        if (cell) throw Object.assign(new Error("Owned entry exists"), { code: "EEXIST" });
        put(name, "");
        cell = state.files.get(name);
      } else if (!cell) throw missing();
      let ended = false;
      const live = () => {
        if (ended) return outside();
      };
      const handle = {
        stat: async (options) => {
          live();
          return info(cell, options?.bigint);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.ok(
            Buffer.isBuffer(buffer) &&
              Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 64 * 1024 &&
              Number.isSafeInteger(position) &&
              position >= 0,
          );
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          const count = Math.max(0, Math.min(length, cell.bytes.length - position));
          cell.bytes.copy(buffer, offset, position, position + count);
          state.events.push({ op: "read", which, position, length, count });
          return { bytesRead: count, buffer };
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          state.onAppend?.(which);
          const rule = hit(which, "append"),
            count = rule ? (rule.partial ?? 0) : bytes.length;
          assert.ok(count >= 0 && count <= bytes.length && cell.bytes.length + count <= 512 * 1024);
          if (count) {
            cell.bytes = Buffer.concat([cell.bytes, bytes.subarray(0, count)]);
            cell.mtimeNs = cell.ctimeNs = ++state.clock;
          }
          state.events.push({ op: "append", which, count });
          if (rule) throw rule.error;
        },
        sync: async () => {
          live();
          state.events.push({ op: "sync", which });
          const rule = hit(which, "sync");
          if (rule) throw rule.error;
        },
        close: async () => {
          if (ended) return;
          state.events.push({ op: "close", which });
          const rule = hit(which, "close");
          if (rule) throw rule.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      state.handles.add(handle);
      return handle;
    },
    rename: danger,
    writeFile: danger,
    rm: danger,
    unlink: danger,
    truncate: danger,
  };
  class MemoryDate extends Date {
    static now() {
      assert.ok(state.now < 200);
      return state.now++;
    }
  }
  const context = createContext(
    {
      URL,
      TextDecoder,
      Date: MemoryDate,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.alloc(size);
        },
      }),
      process: new Proxy({}, { get: outside }),
      fetch: outside,
      setTimeout: outside,
      clearTimeout: outside,
      setInterval: outside,
      clearInterval: outside,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    [
      "node:fs",
      { constants: Object.freeze({ O_RDWR: constants.O_RDWR, O_APPEND: constants.O_APPEND }) },
    ],
    ["node:fs/promises", memoryFS],
    ["node:path", { join: path.join, resolve: path.resolve, isAbsolute: path.isAbsolute }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(state.uuids < 32);
          const id = `00000000-0000-4000-8000-${(++state.uuids).toString(16).padStart(12, "0")}`;
          for (const suffix of ["json", "done"])
            state.allowed.add(path.join(metadataDir, `${id}.${suffix}`));
          return id;
        },
      },
    ],
    [
      new URL("ant/session-history.ts", core).href,
      {
        readSavedSessionFile: async (requestedDir, id) => {
          if (requestedDir !== dir || id !== sessionId) return outside();
          const cell = state.files.get(rawPath);
          if (!cell) throw missing();
          state.modelLoads++;
          return cell.bytes.toString("utf8"); // Narrow same-Map bytes; catalog/raw-reader are not exercised.
        },
      },
    ],
    [new URL("ant/model-view.ts", core).href, { readModelView: outside }],
  ]);
  const modules = new Map();
  for (const [identifier, exports] of replacements)
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context, identifier },
      ),
    );
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    const source = code.get(identifier) ?? zodCode.get(identifier);
    if (source === undefined) return outside();
    const value = new SourceTextModule(source, {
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
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      const resolved = new URL(specifier, parent.identifier).href;
      const identifier = parent.identifier.startsWith(zodRoot)
        ? resolved
        : resolved.replace(/\.js$/, ".ts");
      if (code.has(identifier) || zodCode.has(identifier) || replacements.has(identifier))
        return module(identifier);
    }
    return outside();
  };
  const history = module(new URL("ant/history-manager.ts", core).href);
  await history.link(link);
  await history.evaluate();
  const persistenceModule = module(new URL("ant/session-history-persistence.ts", core).href);
  await persistenceModule.link(link);
  await persistenceModule.evaluate();
  const Persistence = persistenceModule.namespace.SessionHistoryPersistence,
    persistence = new Persistence(),
    writer = persistence.writer(dir, sessionId);
  const ConfigError = modules.get(new URL("model/types.ts", core).href).namespace.ConfigError;
  const nativeSearchSchema = modules.get(new URL("context/native-search-schema.ts", core).href)
    .namespace.nativeSearchSchema;
  const h = history.namespace;
  return {
    state,
    persistence,
    Persistence,
    writer,
    ConfigError,
    nativeSearchSchema,
    put,
    fault,
    envelope: h.envelope,
    envelopesOf: h.envelopesOf,
    entry(items) {
      const entry = {
        session: { id: sessionId, workspaceRoot, history: items.map((item) => item.message) },
        historyWriter: writer,
        persistedMessages: 0,
        persistedContext: false,
        execution: { assertCurrent() {} }, // No lease or execution rights are manufactured.
      };
      assert.equal(persistence.writer(dir, sessionId, entry), writer);
      return entry;
    },
    append: (entry, signal) => h.appendSessionHistory(dir, sessionId, entry, signal),
    load: () => h.loadModelHistory(dir, sessionId),
    reference: (reference) => h.appendModelViewReference(dir, sessionId, reference, writer),
    raw: () => state.files.get(rawPath)?.bytes,
    rows: () =>
      (state.files.get(rawPath)?.bytes.toString("utf8") ?? "")
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse),
    snapshot: () =>
      [...state.files].map(([name, cell]) => ({ name, ...cell, bytes: Buffer.from(cell.bytes) })),
    intents: () =>
      [...state.files]
        .filter(([name]) => name.endsWith(".json"))
        .map(([name, cell]) => ({ name, value: JSON.parse(cell.bytes.toString("utf8")) })),
    async close() {
      state.faults = [];
      state.onAppend = undefined;
      for (const handle of [...state.handles]) await handle.close(); // Own FD objects only; no recover/drain/delete.
      assert.equal(state.handles.size, 0);
      assert.equal(state.outside, 0);
      assert.equal(state.danger, 0);
    },
  };
}
async function using(operation, saved) {
  const h = await closed(saved);
  try {
    await operation(h);
  } finally {
    await h.close();
  }
}
const written = (h, which = "raw") =>
  h.state.events
    .filter((event) => event.op === "append" && event.which === which)
    .reduce((sum, event) => sum + event.count, 0);
const alive = () => new AbortController().signal;
const native = () => ({
  version: 1,
  wire: "anthropic-messages",
  source: {
    provider: "fixture",
    endpoint: "https://a.example/v1/messages",
    model: "fixture-model",
  },
  blocks: [
    {
      type: "server_tool_use",
      id: "search-real",
      name: "web_search",
      input: { query: "甲" },
      opaque: { encrypted: "kept", nullable: null },
    },
  ],
  replayable: false,
  stopReason: "pause_turn",
  tools: [{ type: "web_search_20250305", name: "web_search" }],
  usage: { inputTokens: 0, outputTokens: 8 },
});

test("DDD19 S2b: real frozen host context and IDs restore search/tool facts", async () =>
  using(async (h) => {
    const legacy = JSON.stringify({ ts: 3, role: "user", content: "Old no-ID record" });
    h.put(rawPath, legacy);
    const items = [
      h.envelope(
        { role: "system", content: "Internal retained placeholder" },
        "retained-injection",
      ),
      h.envelope({ role: "user", content: "你好🙂" }, "user"),
      h.envelope(
        {
          role: "assistant",
          content: "Obtained answer",
          toolCalls: [{ callId: "client-real", name: "data_only", arguments: '{"value":1}' }],
          searchCalls: [
            {
              callId: "search-real",
              wire: "anthropic-messages",
              status: "in_progress",
              action: { type: "search", query: "甲" },
              error: "搜索尚未完成或待执行",
            },
          ],
          nativeSearch: native(),
        },
        "assistant",
      ),
      h.envelope(
        {
          role: "tool",
          toolCallId: "client-real",
          name: "data_only",
          content: "Obtained data; never execute",
        },
        "tool",
      ),
    ];
    const original = plain(items),
      entry = h.entry(items);
    let accepted;
    h.state.onAppend = (which) => {
      if (which !== "intent") return;
      h.state.onAppend = undefined;
      accepted = { ...entry.pendingHistory };
    };
    await h.append(entry, alive());
    assert.equal(accepted.end, items.length);
    assert.equal(accepted.context, true);
    assert.equal(h.intents().length, 1);
    assert.equal(h.intents()[0].value.payload, "\n" + accepted.payload);
    assert.equal(h.raw().toString("utf8"), legacy + "\n" + accepted.payload);
    assert.equal(entry.persistedMessages, items.length);
    assert.equal(entry.persistedContext, true);
    assert.equal(entry.pendingHistory, undefined);
    const rows = h.rows();
    assert.deepEqual(rows[0], { ts: 3, role: "user", content: "Old no-ID record" });
    assert.equal(rows[1].name, "codant_session_context");
    assert.equal(rows[1].workspaceRoot, workspaceRoot);
    for (let i = 1; i < items.length; i++) {
      assert.equal(rows[i + 1].recordId, items[i].id);
      assert.equal(rows[i + 1].ts, items[i].createdAt);
    }
    assert.deepEqual(rows[3].nativeSearch, native());
    assert.deepEqual(plain(items), original);
    const loaded = await h.load();
    assert.equal(loaded.persistentView, false);
    assert.equal(loaded.items.length, 4);
    assert.match(loaded.items[0].id, /^[0-9a-f-]{36}$/);
    assert.equal(loaded.items[0].createdAt, 3);
    for (let i = 1; i < items.length; i++) {
      assert.equal(loaded.items[i].id, items[i].id);
      assert.equal(loaded.items[i].createdAt, items[i].createdAt);
      assert.deepEqual(plain(loaded.items[i].message), original[i].message);
    }
    assert.deepEqual(
      plain(h.envelopesOf(loaded.items.map((item) => item.message))),
      plain(loaded.items),
    );
    const first = h.raw().toString("utf8");
    const tail = h.envelope({ role: "assistant", content: "New ordinary tail" }, "assistant");
    entry.session.history.push(tail.message);
    await h.append(entry, alive());
    assert.equal(entry.persistedMessages, 5);
    assert.equal(h.intents().length, 2);
    assert.ok(h.raw().toString("utf8").startsWith(first));
    assert.equal(h.rows().filter((row) => row.name === "codant_session_context").length, 1);
    assert.equal(h.rows().at(-1).recordId, tail.id);
    const saved = h.snapshot();
    await h.append(entry, alive());
    assert.deepEqual(h.snapshot(), saved);
  }));

test("DDD19 S2b: accepted failed batch precedes a new invalid tail without duplicate bytes", async () => {
  for (const mode of ["partial", "close"])
    for (const invalid of ["repair", "native"])
      await using(async (h) => {
        const item = h.envelope({ role: "user", content: "Already obtained 你好🙂" }, "user"),
          entry = h.entry([item]);
        const failure =
          mode === "partial"
            ? h.fault("raw", "append", { partial: 13 })
            : h.fault("raw", "close", { skip: 1 });
        await assert.rejects(h.append(entry, alive()), (error) => contains(error, failure));
        const pending = entry.pendingHistory,
          frozen = pending.payload;
        assert.equal(pending.end, 1);
        assert.equal(pending.context, true);
        assert.equal(entry.persistedMessages, 0);
        assert.equal(entry.persistedContext, false);
        item.message.content = "Caller changed after acceptance";
        const bad =
          invalid === "repair"
            ? h.envelope(
                {
                  role: "tool",
                  toolCallId: "not-executed",
                  name: "data_only",
                  content: "Model-only repair",
                },
                "model-repair",
              )
            : h.envelope(
                {
                  role: "assistant",
                  content: "Not accepted",
                  nativeSearch: { ...native(), version: 2 },
                },
                "assistant",
              );
        entry.session.history.push(bad.message);
        await assert.rejects(h.append(entry, alive()), (error) =>
          invalid === "repair"
            ? error instanceof h.ConfigError && /配对占位/.test(error.message)
            : Array.isArray(error.issues) &&
              error.issues.some((issue) => issue.path.includes("version")),
        );
        assert.equal(entry.persistedMessages, 1);
        assert.equal(entry.persistedContext, true);
        assert.equal(entry.pendingHistory, undefined);
        assert.equal(h.raw().toString("utf8"), frozen);
        assert.equal(written(h), Buffer.byteLength(frozen));
        assert.equal(h.intents().length, 1);
        assert.equal(h.rows().at(-1).recordId, item.id);
        assert.equal(
          h.rows().some((row) => row.recordId === bad.id),
          false,
        );
        assert.equal(h.state.handles.size, 0);
        const good = h.envelope(
          { role: "assistant", content: "Authorized later tail" },
          "assistant",
        );
        entry.session.history[1] = good.message;
        await h.append(entry, alive());
        assert.equal(entry.persistedMessages, 2);
        assert.equal(h.rows().filter((row) => row.recordId === item.id).length, 1);
        assert.equal(h.rows().filter((row) => row.recordId === good.id).length, 1);
        assert.equal(h.rows().filter((row) => row.name === "codant_session_context").length, 1);
      });
});

test("DDD19 S2b: pre-abort accepts nothing and post-accept abort confirms only its frozen end", async () => {
  await using(async (h) => {
    const controller = new AbortController();
    controller.abort(new Error("Owned pre-abort"));
    const entry = h.entry([h.envelope({ role: "user", content: "Not accepted" }, "user")]);
    await h.append(entry, controller.signal);
    assert.equal(entry.persistedMessages, 0);
    assert.equal(entry.persistedContext, false);
    assert.equal(entry.pendingHistory, undefined);
    assert.equal(h.state.events.length, 0);
    assert.equal(h.state.files.size, 0);
  });
  await using(async (h) => {
    const controller = new AbortController(),
      entry = h.entry([h.envelope({ role: "user", content: "Accepted facts" }, "user")]);
    let pending;
    h.state.onAppend = (which) => {
      if (which !== "intent") return;
      h.state.onAppend = undefined;
      pending = { ...entry.pendingHistory };
      entry.session.history.push({ role: "assistant", content: "Unaccepted later tail" });
      controller.abort(new Error("Owned post-accept abort"));
    };
    await h.append(entry, controller.signal);
    assert.equal(pending.end, 1);
    assert.equal(entry.session.history.length, 2);
    assert.equal(entry.persistedMessages, 1);
    assert.equal(entry.persistedContext, true);
    assert.equal(entry.pendingHistory, undefined);
    assert.equal(h.raw().toString("utf8"), pending.payload);
    assert.equal(h.intents().length, 1);
    assert.equal(
      h.rows().some((row) => row.content === "Unaccepted later tail"),
      false,
    );
    assert.equal(h.state.handles.size, 0);
  });
});

test("DDD19 S2b: actual default discovery repairs pending receipts and refuses a lost original", async () => {
  for (const stage of ["raw", "done"])
    await using(async (h) => {
      const item = h.envelope({ role: "user", content: "Cold restore 你好🙂" }, "user"),
        entry = h.entry([item]);
      const failure = h.fault(stage, "append", { partial: stage === "raw" ? 13 : 7 });
      await assert.rejects(h.append(entry, alive()), (error) => contains(error, failure));
      const expected = entry.pendingHistory.payload,
        cold = new h.Persistence();
      await cold.recoverPending(dir, alive());
      assert.equal(h.raw().toString("utf8"), expected);
      assert.equal(written(h), Buffer.byteLength(expected));
      const loaded = await h.load();
      assert.equal(loaded.items.length, 1);
      assert.equal(loaded.items[0].id, item.id);
      assert.equal(loaded.items[0].createdAt, item.createdAt);
      assert.equal(loaded.items[0].message.content, item.message.content);
      assert.equal(entry.persistedMessages, 0); // New owner storage recovery does not fabricate the old entry cursor.
      assert.equal(h.state.handles.size, 0);
      assert.equal((await cold.drain()).length, 0);
    });
  for (const confirmed of [false, true])
    await using(async (h) => {
      const entry = h.entry([h.envelope({ role: "user", content: "Accepted source" }, "user")]);
      if (confirmed) await h.append(entry, alive());
      else {
        const failure = h.fault("raw", "append", { partial: 13 });
        await assert.rejects(h.append(entry, alive()), (error) => contains(error, failure));
      }
      const saved = h.snapshot().filter((cell) => cell.name !== rawPath);
      await using(async (lost) => {
        const before = lost.snapshot();
        await assert.rejects(
          lost.persistence.recoverPending(dir, alive()),
          (error) =>
            error instanceof lost.ConfigError &&
            (error.cause?.code === "ENOENT" || error.cause?.cause?.code === "ENOENT"),
        );
        assert.deepEqual(lost.snapshot(), before);
        assert.equal(lost.raw(), undefined);
        assert.equal(
          lost.state.events.some((event) => event.flags === "ax+"),
          false,
        );
        assert.equal(lost.state.modelLoads, 0);
      }, saved); // Owned metadata-only initial volume; no entry is deleted.
    });
  await using(async (h) => {
    await h.append(
      h.entry([h.envelope({ role: "user", content: "Complete probe" }, "user")]),
      alive(),
    );
    const cold = new h.Persistence(),
      before = h.state.events.length;
    await cold.recoverPending(dir, alive());
    assert.equal(
      h.state.events.slice(before).filter((event) => event.op === "read" && event.which === "raw")
        .length,
      0,
    );
    const after = h.state.events.length;
    assert.equal((await cold.drain()).length, 0);
    assert.equal(h.state.events.length, after); // Read-only false probe was released from the controller Map.
    await h.persistence.recoverPending(dir, alive());
    assert.equal(h.persistence.writer(dir, sessionId), h.writer); // An existing owner stays owned.
  });
});

test("DDD19 S2b: owner release retries close, retains accepted bytes and shares reference appends", async () => {
  await using(async (h) => {
    await h.append(
      h.entry([h.envelope({ role: "user", content: "Owned source" }, "user")]),
      alive(),
    );
    const cold = new h.Persistence(),
      first = h.fault("done", "read"),
      closing = h.fault("done", "close", { remaining: 3 }),
      saved = h.snapshot(),
      count = written(h);
    await assert.rejects(
      cold.recoverPending(dir, alive()),
      (error) => contains(error, first) && contains(error, closing),
    );
    const retained = cold.writer(dir, sessionId);
    assert.equal(h.state.handles.size, 1);
    await assert.rejects(cold.release(sessionId), (error) => contains(error, closing));
    assert.equal(cold.writer(dir, sessionId), retained);
    assert.equal(h.state.handles.size, 1);
    const failures = await cold.drain();
    assert.equal(failures.length, 1);
    assert.ok(contains(failures[0], closing));
    assert.equal(cold.writer(dir, sessionId), retained);
    assert.equal(h.state.handles.size, 1);
    assert.equal((await cold.drain()).length, 0);
    assert.notEqual(cold.writer(dir, sessionId), retained);
    assert.equal(h.state.handles.size, 0);
    assert.deepEqual(h.snapshot(), saved);
    assert.equal(written(h), count);
  });
  await using(async (h) => {
    const entry = h.entry([h.envelope({ role: "user", content: "Accepted before stop" }, "user")]),
      controller = new AbortController();
    const failure = h.fault("raw", "append", { partial: 13 });
    await assert.rejects(h.append(entry, controller.signal), (error) => contains(error, failure));
    const accepted = entry.pendingHistory.payload;
    controller.abort(new Error("Owned execution has stopped"));
    assert.equal(h.persistence.writer(dir, sessionId), h.writer);
    assert.equal((await h.persistence.drain()).length, 0);
    assert.equal(h.raw().toString("utf8"), accepted);
    assert.equal(written(h), Buffer.byteLength(accepted));
    assert.equal(entry.persistedMessages, 1);
    assert.equal(entry.persistedContext, true);
    assert.equal(entry.pendingHistory, undefined);
    assert.notEqual(h.persistence.writer(dir, sessionId), h.writer);
  });
  for (const method of ["release", "drain"]) {
    await using(async (h) => {
      const old = JSON.stringify({ ts: 3, role: "user", content: "Old source" }) + "\n";
      h.put(rawPath, old);
      const entry = h.entry([
          h.envelope({ role: "user", content: "Frozen before writer acceptance" }, "user"),
        ]),
        caller = new Map([[sessionId, entry]]),
        uuidBaseline = h.state.uuids,
        opening = h.fault("raw", "open", { remaining: 2 });
      await assert.rejects(h.append(entry, alive()), (error) => contains(error, opening));
      const pending = entry.pendingHistory;
      assert.equal(pending.end, 1);
      assert.equal(pending.context, true);
      assert.equal(h.state.uuids, uuidBaseline); // Envelope ID exists; writer allocated no batch ID.
      assert.equal(h.intents().length, 0);
      entry.session.history.push({
        role: "assistant",
        content: "Unaccepted tail",
        nativeSearch: { version: 2 },
      });
      caller.clear(); // Only the caller's memory Map; Persistence must retain the bound entry.
      assert.equal(caller.size, 0);
      if (method === "release")
        await assert.rejects(h.persistence.release(sessionId), (error) => contains(error, opening));
      else {
        const failures = await h.persistence.drain();
        assert.equal(failures.length, 1);
        assert.ok(contains(failures[0], opening));
      }
      assert.equal(h.persistence.writer(dir, sessionId), h.writer);
      assert.equal(entry.pendingHistory, pending);
      assert.equal(entry.persistedMessages, 0);
      assert.equal(entry.persistedContext, false);
      assert.equal(h.raw().toString("utf8"), old);
      if (method === "release") await h.persistence.release(sessionId);
      else assert.equal((await h.persistence.drain()).length, 0);
      assert.equal(entry.persistedMessages, pending.end);
      assert.equal(entry.persistedContext, true);
      assert.equal(entry.pendingHistory, undefined);
      assert.equal(h.raw().toString("utf8"), old + pending.payload);
      assert.equal(written(h), Buffer.byteLength(pending.payload));
      assert.equal(h.intents().length, 1);
      assert.equal(
        h.rows().some((row) => row.content === "Unaccepted tail"),
        false,
      );
      const saved = h.snapshot();
      assert.equal((await h.persistence.drain()).length, 0);
      assert.deepEqual(h.snapshot(), saved);
      assert.notEqual(h.persistence.writer(dir, sessionId), h.writer);
    });
  }
  await using(async (h) => {
    h.put(rawPath, JSON.stringify({ ts: 3, role: "user", content: "Old source" }) + "\n");
    const entry = h.entry([
        h.envelope({ role: "user", content: "Confirm before closeout" }, "user"),
      ]),
      opening = h.fault("raw", "open");
    await assert.rejects(h.append(entry, alive()), (error) => contains(error, opening));
    const pending = entry.pendingHistory;
    entry.session.history.push({ role: "assistant", content: "Later unaccepted tail" });
    let closeout;
    h.state.onAppend = (which) => {
      if (which !== "done") return;
      h.state.onAppend = undefined;
      closeout = h.fault("raw", "open"); // append confirmation succeeds; the subsequent real drain fails.
    };
    const failures = await h.persistence.drain();
    assert.equal(failures.length, 1);
    assert.ok(contains(failures[0], closeout));
    assert.equal(entry.persistedMessages, pending.end);
    assert.equal(entry.persistedContext, true);
    assert.equal(entry.pendingHistory, undefined);
    assert.equal(h.persistence.writer(dir, sessionId), h.writer);
    assert.equal(h.intents().length, 1);
    assert.equal(written(h), Buffer.byteLength(pending.payload));
    const saved = h.snapshot();
    assert.equal((await h.persistence.drain()).length, 0);
    assert.deepEqual(h.snapshot(), saved);
    assert.equal(entry.persistedMessages, 1);
    assert.equal(
      h.rows().some((row) => row.content === "Later unaccepted tail"),
      false,
    );
    assert.notEqual(h.persistence.writer(dir, sessionId), h.writer);
  });
  await using(async (h) => {
    const entry = h.entry([h.envelope({ role: "user", content: "Binding only" }, "user")]),
      uuidBaseline = h.state.uuids;
    assert.equal(h.persistence.writer(dir, sessionId, entry), h.writer);
    assert.throws(() => h.persistence.writer(dir, "another-session", entry), h.ConfigError);
    assert.throws(() => h.persistence.writer(dir, sessionId, { ...entry }), h.ConfigError);
    for (const [cursor, end] of [
      [0, NaN],
      [0, -1],
      [0, 2],
      [1, 0],
    ]) {
      entry.persistedMessages = cursor;
      entry.pendingHistory = { end, context: true, payload: "{}\n" };
      const pending = entry.pendingHistory;
      await assert.rejects(h.persistence.release(sessionId), h.ConfigError);
      assert.equal(entry.pendingHistory, pending);
      assert.equal(entry.persistedMessages, cursor);
      assert.equal(h.persistence.writer(dir, sessionId), h.writer);
    }
    assert.equal(h.state.events.length, 0);
    assert.equal(h.state.files.size, 0);
    assert.equal(h.state.uuids, uuidBaseline);
  });
  await using(async (h) => {
    const entry = h.entry([h.envelope({ role: "user", content: "Before reference" }, "user")]);
    await h.append(entry, alive());
    const first = h.raw().toString("utf8"),
      reference = {
        version: 1,
        sessionId,
        file: `${sessionId}.00000000-0000-4000-8000-000000000001.json`,
        hashAlgorithm: "sha256-utf8-v1",
        hash: "a".repeat(64),
        bytes: 100,
      };
    await h.reference(reference); // Storage only; no derived view file is manufactured or adopted.
    const row = h.rows().at(-1),
      afterReference = h.raw().toString("utf8");
    assert.equal(row.name, "codant_model_view");
    for (const [key, value] of Object.entries(reference)) assert.equal(row[key], value);
    assert.ok(afterReference.startsWith(first));
    entry.session.history.push(
      h.envelope({ role: "assistant", content: "After reference" }, "assistant").message,
    );
    await h.append(entry, alive());
    assert.ok(h.raw().toString("utf8").startsWith(afterReference));
    assert.equal(h.intents().length, 3);
    assert.equal(h.rows().at(-1).content, "After reference");
    assert.equal(entry.persistedMessages, 2);
    assert.equal(h.state.modelLoads, 0); // Reference adoption remains the next DDD19 slice.
  });
  // Static production order only; no SessionManager/Compaction constructor or product dependency runs.
  const session = staticSources.get("ant/session"),
    resume = session.slice(session.indexOf("async #resume("), session.indexOf("async #restore(")),
    drain = session.slice(session.indexOf("  drain():"), session.indexOf("  start(")),
    stop = session.slice(session.indexOf("  stop():"), session.indexOf("  async #enqueue"));
  assert.ok(
    resume.indexOf(".recover();") >= 0 &&
      resume.indexOf(".recover();") < resume.indexOf("findSavedSessionFile("),
  );
  assert.ok(
    resume.indexOf(".recoverPending(") >= 0 &&
      resume.indexOf(".recoverPending(") < resume.indexOf("latestSavedSessionFile("),
  );
  assert.ok(
    drain.indexOf("#operations.drain()") >= 0 &&
      drain.indexOf("#operations.drain()") < drain.indexOf("#history.drain()"),
  );
  assert.equal(stop.includes("#history."), false);
  assert.ok(
    session.includes(
      "entry.historyWriter = this.#history.writer(sessionsDir(), session.id, entry)",
    ),
  );
  assert.ok(session.includes("await this.#history.release(sessionId)"));
  assert.ok(
    staticSources
      .get("ant/session-compaction")
      .includes("appendModelViewReference(dir, sessionId, reference, entry.historyWriter)"),
  );
  assert.ok(staticSources.get("ant/session-types").includes("pendingHistory?:"));
});
