import type { ReadableStreamReadResult } from "node:stream/web";

import { ModelFailure } from "./types.js";

const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_EMPTY_CHUNKS = 65_536;

/** Read and close the original body before reporting physical completion, including invalid JSON. */
export async function readJsonBody(
  response: Response,
  signal: AbortSignal,
  closed: () => void,
  retain: (
    role: "reader" | "read" | "cancel" | "closed" | "close" | "failure",
    original: object,
  ) => void,
  parse: (text: string) => unknown = JSON.parse,
): Promise<unknown> {
  if (response.body === null) {
    closed();
    return JSON.parse("") as unknown;
  }
  const reader = response.body.getReader();
  retain("reader", reader);
  const originalClosed = reader.closed;
  retain("closed", originalClosed);
  void originalClosed.catch(() => undefined);
  const decoder = new TextDecoder();
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  let cancelling: Promise<void> | undefined;
  let complete = false;
  let failed = false;
  let primary: unknown;
  let text = "";
  let bytes = 0;
  let emptyChunks = 0;
  const cancel = (): void => {
    try {
      cancelling ??= reader.cancel(signal.reason);
    } catch (error) {
      cancelling ??= Promise.reject(error);
    }
    retain("cancel", cancelling);
    void cancelling.catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    for (;;) {
      signal.throwIfAborted();
      pending = reader.read();
      retain("read", pending);
      const next = await pending;
      signal.throwIfAborted();
      if (next.done) {
        complete = true;
        break;
      }
      // Measure delivered bytes before decoding; Content-Length may describe compressed data.
      if (next.value.byteLength > MAX_JSON_BYTES - bytes)
        throw new ModelFailure(
          "INVALID",
          "模型JSON响应超过16MiB限制，请减小输出上限或使用流式响应",
        );
      if (next.value.byteLength === 0 && ++emptyChunks > MAX_EMPTY_CHUNKS)
        throw new ModelFailure("INVALID", "模型JSON响应空数据块过多，请检查模型端点");
      bytes += next.value.byteLength;
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    signal.throwIfAborted();
    return parse(text);
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    if (!complete) cancel();
    signal.removeEventListener("abort", cancel);
    const closing = Promise.allSettled([pending, cancelling, originalClosed]);
    retain("close", closing);
    const outcomes = await closing;
    const read = outcomes[0];
    const cancelled = outcomes[1];
    const streamClosed = outcomes[2];
    // An errored native stream rejects cancel with its stored error without calling the source.
    const storedError =
      cancelled?.status === "rejected" &&
      streamClosed?.status === "rejected" &&
      cancelled.reason !== null &&
      typeof cancelled.reason === "object" &&
      cancelled.reason === streamClosed.reason &&
      (read?.status !== "rejected" || read.reason === cancelled.reason);
    const fulfilled = outcomes.every((outcome) => outcome.status === "fulfilled");
    const confirmed = fulfilled || storedError;
    let released = false;
    let releaseError: unknown;
    if (confirmed)
      try {
        reader.releaseLock();
        released = true;
      } catch (error) {
        releaseError = error;
      }
    if (!released) {
      const errors: unknown[] = failed ? [primary] : [];
      for (const outcome of outcomes)
        if (outcome.status === "rejected" && !errors.includes(outcome.reason))
          errors.push(outcome.reason);
      if (confirmed && !errors.includes(releaseError)) errors.push(releaseError);
      const failure = new ModelFailure("TRANSPORT", "模型JSON响应原始取消未确认");
      Object.defineProperty(failure, "cause", {
        value: new AggregateError(errors, "模型JSON响应读取及收束失败"),
        configurable: true,
        writable: true,
      });
      retain("failure", failure);
      throw failure;
    }
    closed();
  }
}
