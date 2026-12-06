// DDD14 S4: real SQLite migrations and owners; every database is :memory:.
// No native product filesystem operations, queue execution, models, or cleanup scripts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("DDD14 migrations preserve old data and commit schema with versions", async (t) => {
  const packages = new URL("../../packages/", import.meta.url);
  const core = new URL("core/src/", packages);
  const allowed = new Set(
    [
      "jobs",
      "compaction-trace",
      "store",
      "card-file",
      "settings",
      "search-index",
      "summary",
      "scoring",
    ].map((name) => new URL(`memory/${name}.ts`, core).href),
  );
  const key = Symbol.for("codant.ddd14.migrations");
  const previous = globalThis[key];
  const state = { denied: 0, loaded: new Set(), directories: new Set(), open: undefined };
  const databases = new Set();
  const owners = new Set();
  const opened = [];
  const memory = () => {
    const db = new DatabaseSync(":memory:");
    databases.add(db);
    return db;
  };
  const snapshot = (db) => {
    const schema = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name")
      .all();
    const rows = {};
    for (const name of [
      "schema_version",
      "cards",
      "cards_fts",
      "processed",
      "jobs",
      "compaction_checkpoints",
      "compaction_trace",
      "sqlite_sequence",
    ]) {
      if (schema.some((item) => item.type === "table" && item.name === name))
        rows[name] = db
          .prepare(`SELECT rowid AS original_rowid, * FROM ${name} ORDER BY rowid`)
          .all();
    }
    return { schema, rows };
  };
  // Intercept only specified SQL boundaries; every other statement runs in native SQLite.
  function observe(db, boundary = () => {}, operations = []) {
    return new Proxy(db, {
      get(target, name) {
        if (name === "exec")
          return (sql) => {
            operations.push(sql);
            boundary("exec", sql, []);
            return target.exec(sql);
          };
        if (name === "prepare")
          return (sql) => {
            const statement = target.prepare(sql);
            return new Proxy(statement, {
              get(query, member) {
                if (member === "run")
                  return (...args) => {
                    boundary("run", sql, args);
                    return query.run(...args);
                  };
                const value = Reflect.get(query, member, query);
                return typeof value === "function" ? value.bind(query) : value;
              },
            });
          };
        if (name === "close")
          return () => {
            boundary("close", "", []);
            target.close();
          };
        const value = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  state.exists = (path) => {
    assert.equal(resolve(path), state.open.root);
    return state.directories.has(resolve(path));
  };
  state.mkdir = (path, options) => {
    assert.equal(resolve(path), state.open.root);
    assert.deepEqual(options, { recursive: true });
    state.directories.add(resolve(path));
  };
  state.DatabaseSync = class {
    constructor(path) {
      const plan = state.open;
      assert.equal(path, join(plan.root, "memory.db"));
      const db = memory();
      const entry = { db, operations: [], closeCalls: 0, beforeClose: undefined };
      opened.push(entry);
      return observe(
        db,
        (method, sql, args) => {
          if (method === "close") {
            entry.closeCalls++;
            entry.beforeClose = snapshot(db);
          }
          plan.boundary?.(method, sql, args);
        },
        entry.operations,
      );
    }
  };
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.migrations")];
    const deny=()=>{s.denied++;throw new Error("Outside migrations fixture");};`;
  const replacements = new Map([
    [
      "node:fs",
      `${shared}
      export const existsSync=(...a)=>s.exists(...a),mkdirSync=(...a)=>s.mkdir(...a);
      export const readFileSync=deny;`,
    ],
    [
      "node:fs/promises",
      `${shared}
      export const mkdir=deny,mkdtemp=deny,readdir=deny,stat=deny,lstat=deny,realpath=deny;
      export const readFile=deny,writeFile=deny,rename=deny,rm=deny,unlink=deny,copyFile=deny;`,
    ],
    [
      "node:module",
      `${shared}
      export const createRequire=()=>name=>{
        if(name!=="node:sqlite") return deny();
        return {DatabaseSync:s.DatabaseSync};
      };`,
    ],
    ["node:os", `${shared} export const homedir=deny;`],
  ]);
  const virtual = new Map(
    [...replacements].map(([name, source], i) => [name, { url: `codant:migrations:${i}`, source }]),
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
          throw new Error("Unaudited migrations import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(packages.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited migrations source: " + url);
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
  try {
    const { runMigrations, MIGRATIONS, JobQueue, CompactionAudit } = await import(
      new URL("memory/jobs.ts", core)
    );
    const { MemoryStore } = await import(new URL("memory/store.ts", core));
    function versions(db, values) {
      db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL)");
      for (const value of values) db.prepare("INSERT INTO schema_version VALUES (?)").run(value);
    }
    const readVersions = (db) =>
      db
        .prepare("SELECT version FROM schema_version ORDER BY rowid")
        .all()
        .map(({ version }) => version);
    function seed(db) {
      db.exec(MIGRATIONS[0].sql);
      db.exec(MIGRATIONS[1].sql);
      db.exec(`INSERT INTO cards VALUES (
        'old-id','project-old','topic','project','保留标题',8,7,'created','modified',
        'old.jsonl',1,'virtual-card.md',42);
        INSERT INTO cards_fts(title,content) VALUES ('保留标题','原文索引');
        INSERT INTO processed VALUES ('old.jsonl',111);
        INSERT INTO jobs VALUES ('fixture','old-job','running','old-owner',333,2,'watermark',1,2);
        INSERT INTO compaction_checkpoints VALUES (7,'old-session','manual',100,20,40,8,12,9,'model',3);
        INSERT INTO compaction_trace VALUES (9,'old-session','原始记录','旧投影',4);`);
    }
    function complete(db) {
      const columns = db
        .prepare("PRAGMA table_info(cards)")
        .all()
        .map(({ name }) => name);
      for (const name of ["status", "replaced_by", "usage_count"])
        assert.ok(columns.includes(name), name);
      assert.ok(
        db
          .prepare("PRAGMA index_list(cards)")
          .all()
          .some(({ name }) => name === "idx_cards_status"),
      );
      for (const name of ["processed", "jobs", "compaction_checkpoints", "compaction_trace"])
        assert.ok(
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name),
        );
    }

    await t.test(
      "fresh and partial old versions repair once without replacing historical rows",
      () => {
        const fresh = memory();
        runMigrations(fresh);
        complete(fresh);
        assert.deepEqual(readVersions(fresh), [1, 2, 3, 4]);
        const initial = snapshot(fresh);
        runMigrations(fresh);
        assert.deepEqual(snapshot(fresh), initial);

        const legacy = memory();
        versions(legacy, [0, 1, 2, 1, 3]);
        seed(legacy);
        legacy.exec("ALTER TABLE cards ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
        legacy.exec("UPDATE cards SET status='superseded'");
        const before = snapshot(legacy);
        runMigrations(legacy);
        complete(legacy);
        const after = snapshot(legacy);
        for (const [name, rows] of Object.entries(before.rows)) {
          if (name === "cards") {
            const actual = after.rows.cards[0];
            for (const [field, value] of Object.entries(rows[0]))
              assert.equal(actual[field], value);
            assert.equal(actual.replaced_by, null);
            assert.equal(actual.usage_count, 0);
          } else if (name === "processed") {
            assert.deepEqual(
              after.rows[name].map(({ source_watermark, ...original }) => {
                assert.equal(source_watermark, null);
                return original;
              }),
              rows,
            );
          } else if (name === "schema_version") {
            assert.deepEqual(after.rows[name].slice(0, rows.length), rows);
            assert.equal(after.rows[name].at(-1).version, 4);
          } else assert.deepEqual(after.rows[name], rows, name);
        }
        runMigrations(legacy);
        assert.deepEqual(snapshot(legacy), after);

        // Version zero must not become the repeatedly selected first-row migration cursor.
        for (const version of [0, 3]) {
          const partial = memory();
          versions(partial, [version]);
          if (version === 3) partial.exec(MIGRATIONS[0].sql);
          runMigrations(partial);
          complete(partial);
          assert.deepEqual(readVersions(partial), version === 0 ? [0, 1, 2, 3, 4] : [3, 4]);
          const repaired = snapshot(partial);
          runMigrations(partial);
          assert.deepEqual(snapshot(partial), repaired);
        }
      },
    );

    await t.test(
      "DDL/version failures roll back; invalid and nested versions never change caller data",
      () => {
        for (const failurePoint of ["ddl", "version"]) {
          const db = memory();
          versions(db, [1]);
          seed(db);
          const before = snapshot(db),
            failure = new Error(`fixture ${failurePoint} failure`);
          const operations = [];
          const wrapped = observe(
            db,
            (method, sql, args) => {
              if (
                (failurePoint === "ddl" &&
                  method === "exec" &&
                  sql.startsWith("ALTER TABLE cards ADD COLUMN usage_count")) ||
                (failurePoint === "version" &&
                  method === "run" &&
                  sql.startsWith("INSERT INTO schema_version") &&
                  args[0] === 3)
              )
                throw failure;
            },
            operations,
          );
          assert.throws(
            () => runMigrations(wrapped),
            (error) => error === failure,
          );
          assert.equal(operations.at(-1), "ROLLBACK");
          assert.deepEqual(snapshot(db), before);
        }
        for (const invalid of [-1, 1.5, 5, "bad-version"]) {
          const db = memory();
          versions(db, [1, invalid]);
          const before = snapshot(db);
          assert.throws(() => runMigrations(db), /版本损坏或高于当前支持版本/);
          assert.deepEqual(snapshot(db), before);
        }
        const caller = memory();
        versions(caller, [0]);
        caller.exec("BEGIN");
        caller.prepare("INSERT INTO schema_version VALUES (?)").run(2);
        const pending = snapshot(caller),
          operations = [];
        assert.throws(() => runMigrations(observe(caller, undefined, operations)), /transaction/i);
        assert.deepEqual(operations, ["BEGIN IMMEDIATE"]);
        assert.deepEqual(snapshot(caller), pending);
        caller.exec("COMMIT");
        assert.deepEqual(readVersions(caller), [0, 2]);

        const db = memory(),
          failure = new Error("fixture migration failure");
        const rollback = new Error("fixture rollback failure");
        try {
          assert.throws(
            () =>
              runMigrations(
                observe(db, (method, sql) => {
                  if (method === "exec" && sql.startsWith("ALTER TABLE cards")) throw failure;
                  if (method === "exec" && sql === "ROLLBACK") throw rollback;
                }),
              ),
            (error) => {
              assert.ok(error instanceof AggregateError);
              assert.equal(error.cause, failure);
              assert.deepEqual(error.errors, [failure, rollback]);
              return true;
            },
          );
        } finally {
          // This fixture owns the surviving in-memory transaction; no caller transaction is touched.
          db.exec("ROLLBACK");
        }
        assert.deepEqual(snapshot(db), { schema: [], rows: {} });
      },
    );

    await t.test(
      "actual Queue, Audit and Store open centrally and close on migration failure",
      () => {
        for (const kind of ["queue", "audit", "store"]) {
          const open = () => {
            const owner =
              kind === "queue"
                ? JobQueue.open(state.open.root)
                : kind === "audit"
                  ? CompactionAudit.open(state.open.root)
                  : new MemoryStore(state.open.root);
            owners.add(owner);
            return owner;
          };
          const probe = (owner) =>
            kind === "queue"
              ? owner.pendingCount()
              : kind === "audit"
                ? owner.count("old-session")
                : owner.hasProcessed("old.jsonl");
          state.open = { root: resolve(`/.codant-virtual-ddd14-migrations/${kind}-success`) };
          const owner = open();
          assert.equal(probe(owner), kind === "store" ? false : 0);
          const success = opened.at(-1),
            count = opened.length;
          complete(success.db);
          assert.deepEqual(readVersions(success.db), [1, 2, 3, 4]);
          assert.equal(probe(owner), kind === "store" ? false : 0);
          assert.equal(opened.length, count);
          assert.deepEqual(success.operations.slice(0, 2), [
            "PRAGMA journal_mode=WAL",
            "BEGIN IMMEDIATE",
          ]);
          owner.close();
          owner.close();
          assert.equal(success.closeCalls, 1);
          assert.equal(success.db.isOpen, false);

          const failure = new Error(`fixture ${kind} migration failure`);
          state.open = {
            root: resolve(`/.codant-virtual-ddd14-migrations/${kind}-failure`),
            boundary(method, sql) {
              if (method === "exec" && sql.startsWith("ALTER TABLE cards ADD COLUMN usage_count"))
                throw failure;
            },
          };
          assert.throws(
            () => probe(open()),
            (error) => error === failure,
          );
          const failed = opened.at(-1);
          assert.equal(opened.length, count + 1);
          assert.equal(failed.closeCalls, 1);
          assert.equal(failed.db.isOpen, false);
          assert.equal(failed.operations.at(-1), "ROLLBACK");
          assert.deepEqual(failed.beforeClose, { schema: [], rows: {} });
        }
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    const failures = [];
    try {
      for (const owner of owners) {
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
      try {
        hook.deregister();
      } finally {
        if (previous === undefined) delete globalThis[key];
        else globalThis[key] = previous;
      }
    }
    if (failures.length) throw new AggregateError(failures, "In-memory fixture close failed");
  }
});
