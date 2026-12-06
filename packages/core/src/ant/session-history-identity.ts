import type { NeutralMessage } from "../model/types.js";
import type { SessionEntry } from "./session-types.js";
import type { ExecutionLease } from "./execution-lease.js";

interface Identity {
  readonly version: 1;
  readonly source: "session-task-history";
  readonly sessionId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly generation: number;
}
const identities = new WeakMap<NeutralMessage, Identity | undefined>();
const turns = new WeakMap<SessionEntry, Identity>();
const completedTurns = new WeakMap<SessionEntry, Identity>();

/** Mark all pre-existing messages unknown before binding new output to this real original lease. */
export function beginSessionHistoryIdentity(
  entry: SessionEntry,
  execution: ExecutionLease,
): () => void {
  execution.assertCurrent();
  if (turns.has(entry)) throw new Error("Original Session history turn is still bound");
  // The previous physical owner may have settled after its history binding closed.
  completedTurns.delete(entry);
  for (const message of entry.session.history)
    if (!identities.has(message)) identities.set(message, undefined);
  const identity: Identity = Object.freeze({
    version: 1,
    source: "session-task-history",
    sessionId: entry.session.id,
    taskId: execution.taskId,
    agentId: entry.scout.id,
    generation: execution.generation,
  });
  turns.set(entry, identity);
  return () => {
    if (turns.get(entry) !== identity) return;
    for (const message of entry.session.history) sessionHistoryIdentity(entry, message);
    turns.delete(entry);
  };
}

/** Record only the original turn whose terminal event has already been emitted. */
export function markSessionHistoryCompleted(entry: SessionEntry, execution: ExecutionLease): void {
  const identity = turns.get(entry);
  if (
    identity !== undefined &&
    entry.execution === execution &&
    identity.taskId === execution.taskId &&
    identity.generation === execution.generation
  )
    completedTurns.set(entry, identity);
}

export function sessionHistoryCompleted(
  entry: SessionEntry,
  taskId: string,
  generation: number,
): boolean {
  const identity = completedTurns.get(entry);
  return identity !== undefined && identity.taskId === taskId && identity.generation === generation;
}

/** Freeze once on the original message; a later retry or turn cannot relabel old output. */
export function sessionHistoryIdentity(
  entry: SessionEntry,
  message: NeutralMessage,
): Identity | undefined {
  if (!identities.has(message)) identities.set(message, turns.get(entry));
  return identities.get(message);
}

/** Observe a previously established identity without attributing a message to the current turn. */
export function knownSessionHistoryIdentity(message: NeutralMessage): Identity | undefined {
  return identities.get(message);
}

export function copySessionHistoryIdentity(
  original: NeutralMessage,
  projected: NeutralMessage,
): void {
  if (original !== projected && identities.has(original))
    identities.set(projected, identities.get(original));
}
