import { write } from "node:fs";
import type { Writable } from "node:stream";
import { isMainThread } from "node:worker_threads";

// stdout and stderr may refer to the same pipe after shell redirection.
let outputOwned = false;
let outputOwnerFailure: unknown;

function ownershipError(): Error {
  return new Error(
    "codant exec：标准输出仍有未确认的写入或监听收尾。",
    outputOwnerFailure === undefined ? undefined : { cause: outputOwnerFailure },
  );
}

function isStandardStream(stream: Writable): boolean {
  return stream === process.stdout || stream === process.stderr;
}

export function assertWindowsOutputAvailable(stream: Writable): void {
  if (process.platform === "win32" && isStandardStream(stream) && outputOwned) {
    throw ownershipError();
  }
}

/** Only use the process-owned fd in the main thread, never an arbitrary Writable. */
export function windowsOutputFd(stream: Writable): number | undefined {
  if (process.platform !== "win32" || !isMainThread || !isStandardStream(stream)) return undefined;
  const standard = stream === process.stdout ? process.stdout : process.stderr;
  if (standard.isTTY === true) return undefined;
  const expected = stream === process.stdout ? 1 : 2;
  if (standard.fd !== expected) throw new Error("codant exec：无法确认 Windows 标准输出句柄。");
  return expected;
}

/**
 * Keep the original write and shared ownership after a logical timeout until its callback settles.
 * This does not close or replace the process-owned descriptor.
 */
export function writeWindowsOutput(
  stream: Writable,
  fd: number,
  chunks: Iterable<Buffer>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (outputOwned) throw ownershipError();
  outputOwned = true;
  const failures: unknown[] = [];
  const record = (error: unknown): void => {
    if (!failures.includes(error)) failures.push(error);
  };
  const failure = (): unknown =>
    failures.length === 1
      ? failures[0]
      : new AggregateError(failures, "codant exec：输出未确认。", { cause: failures[0] });

  return new Promise<void>((resolve, reject) => {
    let logicalDone = false;
    const failEarly = (error: unknown): void => {
      record(error);
      if (!logicalDone) {
        logicalDone = true;
        reject(failure());
      }
    };
    const onError = (error: Error): void => failEarly(error);
    const onClose = (): void => failEarly(new Error("codant exec：输出流在写入确认前关闭。"));
    const onAbort = (): void => record(signal?.reason);

    const run = async (): Promise<void> => {
      let errorAttached = false;
      let closeAttached = false;
      let abortAttached = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        stream.on("error", onError);
        errorAttached = true;
        stream.on("close", onClose);
        closeAttached = true;
        signal?.addEventListener("abort", onAbort, { once: true });
        abortAttached = signal !== undefined;
        signal?.throwIfAborted();
        timer = setTimeout(
          () => failEarly(new Error("codant exec：30 秒内未确认完整输出；不重放已接收的字节。")),
          timeoutMs,
        );
        for (const chunk of chunks) {
          let offset = 0;
          while (offset < chunk.length) {
            if (failures.length > 0) throw failure();
            signal?.throwIfAborted();
            const remaining = chunk.length - offset;
            const bytes = await new Promise<number>((resolveWrite, rejectWrite) => {
              write(fd, chunk, offset, remaining, null, (error, count) => {
                if (error !== null) rejectWrite(error);
                else resolveWrite(count);
              });
            });
            if (!Number.isInteger(bytes) || bytes <= 0 || bytes > remaining) {
              throw new Error("codant exec：标准输出写入字节确认无效。");
            }
            offset += bytes;
            if (failures.length > 0) throw failure();
          }
        }
        signal?.throwIfAborted();
      } catch (error) {
        record(error);
      } finally {
        let cleanupFailed = false;
        for (const cleanup of [
          () => {
            if (timer !== undefined) clearTimeout(timer);
          },
          () => {
            if (errorAttached) stream.removeListener("error", onError);
          },
          () => {
            if (closeAttached) stream.removeListener("close", onClose);
          },
          () => {
            if (abortAttached) signal?.removeEventListener("abort", onAbort);
          },
        ]) {
          try {
            cleanup();
          } catch (error) {
            cleanupFailed = true;
            record(error);
          }
        }
        if (cleanupFailed) outputOwnerFailure = failure();
        else outputOwned = false;
      }
      if (!logicalDone) {
        logicalDone = true;
        if (failures.length > 0) reject(failure());
        else resolve();
      }
    };
    // run owns every dispatched fd write through its original callback, even after early failure.
    void run();
  });
}
