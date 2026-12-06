import { isAsyncFunction, isPromise } from "node:util/types";

import type { QueuedInputBody } from "./session-queue-protocol.js";

const MIB = 1024 * 1024;
const TOTAL_BYTES = 192 * MIB;
const BUILD_BYTES = 128 * MIB;
const RETAINED_BYTES = 64 * MIB;
type Phase = "assembling" | "retained" | "releasing" | "released" | "unknown";

export interface QueueBodyLease {
  readonly state: Phase;
  readonly bytes: number;
  /** Call only after parser and all full temporary copies have relinquished their references. */
  retain(body: QueuedInputBody): void;
  /** Both original physical completion and explicit reference clearing are required. */
  releaseAfter(physicalDone: Promise<void>, clearReferences: () => void): Promise<void>;
}

function retainedBytes(body: QueuedInputBody): number {
  // Count strings conservatively as UTF-16, plus a fixed allowance for the bounded object graph.
  let bytes = 64 * 1024 + body.text.length * 2;
  for (const image of body.images ?? [])
    bytes += (image.mime.length + image.dataB64.length + (image.detail?.length ?? 0)) * 2;
  for (const file of body.files ?? []) bytes += file.path.length * 2;
  bytes +=
    ((body.intent?.length ?? 0) +
      (body.permissionCeiling?.length ?? 0) +
      (body.operation?.kind.length ?? 0)) *
    2;
  if (!Number.isSafeInteger(bytes) || bytes > RETAINED_BYTES)
    throw new Error("Queue body exceeds its retained memory allowance");
  return bytes;
}

/** Payload reservations, not RSS measurements. One instance belongs to the daemon input owner. */
export class QueueBodyBudget {
  #bytes = 0;
  #assembler: symbol | undefined;
  readonly #owners = new Set<symbol>();

  get reservedBytes(): number {
    return this.#bytes;
  }
  get owners(): number {
    return this.#owners.size;
  }
  get assembling(): boolean {
    return this.#assembler !== undefined;
  }

  acquire(encodedBytes: number): QueueBodyLease {
    if (!Number.isSafeInteger(encodedBytes) || encodedBytes < 1 || encodedBytes > 32 * MIB)
      throw new Error("Queue body declared byte size is invalid");
    const reservation = Math.min(BUILD_BYTES, encodedBytes * 4 + MIB);
    if (this.#assembler !== undefined || this.#bytes + reservation > TOTAL_BYTES)
      throw new Error("Queue body capacity is busy; keep the original upload and retry admission");
    const id = Symbol("queue-body");
    this.#owners.add(id);
    this.#bytes += reservation;
    this.#assembler = id;
    let phase: Phase = "assembling",
      bytes = reservation,
      releasing: Promise<void> | undefined;
    return {
      get state() {
        return phase;
      },
      get bytes() {
        return bytes;
      },
      retain: (body) => {
        if (phase !== "assembling" || releasing !== undefined)
          throw new Error("Original queue body construction is not available");
        const next = retainedBytes(body);
        if (next > bytes) throw new Error("Queue body exceeded its original reservation");
        this.#bytes -= bytes - next;
        bytes = next;
        phase = "retained";
        if (this.#assembler === id) this.#assembler = undefined;
      },
      releaseAfter: (physicalDone, clearReferences) => {
        if (releasing !== undefined) return releasing;
        phase = "releasing";
        releasing = Promise.resolve(physicalDone)
          .then(() => {
            // physicalDone alone cannot prove that closures, parsers and consumers dropped the body.
            if (isAsyncFunction(clearReferences))
              throw new Error("Queue body reference clearing must be synchronous");
            const cleared: unknown = clearReferences();
            if (isPromise(cleared)) void cleared.catch(() => undefined);
            if (cleared !== undefined)
              throw new Error("Queue body reference clearing was not confirmed");
            this.#bytes -= bytes;
            this.#owners.delete(id);
            if (this.#assembler === id) this.#assembler = undefined;
            bytes = 0;
            phase = "released";
          })
          .catch((error: unknown) => {
            phase = "unknown";
            throw error;
          });
        void releasing.catch(() => undefined);
        return releasing;
      },
    };
  }
}
