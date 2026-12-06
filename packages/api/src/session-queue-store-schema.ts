import type { DatabaseSync } from "node:sqlite";

// Events, content chunks and input revisions are immutable. Only derived/current state is updated.
const tables = {
  queue_meta: `CREATE TABLE queue_meta (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    schema_version INTEGER NOT NULL CHECK(schema_version=1),
    last_seq INTEGER NOT NULL CHECK(last_seq>=0)
  ) STRICT`,
  queue_sessions: `CREATE TABLE queue_sessions (
    session_id TEXT PRIMARY KEY,
    queue_version INTEGER NOT NULL CHECK(queue_version>=0)
  ) STRICT`,
  input_events: `CREATE TABLE input_events (
    seq INTEGER PRIMARY KEY CHECK(seq>0),
    session_id TEXT NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
    recorded_at INTEGER NOT NULL CHECK(recorded_at>=0),
    event_kind TEXT NOT NULL,
    queue_version INTEGER NOT NULL CHECK(queue_version>0),
    receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)),
    projection_json TEXT NOT NULL CHECK(json_valid(projection_json)),
    UNIQUE(session_id,queue_version)
  ) STRICT`,
  input_content: `CREATE TABLE input_content (
    content_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    expected_bytes INTEGER NOT NULL CHECK(expected_bytes>0 AND expected_bytes<=33554432),
    sha256 TEXT NOT NULL CHECK(length(sha256)=64)
  ) STRICT`,
  input_chunks: `CREATE TABLE input_chunks (
    content_id TEXT NOT NULL REFERENCES input_content(content_id),
    byte_offset INTEGER NOT NULL CHECK(byte_offset>=0 AND byte_offset<33554432),
    data BLOB NOT NULL CHECK(length(data)>0 AND length(data)<=16384),
    PRIMARY KEY(content_id,byte_offset)
  ) STRICT`,
  input_revisions: `CREATE TABLE input_revisions (
    input_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),
    session_id TEXT NOT NULL,
    submission_id TEXT NOT NULL UNIQUE,
    user_record_id TEXT NOT NULL,
    content_id TEXT NOT NULL REFERENCES input_content(content_id),
    origin_json TEXT NOT NULL CHECK(json_valid(origin_json)),
    PRIMARY KEY(input_id,revision)
  ) STRICT`,
  queue_items: `CREATE TABLE queue_items (
    input_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK(position>=0),
    reserved_bytes INTEGER NOT NULL CHECK(reserved_bytes>=0 AND reserved_bytes<=33554432),
    reserved_slots INTEGER NOT NULL CHECK(reserved_slots IN (0,1)),
    snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
    FOREIGN KEY(input_id,revision) REFERENCES input_revisions(input_id,revision)
  ) STRICT`,
  input_uploads: `CREATE TABLE input_uploads (
    transfer_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    input_id TEXT NOT NULL,
    content_id TEXT NOT NULL UNIQUE REFERENCES input_content(content_id),
    target_json TEXT NOT NULL CHECK(json_valid(target_json)),
    state TEXT NOT NULL CHECK(state IN ('uploading','complete','consumed','unknown','expired')),
    received_bytes INTEGER NOT NULL CHECK(received_bytes>=0 AND received_bytes<=33554432),
    reserved_bytes INTEGER NOT NULL CHECK(reserved_bytes>=0 AND reserved_bytes<=33554432),
    reserved_slots INTEGER NOT NULL CHECK(reserved_slots IN (0,1)),
    created_at INTEGER NOT NULL CHECK(created_at>=0),
    updated_at INTEGER NOT NULL CHECK(updated_at>=0)
  ) STRICT`,
};
const indexes = {
  input_events_session: "CREATE INDEX input_events_session ON input_events(session_id,seq)",
  queue_items_order: "CREATE INDEX queue_items_order ON queue_items(session_id,position,input_id)",
  input_uploads_session: "CREATE INDEX input_uploads_session ON input_uploads(session_id,state)",
};
const triggers = Object.fromEntries(
  ["input_events", "input_content", "input_chunks", "input_revisions"].flatMap((table) =>
    ["UPDATE", "DELETE"].map((action) => {
      const name = `immutable_${table}_${action.toLowerCase()}`;
      return [
        name,
        `CREATE TRIGGER ${name} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable queue history'); END`,
      ];
    }),
  ),
);
const objects: Readonly<Record<string, string>> = { ...tables, ...indexes, ...triggers };
const normalize = (sql: string): string => sql.trim().replace(/\s+/gu, " ");

export function assertEmptyQueueStore(db: DatabaseSync): void {
  if (
    db.prepare("SELECT name FROM sqlite_schema").all().length !== 0 ||
    db.prepare("PRAGMA application_id").get()?.application_id !== 0 ||
    db.prepare("PRAGMA user_version").get()?.user_version !== 0
  )
    throw new Error("Queue database initialization requires an unclaimed empty schema");
}

/** Called only by the original database owner's initialization transaction. */
export function initializeQueueStore(db: DatabaseSync): void {
  assertEmptyQueueStore(db);
  for (const sql of Object.values(objects)) db.exec(sql);
  db.exec("PRAGMA application_id=1128550705; PRAGMA user_version=1");
  db.exec("INSERT INTO queue_meta VALUES (1,1,0)");
  inspectQueueStore(db);
}

/** Reject foreign/changed schema before enabling any writes; never repair history implicitly. */
export function inspectQueueStore(db: DatabaseSync): void {
  if (
    db.prepare("PRAGMA application_id").get()?.application_id !== 1128550705 ||
    db.prepare("PRAGMA user_version").get()?.user_version !== 1
  )
    throw new Error("Queue database application or format version is unsupported");
  const actual = db.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL").all();
  if (actual.length !== Object.keys(objects).length)
    throw new Error("Queue database schema is unknown or incomplete");
  for (const row of actual) {
    if (typeof row.name !== "string" || typeof row.sql !== "string")
      throw new Error("Queue database schema identity is invalid");
    const expected = Object.hasOwn(objects, row.name) ? objects[row.name] : undefined;
    if (expected === undefined || normalize(row.sql) !== normalize(expected))
      throw new Error("Queue database schema version or structure is unsupported");
  }
  const meta = db.prepare("SELECT singleton,schema_version,last_seq FROM queue_meta").all();
  if (
    meta.length !== 1 ||
    meta[0]?.singleton !== 1 ||
    meta[0]?.schema_version !== 1 ||
    !Number.isSafeInteger(meta[0]?.last_seq) ||
    Number(meta[0]?.last_seq) < 0
  )
    throw new Error("Queue database version or event watermark is invalid");
  const journal = db
    .prepare("SELECT COUNT(*) AS count,COALESCE(MAX(seq),0) AS last FROM input_events")
    .get();
  if (
    journal === undefined ||
    journal.count !== meta[0].last_seq ||
    journal.last !== meta[0].last_seq
  )
    throw new Error("Queue database event history has an unconfirmed sequence");
}
