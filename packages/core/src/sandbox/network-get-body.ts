/** Streaming content decoding preserves fetch's text semantics without unbounded buffers. */
import { Readable, Transform } from "node:stream";
import type { TransformCallback } from "node:stream";
import { createGunzip, createInflate, createInflateRaw, createBrotliDecompress } from "node:zlib";
import type { IncomingMessage } from "node:http";
import type { NetworkGetEntry } from "./network-get-resources.js";

/** Deflate's original fetch-compatible first-byte choice, with ordinary stream backpressure. */
class DeflateStream extends Transform {
  #decoder: Transform | undefined;
  constructor(readonly entry: NetworkGetEntry) {
    super({ highWaterMark: 16384 });
  }
  override _read(size: number): void {
    this.#decoder?.resume();
    super._read(size);
  }
  override _transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback): void {
    void encoding;
    if (chunk.byteLength === 0) {
      callback();
      return;
    }
    try {
      if (this.#decoder === undefined) {
        this.entry.assertOpen();
        const options = { chunkSize: 16384, highWaterMark: 16384 };
        const first = chunk[0] ?? 0;
        const decoder = (first & 15) === 8 ? createInflate(options) : createInflateRaw(options);
        this.#decoder = decoder;
        this.entry.ownBody(decoder);
        decoder.on("data", (decoded: Buffer) => {
          if (!this.push(decoded)) decoder.pause();
        });
        decoder.on("error", (cause: Error) => this.destroy(cause));
      }
      this.#decoder.write(chunk, callback);
    } catch (cause) {
      callback(cause instanceof Error ? cause : new Error("GET deflate 解码失败", { cause }));
    }
  }
  override _flush(callback: TransformCallback): void {
    const decoder = this.#decoder;
    if (decoder === undefined) {
      callback();
      return;
    }
    decoder.once("end", () => {
      callback();
    });
    decoder.end();
  }
  override _destroy(cause: Error | null, callback: (error?: Error | null) => void): void {
    try {
      this.#decoder?.destroy(cause ?? undefined);
    } catch (failure) {
      callback(
        failure instanceof Error ? failure : new Error("GET deflate 关闭失败", { cause: failure }),
      );
      return;
    }
    callback(cause);
  }
}

export function networkGetBody(
  message: IncomingMessage,
  entry: NetworkGetEntry,
): ReadableStream<Uint8Array> {
  const codings = (message.headers["content-encoding"] ?? "identity")
    .toString()
    .split(",")
    .map((value) => value.trim().toLowerCase());
  if (
    codings.length > 5 ||
    codings.some((coding) => !["identity", "gzip", "x-gzip", "deflate", "br"].includes(coding))
  )
    throw new Error("GET 响应编码不受支持");
  let stream: Readable = message;
  let encodedBytes = 0;
  const count = (chunk: Buffer): void => {
    encodedBytes += chunk.byteLength;
    if (encodedBytes > 64 * 1024 * 1024) {
      entry.note(new Error("GET 编码正文超过64MiB"));
      entry.stop();
    }
  };
  message.on("data", count);
  message.once("close", () => message.removeListener("data", count));
  for (const coding of codings.reverse()) {
    if (coding === "identity") continue;
    const options = { chunkSize: 16384, highWaterMark: 16384 };
    const decoder =
      coding === "br"
        ? createBrotliDecompress(options)
        : coding === "deflate"
          ? new DeflateStream(entry)
          : createGunzip(options);
    entry.ownBody(decoder);
    stream = stream.pipe(decoder);
  }
  return Readable.toWeb(stream, {
    strategy: { highWaterMark: 16384, size: (chunk: Uint8Array): number => chunk.byteLength },
  }) as ReadableStream<Uint8Array>;
}
