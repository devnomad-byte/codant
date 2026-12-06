import { resolve } from "node:path";
import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import type {
  AdoptedModelViewReference,
  ModelViewReference,
} from "../context/model-view-schema.js";
import type { HistoryEnvelope } from "./history-manager.js";
import type { SessionEntry } from "./session-types.js";
import type { SessionHistoryWriter } from "./session-history-writer.js";

/** One immutable accepted timestamp and payload; legacy references retain their original shape. */
export function modelViewReferencePayload(reference: ModelViewReference): string {
  return (
    JSON.stringify({
      ts: reference.version === 2 ? reference.adoption.acceptedAt : Date.now(),
      role: "system",
      name: "codant_model_view",
      ...reference,
    }) + "\n"
  );
}

export interface PendingCompaction {
  readonly owner: SessionEntry;
  readonly writer: SessionHistoryWriter;
  readonly dir: string;
  readonly reference: AdoptedModelViewReference;
  readonly payload: string;
  readonly sourceHistory: NeutralMessage[];
  readonly sourceEnd: number;
  readonly envelopes: readonly HistoryEnvelope[];
  readonly messages: readonly NeutralMessage[];
  readonly summary: string;
  readonly sourcePath: string;
  readonly omittedRetainedEvidence?: number;
  applied: boolean;
  postDispatched: boolean;
}

/** Storage confirmation survives cancellation; it may only adopt the original captured entry. */
export async function confirmPendingCompaction(entry: SessionEntry): Promise<void> {
  const pending = entry.pendingCompaction;
  if (pending === undefined) return;
  if (
    pending.owner !== entry ||
    pending.writer !== entry.historyWriter ||
    pending.writer.dir !== resolve(pending.dir) ||
    pending.writer.sessionId !== entry.session.id ||
    pending.reference.sessionId !== entry.session.id
  )
    throw new ConfigError("压缩采用owner不符，原引用和现场保留");
  if (pending.applied) return; // Projection retries must never replace later conversation.
  if (pending.payload !== modelViewReferencePayload(pending.reference))
    throw new ConfigError("压缩采用冻结字节已变化，未覆盖原批次");
  if (
    entry.session.history !== pending.sourceHistory ||
    !Number.isSafeInteger(pending.sourceEnd) ||
    pending.sourceEnd < 0 ||
    pending.sourceEnd > pending.sourceHistory.length ||
    entry.persistedMessages !== pending.sourceEnd ||
    entry.pendingHistory !== undefined
  )
    throw new ConfigError("压缩采用的原现场或游标不符，未追加其它批次");
  await pending.writer.append(pending.payload);
  // A physically settled failure may have added genuine messages while ref confirmation failed.
  const tail = pending.sourceHistory.slice(pending.sourceEnd);
  entry.session.history = [...pending.messages, ...tail];
  entry.session.lastUsage = undefined;
  entry.session.lastUsageMessageCount = 0;
  entry.persistedMessages = pending.messages.length;
  entry.confirmedCompactCount = pending.reference.adoption.confirmedCount;
  (entry.pendingCompactionAudits ??= []).push(pending.reference);
  pending.applied = true;
}
