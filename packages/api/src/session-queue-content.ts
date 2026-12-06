import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { INPUT_QUEUE_PAGE_BYTES, queuedInputSnapshotSchema } from "./session-queue-protocol.js";

export interface QueueContentDescriptor {
  contentId: string;
  sessionId: string;
  bytes: number;
  sha256: string;
}

const MAX_CONTENT_CHUNKS = 4096;

function descriptor(
  contentId: unknown,
  sessionId: unknown,
  bytes: unknown,
  sha256: unknown,
): QueueContentDescriptor {
  const shape = queuedInputSnapshotSchema.shape;
  return {
    contentId: shape.sessionId.parse(contentId),
    sessionId: shape.sessionId.parse(sessionId),
    bytes: shape.contentBytes.parse(bytes),
    sha256: shape.contentSha256.parse(sha256),
  };
}

function metadata(db: DatabaseSync, sessionId: string, contentId: string): QueueContentDescriptor {
  queuedInputSnapshotSchema.shape.sessionId.parse(sessionId);
  queuedInputSnapshotSchema.shape.sessionId.parse(contentId);
  const row = db
    .prepare("SELECT expected_bytes,sha256 FROM input_content WHERE session_id=? AND content_id=?")
    .get(sessionId, contentId);
  if (row === undefined) throw new Error("Original queue content is unavailable for this session");
  return descriptor(contentId, sessionId, row.expected_bytes, row.sha256);
}

function validChunk(data: unknown): data is Uint8Array {
  return (
    data instanceof Uint8Array && data.byteLength > 0 && data.byteLength <= INPUT_QUEUE_PAGE_BYTES
  );
}

/** The caller supplies the original owner's synchronous transaction. No replacement writes. */
export function insertQueueContent(db: DatabaseSync, content: QueueContentDescriptor): void {
  if (!db.isTransaction)
    throw new Error("Queue content insertion requires its original transaction");
  const value = descriptor(content.contentId, content.sessionId, content.bytes, content.sha256);
  db.prepare(
    "INSERT INTO input_content (content_id,session_id,expected_bytes,sha256) VALUES (?,?,?,?)",
  ).run(value.contentId, value.sessionId, value.bytes, value.sha256);
}

export function appendQueueContent(
  db: DatabaseSync,
  sessionId: string,
  contentId: string,
  offset: number,
  data: Uint8Array,
): number {
  if (!db.isTransaction) throw new Error("Queue content append requires its original transaction");
  if (!Number.isSafeInteger(offset) || offset < 0 || !validChunk(data))
    throw new Error("Queue chunk offset or byte length is invalid");
  const content = metadata(db, sessionId, contentId);
  if (offset + data.byteLength > content.bytes)
    throw new Error("Queue chunk exceeds its declared content");
  const chunk = Buffer.from(data);
  let received = 0,
    count = 0;
  for (const row of db
    .prepare(
      "SELECT byte_offset,length(data) AS bytes FROM input_chunks WHERE content_id=? ORDER BY byte_offset",
    )
    .iterate(contentId)) {
    if (
      ++count > MAX_CONTENT_CHUNKS ||
      row.byte_offset !== received ||
      typeof row.bytes !== "number" ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 1 ||
      row.bytes > INPUT_QUEUE_PAGE_BYTES ||
      received + row.bytes > content.bytes
    )
      throw new Error("Original queue chunks are not a bounded contiguous sequence");
    received += row.bytes;
  }
  if (offset < received) {
    const original = db
      .prepare("SELECT data FROM input_chunks WHERE content_id=? AND byte_offset=?")
      .get(contentId, offset)?.data;
    if (!validChunk(original) || Buffer.compare(original, chunk) !== 0)
      throw new Error("Queue chunk retry differs from its immutable original");
    return received;
  }
  if (offset !== received) throw new Error("Queue chunk would leave a gap");
  if (count >= MAX_CONTENT_CHUNKS) throw new Error("Queue content has too many chunks");
  db.prepare("INSERT INTO input_chunks (content_id,byte_offset,data) VALUES (?,?,?)").run(
    contentId,
    offset,
    chunk,
  );
  return received + chunk.byteLength;
}

/** Hash each original chunk without assembling a full body in memory. */
export function verifyQueueContent(
  db: DatabaseSync,
  sessionId: string,
  contentId: string,
): QueueContentDescriptor {
  const content = metadata(db, sessionId, contentId);
  const hash = createHash("sha256");
  let received = 0,
    count = 0;
  for (const row of db
    .prepare("SELECT byte_offset,data FROM input_chunks WHERE content_id=? ORDER BY byte_offset")
    .iterate(contentId)) {
    if (
      ++count > MAX_CONTENT_CHUNKS ||
      row.byte_offset !== received ||
      !validChunk(row.data) ||
      received + row.data.byteLength > content.bytes
    )
      throw new Error("Original queue chunks are not a bounded contiguous sequence");
    hash.update(row.data);
    received += row.data.byteLength;
  }
  if (received !== content.bytes || hash.digest("hex") !== content.sha256)
    throw new Error("Original queue content length or SHA-256 is unconfirmed");
  return content;
}

/** Read immutable revisions directly, including revisions superseded by the current projection. */
export function pageQueueContent(
  db: DatabaseSync,
  sessionId: string,
  inputId: string,
  revision: number,
  sha256: string,
  offset: number,
  limit: number,
): { data: Buffer; totalBytes: number; nextOffset?: number } {
  const shape = queuedInputSnapshotSchema.shape;
  shape.sessionId.parse(sessionId);
  shape.inputId.parse(inputId);
  shape.revision.parse(revision);
  shape.contentSha256.parse(sha256);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > INPUT_QUEUE_PAGE_BYTES
  )
    throw new Error("Queue content page offset or limit is invalid");
  const row = db
    .prepare(
      `SELECT c.content_id,c.expected_bytes,c.sha256 FROM input_revisions r
      JOIN input_content c ON c.content_id=r.content_id
      WHERE r.session_id=? AND r.input_id=? AND r.revision=? AND c.session_id=? AND c.sha256=?`,
    )
    .get(sessionId, inputId, revision, sessionId, sha256);
  if (row === undefined) throw new Error("Original queue revision or content identity changed");
  const content = descriptor(row.content_id, sessionId, row.expected_bytes, row.sha256);
  if (offset >= content.bytes) throw new Error("Queue content page is outside the original body");
  const end = Math.min(content.bytes, offset + limit);
  const data = Buffer.alloc(end - offset);
  let cursor = offset,
    previousEnd: number | undefined,
    count = 0;
  for (const chunk of db
    .prepare(
      "SELECT byte_offset,data FROM input_chunks WHERE content_id=? AND byte_offset<? AND byte_offset+length(data)>? ORDER BY byte_offset",
    )
    .iterate(content.contentId, end, offset)) {
    if (
      ++count > MAX_CONTENT_CHUNKS ||
      typeof chunk.byte_offset !== "number" ||
      !Number.isSafeInteger(chunk.byte_offset) ||
      chunk.byte_offset < 0 ||
      chunk.byte_offset > cursor ||
      (previousEnd !== undefined && chunk.byte_offset !== previousEnd) ||
      !validChunk(chunk.data) ||
      chunk.byte_offset + chunk.data.byteLength > content.bytes
    )
      throw new Error("Original queue page chunks are invalid or discontinuous");
    previousEnd = chunk.byte_offset + chunk.data.byteLength;
    const next = Math.min(end, previousEnd);
    if (next <= cursor) throw new Error("Original queue page chunks overlap");
    data.set(
      chunk.data.subarray(cursor - chunk.byte_offset, next - chunk.byte_offset),
      cursor - offset,
    );
    cursor = next;
  }
  if (cursor !== end) throw new Error("Original queue content page is incomplete");
  return {
    data,
    totalBytes: content.bytes,
    ...(end < content.bytes ? { nextOffset: end } : {}),
  };
}
