import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type * as AuthOwnerModule from "../src/model/auth-file-owner.js";
import {
  AUTH_CREATE_FLAGS,
  AUTH_READ_FLAGS,
  type AuthStorageError,
  type AuthFileOwner,
} from "../src/model/auth-file-owner.js";
import {
  publishAuthSnapshot,
  readAuthSnapshot,
  releaseAuthSnapshot,
  type AuthWriterGuard,
} from "../src/model/auth-storage.js";

interface RamFile {
  bytes: Buffer;
  facts: BigIntStats;
  closed: boolean;
}
interface RamPorts {
  lstat(path: string): Promise<BigIntStats>;
  identity(path: string, handle: FileHandle): Promise<BigIntStats>;
  read(handle: FileHandle): Promise<Buffer>;
  parent(path: string): Promise<BigIntStats>;
  rename(from: string, to: string): Promise<void>;
}

const io = vi.hoisted(() => ({ current: undefined as RamPorts | undefined }));
vi.mock("node:fs/promises", () => {
  const deny = (): never => {
    throw new Error("Unexpected native filesystem operation");
  };
  return {
    lstat: (path: string) => io.current?.lstat(path) ?? deny(),
    rename: (from: string, to: string) => io.current?.rename(from, to) ?? deny(),
    open: deny,
    mkdir: deny,
    realpath: deny,
  };
});
vi.mock("../src/model/auth-file-owner.js", async () => {
  const actual = await vi.importActual<typeof AuthOwnerModule>("../src/model/auth-file-owner.js");
  const deny = (): never => {
    throw new Error("Unexpected auth filesystem port");
  };
  return {
    ...actual,
    authParent: (path: string) => io.current?.parent(path) ?? deny(),
    authFileIdentity: (path: string, handle: FileHandle) =>
      io.current?.identity(path, handle) ?? deny(),
    readAuthBytes: (handle: FileHandle) => io.current?.read(handle) ?? deny(),
  };
});

/** RAM supplies only IO/privacy facts; production version comparators and publish/release stay real. */
function fixture(mode: "close-failure" | "changed-after-close") {
  const path = resolve("D:/__codant_ram_only__/auth.toml");
  let serial = 1n;
  // These are exactly the fields consumed by the actual sameAuthObject/sameAuthVersion.
  const facts = (size: number): BigIntStats =>
    ({
      dev: 1n,
      ino: serial++,
      mode: 0o100600n,
      uid: 1000n,
      nlink: 1n,
      size: BigInt(size),
      mtimeNs: 1n,
      ctimeNs: 1n,
    }) as BigIntStats;
  const parent = facts(0);
  const original: RamFile = {
    bytes: Buffer.from("[fixture]\nkeyring = true\n"),
    facts: facts(25),
    closed: false,
  };
  original.facts = { ...original.facts, size: BigInt(original.bytes.length) };
  const files = new Map<string, RamFile>([[path, original]]);
  const handles = new Map<FileHandle, { path: string; file: RamFile }>();
  let originalHandle: FileHandle | undefined;
  const closeCause = new Error("Original RAM close failed");
  const fileAt = (target: string): RamFile => {
    const file = files.get(target);
    if (file === undefined) throw new Error("Unexpected RAM path");
    return file;
  };
  const handleAt = (handle: FileHandle) => {
    const entry = handles.get(handle);
    if (entry === undefined || entry.file.closed) throw new Error("Unknown or closed RAM handle");
    return entry;
  };
  const owner = {
    open: vi.fn(async (target: string, flags: number) => {
      if (flags === AUTH_CREATE_FLAGS) {
        if (
          files.has(target) ||
          !(target.startsWith(path + ".original.") || target.startsWith(path + ".pending."))
        )
          throw new Error("Unexpected RAM create");
        files.set(target, { bytes: Buffer.alloc(0), facts: facts(0), closed: false });
      } else if (target !== path || flags !== AUTH_READ_FLAGS)
        throw new Error("Unexpected RAM read");
      const file = fileAt(target);
      const handle = {
        write: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
          if (file.closed) throw new Error("Write after RAM close");
          const next = Buffer.alloc(Math.max(file.bytes.length, position + length));
          file.bytes.copy(next);
          buffer.copy(next, position, offset, offset + length);
          file.bytes = next;
          file.facts = { ...file.facts, size: BigInt(next.length), mtimeNs: 2n, ctimeNs: 2n };
          return { bytesWritten: length, buffer };
        }),
        sync: vi.fn(async () => undefined),
      } as unknown as FileHandle;
      handles.set(handle, { path: target, file });
      if (target === path) originalHandle = handle;
      return handle;
    }),
    close: vi.fn((handle: FileHandle) => {
      const { file } = handleAt(handle);
      if (handle === originalHandle && mode === "close-failure") throw closeCause;
      file.closed = true;
      if (handle === originalHandle)
        file.facts = { ...file.facts, mtimeNs: file.facts.mtimeNs + 1n };
      return Promise.resolve();
    }),
  };
  const rename = vi.fn(async () => {
    throw new Error("Publish reached rename despite failed original close/version");
  });
  io.current = {
    lstat: async (target) => ({ ...fileAt(target).facts }),
    identity: async (target, handle) => {
      const entry = handleAt(handle);
      if (entry.path !== target) throw new Error("RAM handle/path mismatch");
      return { ...entry.file.facts };
    },
    read: async (handle) => Buffer.from(handleAt(handle).file.bytes),
    parent: async (target) => {
      if (dirname(target) !== dirname(path)) throw new Error("Unexpected RAM parent");
      return { ...parent };
    },
    rename,
  };
  const guard = { assert: vi.fn(async () => undefined) } as unknown as AuthWriterGuard;
  return { path, owner, guard, rename, closeCause, originalHandle: () => originalHandle };
}

describe.skipIf(process.platform !== "win32")("Windows auth publish original close", () => {
  it("retains the first rejected close and its cause without renaming or retrying release", async () => {
    const f = fixture("close-failure"),
      owner = f.owner as unknown as AuthFileOwner;
    const snapshot = await readAuthSnapshot(owner, f.path);
    await expect(publishAuthSnapshot(owner, f.guard, snapshot, Buffer.from("\n"))).rejects.toBe(
      f.closeCause,
    );
    const first = snapshot.closePromise;
    expect(first).toBeInstanceOf(Promise);
    await expect(first).rejects.toBe(f.closeCause);
    await expect(releaseAuthSnapshot(owner, snapshot)).rejects.toBe(f.closeCause);
    expect(snapshot.closePromise).toBe(first);
    expect(
      f.owner.close.mock.calls.filter(([handle]) => handle === f.originalHandle()),
    ).toHaveLength(1);
    expect(snapshot.bytes.every((byte) => byte === 0)).toBe(true);
    expect(f.rename).not.toHaveBeenCalled();
  });

  it("rejects a changed original version after the exact close before renaming", async () => {
    const f = fixture("changed-after-close"),
      owner = f.owner as unknown as AuthFileOwner;
    const snapshot = await readAuthSnapshot(owner, f.path);
    await expect(
      publishAuthSnapshot(owner, f.guard, snapshot, Buffer.from("\n")),
    ).rejects.toMatchObject({
      state: "changed",
    } satisfies Partial<AuthStorageError>);
    const first = snapshot.closePromise;
    await expect(first).resolves.toBeUndefined();
    await releaseAuthSnapshot(owner, snapshot);
    expect(snapshot.closePromise).toBe(first);
    expect(
      f.owner.close.mock.calls.filter(([handle]) => handle === f.originalHandle()),
    ).toHaveLength(1);
    expect(f.rename).not.toHaveBeenCalled();
  });
});
