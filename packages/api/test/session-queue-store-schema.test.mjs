// Real schema SQL in a strictly in-memory SQLite database. No path-based database or cleanup.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, SourceTextModule } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
assert.equal(ts.version, "5.9.3");
const raw = readFileSync(new URL("../src/session-queue-store-schema.ts", import.meta.url), "utf8");
const code = ts.transpileModule(raw, {
  fileName: "session-queue-store-schema.ts",
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
}).outputText;
const module = new SourceTextModule(code, {
  context: createContext({}, { codeGeneration: { strings: false, wasm: false } }),
  importModuleDynamically() {
    assert.fail("Dynamic import forbidden");
  },
});
await module.link((name) => {
  assert.fail("Unexpected schema runtime import: " + name);
});
await module.evaluate({ timeout: 1000 });
const { initializeQueueStore, inspectQueueStore, assertEmptyQueueStore } = module.namespace;
function memory() {
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  db.exec(
    "PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON",
  );
  return db;
}

test("S2c schema initializes atomically, rejects a second initialization and preserves immutable content", () => {
  const db = memory();
  try {
    assertEmptyQueueStore(db);
    db.exec("BEGIN IMMEDIATE");
    initializeQueueStore(db);
    db.exec("COMMIT");
    inspectQueueStore(db);
    assert.throws(() => initializeQueueStore(db), /unclaimed empty/);
    db.prepare("INSERT INTO input_content VALUES (?,?,?,?)").run("C", "S", 3, "a".repeat(64));
    db.prepare("INSERT INTO input_chunks VALUES (?,?,?)").run("C", 0, Buffer.from("old"));
    assert.throws(
      () =>
        db
          .prepare("UPDATE input_chunks SET data=? WHERE content_id=?")
          .run(Buffer.from("new"), "C"),
      /Immutable queue history/,
    );
    assert.throws(
      () =>
        db
          .prepare("INSERT OR REPLACE INTO input_chunks VALUES (?,?,?)")
          .run("C", 0, Buffer.from("new")),
      /Immutable queue history/,
    );
    assert.equal(
      Buffer.from(
        db.prepare("SELECT data FROM input_chunks WHERE content_id=?").get("C").data,
      ).toString(),
      "old",
    );
    assert.throws(
      () => db.prepare("INSERT INTO input_chunks VALUES (?,?,?)").run("C", 3, Buffer.alloc(16385)),
      /CHECK constraint/,
    );
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO input_events VALUES (?,?,?,?,?,?,?,?,?)").run(
      1,
      "S",
      "OP",
      "b".repeat(64),
      1,
      "accepted",
      1,
      "{}",
      "{}",
    );
    db.exec("UPDATE queue_meta SET last_seq=1");
    inspectQueueStore(db);
    db.exec("ROLLBACK");
    inspectQueueStore(db);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM input_events").get().count, 0);
  } finally {
    db.close();
  } // :memory: releases memory only; there is no on-disk journal.
});

test("S2c foreign headers/schema and gaps in original event history fail without repair", () => {
  for (const setup of [
    "PRAGMA user_version=99",
    "PRAGMA application_id=99",
    "CREATE TABLE foreign_data(value TEXT)",
  ]) {
    const db = memory();
    try {
      db.exec(setup);
      assert.throws(() => assertEmptyQueueStore(db), /unclaimed empty/);
      assert.throws(() => initializeQueueStore(db), /unclaimed empty/);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name='queue_meta'").get()
          .count,
        0,
      );
    } finally {
      db.close();
    }
  }
  const db = memory();
  try {
    initializeQueueStore(db);
    db.prepare("INSERT INTO input_events VALUES (?,?,?,?,?,?,?,?,?)").run(
      2,
      "S",
      "OP",
      "c".repeat(64),
      1,
      "accepted",
      1,
      "{}",
      "{}",
    );
    db.exec("UPDATE queue_meta SET last_seq=2");
    assert.throws(() => inspectQueueStore(db), /unconfirmed sequence/);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM input_events").get().count, 1);
  } finally {
    db.close();
  }
});
