import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { SessionInputSource } from "@codant/core/ant";
import { sessionSubmissionSchema } from "@codant/core/bus";
import {
  sessionGuidanceSourceSchema,
  sessionHistoryCheckpointSchema,
  sessionGuidanceAdoptionSchema,
} from "@codant/core/session-guidance";
import type { SessionGuidanceSource } from "@codant/core/session-guidance";

import {
  INPUT_QUEUE_SESSION_ITEMS,
  queuedInputSnapshotSchema,
  sessionQueueMutationResponseSchema,
} from "./session-queue-protocol.js";
import type { QueueJournalOperation } from "./session-queue-journal.js";

const rootPath = z
  .string()
  .min(1)
  .max(32768)
  .refine((value) => !value.includes("\0"));
const sourceSchema: z.ZodType<SessionInputSource> = z
  .strictObject({
    sessionId: queuedInputSnapshotSchema.shape.sessionId,
    path: rootPath,
    physical: rootPath,
    key: rootPath,
    entity: z.string().min(1).max(256).optional(),
  })
  .transform((value) => ({ ...value, entity: value.entity }));

export const queueInputOriginSchema = z.strictObject({
  version: z.literal(1),
  source: sourceSchema,
});
const dispatchSchema = z.strictObject({
  version: z.literal(1),
  submission: sessionSubmissionSchema,
  origin: queueInputOriginSchema,
});
/** Internal adoption evidence, never a transferable capability or a model message. */
export const queueGuidanceFactSchema = z
  .strictObject({
    source: sessionGuidanceSourceSchema,
    base: sessionHistoryCheckpointSchema,
    adoption: sessionGuidanceAdoptionSchema.optional(),
  })
  .refine(
    ({ source, base, adoption }) =>
      source.activity.sessionId === base.sessionId &&
      (adoption === undefined ||
        (JSON.stringify(adoption.source) === JSON.stringify(source) &&
          JSON.stringify(adoption.base) === JSON.stringify(base))),
    "Guidance evidence must bind the original source and confirmed history prefix",
  );
export const queueProjectionSchema = z
  .strictObject({
    snapshot: queuedInputSnapshotSchema,
    position: z.int().min(0),
    reservedBytes: z.int().min(0),
    reservedSlots: z.union([z.literal(0), z.literal(1)]),
    origin: queueInputOriginSchema.optional(),
    dispatch: dispatchSchema.optional(),
    guidance: queueGuidanceFactSchema.optional(),
  })
  .refine(
    (value) => value.reservedBytes === (value.reservedSlots ? value.snapshot.contentBytes : 0),
    "Queue reservation must match its complete content",
  );
export type QueueProjection = z.infer<typeof queueProjectionSchema>;
export type QueueInputOrigin = z.infer<typeof queueInputOriginSchema>;
export type QueueDispatchFact = z.infer<typeof dispatchSchema>;
export type QueueGuidanceFact = z.infer<typeof queueGuidanceFactSchema>;
export class QueueFactReadError extends Error {}

/** Uses the UUID allocated in the original revision transaction; never invents a recovery ID. */
export function readQueueGuidanceSource(
  db: DatabaseSync,
  sessionId: string,
  inputId: string,
  revision: number,
): SessionGuidanceSource | undefined {
  queuedInputSnapshotSchema.shape.sessionId.parse(sessionId);
  queuedInputSnapshotSchema.shape.inputId.parse(inputId);
  queuedInputSnapshotSchema.shape.revision.parse(revision);
  try {
    const row = db
      .prepare(
        `SELECT r.user_record_id,r.origin_json,r.submission_id,
        c.session_id AS content_session,c.sha256,c.expected_bytes
        FROM input_revisions r JOIN input_content c ON c.content_id=r.content_id
        WHERE r.session_id=? AND r.input_id=? AND r.revision=?`,
      )
      .get(sessionId, inputId, revision);
    if (typeof row?.origin_json !== "string" || Buffer.byteLength(row.origin_json) > 65536)
      throw new Error("Original guidance revision is unavailable or exceeds its metadata budget");
    const input = queuedInputSnapshotSchema.parse(JSON.parse(row.origin_json));
    if (
      input.sessionId !== sessionId ||
      input.inputId !== inputId ||
      input.revision !== revision ||
      input.submissionId !== row.submission_id ||
      input.contentSha256 !== row.sha256 ||
      input.contentBytes !== row.expected_bytes ||
      row.content_session !== sessionId
    )
      throw new Error("Original guidance identity or content differs from its immutable revision");
    // A valid ordinary revision is not corrupted merely because a candidate asks to steer it.
    if (input.mode !== "steer") return undefined;
    if (input.target?.sessionId !== sessionId)
      throw new Error("Original guidance target is missing or belongs to another session");
    return sessionGuidanceSourceSchema.parse({
      kind: "codant-guidance",
      version: 1,
      inputId,
      revision,
      contentSha256: input.contentSha256,
      userRecordId: row.user_record_id,
      activity: input.target,
    });
  } catch (cause) {
    throw new QueueFactReadError("Original guidance source is unconfirmed", { cause });
  }
}

/** Entity evidence never grants permission; a missing entity cannot prove the original root. */
export function assertSameQueueOrigin(
  original: QueueInputOrigin | undefined,
  current: QueueInputOrigin,
): void {
  if (
    original === undefined ||
    original.source.entity === undefined ||
    current.source.entity === undefined ||
    original.version !== current.version ||
    (["sessionId", "path", "physical", "key", "entity"] as const).some(
      (key) => original.source[key] !== current.source[key],
    )
  )
    throw new Error("Original queue source is missing, changed or unconfirmed");
}

function assertScope(
  kind: string,
  sessionId: string,
  inputId: string,
  item: QueueProjection,
): void {
  const snapshot = item.snapshot;
  if (snapshot.sessionId !== sessionId) throw new Error("Queue fact belongs to another session");
  if (
    item.origin !== undefined &&
    (kind !== "input" ||
      snapshot.inputId !== inputId ||
      snapshot.revision !== 1 ||
      item.origin.source.sessionId !== sessionId)
  )
    throw new Error("Queue origin must belong to its original input event");
  if (
    item.dispatch !== undefined &&
    (kind !== "dispatching" ||
      snapshot.inputId !== inputId ||
      snapshot.delivery !== "dispatching" ||
      item.dispatch.submission.sessionId !== sessionId ||
      item.dispatch.submission.submissionId !== snapshot.submissionId ||
      item.dispatch.origin.source.sessionId !== sessionId)
  )
    throw new Error("Queue dispatch must identify its original input revision and submission");
  const guidance = item.guidance;
  if (
    guidance !== undefined &&
    (kind !== "adoption" ||
      snapshot.inputId !== inputId ||
      snapshot.mode !== "steer" ||
      guidance.source.activity.sessionId !== sessionId ||
      guidance.source.inputId !== inputId ||
      guidance.source.revision !== snapshot.revision ||
      guidance.source.contentSha256 !== snapshot.contentSha256 ||
      JSON.stringify(guidance.source.activity) !== JSON.stringify(snapshot.target))
  )
    throw new Error("Guidance evidence must identify the original input revision and Task");
}

/** One returned event, with bounded parsing; JSON lookup over history is not constant-time. */
export function readQueueFact(
  db: DatabaseSync,
  sessionId: string,
  inputId: string,
  revision?: number,
  expectedSequence?: number,
): QueueProjection | undefined {
  queuedInputSnapshotSchema.shape.sessionId.parse(sessionId);
  queuedInputSnapshotSchema.shape.inputId.parse(inputId);
  if (revision !== undefined) queuedInputSnapshotSchema.shape.revision.parse(revision);
  try {
    const kind = revision === undefined ? "input" : "dispatching";
    const row = db
      .prepare(
        `SELECT seq,session_id,operation_id,event_kind,queue_version,receipt_json,projection_json
       FROM input_events WHERE session_id=? AND event_kind=?
       AND json_extract(receipt_json,'$.input.inputId')=?
       ${revision === undefined ? "" : "AND json_extract(receipt_json,'$.input.revision')=?"}
       ORDER BY seq LIMIT 1`,
      )
      .get(sessionId, kind, inputId, ...(revision === undefined ? [] : [revision]));
    if (row === undefined) return undefined;
    if (
      (expectedSequence !== undefined && row.seq !== expectedSequence) ||
      row.session_id !== sessionId ||
      row.event_kind !== kind ||
      typeof row.receipt_json !== "string" ||
      Buffer.byteLength(row.receipt_json) > 65536 ||
      typeof row.projection_json !== "string" ||
      Buffer.byteLength(row.projection_json) > 2 * 1024 * 1024
    )
      throw new Error("Original queue fact envelope is invalid or exceeds its budget");
    const receipt = sessionQueueMutationResponseSchema.parse(JSON.parse(row.receipt_json));
    if (
      receipt.operationId !== row.operation_id ||
      receipt.queueVersion !== row.queue_version ||
      receipt.input.sessionId !== sessionId ||
      receipt.input.inputId !== inputId ||
      (revision !== undefined && receipt.input.revision !== revision)
    )
      throw new Error("Original queue fact receipt does not match its event");
    const items = z
      .array(queueProjectionSchema)
      .min(1)
      .max(INPUT_QUEUE_SESSION_ITEMS + 1)
      .parse(JSON.parse(row.projection_json));
    const ids = new Set<string>();
    for (const item of items) {
      assertScope(kind, sessionId, inputId, item);
      const snapshot = item.snapshot;
      if (ids.has(snapshot.inputId)) throw new Error("Original queue fact has duplicate inputs");
      ids.add(snapshot.inputId);
      const original = db
        .prepare(
          `SELECT r.session_id,r.submission_id,c.session_id AS content_session,c.sha256,c.expected_bytes
         FROM input_revisions r JOIN input_content c ON c.content_id=r.content_id
         WHERE r.input_id=? AND r.revision=?`,
        )
        .get(snapshot.inputId, snapshot.revision);
      if (
        original?.session_id !== sessionId ||
        original.content_session !== sessionId ||
        original.submission_id !== snapshot.submissionId ||
        original.sha256 !== snapshot.contentSha256 ||
        original.expected_bytes !== snapshot.contentBytes
      )
        throw new Error("Original queue fact does not match its immutable revision");
    }
    const selected = items.find((item) => item.snapshot.inputId === inputId);
    if (
      selected === undefined ||
      JSON.stringify(selected.snapshot) !== JSON.stringify(receipt.input)
    )
      throw new Error("Original queue fact is missing its receipt's primary input");
    if (selected.dispatch !== undefined)
      assertSameQueueOrigin(
        readQueueFact(db, sessionId, inputId)?.origin,
        selected.dispatch.origin,
      );
    return selected;
  } catch (error) {
    throw new QueueFactReadError("Original queue fact is invalid or unavailable", { cause: error });
  }
}

/** Called in the original journal transaction before any projection is persisted. */
export function assertQueueFactWrite(
  db: DatabaseSync,
  operation: QueueJournalOperation,
  items: readonly QueueProjection[],
): void {
  for (const item of items)
    assertScope(operation.kind, operation.sessionId, operation.inputId, item);
  const primary = items.find((item) => item.snapshot.inputId === operation.inputId);
  if (primary === undefined) throw new Error("Original queue operation input is missing");
  if (primary.guidance !== undefined) {
    if (primary.snapshot.revision !== operation.expectedRevision)
      throw new Error("Guidance must retain its original expected revision");
    const original = readQueueGuidanceSource(
      db,
      operation.sessionId,
      operation.inputId,
      primary.snapshot.revision,
    );
    if (JSON.stringify(original) !== JSON.stringify(primary.guidance.source))
      throw new Error("Guidance must retain its original revision, Task and user record identity");
    if (items.length !== 1)
      throw new Error("A guidance adoption event belongs to exactly one original input");
    const previous = db
      .prepare(
        `SELECT projection_json FROM input_events WHERE session_id=? AND event_kind='adoption'
        AND json_extract(receipt_json,'$.input.inputId')=?
        AND json_extract(receipt_json,'$.input.revision')=? ORDER BY seq DESC LIMIT 1`,
      )
      .get(operation.sessionId, operation.inputId, primary.snapshot.revision);
    if (previous === undefined) {
      if (primary.snapshot.adoption !== "prepared" || primary.guidance.adoption !== undefined)
        throw new Error("Guidance must first record its original confirmed preparation");
    } else {
      if (
        typeof previous.projection_json !== "string" ||
        Buffer.byteLength(previous.projection_json) > 65536
      )
        throw new QueueFactReadError("Original guidance preparation is invalid");
      let fact: QueueGuidanceFact | undefined;
      try {
        const [prior] = z
          .tuple([queueProjectionSchema])
          .parse(JSON.parse(previous.projection_json));
        assertScope("adoption", operation.sessionId, operation.inputId, prior);
        fact = prior.guidance;
        if (fact === undefined || JSON.stringify(fact.source) !== JSON.stringify(original))
          throw new Error("Stored guidance source differs from the original revision");
      } catch (cause) {
        throw new QueueFactReadError("Original guidance preparation is invalid", { cause });
      }
      if (
        fact === undefined ||
        JSON.stringify(fact.source) !== JSON.stringify(primary.guidance.source) ||
        JSON.stringify(fact.base) !== JSON.stringify(primary.guidance.base) ||
        (fact.adoption !== undefined &&
          JSON.stringify(fact.adoption) !== JSON.stringify(primary.guidance.adoption))
      )
        throw new Error("Original guidance preparation or adoption cannot be replaced");
    }
    if (
      !["prepared", "historySaved", "viewAdopted", "adopted", "unconsumed", "unknown"].includes(
        primary.snapshot.adoption,
      ) ||
      (primary.snapshot.adoption === "unconsumed" && primary.guidance.adoption !== undefined) ||
      (["viewAdopted", "adopted"].includes(primary.snapshot.adoption) &&
        primary.guidance.adoption === undefined)
    )
      throw new Error("Guidance stage requires its actual confirmed adoption evidence");
  }
  if (operation.kind === "input" && primary.origin !== undefined) {
    if (readQueueFact(db, operation.sessionId, operation.inputId) !== undefined)
      throw new Error("Original queue source cannot be replaced");
    if (primary.origin.source.entity === undefined && primary.snapshot.delivery !== "paused")
      throw new Error("Unconfirmed queue source must remain paused");
  }
  if (operation.kind !== "dispatching") return;
  const dispatch = primary.dispatch;
  if (dispatch === undefined || primary.snapshot.revision !== operation.expectedRevision)
    throw new Error("Queue dispatch requires the original revision's full submission fact");
  assertSameQueueOrigin(
    readQueueFact(db, operation.sessionId, operation.inputId)?.origin,
    dispatch.origin,
  );
  if (
    readQueueFact(db, operation.sessionId, operation.inputId, primary.snapshot.revision) !==
    undefined
  )
    throw new Error("Original queue revision already has a dispatch event");
}
