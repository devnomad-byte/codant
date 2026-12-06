import type { RuntimeLogs } from "./runtime-logs.js";

/** CLI serve only: retain terminal behavior, persist no arbitrary stderr body. */
export function captureDaemonDiagnostics(logs: RuntimeLogs): () => void {
  const original = process.stderr.write;
  const write: typeof process.stderr.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    try {
      const bytes =
        typeof chunk === "string"
          ? Buffer.byteLength(
              chunk,
              typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8",
            )
          : chunk.byteLength;
      logs.daemon("unstructured_omitted", bytes);
    } catch {
      /* Logging may not change the original stream's callback/backpressure contract. */
    }
    return original.call(
      process.stderr,
      chunk,
      typeof encodingOrCallback === "string" ? encodingOrCallback : undefined,
      typeof encodingOrCallback === "function" ? encodingOrCallback : callback,
    );
  };
  process.stderr.write = write;
  return () => {
    if (process.stderr.write === write) process.stderr.write = original;
  };
}
