import { resolve } from "node:path";
import { HistoryAppendFile } from "./history-append-file.js";
import { HistorySegmentWriter } from "./history-segment-writer.js";
import type {
  SessionGuidancePrepared,
  SessionGuidanceRecovery,
  SessionHistoryCheckpoint,
} from "../context/session-guidance-schema.js";

/** The selected layout shares the original accepted-batch transaction and original close owner. */
export class SessionHistoryWriter {
  readonly dir: string;
  readonly #writer: HistoryAppendFile | HistorySegmentWriter;
  constructor(
    dir: string,
    readonly sessionId: string,
    options?: { segmented: true },
  ) {
    this.dir = resolve(dir);
    this.#writer =
      options?.segmented === true
        ? new HistorySegmentWriter(this.dir, sessionId)
        : new HistoryAppendFile(this.dir, sessionId);
  }
  get hasUnconfirmedWork(): boolean {
    return this.#writer.hasUnconfirmedWork;
  }
  append(payload: string): Promise<void> {
    return this.#writer.append(payload);
  }
  checkpoint(): Promise<SessionHistoryCheckpoint> {
    return this.#writer.checkpoint();
  }
  readGuidance(prepared: SessionGuidancePrepared): Promise<SessionGuidanceRecovery> {
    return this.#writer.readGuidance(prepared);
  }
  recover(): Promise<void> {
    return this.#writer.recover();
  }
  drain(): Promise<void> {
    return this.#writer.drain();
  }
  hasPending(): Promise<boolean> {
    return this.#writer.hasPending();
  }
}
