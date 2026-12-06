import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readlink, realpath, symlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import {
  assertPrivateRuntimePath,
  filesystemPathKey,
  nativeExecutableBits,
  nativePublicationMode,
} from "../platform.js";
import { sameFileMetadata } from "./file-version.js";
import type { FileVersion } from "./file-version.js";
import type { HuntSnapshotIO, Held } from "./hunt-snapshot-io.js";
import type { GitWorkingBaseline, WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { GitIgnoreRoots } from "./hunt-git-ignore-inputs.js";
import type { CapturedGitMetadata, GitMetadataDescriptor } from "./hunt-git-context.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
export type MaterializedFile = Readonly<{
  path: string;
  bytes: number;
  sha256: string;
  mode: string;
}>;
type FilesystemRefs = {
  completeModes?: boolean;
  artifactRoot: string;
  physical: HuntSnapshotIO;
  guard: () => void;
  runtimeGuard: () => void;
  metadata: (bytes: number) => void;
  assertEntry: (baseline: GitWorkingBaseline, entry: WorkingBaselineEntry) => void;
  facts: (facts: BigIntStats) => Facts;
};

/** Actual materialization borrows one Snapshot IO owner; it never adopts or deletes a destination. */
export class HuntExecutionFilesystem {
  readonly #directories = new Map<string, Facts>();
  readonly #directoryAliases = new Map<string, string>();
  readonly #outputs = new WeakMap<MaterializedFile, Facts>();
  readonly #immutable = new Map<string, { facts: Facts; sha256: string; bytes: number }>();
  readonly #negativeMetadata = new Map<string, "ENOENT" | "ENOTDIR">();
  constructor(private readonly refs: FilesystemRefs) {}

  #path(path: string): void {
    this.refs.guard();
    const part = relative(this.refs.artifactRoot, path);
    if (
      !isAbsolute(path) ||
      path.includes("\0") ||
      part === "" ||
      part === ".." ||
      part.startsWith(".." + sep) ||
      isAbsolute(part) ||
      Buffer.byteLength(path) > 4096
    )
      throw new Error("受控执行实体越过原工件根或路径预算");
  }

  async #parents(path: string): Promise<void> {
    this.#path(path);
    let current = dirname(path);
    for (;;) {
      const facts = this.#directories.get(current);
      const actual = await this.refs.physical.io(() => lstat(current, { bigint: true }));
      if (
        !actual.isDirectory() ||
        actual.isSymbolicLink() ||
        filesystemPathKey(await this.refs.physical.io(() => realpath(current))) !==
          filesystemPathKey(current) ||
        (facts !== undefined &&
          (facts.dev !== actual.dev || facts.ino !== actual.ino || facts.uid !== actual.uid))
      )
        throw new Error("原执行祖先真实实体变化或含链接");
      if (current === this.refs.artifactRoot) break;
      if (facts === undefined) throw new Error("执行目标祖先并非本次排他创建实体");
      current = dirname(current);
    }
  }

  async directory(input: string): Promise<string> {
    this.#path(input);
    const saved =
      this.#directoryAliases.get(input) ?? (this.#directories.has(input) ? input : undefined);
    if (saved !== undefined) {
      await this.#parents(join(saved, ".entity"));
      this.assertRoot(saved);
      return saved;
    }
    const parent =
      dirname(input) === this.refs.artifactRoot
        ? this.refs.artifactRoot
        : await this.directory(dirname(input));
    const path = join(parent, basename(input));
    if (this.#directories.has(path)) {
      this.#directoryAliases.set(input, path);
      return path;
    }
    await this.#parents(path);
    await this.refs.physical.io(() => mkdir(path, { mode: 0o700 }));
    const facts = await this.refs.physical.io(() => lstat(path, { bigint: true }));
    const actual = await this.refs.physical.io(() => realpath(path));
    this.#path(actual);
    const named = await this.refs.physical.io(() => lstat(actual, { bigint: true }));
    if (
      !facts.isDirectory() ||
      facts.isSymbolicLink() ||
      !named.isDirectory() ||
      named.isSymbolicLink() ||
      facts.dev !== named.dev ||
      facts.ino !== named.ino ||
      facts.uid !== named.uid ||
      filesystemPathKey(dirname(actual)) !== filesystemPathKey(parent)
    )
      throw new Error("本次排他创建目录的canonical实体/祖先未确认");
    await this.refs.physical.io(() => assertPrivateRuntimePath(actual, named));
    this.refs.metadata(Buffer.byteLength(actual));
    this.#directories.set(actual, this.refs.facts(named));
    this.#directoryAliases.set(input, actual);
    return actual;
  }
  assertRoot(path: string): void {
    this.assertRoots([path]);
  }

  assertRoots(paths: readonly string[]): void {
    this.refs.runtimeGuard();
    for (const path of paths) {
      const original = this.#directories.get(path),
        actual = lstatSync(path, { bigint: true });
      if (
        original === undefined ||
        !actual.isDirectory() ||
        actual.isSymbolicLink() ||
        original.dev !== actual.dev ||
        original.ino !== actual.ino ||
        original.uid !== actual.uid ||
        filesystemPathKey(realpathSync.native(path)) !== filesystemPathKey(path)
      )
        throw new Error("真正隔离执行根原实体已变化");
    }
  }

  async #close(held: readonly Held[], failure: unknown): Promise<void> {
    const closed = await Promise.allSettled(held.map((item) => this.refs.physical.close(item)));
    const errors = closed.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length !== 0)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...errors],
        "原执行文件与首次关闭未确认",
      );
  }

  async #descriptor(path: string, file: FileHandle, before: Facts): Promise<void> {
    const actual = await this.refs.physical.io(() => file.stat({ bigint: true }));
    const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
    if (
      !actual.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      !sameFileMetadata(before, actual) ||
      !sameFileMetadata(actual, named) ||
      before.mode !== actual.mode ||
      before.uid !== actual.uid ||
      actual.nlink !== 1n ||
      filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !==
        filesystemPathKey(path)
    )
      throw new Error("原不可变payload FD/name/version变化");
  }

  async payload(
    baseline: GitWorkingBaseline,
    entry: WorkingBaselineEntry,
    accept: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    this.refs.assertEntry(baseline, entry);
    const payload = entry.payload;
    if (
      entry.type !== "file" ||
      payload === undefined ||
      !Number.isSafeInteger(payload.bytes) ||
      payload.bytes < 0 ||
      payload.bytes > 32 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/u.test(payload.sha256)
    )
      throw new Error("原文件payload并非已完成baseline实际entry");
    const suffix = relative(baseline.payloadRoot, payload.path);
    if (suffix === "" || suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix))
      throw new Error("原完整payload路径越界");
    const held = await this.refs.physical.acquire(() => open(payload.path, "r"));
    const file = held.handle as FileHandle;
    let failure: unknown;
    try {
      const before = await this.refs.physical.io(() => file.stat({ bigint: true }));
      if (before.size !== BigInt(payload.bytes)) throw new Error("原payload完整长度变化");
      await this.#descriptor(payload.path, file, before);
      await this.refs.physical.io(() => assertPrivateRuntimePath(payload.path, before, file.fd));
      const hash = createHash("sha256"),
        buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < payload.bytes) {
        this.refs.guard();
        baseline.assertCurrent();
        const size = Math.min(buffer.length, payload.bytes - offset);
        const { bytesRead } = await this.refs.physical.io(() => file.read(buffer, 0, size, offset));
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
          throw new Error("原payload完整短读未确认");
        const bytes = Buffer.from(buffer.subarray(0, bytesRead));
        hash.update(bytes);
        await accept(bytes);
        offset += bytesRead;
      }
      await this.#descriptor(payload.path, file, before);
      if (hash.digest("hex") !== payload.sha256) throw new Error("原payload流式完整hash不匹配");
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await this.#close([held], failure);
    }
  }

  async #write(
    path: string,
    pump: (accept: (bytes: Buffer) => Promise<void>) => Promise<void>,
    expected: { bytes: number; sha256: string } | undefined,
    mode: number,
    immutable: boolean,
    byteLimit = 32 * 1024 * 1024,
    checkPermissions = false,
  ): Promise<MaterializedFile> {
    await this.directory(dirname(path));
    await this.#parents(path);
    const held = await this.refs.physical.acquire(() => open(path, "wx+", 0o600));
    const file = held.handle as FileHandle;
    let failure: unknown;
    try {
      const first = await this.refs.physical.io(() => file.stat({ bigint: true }));
      if (!first.isFile() || first.size !== 0n || first.nlink !== 1n)
        throw new Error("执行文件排他FD无效");
      await this.refs.physical.io(() => assertPrivateRuntimePath(path, first, file.fd));
      const hash = createHash("sha256");
      let offset = 0;
      await pump(async (bytes) => {
        if (
          !Buffer.isBuffer(bytes) ||
          bytes.length === 0 ||
          bytes.length > 64 * 1024 ||
          offset + bytes.length > (expected?.bytes ?? byteLimit)
        )
          throw new Error("执行流块超界或完整长度变化");
        let done = 0;
        while (done < bytes.length) {
          await this.#parents(path);
          const current = await this.refs.physical.io(() => file.stat({ bigint: true }));
          const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
          if (
            current.dev !== first.dev ||
            current.ino !== first.ino ||
            current.mode !== first.mode ||
            current.uid !== first.uid ||
            current.nlink !== 1n ||
            named.isSymbolicLink() ||
            !sameFileMetadata(current, named)
          )
            throw new Error("执行短写FD/名称实体变化");
          const { bytesWritten } = await this.refs.physical.io(() =>
            file.write(bytes, done, bytes.length - done, offset + done),
          );
          if (
            !Number.isSafeInteger(bytesWritten) ||
            bytesWritten < 1 ||
            bytesWritten > bytes.length - done
          )
            throw new Error("执行文件实际短写未确认");
          done += bytesWritten;
        }
        hash.update(bytes);
        offset += bytes.length;
      });
      const received = { bytes: offset, sha256: hash.digest("hex") };
      if (
        expected !== undefined &&
        (received.bytes !== expected.bytes || received.sha256 !== expected.sha256)
      )
        throw new Error("执行文件完整长度/hash不匹配");
      const complete = expected ?? received;
      await this.refs.physical.io(() => file.sync());
      const verify = createHash("sha256"),
        buffer = Buffer.alloc(64 * 1024);
      let read = 0;
      while (read < complete.bytes) {
        await this.#parents(path);
        const size = Math.min(buffer.length, complete.bytes - read);
        const { bytesRead } = await this.refs.physical.io(() => file.read(buffer, 0, size, read));
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
          throw new Error("执行完整回读失败");
        verify.update(buffer.subarray(0, bytesRead));
        read += bytesRead;
      }
      if (verify.digest("hex") !== complete.sha256) throw new Error("执行完整回读hash不匹配");
      await this.#parents(path);
      await this.refs.physical.io(() => file.chmod(mode));
      await this.refs.physical.io(() => file.sync());
      const final = await this.refs.physical.io(() => file.stat({ bigint: true }));
      const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (
        final.dev !== first.dev ||
        final.ino !== first.ino ||
        final.uid !== first.uid ||
        final.nlink !== 1n ||
        final.size !== BigInt(complete.bytes) ||
        named.isSymbolicLink() ||
        !sameFileMetadata(final, named) ||
        ((checkPermissions || nativeExecutableBits()) &&
          (final.mode & (checkPermissions ? 0o7777n : 0o777n)) !== BigInt(mode))
      )
        throw new Error("执行文件完整字节/模式/FD实体未确认");
      if (immutable)
        this.#immutable.set(path, {
          facts: this.refs.facts(final),
          sha256: complete.sha256,
          bytes: complete.bytes,
        });
      const output = Object.freeze({
        path,
        bytes: complete.bytes,
        sha256: complete.sha256,
        mode: String(final.mode),
      });
      this.#outputs.set(output, this.refs.facts(final));
      return output;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await this.#close([held], failure);
    }
  }

  writePayload(
    path: string,
    pump: (accept: (bytes: Buffer) => Promise<void>) => Promise<void>,
    expected: { bytes: number; sha256: string; mode: string },
  ): Promise<MaterializedFile> {
    const mode = this.refs.completeModes
      ? nativePublicationMode(BigInt(expected.mode))
      : Number(BigInt(expected.mode) & 0o777n);
    return this.#write(
      path,
      pump,
      expected,
      mode,
      true,
      32 * 1024 * 1024,
      this.refs.completeModes === true,
    );
  }

  writeStream(
    path: string,
    pump: (accept: (bytes: Buffer) => Promise<void>) => Promise<void>,
  ): Promise<MaterializedFile> {
    return this.#write(path, pump, undefined, 0o600, true, 2 * 1024 ** 3);
  }

  /** Git owns this independent copy: freshening must never mutate a retained input. */
  writeObject(
    path: string,
    pump: (accept: (bytes: Buffer) => Promise<void>) => Promise<void>,
    expected: { bytes: number; sha256: string },
  ): Promise<MaterializedFile> {
    const common = join(this.refs.artifactRoot, "execution.git");
    if (
      ![join(common, "objects"), join(common, "codant-object-alternates")].some((root) => {
        const part = relative(root, path);
        return part !== "" && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
      })
    )
      throw new Error("执行对象副本越过本次固定对象库");
    return this.#write(path, pump, expected, 0o600, false, 2 * 1024 ** 3);
  }

  async pumpStored(
    output: MaterializedFile,
    accept: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    this.refs.guard();
    const expected = this.#immutable.get(output.path);
    if (
      !this.#outputs.has(output) ||
      expected === undefined ||
      expected.bytes !== output.bytes ||
      expected.sha256 !== output.sha256
    )
      throw new Error("固定候选输出缺同wx/FD实际发行");
    await this.#parents(output.path);
    const held = await this.refs.physical.acquire(() => open(output.path, "r"));
    let failure: unknown;
    try {
      const file = held.handle as FileHandle;
      await this.#descriptor(output.path, file, expected.facts);
      const hash = createHash("sha256"),
        buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < expected.bytes) {
        this.refs.guard();
        await this.#parents(output.path);
        const length = Math.min(buffer.length, expected.bytes - offset);
        const { bytesRead } = await this.refs.physical.io(() =>
          file.read(buffer, 0, length, offset),
        );
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > length)
          throw new Error("固定候选文件短读");
        const raw = Buffer.from(buffer.subarray(0, bytesRead));
        hash.update(raw);
        await accept(raw);
        offset += bytesRead;
      }
      await this.#descriptor(output.path, file, expected.facts);
      if (hash.digest("hex") !== expected.sha256) throw new Error("固定候选输出完整字节变化");
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await this.#close([held], failure);
    }
  }

  writeMetadata(path: string, bytes: Buffer): Promise<MaterializedFile> {
    this.refs.metadata(bytes.length);
    const expected = {
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    return this.#write(
      path,
      async (accept) => {
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024)
          await accept(Buffer.from(bytes.subarray(offset, offset + 64 * 1024)));
      },
      expected,
      0o600,
      true,
    );
  }

  /** Materialize the two issued rule layers, never a new HOME lookup or a guessed empty rule. */
  async inheritIgnoreRoots(
    commonDir: string,
    roots: GitIgnoreRoots,
    capture: (descriptor: GitMetadataDescriptor, blocker?: string) => Promise<CapturedGitMetadata>,
  ): Promise<string> {
    this.assertRoot(commonDir);
    roots.assert();
    if (commonDir !== join(this.refs.artifactRoot, "execution.git"))
      throw new Error("忽略副本缺同工件固定执行common目录");
    const global = join(commonDir, "codant-excludes", "global-ignore");
    for (const descriptor of [roots.exclude, roots.global]) {
      if (descriptor === null) continue;
      roots.assert();
      const privatePath =
        descriptor.purpose === "exclude"
          ? "common/info/exclude"
          : descriptor.purpose === "excludes"
            ? "common/codant-excludes/global-ignore"
            : undefined;
      if (
        privatePath === undefined ||
        descriptor.privatePath !== privatePath ||
        descriptor.source !== roots.context.layout
      )
        throw new Error("执行忽略根不是原context已签两层固定路由");
      const input = await capture(descriptor);
      roots.assert();
      input.assert();
      if (input.descriptor !== descriptor) throw new Error("忽略副本缺同原缓存capture");
      const target = join(commonDir, ...privatePath.split("/").slice(1));
      const state = input.proof.state;
      if (state === "file") await this.writeMetadata(target, input.bytes);
      else if (state === "directory") await this.directory(target);
      else if (state === "absent") {
        await this.directory(dirname(target));
        await this.#assertNegativeMetadata(target, "ENOENT");
        this.refs.metadata(Buffer.byteLength(target));
        this.#negativeMetadata.set(target, "ENOENT");
      } else if (state === "not-directory") {
        const blocked = input.proof.ancestors.find(({ version }) => {
          const type = BigInt(version.mode) & 0o170000n;
          return type !== 0o040000n && type !== 0o120000n;
        });
        if (blocked === undefined || (BigInt(blocked.version.mode) & 0o170000n) !== 0o100000n)
          throw new Error("执行忽略ENOTDIR缺原普通文件blocking事实");
        const blocker = await capture(descriptor, blocked.path);
        roots.assert();
        input.assert();
        blocker.assert();
        const parts = blocker.descriptor.privatePath.split("/");
        if (
          blocker.proof.state !== "file" ||
          blocker.descriptor.source !== descriptor.source ||
          blocker.descriptor.sourcePath !== blocked.path ||
          blocker.descriptor.purpose !== descriptor.purpose ||
          parts[0] !== "common" ||
          parts.length < 2 ||
          parts.some(
            (part) => part === "" || part === "." || part === ".." || part.includes(sep),
          ) ||
          !privatePath.startsWith(blocker.descriptor.privatePath + "/")
        )
          throw new Error("执行忽略blocking不能覆盖common/root或离开原固定映射");
        await this.writeMetadata(join(commonDir, ...parts.slice(1)), blocker.bytes);
        blocker.assert();
        await this.#assertNegativeMetadata(target, "ENOTDIR");
        this.refs.metadata(Buffer.byteLength(target));
        this.#negativeMetadata.set(target, "ENOTDIR");
      } else throw new Error("执行忽略根状态无法保全，未猜测缺失或空内容");
      input.assert();
      roots.assert();
    }
    // Same config quoting as the private view; alternates' C/octal quoting is a different format.
    const path = roots.global === null ? "" : global.split(sep).join("/");
    return (
      '"' +
      path
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("\n", "\\n")
        .replaceAll("\t", "\\t") +
      '"'
    );
  }

  async #assertNegativeMetadata(path: string, code: "ENOENT" | "ENOTDIR"): Promise<void> {
    this.#path(path);
    if (code === "ENOENT") await this.#parents(path);
    else {
      // Both fixed rule paths have one child below common; ENOTDIR is its captured file parent.
      const parent = dirname(path),
        expected = this.#immutable.get(parent);
      await this.#parents(parent);
      const actual = await this.refs.physical.io(() => lstat(parent, { bigint: true }));
      if (
        expected === undefined ||
        !actual.isFile() ||
        actual.isSymbolicLink() ||
        actual.nlink !== 1n ||
        actual.uid !== expected.facts.uid ||
        actual.mode !== expected.facts.mode ||
        !sameFileMetadata(expected.facts, actual)
      )
        throw new Error("原执行忽略blocking文件身份变化");
    }
    await this.refs.physical.io(async () => {
      try {
        await lstat(path, { bigint: true });
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === code) return;
        throw cause;
      }
      throw new Error("原执行忽略负事实变化");
    });
  }

  copy(
    baseline: GitWorkingBaseline,
    entry: WorkingBaselineEntry,
    path: string,
  ): Promise<MaterializedFile> {
    if (entry.payload === undefined) throw new Error("完整working文件缺原payload");
    const mode = Number(BigInt(entry.mode) & 0o777n);
    return this.#write(
      path,
      (accept) => this.payload(baseline, entry, accept),
      entry.payload,
      mode,
      false,
    );
  }

  /** Check the owned path against its materialization and, after reading, the actual FD facts. */
  async matchesOriginalRead(
    executionRoot: string,
    output: MaterializedFile,
    read?: FileVersion,
  ): Promise<boolean> {
    const original = this.#outputs.get(output);
    if (
      original === undefined ||
      original.ino <= 0n ||
      (read !== undefined &&
        (!sameFileMetadata(original, read) ||
          read.bytes !== output.bytes ||
          read.digest !== output.sha256))
    )
      return false;
    const directories: string[] = [];
    for (let directory = dirname(output.path); ; directory = dirname(directory)) {
      directories.push(directory);
      if (directory === executionRoot) break;
      if (dirname(directory) === directory) return false;
    }
    // Optional Worker metadata is outside the completed preparation action and its failure latch.
    this.assertRoots(directories);
    const current = await lstat(output.path, { bigint: true });
    const canonical = await realpath(output.path);
    this.assertRoots(directories);
    return (
      current.isFile() &&
      !current.isSymbolicLink() &&
      current.nlink === 1n &&
      current.mode === original.mode &&
      current.uid === original.uid &&
      sameFileMetadata(original, current) &&
      filesystemPathKey(canonical) === filesystemPathKey(output.path)
    );
  }

  async link(path: string, text: Buffer, type: "dir" | "file"): Promise<void> {
    await this.directory(dirname(path));
    await this.#parents(path);
    await this.refs.physical.io(() => symlink(text, path, type));
    const facts = await this.refs.physical.io(() => lstat(path, { bigint: true }));
    if (
      !facts.isSymbolicLink() ||
      !text.equals(await this.refs.physical.io(() => readlink(path, { encoding: "buffer" })))
    )
      throw new Error("真实执行链接实体/原映射文本未确认");
    this.refs.metadata(text.length);
  }

  async directoryMode(path: string, mode: number, completeMode?: string): Promise<void> {
    if (completeMode !== undefined) mode = nativePublicationMode(BigInt(completeMode));
    if (completeMode === undefined && !nativeExecutableBits()) return; // POSIX directory bits have no Windows native meaning.
    this.assertRoot(path);
    await this.#parents(join(path, ".entity"));
    const held = await this.refs.physical.acquire(() => open(path, "r"));
    let failure: unknown;
    try {
      const file = held.handle as FileHandle,
        before = await this.refs.physical.io(() => file.stat({ bigint: true }));
      const original = this.#directories.get(path);
      if (original === undefined) throw new Error("原执行目录FD实体变化");
      if (!before.isDirectory() || original.dev !== before.dev || original.ino !== before.ino)
        throw new Error("原执行目录FD实体变化");
      await this.refs.physical.io(() => file.chmod(mode));
      const final = await this.refs.physical.io(() => file.stat({ bigint: true }));
      if (
        !final.isDirectory() ||
        final.dev !== before.dev ||
        final.ino !== before.ino ||
        ((completeMode !== undefined || nativeExecutableBits()) &&
          (final.mode & (completeMode === undefined ? 0o777n : 0o7777n)) !== BigInt(mode))
      )
        throw new Error("执行目录源模式未确认");
      this.#directories.set(path, this.refs.facts(final));
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await this.#close([held], failure);
    }
  }

  async checkDirectories(): Promise<void> {
    for (const path of this.#directories.keys()) await this.#parents(join(path, ".entity"));
  }

  async checkMetadata(): Promise<void> {
    for (const [path, code] of this.#negativeMetadata)
      await this.#assertNegativeMetadata(path, code);
    for (const [path, expected] of this.#immutable) {
      const held = await this.refs.physical.acquire(() => open(path, "r"));
      let failure: unknown;
      try {
        const file = held.handle as FileHandle;
        await this.#descriptor(path, file, expected.facts);
        const hash = createHash("sha256"),
          buffer = Buffer.alloc(64 * 1024);
        let offset = 0;
        while (offset < expected.bytes) {
          await this.#parents(path);
          const size = Math.min(buffer.length, expected.bytes - offset);
          const { bytesRead } = await this.refs.physical.io(() =>
            file.read(buffer, 0, size, offset),
          );
          if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
            throw new Error("原执行metadata回读未确认");
          hash.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        await this.#descriptor(path, file, expected.facts);
        if (hash.digest("hex") !== expected.sha256) throw new Error("原执行metadata完整hash变化");
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await this.#close([held], failure);
      }
    }
  }
}
