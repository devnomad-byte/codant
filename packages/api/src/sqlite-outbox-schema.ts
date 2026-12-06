import type { DatabaseSync } from "node:sqlite";

const APPLICATION_ID = 1129267800;
const TABLE = `CREATE TABLE outbox_items (
  operation_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  phase TEXT NOT NULL CHECK(phase IN ('saved','attempted','refused')),
  bytes INTEGER NOT NULL CHECK(bytes>0 AND bytes<=33619968),
  envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json)),
  envelope_sha256 TEXT NOT NULL CHECK(length(envelope_sha256)=64),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
  attempt_json TEXT CHECK(attempt_json IS NULL OR json_valid(attempt_json)),
  refusal TEXT CHECK(refusal IS NULL OR refusal IN ('not_sent','rejected')),
  CHECK(bytes=length(CAST(envelope_json AS BLOB)))
) STRICT`;
const INDEX =
  "CREATE INDEX outbox_session_order ON outbox_items(session_id,created_at,operation_id)";
const normalize = (sql: string): string => sql.trim().replace(/\s+/gu, " ");

/** Called under the same BEGIN IMMEDIATE as initialization or opening inspection. */
export function inspectSqliteOutboxSchema(db: DatabaseSync): void {
  const application = db.prepare("PRAGMA application_id").get()?.application_id;
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const rows = db
    .prepare("SELECT name,type,sql FROM main.sqlite_schema WHERE sql IS NOT NULL")
    .all();
  if (rows.length === 0 && application === 0 && version === 0) {
    db.exec(TABLE);
    db.exec(INDEX);
    db.exec(`PRAGMA application_id=${APPLICATION_ID}`);
    db.exec("PRAGMA user_version=1");
  } else {
    if (application !== APPLICATION_ID || version !== 1 || rows.length !== 2)
      throw new Error("本地保稿库版本或结构不兼容，原库保留。");
    const expected = new Map([
      ["outbox_items", ["table", TABLE]],
      ["outbox_session_order", ["index", INDEX]],
    ]);
    for (const row of rows) {
      if (
        typeof row.name !== "string" ||
        typeof row.type !== "string" ||
        typeof row.sql !== "string"
      )
        throw new Error("本地保稿库结构无法确认。");
      const match = expected.get(row.name);
      if (
        match === undefined ||
        match[0] !== row.type ||
        normalize(match[1] ?? "") !== normalize(row.sql)
      )
        throw new Error("本地保稿库含未知结构，原库保留。");
    }
  }
}
