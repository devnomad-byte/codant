import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { TaskStore } from "../src/bus/task-store.js";
import { TASK_STORE_DDL } from "../src/bus/task-store-schema.js";

function fixture(sql?: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "codant-task-open-")), "tasks.sqlite");
  if (sql !== undefined) {
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }
  return path;
}

function snapshot(path: string): unknown {
  const directory = join(path, "..");
  return readdirSync(directory)
    .sort()
    .map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(join(directory, name)))
        .digest("hex"),
    ]);
}

function rejectedUnchanged(path: string): void {
  const before = snapshot(path);
  expect(() => new TaskStore(path)).toThrow();
  expect(snapshot(path)).toEqual(before);
}

const meta = "INSERT INTO meta VALUES (1, 1, 0, 0);";

describe("TaskStore real SQLite opening", () => {
  it.each([false, true])("initializes and reopens a file (empty=%s)", (empty) => {
    const path = fixture();
    if (empty) writeFileSync(path, "");
    const store = new TaskStore(path);
    expect(store.watermarks).toEqual({ lastJournalSeq: 0, lastBusSeq: 0 });
    store.close();
    store.close();
    expect(() => store.watermarks).toThrow(/closed/i);
    expect(readFileSync(path).subarray(0, 16).toString()).toBe("SQLite format 3\0");
    const reopened = new TaskStore(path);
    try {
      expect(reopened.watermarks).toEqual({ lastJournalSeq: 0, lastBusSeq: 0 });
    } finally {
      reopened.close();
    }
  });

  it.each([":memory:", "relative.sqlite"])("rejects non-file path %s", (path) => {
    expect(() => new TaskStore(path)).toThrow(/absolute/i);
  });

  it("requires an existing parent and preserves the SQLite error cause", () => {
    const path = join(fixture(), "missing", "tasks.sqlite");
    expect(() => new TaskStore(path)).toThrow(
      expect.objectContaining({ cause: expect.any(Error) }),
    );
  });

  it("recognizes independent watermarks and permits additional ordinary tables and indexes", () => {
    const path = fixture(
      TASK_STORE_DDL +
        `
      INSERT INTO meta VALUES (1, 1, 1, 2);
      INSERT INTO journal VALUES (1, 1, 0, 'test', '{}');
      INSERT INTO bus_events VALUES (1, 1, '{}'), (2, 1, '{}');
      CREATE TABLE fixture_note (value TEXT);
      CREATE UNIQUE INDEX fixture_note_unique ON fixture_note(value);
    `,
    );
    const store = new TaskStore(path);
    try {
      expect(store.watermarks).toEqual({ lastJournalSeq: 1, lastBusSeq: 2 });
    } finally {
      store.close();
    }
  });

  it.each([
    ["unrelated", "CREATE TABLE unrelated (value TEXT)"],
    ["same-name fake", "CREATE TABLE meta (schemaVersion INTEGER)"],
    ["missing column", TASK_STORE_DDL.replace("facts TEXT NOT NULL", "other TEXT NOT NULL") + meta],
    ["missing not null", TASK_STORE_DDL.replace("facts TEXT NOT NULL", "facts TEXT") + meta],
    ["wrong type", TASK_STORE_DDL.replace("facts TEXT NOT NULL", "facts BLOB NOT NULL") + meta],
    ["missing check", TASK_STORE_DDL.replace(" CHECK (schemaVersion = 1)", "") + meta],
    ["not strict", TASK_STORE_DDL.replace(" STRICT", "") + meta],
    ["view", TASK_STORE_DDL + meta + "CREATE VIEW extra AS SELECT * FROM meta"],
    [
      "trigger",
      TASK_STORE_DDL + meta + "CREATE TRIGGER extra AFTER INSERT ON tasks BEGIN SELECT 1; END",
    ],
    [
      "required table index",
      TASK_STORE_DDL + meta + "CREATE UNIQUE INDEX unexpected_command_unique ON journal(command)",
    ],
    ["missing meta", TASK_STORE_DDL],
    [
      "wrong version",
      TASK_STORE_DDL + "PRAGMA ignore_check_constraints=ON; INSERT INTO meta VALUES (1,2,0,0)",
    ],
    [
      "extra meta",
      TASK_STORE_DDL +
        meta +
        "PRAGMA ignore_check_constraints=ON; INSERT INTO meta VALUES (2,1,0,0)",
    ],
    [
      "unsafe watermarks",
      TASK_STORE_DDL +
        "PRAGMA ignore_check_constraints=ON; INSERT INTO meta VALUES (1,1,9007199254740992,0)",
    ],
    ["mismatched watermarks", TASK_STORE_DDL + "INSERT INTO meta VALUES (1,1,1,0)"],
    [
      "journal gap",
      TASK_STORE_DDL +
        "INSERT INTO meta VALUES (1,1,2,0); INSERT INTO journal VALUES (2,1,0,'test','{}')",
    ],
    [
      "event gap",
      TASK_STORE_DDL +
        "INSERT INTO meta VALUES (1,1,1,2); INSERT INTO journal VALUES (1,1,0,'test','{}'); INSERT INTO bus_events VALUES (2,1,'{}')",
    ],
    [
      "orphan event",
      TASK_STORE_DDL +
        "PRAGMA foreign_keys=OFF; INSERT INTO meta VALUES (1,1,0,1); INSERT INTO bus_events VALUES (1,1,'{}')",
    ],
  ])("rejects %s without touching the file set", (_name, sql) => {
    rejectedUnchanged(fixture(sql));
  });

  it.each([
    "UPDATE meta SET schemaVersion=2",
    "UPDATE meta SET lastJournalSeq=-1",
    "UPDATE meta SET lastBusSeq=9007199254740992",
    "INSERT INTO journal VALUES (0, 1, 0, 'test', '{}')",
    "INSERT INTO journal VALUES (1, 1, -1, 'test', '{}')",
    "INSERT INTO journal VALUES (1, 1, 0, '', '{}')",
    "INSERT INTO journal VALUES (1, 1, 0, 'test', NULL)",
    "INSERT INTO bus_events VALUES (1, 1, '{}')",
    "INSERT INTO tasks VALUES (NULL, '{}', NULL)",
    "INSERT INTO tasks VALUES ('task', '{}', -1)",
    "INSERT INTO signals VALUES ('signal', NULL)",
    "INSERT INTO agents VALUES (NULL, '{}')",
  ])("enforces native constraints: %s", (sql) => {
    const path = fixture();
    new TaskStore(path).close();
    const db = new DatabaseSync(path);
    try {
      expect(() => db.exec(sql)).toThrow();
    } finally {
      db.close();
    }
  });

  it.each(["truncated", "magic", "read-wal", "write-wal", "future"])(
    "rejects %s headers",
    (kind) => {
      const path = fixture();
      new TaskStore(path).close();
      const bytes = readFileSync(path);
      if (kind === "magic") bytes[0] = 0;
      if (kind === "read-wal") bytes[19] = 2;
      if (kind === "write-wal") bytes[18] = 2;
      if (kind === "future") bytes[18] = 3;
      writeFileSync(path, kind === "truncated" ? bytes.subarray(0, 99) : bytes);
      rejectedUnchanged(path);
    },
  );

  it.each([
    ["missing", "-wal"],
    ["missing", "-shm"],
    ["missing", "-journal"],
    ["empty", "-wal"],
    ["empty", "-shm"],
    ["empty", "-journal"],
    ["known", "-wal"],
    ["known", "-shm"],
    ["unknown", "-wal"],
    ["unknown", "-shm"],
    ["unknown", "-journal"],
  ])("rejects %s database with %s untouched", (kind, suffix) => {
    const path = fixture(kind === "unknown" ? "CREATE TABLE unrelated (value TEXT)" : undefined);
    if (kind === "empty") writeFileSync(path, "");
    if (kind === "known") new TaskStore(path).close();
    writeFileSync(path + suffix, "fixture sidecar");
    rejectedUnchanged(path);
  });

  it("rejects actual WAL files and leaves their sidecars untouched", () => {
    const path = fixture();
    const writer = new DatabaseSync(path);
    try {
      writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE unrelated (value TEXT)");
      rejectedUnchanged(path);
    } finally {
      writer.close();
    }
  });

  it("refuses hot rollback recovery requiring writes during read-only identification", () => {
    const path = fixture();
    new TaskStore(path).close();
    const journal = Buffer.alloc(1024);
    Buffer.from("d9d505f920a163d7", "hex").copy(journal);
    writeFileSync(path + "-journal", journal);
    const before = snapshot(path);
    expect(() => new TaskStore(path)).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({ message: expect.stringMatching(/readonly/i) }),
      }),
    );
    expect(snapshot(path)).toEqual(before);
  });

  it("fails closed on a real write lock and can reopen after the owner releases it", () => {
    const path = fixture();
    new TaskStore(path).close();
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec("BEGIN IMMEDIATE");
      expect(() => new TaskStore(path)).toThrow(
        expect.objectContaining({ cause: expect.any(Error) }),
      );
      blocker.exec("ROLLBACK");
      new TaskStore(path).close();
      blocker.exec("BEGIN EXCLUSIVE; ROLLBACK");
    } finally {
      blocker.close();
    }
  });
});
