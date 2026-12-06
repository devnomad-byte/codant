/** Exact, private IDE discovery record. Never scan, publish, or remove a record. */
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";

import { assertPrivateRuntimePath, filesystemPathKey } from "@codant/core/runtime-paths";
import { z } from "zod";

const recordSchema = z.strictObject({
  version: z.literal(1),
  port: z.int().min(1).max(65535),
  pid: z.int().min(1),
  at: z.int().nonnegative(),
  instanceId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\x00-\x1f\x7f]+$/u),
  nonce: z.uuid(),
  token: z.string().regex(/^[0-9a-f]{64}$/u),
});

/** Private host data, never a webview snapshot or log payload. */
export type IdeBridgeRecord = Readonly<z.infer<typeof recordSchema>>;

export interface IdeBridgeRecordReader {
  read(): Promise<IdeBridgeRecord>;
  close(): Promise<void>;
}

function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.nlink === right.nlink
  );
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameObject(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function checkPrivate(path: string, fd?: number): Promise<BigIntStats> {
  const before = await lstat(path, { bigint: true });
  if (filesystemPathKey(await realpath(path)) !== filesystemPathKey(path))
    throw new Error("IDE record path contains a link or alias");
  await assertPrivateRuntimePath(path, before, fd);
  const after = await lstat(path, { bigint: true });
  if (!sameObject(before, after))
    throw new Error("IDE record object changed during privacy checks");
  return after;
}

async function checkOriginal(
  path: string,
  file: FileHandle,
  original: BigIntStats,
  directories: readonly Readonly<{ path: string; facts: BigIntStats }>[],
): Promise<void> {
  for (const directory of directories) {
    if (!sameObject(directory.facts, await checkPrivate(directory.path)))
      throw new Error("IDE record private directory was replaced");
  }
  const descriptor = await file.stat({ bigint: true });
  const named = await checkPrivate(path, file.fd);
  if (!sameFile(original, descriptor) || !sameFile(original, named))
    throw new Error("IDE record original file changed");
  await assertPrivateRuntimePath(path, descriptor, file.fd);
}

async function readBounded(file: FileHandle): Promise<Buffer> {
  const bytes = Buffer.alloc(4097);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > bytes.length - offset)
      throw new Error("IDE record returned an invalid read length");
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset > 4096) throw new Error("IDE record exceeds 4 KiB");
  return bytes.subarray(0, offset);
}

class ExactRecordReader implements IdeBridgeRecordReader {
  readonly #path: string;
  #file: FileHandle | undefined;
  #fileClose: Promise<void> | undefined;
  #closeFailure: unknown;
  #reading: Promise<IdeBridgeRecord> | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(path: string) {
    if (
      !isAbsolute(path) ||
      path.includes("\0") ||
      basename(dirname(path)) !== "run" ||
      !/^ide-bridge-[0-9a-f-]{36}\.json$/u.test(basename(path))
    )
      throw new Error("Select the exact absolute record path returned by codant serve --ide");
    this.#path = path;
  }

  read(): Promise<IdeBridgeRecord> {
    if (this.#closed) return Promise.reject(new Error("IDE record owner is closed"));
    if (this.#reading !== undefined) return this.#reading;
    if (this.#file !== undefined)
      return Promise.reject(
        new Error("IDE record original descriptor closure is unknown", {
          cause: this.#closeFailure,
        }),
      );
    const reading = this.#readOriginal();
    this.#reading = reading;
    const settled = (): void => {
      if (this.#reading === reading) this.#reading = undefined;
    };
    void reading.then(settled, settled);
    return reading;
  }

  #closeOriginal(): Promise<void> {
    if (this.#fileClose !== undefined) return this.#fileClose;
    const file = this.#file;
    if (file === undefined) return Promise.resolve();
    let closing: Promise<void>;
    try {
      closing = file.close();
    } catch (error) {
      closing = Promise.reject(error);
    }
    this.#fileClose = closing;
    void closing.then(
      () => {
        // Only fulfillment of this descriptor's FIRST close releases ownership.
        if (this.#file === file) {
          this.#file = undefined;
          this.#fileClose = undefined;
        }
      },
      (error: unknown) => {
        this.#closeFailure = error;
      },
    );
    return closing;
  }

  async #readOriginal(): Promise<IdeBridgeRecord> {
    const path = this.#path;
    const directories = [];
    for (const directory of [dirname(dirname(path)), dirname(path)]) {
      const facts = await checkPrivate(directory);
      if (!facts.isDirectory()) throw new Error("IDE record requires private parent directories");
      directories.push({ path: directory, facts });
    }
    const original = await checkPrivate(path);
    if (!original.isFile() || original.size < 1n || original.size > 4096n)
      throw new Error("IDE record must be a complete bounded ordinary file");
    if (this.#closed) throw new Error("IDE record owner is closed");
    const file = await open(path, "r");
    this.#file = file;
    let result: IdeBridgeRecord | undefined;
    let failure: Error | undefined;
    try {
      if (this.#closed) throw new Error("IDE record owner closed while opening its descriptor");
      await checkOriginal(path, file, original, directories);
      const bytes = await readBounded(file);
      if (BigInt(bytes.length) !== original.size)
        throw new Error("IDE record size changed during reading");
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
      } catch (error) {
        throw new Error("IDE record is not valid UTF-8 JSON", { cause: error });
      }
      const parsed = recordSchema.safeParse(raw);
      if (!parsed.success) throw new Error("IDE record fields are invalid");
      if (basename(path) !== `ide-bridge-${parsed.data.nonce}.json`)
        throw new Error("IDE record nonce does not match its selected name");
      await checkOriginal(path, file, original, directories);
      result = Object.freeze(parsed.data);
    } catch (error) {
      failure =
        error instanceof Error ? error : new Error("IDE record read failed", { cause: error });
    }
    try {
      await this.#closeOriginal();
    } catch (error) {
      const closeFailure = new Error("IDE record original descriptor did not close", {
        cause: error,
      });
      throw failure === undefined
        ? closeFailure
        : new AggregateError([failure, closeFailure], "IDE record read and close failed", {
            cause: failure,
          });
    }
    if (failure !== undefined) throw failure;
    if (this.#closed) throw new Error("IDE record owner closed during reading");
    if (result === undefined) throw new Error("IDE record result is unavailable");
    return result;
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    this.#closing = (async () => {
      // Wait for an already accepted open/read and its original first close.
      try {
        await this.#reading;
      } catch {
        /* read failure cannot prove or disprove FD closure */
      }
      if (this.#file !== undefined) await this.#closeOriginal();
    })();
    return this.#closing;
  }
}

/** One selected path, one host owner. Unknown descriptor closure seals further reads. */
export function createIdeBridgeRecordReader(path: string): IdeBridgeRecordReader {
  return new ExactRecordReader(path);
}
