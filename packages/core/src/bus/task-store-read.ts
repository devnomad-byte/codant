import { parseAuditEvent } from "./audit-event.js";
import type { BusEvent } from "./events.js";
import { decodeFacts, parseProjectionRow } from "./journal.js";
import type { InternalFact, ProjectionRow } from "./journal.js";
import { readWatermarks } from "./task-store-schema.js";
import type { TaskStoreReadDb } from "./task-store-schema.js";

export interface JournalEntry {
  schemaVersion: 1;
  journalSeq: number;
  recordedAt: number;
  command: string;
  facts: InternalFact[];
}

export const projectionTables = { task: "tasks", signal: "signals", agent: "agents" } as const;
export interface ScannedProjection {
  rowid: number;
  projection: ProjectionRow;
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}
function pageArgs(start: number, limit: number, minimum: number): void {
  if (!integer(start, minimum) || !integer(limit, 1) || limit > 1024) {
    throw new Error("Invalid task store page arguments");
  }
}
function completePage(
  rows: Record<string, unknown>[],
  fromSeq: number,
  limit: number,
  watermark: number,
): void {
  const expected = fromSeq > watermark ? 0 : Math.min(limit, watermark - fromSeq + 1);
  if (rows.length !== expected || rows.some((row, index) => row.seq !== fromSeq + index)) {
    throw new Error("Incomplete task store history page");
  }
}

function projectionTable(kind: ProjectionRow["kind"]): string {
  if (!Object.hasOwn(projectionTables, kind)) throw new Error("Invalid projection identity");
  return projectionTables[kind];
}
function decodeProjection(
  kind: ProjectionRow["kind"],
  stored: Record<string, unknown>,
): ProjectionRow {
  if (
    typeof stored.id !== "string" ||
    stored.id.length === 0 ||
    typeof stored.payload !== "string"
  ) {
    throw new Error("Invalid projection row");
  }
  const row = parseProjectionRow({
    kind,
    value: JSON.parse(stored.payload),
    ...(kind === "task" && stored.terminalRecordedAt !== null
      ? { terminalRecordedAt: stored.terminalRecordedAt }
      : {}),
  });
  if (row.value.id !== stored.id) throw new Error("Projection identity mismatch");
  return row;
}

export function getProjection(
  db: TaskStoreReadDb,
  kind: ProjectionRow["kind"],
  id: string,
): ProjectionRow | undefined {
  const table = projectionTable(kind);
  if (typeof id !== "string" || id.length === 0) throw new Error("Invalid projection identity");
  const stored = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
  if (!stored) return undefined;
  if (stored.id !== id) throw new Error("Projection identity mismatch");
  return decodeProjection(kind, stored);
}

export function scanProjections(
  db: TaskStoreReadDb,
  kind: ProjectionRow["kind"],
  afterRowid: number,
  limit: number,
): ScannedProjection[] {
  const table = projectionTable(kind);
  pageArgs(afterRowid, limit, 0);
  // Nonpositive rowids would otherwise be hidden behind the initial cursor of zero.
  const minimum = db.prepare(`SELECT MIN(rowid) AS minimum FROM ${table}`).get()?.minimum;
  if (minimum !== null && !integer(minimum, 1)) throw new Error("Invalid projection rowid");
  return db
    .prepare(`SELECT rowid, * FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT ?`)
    .all(afterRowid, limit)
    .map((stored) => {
      if (!integer(stored.rowid, 1)) throw new Error("Invalid projection rowid");
      return { rowid: stored.rowid, projection: decodeProjection(kind, stored) };
    });
}

export function readJournal(db: TaskStoreReadDb, fromSeq: number, limit: number): JournalEntry[] {
  pageArgs(fromSeq, limit, 1);
  const { lastJournalSeq } = readWatermarks(db);
  const rows = db
    .prepare("SELECT * FROM journal WHERE seq>=? ORDER BY seq LIMIT ?")
    .all(fromSeq, limit);
  completePage(rows, fromSeq, limit, lastJournalSeq);
  return rows.map((row) => {
    if (
      row.schemaVersion !== 1 ||
      !integer(row.seq, 1) ||
      !integer(row.recordedAt, 0) ||
      typeof row.command !== "string" ||
      row.command.length === 0 ||
      typeof row.facts !== "string"
    ) {
      throw new Error("Invalid task store journal row");
    }
    return {
      schemaVersion: 1,
      journalSeq: row.seq,
      recordedAt: row.recordedAt,
      command: row.command,
      facts: decodeFacts(row.facts).facts,
    };
  });
}

export function readEvents(db: TaskStoreReadDb, fromSeq: number, limit: number): BusEvent[] {
  pageArgs(fromSeq, limit, 1);
  const { lastBusSeq, lastJournalSeq } = readWatermarks(db);
  const rows = db
    .prepare(
      "SELECT e.*, j.seq AS ownerSeq FROM bus_events e LEFT JOIN journal j ON j.seq=e.journalSeq WHERE e.seq>=? ORDER BY e.seq LIMIT ?",
    )
    .all(fromSeq, limit);
  completePage(rows, fromSeq, limit, lastBusSeq);
  return rows.map((row) => {
    if (
      !integer(row.journalSeq, 1) ||
      row.journalSeq > lastJournalSeq ||
      row.ownerSeq !== row.journalSeq ||
      typeof row.payload !== "string"
    )
      throw new Error("Invalid task store event owner or payload");
    const event = parseAuditEvent(JSON.parse(row.payload));
    if (event.seq !== row.seq) throw new Error("Task store event identity mismatch");
    return event;
  });
}
