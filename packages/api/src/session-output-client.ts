import { createHash, randomUUID } from "node:crypto";

import { responseSchema } from "./protocol.js";
import {
  matchesSessionOutput,
  SESSION_OUTPUT_CHUNK_BYTES,
  sessionOutputReadResponseSchema,
  sessionOutputReadyNotificationSchema,
  type SessionOutputFallback,
} from "./session-output-protocol.js";

const READ_TIMEOUT_MS = 30_000;
const MAX_QUEUED_FRAMES = 256;
const MAX_QUEUED_BYTES = 2 * 1024 * 1024;

interface ReaderHost {
  write(frame: string): void;
  deliver(value: unknown): void;
  invalid(reason: string): void;
}

interface Transfer {
  readonly token: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly fallback: SessionOutputFallback;
  timer?: NodeJS.Timeout;
  offset: number;
  readId: string | undefined;
}

/** Reads one logical output at a time so subsequent socket frames retain their original order. */
export class SessionOutputReader {
  readonly #queue: { value: unknown; wireBytes: number }[] = [];
  #queuedBytes = 0;
  #enabled = false;
  #disposed = false;
  #draining = false;
  #transfer: Transfer | undefined;

  constructor(private readonly host: ReaderHost) {}

  enable(): void {
    this.#enabled = true;
  }

  receive(value: unknown, wireBytes: number): void {
    if (this.#disposed) return;
    const transfer = this.#transfer;
    if (
      transfer?.readId !== undefined &&
      typeof value === "object" &&
      value !== null &&
      "id" in value &&
      value.id === transfer.readId
    ) {
      this.#receiveChunk(transfer, value);
      return;
    }
    if (
      !Number.isSafeInteger(wireBytes) ||
      wireBytes < 1 ||
      this.#queue.length >= MAX_QUEUED_FRAMES ||
      this.#queuedBytes + wireBytes > MAX_QUEUED_BYTES
    ) {
      this.#invalidate("Session output frame queue reached its limit.");
      return;
    }
    this.#queue.push({ value, wireBytes });
    this.#queuedBytes += wireBytes;
    this.#drain();
  }

  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#transfer?.timer);
    this.#transfer = undefined;
    this.#queue.length = 0;
    this.#queuedBytes = 0;
  }

  #invalidate(reason: string): void {
    this.dispose();
    this.host.invalid(reason);
  }

  #drain(): void {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (!this.#disposed && this.#transfer === undefined) {
        const next = this.#queue.shift();
        if (next === undefined) return;
        this.#queuedBytes -= next.wireBytes;
        const { value } = next;
        if (
          typeof value === "object" &&
          value !== null &&
          "method" in value &&
          value.method === "session/outputReady"
        )
          this.#start(value);
        else this.#deliver(value);
      }
    } finally {
      this.#draining = false;
    }
  }

  #start(value: unknown): void {
    const ready = sessionOutputReadyNotificationSchema.safeParse(value);
    if (!this.#enabled || !ready.success) {
      this.#invalidate("Invalid session output notification.");
      return;
    }
    const { token, bytes, sha256, fallback } = ready.data.params;
    const transfer: Transfer = {
      token,
      bytes: Buffer.allocUnsafe(bytes),
      sha256,
      fallback,
      offset: 0,
      readId: undefined,
    };
    this.#transfer = transfer;
    transfer.timer = setTimeout(() => this.#finish(transfer, transfer.fallback), READ_TIMEOUT_MS);
    transfer.timer.unref();
    this.#requestChunk(transfer);
  }

  #requestChunk(transfer: Transfer): void {
    if (this.#transfer !== transfer) return;
    const id = randomUUID();
    transfer.readId = id;
    const frame = {
      jsonrpc: "2.0",
      id,
      method: "session/outputRead",
      params: { token: transfer.token, offset: transfer.offset },
    };
    try {
      this.host.write(JSON.stringify(frame) + "\n");
    } catch {
      this.#finish(transfer, transfer.fallback);
    }
  }

  #receiveChunk(transfer: Transfer, value: unknown): void {
    transfer.readId = undefined;
    const response = responseSchema.safeParse(value);
    if (!response.success || "error" in response.data) {
      this.#finish(transfer, transfer.fallback);
      return;
    }
    const chunk = sessionOutputReadResponseSchema.safeParse(response.data.result);
    const expected = Math.min(SESSION_OUTPUT_CHUNK_BYTES, transfer.bytes.length - transfer.offset);
    if (
      !chunk.success ||
      chunk.data.token !== transfer.token ||
      chunk.data.offset !== transfer.offset ||
      chunk.data.dataB64.length !== 4 * Math.ceil(expected / 3)
    ) {
      this.#finish(transfer, transfer.fallback);
      return;
    }
    const data = Buffer.from(chunk.data.dataB64, "base64");
    if (data.length !== expected || data.toString("base64") !== chunk.data.dataB64) {
      this.#finish(transfer, transfer.fallback);
      return;
    }
    transfer.bytes.set(data, transfer.offset);
    transfer.offset += data.length;
    if (transfer.offset < transfer.bytes.length) {
      queueMicrotask(() => this.#requestChunk(transfer));
      return;
    }
    this.#finish(transfer, this.#completeFrame(transfer));
  }

  #completeFrame(transfer: Transfer): unknown {
    const { bytes, sha256, fallback } = transfer;
    if (bytes.indexOf(0x0a) !== bytes.length - 1) return fallback;
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) return fallback;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, -1),
      );
      const value: unknown = JSON.parse(text);
      return matchesSessionOutput(value, fallback) ? value : fallback;
    } catch {
      return fallback;
    }
  }

  #deliver(value: unknown): void {
    try {
      this.host.deliver(value);
    } catch {
      this.#invalidate("Session output frame could not be dispatched.");
    }
  }

  #finish(transfer: Transfer, value: unknown): void {
    if (this.#transfer !== transfer) return;
    clearTimeout(transfer.timer);
    transfer.readId = undefined;
    this.#deliver(value);
    if (this.#transfer === transfer) this.#transfer = undefined;
    this.#drain();
  }
}
