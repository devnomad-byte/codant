import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, rename } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import type { AuthFileOwner } from "./auth-file-owner.js";
import {
  AuthStorageError,
  AUTH_CREATE_FLAGS,
  AUTH_READ_FLAGS,
  authFileIdentity,
  authParent,
  readAuthBytes,
  sameAuthObject,
  sameAuthVersion,
} from "./auth-file-owner.js";
import { parseAuthRecord } from "./auth-codec.js";
import type { AuthRecord } from "./auth-codec.js";

export interface AuthSnapshot {
  readonly path: string;
  readonly parent: BigIntStats | undefined;
  readonly identity: BigIntStats | undefined;
  readonly handle: FileHandle | undefined;
  readonly bytes: Buffer;
  readonly record: AuthRecord;
  /** Registered before the first close admission; a rejection must never trigger another close. */
  closePromise?: Promise<void>;
}

export async function readAuthSnapshot(owner: AuthFileOwner, path: string): Promise<AuthSnapshot> {
  const absolute = resolve(path);
  const parent = await authParent(absolute, false);
  if (parent === undefined)
    return {
      path: absolute,
      parent,
      identity: undefined,
      handle: undefined,
      bytes: Buffer.alloc(0),
      record: {},
    };
  let handle: FileHandle;
  try {
    handle = await owner.open(absolute, AUTH_READ_FLAGS);
  } catch (error) {
    if (error instanceof AuthStorageError && error.state === "missing")
      return {
        path: absolute,
        parent,
        identity: undefined,
        handle: undefined,
        bytes: Buffer.alloc(0),
        record: {},
      };
    throw error;
  }
  let bytes: Buffer | undefined;
  try {
    const identity = await authFileIdentity(absolute, handle);
    if (identity.size > 1_048_576n) throw new AuthStorageError("privacy");
    bytes = await readAuthBytes(handle);
    if (!sameAuthVersion(identity, await authFileIdentity(absolute, handle))) {
      bytes.fill(0);
      throw new AuthStorageError("changed");
    }
    const latestParent = await authParent(absolute, false);
    if (latestParent === undefined || !sameAuthObject(parent, latestParent)) {
      bytes.fill(0);
      throw new AuthStorageError("changed");
    }
    return { path: absolute, parent, identity, handle, bytes, record: parseAuthRecord(bytes) };
  } catch (error) {
    bytes?.fill(0);
    await owner.close(handle);
    throw error;
  }
}

function closeAuthSnapshot(owner: AuthFileOwner, snapshot: AuthSnapshot): Promise<void> {
  const handle = snapshot.handle;
  if (handle === undefined) return Promise.resolve();
  return (snapshot.closePromise ??= Promise.resolve().then(() => owner.close(handle)));
}

export async function releaseAuthSnapshot(
  owner: AuthFileOwner,
  snapshot: AuthSnapshot,
): Promise<void> {
  try {
    await closeAuthSnapshot(owner, snapshot);
  } finally {
    snapshot.bytes.fill(0);
  }
}

async function sameParent(path: string, expected: BigIntStats): Promise<void> {
  const latest = await authParent(path, false);
  if (latest === undefined || !sameAuthObject(expected, latest))
    throw new AuthStorageError("changed");
}

async function writePrivate(
  owner: AuthFileOwner,
  path: string,
  bytes: Buffer,
): Promise<BigIntStats> {
  const handle = await owner.open(path, AUTH_CREATE_FLAGS);
  try {
    await authFileIdentity(path, handle);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
      if (bytesWritten <= 0) throw new AuthStorageError("unknown");
      offset += bytesWritten;
    }
    await handle.sync();
    const identity = await authFileIdentity(path, handle);
    const actual = await readAuthBytes(handle);
    try {
      if (!actual.equals(bytes)) throw new AuthStorageError("changed");
    } finally {
      actual.fill(0);
    }
    if (!sameAuthVersion(identity, await authFileIdentity(path, handle)))
      throw new AuthStorageError("changed");
    return identity;
  } catch (error) {
    throw error instanceof AuthStorageError ? error : new AuthStorageError("unknown");
  } finally {
    await owner.close(handle);
  }
}

export class AuthWriterGuard {
  readonly #id: string;
  readonly #path: string;
  readonly #expected: Buffer;
  readonly #handle: FileHandle;
  readonly #identity: BigIntStats;
  readonly #parent: BigIntStats;
  #finished: Promise<void> | undefined;

  private constructor(
    readonly owner: AuthFileOwner,
    path: string,
    handle: FileHandle,
    identity: BigIntStats,
    parent: BigIntStats,
    id: string,
    expected: Buffer,
  ) {
    this.#path = path;
    this.#handle = handle;
    this.#identity = identity;
    this.#parent = parent;
    this.#id = id;
    this.#expected = expected;
  }

  static async acquire(owner: AuthFileOwner, authPath: string): Promise<AuthWriterGuard> {
    const parent = await authParent(authPath, true);
    if (parent === undefined) throw new AuthStorageError("privacy");
    const path = resolve(authPath) + ".codant-writer";
    const id = randomUUID();
    const expected = Buffer.from(
      JSON.stringify({ version: 1, writerId: id, source: "codant-auth-writer" }) + "\n",
    );
    const handle = await owner.open(path, AUTH_CREATE_FLAGS);
    try {
      await authFileIdentity(path, handle);
      await handle.writeFile(expected);
      await handle.sync();
      const identity = await authFileIdentity(path, handle);
      const bytes = await readAuthBytes(handle);
      if (!bytes.equals(expected)) throw new AuthStorageError("changed");
      await sameParent(authPath, parent);
      return new AuthWriterGuard(owner, path, handle, identity, parent, id, expected);
    } catch (error) {
      await owner.close(handle);
      throw error instanceof AuthStorageError ? error : new AuthStorageError("unknown");
    }
  }

  async assert(): Promise<void> {
    await sameParent(this.#path, this.#parent);
    if (!sameAuthVersion(this.#identity, await authFileIdentity(this.#path, this.#handle)))
      throw new AuthStorageError("changed");
    const bytes = await readAuthBytes(this.#handle);
    if (!bytes.equals(this.#expected)) throw new AuthStorageError("changed");
  }

  get originalHandle(): FileHandle {
    return this.#handle;
  }

  finish(): Promise<void> {
    return (this.#finished ??= (async () => {
      await this.assert();
      // Reserve our own unique completion name; never replace a pre-existing completion record.
      const completed = this.#path + ".completed." + this.#id;
      const reservation = await writePrivate(this.owner, completed, Buffer.alloc(0));
      if (!sameAuthVersion(reservation, await lstat(completed, { bigint: true })))
        throw new AuthStorageError("changed");
      await this.owner.close(this.#handle);
      if (!sameAuthVersion(this.#identity, await lstat(this.#path, { bigint: true })))
        throw new AuthStorageError("changed");
      await sameParent(this.#path, this.#parent);
      await rename(this.#path, completed);
      if (!sameAuthObject(this.#identity, await lstat(completed, { bigint: true })))
        throw new AuthStorageError("changed");
    })());
  }
}

export async function verifyAuthSnapshot(snapshot: AuthSnapshot): Promise<void> {
  if (snapshot.parent !== undefined) await sameParent(snapshot.path, snapshot.parent);
  if (snapshot.identity === undefined || snapshot.handle === undefined) {
    try {
      await lstat(snapshot.path, { bigint: true });
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return;
      throw new AuthStorageError("unknown");
    }
    throw new AuthStorageError("changed");
  }
  if (!sameAuthVersion(snapshot.identity, await authFileIdentity(snapshot.path, snapshot.handle)))
    throw new AuthStorageError("changed");
  const bytes = await readAuthBytes(snapshot.handle);
  try {
    if (!bytes.equals(snapshot.bytes)) throw new AuthStorageError("changed");
  } finally {
    bytes.fill(0);
  }
  if (!sameAuthVersion(snapshot.identity, await authFileIdentity(snapshot.path, snapshot.handle)))
    throw new AuthStorageError("changed");
}

/** Windows maps FILE_ATTRIBUTE_READONLY to an absent owner write bit in stat mode. */
export function assertAuthSnapshotReplaceable(snapshot: AuthSnapshot): void {
  if (
    process.platform === "win32" &&
    snapshot.identity !== undefined &&
    (snapshot.identity.mode & 0o200n) === 0n
  )
    throw new AuthStorageError("readonly");
}

/** Cooperative writer guard + expected original; external editor final-window limitation is explicit. */
export async function publishAuthSnapshot(
  owner: AuthFileOwner,
  guard: AuthWriterGuard,
  snapshot: AuthSnapshot,
  next: Buffer,
): Promise<void> {
  const parent = await authParent(snapshot.path, false);
  if (parent === undefined) throw new AuthStorageError("privacy");
  await guard.assert();
  await verifyAuthSnapshot(snapshot);
  assertAuthSnapshotReplaceable(snapshot);
  if (snapshot.identity !== undefined)
    await writePrivate(
      owner,
      snapshot.path + ".original." + randomUUID() + ".toml",
      snapshot.bytes,
    );
  const temp = snapshot.path + ".pending." + randomUUID();
  const expected = await writePrivate(owner, temp, next);
  await guard.assert();
  await sameParent(snapshot.path, parent);
  await verifyAuthSnapshot(snapshot);
  if (process.platform === "win32" && snapshot.identity !== undefined) {
    // MoveFileEx cannot reliably replace a destination held open by our own snapshot.
    // Keep the original FD through the final byte/privacy check, then retain its exact close.
    await closeAuthSnapshot(owner, snapshot);
    await sameParent(snapshot.path, parent);
    if (!sameAuthVersion(snapshot.identity, await lstat(snapshot.path, { bigint: true })))
      throw new AuthStorageError("changed");
  }
  if (!sameAuthVersion(expected, await lstat(temp, { bigint: true })))
    throw new AuthStorageError("changed");
  await rename(temp, snapshot.path);
  const check = await readAuthSnapshot(owner, snapshot.path);
  try {
    if (
      check.identity === undefined ||
      !sameAuthObject(expected, check.identity) ||
      !check.bytes.equals(next)
    )
      throw new AuthStorageError("unknown");
    await guard.assert();
  } finally {
    await releaseAuthSnapshot(owner, check);
  }
}
