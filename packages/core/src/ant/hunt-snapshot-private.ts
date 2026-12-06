import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, mkdir, open, opendir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import type {
  CapturedGitMetadata,
  GitPrivateRead,
  GitPrivateView,
  GitWorktreeLayout,
} from "./hunt-git-context.js";
import type { GitSelectionEntry } from "./hunt-snapshot-selection.js";
import type { GitConfigRow } from "./hunt-git-inputs.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type { GitSourceLayout } from "./hunt-snapshot-layout.js";
import { HuntSnapshotPrivateObjects } from "./hunt-snapshot-private-objects.js";
import type { GitNestedInput } from "./hunt-snapshot-nested.js";
import type { GitCapturedBlob } from "./hunt-git-objects-types.js";
import type { GitObjectFileCapture, GitObjectStoreCapture } from "./hunt-snapshot-objects.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import { originalDirectoryNameBytes } from "./directory-name-bytes.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
type PrivateRefs = {
  dir: () => string;
  physical: HuntSnapshotIO;
  managed: Map<string, Facts>;
  payloads: Map<string, Facts>;
  guard: () => void;
  facts: (facts: BigIntStats) => Facts;
  same: (before: Facts, after: Facts) => boolean;
  checkManaged: () => Promise<void>;
  assertCaptured: (captured: CapturedGitMetadata) => void;
  assertSelection: (entry: GitSelectionEntry) => void;
  assertNested: (input: GitNestedInput) => void;
  assertBlob: (blob: GitCapturedBlob) => void;
  assertObjectFile: (file: GitObjectFileCapture, currentOnly: boolean) => void;
  assertObjectStore: (store: GitObjectStoreCapture, currentOnly: boolean) => void;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
};

/** Private metadata writes borrow the original Snapshot FD sets and one-shot close facts. */
export class HuntSnapshotPrivate {
  readonly #captures = new Set<CapturedGitMetadata>();
  readonly #files = new Map<string, { facts: Facts; sha256: string; bytes: number }>();
  readonly #mapping = new Map<string, Promise<void>>();
  readonly #selectionKinds = new Map<
    string,
    { entry: GitSelectionEntry; original: Promise<void> }
  >();
  readonly #nested = new Map<GitNestedInput, Promise<void>>();
  readonly #ignoreBlobs = new Map<
    CapturedGitMetadata,
    { blob: GitCapturedBlob; original: Promise<void> }
  >();
  #view: GitPrivateView | undefined;
  readonly #writes = new Set<Promise<void>>();
  readonly #readDirectories = new Map<string, Facts>();
  #sealing = false;
  #frozen = false;
  #freezing: Promise<GitPrivateRead> | undefined;
  #read: GitPrivateRead | undefined;
  #writeFailed = false;
  #writeFailure: unknown;
  readonly #objectMapper: HuntSnapshotPrivateObjects;
  constructor(private readonly refs: PrivateRefs) {
    this.#objectMapper = new HuntSnapshotPrivateObjects({
      physical: this.refs.physical,
      dir: this.refs.dir,
      guard: () => this.#writable(),
      payloads: this.refs.payloads,
      files: this.#files,
      facts: this.refs.facts,
      same: this.refs.same,
      directory: (path, deadline) => this.#directory(path, deadline),
      write: (path, bytes, deadline) => this.#write(path, bytes, deadline),
      assertFile: (file, currentOnly) => this.refs.assertObjectFile(file, currentOnly),
      assertStore: (store, currentOnly) => this.refs.assertObjectStore(store, currentOnly),
      assertCaptured: this.refs.assertCaptured,
      isMapped: (captured) => this.#captures.has(captured),
      beginRetain: this.refs.beginRetain,
      holdRetain: this.refs.holdRetain,
    });
  }

  #current(deadline?: number): void {
    this.refs.guard();
    if (deadline !== undefined && Date.now() >= deadline)
      throw new Error("原私有Git写入30秒预算耗尽");
  }

  #writable(deadline?: number): void {
    this.#current(deadline);
    if (this.#frozen) throw new Error("原私有Git读域已封口，不得改写");
  }

  #mutate(operation: () => Promise<void>): Promise<void> {
    this.#writable();
    if (this.#sealing) throw new Error("原私有Git读域正在封口，不受理新映射");
    const original = operation();
    this.#writes.add(original);
    void original.then(undefined, (cause: unknown) => {
      if (!this.#writeFailed) {
        this.#writeFailed = true;
        this.#writeFailure = cause;
      }
    });
    return original;
  }

  async #directory(path: string, deadline?: number): Promise<void> {
    this.#writable(deadline);
    const root = join(this.refs.dir(), "git-read-view");
    if (!isAbsolute(path) || (path !== root && !path.startsWith(root + sep)))
      throw new Error("私有Git目录越过同原Snapshot固定根");
    if (this.refs.managed.has(path)) {
      await this.refs.checkManaged();
      return;
    }
    if (path !== root) await this.#directory(dirname(path), deadline);
    await this.refs.physical.io(() => mkdir(path, { mode: 0o700 }));
    const facts = await this.refs.physical.io(() => lstat(path, { bigint: true }));
    if (
      !facts.isDirectory() ||
      facts.isSymbolicLink() ||
      filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !==
        filesystemPathKey(path)
    )
      throw new Error("原私有Git目录实体未确认");
    await this.refs.physical.io(() => assertPrivateRuntimePath(path, facts));
    this.refs.managed.set(path, this.refs.facts(facts));
  }

  async #write(path: string, bytes: Buffer, deadline: number, mode = 0o600): Promise<void> {
    this.#writable(deadline);
    await this.#directory(dirname(path), deadline);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const held = await this.refs.physical.acquire(() => open(path, "wx+", mode), {
      path,
      phase: "open",
    });
    const file = held.handle as FileHandle;
    let failure: unknown;
    try {
      const original = await this.refs.physical.io(() => file.stat({ bigint: true }));
      if (
        !original.isFile() ||
        original.isSymbolicLink() ||
        original.size !== 0n ||
        original.nlink !== 1n
      )
        throw new Error("原私有Git排他FD实体未确认");
      await this.refs.physical.io(() => assertPrivateRuntimePath(path, original, file.fd));
      let offset = 0;
      while (offset < bytes.length) {
        this.#writable(deadline);
        const size = Math.min(64 * 1024, bytes.length - offset);
        const { bytesWritten } = await this.refs.physical.io(() =>
          file.write(bytes, offset, size, offset),
        );
        if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 1 || bytesWritten > size)
          throw new Error("原私有Git实际短写未确认");
        offset += bytesWritten;
      }
      await this.refs.physical.io(() => file.sync());
      const verify = createHash("sha256"),
        buffer = Buffer.alloc(64 * 1024);
      offset = 0;
      while (offset < bytes.length) {
        this.#writable(deadline);
        const size = Math.min(buffer.length, bytes.length - offset);
        const { bytesRead } = await this.refs.physical.io(() => file.read(buffer, 0, size, offset));
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
          throw new Error("原私有Git完整回读未确认");
        verify.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const actual = await this.refs.physical.io(() => file.stat({ bigint: true }));
      const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (
        original.dev !== actual.dev ||
        original.ino !== actual.ino ||
        original.mode !== actual.mode ||
        original.uid !== actual.uid ||
        actual.nlink !== 1n ||
        actual.size !== BigInt(bytes.length) ||
        !this.refs.same(actual, named) ||
        named.isSymbolicLink() ||
        verify.digest("hex") !== digest ||
        createHash("sha256").update(bytes).digest("hex") !== digest
      )
        throw new Error("原私有GitFD/path/RAM完整实体或内容变化");
      await this.refs.physical.io(() => assertPrivateRuntimePath(path, actual, file.fd));
      const facts = this.refs.facts(actual);
      this.refs.payloads.set(path, facts);
      this.#files.set(path, { facts, sha256: digest, bytes: bytes.length });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "原私有Git写入及首次关闭未确认",
        );
      }
    }
  }

  #assertPrivate(): void {
    this.#current();
    const deadline = Date.now() + 30_000;
    for (const [path, original] of this.refs.managed) {
      this.#current();
      if (Date.now() >= deadline) throw new Error("私有Git目录终核30秒预算耗尽");
      const actual = lstatSync(path, { bigint: true });
      if (
        !actual.isDirectory() ||
        actual.isSymbolicLink() ||
        actual.dev !== original.dev ||
        actual.ino !== original.ino ||
        actual.mode !== original.mode ||
        actual.uid !== original.uid ||
        filesystemPathKey(realpathSync.native(path)) !== filesystemPathKey(path)
      )
        throw new Error("私有Git原目录身份/权限变化");
    }
    for (const [path, original] of this.#files) {
      this.#current();
      if (Date.now() >= deadline) throw new Error("私有Git文件终核30秒预算耗尽");
      const current = lstatSync(path, { bigint: true });
      if (
        current.isSymbolicLink() ||
        !current.isFile() ||
        current.nlink !== 1n ||
        !this.refs.same(original.facts, current)
      )
        throw new Error("私有Git原已闭合文件版本变化");
    }
    for (const [path, original] of this.#readDirectories) {
      this.#current(deadline);
      if (!this.refs.same(original, lstatSync(path, { bigint: true })))
        throw new Error("原冻结私有Git目录版本或名称集合变化");
    }
  }

  #assert(): void {
    this.#assertPrivate();
    const deadline = Date.now() + 30_000;
    for (const captured of this.#captures) {
      this.#current();
      if (Date.now() >= deadline) throw new Error("原metadata闭包终核30秒预算耗尽");
      this.refs.assertCaptured(captured);
    }
  }

  async #checkFiles(includeSources = true): Promise<void> {
    const deadline = Date.now() + 30_000;
    if (includeSources) this.#assert();
    else this.#assertPrivate();
    await this.refs.checkManaged();
    for (const [path, expected] of this.#files) {
      this.#current(deadline);
      const held = await this.refs.physical.acquire(() => open(path, "r"), { path, phase: "open" });
      const file = held.handle as FileHandle;
      let failure: unknown;
      try {
        const before = await this.refs.physical.io(() => file.stat({ bigint: true }));
        if (!before.isFile() || before.nlink !== 1n || !this.refs.same(expected.facts, before))
          throw new Error("私有Git边界FD并非原已闭合文件");
        await this.refs.physical.io(() => assertPrivateRuntimePath(path, before, file.fd));
        const hash = createHash("sha256"),
          buffer = Buffer.alloc(64 * 1024);
        let offset = 0;
        while (offset < expected.bytes) {
          this.#current(deadline);
          const size = Math.min(buffer.length, expected.bytes - offset);
          const { bytesRead } = await this.refs.physical.io(() =>
            file.read(buffer, 0, size, offset),
          );
          if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
            throw new Error("私有Git边界完整FD回读未确认");
          hash.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        const after = await this.refs.physical.io(() => file.stat({ bigint: true }));
        const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
        if (
          !this.refs.same(expected.facts, after) ||
          !this.refs.same(after, named) ||
          named.isSymbolicLink() ||
          hash.digest("hex") !== expected.sha256
        )
          throw new Error("私有Git边界FD/path完整字节或版本变化");
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          await this.refs.physical.close(held);
        } catch (error) {
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), error],
            "私有Git边界读取及首次关闭未确认",
          );
        }
      }
    }
    await this.refs.checkManaged();
    if (includeSources) this.#assert();
    else this.#assertPrivate();
  }

  #freezeRead(): Promise<GitPrivateRead> {
    if (this.#freezing !== undefined) return this.#freezing;
    this.#current();
    const view = this.#view;
    if (view === undefined) throw new Error("原私有Git读域尚未签发");
    // Revoke new admissions synchronously; already accepted writes keep their original guards.
    this.#sealing = true;
    return (this.#freezing = this.#retain(async () => {
      await Promise.allSettled(this.#writes);
      this.#frozen = true; // Accepted writes have returned; failures never reopen low-level admission.
      if (this.#writeFailed) throw this.#writeFailure;
      this.refs.physical.assertSettled(undefined, undefined);
      await this.#captureReadDirectories();
      await this.#checkFiles(false);
      this.refs.physical.assertSettled(undefined, undefined);
      const read: GitPrivateRead = Object.freeze({
        view,
        assert: () => {
          this.#current();
          if (this.#read !== read || this.#view !== view || !this.#frozen)
            throw new Error("原冻结私有Git能力归属未确认");
          this.#assertPrivate();
          this.refs.physical.assertSettled(undefined, undefined);
        },
        check: () =>
          this.#retain(async () => {
            read.assert();
            await this.#checkFiles(false);
            read.assert();
          }),
      });
      this.#read = read;
      return read;
    }));
  }

  /** Prove the exact issued namespace once; later guards retain these complete directory versions. */
  async #captureReadDirectories(): Promise<void> {
    this.#assertPrivate();
    const root = join(this.refs.dir(), "git-read-view");
    const expected = new Map<string, Set<string>>();
    for (const path of this.refs.managed.keys())
      if (path === root || path.startsWith(root + sep)) expected.set(path, new Set());
    if (!expected.has(root)) throw new Error("原冻结Git读域缺已受管根");
    for (const path of [...expected.keys(), ...this.#files.keys()]) {
      if (path === root) continue;
      const names = expected.get(dirname(path));
      const key = Buffer.from(basename(path)).toString("hex");
      if (names === undefined || names.has(key))
        throw new Error("原冻结Git名称缺同已签目录/文件图");
      names.add(key);
    }
    for (const [path, names] of expected) {
      this.#current();
      const before = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      await this.refs.physical.io(() => assertPrivateRuntimePath(path, before));
      const held = await this.refs.physical.acquireDirectory(path, () =>
        opendir(path, { encoding: "buffer" as BufferEncoding }),
      );
      let failed = false,
        failure: unknown;
      try {
        const directory = held.handle as Dir;
        for (;;) {
          this.#current();
          const item = await this.refs.physical.io(() => directory.read());
          if (item === null) break;
          const name = originalDirectoryNameBytes(item);
          if (name === undefined || !names.delete(name.toString("hex")))
            throw new Error("原冻结私有Git目录含未签发或重复名称");
        }
        if (names.size !== 0) throw new Error("原冻结私有Git目录缺已签发名称");
      } catch (cause) {
        failed = true;
        failure = cause;
        throw cause;
      } finally {
        try {
          await this.refs.physical.close(held);
        } catch (close) {
          if (failed)
            throw new AggregateError([failure, close], "原冻结Git名称核验及首次Dir关闭未确认", {
              cause: failure,
            });
          throw close;
        }
      }
      const after = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (!this.refs.same(before, after)) throw new Error("原冻结Git目录枚举期间版本变化");
      this.#readDirectories.set(path, this.refs.facts(after));
    }
  }

  #retain<T>(operation: () => Promise<T>): Promise<T> {
    this.#current();
    this.refs.beginRetain();
    const original = Promise.resolve().then(operation);
    this.refs.holdRetain(original);
    return original;
  }

  #mapNested(input: GitNestedInput): Promise<void> {
    this.refs.assertNested(input);
    const cached = this.#nested.get(input);
    if (cached !== undefined) return cached;
    const original = this.#retain(async () => {
      const deadline = Date.now() + 30_000,
        path = input.privatePath,
        head = input.head;
      await this.#directory(path, deadline);
      if (head !== null) {
        if (head.proof.state === "directory") await this.#directory(join(path, "HEAD"), deadline);
        else if (head.proof.state === "file" || head.proof.state === "nofollow") {
          const bytes =
            head.proof.state === "file"
              ? head.bytes
              : head.bytes.subarray(0, 5).equals(Buffer.from("refs/"))
                ? Buffer.concat([Buffer.from("ref: "), head.bytes, Buffer.from("\n")])
                : Buffer.from("invalid-original-head-link\n");
          await this.#write(join(path, "HEAD"), bytes, deadline);
        }
      }
      // Only actual original X_OK signatures are materialized. The captured common route
      // is flattened into this private marker; no original pointer or nested payload is copied.
      for (const signature of input.signatures) {
        const access = signature.proof.access;
        if (signature.descriptor.purpose !== "nested-signature" || access === undefined)
          throw new Error("原nested私有签名缺同原访问事实");
        if (access.code !== null) continue;
        const destination = join(path, basename(signature.descriptor.sourcePath));
        if (access.directory) await this.#directory(destination, deadline);
        else await this.#write(destination, Buffer.alloc(0), deadline, 0o700);
      }
      this.refs.assertNested(input);
    });
    this.#nested.set(input, original);
    return original;
  }

  #mapIgnoreBlob(disk: CapturedGitMetadata, blob: GitCapturedBlob): Promise<void> {
    this.#current();
    this.refs.assertCaptured(disk);
    this.refs.assertBlob(blob);
    if (
      disk.descriptor.purpose !== "ignore" ||
      disk.descriptor.source !== blob.objects.context.layout ||
      !["absent", "nofollow", "open-failed", "fstat-failed"].includes(disk.proof.state)
    )
      throw new Error("原ignore blob缺同Snapshot实际失败/缺失与native skip stage能力");
    const cached = this.#ignoreBlobs.get(disk);
    if (cached !== undefined) {
      if (cached.blob !== blob) throw new Error("原ignore blob不得换source");
      return cached.original;
    }
    const relativePath = disk.descriptor.privatePath;
    if (
      !relativePath.startsWith("worktree/") ||
      relativePath
        .split("/")
        .some((part) => part === "" || part === "." || part === ".." || part.includes(sep)) ||
      this.#mapping.has(relativePath)
    )
      throw new Error("原ignore fallback不能覆盖私有已签metadata");
    this.#captures.add(disk);
    const original = this.#retain(async () => {
      this.refs.assertCaptured(disk);
      this.refs.assertBlob(blob);
      await this.#write(
        join(this.refs.dir(), "git-read-view", ...relativePath.split("/")),
        blob.bytes,
        Date.now() + 30_000,
      );
      this.refs.assertCaptured(disk);
      this.refs.assertBlob(blob);
    });
    this.#ignoreBlobs.set(disk, { blob, original });
    this.#mapping.set(relativePath, original);
    return original;
  }

  async prepare(
    layout: GitSourceLayout,
    format: GitRepositoryFormat,
    _rows: readonly GitConfigRow[],
    originalWorktree: GitWorktreeLayout,
  ): Promise<GitPrivateView> {
    originalWorktree.assert();
    if (this.#view !== undefined) throw new Error("原私有Git view不能重新签发");
    const deadline = Date.now() + 30_000;
    const root = join(this.refs.dir(), "git-read-view"),
      commonDir = join(root, "common");
    const linked = layout.gitDir !== layout.commonDir;
    const gitDir = linked ? join(commonDir, "worktrees", basename(layout.gitDir)) : commonDir;
    const worktree = join(root, "worktree"),
      cwd = join(worktree, ...originalWorktree.prefix.split("/").filter(Boolean));
    for (const path of [
      root,
      commonDir,
      gitDir,
      worktree,
      cwd,
      join(commonDir, "objects"),
      join(commonDir, "refs"),
    ])
      await this.#directory(path, deadline);
    if (linked)
      await this.#write(
        join(gitDir, "commondir"),
        Buffer.from(relative(gitDir, commonDir).split(sep).join("/") + "\n"),
        deadline,
      );
    const quote = (input: Buffer): Buffer => {
      if (input.length > 32 * 1024 * 1024) throw new Error("原format raw值超过32MiB");
      const output = Buffer.alloc(input.length * 2 + 2);
      let used = 0;
      output[used++] = 34;
      for (const byte of input) {
        this.#current(deadline);
        if (byte === 0) throw new Error("原format值含NUL");
        if (byte === 10 || byte === 9 || byte === 92 || byte === 34) {
          output[used++] = 92;
          output[used++] = byte === 10 ? 110 : byte === 9 ? 116 : byte;
        } else output[used++] = byte;
      }
      output[used++] = 34;
      return output.subarray(0, used);
    };
    // Native consumes only validated derived format facts and fixed private paths; original extension text stays in RAM.
    const config: Buffer[] = [
      Buffer.from(
        "[core]\n\trepositoryformatversion = " +
          (format.repositoryFormatVersion === -1 ? 0 : format.repositoryFormatVersion) +
          "\n\tbare = " +
          (originalWorktree.bare ? "true" : "false") +
          "\n\tworktree = ",
      ),
      quote(Buffer.from(worktree)),
      Buffer.from("\n[extensions]\n"),
    ];
    const extension = (name: string, value: string): void => {
      config.push(Buffer.from("\t" + name + " = "), quote(Buffer.from(value)), Buffer.from("\n"));
    };
    if (format.objectFormat !== "sha1") extension("objectformat", format.objectFormat);
    if (format.compatObjectFormat !== null)
      extension("compatobjectformat", format.compatObjectFormat);
    if (format.refStorage !== "files" || format.refStoragePayload !== null)
      extension(
        "refstorage",
        format.refStoragePayload === null
          ? format.refStorage
          : format.refStorage + "://" + join(root, "refs").split(sep).join("/"),
      );
    if (format.worktreeConfig) extension("worktreeconfig", "true");
    if (format.preciousObjects) extension("preciousobjects", "true");
    if (format.relativeWorktrees) extension("relativeworktrees", "true");
    if (format.submodulePathConfig) extension("submodulepathconfig", "true");
    await this.#write(join(commonDir, "config"), Buffer.concat(config), deadline);
    const map = (captured: CapturedGitMetadata): Promise<void> => {
      this.#current();
      this.refs.assertCaptured(captured);
      const relativePath = captured.descriptor.privatePath;
      if (
        relativePath === "" ||
        isAbsolute(relativePath) ||
        relativePath.includes("\0") ||
        relativePath
          .split("/")
          .some((part) => part === "" || part === "." || part === ".." || part.includes(sep))
      )
        throw new Error("私有metadata固定映射路径穿越");
      const cached = this.#mapping.get(relativePath);
      if (cached !== undefined) {
        if (
          ![...this.#captures].some(
            (item) => item.descriptor.privatePath === relativePath && item === captured,
          )
        )
          throw new Error("私有metadata映射来源冲突");
        return cached;
      }
      this.#captures.add(captured);
      const original = this.#retain(async () => {
        const deadline = Date.now() + 30_000;
        const path = join(root, relativePath),
          state = captured.proof.state;
        if (captured.descriptor.purpose === "table-list")
          await this.#directory(dirname(path), deadline);
        if (state === "directory") await this.#directory(path, deadline);
        else if (state === "file" || state === "symbolic-ref")
          await this.#write(
            path,
            state === "file"
              ? captured.bytes
              : Buffer.concat([Buffer.from("ref: "), captured.bytes, Buffer.from("\n")]),
            deadline,
          );
        // not-directory is mapped by the closure's real blocking-ancestor descriptor, never guessed absent.
        else if (state === "not-directory") {
          try {
            lstatSync(path, { bigint: true });
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return;
            throw error;
          }
          throw new Error("原ENOTDIR缺真实blocking ancestor私有映射");
        }
        this.refs.assertCaptured(captured);
        this.#current();
      });
      this.#mapping.set(relativePath, original);
      return original;
    };
    this.#assert();
    const mapSelectionKind = (entry: GitSelectionEntry): Promise<void> => {
      this.#current();
      this.refs.assertSelection(entry);
      const parts = entry.repositoryPath === "" ? [] : entry.repositoryPath.split("/");
      if (
        parts.some(
          (part) =>
            part === "" ||
            part === "." ||
            part === ".." ||
            part.includes(sep) ||
            part.includes("\0"),
        )
      )
        throw new Error("原选择cap私有工作树派生路径越界");
      const path = join(worktree, ...parts);
      const cached = this.#selectionKinds.get(path);
      if (cached !== undefined) {
        if (cached.entry !== entry) throw new Error("原选择私有kind来源冲突");
        return cached.original;
      }
      const original = this.#retain(async () => {
        const deadline = Date.now() + 30_000;
        this.refs.assertSelection(entry);
        if (entry.kind === "directory") await this.#directory(path, deadline);
        else if (this.#files.has(path)) {
          const captured = [...this.#captures].find(
            (input) =>
              input.descriptor.purpose === "ignore" &&
              input.descriptor.sourcePath === entry.path &&
              input.descriptor.privatePath === "worktree/" + entry.repositoryPath,
          );
          if (captured === undefined || captured.proof.state !== "file" || entry.kind !== "file")
            throw new Error("原selected private kind与既有真实metadata来源冲突");
          this.refs.assertCaptured(captured);
          this.#assert();
        } else await this.#write(path, Buffer.alloc(0), deadline);
        this.refs.assertSelection(entry);
      });
      this.#selectionKinds.set(path, { entry, original });
      return original;
    };
    const checkCwd = (): Promise<void> =>
      this.#retain(async () => {
        const deadline = Date.now() + 30_000;
        for (let path = cwd; ; path = dirname(path)) {
          this.#current(deadline);
          const original = this.refs.managed.get(path);
          const actual = await this.refs.physical.io(() => lstat(path, { bigint: true }));
          if (
            original === undefined ||
            !actual.isDirectory() ||
            actual.isSymbolicLink() ||
            actual.dev !== original.dev ||
            actual.ino !== original.ino ||
            actual.mode !== original.mode ||
            actual.uid !== original.uid ||
            filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !==
              filesystemPathKey(path)
          )
            throw new Error("原私有cwd/祖先实际身份或权限变化");
          await this.refs.physical.io(() => assertPrivateRuntimePath(path, actual));
          if (path === this.refs.dir()) break;
          if (!path.startsWith(this.refs.dir() + sep)) throw new Error("原私有cwd越过同Snapshot根");
        }
      });
    this.#view = Object.freeze({
      cwd,
      gitDir,
      commonDir,
      worktree,
      map: (captured) => this.#mutate(() => map(captured)),
      mapSelectionKind: (entry) => this.#mutate(() => mapSelectionKind(entry)),
      checkCwd,
      mapNested: (input) => this.#mutate(() => this.#mapNested(input)),
      mapIgnoreBlob: (disk, blob) => this.#mutate(() => this.#mapIgnoreBlob(disk, blob)),
      mapObject: (file) => this.#mutate(() => this.#objectMapper.mapObject(file)),
      mapObjectStore: (store) => this.#mutate(() => this.#objectMapper.mapObjectStore(store)),
      refreshSharedIndex: (captured) =>
        this.#mutate(() => this.#objectMapper.refreshSharedIndex(captured)),
      freezeRead: () => this.#freezeRead(),
      checkCurrent: () =>
        this.#retain(async () => {
          this.#assert();
          await this.refs.checkManaged();
          this.#assert();
        }),
      assertCurrent: () => this.#current(),
      assert: () => this.#assert(),
      check: () => this.#retain(() => this.#checkFiles()),
    });
    return this.#view;
  }
}
