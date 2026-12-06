import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { TextDecoder } from "node:util";
import type { ExecImage } from "@codant/api/exec";
import { IMAGE_B64_CHARS, IMAGE_BYTES, IMAGE_COUNT } from "@codant/api/image-input-protocol";

const TEXT_BYTES = 1024 * 1024;
const IMAGE_FILE_BYTES = IMAGE_BYTES;
const IO_BYTES = 64 * 1024;
const consumedStdin = new WeakSet<Readable>();

/** Retain only the original failed close, without keeping the image bytes alive. */
export class ExecInputCloseError extends Error {
  constructor(
    cause: unknown,
    private readonly file: FileHandle,
  ) {
    super("codant exec：输入文件关闭未确认。", { cause });
  }

  confirmClose(): Promise<void> {
    return this.file.close();
  }
}

/** Read this stdin once; the caller decides how it combines with the argv prompt. */
export async function readExecStdin(
  stream: Readable & { readonly isTTY?: boolean },
  explicit: boolean,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  if (stream.isTTY === true && !explicit) return undefined;
  if (consumedStdin.has(stream)) throw new Error("codant exec：stdin 不能重复读取。");
  if (stream.destroyed || stream.closed || stream.readableEnded) {
    throw new Error("codant exec：stdin 已结束或关闭，完整输入未确认。");
  }
  if (stream.readableEncoding !== null || stream.readableObjectMode) {
    throw new Error("codant exec：stdin 必须保持原始字节来源。");
  }
  consumedStdin.add(stream);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text: string[] = [];
  let bytes = 0;
  let settled = false;
  let reading = false;
  let resolveInput: (value: string) => void = () => undefined;
  let rejectInput: (error: unknown) => void = () => undefined;
  const fail = (error: unknown): void => {
    if (settled) return;
    settled = true;
    rejectInput(error);
  };
  const onData = (chunk: unknown): void => {
    if (settled) return;
    try {
      signal?.throwIfAborted();
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
        throw new Error("codant exec：stdin 来源不是字节流。");
      }
      bytes += chunk.byteLength;
      if (bytes > TEXT_BYTES) throw new Error("codant exec：stdin 超过 1MiB UTF-8 预算。");
      const decoded = decoder.decode(chunk, { stream: true });
      if (decoded.length > 0) text.push(decoded);
    } catch (error) {
      fail(error);
    }
  };
  const onEnd = (): void => {
    if (settled) return;
    try {
      signal?.throwIfAborted();
      text.push(decoder.decode());
      settled = true;
      resolveInput(text.join(""));
    } catch (error) {
      fail(error);
    }
  };
  const onError = (error: Error): void => fail(error);
  const onClose = (): void => fail(new Error("codant exec：stdin 在完整 EOF 前关闭。"));
  const onAbort = (): void => fail(signal?.reason);
  let failed = false;
  let primary: unknown;
  try {
    return await new Promise<string>((resolveInputPromise, rejectInputPromise) => {
      resolveInput = resolveInputPromise;
      rejectInput = rejectInputPromise;
      stream.on("end", onEnd);
      stream.on("error", onError);
      stream.on("close", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
      signal?.throwIfAborted();
      reading = true;
      stream.on("data", onData);
    });
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    const failures: unknown[] = [];
    for (const cleanup of [
      () => stream.removeListener("data", onData),
      () => stream.removeListener("end", onEnd),
      () => stream.removeListener("error", onError),
      () => stream.removeListener("close", onClose),
      () => signal?.removeEventListener("abort", onAbort),
      () => {
        if (reading) stream.pause();
      },
    ]) {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failed ? [primary, ...failures] : failures,
        "codant exec：stdin 收尾未确认。",
        failed ? { cause: primary } : undefined,
      );
    }
  }
}

function imageMime(bytes: Buffer): ExecImage["mime"] | undefined {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

async function readImage(path: string, signal?: AbortSignal): Promise<ExecImage> {
  signal?.throwIfAborted();
  const file = await open(path, "r");
  let failed = false;
  let primary: unknown;
  let image: ExecImage | undefined;
  try {
    signal?.throwIfAborted();
    const before = await file.stat({ bigint: true });
    signal?.throwIfAborted();
    if (!before.isFile() || before.size < 0n || before.size > BigInt(IMAGE_FILE_BYTES)) {
      throw new Error("codant exec：图片必须是普通文件，原始字节不能超过 5MiB。");
    }
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let size = 0;
    while (size < buffer.length) {
      signal?.throwIfAborted();
      const length = Math.min(IO_BYTES, buffer.length - size);
      const { bytesRead } = await file.read(buffer, size, length, size);
      signal?.throwIfAborted();
      if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > length) {
        throw new Error("codant exec：图片读取字节确认无效。");
      }
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    signal?.throwIfAborted();
    if (
      size !== Number(before.size) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new Error("codant exec：图片来源变化或读取不完整，未接受图片。");
    }
    const bytes = buffer.subarray(0, size);
    const mime = imageMime(bytes);
    if (mime === undefined) throw new Error("codant exec：不支持的图片格式（png/jpeg/gif/webp）。");
    const dataB64 = bytes.toString("base64");
    if (dataB64.length > IMAGE_B64_CHARS)
      throw new Error("codant exec：图片 base64 超过编码预算。");
    image = { mime, dataB64 };
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    try {
      await file.close();
    } catch (close) {
      const aborted = signal?.aborted === true;
      const reasons = failed ? [primary, close] : aborted ? [signal?.reason, close] : [close];
      const cause =
        reasons.length > 1
          ? new AggregateError(reasons, "codant exec：图片读取与关闭均未确认。", {
              cause: reasons[0],
            })
          : close;
      throw new ExecInputCloseError(cause, file);
    }
  }
  signal?.throwIfAborted();
  if (image === undefined) throw new Error("codant exec：图片读取没有结果。");
  return image;
}

export async function readExecImages(
  paths: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<readonly ExecImage[]> {
  signal?.throwIfAborted();
  if (paths.length > IMAGE_COUNT) throw new Error("codant exec：最多 4 张图片。");
  const images: ExecImage[] = [];
  for (const path of paths) {
    images.push(await readImage(resolve(cwd, path), signal));
  }
  return Object.freeze(images);
}
