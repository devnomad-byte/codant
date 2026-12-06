import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";

export type OwnedFileFacts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;

export interface FileVersion {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly bytes: number;
  readonly digest: string;
}

export interface FileSnapshot {
  readonly content: Buffer;
  readonly version: FileVersion;
}

/** Only a proven version conflict before publication is eligible for an edit retry. */
export class FileVersionConflict extends Error {
  constructor() {
    super("文件内容版本发生变化，请重新 read_file");
    this.name = "FileVersionConflict";
  }
}

/** Preserve the first close failure; a second FileHandle.close cannot prove that close succeeded. */
export class FileVersionCloseFailure extends Error {
  constructor(
    cause: unknown,
    readonly confirmClose: () => Promise<void>,
  ) {
    const detail =
      cause instanceof AggregateError
        ? cause.errors.map((error) => String(error)).join("；")
        : String(cause);
    super(`文件版本读取结束，但原 FD 关闭未确认：${detail}`, { cause });
    this.name = "FileVersionCloseFailure";
  }
}

export function sameFileMetadata(
  left: Pick<FileVersion, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">,
  right: Pick<FileVersion, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export function ownedFileFacts(value: BigIntStats): OwnedFileFacts {
  return Object.freeze({
    dev: value.dev,
    ino: value.ino,
    size: value.size,
    mtimeNs: value.mtimeNs,
    ctimeNs: value.ctimeNs,
    mode: value.mode,
    uid: value.uid,
    nlink: value.nlink,
  });
}
export function sameOwnedFileMetadata(left: OwnedFileFacts, right: OwnedFileFacts): boolean {
  return (
    sameFileMetadata(left, right) &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.nlink === right.nlink
  );
}

/** Path routing does not freeze a directory's unrelated children. Enumerators use full facts. */
export function samePathRouteMetadata(left: OwnedFileFacts, right: BigIntStats): boolean {
  if ((left.mode & 0o170000n) !== 0o040000n) return sameOwnedFileMetadata(left, right);
  return (
    right.isDirectory() &&
    !right.isSymbolicLink() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid
  );
}

export function fileVersion(info: BigIntStats, bytes: number, digest: string): FileVersion {
  return Object.freeze({
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    bytes,
    digest,
  });
}

export function snapshotMatches(snapshot: FileSnapshot, observed: FileVersion): boolean {
  return (
    sameFileMetadata(snapshot.version, observed) &&
    observed.bytes <= snapshot.content.length &&
    createHash("sha256").update(snapshot.content.subarray(0, observed.bytes)).digest("hex") ===
      observed.digest
  );
}

/** A complete edit basis; unlike read_file this is not a model-visible scanning operation. */
export async function readFileSnapshot(path: string, maxBytes?: number): Promise<FileSnapshot> {
  if (
    maxBytes !== undefined &&
    (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 8 * 1024 * 1024)
  )
    throw new RangeError("补丁完整 snapshot 读取预算须在 0～8MiB 内");
  const file = await open(path, "r");
  let failure: unknown;
  let failed = false;
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Not a regular file");
    let content: Buffer;
    if (maxBytes === undefined) content = await file.readFile();
    else {
      if (before.size > BigInt(maxBytes))
        throw new RangeError("补丁完整 snapshot 超过剩余字节预算");
      const buffer = Buffer.alloc(64 * 1024);
      const pieces: Buffer[] = [];
      let used = 0;
      for (;;) {
        const { bytesRead } = await file.read(
          buffer,
          0,
          Math.min(buffer.length, maxBytes + 1 - used),
          null,
        );
        if (bytesRead === 0) break;
        used += bytesRead;
        if (used > maxBytes) throw new RangeError("补丁完整 snapshot 超过剩余字节预算");
        pieces.push(Buffer.from(buffer.subarray(0, bytesRead)));
      }
      content = Buffer.concat(pieces, used);
    }
    const after = await file.stat({ bigint: true });
    if (!sameFileMetadata(before, after) || after.size !== BigInt(content.length))
      throw new FileVersionConflict();
    return {
      content,
      version: fileVersion(
        after,
        content.length,
        createHash("sha256").update(content).digest("hex"),
      ),
    };
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await file.close();
    } catch (closeError) {
      const cause = !failed
        ? closeError
        : new AggregateError([failure, closeError], "文件版本读取与原 FD 关闭均失败", {
            cause: failure,
          });
      throw new FileVersionCloseFailure(cause, () => {
        void file;
        return Promise.reject(closeError);
      });
    }
  }
}

/** Bounded memory even when checking a complete edit snapshot before rename. */
export async function assertFileVersion(
  path: string,
  expected: FileVersion | null,
  retainClose = false,
): Promise<void> {
  let file;
  try {
    file = await open(path, "r");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      if (expected === null) return;
      throw new FileVersionConflict();
    }
    throw error;
  }
  let failure: unknown;
  let failed = false;
  try {
    if (expected === null || !sameFileMetadata(await file.stat({ bigint: true }), expected))
      throw new FileVersionConflict();
    const buffer = Buffer.alloc(64 * 1024),
      hash = createHash("sha256");
    let used = 0;
    while (used < expected.bytes) {
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, expected.bytes - used),
        null,
      );
      if (bytesRead === 0) throw new FileVersionConflict();
      hash.update(buffer.subarray(0, bytesRead));
      used += bytesRead;
    }
    if (
      hash.digest("hex") !== expected.digest ||
      !sameFileMetadata(await file.stat({ bigint: true }), expected) ||
      !sameFileMetadata(await stat(path, { bigint: true }), expected)
    )
      throw new FileVersionConflict();
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await file.close();
    } catch (closeError) {
      if (!retainClose) throw closeError;
      const cause = !failed
        ? closeError
        : new AggregateError([failure, closeError], "文件版本核验与原 FD 关闭均失败", {
            cause: failure,
          });
      throw new FileVersionCloseFailure(cause, () => {
        void file;
        return Promise.reject(closeError);
      });
    }
  }
}
