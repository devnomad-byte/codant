/** One authenticated WebSocket owns one original IPC connection and all transfer callbacks. */
import { Socket } from "node:net";
import type WebSocket from "ws";

import { MAX_FRAME_BYTES } from "./framing.js";

const MAX_QUEUE_FRAMES = 16;
const MAX_QUEUE_BYTES = 1024 * 1024;

interface RelayFrame {
  data: Buffer;
  bytes: number;
  pong: boolean;
}

interface RelayQueue {
  frames: RelayFrame[];
  bytes: number;
  current: RelayFrame | undefined;
  submitting: boolean;
  needDrain: boolean;
  deadline: ReturnType<typeof setTimeout> | undefined;
}

export class IdeRelay {
  readonly #socket = new Socket({ allowHalfOpen: true });
  readonly #utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  readonly #toIpc: RelayQueue = {
    frames: [],
    bytes: 0,
    current: undefined,
    submitting: false,
    needDrain: false,
    deadline: undefined,
  };
  readonly #toWs: RelayQueue = {
    frames: [],
    bytes: 0,
    current: undefined,
    submitting: false,
    needDrain: false,
    deadline: undefined,
  };
  #ipcPartial = Buffer.alloc(0);
  #ipcOffset = 0;
  #ipcDraining = false;
  #ipcBufferedBytes = 0;
  #pendingCallbacks = 0;
  #drainGeneration = 0;
  #started = false;
  #startPending = false;
  #connectPending = false;
  #connected = false;
  #stopped = false;
  #eof = false;
  #wsClosed = false;
  #ipcClosed = false;
  #wsPaused = false;
  #ipcPaused = false;
  #failure: Error | undefined;
  #handshake: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly ws: WebSocket,
    private readonly endpoint: string,
    private readonly budget: { reserve(bytes: number): boolean; release(bytes: number): void },
    private readonly onStateChange: () => void,
  ) {
    ws.on("message", (data, binary) => {
      if (this.#stopped || this.#eof) return;
      try {
        this.#receiveWs(data, binary);
      } catch (error) {
        this.#fail(error);
      }
    });
    ws.on("ping", (data: Buffer) => {
      if (this.#stopped || this.#eof) return;
      try {
        if (data.length > 125) throw new Error("IDE relay ping exceeds 125 bytes");
        const bytes = data.length + 2;
        if (
          this.#count(this.#toWs) + (this.#ipcBufferedBytes === 0 ? 0 : 1) >= MAX_QUEUE_FRAMES ||
          this.#toWs.bytes + this.#ipcBufferedBytes + bytes > MAX_QUEUE_BYTES ||
          !this.budget.reserve(bytes)
        ) {
          throw new Error("IDE relay pong queue budget exceeded");
        }
        this.#toWs.frames.push({ data: Buffer.from(data), bytes, pong: true });
        this.#toWs.bytes += bytes;
        this.#stall(this.#toWs);
        this.#pump(this.#toWs);
      } catch (error) {
        this.#fail(error);
      }
    });
    ws.on("error", (error) => {
      if (!this.#stopped) this.#fail(error);
    });
    ws.once("close", () => {
      this.#wsClosed = true;
      this.close();
      this.onStateChange();
    });
    this.#socket.once("connect", () => {
      this.#connectPending = false;
      clearTimeout(this.#handshake);
      if (!this.#stopped) {
        this.#connected = true;
        this.#pump(this.#toIpc);
        this.#flow();
      }
      this.onStateChange();
    });
    this.#socket.on("data", (chunk: Buffer) => {
      if (this.#stopped || this.#eof) return;
      try {
        this.#receiveIpc(chunk);
      } catch (error) {
        this.#fail(error);
      }
    });
    this.#socket.on("drain", () => {
      this.#drainGeneration++;
      this.#toIpc.needDrain = false;
      this.#stall(this.#toIpc, true);
      this.#pump(this.#toIpc);
    });
    this.#socket.on("error", (error) => {
      if (!this.#stopped && !this.#eof) this.#fail(error);
    });
    this.#socket.once("end", () => this.#beginEof());
    this.#socket.once("close", () => {
      this.#ipcClosed = true;
      this.#connectPending = false;
      this.#beginEof();
      this.onStateChange();
    });
    this.#flow();
  }

  get failure(): Error | undefined {
    return this.#failure;
  }

  get physicallyClosed(): boolean {
    return (
      this.#wsClosed &&
      this.#ipcClosed &&
      this.#pendingCallbacks === 0 &&
      !this.#startPending &&
      !this.#connectPending &&
      !this.#toIpc.submitting &&
      !this.#toWs.submitting
    );
  }

  start(): void {
    if (this.#started || this.#stopped) throw new Error("IDE relay cannot start again");
    this.#started = true;
    this.#startPending = true;
    this.#connectPending = true;
    this.#handshake = setTimeout(
      () => this.#fail(new Error("IDE relay connection exceeded 5 seconds")),
      5000,
    );
    try {
      this.#socket.connect({ path: this.endpoint });
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#startPending = false;
      this.onStateChange();
    }
  }

  close(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    clearTimeout(this.#handshake);
    this.#drop(this.#toIpc);
    this.#drop(this.#toWs);
    if (this.#ipcBufferedBytes !== 0) this.budget.release(this.#ipcBufferedBytes);
    this.#ipcBufferedBytes = 0;
    this.#ipcPartial = Buffer.alloc(0);
    this.#ipcOffset = 0;
    for (const stop of [() => this.#socket.destroy(), () => this.ws.terminate()]) {
      try {
        stop();
      } catch (error) {
        this.#remember(error);
      }
    }
    this.onStateChange();
  }

  #remember(error: unknown): void {
    this.#failure ??=
      error instanceof Error ? error : new Error("IDE relay failed", { cause: error });
  }

  #fail(error: unknown): void {
    this.#remember(error);
    this.close();
    this.onStateChange();
  }

  #validate(body: string): void {
    const value: unknown = JSON.parse(body);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("IDE relay requires a complete JSON object");
    }
  }

  #receiveWs(data: WebSocket.RawData, binary: boolean): void {
    if (binary) throw new Error("IDE relay does not accept binary messages");
    const parts = Array.isArray(data) ? data : [data];
    let bytes = 0;
    for (const part of parts) {
      bytes += part.byteLength;
      if (bytes > MAX_FRAME_BYTES) throw new Error("IDE relay WebSocket message exceeds 64 KiB");
    }
    const raw = Buffer.concat(
      parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part))),
      bytes,
    );
    const text = this.#utf8.decode(raw);
    let wholeObject = false;
    try {
      this.#validate(text);
      wholeObject = true;
    } catch {
      // A multi-object JSONL message must instead validate each complete original body.
    }
    const frames: Buffer[] = [];
    if (wholeObject) {
      const body = Buffer.from(raw);
      // In valid JSON, literal LF bytes are format whitespace; token bytes remain untouched.
      for (let i = 0; i < body.length; i++) if (body[i] === 10) body[i] = 32;
      frames.push(Buffer.concat([body, Buffer.from("\n")]));
    } else {
      let offset = 0;
      do {
        const newline = raw.indexOf(10, offset);
        const end = newline < 0 ? raw.length : newline;
        const body = raw.subarray(offset, end);
        this.#validate(this.#utf8.decode(body));
        frames.push(Buffer.concat([body, Buffer.from("\n")]));
        if (frames.length + this.#count(this.#toIpc) > MAX_QUEUE_FRAMES) {
          throw new Error("IDE relay IPC queue exceeds 16 frames");
        }
        offset = newline < 0 ? raw.length : newline + 1;
      } while (offset < raw.length);
    }
    if (frames.length + this.#count(this.#toIpc) > MAX_QUEUE_FRAMES) {
      throw new Error("IDE relay IPC queue exceeds 16 frames");
    }
    const charge = frames.reduce((sum, frame) => sum + frame.length, 0);
    if (this.#toIpc.bytes + charge > MAX_QUEUE_BYTES || !this.budget.reserve(charge)) {
      throw new Error("IDE relay IPC queue byte budget exceeded");
    }
    this.#toIpc.bytes += charge;
    this.#toIpc.frames.push(...frames.map((data) => ({ data, bytes: data.length, pong: false })));
    this.#stall(this.#toIpc);
    this.#pump(this.#toIpc);
  }

  #receiveIpc(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (
      this.#toWs.bytes + this.#ipcBufferedBytes + chunk.length > MAX_QUEUE_BYTES ||
      !this.budget.reserve(chunk.length)
    ) {
      throw new Error("IDE relay WebSocket queue byte budget exceeded");
    }
    this.#ipcBufferedBytes += chunk.length;
    // Compact once per received chunk, never once per decoded frame.
    this.#ipcPartial = Buffer.concat([this.#ipcPartial.subarray(this.#ipcOffset), chunk]);
    this.#ipcOffset = 0;
    this.#drainIpc();
  }

  #drainIpc(): void {
    if (this.#ipcDraining || this.#stopped) return;
    this.#ipcDraining = true;
    try {
      while (this.#ipcBufferedBytes > 0 && this.#count(this.#toWs) < MAX_QUEUE_FRAMES) {
        const start = this.#ipcOffset;
        const end = this.#ipcPartial.indexOf(10, start);
        const length = end < 0 ? this.#ipcBufferedBytes : end - start;
        if (length > MAX_FRAME_BYTES) throw new Error("IDE relay IPC frame exceeds 64 KiB");
        if (end < 0) {
          if (this.#eof) throw new Error("IDE relay IPC ended with an incomplete JSONL frame");
          break;
        }
        const body = this.#ipcPartial.subarray(start, end);
        if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf)
          throw new Error("IDE relay IPC JSON contains a byte order mark");
        this.#validate(this.#utf8.decode(body));
        const bytes = length + 1;
        this.#toWs.frames.push({ data: Buffer.from(body), bytes, pong: false });
        this.#toWs.bytes += bytes;
        this.#ipcBufferedBytes -= bytes;
        // Advance ownership before pump: a real send callback may run synchronously.
        this.#ipcOffset = end + 1;
        this.#pump(this.#toWs);
      }
      if (this.#ipcBufferedBytes === 0) {
        this.#ipcPartial = Buffer.alloc(0);
        this.#ipcOffset = 0;
      }
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#ipcDraining = false;
      this.#stall(this.#toWs);
      this.#flow();
      this.#finishEof();
    }
  }

  #count(queue: RelayQueue): number {
    return queue.frames.length + (queue.current === undefined ? 0 : 1);
  }

  #pump(queue: RelayQueue): void {
    if (queue.submitting || this.#stopped) return;
    queue.submitting = true;
    try {
      while (
        !this.#stopped &&
        queue.current === undefined &&
        !queue.needDrain &&
        queue.frames.length > 0
      ) {
        if (queue === this.#toIpc && (!this.#connected || this.#eof)) break;
        const frame = queue.frames.shift();
        if (frame === undefined) break;
        queue.current = frame;
        this.#pendingCallbacks++;
        let settled = false;
        const finish = (error?: Error | null): void => {
          if (settled) return;
          settled = true;
          if (error != null && !this.#stopped) this.#remember(error);
          queue.current = undefined;
          queue.bytes -= frame.bytes;
          this.#pendingCallbacks--;
          this.budget.release(frame.bytes);
          // A requested client disconnect can cancel writes; it does not authorize replay.
          if (error != null && !this.#stopped) this.#fail(error);
          else {
            if (queue === this.#toWs) this.#drainIpc();
            this.#stall(queue, true);
            this.#pump(queue);
            this.#finishEof();
          }
          this.onStateChange();
        };
        try {
          if (queue === this.#toIpc) {
            const generation = this.#drainGeneration;
            const writable = this.#socket.write(frame.data, finish);
            if (!writable && generation === this.#drainGeneration && !this.#stopped)
              queue.needDrain = true;
          } else {
            if (frame.pong) this.ws.pong(frame.data, false, finish);
            else this.ws.send(frame.data, { binary: false, compress: false }, finish);
          }
        } catch (error) {
          finish(
            error instanceof Error
              ? error
              : new Error("IDE relay transfer failed", { cause: error }),
          );
        }
      }
    } finally {
      queue.submitting = false;
      this.#stall(queue);
      this.#flow();
      this.#finishEof();
      this.onStateChange();
    }
  }

  #drop(queue: RelayQueue): void {
    clearTimeout(queue.deadline);
    queue.deadline = undefined;
    queue.needDrain = false;
    for (const frame of queue.frames) {
      queue.bytes -= frame.bytes;
      this.budget.release(frame.bytes);
    }
    queue.frames = [];
    // In-flight frame remains charged and owned until its original callback.
  }

  #stall(queue: RelayQueue, progress = false): void {
    const busy =
      queue.bytes > 0 || queue.needDrain || (queue === this.#toWs && this.#ipcBufferedBytes > 0);
    if (this.#stopped || !busy || progress) {
      clearTimeout(queue.deadline);
      queue.deadline = undefined;
    }
    if (!this.#stopped && busy && queue.deadline === undefined) {
      queue.deadline = setTimeout(
        () => this.#fail(new Error("IDE relay transfer stalled for 30 seconds")),
        30_000,
      );
    }
  }

  #flow(): void {
    if (this.#stopped) return;
    try {
      const pauseWs =
        !this.#connected || this.#eof || this.#toIpc.bytes > 0 || this.#toIpc.needDrain;
      if (pauseWs !== this.#wsPaused) {
        this.#wsPaused = pauseWs;
        if (pauseWs) this.ws.pause();
        else this.ws.resume();
      }
      const pauseIpc = !this.#connected || this.#eof || this.#toWs.bytes > 0 || this.#ipcDraining;
      if (pauseIpc !== this.#ipcPaused) {
        this.#ipcPaused = pauseIpc;
        if (pauseIpc) this.#socket.pause();
        else this.#socket.resume();
      }
    } catch (error) {
      this.#fail(error);
    }
  }

  #beginEof(): void {
    if (this.#stopped || this.#eof) return;
    this.#eof = true;
    clearTimeout(this.#handshake);
    this.#drop(this.#toIpc);
    this.#drainIpc();
    this.#flow();
    this.#finishEof();
  }

  #finishEof(): void {
    if (
      this.#eof &&
      this.#ipcBufferedBytes === 0 &&
      !this.#ipcDraining &&
      this.#toWs.bytes === 0 &&
      !this.#toWs.submitting
    )
      this.close();
  }
}
