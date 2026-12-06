import { mkdir, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Writable } from "node:stream";
import {
  assertWindowsOutputAvailable,
  windowsOutputFd,
  writeWindowsOutput,
} from "./exec-output-windows.js";

// JSONL can escape each character of the API's bounded 16MiB reply.
const OUTPUT_BYTES = 6 * 16 * 1024 * 1024 + 64 * 1024;
const CHUNK_CHARS = 8 * 1024;
const OUTPUT_TIMEOUT_MS = 30_000;
const activeOutputs = new WeakSet<Writable>();
const failedOutputs = new WeakSet<Writable>();

/** Retain the same descriptor when its physical close is not confirmed. */
export class ExecOutputCloseError extends Error {
  constructor(
    cause: unknown,
    private readonly file: FileHandle,
  ) {
    super("codant exec：输出文件关闭未确认。", { cause });
  }

  confirmClose(): Promise<void> {
    return this.file.close();
  }
}

function checkText(text: string): void {
  if (text.length > OUTPUT_BYTES) throw new Error("codant exec：输出超过 JSONL 字节预算。");
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff))
        throw new Error("codant exec：输出包含无效 Unicode。");
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error("codant exec：输出包含无效 Unicode。");
    }
  }
  if (Buffer.byteLength(text, "utf8") > OUTPUT_BYTES) {
    throw new Error("codant exec：输出超过 JSONL 字节预算。");
  }
}

function* outputChunks(text: string): Generator<Buffer, void> {
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + CHUNK_CHARS);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    yield Buffer.from(text.slice(start, end), "utf8");
    start = end;
  }
}

/** Confirm each original write callback and, on backpressure, its drain. */
export async function writeExecOutput(
  stream: Writable,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  checkText(text);
  assertWindowsOutputAvailable(stream);
  if (activeOutputs.has(stream)) throw new Error("codant exec：输出流已有待确认写入。");
  if (
    failedOutputs.has(stream) ||
    stream.destroyed ||
    stream.closed ||
    stream.writableEnded ||
    stream.errored !== null
  ) {
    throw new Error("codant exec：输出流已失败或关闭，不能重放输出。");
  }
  if (stream.writableObjectMode) throw new Error("codant exec：输出必须使用字节流。");
  const windowsFd = windowsOutputFd(stream);
  if (windowsFd !== undefined) {
    activeOutputs.add(stream);
    try {
      await writeWindowsOutput(stream, windowsFd, outputChunks(text), OUTPUT_TIMEOUT_MS, signal);
    } catch (error) {
      failedOutputs.add(stream);
      throw error;
    } finally {
      activeOutputs.delete(stream);
    }
    return;
  }
  activeOutputs.add(stream);
  const failures: unknown[] = [];
  const record = (error: unknown): void => {
    if (!failures.includes(error)) failures.push(error);
  };
  const failure = (): unknown =>
    failures.length === 1
      ? failures[0]
      : new AggregateError(failures, "codant exec：输出未确认。", { cause: failures[0] });
  let attached = false;
  let eventFailed = false;
  let pendingCheck: (() => void) | undefined;
  let pendingReject: ((error: unknown) => void) | undefined;
  let pendingDrain: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onError = (error: Error): void => {
    eventFailed = true;
    record(error);
    pendingReject?.(failure());
  };
  const onClose = (): void => {
    eventFailed = true;
    record(new Error("codant exec：输出流在写入确认前关闭。"));
    pendingReject?.(failure());
  };
  const onAbort = (): void => {
    record(signal?.reason);
    // Stop new writes but keep ownership of this already accepted callback.
    pendingCheck?.();
  };
  let caught = false;
  let primary: unknown;
  try {
    stream.on("error", onError);
    stream.on("close", onClose);
    attached = true;
    signal?.addEventListener("abort", onAbort, { once: true });
    signal?.throwIfAborted();
    timer = setTimeout(() => {
      record(new Error("codant exec：30 秒内未确认完整输出；不重放已接收的字节。"));
      pendingReject?.(failure());
    }, OUTPUT_TIMEOUT_MS);
    for (const chunk of outputChunks(text)) {
      if (failures.length > 0) throw failure();
      signal?.throwIfAborted();
      await new Promise<void>((resolveWrite, rejectWrite) => {
        let settled = false;
        let returned = false;
        let callbackDone = false;
        let callbackFailed = false;
        let drained = false;
        let needsDrain = false;
        const detach = (): void => {
          stream.removeListener("drain", drain);
          if (pendingCheck === check) pendingCheck = undefined;
          if (pendingReject === reject) pendingReject = undefined;
          if (pendingDrain === drain) pendingDrain = undefined;
        };
        const settle = (error?: { readonly reason: unknown }): void => {
          if (settled) return;
          settled = true;
          try {
            detach();
          } catch (cleanup) {
            if (error !== undefined) record(error.reason);
            record(cleanup);
            rejectWrite(failure());
            return;
          }
          if (error !== undefined) rejectWrite(error.reason);
          else resolveWrite();
        };
        const reject = (error: unknown): void => settle({ reason: error });
        const check = (): void => {
          if (settled || !returned || !callbackDone) return;
          if (eventFailed) reject(failure());
          else if (callbackFailed)
            return; // Node emits its error after the callback.
          else if (failures.length > 0) reject(failure());
          else if (!needsDrain || drained) {
            settle();
          }
        };
        const drain = (): void => {
          drained = true;
          check();
        };
        pendingCheck = check;
        pendingReject = reject;
        pendingDrain = drain;
        try {
          stream.on("drain", drain);
          needsDrain = !stream.write(chunk, (error?: Error | null) => {
            callbackDone = true;
            if (error != null) {
              callbackFailed = true;
              record(error);
              // A timed-out original write may fail later. Consume only its
              // following native error; the caller already received unknown.
              if (!attached)
                stream.once("error", (late: Error) => {
                  record(late);
                });
            }
            check();
          });
          returned = true;
          check();
        } catch (error) {
          record(error);
          reject(failure());
        }
      });
    }
    if (failures.length > 0) throw failure();
    signal?.throwIfAborted();
  } catch (error) {
    caught = true;
    primary = error;
    failedOutputs.add(stream);
    throw error;
  } finally {
    const cleanupFailures: unknown[] = [];
    attached = false;
    for (const cleanup of [
      () => {
        if (timer !== undefined) clearTimeout(timer);
      },
      () => stream.removeListener("error", onError),
      () => stream.removeListener("close", onClose),
      () => {
        if (pendingDrain !== undefined) stream.removeListener("drain", pendingDrain);
      },
      () => signal?.removeEventListener("abort", onAbort),
    ]) {
      try {
        cleanup();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    activeOutputs.delete(stream);
    if (cleanupFailures.length > 0) {
      failedOutputs.add(stream);
      throw new AggregateError(
        caught ? [primary, ...cleanupFailures] : cleanupFailures,
        "codant exec：输出监听收尾未确认。",
        caught ? { cause: primary } : undefined,
      );
    }
  }
}

/** Write only the user-selected path; retain failed output and its original FD. */
export async function writeExecOutputFile(
  path: string,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  checkText(text);
  const outputPath = resolve(path);
  await mkdir(dirname(outputPath), { recursive: true });
  signal?.throwIfAborted();
  let file: FileHandle;
  try {
    file = await open(outputPath, "r+");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    signal?.throwIfAborted();
    file = await open(outputPath, "wx");
  }
  let failed = false;
  let primary: unknown;
  try {
    signal?.throwIfAborted();
    const stat = await file.stat();
    signal?.throwIfAborted();
    if (!stat.isFile()) throw new Error("codant exec：输出路径必须是普通文件。");
    await file.truncate(0);
    signal?.throwIfAborted();
    let position = 0;
    for (const chunk of outputChunks(text)) {
      let offset = 0;
      while (offset < chunk.length) {
        signal?.throwIfAborted();
        const length = chunk.length - offset;
        const { bytesWritten } = await file.write(chunk, offset, length, position);
        signal?.throwIfAborted();
        if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > length) {
          throw new Error("codant exec：输出文件写入字节确认无效。");
        }
        offset += bytesWritten;
        position += bytesWritten;
      }
    }
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    try {
      await file.close();
    } catch (close) {
      const reasons = failed
        ? [primary, close]
        : signal?.aborted === true
          ? [signal.reason, close]
          : [close];
      const cause =
        reasons.length > 1
          ? new AggregateError(reasons, "codant exec：文件写入与关闭均未确认。", {
              cause: reasons[0],
            })
          : close;
      throw new ExecOutputCloseError(cause, file);
    }
  }
  signal?.throwIfAborted();
}
