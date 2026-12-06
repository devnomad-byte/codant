import type { DatabaseSync } from "node:sqlite";

import type { SessionInputSource } from "@codant/core/ant";
import { normalizeLocalDriveLetter } from "@codant/core/runtime-paths";

import { assertSameQueueOrigin, readQueueFact } from "./session-queue-facts.js";
import { queuedInputSnapshotSchema } from "./session-queue-protocol.js";
import type { QueuedInputSnapshot } from "./session-queue-protocol.js";

const SAVED_QUEUE_PAGE_SIZE = 20;

function comparableSavedSource(source: SessionInputSource): SessionInputSource {
  // VS Code spells the drive letter in lowercase. Directory names, including junction aliases
  // in case-sensitive directories, still belong to the exact original logical path.
  return {
    ...source,
    path: normalizeLocalDriveLetter(source.path),
    physical: normalizeLocalDriveLetter(source.physical),
  };
}

/** The original admission fact authorizes each item separately, including items in the same session. */
export function readSavedQueueItem(
  db: DatabaseSync,
  root: Omit<SessionInputSource, "sessionId">,
  sessionId: string,
  inputId: string,
  sequence?: number,
): QueuedInputSnapshot | undefined {
  const origin = readQueueFact(db, sessionId, inputId, undefined, sequence)?.origin;
  if (origin === undefined) return undefined;
  try {
    assertSameQueueOrigin(
      { ...origin, source: comparableSavedSource(origin.source) },
      { version: 1, source: comparableSavedSource({ ...root, sessionId }) },
    );
  } catch {
    return undefined;
  }

  const item = db
    .prepare(
      `SELECT i.revision,i.snapshot_json,r.submission_id,c.sha256,c.expected_bytes
       FROM queue_items i JOIN input_revisions r ON r.input_id=i.input_id AND r.revision=i.revision AND r.session_id=i.session_id
       JOIN input_content c ON c.content_id=r.content_id AND c.session_id=i.session_id
       WHERE i.session_id=? AND i.input_id=?`,
    )
    .get(sessionId, inputId);
  if (
    item === undefined ||
    typeof item.snapshot_json !== "string" ||
    Buffer.byteLength(item.snapshot_json) > 65536
  )
    throw new Error("Saved queue projection is missing or outside its bounds");
  const snapshot = queuedInputSnapshotSchema.parse(JSON.parse(item.snapshot_json));
  if (
    snapshot.sessionId !== sessionId ||
    snapshot.inputId !== inputId ||
    snapshot.revision !== item.revision ||
    snapshot.submissionId !== item.submission_id ||
    snapshot.contentSha256 !== item.sha256 ||
    snapshot.contentBytes !== item.expected_bytes
  )
    throw new Error("Saved queue projection does not match its original revision");
  return snapshot;
}

export function readSavedQueuePage(
  db: DatabaseSync,
  root: Omit<SessionInputSource, "sessionId">,
  after: number,
  offlineSession?: { readonly sessionId: string | null },
): { entries: QueuedInputSnapshot[]; nextAfter?: number } {
  // The live scan advances over raw events, even when none on a page belong to the workspace.
  const rows = offlineSession
    ? db
        .prepare(
          `SELECT seq,session_id,event_kind,json_extract(receipt_json,'$.input.inputId') AS input_id
           FROM input_events WHERE seq>? AND event_kind='input' AND (? IS NULL OR session_id=?)
           ORDER BY seq LIMIT ?`,
        )
        .all(after, offlineSession.sessionId, offlineSession.sessionId, SAVED_QUEUE_PAGE_SIZE + 1)
    : db
        .prepare(
          `SELECT seq,session_id,event_kind,CASE WHEN event_kind='input'
           THEN json_extract(receipt_json,'$.input.inputId') END AS input_id
           FROM input_events WHERE seq>? ORDER BY seq LIMIT ?`,
        )
        .all(after, SAVED_QUEUE_PAGE_SIZE + 1);
  const entries: QueuedInputSnapshot[] = [];
  let next = after;
  for (const row of rows.slice(0, SAVED_QUEUE_PAGE_SIZE)) {
    if (typeof row.seq !== "number" || !Number.isSafeInteger(row.seq) || row.seq <= next)
      throw new Error("Saved queue event position is invalid");
    next = row.seq;
    if (row.event_kind !== "input") continue;
    const originalSession = queuedInputSnapshotSchema.shape.sessionId.parse(row.session_id);
    const inputId = queuedInputSnapshotSchema.shape.inputId.parse(row.input_id);
    const entry = readSavedQueueItem(db, root, originalSession, inputId, next);
    if (entry !== undefined) entries.push(entry);
  }
  return { entries, ...(rows.length > SAVED_QUEUE_PAGE_SIZE ? { nextAfter: next } : {}) };
}
