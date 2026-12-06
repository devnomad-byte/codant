import type { Writable } from "node:stream";
import { assertBoundedJson, MCP_MESSAGE_BYTES, MCP_PENDING_MAX } from "@codant/core/mcp/protocol";
import type { McpServerReply, McpServerNotification } from "./mcp-server-protocol.js";

export const MCP_STDIO_WRITE_DEADLINE_MS = 10_000;

/** Split only on LF bytes; keep UTF-8 carry in the bounded original byte frame. */
export class McpStdioDecoder {
  #frame: Buffer | undefined;
  #bytes = 0;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  *push(chunk: Buffer): Generator<string> {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const segment = chunk.subarray(start, end);
      if (this.#bytes + segment.length > MCP_MESSAGE_BYTES)
        throw new Error("MCP input frame exceeds 4MiB");
      if (segment.length > 0) {
        this.#frame ??= Buffer.alloc(MCP_MESSAGE_BYTES);
        segment.copy(this.#frame, this.#bytes);
        this.#bytes += segment.length;
      }
      if (newline < 0) return;
      const bytes = this.#frame?.subarray(0, this.#bytes) ?? new Uint8Array(0);
      this.#bytes = 0;
      yield this.#decoder.decode(bytes);
      start = newline + 1;
    }
  }
  finish(): void {
    if (this.#bytes !== 0) throw new Error("MCP stdin ended with an incomplete UTF-8/JSON frame");
  }
}
interface OutputItem {
  readonly frame: string;
  readonly bytes: number;
  readonly current: () => boolean;
  readonly resolve: (delivered: boolean) => void;
  readonly reject: (cause: unknown) => void;
}
interface Writing {
  readonly item: OutputItem;
  readonly timer: NodeJS.Timeout;
  returned: boolean;
  callbackDone: boolean;
  drainSeen: boolean;
  drained: boolean;
}

export class McpStdioWriteError extends Error {
  constructor(
    cause: unknown,
    readonly confirmOriginal: () => Promise<void>,
  ) {
    super("MCP stdout write outcome is unknown or failed", { cause });
  }
}

/** The stdout descriptor belongs to the host; this owner controls only its original queued writes. */
export class McpStdioOutput {
  readonly #queue: OutputItem[] = [];
  readonly #settled: Promise<void>;
  readonly #failedSignal: Promise<void>;
  #resolveFailed: (() => void) | undefined;
  #resolveSettled: (() => void) | undefined;
  #writing: Writing | undefined;
  #bytes = 0;
  #open = true;
  #failed = false;
  #failure: unknown;
  #released = false;
  constructor(readonly output: Writable) {
    this.#settled = new Promise<void>((resolve) => {
      this.#resolveSettled = resolve;
    });
    this.#failedSignal = new Promise<void>((resolve) => {
      this.#resolveFailed = resolve;
    });
    output.on("drain", this.#drain);
    output.on("error", this.#error);
    output.on("close", this.#closed);
  }
  get failure(): unknown {
    return this.#failure;
  }
  /** End the delivery wait while retaining the original physical write and its callbacks. */
  failPending(cause: Error): void {
    clearTimeout(this.#writing?.timer);
    this.#error(cause);
  }
  write(
    reply: McpServerReply | McpServerNotification,
    current: () => boolean = () => true,
  ): Promise<boolean> {
    if (!this.#open)
      return Promise.reject(this.#failure ?? new Error("MCP stdout admission is closed"));
    try {
      if (!current()) return Promise.resolve(false);
      assertBoundedJson(reply);
      const frame = JSON.stringify(reply) + "\n";
      const bytes = Buffer.byteLength(frame, "utf8");
      if (
        bytes > MCP_MESSAGE_BYTES ||
        this.#bytes + bytes > 2 * MCP_MESSAGE_BYTES ||
        this.#queue.length + (this.#writing === undefined ? 0 : 1) >= MCP_PENDING_MAX
      )
        throw new Error("MCP stdout frame or queue capacity exceeded");
      return new Promise((resolve, reject) => {
        this.#queue.push({ frame, bytes, current, resolve, reject });
        this.#bytes += bytes;
        this.#pump();
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }
  readonly #drain = (): void => {
    const writing = this.#writing;
    if (writing === undefined) return;
    writing.drainSeen = true;
    writing.drained = true;
    this.#finish(writing);
  };
  readonly #error = (cause: unknown): void => {
    if (!this.#failed) {
      this.#failed = true;
      this.#failure = cause;
      this.#resolveFailed?.();
      this.#resolveFailed = undefined;
    }
    this.#open = false;
    for (const item of this.#queue.splice(0)) {
      this.#bytes -= item.bytes;
      item.reject(cause);
    }
    // An accepted write remains captured until its own callback or bounded unknown deadline.
    this.#writing?.item.reject(cause);
    this.#idle();
  };
  readonly #closed = (): void => {
    this.#error(new Error("MCP stdout closed before original writes were confirmed"));
    const writing = this.#writing;
    if (writing !== undefined) this.#complete(writing, false);
    this.#release();
  };
  #pump(): void {
    if (this.#writing !== undefined || this.#failed) {
      this.#idle();
      return;
    }
    const item = this.#queue.shift();
    if (item === undefined) {
      this.#idle();
      return;
    }
    try {
      if (!item.current()) {
        this.#bytes -= item.bytes;
        item.resolve(false);
        this.#pump();
        return;
      }
    } catch (error) {
      this.#bytes -= item.bytes;
      item.reject(error);
      this.#error(error);
      return;
    }
    const writing: Writing = {
      item,
      returned: false,
      callbackDone: false,
      drainSeen: false,
      drained: false,
      timer: setTimeout(() => {
        if (this.#writing !== writing) return;
        this.#error(new Error("MCP stdout write confirmation is unknown after deadline"));
        // Keep this one original accepted write reachable until its callback/drain or host close.
      }, MCP_STDIO_WRITE_DEADLINE_MS),
    };
    this.#writing = writing;
    try {
      const writable = this.output.write(item.frame, (error) => {
        if (this.#writing !== writing) return;
        if (error) {
          this.#error(error);
          this.#complete(writing, false);
          return;
        }
        writing.callbackDone = true;
        this.#finish(writing);
      });
      writing.returned = true;
      writing.drained = writable || writing.drainSeen;
      this.#finish(writing);
    } catch (error) {
      writing.returned = true;
      writing.drained = writing.drainSeen;
      this.#error(error);
      this.#finish(writing);
      // A throwing write is not proof that no bytes or asynchronous callback were acquired.
    }
  }
  #finish(writing: Writing): void {
    if (this.#writing !== writing || !writing.returned || !writing.callbackDone || !writing.drained)
      return;
    try {
      this.#complete(writing, !this.#failed && writing.item.current());
    } catch (error) {
      this.#error(error);
      this.#complete(writing, false);
    }
  }
  #complete(writing: Writing, delivered: boolean): void {
    if (this.#writing !== writing) return;
    clearTimeout(writing.timer);
    this.#writing = undefined;
    this.#bytes -= writing.item.bytes;
    writing.item.resolve(delivered);
    this.#pump();
  }
  #idle(): void {
    if (this.#open || this.#writing !== undefined || this.#queue.length > 0) return;
    this.#resolveSettled?.();
    this.#resolveSettled = undefined;
    if (!this.#failed) this.#release();
  }
  #release(): void {
    if (this.#released) return;
    this.#released = true;
    this.output.off("drain", this.#drain);
    this.output.off("error", this.#error);
    this.output.off("close", this.#closed);
  }
  async close(): Promise<void> {
    this.#open = false;
    this.#pump();
    await Promise.race([this.#settled, this.#failedSignal]);
    if (this.#failed) throw new McpStdioWriteError(this.#failure, () => this.#settled);
  }
}
