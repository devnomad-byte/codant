// DDD14 S9 only: actual adoption and restore, with exact Map IO and a fixed compact outcome.
import { fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const ioError = (code, message) => Object.assign(new Error(message), { code });
const referenceRecord = (reference) => ({
  ts: 700,
  role: "system",
  name: "codant_model_view",
  ...reference,
});

test("DDD14 immutable model views are adopted and restored through actual production boundaries", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const allowed = new Set(
    [
      "ant/session",
      "ant/session-operations",
      "ant/session-compaction",
      "ant/history-manager",
      "ant/model-view",
      "ant/retained-context",
      "ant/compact-session",
      "ant/session-history",
      "ant/context-budget",
      "ant/events",
      "context/model-view-schema",
      "context/history-view",
      "context/estimate",
      "model/types",
      "memory/compaction-trace",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const zod = fixtureDependencyRoot("zod").href;
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zod), "utf8")).version, "4.6.5");
  const root = resolve("codant-persistent-view-virtual"),
    directory = join(root, "sessions"),
    views = join(directory, "views");
  const key = Symbol.for("codant.ddd14.persistent-model-view"),
    previous = globalThis[key];
  const state = {
    files: new Map(),
    dirs: new Map([
      [root, "directory"],
      [directory, "directory"],
    ]),
    loaded: new Set(),
    denied: 0,
    workers: [],
    handles: new Set(),
    ops: [],
    outcomes: new Map(),
    inputs: new Map(),
    closedWrites: new Set(),
    fault: undefined,
    beforeAppend: undefined,
    root,
    directory,
    views,
  };
  const deny = () => {
    state.denied++;
    throw new Error("Outside persistent-view fixture");
  };
  let inode = 1;
  function seed(path, value) {
    assert.ok(dirname(path) === directory || dirname(path) === views);
    const entry = {
      bytes: Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, "utf8"),
      ino: inode++,
      kind: "file",
    };
    state.files.set(path, entry);
    return entry;
  }
  function info(entry, options) {
    const integer = (value) => (options?.bigint === true ? BigInt(value) : value);
    return {
      size: integer(entry.bytes?.length ?? 0),
      dev: integer(1),
      ino: integer(entry.ino ?? 0),
      isFile: () => entry.kind === "file",
      isDirectory: () => entry.kind === "directory",
      isSymbolicLink: () => entry.kind === "symlink",
    };
  }
  state.realpath = async (path) => {
    assert.ok(
      state.dirs.has(path),
      "Only the virtual workspace and its declared directories resolve",
    );
    state.ops.push({ op: "realpath", path });
    return path;
  };
  state.mkdir = async (path, options) => {
    assert.ok(path === directory || path === views);
    assert.deepEqual(options, { recursive: true });
    if (!state.dirs.has(path)) state.dirs.set(path, "directory");
    state.ops.push({ op: "mkdir", path });
  };
  state.lstat = async (path, options) => {
    state.ops.push({ op: "lstat", path });
    if (state.dirs.has(path)) return info({ kind: state.dirs.get(path) }, options);
    const entry = state.files.get(path);
    if (!entry) throw ioError("ENOENT", "Virtual file absent");
    return info(entry, options);
  };
  state.stat = async (path) => {
    assert.equal(path, root);
    return info({ kind: "directory" });
  };
  state.readFile = async (path, encoding) => {
    assert.equal(dirname(path), directory, "Only raw session records use this boundary");
    assert.ok(path.endsWith(".jsonl"));
    assert.equal(encoding, "utf8");
    const entry = state.files.get(path);
    if (!entry) throw ioError("ENOENT", "Virtual raw session absent");
    state.ops.push({ op: "read-raw", path });
    return entry.bytes.toString("utf8");
  };
  state.readdir = async (path) => {
    assert.equal(path, directory);
    return [...state.files.keys()]
      .filter((file) => dirname(file) === directory)
      .map((file) => basename(file))
      .concat(state.dirs.has(views) ? ["views"] : []);
  };
  state.copy = async (source, target, flags) => {
    assert.equal(flags, 1);
    assert.equal(dirname(source), directory);
    assert.equal(target, source.slice(0, -6) + ".arc-1.jsonl");
    assert.ok(state.files.has(source));
    if (state.files.has(target)) throw ioError("EEXIST", "Virtual snapshot exists");
    seed(target, state.files.get(source).bytes);
    state.ops.push({ op: "virtual-snapshot", source, target });
  };
  state.open = async (path, flags, mode) => {
    const view = dirname(path) === views;
    if (view)
      assert.match(
        basename(path),
        /^.+\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/u,
      );
    else assert.ok(dirname(path) === directory && path.endsWith(".jsonl"));
    assert.ok(view ? flags === "wx" || flags === "r" : flags === "a+");
    state.ops.push({ op: "open", path, flags, mode });
    if (flags === "wx") {
      assert.equal(mode, 0o600);
      assert.ok(
        state.inputs.has(basename(path).slice(0, -42)),
        "Only declared compact inputs may create views",
      );
      if (state.fault?.stage === "wx") {
        state.fault.path = path;
        seed(path, "pre-existing immutable view");
        throw state.fault.error;
      }
      if (state.files.has(path)) throw ioError("EEXIST", "Virtual view already exists");
      seed(path, Buffer.alloc(0));
    }
    const entry = state.files.get(path);
    if (!entry) throw ioError("ENOENT", "Virtual open target absent");
    let closed = false,
      wrote = false;
    const handle = {
      stat: async (options) => {
        assert.ok(!closed);
        return info(entry, options);
      },
      readFile: deny,
      writeFile: async (value, encoding) => {
        assert.ok(!closed && flags === "wx");
        assert.equal(encoding, "utf8");
        if (state.fault?.stage === "write") throw state.fault.error;
        entry.bytes = Buffer.from(value, encoding);
        wrote = true;
        state.ops.push({ op: "write-view", path });
      },
      read: async (buffer, offset, length, position) => {
        assert.ok(!closed);
        if (flags === "a+") {
          assert.equal(length, 1);
          assert.equal(position, entry.bytes.length - 1);
        } else {
          assert.equal(flags, "r");
          assert.equal(position, offset);
          assert.ok(length > 0 && length <= 1024 * 1024 && offset + length <= buffer.length);
          state.ops.push({ op: "read-view-chunk", path, length });
        }
        const bytesRead = entry.bytes.copy(buffer, offset, position, position + length);
        return { bytesRead, buffer };
      },
      appendFile: async (value, encoding) => {
        assert.ok(!closed && flags === "a+");
        assert.equal(encoding, "utf8");
        const record = JSON.parse(value.trim());
        state.beforeAppend?.(record);
        if (record.name === "codant_model_view" && state.fault?.stage === "reference")
          throw state.fault.error;
        entry.bytes = Buffer.concat([entry.bytes, Buffer.from(value, encoding)]);
        state.ops.push({ op: "append-raw", path, record });
      },
      close: async () => {
        assert.ok(!closed);
        closed = true;
        assert.ok(state.handles.delete(handle));
        state.ops.push({ op: "close", path, flags });
        if (
          (flags === "wx" && state.fault?.stage === "write-close") ||
          (flags === "r" && state.fault?.stage === "read-close" && state.fault.path === path)
        )
          throw state.fault.error;
        if (wrote) state.closedWrites.add(path);
      },
    };
    state.handles.add(handle);
    return handle;
  };
  state.execute = async (deps, request) => {
    assert.equal(deps.strategy.name, "local-llm");
    assert.equal(request.instructions, "persistent fixture");
    assert.deepEqual(
      request.history.map((item) => item.message),
      state.inputs.get(request.sessionId),
    );
    assert.ok(state.outcomes.has(request.sessionId));
    return state.outcomes.get(request.sessionId);
  };
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.persistent-model-view")]; const deny=()=>{s.denied++;throw new Error("Outside persistent-view fixture");};`;
  const replacements = new Map([
    [
      "node:fs",
      `${shared} export const constants={COPYFILE_EXCL:1},existsSync=deny,mkdirSync=deny;`,
    ],
    [
      "node:fs/promises",
      `${shared}
      export const realpath=(...a)=>s.realpath(...a),mkdir=(...a)=>s.mkdir(...a),lstat=(...a)=>s.lstat(...a),stat=(...a)=>s.stat(...a),open=(...a)=>s.open(...a),readFile=(...a)=>s.readFile(...a),readdir=(...a)=>s.readdir(...a),copyFile=(...a)=>s.copy(...a);
      export const rename=deny,writeFile=deny,rm=deny,unlink=deny,appendFile=deny;`,
    ],
    ["node:os", `${shared} export const homedir=deny;`],
    ["../bus/command-draft.js", "export class BusStorageError extends Error {}"],
    [
      "./worker.js",
      `${shared} export class WorkerAnt {
      constructor(deps){s.workers.push(deps);this.id="view-worker-"+s.workers.length;this.readFileState=new Map();}
      runMessage=deny;runTask=deny;
    }`,
    ],
    [
      "./context.js",
      `${shared} export async function discoverProjectDoc(root){if(root!==s.root)deny();return {content:"",files:[],truncated:false};} export const estimateTokens=deny;`,
    ],
    ["./scout.js", "export const DEFAULT_SCOUT_LIMITS={idleTimeoutS:3600};"],
    ["../context/compact-request.js", `${shared} export const buildCompactRequest=deny;`],
    [
      "./compact-enhanced.js",
      `${shared} export const executeCompact=(...args)=>s.execute(...args);`,
    ],
    ["./microcompact.js", `${shared} export const microcompact=deny;`],
    [
      "./history-catalog.js",
      `${shared}
      export async function findSavedSessionFile(dir,id){if(dir!==s.directory)deny();return s.files.has(s.rawPath(id))?{id}:undefined;}
      export const latestSavedSessionFile=deny,readHistoryCatalog=deny;`,
    ],
    [
      "./session-history-reader.js",
      `${shared} export class SessionHistoryReader {constructor(){deny();}static open=deny;}`,
    ],
    [
      "./session-turn-supervisor.js",
      `${shared} export class SessionTurnSupervisor {run=deny;captureTask=deny;interruptTask=deny;}`,
    ],
    ["../hooks.js", `${shared} export const hookEngine=deny;`],
    ["./image-session.js", `${shared} export const persistImage=deny,persistedText=deny;`],
  ]);
  // The catalogue stand-in only confirms the exact requested virtual raw session.
  state.rawPath = (id) => join(directory, id + ".jsonl");
  const virtual = new Map(
    [...replacements].map(([name, source], index) => [
      name,
      { source, url: `codant:persistent-model-view:${index}` },
    ]),
  );
  const sources = new Map([...virtual.values()].map(({ url, source }) => [url, source]));
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(zod)) {
        const url = new URL(specifier, context.parentURL).href;
        if (specifier.startsWith(".") && url.startsWith(zod)) return { url, shortCircuit: true };
        throw new Error("Unaudited Zod dependency: " + specifier);
      }
      if (allowed.has(context.parentURL)) {
        if (virtual.has(specifier)) return { url: virtual.get(specifier).url, shortCircuit: true };
        if (specifier === "zod") return { url: new URL("index.js", zod).href, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        if (!["node:path", "node:crypto"].includes(specifier))
          throw new Error("Unaudited persistent-view import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited persistent-view source: " + url);
      state.loaded.add(url);
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
      };
    },
  });
  const managers = [],
    owned = [],
    intervals = new Set();
  const originalSetInterval = globalThis.setInterval,
    originalClearInterval = globalThis.clearInterval;
  const originalDataDir = process.env.CODANT_DATA_DIR;
  globalThis[key] = state;
  process.env.CODANT_DATA_DIR = root;
  globalThis.setInterval = (callback, delay) => {
    assert.equal(typeof callback, "function");
    assert.equal(delay, 60000);
    const timer = {
      unref() {
        return timer;
      },
    };
    intervals.add(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    assert.ok(intervals.delete(timer));
  };
  function own(promise) {
    owned.push(
      promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return promise;
  }
  let goodPayload, goodReference, output;
  try {
    const { SessionManager } = await import(new URL("ant/session.ts", core));
    const history = await import(new URL("ant/history-manager.ts", core));
    const view = await import(new URL("ant/model-view.ts", core));
    const { ConfigError } = await import(new URL("model/types.ts", core));
    const { summaryAsMessage } = await import(new URL("ant/compact-session.ts", core));
    const item = (id, source, message) => ({ id, source, createdAt: 500, message });
    function manager() {
      const value = new SessionManager({
        bus: {},
        modelClient: { readProjectDocConfig: async () => ({}), bind: deny, adapterFor: deny },
        hooks: {
          emit: async (name) => {
            assert.equal(name, "session_start");
          },
        },
      });
      managers.push(value);
      return value;
    }
    const rawRecords = (records) =>
      records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    function referenceFor(id, file, bytes) {
      return {
        version: 1,
        sessionId: id,
        file,
        hashAlgorithm: "sha256-utf8-v1",
        hash: hash(bytes),
        bytes: bytes.length,
      };
    }
    function outcome(items) {
      return {
        newHistory: items,
        summary: "controlled summary",
        originalTokens: 100,
        compactedTokens: 70,
        summaryTokens: 5,
      };
    }

    await t.test(
      "actual compact writes an immutable full view and only an adoption reference, then actual Manager restores it",
      async () => {
        const id = "persistent-success",
          path = state.rawPath(id);
        const first = { role: "user", content: "原始旧问题" },
          last = { role: "user", content: "尚未落盘的真实新问题" };
        const prefix =
          "\ufeff" +
          JSON.stringify({
            ts: 1,
            role: "system",
            name: "codant_session_context",
            version: 1,
            workspaceRoot: root,
          }) +
          "\r\n" +
          JSON.stringify({ ts: 2, ...first }) +
          "\r\n";
        seed(path, prefix);
        const oldArc = Buffer.from(
          seed(join(directory, "older-session.arc-7.jsonl"), "old arc bytes\r\n").bytes,
        );
        const producer = manager(),
          session = await own(producer.resume(id, root));
        const entry = producer.get(id);
        session.history.push(last);
        entry.persistedContext = true;
        const originalHistory = session.history;
        output = [
          item("summary", "compaction-summary", summaryAsMessage("已包装摘要原值")),
          item("image", "user", {
            role: "user",
            content: [
              { type: "text", text: "保留图像" },
              { type: "image", mime: "image/png", dataB64: "PIXELS", detail: "high" },
            ],
          }),
          item("assistant", "assistant", {
            role: "assistant",
            content: "真实工具/搜索IR",
            toolCalls: [
              { callId: "call-1", name: "read_file", arguments: '{"path":"virtual.txt"}' },
            ],
            searchCalls: [
              {
                callId: "search-1",
                wire: "anthropic-messages",
                status: "completed",
                action: { type: "search", query: "原查询" },
                results: [
                  {
                    url: "https://example.invalid/source",
                    title: "原结果",
                    encryptedContent: "FULL_SEARCH_IR",
                  },
                ],
              },
            ],
          }),
          item("tool", "tool", {
            role: "tool",
            toolCallId: "call-1",
            name: "read_file",
            content: "完整工具结果",
          }),
          item("retained", "retained-injection", {
            role: "system",
            content: "历史批准证据，仅本次操作；不新增权限",
          }),
          item("environment", "system", { role: "system", content: "旧运行环境应重新生成" }),
        ];
        state.inputs.set(id, [first, last]);
        state.outcomes.set(id, outcome(output));
        state.beforeAppend = (record) => {
          if (record.name !== "codant_model_view") return;
          assert.equal(session.history, originalHistory, "Install only after reference acceptance");
          assert.equal(entry.persistedMessages, 2);
          assert.ok(
            state.closedWrites.has(join(views, record.file)),
            "View close completes before ref append",
          );
        };
        assert.deepEqual(await own(producer.compact(id, "persistent fixture", { manual: true })), {
          compacted: true,
        });
        state.beforeAppend = undefined;
        assert.notEqual(session.history, originalHistory);
        assert.deepEqual(history.envelopesOf(session.history), output);
        assert.equal(entry.persistedMessages, output.length);
        const raw = state.files.get(path).bytes.toString("utf8");
        assert.ok(raw.startsWith(prefix));
        const appended = raw
          .slice(prefix.length)
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.equal(appended.length, 2);
        assert.equal(appended[0].content, last.content);
        assert.equal(appended[1].name, "codant_model_view");
        goodReference = Object.fromEntries(
          Object.entries(appended[1]).filter(([key]) => !["ts", "role", "name"].includes(key)),
        );
        const viewBytes = state.files.get(join(views, goodReference.file)).bytes;
        goodPayload = JSON.parse(viewBytes.toString("utf8"));
        assert.equal(goodReference.bytes, viewBytes.length);
        assert.equal(goodReference.hash, hash(viewBytes));
        assert.equal(goodPayload.sourceSnapshot, id + ".arc-1.jsonl");
        assert.deepEqual(goodPayload.input, {
          algorithm: "sha256-json-v1",
          hash: hash(JSON.stringify([first, last])),
          messageCount: 2,
        });
        assert.deepEqual(goodPayload.history, output);
        const arcBytes = Buffer.from(
          state.files.get(join(directory, goodPayload.sourceSnapshot)).bytes,
        );
        assert.deepEqual(arcBytes, Buffer.from(prefix + JSON.stringify(appended[0]) + "\n"));
        const followup = { role: "user", content: "采用后真实追加" };
        session.history.push(followup);
        await own(history.appendSessionHistory(directory, id, entry, new AbortController().signal));
        const loaded = await own(history.loadModelHistory(directory, id));
        assert.equal(loaded.persistentView, true);
        assert.deepEqual(loaded.items.slice(0, output.length), output);
        assert.deepEqual(loaded.items.at(-1).message, followup);
        const restoredManager = manager(),
          restored = await own(restoredManager.resume(id, root));
        assert.deepEqual(restored.history, [
          ...output.filter((value) => value.source !== "system").map((value) => value.message),
          followup,
        ]);
        assert.deepEqual(
          history.envelopesOf(restored.history).slice(0, output.length - 1),
          output.filter((value) => value.source !== "system"),
        );
        assert.equal(restoredManager.retainedContextOf(id).size, 0);
        assert.equal(state.workers.at(-1).getMode(), "confirm");
        assert.ok(!("approvalHandler" in state.workers.at(-1)));
        assert.equal(restoredManager.get(id).persistedMessages, restored.history.length);
        assert.deepEqual(
          state.files.get(join(directory, goodPayload.sourceSnapshot)).bytes,
          arcBytes,
        );
        assert.deepEqual(
          state.files.get(join(directory, "older-session.arc-7.jsonl")).bytes,
          oldArc,
        );
        assert.ok(
          !state.ops.some(
            (operation) =>
              operation.op === "open" &&
              operation.flags === "r" &&
              dirname(operation.path) !== views,
          ),
        );
        await Promise.all([producer.drain(), restoredManager.drain()]);
        assert.equal(intervals.size, 0);
      },
    );

    await t.test(
      "the last adopted ref fails explicitly on invalid metadata or file, with legacy and actual UTF8-byte compatibility",
      async () => {
        const pretty = Buffer.from(
            JSON.stringify(goodPayload, null, 2) + "\n" + " ".repeat(1024 * 1024),
            "utf8",
          ),
          prettyFile = "persistent-success.00000000-0000-4000-8000-000000000001.json";
        seed(join(views, prettyFile), pretty);
        assert.deepEqual(
          await own(
            view.readModelView(
              directory,
              "persistent-success",
              referenceFor("persistent-success", prettyFile, pretty),
            ),
          ),
          output,
        );
        assert.notEqual(
          hash(pretty),
          hash(JSON.stringify(goodPayload)),
          "Integrity uses actual read bytes, not canonical reencoding",
        );
        assert.equal(
          state.ops.filter(
            (operation) =>
              operation.op === "read-view-chunk" && operation.path === join(views, prettyFile),
          ).length,
          2,
        );
        const supersededId = "superseded-malformed-ref";
        const supersededFile = supersededId + ".00000000-0000-4000-8000-000000000001.json";
        const supersededBytes = Buffer.from(
          JSON.stringify({
            ...goodPayload,
            sessionId: supersededId,
            sourceSnapshot: supersededId + ".arc-1.jsonl",
          }),
          "utf8",
        );
        seed(join(views, supersededFile), supersededBytes);
        seed(
          state.rawPath(supersededId),
          '{"role":"system","name":"codant_model_view",\n' +
            rawRecords([
              referenceRecord(referenceFor(supersededId, supersededFile, supersededBytes)),
            ]),
        );
        assert.deepEqual(
          (await own(history.loadModelHistory(directory, supersededId))).items,
          output,
        );
        const cases = [
          [
            "malformed-ref",
            (candidate) => {
              candidate.brokenRef = '{"role":"system","name":"codant_model_view","version":1,';
            },
          ],
          [
            "unknown-ref",
            ({ reference }) => {
              reference.version = 2;
            },
          ],
          [
            "foreign-ref",
            ({ reference }) => {
              reference.sessionId = "another-session";
            },
          ],
          [
            "bad-path",
            ({ reference }) => {
              reference.file = "../outside.json";
            },
          ],
          [
            "bad-hash-domain",
            ({ reference }) => {
              reference.hashAlgorithm = "sha256-json-v1";
            },
          ],
          [
            "bad-hash",
            ({ reference }) => {
              reference.hash = "0".repeat(64);
            },
          ],
          [
            "bad-size",
            ({ reference }) => {
              reference.bytes += 1;
            },
          ],
          [
            "over-budget-ref",
            ({ reference }) => {
              reference.bytes = view.MODEL_VIEW_MAX_BYTES + 1;
            },
          ],
          [
            "missing-file",
            ({ reference, id }) => {
              reference.file = id + ".00000000-0000-4000-8000-000000000099.json";
            },
          ],
          [
            "unknown-view",
            ({ payload }) => {
              payload.version = 2;
            },
          ],
          [
            "foreign-view",
            ({ payload }) => {
              payload.sessionId = "another-session";
            },
          ],
          [
            "bad-source",
            ({ payload }) => {
              payload.sourceSnapshot = "another-session.arc-1.jsonl";
            },
          ],
          [
            "bad-input-count",
            ({ payload }) => {
              payload.input.messageCount = 0;
            },
          ],
          [
            "empty-view",
            ({ payload }) => {
              payload.history = [];
            },
          ],
          [
            "bad-envelope",
            ({ payload }) => {
              payload.history[0].source = "tool";
            },
          ],
          [
            "invalid-utf8",
            (candidate) => {
              candidate.bytes = Buffer.from([0xff]);
            },
          ],
          [
            "symlink-file",
            (candidate) => {
              candidate.kind = "symlink";
            },
          ],
          [
            "non-file",
            (candidate) => {
              candidate.kind = "directory";
            },
          ],
          [
            "symlink-directory",
            (candidate) => {
              candidate.directoryKind = "symlink";
            },
          ],
          [
            "non-directory",
            (candidate) => {
              candidate.directoryKind = "file";
            },
          ],
          [
            "read-close",
            (candidate) => {
              candidate.closeError = ioError("EIO", "Virtual read close failed");
            },
          ],
          [
            "host-only",
            ({ payload }) => {
              payload.history = [
                item("only-evidence", "retained-injection", {
                  role: "system",
                  content: "只有历史证据",
                }),
              ];
            },
          ],
        ];
        for (const [name, mutate] of cases) {
          const id = "invalid-" + name,
            goodFile = id + ".00000000-0000-4000-8000-000000000001.json",
            badFile = id + ".00000000-0000-4000-8000-000000000002.json";
          const payload = {
            ...structuredClone(goodPayload),
            sessionId: id,
            sourceSnapshot: id + ".arc-1.jsonl",
          };
          const goodBytes = Buffer.from(JSON.stringify(payload), "utf8");
          seed(join(views, goodFile), goodBytes);
          const candidate = {
            id,
            payload: structuredClone(payload),
            reference: referenceFor(id, badFile, goodBytes),
          };
          mutate(candidate);
          const bytes = candidate.bytes ?? Buffer.from(JSON.stringify(candidate.payload), "utf8");
          const file = seed(join(views, badFile), bytes);
          if (candidate.kind) file.kind = candidate.kind;
          if (!["bad-hash", "bad-size", "over-budget-ref"].includes(name)) {
            candidate.reference.hash = hash(bytes);
            candidate.reference.bytes = bytes.length;
          }
          seed(
            state.rawPath(id),
            rawRecords([
              { ts: 1, role: "user", content: "不得降级到旧真实历史" },
              referenceRecord(referenceFor(id, goodFile, goodBytes)),
              referenceRecord(candidate.reference),
            ]) + (candidate.brokenRef ?? ""),
          );
          const workersBefore = state.workers.length,
            current = manager();
          state.dirs.set(views, candidate.directoryKind ?? "directory");
          if (candidate.closeError)
            state.fault = {
              stage: "read-close",
              path: join(views, badFile),
              error: candidate.closeError,
            };
          try {
            await assert.rejects(own(current.resume(id, root)), (error) => {
              assert.ok(error instanceof ConfigError);
              if (candidate.closeError) {
                let cause = error;
                while (cause && cause !== candidate.closeError) cause = cause.cause;
                assert.equal(cause, candidate.closeError);
              }
              return true;
            });
            assert.equal(
              state.workers.length,
              workersBefore,
              name + " fails before creating a Worker",
            );
            assert.equal(current.get(id), undefined);
            assert.equal(state.handles.size, 0);
          } finally {
            state.fault = undefined;
            state.dirs.set(views, "directory");
          }
        }
        const legacyId = "legacy-without-ref";
        seed(
          state.rawPath(legacyId),
          rawRecords([
            { ts: 1, role: "user", content: "旧裸摘要", compacted: true },
            { ts: 2, role: "user", content: "最新裸摘要", compacted: true },
            { ts: 3, role: "user", content: "legacy真实尾消息" },
          ]),
        );
        assert.equal(
          (await own(history.loadModelHistory(directory, legacyId))).persistentView,
          false,
        );
        const legacyManager = manager(),
          legacy = await own(legacyManager.resume(legacyId, root));
        assert.deepEqual(legacy.history, [
          summaryAsMessage("最新裸摘要"),
          { role: "user", content: "legacy真实尾消息" },
        ]);
        await legacyManager.drain();
        assert.equal(intervals.size, 0);
      },
    );

    await t.test(
      "wx, view write or close, and ordinary ref append failures cannot adopt; serialized UTF8 overflow rejects before IO",
      async () => {
        for (const [stage, code] of [
          ["wx", "EEXIST"],
          ["write", "EIO"],
          ["write-close", "EIO"],
          ["reference", "EIO"],
        ]) {
          const id = "failure-" + stage,
            path = state.rawPath(id),
            raw = rawRecords([{ ts: 1, role: "user", content: "原历史保留" }]);
          seed(path, raw);
          const current = manager(),
            session = await own(current.resume(id, root)),
            entry = current.get(id);
          const before = session.history,
            cursor = entry.persistedMessages;
          state.inputs.set(id, structuredClone(before));
          state.outcomes.set(
            id,
            outcome([item("failed-summary", "compaction-summary", summaryAsMessage("不得采用"))]),
          );
          const error = ioError(code, "Virtual " + stage + " failed");
          state.fault = { stage, error };
          try {
            await assert.rejects(
              own(current.compact(id, "persistent fixture", { manual: true })),
              (value) => {
                assert.ok(value instanceof ConfigError);
                let cause = value;
                while (cause && cause !== error) cause = cause.cause;
                assert.equal(cause, error, "Preserve the actual IO cause");
                return true;
              },
            );
            assert.equal(session.history, before);
            assert.equal(entry.persistedMessages, cursor);
            assert.equal(state.files.get(path).bytes.toString("utf8"), raw);
            assert.equal(
              (await own(history.loadModelHistory(directory, id))).persistentView,
              false,
            );
            const orphan = [...state.files.entries()].find(
              ([file]) => dirname(file) === views && basename(file).startsWith(id + "."),
            );
            assert.ok(orphan, "Failed or unadopted views remain; there is no cleanup");
            if (stage === "wx")
              assert.equal(orphan[1].bytes.toString("utf8"), "pre-existing immutable view");
            assert.equal(state.handles.size, 0);
          } finally {
            state.fault = undefined;
          }
          await current.drain();
        }
        const operationsBefore = state.ops.length;
        // One bounded allocation: UTF16 length is below 64MiB, but serialized UTF8 exceeds it.
        const text = "🙂".repeat(view.MODEL_VIEW_MAX_BYTES / 4);
        assert.ok(text.length < view.MODEL_VIEW_MAX_BYTES);
        await assert.rejects(
          own(
            view.saveModelView(
              directory,
              "overflow",
              join(directory, "overflow.arc-1.jsonl"),
              [{ role: "user", content: "small input" }],
              [item("oversize", "user", { role: "user", content: text })],
            ),
          ),
          /64MiB/u,
        );
        assert.equal(
          state.ops.length,
          operationsBefore,
          "Reject serialized-byte overflow before filesystem boundaries",
        );
        assert.equal(intervals.size, 0);
        assert.equal(state.handles.size, 0);
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
    assert.equal(state.denied, 0);
  } finally {
    try {
      const results = await Promise.allSettled([
        ...managers.map((value) => value.drain()),
        ...owned,
      ]);
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Persistent-view fixture drain failed");
      assert.equal(state.handles.size, 0, "All virtual file handles settled and closed");
    } finally {
      intervals.clear(); // Virtual handles only; no native interval or filesystem cleanup exists.
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      if (originalDataDir === undefined) delete process.env.CODANT_DATA_DIR;
      else process.env.CODANT_DATA_DIR = originalDataDir;
      hook.deregister();
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    }
  }
});
