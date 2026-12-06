import { createParser } from "eventsource-parser";
import { MCP_MESSAGE_BYTES, MCP_META, protocolRecord, assertBoundedJson } from "./protocol.js";
import type { McpProtocolEra } from "./protocol.js";
import type { ReadableStreamReadResult } from "node:stream/web";
export interface McpHttpBodyOwner {
  confirmed: boolean;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  read?: Promise<ReadableStreamReadResult<Uint8Array>>;
  cancel?: Promise<void>;
  readFailure?: unknown;
}
export interface McpHttpBodyInput {
  readonly response: Response;
  readonly signal: AbortSignal;
  readonly owner: McpHttpBodyOwner;
  readonly era: McpProtocolEra;
  readonly requestId?: unknown;
  readonly subscription?: boolean;
  readonly notificationsOnly?: boolean;
  readonly empty?: boolean;
  readonly errorResponse?: boolean;
  readonly dispatch: (message: unknown) => void;
  readonly onErrorBody?: (payload: unknown) => void;
}
/** Only byte accounting; SSE grammar and incremental framing remain the mature parser's job. */
class FrameBytes {
  #line = 0;
  #frame = 0;
  #prefix = "";
  #skipLf = false;
  feed(text: string): void {
    for (const char of text) {
      if (this.#skipLf) {
        this.#skipLf = false;
        if (char === "\n") continue;
      }
      if (char === "\r" || char === "\n") {
        if (this.#line === 0) this.#frame = 0;
        else if (!this.#prefix.startsWith(":")) this.#frame += this.#line + 1;
        this.#line = 0;
        this.#prefix = "";
        this.#skipLf = char === "\r";
      } else {
        this.#line += Buffer.byteLength(char, "utf8");
        if (this.#prefix.length < 7) this.#prefix += char;
      }
      if (
        this.#line > 1024 * 1024 ||
        this.#frame + (this.#prefix.startsWith(":") ? 0 : this.#line) > 1024 * 1024
      )
        throw new Error("MCP SSE unfinished frame exceeds 1 MiB");
    }
  }
}
function messageForStream(value: unknown, input: McpHttpBodyInput): { terminal: boolean } {
  if (!protocolRecord(value) || value.jsonrpc !== "2.0")
    throw new Error("MCP HTTP JSON-RPC envelope is invalid");
  assertBoundedJson(value);
  if (Object.hasOwn(value, "method")) {
    if (
      typeof value.method !== "string" ||
      Object.hasOwn(value, "result") ||
      Object.hasOwn(value, "error")
    )
      throw new Error("MCP HTTP method envelope is invalid");
    if (input.era === "modern" && Object.hasOwn(value, "id"))
      throw new Error("MCP modern response stream cannot contain server requests");
    const metadata =
      protocolRecord(value.params) && protocolRecord(value.params._meta)
        ? value.params._meta
        : undefined;
    if (
      (input.subscription && metadata?.[MCP_META.subscriptionId] !== input.requestId) ||
      (input.era === "modern" &&
        metadata?.[MCP_META.subscriptionId] !== undefined &&
        !input.subscription)
    )
      throw new Error("MCP subscription notification does not belong to its response stream");
    return { terminal: false };
  }
  if (
    input.notificationsOnly ||
    value.id !== input.requestId ||
    Object.hasOwn(value, "result") === Object.hasOwn(value, "error")
  )
    throw new Error("MCP response does not belong to its request");
  return { terminal: true };
}
/** The result may be delivered early; return only after real cancel/release confirmation. */
export async function readMcpHttpBody(input: McpHttpBodyInput): Promise<void> {
  input.owner.confirmed = false;
  const body = input.response.body;
  if (body === null) {
    input.owner.confirmed = true;
    if (input.empty || input.errorResponse) return;
    throw new Error("MCP HTTP response has no body");
  }
  const reader = body.getReader();
  input.owner.reader = reader;
  let ended = false,
    terminal = false,
    total = 0,
    primary: unknown,
    failed = false;
  let cancellation: Promise<void> | undefined;
  const cancel = (): Promise<void> => {
    cancellation ??= Promise.resolve().then(() => reader.cancel(input.signal.reason));
    input.owner.cancel = cancellation;
    void cancellation.catch(() => undefined);
    return cancellation;
  };
  const abort = (): void => {
    void cancel();
  };
  input.signal.addEventListener("abort", abort, { once: true });
  const contentType = (input.response.headers.get("content-type") ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  const sse = !input.errorResponse && contentType === "text/event-stream";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const frame = new FrameBytes();
  const chunks: Uint8Array[] = [];
  let windowAt = Date.now(),
    eventCount = 0,
    windowBytes = 0;
  const rate = (bytes = 0, event = false): void => {
    const now = Date.now();
    if (now - windowAt >= 1000 || now < windowAt) {
      windowAt = now;
      eventCount = 0;
      windowBytes = 0;
    }
    windowBytes += bytes;
    if (event) eventCount++;
    if (eventCount > 256 || windowBytes > 16 * 1024 * 1024)
      throw new Error("MCP SSE event or byte rate exceeds limit");
  };
  const parser = createParser({
    maxBufferSize: 1024 * 1024,
    onComment: () => rate(0, true),
    onError: (error) => {
      if (error.type === "max-buffer-size-exceeded") throw error;
    },
    onEvent: (event) => {
      if (terminal) return;
      rate(0, true);
      if (event.event !== undefined && event.event !== "" && event.event !== "message")
        throw new Error("MCP SSE event type is unsupported");
      if (Buffer.byteLength(event.data, "utf8") > 1024 * 1024)
        throw new Error("MCP SSE event exceeds 1 MiB");
      const value: unknown = JSON.parse(event.data);
      const status = messageForStream(value, input);
      input.signal.throwIfAborted();
      input.dispatch(value);
      terminal = status.terminal;
    },
  });
  try {
    input.signal.throwIfAborted();
    if (!input.empty && !input.errorResponse && !sse && contentType !== "application/json")
      throw new Error("MCP HTTP Content-Type is unsupported");
    if (input.notificationsOnly && !sse) throw new Error("MCP notification stream requires SSE");
    for (;;) {
      input.owner.read = reader.read();
      const chunk = await input.owner.read.catch((error: unknown) => {
        input.owner.readFailure = error;
        throw error;
      });
      input.signal.throwIfAborted();
      if (chunk.done) {
        ended = true;
        break;
      }
      if (!(chunk.value instanceof Uint8Array)) throw new Error("MCP HTTP chunk is not bytes");
      total += chunk.value.byteLength;
      if ((!sse || (!input.subscription && !input.notificationsOnly)) && total > MCP_MESSAGE_BYTES)
        throw new Error("MCP HTTP response exceeds 4 MiB");
      if (input.empty && total > 0) throw new Error("MCP HTTP 202 body must be empty");
      if (sse) {
        rate(chunk.value.byteLength);
        for (let offset = 0; offset < chunk.value.byteLength && !terminal; offset += 4096) {
          const text = decoder.decode(chunk.value.subarray(offset, offset + 4096), {
            stream: true,
          });
          frame.feed(text);
          parser.feed(text);
        }
        if (terminal) break;
      } else chunks.push(chunk.value.slice());
    }
    if (sse) {
      const trailing = decoder.decode();
      if (trailing) {
        frame.feed(trailing);
        parser.feed(trailing);
      }
      if (!terminal && !input.notificationsOnly)
        throw new Error("MCP response stream ended before its terminal response");
    } else if (input.errorResponse) {
      const text = decoder.decode(Buffer.concat(chunks));
      if (
        text.length &&
        (contentType === "application/json" || (input.onErrorBody && total <= 64 * 1024))
      ) {
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch {
          value = undefined;
        }
        if (value !== undefined && total <= 64 * 1024) input.onErrorBody?.(value);
        if (
          protocolRecord(value) &&
          value.jsonrpc === "2.0" &&
          protocolRecord(value.error) &&
          Number.isSafeInteger(value.error.code) &&
          typeof value.error.message === "string"
        ) {
          assertBoundedJson(value);
          input.dispatch(value);
        }
      }
    } else if (!input.empty) {
      const value: unknown = JSON.parse(decoder.decode(Buffer.concat(chunks)));
      if (!messageForStream(value, input).terminal)
        throw new Error("MCP JSON response is not terminal");
      input.dispatch(value);
    }
  } catch (error) {
    failed = true;
    primary = error;
  }
  const closing: unknown[] = [];
  input.signal.removeEventListener("abort", abort);
  let cancelConfirmed = ended;
  if (!ended) {
    try {
      await cancel();
      cancelConfirmed = true;
    } catch (error) {
      closing.push(error);
    }
  }
  try {
    reader.releaseLock();
  } catch (error) {
    closing.push(error);
  }
  input.owner.confirmed = cancelConfirmed && closing.length === 0;
  if (failed && closing.length)
    throw new AggregateError([primary, ...closing], "MCP response and reader settlement failed", {
      cause: primary,
    });
  if (failed) throw primary;
  if (closing.length)
    throw new AggregateError(closing, "MCP reader settlement is unconfirmed", {
      cause: closing[0],
    });
}
