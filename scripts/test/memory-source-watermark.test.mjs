// DDD14 S6: actual content discovery and processing; all product IO is virtual.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("DDD14 content generations retain old jobs and acknowledge only the processed source", async (t) => {
  const packages = new URL("../../packages/", import.meta.url);
  const core = new URL("core/src/", packages);
  const allowed = new Set(
    [
      "store",
      "card-file",
      "settings",
      "search-index",
      "summary",
      "scoring",
      "jobs",
      "compaction-trace",
      "scheduler",
      "pipeline",
      "session-source",
    ].map((name) => new URL(`memory/${name}.ts`, core).href),
  );
  const key = Symbol.for("codant.ddd14.source-watermark"),
    previous = globalThis[key];
  const original = {
    now: Date.now,
    set: globalThis.setInterval,
    clear: globalThis.clearInterval,
    memory: process.env.CODANT_MEMORY,
  };
  const state = {
    denied: 0,
    loaded: new Set(),
    directories: new Set(),
    files: new Map(),
    databasePaths: new Map(),
    reads: [],
    beforeSourceRead: undefined,
  };
  const databases = new Set(),
    stores = new Set(),
    queues = new Set(),
    tasks = new Set();
  const controllers = new Set(),
    gates = new Set(),
    timers = new Set();
  const now = 50_000_000,
    workspace = resolve("/.codant-virtual-ddd14-watermark/project");
  const hash = (text) => `sha256-v1:${createHash("sha256").update(text).digest("hex")}`;
  const deny = () => {
    state.denied++;
    throw new Error("Outside source watermark fixture");
  };
  function memory() {
    const db = new DatabaseSync(":memory:");
    databases.add(db);
    return db;
  }
  function gate() {
    let release;
    const promise = new Promise((done) => {
      release = done;
    });
    const value = { promise, release };
    gates.add(value);
    return value;
  }
  function own(promise) {
    const value = promise.then(
      (result) => ({ ok: true, result }),
      (error) => ({ ok: false, error }),
    );
    tasks.add(value);
    return value;
  }
  const success = (value) => {
    assert.equal(value.ok, true, value.error?.stack);
    return value.result;
  };
  const reached = (entry, task) =>
    Promise.race([
      entry.promise,
      task.then((outcome) => {
        throw new Error("Source work settled before expected model gate", { cause: outcome.error });
      }),
    ]);
  state.exists = (path) => {
    assert.ok(state.directories.has(resolve(path)));
    return true;
  };
  state.readdir = async (path) => {
    assert.ok(state.directories.has(path));
    return [...state.files.keys()]
      .filter((name) => dirname(name) === path)
      .map((name) => basename(name));
  };
  state.lstat = async (path) => {
    const file = state.files.get(path);
    assert.ok(file, path);
    return { isFile: () => file.kind === "file", mtimeMs: file.mtime };
  };
  state.read = async (path, options) => {
    const file = state.files.get(path);
    assert.ok(file, path);
    assert.equal(file.kind, "file", "non-regular sources must never be hashed");
    assert.equal(typeof options === "string" ? options : options.encoding, "utf8");
    if (file.error !== undefined) throw file.error;
    if (typeof options !== "string") state.beforeSourceRead?.(path, options);
    const text = file.text;
    state.reads.push({ path, watermark: hash(text) });
    return text;
  };
  state.DatabaseSync = class {
    constructor(path) {
      const entry = state.databasePaths.get(path);
      assert.ok(entry, path);
      assert.equal(entry.db, undefined);
      entry.db = memory();
      return entry.db;
    }
  };
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.source-watermark")];
    const deny=()=>{s.denied++;throw new Error("Outside source watermark fixture");};`;
  const replacements = new Map([
    [
      "node:fs",
      `${shared} export const existsSync=(...a)=>s.exists(...a),mkdirSync=deny,readFileSync=deny;`,
    ],
    [
      "node:fs/promises",
      `${shared}
      export const readdir=(...a)=>s.readdir(...a),lstat=(...a)=>s.lstat(...a),readFile=(...a)=>s.read(...a);
      export const mkdir=deny,mkdtemp=deny,stat=deny,realpath=deny,writeFile=deny,rename=deny,rm=deny,copyFile=deny,appendFile=deny;`,
    ],
    [
      "node:module",
      `${shared} export const createRequire=()=>name=>{
      if(name!=="node:sqlite")return deny();return {DatabaseSync:s.DatabaseSync};};`,
    ],
    ["node:os", `${shared} export const homedir=deny;`],
    ["../bus/command-draft.js", "export class BusStorageError extends Error {}"],
    ["./workspace.js", `${shared} export const generateDiffReport=deny,logChange=deny;`],
  ]);
  const virtual = new Map(
    [...replacements].map(([name, source], i) => [
      name,
      { url: `codant:source-watermark:${i}`, source },
    ]),
  );
  const sources = new Map([...virtual.values()].map(({ url, source }) => [url, source]));
  globalThis[key] = state;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        const replacement = virtual.get(specifier);
        if (replacement) return { url: replacement.url, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        if (specifier !== "node:path" && specifier !== "node:crypto")
          throw new Error("Unaudited source watermark import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(packages.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited source watermark source: " + url);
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
  Date.now = () => now;
  process.env.CODANT_MEMORY = "on";
  globalThis.setInterval = (_callback, delay) => {
    assert.equal(delay, 300_000);
    const timer = {
      unrefs: 0,
      unref() {
        this.unrefs++;
        return this;
      },
    };
    timers.add(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    assert.ok(timers.has(timer));
    assert.equal(timer.unrefs, 1);
    timers.delete(timer);
  };
  try {
    const { JobQueue, MIGRATIONS, runMigrations } = await import(new URL("memory/jobs.ts", core));
    const { MemoryStore } = await import(new URL("memory/store.ts", core));
    const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
    const { MemoryScheduler, MEMORY_JOB_KIND: kind } = await import(
      new URL("memory/scheduler.ts", core)
    );
    const exitKind = "memory-session-exit";
    const answer = () => ({ text: "[]", finishReason: "stop", toolCalls: [], usage: {} });
    const user = (content) => JSON.stringify({ role: "user", content }) + "\r\n";
    const header =
      JSON.stringify({
        role: "system",
        name: "codant_session_context",
        version: 1,
        workspaceRoot: workspace,
      }) + "\r\n";
    function fixture(label, name, text) {
      const root = resolve(`/.codant-virtual-ddd14-watermark/${label}`),
        dir = join(root, "sessions"),
        path = join(dir, name);
      state.directories.add(root);
      state.directories.add(dir);
      const entry = { db: undefined };
      state.databasePaths.set(join(root, "memory.db"), entry);
      state.files.set(path, { text, mtime: now - 600_001, kind: "file" });
      const store = new MemoryStore(root);
      stores.add(store);
      for (const method of [
        "save",
        "saveAutomatic",
        "update",
        "forget",
        "validateAutomatic",
        "resolveConflict",
        "ratchet",
        "pruneByUsage",
      ])
        Object.defineProperty(store, method, { value: deny });
      assert.equal(store.hasProcessed("fixture-never-processed"), false);
      const db = entry.db,
        queue = new JobQueue(db);
      queues.add(queue);
      const controller = new AbortController();
      controllers.add(controller);
      const f = {
        root,
        dir,
        path,
        name,
        store,
        db,
        queue,
        requests: [],
        reply: answer,
        rows: (jobKind = kind) =>
          db.prepare("SELECT * FROM jobs WHERE kind=? ORDER BY rowid").all(jobKind),
        processed: () =>
          db
            .prepare("SELECT rowid AS original_rowid,* FROM processed WHERE session_file=?")
            .get(name),
        setText: (value) => {
          state.files.get(path).text = value;
        },
      };
      const bound = { alias: "fixed-no-network" };
      const pipeline = new MemoryPipeline({
        store,
        signal: controller.signal,
        modelClient: {
          async bind() {
            return bound;
          },
          adapterFor(model) {
            assert.equal(model, bound);
            return {
              async complete(_model, request) {
                assert.deepEqual(request.tools, []);
                assert.ok(request.signal instanceof AbortSignal);
                f.requests.push(request);
                return f.reply(request);
              },
            };
          },
        },
      });
      f.pipeline = pipeline;
      f.scheduler = new MemoryScheduler({
        queue,
        processor: pipeline,
        store,
        signal: controller.signal,
      });
      f.tick = () => own(f.scheduler.tick(dir, false));
      return f;
    }

    await t.test(
      "v4 adds only nullable watermark and repairs false version four without changing old records",
      () => {
        for (const version of [3, 4]) {
          const db = memory();
          for (const migration of MIGRATIONS.slice(0, 3)) db.exec(migration.sql);
          db.exec("CREATE TABLE schema_version(version INTEGER NOT NULL)");
          db.prepare("INSERT INTO schema_version VALUES (?)").run(version);
          db.exec(`INSERT INTO processed VALUES ('legacy.jsonl',123);
          INSERT INTO jobs VALUES ('legacy','old-key','failed',NULL,NULL,0,'old-watermark',12,34);`);
          const oldVersion = db.prepare("SELECT rowid,* FROM schema_version").all();
          const oldJob = db.prepare("SELECT rowid,* FROM jobs").all();
          const oldProcessed = db
            .prepare("SELECT rowid,session_file,processed_at FROM processed")
            .all();
          runMigrations(db);
          assert.deepEqual(
            db.prepare("SELECT rowid,session_file,processed_at FROM processed").all(),
            oldProcessed,
          );
          assert.equal(
            db.prepare("SELECT source_watermark FROM processed").get().source_watermark,
            null,
          );
          assert.deepEqual(db.prepare("SELECT rowid,* FROM jobs").all(), oldJob);
          const columns = db.prepare("PRAGMA table_info(processed)").all();
          assert.equal(columns.filter(({ name }) => name === "source_watermark").length, 1);
          assert.equal(columns.find(({ name }) => name === "source_watermark").notnull, 0);
          const versions = db.prepare("SELECT rowid,* FROM schema_version").all();
          assert.deepEqual(versions.slice(0, oldVersion.length), oldVersion);
          assert.deepEqual(
            versions.map(({ version }) => version),
            version === 3 ? [3, 4] : [4],
          );
          db.prepare("UPDATE processed SET source_watermark=?").run(
            hash("previously confirmed text"),
          );
          const confirmed = db.prepare("SELECT rowid,* FROM processed").all();
          runMigrations(db);
          assert.deepEqual(db.prepare("SELECT rowid,* FROM processed").all(), confirmed);
          assert.deepEqual(db.prepare("SELECT rowid,* FROM schema_version").all(), versions);
        }
      },
    );

    await t.test(
      "changed generations stop before models and later acknowledgments retain the read version",
      async () => {
        const sized = (end) => "x".repeat(1_993 - end.length) + end;
        const a = header + Array.from({ length: 8 }, (_, i) => user(sized(`OLD_${i}`))).join("");
        const b = a + user(sized("B_RECENT_END")),
          c = b + user(sized("C_RECENT_END"));
        const f = fixture("versions", "same.jsonl", a),
          entered = gate(),
          release = gate();
        const link = join(f.dir, "linked.jsonl"),
          fresh = join(f.dir, "fresh.jsonl"),
          locked = join(f.dir, "locked.jsonl");
        state.files.set(link, { text: a, mtime: now - 600_001, kind: "link" });
        state.files.set(fresh, { text: a, mtime: now - 600_000, kind: "file" });
        state.files.set(locked, {
          text: a,
          mtime: now - 600_001,
          kind: "file",
          error: Object.assign(new Error("fixture unreadable source"), { code: "EACCES" }),
        });
        f.queue.enqueue(kind, "previous-persisted.jsonl");
        const prior = f.queue.claim(kind);
        assert.equal(f.queue.complete(kind, prior.job_key, prior.ownership_token), true);
        const persisted = f.rows()[0];
        const keyA = JSON.stringify({ version: 1, name: f.name, watermark: hash(a) });
        state.beforeSourceRead = (path) => {
          assert.equal(path, f.path);
          f.setText(b);
          state.beforeSourceRead = undefined;
        };
        const obsolete = success(await f.tick());
        assert.deepEqual(obsolete, { enqueued: 1, done: 0, failed: 1, pruned: 0 });
        assert.equal(f.requests.length, 0);
        assert.equal(f.processed(), undefined);
        const old = f.rows().find(({ job_key }) => job_key === keyA);
        assert.equal(old.status, "failed");
        assert.equal(old.retry_remaining, 0);
        assert.equal(old.input_watermark, null);
        assert.equal(old.ownership_token, null);
        assert.equal(old.lease_until, null);
        assert.deepEqual(await f.store.listUnprocessed(f.dir), [f.name]);

        f.reply = async () => {
          entered.release();
          await release.promise;
          return answer();
        };
        const processing = f.tick();
        await reached(entered, processing);
        const transcriptB = f.requests[0].messages[1].content.slice("会话记录：\n".length);
        assert.ok(transcriptB.length <= 12_000);
        assert.ok(transcriptB.endsWith("B_RECENT_END"));
        assert.ok(!transcriptB.includes("OLD_0"));
        f.setText(c);
        release.release();
        assert.equal(success(await processing).done, 1);
        assert.equal(f.processed().source_watermark, hash(b));
        const jobB = f
          .rows()
          .find(
            (row) => row.job_key.startsWith("{") && JSON.parse(row.job_key).watermark === hash(b),
          );
        assert.equal(jobB.status, "done");
        assert.equal(jobB.input_watermark, hash(b));
        assert.equal(f.store.hasProcessed(f.name, hash(b)), true);
        assert.equal(f.store.hasProcessed(f.name, hash(c)), false);
        assert.deepEqual(
          f.rows().find(({ job_key }) => job_key === keyA),
          old,
        );
        assert.deepEqual((await f.pipeline.listPending(f.dir)).map(JSON.parse), [
          { version: 1, name: f.name, watermark: hash(c) },
        ]);
        f.reply = answer;
        assert.equal(success(await f.tick()).done, 1);
        const transcriptC = f.requests[1].messages[1].content.slice("会话记录：\n".length);
        assert.ok(transcriptC.length <= 12_000);
        assert.ok(transcriptC.endsWith("C_RECENT_END"));
        assert.equal(f.processed().source_watermark, hash(c));
        const jobC = f
          .rows()
          .find(
            (row) => row.job_key.startsWith("{") && JSON.parse(row.job_key).watermark === hash(c),
          );
        assert.equal(jobC.input_watermark, hash(c));
        assert.equal(jobC.retry_remaining, 3);
        assert.equal(f.rows().length, 4);
        assert.deepEqual(
          f.rows().find(({ job_key }) => job_key === keyA),
          old,
        );
        assert.deepEqual(f.rows()[0], persisted);
        assert.deepEqual(await f.pipeline.listPending(f.dir), []);
        assert.equal(state.files.get(f.path).mtime, now - 600_001);
        assert.ok(state.files.get(f.path).text.startsWith(a));
        assert.equal(state.files.get(f.path).text, c);
        assert.ok(!state.reads.some(({ path }) => path === link || path === fresh));
        assert.equal(f.store.hasProcessed("locked.jsonl"), false);
        state.files.get(locked).error = undefined;
        assert.deepEqual(
          (await f.pipeline.listPending(f.dir)).map((value) => JSON.parse(value)),
          [{ version: 1, name: "locked.jsonl", watermark: hash(a) }],
        );
        assert.deepEqual(f.rows()[0], persisted);
      },
    );

    await t.test(
      "failed content stays failed while new content, literal legacy names and exits retain their own identity",
      async () => {
        const initial = header + user("请保留现有项目中长期稳定的命名和文件约定。"),
          appended = initial + user("本次增加了另一条值得记住的新约定。");
        const f = fixture("failures", "failed.jsonl", initial);
        const failure = new Error("fixed ordinary model failure");
        f.reply = () => {
          throw failure;
        };
        assert.equal(success(await f.tick()).failed, 3);
        assert.equal(f.requests.length, 3);
        const old = f.rows()[0];
        assert.equal(old.status, "failed");
        assert.equal(old.retry_remaining, 0);
        assert.equal(old.input_watermark, null);
        assert.equal(f.processed(), undefined);
        assert.equal(success(await f.tick()).failed, 0);
        assert.equal(f.requests.length, 3);
        assert.deepEqual(f.rows(), [old]);
        f.setText(appended);
        f.reply = answer;
        assert.equal(success(await f.tick()).done, 1);
        assert.equal(f.requests.length, 4);
        assert.equal(f.rows().length, 2);
        assert.deepEqual(f.rows()[0], old);
        assert.equal(f.rows()[1].retry_remaining, 3);
        assert.equal(f.rows()[1].input_watermark, hash(appended));

        const legacy = fixture("legacy", "{legacy}.jsonl", initial);
        legacy.store.markProcessed(legacy.name);
        const unknown = legacy.processed();
        assert.equal(unknown.source_watermark, null);
        assert.equal(legacy.store.hasProcessed(legacy.name), true);
        assert.equal(legacy.store.hasProcessed(legacy.name, hash(initial)), false);
        legacy.queue.enqueue(kind, legacy.name);
        assert.equal(success(await legacy.tick()).done, 2);
        assert.equal(legacy.requests.length, 1);
        assert.equal(legacy.processed().original_rowid, unknown.original_rowid);
        assert.equal(legacy.processed().source_watermark, hash(initial));
        const legacyRow = legacy.rows().find(({ job_key }) => job_key === legacy.name);
        assert.equal(legacyRow.status, "done");
        assert.equal(legacyRow.input_watermark, hash(initial));
        assert.ok(legacy.rows().every((row) => row.input_watermark === hash(initial)));
        legacy.scheduler.enqueueExit(legacy.name, workspace);
        assert.equal(success(await legacy.tick()).done, 1);
        assert.equal(legacy.requests.length, 1);
        const exit = legacy.rows(exitKind)[0];
        assert.equal(exit.status, "done");
        assert.equal(exit.input_watermark, hash(initial));
        const confirmed = legacy.processed();
        legacy.scheduler.enqueueExit(
          legacy.name,
          resolve("/.codant-virtual-ddd14-watermark/other-owner"),
        );
        assert.equal(success(await legacy.tick()).failed, 3);
        assert.equal(legacy.requests.length, 1);
        const rejected = legacy.rows(exitKind)[1];
        assert.equal(rejected.status, "failed");
        assert.equal(rejected.input_watermark, null);
        assert.deepEqual(legacy.processed(), confirmed);
        assert.deepEqual(legacy.rows(exitKind)[0], exit);
        assert.equal(state.files.get(legacy.path).text, initial);
        assert.equal(state.files.get(f.path).text, appended);
      },
    );
    assert.equal(state.denied, 0);
    assert.equal(timers.size, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    for (const controller of controllers) controller.abort(new Error("fixture final settlement"));
    for (const value of gates) value.release();
    await Promise.allSettled([...tasks]);
    const failures = [];
    try {
      timers.clear();
      for (const owner of [...queues, ...stores]) {
        try {
          owner.close();
        } catch (error) {
          failures.push(error);
        }
      }
      for (const db of databases) {
        try {
          if (db.isOpen) db.close();
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      Date.now = original.now;
      globalThis.setInterval = original.set;
      globalThis.clearInterval = original.clear;
      if (original.memory === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = original.memory;
      try {
        hook.deregister();
      } finally {
        if (previous === undefined) delete globalThis[key];
        else globalThis[key] = previous;
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "In-memory source fixture close failed");
  }
});
