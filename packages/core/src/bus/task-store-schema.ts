import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

export interface TaskStoreReadDb {
  prepare(sql: string): {
    all(...args: SQLInputValue[]): Record<string, SQLOutputValue>[];
    get(...args: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  };
}

const safe = "BETWEEN 0 AND 9007199254740991";
const identity = "INTEGER NOT NULL PRIMARY KEY CHECK (seq BETWEEN 1 AND 9007199254740991)";
const projection = { id: "TEXT NOT NULL PRIMARY KEY", payload: "TEXT NOT NULL" };
const tables = {
  meta: {
    id: "INTEGER NOT NULL PRIMARY KEY CHECK (id = 1)",
    schemaVersion: "INTEGER NOT NULL CHECK (schemaVersion = 1)",
    lastJournalSeq: `INTEGER NOT NULL CHECK (lastJournalSeq ${safe})`,
    lastBusSeq: `INTEGER NOT NULL CHECK (lastBusSeq ${safe})`,
  },
  journal: {
    seq: identity,
    schemaVersion: "INTEGER NOT NULL CHECK (schemaVersion = 1)",
    recordedAt: `INTEGER NOT NULL CHECK (recordedAt ${safe})`,
    command: "TEXT NOT NULL CHECK (length(command) > 0)",
    facts: "TEXT NOT NULL",
  },
  bus_events: {
    seq: identity,
    journalSeq: "INTEGER NOT NULL REFERENCES journal(seq)",
    payload: "TEXT NOT NULL",
  },
  tasks: { ...projection, terminalRecordedAt: `INTEGER CHECK (terminalRecordedAt ${safe})` },
  signals: projection,
  agents: projection,
};
const ddl = Object.entries(tables).map(
  ([name, fields]) =>
    `CREATE TABLE ${name} (${Object.entries(fields)
      .map(([key, rule]) => `${key} ${rule}`)
      .join(", ")}) STRICT`,
);
export const TASK_STORE_DDL = ddl.join(";\n") + ";";

export interface TaskStoreWatermarks {
  lastJournalSeq: number;
  lastBusSeq: number;
}

export function readWatermarks(db: TaskStoreReadDb): TaskStoreWatermarks {
  const rows = db.prepare("SELECT * FROM meta").all();
  const meta = rows[0];
  if (
    rows.length !== 1 ||
    !meta ||
    meta.id !== 1 ||
    meta.schemaVersion !== 1 ||
    !Number.isSafeInteger(meta.lastJournalSeq) ||
    Number(meta.lastJournalSeq) < 0 ||
    !Number.isSafeInteger(meta.lastBusSeq) ||
    Number(meta.lastBusSeq) < 0
  ) {
    throw new Error("Invalid task store version or watermarks");
  }
  return { lastJournalSeq: Number(meta.lastJournalSeq), lastBusSeq: Number(meta.lastBusSeq) };
}

/** Transaction guard: validate required layout without scanning historical rows. */
export function inspectTaskStoreLayout(db: TaskStoreReadDb): TaskStoreWatermarks {
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_schema").all();
  const canonical = (sql: string): string => sql.replace(/\s+/g, "").toLowerCase();
  Object.entries(tables).forEach(([name, fields], index) => {
    const table = objects.find((entry) => entry.name === name && entry.type === "table");
    if (typeof table?.sql !== "string" || canonical(table.sql) !== canonical(ddl[index] ?? "")) {
      throw new Error(`Unrecognized task store table '${name}'`);
    }
    const columns = db.prepare(`PRAGMA table_xinfo(${name})`).all();
    const expected = Object.entries(fields);
    if (
      columns.length !== expected.length ||
      expected.some(([key, rule], column) => {
        const actual = columns[column];
        return (
          actual?.name !== key ||
          actual.type !== rule.split(" ")[0] ||
          actual.pk !== Number(rule.includes("PRIMARY KEY")) ||
          actual.notnull !== Number(rule.includes("NOT NULL")) ||
          actual.hidden !== 0
        );
      })
    )
      throw new Error(`Invalid task store columns '${name}'`);
  });
  return readWatermarks(db);
}

/** Opening additionally rejects unknown executable schema and inconsistent history. */
export function inspectTaskStore(db: TaskStoreReadDb): TaskStoreWatermarks {
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema").all();
  if (
    objects.some(
      (entry) =>
        entry.type === "trigger" ||
        entry.type === "view" ||
        (entry.type === "index" &&
          entry.sql !== null &&
          typeof entry.tbl_name === "string" &&
          Object.hasOwn(tables, entry.tbl_name)) ||
        (typeof entry.sql === "string" && /^CREATE VIRTUAL TABLE/i.test(entry.sql)),
    )
  ) {
    throw new Error("Unexpected task store namespace");
  }
  const watermarks = inspectTaskStoreLayout(db);
  for (const [table, watermark] of [
    ["journal", watermarks.lastJournalSeq],
    ["bus_events", watermarks.lastBusSeq],
  ] as const) {
    const row = db
      .prepare(`SELECT COUNT(*) AS count, MIN(seq) AS first, MAX(seq) AS last FROM ${table}`)
      .get();
    if (
      row?.count !== watermark ||
      (row.last ?? 0) !== watermark ||
      row.first !== (watermark === 0 ? null : 1)
    )
      throw new Error(`Invalid ${table} sequence`);
  }
  if (db.prepare("PRAGMA foreign_key_check(bus_events)").all().length > 0) {
    throw new Error("Orphan task store event");
  }
  return watermarks;
}
