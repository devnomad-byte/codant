import { constants, realpath as callbackRealpath } from "node:fs";
import type { BigIntStats } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  realpath as promiseRealpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { assertPrivateRuntimePath, dataRoot, filesystemPathKey } from "../platform.js";
import { sameOwnedFileMetadata } from "./file-version.js";
import { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { Held } from "./hunt-snapshot-io.js";

const nativeRealpath = promisify(callbackRealpath.native);

function realpath(path: string): Promise<string> {
  // Bun's promise variant returns a drive-relative path for a Windows drive root.
  return process.platform === "win32" && /^[A-Za-z]:\\$/u.test(path)
    ? nativeRealpath(path)
    : promiseRealpath(path);
}

/** Temporary metadata has its own original FDs; it is never a task or history artifact. */
export class GitReadFiles {
  readonly #handles = new Set<Held>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #sources = new Map<string, BigIntStats | null>();
  readonly #directories = new Map<string, BigIntStats | null>();
  readonly #owned = new Map<string, BigIntStats | undefined>();
  readonly #listings = new Map<string, BigIntStats | null>();
  readonly #io: HuntSnapshotIO;
  #bytes = 0;
  #root: string | undefined;
  #closing: Promise<void> | undefined;
  constructor(
    private readonly guard: () => void,
    private readonly reserveCapturedBytes?: (bytes: number) => void,
  ) {
    this.#io = new HuntSnapshotIO({
      handles: this.#handles,
      operations: this.#operations,
      guard,
      notify: () => {},
      rejectIO: () => {},
      rejectClose: () => {},
      readOnly: () => true,
    });
  }
  get hasActiveWork(): boolean {
    return (
      this.#handles.size !== 0 ||
      this.#operations.size !== 0 ||
      this.#owned.size !== 0 ||
      this.#closing !== undefined
    );
  }
  reserve(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || this.#bytes + bytes > 32 * 1024 * 1024)
      throw new Error("Git元数据累计捕获超过32MiB");
    this.reserveCapturedBytes?.(bytes);
    this.#bytes += bytes;
  }
  /** Inspect only an explicitly selected path, retaining its original identity/absence. */
  async inspect(path: string): Promise<BigIntStats | null> {
    this.guard();
    if (path !== resolve(path)) throw new Error("Git来源检查路径未规范化");
    await this.#parents(dirname(path));
    const facts = await this.#io.io(() => this.#facts(path));
    if (
      facts !== null &&
      (facts.isSymbolicLink() ||
        (!facts.isDirectory() && !facts.isFile()) ||
        filesystemPathKey(await this.#io.io(() => realpath(path))) !== filesystemPathKey(path))
    )
      throw new Error("Git来源检查不是普通规范实体");
    if (this.#directories.has(path)) {
      const before = this.#directories.get(path);
      if (before == null ? facts !== null : facts === null || !this.#identity(before, facts))
        throw new Error("Git来源原目录已变化");
    } else if (this.#sources.has(path)) {
      const before = this.#sources.get(path);
      if (before == null ? facts !== null : facts === null || !sameOwnedFileMetadata(before, facts))
        throw new Error("Git来源原文件或缺失事实已变化");
    } else if (facts?.isDirectory()) this.#directories.set(path, facts);
    else this.#sources.set(path, facts);
    this.guard();
    return facts;
  }
  /** Enumeration binds both membership and each member's original no-link capture. */
  async list(path: string): Promise<readonly Readonly<{ name: string; directory: boolean }>[]> {
    this.guard();
    await this.#parents(dirname(path));
    const before = await this.#io.io(() => this.#facts(path));
    this.#listings.set(path, before);
    if (before === null) return [];
    if (
      !before.isDirectory() ||
      before.isSymbolicLink() ||
      filesystemPathKey(await this.#io.io(() => realpath(path))) !== filesystemPathKey(path)
    )
      throw new Error("Git元数据目录不是规范目录");
    const held = await this.#io.acquireDirectory(path, () => opendir(path));
    const names: { name: string; directory: boolean }[] = [];
    let failure: unknown;
    try {
      const dir = held.handle as Awaited<ReturnType<typeof opendir>>;
      for (;;) {
        const entry = await this.#io.io(() => dir.read());
        if (entry === null) break;
        if (
          names.length >= 10_000 ||
          /[\\/\x00]/u.test(entry.name) ||
          entry.name === "." ||
          entry.name === ".."
        )
          throw new Error("Git元数据目录条目预算或名字无效");
        if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
          throw new Error("Git元数据目录包含非普通来源");
        names.push({ name: entry.name, directory: entry.isDirectory() });
      }
      if (!sameOwnedFileMetadata(before, await this.#io.io(() => lstat(path, { bigint: true }))))
        throw new Error("Git元数据目录成员在读取期间变化");
      return names.sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.#io.close(held);
      } catch (error) {
        throw new AggregateError(
          failure === undefined ? [error] : [failure, error],
          "Git目录读取及首次关闭未确认",
        );
      }
    }
  }
  /** Receives only entities registered by this operation's original Snapshot after its IO settles. */
  async adopt(
    entries: ReadonlyMap<string, Pick<BigIntStats, "dev" | "ino" | "mode" | "uid" | "size">>,
  ): Promise<void> {
    for (const [path, original] of entries) {
      if (
        this.#root === undefined ||
        (path !== this.#root &&
          !filesystemPathKey(path).startsWith(filesystemPathKey(this.#root) + "/"))
      )
        throw new Error("Git来源临时实体不属同owner");
      const now = await lstat(path, { bigint: true });
      if (
        now.isSymbolicLink() ||
        now.dev !== original.dev ||
        now.ino !== original.ino ||
        now.mode !== original.mode ||
        now.uid !== original.uid ||
        (!now.isDirectory() && now.size !== original.size)
      )
        throw new Error("Git来源原临时实体已变化，保留");
      this.#owned.set(path, now);
    }
  }
  async #facts(path: string): Promise<BigIntStats | null> {
    try {
      return await lstat(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  #identity(a: BigIntStats, b: BigIntStats): boolean {
    return (
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.mode === b.mode &&
      a.uid === b.uid &&
      a.isDirectory() === b.isDirectory() &&
      !b.isSymbolicLink()
    );
  }
  async #parents(path: string): Promise<void> {
    const parent = dirname(path);
    if (parent !== path) await this.#parents(parent);
    if (this.#directories.has(path)) return;
    const facts = await this.#io.io(() => this.#facts(path));
    if (
      facts !== null &&
      (!facts.isDirectory() ||
        facts.isSymbolicLink() ||
        filesystemPathKey(await this.#io.io(() => realpath(path))) !== filesystemPathKey(path))
    )
      throw new Error("Git元数据原目录不是规范目录");
    this.#directories.set(path, facts);
  }
  async capture(path: string, optional = false): Promise<Buffer | undefined> {
    this.guard();
    if (path !== resolve(path) || this.#sources.has(path))
      throw new Error("Git元数据来源重复或未规范化");
    await this.#parents(dirname(path));
    const before = await this.#io.io(() => this.#facts(path));
    this.#sources.set(path, before);
    if (before === null) {
      if (optional) return undefined;
      throw new Error("Git元数据来源缺失");
    }
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.size > BigInt(32 * 1024 * 1024 - this.#bytes) ||
      filesystemPathKey(await this.#io.io(() => realpath(path))) !== filesystemPathKey(path)
    )
      throw new Error("Git元数据不是普通规范文件或超过32MiB捕获预算");
    // Admission charges the original graph before allocating or beginning IO.
    // A failed capture never refunds already accepted work to another child.
    this.reserve(Number(before.size));
    const held = await this.#io.acquire(
      () => open(path, constants.O_RDONLY | constants.O_NOFOLLOW),
      { path, phase: "open" },
    );
    const file = held.handle as FileHandle;
    let failure: unknown;
    try {
      if (!sameOwnedFileMetadata(before, await this.#io.io(() => file.stat({ bigint: true }))))
        throw new Error("Git元数据原FD与路径版本不符");
      const bytes = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < bytes.length;) {
        const size = Math.min(64 * 1024, bytes.length - offset);
        const result = await this.#io.io(() => file.read(bytes, offset, size, offset));
        if (result.bytesRead < 1 || result.bytesRead > size)
          throw new Error("Git元数据完整读取失败");
        offset += result.bytesRead;
      }
      const tail = Buffer.alloc(1);
      if (
        (await this.#io.io(() => file.read(tail, 0, 1, bytes.length))).bytesRead !== 0 ||
        !sameOwnedFileMetadata(before, await this.#io.io(() => file.stat({ bigint: true }))) ||
        !sameOwnedFileMetadata(before, await this.#io.io(() => lstat(path, { bigint: true })))
      )
        throw new Error("Git元数据在原FD读取期间变化");
      return bytes;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.#io.close(held);
      } catch (error) {
        throw new AggregateError(
          failure === undefined ? [error] : [failure, error],
          "Git原读取及首次FD关闭未确认",
          { cause: failure ?? error },
        );
      }
    }
  }
  async create(dataDirectory?: string): Promise<string> {
    const root = dataRoot(dataDirectory),
      run = join(root, "run");
    for (const path of [root, run]) {
      await this.#io.io(() => mkdir(path, { recursive: true, mode: 0o700 }));
      const facts = await this.#io.io(() => lstat(path, { bigint: true }));
      if (
        !facts.isDirectory() ||
        filesystemPathKey(await this.#io.io(() => realpath(path))) !== filesystemPathKey(path)
      )
        throw new Error("Git私有运行目录未规范化");
      await this.#io.io(() => assertPrivateRuntimePath(path, facts));
    }
    const path = await this.#io.io(() => mkdtemp(join(run, "git-read-")));
    this.#root = path;
    this.#owned.set(path, undefined);
    const facts = await this.#io.io(() => lstat(path, { bigint: true }));
    this.#owned.set(path, facts);
    await this.#io.io(() => assertPrivateRuntimePath(path, facts));
    return path;
  }
  async #directory(path: string): Promise<void> {
    if (this.#owned.has(path)) return;
    if (
      this.#root === undefined ||
      !filesystemPathKey(path).startsWith(filesystemPathKey(this.#root) + "/")
    )
      throw new Error("Git私有目录越界");
    await this.#directory(dirname(path));
    await this.#io.io(() => mkdir(path, { mode: 0o700 }));
    this.#owned.set(path, undefined);
    const facts = await this.#io.io(() => lstat(path, { bigint: true }));
    this.#owned.set(path, facts);
    await this.#io.io(() => assertPrivateRuntimePath(path, facts));
  }
  async write(relative: string, bytes: Buffer): Promise<void> {
    if (this.#root === undefined) throw new Error("Git私有目录尚未创建");
    const path = resolve(this.#root, relative);
    if (!filesystemPathKey(path).startsWith(filesystemPathKey(this.#root) + "/"))
      throw new Error("Git私有文件越界");
    await this.#directory(dirname(path));
    const held = await this.#io.acquire(() => open(path, "wx+", 0o600), { path, phase: "open" });
    const file = held.handle as FileHandle;
    this.#owned.set(path, undefined);
    let failure: unknown;
    try {
      const original = await this.#io.io(() => file.stat({ bigint: true }));
      this.#owned.set(path, original);
      if (!original.isFile() || original.size !== 0n) throw new Error("Git新文件原FD无效");
      await this.#io.io(() => assertPrivateRuntimePath(path, original, file.fd));
      for (let offset = 0; offset < bytes.length;) {
        const size = Math.min(64 * 1024, bytes.length - offset);
        const result = await this.#io.io(() => file.write(bytes, offset, size, offset));
        if (result.bytesWritten < 1 || result.bytesWritten > size)
          throw new Error("Git私有文件短写无进展");
        offset += result.bytesWritten;
      }
      await this.#io.io(() => file.sync());
      const verify = Buffer.alloc(64 * 1024);
      for (let offset = 0; offset < bytes.length;) {
        const size = Math.min(verify.length, bytes.length - offset);
        const result = await this.#io.io(() => file.read(verify, 0, size, offset));
        if (
          result.bytesRead < 1 ||
          result.bytesRead > size ||
          !verify
            .subarray(0, result.bytesRead)
            .equals(bytes.subarray(offset, offset + result.bytesRead))
        )
          throw new Error("Git私有文件原FD完整回读不符");
        offset += result.bytesRead;
      }
      const actual = await this.#io.io(() => file.stat({ bigint: true }));
      const named = await this.#io.io(() => lstat(path, { bigint: true }));
      if (
        !this.#identity(original, actual) ||
        !sameOwnedFileMetadata(actual, named) ||
        actual.size !== BigInt(bytes.length)
      )
        throw new Error("Git私有文件原FD/path变化");
      this.#owned.set(path, actual);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.#io.close(held);
      } catch (error) {
        throw new AggregateError(
          failure === undefined ? [error] : [failure, error],
          "Git私有写入及首次FD关闭未确认",
          { cause: failure ?? error },
        );
      }
    }
  }
  async directory(relative: string): Promise<void> {
    if (this.#root === undefined) throw new Error("Git私有目录尚未创建");
    await this.#directory(resolve(this.#root, relative));
  }
  async check(): Promise<void> {
    this.guard();
    for (const [path, before] of this.#directories) {
      const now = await this.#io.io(() => this.#facts(path));
      if (before === null ? now !== null : now === null || !this.#identity(before, now))
        throw new Error("Git来源目录已变化");
    }
    for (const [path, before] of this.#sources) {
      const now = await this.#io.io(() => this.#facts(path));
      if (before === null ? now !== null : now === null || !sameOwnedFileMetadata(before, now))
        throw new Error("Git来源文件已变化");
    }
    for (const [path, before] of this.#listings) {
      const now = await this.#io.io(() => this.#facts(path));
      if (before === null ? now !== null : now === null || !sameOwnedFileMetadata(before, now))
        throw new Error("Git来源目录成员已变化");
    }
    for (const [path, before] of this.#owned) {
      const now = await this.#io.io(() => lstat(path, { bigint: true }));
      if (
        before === undefined ||
        !this.#identity(before, now) ||
        (!now.isDirectory() && (now.nlink !== 1n || before.size !== now.size))
      )
        throw new Error("Git私有来源实体已变化");
    }
  }
  /** Called only after the original child and stdio have closed. Never repeats a failed FD close. */
  close(): Promise<void> {
    return (this.#closing ??= this.#close().finally(() => {
      this.#closing = undefined;
    }));
  }
  async #close(): Promise<void> {
    await Promise.allSettled([...this.#operations]);
    const closed = await Promise.allSettled([...this.#handles].map((held) => this.#io.close(held)));
    const failure = closed.find((result) => result.status === "rejected");
    if (failure !== undefined) throw failure.reason;
    this.#io.assertSettled(undefined, undefined);
    for (const [path, before] of [...this.#owned].sort(([a], [b]) => b.length - a.length)) {
      const now = await lstat(path, { bigint: true });
      if (
        before === undefined ||
        !this.#identity(before, now) ||
        (!now.isDirectory() && now.nlink !== 1n) ||
        filesystemPathKey(await realpath(path)) !== filesystemPathKey(path)
      )
        throw new Error("Git临时来源已被替换，保留同owner且不清理");
      await assertPrivateRuntimePath(path, now);
      if (now.isDirectory()) await rmdir(path);
      else await unlink(path);
      this.#owned.delete(path);
    }
  }
}
