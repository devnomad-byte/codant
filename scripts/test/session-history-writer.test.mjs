// DDD19 S2a NEW: author/root FULL same-SHA gates precede FIRST.
// Only the actual writer/source/types run. Every file/FD is an owned memory cell.
// This leaf check does not execute SessionManager, models/tools, or host filesystem IO.
import { compilerEntry } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const compiler = compilerEntry;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const core = new URL("../../packages/core/src/", import.meta.url);
const hashes = {
  "ant/session-history-writer": "266dafbc5a5382b3b0a7dd696e5a5892bf16cab1dc8b18a5db35419c19a0e389",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "81b014d0e178ec606d55caeb421402298f19e90491a7179b4b9406b6029f8f54",
};
const sources = new Map();
for (const [name, expected] of Object.entries(hashes)) {
  const url = new URL(`${name}.ts`, core),
    raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, name);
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
const dir = path.resolve("/.codant-virtual-ddd19-writer");
const alternateDir = path.resolve("/.codant-virtual-ddd19-writer-alternate");
const sessionId = "owned-session";
const rawPath = path.join(dir, `${sessionId}.jsonl`);
const writesDir = path.join(dir, ".writes");
const metadataDir = path.join(writesDir, sessionId);
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const payloadLimit = 64 * 1024 * 1024;
const metadataLimit = 2 * payloadLimit + 4096;
const record = (value) => JSON.stringify(value) + "\n";
const payload = record({ ts: 21, recordId: "host-user", role: "user", content: "你好🙂" });
const contains = (error, expected) =>
  error === expected ||
  (error?.cause !== undefined && contains(error.cause, expected)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, expected)));

async function closed(saved = []) {
  const state = {
    files: new Map(),
    handles: new Set(),
    allowedFiles: new Set([rawPath]),
    directories: new Set([dir, alternateDir]),
    directoryInfo: new Map(),
    faults: [],
    events: [],
    allocations: [],
    clock: 1_000_000n,
    inode: 9_007_199_254_740_993n,
    uuids: 0,
    outside: 0,
    danger: 0,
    rootTarget: dir,
    aliasTarget: dir,
    maxRead: 64 * 1024,
    zeroReadRole: undefined,
    rawMissing: false,
    afterRead: undefined,
    afterSync: undefined,
  };
  const outside = () => {
    state.outside++;
    throw new Error("Outside S2a memory fixture");
  };
  const dangerous = () => {
    state.danger++;
    return outside();
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const exists = () => Object.assign(new Error("Owned entry exists"), { code: "EEXIST" });
  const register = (id) => {
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    for (const extension of ["json", "done"])
      state.allowedFiles.add(path.join(metadataDir, `${id}.${extension}`));
  };
  const put = (name, bytes, extra = {}) => {
    if (name !== rawPath) {
      assert.equal(path.dirname(name), metadataDir);
      const match = /^([0-9a-f-]{36})\.(?:json|done)$/.exec(path.basename(name));
      if (match) register(match[1]);
      else state.allowedFiles.add(name); // Owned invalid-name data is only listed, never opened.
      state.directories.add(writesDir);
      state.directories.add(metadataDir);
    }
    assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
    const previous = state.files.get(name),
      now = ++state.clock;
    state.files.set(name, {
      bytes: Buffer.from(bytes),
      dev: 18_014_398_509_481_985n,
      ino: previous?.ino ?? ++state.inode,
      mtimeNs: now,
      ctimeNs: now,
      ...extra,
    });
  };
  for (const { name, bytes, ...details } of saved) put(name, bytes, details);
  const role = (name) => (name === rawPath ? "raw" : name.endsWith(".done") ? "done" : "intent");
  const fault = (which, op, options = {}) => {
    const error = options.error ?? new Error(`Owned ${which} ${op} failure`);
    state.faults.push({ which, op, skip: 0, remaining: 1, ...options, error });
    return error;
  };
  const hit = (which, op) => {
    const rule = state.faults.find(
      (item) => item.which === which && item.op === op && item.remaining > 0,
    );
    if (!rule) return undefined;
    if (rule.skip > 0) {
      rule.skip--;
      return undefined;
    }
    rule.remaining--;
    return rule;
  };
  const info = (entry, bigint, directory = false) => {
    const size = entry?.reportedSize ?? BigInt(entry?.bytes?.length ?? 0);
    return {
      dev: bigint ? (entry?.dev ?? 1n) : Number(entry?.dev ?? 1n),
      ino: bigint ? (entry?.ino ?? 2n) : Number(entry?.ino ?? 2n),
      size: bigint ? size : Number(size),
      mtimeNs: entry?.mtimeNs ?? 1n,
      ctimeNs: entry?.ctimeNs ?? 1n,
      isFile: () => entry?.file ?? !directory,
      isDirectory: () => entry?.directory ?? directory,
      isSymbolicLink: () => entry?.symlink ?? false,
    };
  };
  const memoryFS = {
    mkdir: async (name, options) => {
      if (
        ![dir, alternateDir, writesDir, metadataDir].includes(name) ||
        options?.recursive !== true
      )
        return outside();
      state.events.push({ op: "mkdir", name });
      state.directories.add(name);
    },
    realpath: async (name) => {
      if (![dir, alternateDir, writesDir, metadataDir].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return name === dir ? state.rootTarget : name === alternateDir ? state.aliasTarget : name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name))
        return info(state.directoryInfo.get(name), options?.bigint, true);
      if ([dir, alternateDir, writesDir, metadataDir].includes(name)) throw missing();
      if (!state.allowedFiles.has(name)) return outside();
      if (name === rawPath && state.rawMissing) throw missing();
      const entry = state.files.get(name);
      if (!entry) throw missing();
      return info(entry, options?.bigint);
    },
    readdir: async (name) => {
      if (name !== metadataDir) return outside();
      if (!state.directories.has(name)) throw missing();
      return [...state.files.keys()]
        .filter((key) => path.dirname(key) === name)
        .map((key) => path.basename(key));
    },
    open: async (name, flags, mode) => {
      if (!state.allowedFiles.has(name)) return outside();
      if (name === rawPath && state.rawMissing) throw missing();
      assert.equal(mode, 0o600);
      assert.ok(flags === "r" || flags === "wx+" || flags === "ax+" || flags === existingAppend);
      if (flags === "ax+") assert.equal(name, rawPath);
      if (flags === "wx+") assert.notEqual(name, rawPath);
      const which = role(name);
      state.events.push({ op: "open", which, name, flags });
      let entry = state.files.get(name);
      if (flags === "ax+" || flags === "wx+") {
        if (entry) throw exists();
        put(name, "");
        entry = state.files.get(name);
      } else if (!entry) throw missing(); // Existing numeric flags never create a missing source.
      const fd = state.events.length;
      let ended = false;
      const live = () => {
        if (ended) return outside();
      };
      const handle = {
        stat: async (options) => {
          live();
          return info(entry, options?.bigint);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(position) && position >= 0 && length <= 64 * 1024);
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          const count =
            state.zeroReadRole === which
              ? 0
              : Math.max(0, Math.min(length, state.maxRead, entry.bytes.length - position));
          entry.bytes.copy(buffer, offset, position, position + count);
          state.events.push({ op: "read", which, position, length, count, fd });
          state.afterRead?.(which);
          return { bytesRead: count, buffer };
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          const rule = hit(which, "append"),
            count = rule ? (rule.partial ?? 0) : bytes.length;
          assert.ok(
            count >= 0 && count <= bytes.length && entry.bytes.length + count <= 512 * 1024,
          );
          if (count) {
            entry.bytes = Buffer.concat([entry.bytes, bytes.subarray(0, count)]);
            entry.mtimeNs = entry.ctimeNs = ++state.clock;
          }
          state.events.push({ op: "append", which, count, fd });
          if (rule) throw rule.error;
        },
        sync: async () => {
          live();
          state.events.push({ op: "sync", which, fd });
          const rule = hit(which, "sync");
          if (rule) throw rule.error;
          state.afterSync?.(which);
        },
        close: async () => {
          if (ended) return;
          state.events.push({ op: "close", which, fd });
          const rule = hit(which, "close");
          if (rule) throw rule.error;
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
  };
  const context = createContext(
    {
      URL,
      TextDecoder,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value) => Buffer.from(value),
        alloc: (length) => {
          assert.ok(Number.isSafeInteger(length) && length >= 0 && length <= metadataLimit);
          state.allocations.push(length);
          return Buffer.alloc(length);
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
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(state.uuids < 32);
          const id = `00000000-0000-4000-8000-${(++state.uuids).toString(16).padStart(12, "0")}`;
          register(id);
          return id;
        },
      },
    ],
    [
      "node:fs",
      { constants: Object.freeze({ O_RDWR: constants.O_RDWR, O_APPEND: constants.O_APPEND }) },
    ],
    ["node:fs/promises", memoryFS],
    ["node:path", { join: path.join, resolve: path.resolve }],
  ]);
  const modules = new Map();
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
    if (!sources.has(identifier)) return outside();
    const value = new SourceTextModule(sources.get(identifier), {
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
  const actual = module(new URL("ant/session-history-writer.ts", core).href);
  await actual.link((specifier, parent) => {
    if (replacements.has(specifier)) return modules.get(specifier);
    if (specifier.startsWith(".")) {
      const identifier = new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts");
      if (sources.has(identifier)) return module(identifier);
    }
    return outside();
  });
  await actual.evaluate();
  const Writer = actual.namespace.SessionHistoryWriter;
  const ConfigError = modules.get(new URL("model/types.ts", core).href).namespace.ConfigError;
  const writer = new Writer(dir, sessionId);
  const snapshot = () =>
    [...state.files].map(([name, entry]) => ({ name, ...entry, bytes: Buffer.from(entry.bytes) }));
  const intents = () =>
    [...state.files]
      .filter(([name]) => name.endsWith(".json"))
      .map(([name, entry]) => ({ name, value: JSON.parse(entry.bytes.toString("utf8")) }));
  return {
    state,
    writer,
    Writer,
    ConfigError,
    put,
    fault,
    snapshot,
    intents,
    fresh: () => new Writer(dir, sessionId),
    raw: () => state.files.get(rawPath)?.bytes,
    async close() {
      // Backstop releases only this fixture's FD objects, never recovers/writes/deletes files.
      state.faults = [];
      state.rawMissing = false;
      state.afterRead = state.afterSync = undefined;
      for (const handle of [...state.handles]) await handle.close();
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
const bytesAppended = (h, which) =>
  h.state.events
    .filter((event) => event.op === "append" && event.which === which)
    .reduce((sum, event) => sum + event.count, 0);
async function acceptedPartial(h, prefix = "") {
  if (prefix) h.put(rawPath, prefix);
  const cut = Buffer.from(payload).indexOf(Buffer.from("你")) + 1;
  const failure = h.fault("raw", "append", { partial: cut });
  await assert.rejects(
    h.writer.append(payload),
    (error) => error instanceof h.ConfigError && contains(error, failure),
  );
  assert.equal(h.state.handles.size, 0);
  return cut;
}

test("DDD19 S2a: exact frozen facts, legacy prefix and ordinary hash cache", async () =>
  using(async (h) => {
    assert.equal(await h.writer.hasPending(), false);
    const legacy = JSON.stringify({ ts: 1, role: "user", content: "Kept legacy" });
    h.put(rawPath, legacy);
    const facts = [
      { ts: 21, recordId: "host-user", role: "user", content: "你好🙂" },
      {
        ts: 22,
        recordId: "host-assistant",
        role: "assistant",
        content: "Answer",
        toolCalls: [{ callId: "client-real", name: "data-only", arguments: '{"value":1}' }],
        searchCalls: [
          {
            callId: "search-real",
            wire: "openai-responses",
            status: "completed",
            action: { type: "search", queries: ["甲", "乙"] },
            results: [],
          },
        ],
        nativeSearch: {
          version: 1,
          wire: "openai-responses",
          source: { provider: "fixture", endpoint: "https://a.example/v1", model: "fixture-model" },
          blocks: [
            {
              type: "web_search_call",
              id: "search-real",
              opaque: { cipher: "kept", nullable: null },
            },
          ],
          replayable: false,
        },
      },
      {
        ts: 23,
        recordId: "host-tool-result",
        role: "tool",
        toolCallId: "client-real",
        name: "data-only",
        content: "Already obtained; never execute",
      },
    ];
    const first = facts.map(record).join("");
    await h.writer.append(first);
    assert.equal(h.raw().toString("utf8"), legacy + "\n" + first);
    assert.deepEqual(
      h
        .raw()
        .toString("utf8")
        .split("\n")
        .slice(1, -1)
        .map((line) => JSON.parse(line)),
      facts,
    );
    const original = h.intents()[0].value;
    assert.equal(original.offset, Buffer.byteLength(legacy));
    assert.equal(original.prefixHash, hash(legacy));
    assert.equal(original.payload, "\n" + first);
    assert.equal(original.hash, hash("\n" + first));
    assert.equal(original.dev, "18014398509481985");
    assert.ok(BigInt(original.ino) > BigInt(Number.MAX_SAFE_INTEGER));
    const previousEnd = h.raw().length,
      start = h.state.events.length;
    const second = record({
      ts: 24,
      recordId: "second-real",
      role: "assistant",
      content: "Second",
    });
    await h.writer.append(second);
    assert.equal(h.raw().toString("utf8"), legacy + "\n" + first + second);
    assert.equal(h.intents().length, 2);
    assert.equal(
      h.state.events
        .slice(start)
        .filter(
          (event) =>
            event.op === "read" && event.which === "raw" && event.position < previousEnd - 1,
        ).length,
      0,
    );
    const count = bytesAppended(h, "raw");
    await h.writer.append(second);
    await h.writer.drain();
    assert.equal(bytesAppended(h, "raw"), count);
    assert.equal(h.state.uuids, 2);
    assert.equal(h.state.handles.size, 0);
    const saved = h.snapshot(),
      probeStart = h.state.events.length,
      allocations = h.state.allocations.length;
    assert.equal(await h.writer.hasPending(), false);
    assert.deepEqual(h.snapshot(), saved);
    assert.ok(
      h.state.events
        .slice(probeStart)
        .filter((event) => event.op === "read")
        .every((event) => event.which === "done" && event.length <= 256),
    );
    assert.ok(h.state.allocations.slice(allocations).every((length) => length <= 256));
    assert.equal(bytesAppended(h, "raw"), count);
    assert.equal(h.state.uuids, 2);
  }));

test("DDD19 S2a: partial UTF8 retries the same batch and a fresh owner repairs it", async () => {
  for (const mode of ["same", "fresh"])
    await using(async (h) => {
      const cut = await acceptedPartial(h),
        initial = h.intents()[0].value;
      assert.equal(h.raw().length, cut);
      assert.equal(initial.payload, payload);
      const saved = h.snapshot();
      assert.equal(await h.fresh().hasPending(), true);
      assert.deepEqual(h.snapshot(), saved);
      const before = h.state.events.length;
      await assert.rejects(
        h.writer.append(record({ role: "user", content: "Different task" })),
        /前一历史批次尚未确认/,
      );
      assert.equal(h.state.events.slice(before).filter((event) => event.op === "append").length, 0);
      if (mode === "same") await h.writer.append(payload);
      else {
        const fresh = h.fresh();
        await fresh.recover();
        await fresh.append(payload);
      }
      assert.deepEqual(h.raw(), Buffer.from(payload));
      assert.equal(bytesAppended(h, "raw"), Buffer.byteLength(payload));
      assert.deepEqual(h.intents()[0].value, initial);
      assert.equal(h.state.uuids, 1);
      assert.equal(h.state.handles.size, 0);
      assert.ok(
        h.state.events
          .filter(
            (event) =>
              event.op === "open" && event.which === "raw" && typeof event.flags === "number",
          )
          .every((event) => (event.flags & constants.O_CREAT) === 0),
      );
    });
});

test("DDD19 S2a: partial, sync and close stage failures keep causes and owned release", async () => {
  for (const which of ["intent", "raw", "done"])
    for (const op of ["append", "sync", "close"])
      await using(async (h) => {
        const rule = {
          skip: which === "raw" && op !== "append" ? 1 : 0,
          ...(op === "append" ? { partial: 7 } : {}),
        };
        const failure = h.fault(which, op, rule);
        await assert.rejects(
          h.writer.append(payload),
          (error) => error instanceof h.ConfigError && contains(error, failure),
        );
        const intentName = [...h.state.files.keys()].find((name) => name.endsWith(".json"));
        // A partial intent is not parsed; its filename must remain owned across retry.
        assert.ok(intentName);
        assert.equal(h.state.uuids, 1);
        const rawWritten = bytesAppended(h, "raw"),
          before = h.state.events.length;
        await h.writer.append(payload);
        assert.deepEqual(h.raw(), Buffer.from(payload));
        assert.equal(bytesAppended(h, "raw"), Buffer.byteLength(payload));
        if (rawWritten === Buffer.byteLength(payload))
          assert.equal(bytesAppended(h, "raw"), rawWritten);
        assert.equal(h.state.uuids, 1);
        assert.equal(h.state.handles.size, 0);
        if (op === "close") assert.equal(h.state.events[before].op, "close");
        assert.equal(h.intents()[0].name, intentName);
      });
  await using(async (h) => {
    const first = h.fault("intent", "append", { partial: 5 });
    const closing = h.fault("intent", "close", { remaining: 2 });
    await assert.rejects(
      h.writer.append(payload),
      (error) => contains(error, first) && contains(error, closing),
    );
    assert.equal(h.state.handles.size, 1);
    const before = h.state.events.length;
    await assert.rejects(h.writer.drain(), (error) => contains(error, closing));
    assert.equal(h.state.handles.size, 1);
    assert.deepEqual(
      h.state.events.slice(before).map((event) => event.op),
      ["close"],
    );
    await h.writer.drain();
    assert.equal(h.state.handles.size, 0);
    assert.deepEqual(h.raw(), Buffer.from(payload));
    assert.equal(h.state.uuids, 1);
  });
  await using(async (h) => {
    await h.writer.append(payload);
    const saved = h.snapshot(),
      count = bytesAppended(h, "raw");
    const reading = h.fault("done", "read");
    const closing = h.fault("done", "close", { remaining: 2 });
    await assert.rejects(
      h.writer.hasPending(),
      (error) => contains(error, reading) && contains(error, closing),
    );
    assert.equal(h.state.handles.size, 1);
    const before = h.state.events.length;
    await assert.rejects(h.writer.hasPending(), (error) => contains(error, closing));
    assert.deepEqual(
      h.state.events.slice(before).map((event) => event.op),
      ["close"],
    );
    assert.equal(h.state.handles.size, 1);
    assert.equal(await h.writer.hasPending(), false);
    assert.equal(h.state.handles.size, 0);
    assert.deepEqual(h.snapshot(), saved);
    assert.equal(bytesAppended(h, "raw"), count);
  });
});

test("DDD19 S2a: corrupt metadata and conflicting original sources preserve every byte", async () => {
  const prefix = record({ ts: 1, role: "user", content: "Original source" });
  for (const kind of ["version", "hash", "json", "done", "prefix", "inode", "shrunk", "other-tail"])
    await using(async (h) => {
      await acceptedPartial(h, prefix);
      const intent = h.intents()[0];
      if (kind === "version") h.put(intent.name, record({ ...intent.value, version: 2 }));
      if (kind === "hash") h.put(intent.name, record({ ...intent.value, hash: "0".repeat(64) }));
      if (kind === "json") h.put(intent.name, '{"version":');
      if (kind === "done")
        h.put(
          intent.name.replace(/\.json$/, ".done"),
          record({ version: 2, batchId: intent.value.batchId, hash: intent.value.hash }),
        );
      if (kind === "prefix")
        h.put(
          rawPath,
          Buffer.concat([
            Buffer.from(prefix.replace("Original", "Modified")),
            h.raw().subarray(Buffer.byteLength(prefix)),
          ]),
        );
      if (kind === "inode") h.put(rawPath, h.raw(), { ino: ++h.state.inode });
      if (kind === "shrunk") h.put(rawPath, Buffer.from(prefix).subarray(0, 2));
      if (kind === "other-tail") h.put(rawPath, Buffer.concat([h.raw(), Buffer.from("OTHER")]));
      const saved = h.snapshot(),
        written = bytesAppended(h, "raw");
      assert.equal(await h.fresh().hasPending(), true);
      await assert.rejects(h.fresh().recover(), (error) => error instanceof h.ConfigError);
      assert.deepEqual(h.snapshot(), saved);
      assert.equal(bytesAppended(h, "raw"), written);
      assert.equal(h.state.handles.size, 0);
    });
  for (const complete of [false, true])
    await using(async (h) => {
      if (complete) await h.writer.append(payload);
      else await acceptedPartial(h);
      const saved = h.snapshot().filter((entry) => entry.name !== rawPath);
      await using(async (missingSource) => {
        const before = missingSource.snapshot();
        if (complete)
          await assert.rejects(
            missingSource.writer.hasPending(),
            (error) => error.code === "ENOENT",
          );
        else assert.equal(await missingSource.writer.hasPending(), true);
        await assert.rejects(
          missingSource.writer.recover(),
          (error) => error instanceof missingSource.ConfigError && error.cause?.code === "ENOENT",
        );
        assert.deepEqual(missingSource.snapshot(), before);
        assert.equal(missingSource.raw(), undefined);
        assert.equal(
          missingSource.state.events.some((event) => event.flags === "ax+"),
          false,
        );
      }, saved); // A volume initially containing metadata only; no deletion is attempted.
    });
  for (const kind of ["partial", "version", "id", "hash-shape", "oversize"])
    await using(async (h) => {
      await h.writer.append(payload);
      const intent = h.intents()[0],
        donePath = intent.name.replace(/\.json$/, ".done");
      const expected = h.state.files.get(donePath).bytes;
      const receipt = JSON.parse(expected.toString("utf8"));
      if (kind === "partial") h.put(donePath, expected.subarray(0, 7));
      if (kind === "version") h.put(donePath, record({ ...receipt, version: 2 }));
      if (kind === "id")
        h.put(donePath, record({ ...receipt, batchId: "00000000-0000-4000-8000-000000000002" }));
      if (kind === "hash-shape") h.put(donePath, record({ ...receipt, hash: "g".repeat(64) }));
      if (kind === "oversize") h.put(donePath, expected, { reportedSize: 257n });
      const saved = h.snapshot(),
        probeStart = h.state.events.length,
        allocations = h.state.allocations.length;
      const owner = h.fresh();
      assert.equal(await owner.hasPending(), true);
      assert.deepEqual(h.snapshot(), saved);
      assert.ok(
        h.state.events
          .slice(probeStart)
          .filter((event) => event.op === "read")
          .every((event) => event.which === "done" && event.length <= 256),
      );
      assert.ok(h.state.allocations.slice(allocations).every((length) => length <= 256));
      if (kind === "oversize") assert.equal(h.state.allocations.length, allocations);
      if (kind === "partial") {
        const written = bytesAppended(h, "raw");
        await owner.recover();
        assert.equal(await owner.hasPending(), false);
        assert.deepEqual(h.raw(), Buffer.from(payload));
        assert.deepEqual(h.state.files.get(donePath).bytes, expected);
        assert.equal(bytesAppended(h, "raw"), written);
      } else {
        await assert.rejects(owner.recover(), (error) => error instanceof h.ConfigError);
        assert.deepEqual(h.snapshot(), saved);
      }
      assert.equal(h.state.handles.size, 0);
    });
  for (const kind of ["unknown", "orphan"])
    await using(async (h) => {
      await h.writer.append(payload);
      const name =
        kind === "unknown" ? "unexpected.txt" : "00000000-0000-4000-8000-000000000002.done";
      h.put(path.join(metadataDir, name), "{}\n");
      const saved = h.snapshot(),
        written = bytesAppended(h, "raw");
      const owner = h.fresh();
      assert.equal(await owner.hasPending(), true);
      await assert.rejects(owner.recover(), (error) => error instanceof h.ConfigError);
      assert.deepEqual(h.snapshot(), saved);
      assert.equal(bytesAppended(h, "raw"), written);
    });
  await using(async (h) => {
    h.fault("raw", "append", { partial: 0 });
    await assert.rejects(h.writer.append(payload));
    assert.equal(h.raw().length, 0);
    const before = h.state.events.length;
    await h.fresh().recover();
    assert.deepEqual(h.raw(), Buffer.from(payload));
    assert.equal(
      h.state.events.slice(before).some((event) => event.flags === "ax+"),
      false,
    );
  });
  await using(async (h) => {
    await h.writer.append(payload);
    const saved = h.snapshot(),
      count = bytesAppended(h, "raw");
    h.state.rootTarget = alternateDir;
    await assert.rejects(
      h.writer.append(record({ role: "assistant", content: "New" })),
      (error) => error instanceof h.ConfigError,
    );
    await assert.rejects(h.writer.recover(), (error) => error instanceof h.ConfigError);
    await assert.rejects(h.writer.recover(), (error) => error instanceof h.ConfigError);
    assert.deepEqual(h.snapshot(), saved);
    assert.equal(bytesAppended(h, "raw"), count);
  });
  for (const flags of [{ directory: false }, { symlink: true }])
    await using(async (h) => {
      h.state.directoryInfo.set(dir, flags);
      await assert.rejects(
        h.writer.recover(),
        (error) => error instanceof h.ConfigError && /根目录来源/.test(error.cause?.message),
      );
      assert.equal(
        h.state.events.some((event) => event.op === "open"),
        false,
      );
      assert.equal(h.state.files.size, 0);
      assert.equal(h.state.uuids, 0);
    });
  await using(async (h) => {
    h.state.directoryInfo.set(alternateDir, { symlink: true });
    const aliasOwner = new h.Writer(alternateDir, sessionId);
    await aliasOwner.append(payload); // The configured alias resolves to the canonical owned root.
    assert.deepEqual(h.raw(), Buffer.from(payload));
    const saved = h.snapshot(),
      count = bytesAppended(h, "raw");
    h.state.aliasTarget = alternateDir;
    await assert.rejects(
      aliasOwner.recover(),
      (error) => error instanceof h.ConfigError && /根目录来源/.test(error.cause?.message),
    );
    assert.deepEqual(h.snapshot(), saved);
    assert.equal(bytesAppended(h, "raw"), count);
  });
  await using(async (h) => {
    h.put(rawPath, prefix);
    await h.writer.recover();
    const failure = h.fault("raw", "sync");
    await assert.rejects(
      h.writer.append(payload),
      (error) => error instanceof h.ConfigError && contains(error, failure),
    );
    assert.equal(h.state.uuids, 0);
    assert.equal(h.intents().length, 0);
    h.put(rawPath, h.raw(), { ino: ++h.state.inode });
    const saved = h.snapshot(),
      count = bytesAppended(h, "raw");
    for (const retry of [
      () => h.writer.recover(),
      () => h.writer.recover(),
      () => h.writer.append(payload),
    ]) {
      await assert.rejects(
        retry(),
        (error) =>
          error instanceof h.ConfigError &&
          /来源在确认后变化/.test(error.cause?.cause?.message ?? error.cause?.message),
      );
      assert.deepEqual(h.snapshot(), saved);
      assert.equal(bytesAppended(h, "raw"), count);
      assert.equal(h.state.uuids, 0);
      assert.equal(h.state.handles.size, 0);
    }
  });
  // Warm same-owner discovery must invalidate a previous full verification.
  for (const kind of ["partial", "version"])
    await using(async (h) => {
      await h.writer.append(payload);
      const normalStart = h.state.events.length;
      assert.equal(await h.writer.hasPending(), false);
      await h.writer.recover();
      assert.equal(
        h.state.events
          .slice(normalStart)
          .filter((event) => event.op === "read" && event.which === "raw").length,
        0,
      );
      const intent = h.intents()[0],
        donePath = intent.name.replace(/\.json$/, ".done");
      const expected = h.state.files.get(donePath).bytes,
        receipt = JSON.parse(expected.toString("utf8"));
      if (kind === "partial") h.put(donePath, expected.subarray(0, 7));
      else h.put(donePath, record({ ...receipt, version: 2 }));
      const saved = h.snapshot(),
        written = bytesAppended(h, "raw");
      assert.equal(await h.writer.hasPending(), true);
      assert.deepEqual(h.snapshot(), saved);
      if (kind === "partial") {
        await h.writer.recover();
        assert.deepEqual(h.state.files.get(donePath).bytes, expected);
        assert.equal(await h.writer.hasPending(), false);
      } else {
        await assert.rejects(h.writer.recover(), (error) => error instanceof h.ConfigError);
        assert.deepEqual(h.snapshot(), saved);
      }
      assert.deepEqual(h.raw(), Buffer.from(payload));
      assert.equal(bytesAppended(h, "raw"), written);
      assert.equal(h.state.handles.size, 0);
    });
  for (const kind of ["missing", "inode", "prefix"])
    await using(async (h) => {
      h.put(rawPath, prefix);
      await h.writer.append(payload);
      const count = bytesAppended(h, "raw");
      if (kind === "missing") h.state.rawMissing = true; // Old cell retained; no removal attempt.
      if (kind === "inode") h.put(rawPath, h.raw(), { ino: ++h.state.inode });
      if (kind === "prefix")
        h.put(rawPath, Buffer.from(h.raw().toString("utf8").replace("Original", "Modified")));
      const saved = h.snapshot();
      for (const operation of [
        () => h.writer.recover(),
        () => h.writer.drain(),
        () => h.writer.recover(),
        () => h.writer.drain(),
      ]) {
        await assert.rejects(operation(), (error) => error instanceof h.ConfigError);
        assert.deepEqual(h.snapshot(), saved);
        assert.equal(bytesAppended(h, "raw"), count);
        assert.equal(h.state.handles.size, 0);
      }
      assert.equal(h.state.uuids, 1);
    });
  for (const stage of ["read", "sync"])
    await using(async (h) => {
      h.put(rawPath, prefix);
      if (stage === "sync") await h.writer.recover();
      let calls = 0;
      const changed = Buffer.from(prefix.replace("Original", "Modified"));
      const mutate = (which) => {
        if (which !== "raw") return;
        h.state.afterRead = h.state.afterSync = undefined;
        calls++;
        const cell = h.state.files.get(rawPath);
        assert.equal(cell.bytes.length, changed.length);
        cell.bytes = Buffer.from(changed); // Same FD/inode, changed during a successful owned IO.
        cell.mtimeNs = cell.ctimeNs = ++h.state.clock;
      };
      if (stage === "read") h.state.afterRead = mutate;
      else h.state.afterSync = mutate;
      await assert.rejects(
        stage === "read" ? h.writer.recover() : h.writer.append(payload),
        (error) => error instanceof h.ConfigError,
      );
      assert.equal(calls, 1);
      assert.deepEqual(h.raw(), changed);
      assert.equal(bytesAppended(h, "raw"), 0);
      assert.equal(bytesAppended(h, "intent"), 0);
      assert.equal(bytesAppended(h, "done"), 0);
      assert.equal(h.state.uuids, 0);
      assert.equal(h.state.handles.size, 0);
    });
  for (const which of ["intent", "done"])
    await using(async (h) => {
      let calls = 0;
      h.state.afterSync = (role) => {
        if (role !== which) return;
        h.state.afterSync = undefined;
        calls++;
        const name = [...h.state.files.keys()].find((name) =>
          name.endsWith(which === "intent" ? ".json" : ".done"),
        );
        const cell = h.state.files.get(name),
          changed = Buffer.from(
            cell.bytes.toString("utf8").replace('{"version":1,', '{"version":2,'),
          );
        assert.equal(changed.length, cell.bytes.length);
        assert.notDeepEqual(changed, cell.bytes);
        cell.bytes = changed;
        cell.mtimeNs = cell.ctimeNs = ++h.state.clock;
      };
      await assert.rejects(h.writer.append(payload), (error) => error instanceof h.ConfigError);
      assert.equal(calls, 1);
      const saved = h.snapshot(),
        written = which === "intent" ? 0 : Buffer.byteLength(payload);
      assert.equal(bytesAppended(h, "raw"), written);
      assert.deepEqual(h.raw(), which === "intent" ? Buffer.alloc(0) : Buffer.from(payload));
      if (which === "intent")
        assert.equal(
          [...h.state.files.keys()].some((name) => name.endsWith(".done")),
          false,
        );
      await assert.rejects(h.writer.append(payload), (error) => error instanceof h.ConfigError);
      assert.deepEqual(h.snapshot(), saved);
      assert.equal(bytesAppended(h, "raw"), written);
      assert.equal(h.state.uuids, 1);
      assert.equal(h.state.handles.size, 0);
    });
});

test("DDD19 S2a: bounded short reads, cold hash chain, hard limits and drain", async () => {
  await using(async (h) => {
    const prefix = record({ ts: 1, role: "user", content: "Kept" }).repeat(3000);
    h.put(rawPath, prefix);
    h.state.maxRead = 8192;
    await h.writer.append(payload);
    await h.writer.append(record({ ts: 22, role: "assistant", content: "More" }));
    const start = h.state.events.length,
      bytes = h.raw(),
      written = bytesAppended(h, "raw");
    await h.fresh().recover();
    const reads = h.state.events
      .slice(start)
      .filter(
        (event) =>
          event.op === "read" &&
          event.which === "raw" &&
          event.position < Buffer.byteLength(prefix),
      );
    assert.equal(
      reads.reduce((sum, event) => sum + event.count, 0),
      Buffer.byteLength(prefix),
    );
    assert.ok(
      h.state.events
        .filter((event) => event.op === "read")
        .every((event) => event.length <= 64 * 1024),
    );
    assert.deepEqual(h.raw(), bytes);
    assert.equal(bytesAppended(h, "raw"), written);
    assert.equal(h.state.handles.size, 0);
  });
  await using(async (h) => {
    h.put(rawPath, record({ role: "user", content: "Kept" }));
    h.state.zeroReadRole = "raw";
    const saved = h.snapshot();
    await assert.rejects(h.writer.append(payload), /短读/);
    assert.deepEqual(h.snapshot(), saved);
    assert.equal(bytesAppended(h, "raw"), 0);
  });
  await using(async (h) => {
    const id = "00000000-0000-4000-8000-000000000001";
    h.put(path.join(metadataDir, `${id}.json`), "{}\n", {
      reportedSize: BigInt(metadataLimit + 1),
    });
    await assert.rejects(h.writer.recover(), (error) => error instanceof h.ConfigError);
    assert.equal(
      h.state.events.some((event) => event.op === "read"),
      false,
    );
    assert.equal(h.state.allocations.length, 0);
  });
  await using(async (h) => {
    await assert.rejects(h.writer.append("no complete last line"), /完整末行/);
    // One finite 64MiB+1 string tests the real payload guard; no file/buffer is allocated.
    await assert.rejects(h.writer.append("a".repeat(payloadLimit) + "\n"), /超过64MiB/);
    assert.equal(h.state.events.length, 0);
    assert.equal(h.state.allocations.length, 0);
    for (const id of ["../outside", "CON", "owned.arc-1"])
      assert.throws(() => new h.Writer(dir, id), h.ConfigError);
    assert.equal(h.state.events.length, 0);
  });
});
