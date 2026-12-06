import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sessionGuidanceSourceSchema } from "@codant/core/session-guidance";
import type { SessionGuidanceSource } from "@codant/core/session-guidance";

import {
  queueProjectionSchema,
  QueueFactReadError,
  readQueueGuidanceSource,
} from "./session-queue-facts.js";
import type { QueueGuidanceFact } from "./session-queue-facts.js";
import { sessionQueueMutationResponseSchema } from "./session-queue-protocol.js";

/** At most two small facts are returned; locating them in historical JSON is not constant-time. */
export function readQueueGuidanceFact(
  db: DatabaseSync,
  expected: SessionGuidanceSource,
): QueueGuidanceFact | undefined {
  const source = sessionGuidanceSourceSchema.parse(expected);
  const { sessionId } = source.activity;
  try {
    const original = readQueueGuidanceSource(db, sessionId, source.inputId, source.revision);
    if (JSON.stringify(original) !== JSON.stringify(source))
      throw new Error("Requested guidance source differs from the original revision");
    const read = (order: "ASC" | "DESC"): QueueGuidanceFact | undefined => {
      const row = db
        .prepare(
          `SELECT operation_id,queue_version,receipt_json,projection_json FROM input_events
          WHERE session_id=? AND event_kind='adoption'
          AND json_extract(receipt_json,'$.input.inputId')=?
          AND json_extract(receipt_json,'$.input.revision')=?
          ORDER BY seq ${order} LIMIT 1`,
        )
        .get(sessionId, source.inputId, source.revision);
      if (row === undefined) return undefined;
      if (
        typeof row.receipt_json !== "string" ||
        Buffer.byteLength(row.receipt_json) > 65536 ||
        typeof row.projection_json !== "string" ||
        Buffer.byteLength(row.projection_json) > 65536
      )
        throw new Error("Original guidance event exceeds its metadata budget");
      const receipt = sessionQueueMutationResponseSchema.parse(JSON.parse(row.receipt_json));
      const [item] = z.tuple([queueProjectionSchema]).parse(JSON.parse(row.projection_json));
      const fact = item.guidance;
      if (
        receipt.operationId !== row.operation_id ||
        receipt.queueVersion !== row.queue_version ||
        receipt.input.sessionId !== sessionId ||
        receipt.input.inputId !== source.inputId ||
        receipt.input.revision !== source.revision ||
        receipt.input.mode !== "steer" ||
        receipt.input.contentSha256 !== source.contentSha256 ||
        JSON.stringify(receipt.input.target) !== JSON.stringify(source.activity) ||
        JSON.stringify(item.snapshot) !== JSON.stringify(receipt.input) ||
        fact === undefined ||
        JSON.stringify(fact.source) !== JSON.stringify(source) ||
        !["prepared", "historySaved", "viewAdopted", "adopted", "unconsumed", "unknown"].includes(
          receipt.input.adoption,
        ) ||
        (receipt.input.adoption === "unconsumed" && fact.adoption !== undefined) ||
        (["viewAdopted", "adopted"].includes(receipt.input.adoption) &&
          fact.adoption === undefined) ||
        (order === "ASC" && (receipt.input.adoption !== "prepared" || fact.adoption !== undefined))
      )
        throw new Error("Original guidance event is not bound to its confirmed adoption stage");
      return fact;
    };
    const first = read("ASC");
    if (first === undefined) return undefined;
    const latest = read("DESC");
    if (
      latest === undefined ||
      JSON.stringify(latest.source) !== JSON.stringify(first.source) ||
      JSON.stringify(latest.base) !== JSON.stringify(first.base)
    )
      throw new Error("Original guidance preparation was replaced or is unavailable");
    return latest;
  } catch (cause) {
    throw new QueueFactReadError("Original guidance adoption is unconfirmed", { cause });
  }
}
