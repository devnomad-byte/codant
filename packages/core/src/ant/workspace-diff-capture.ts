import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readlink, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import { ownedFileFacts as facts, sameOwnedFileMetadata as same } from "./file-version.js";
import type {
  WorkspaceDiffPayload,
  WorkspaceDiffSourceEntry,
  WorkspaceDiffCaptureSource as CaptureSource,
} from "./workspace-diff-capture-types.js";
import { HuntSnapshotFiles } from "./hunt-snapshot-files.js";
import { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { Held } from "./hunt-snapshot-io.js";
import { HuntSnapshotStorage } from "./hunt-snapshot-storage.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import { contains } from "./read-boundary.js";
import { workspaceDiffPath } from "./workspace-diff-records.js";
import type { HuntArtifactData } from "./hunt-artifact.js";
import type { GitPrivateComparison, GitPrivateComparisonOwner } from "./git-read.js";
import { WorkspaceDiffPrivateChecks } from "./workspace-diff-private.js";

type Facts = SnapshotEntry["facts"];

/** One actual Session query owns retained private bytes, original IO and issued opaque payloads. */
export class WorkspaceDiffCapture {
  readonly dir: string;
  readonly #payloadDir: string;
  readonly #handles = new Set<Held>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #entries = new Map<string, SnapshotEntry>();
  readonly #managed = new Map<string, Facts>();
  readonly #payloads = new Map<string, Facts>();
  readonly #createdPayloads = new Map<string, Facts>();
  readonly #issued = new WeakMap<WorkspaceDiffPayload, string>();
  readonly #sources = new Map<string, WorkspaceDiffSourceEntry>();
  readonly #negative = new Set<string>();
  readonly #paths = new Map<string, string>();
  readonly #io: HuntSnapshotIO;
  readonly #storage: HuntSnapshotStorage;
  readonly #files: HuntSnapshotFiles;
  readonly #private: WorkspaceDiffPrivateChecks;
  #root: string | undefined;
  #initialization: Promise<void> | undefined;
  #closing = false;
  #sequence = 0;
  #bytes = 0;
  #reserved = 0;
  #reading = false;
  #fileLimit = 8 * 1024 * 1024;
  #metadata = 0;
  #sourceSnapshot = false;
  #sourceRecords = 0;
  readonly #sourceDigest = createHash("sha256");
  readonly #confirmClose = (): Promise<void> => this.close();
  #sealed = false;
  readonly #pairs = new WeakMap<
    GitPrivateComparison,
    { left: WorkspaceDiffPayload; right: WorkspaceDiffPayload; roots: Map<string, Facts> }
  >();

  constructor(private readonly source: CaptureSource) {
    if (!isAbsolute(source.workspaceRoot) || !isAbsolute(source.parentDirectory))
      throw new Error("差异捕获缺宿主原Session绝对根与私有父目录。");
    this.dir = join(source.parentDirectory, "workspace-diff." + randomUUID());
    this.#payloadDir = join(this.dir, "payloads");
    this.#io = new HuntSnapshotIO({
      handles: this.#handles,
      operations: this.#operations,
      guard: () => this.#current(),
      notify: () => {},
      rejectIO: () => {},
      rejectClose: () => {},
    });
    this.#storage = new HuntSnapshotStorage({
      root: () => this.#root,
      setRoot: (value) => {
        this.#root = value;
      },
      sourceRoot: () => source.workspaceRoot,
      artifactDir: () => this.dir,
      dir: () => this.#payloadDir,
      physical: this.#io,
      entries: this.#entries,
      managed: this.#managed,
      same,
      facts,
    });
    this.#private = new WorkspaceDiffPrivateChecks({
      dir: this.dir,
      payloadDir: this.#payloadDir,
      sourceSnapshot: () => this.#sourceSnapshot,
      managed: this.#managed,
      created: this.#createdPayloads,
      payloads: this.#payloads,
      io: this.#io,
      storage: this.#storage,
      close: (held, failure) => this.#close(held, failure),
    });
    const fileBytes = (): number => this.#fileLimit;
    this.#files = new HuntSnapshotFiles({
      physical: this.#io,
      payloads: this.#payloads,
      acquireFile: (path, operation) => this.#acquireFile(path, operation),
      dir: () => this.#payloadDir,
      boundary: (path) => this.#boundary(path),
      same,
      checkManaged: () => this.#storage.checkManaged(),
      metadata: (bytes) => this.#accountMetadata(bytes),
      facts,
      sourceBytes: () => this.#bytes,
      addSourceBytes: (bytes) => {
        this.#bytes += bytes;
      },
      nextPayloadName: () => this.#nextName(),
      limits: {
        get fileBytes() {
          return fileBytes();
        },
        sourceBytes: 32 * 1024 * 1024,
      },
    });
  }

  get capturedBytes(): number {
    return this.#bytes;
  }
  get sourceRecords(): Readonly<{ count: number; sha256: string }> {
    return Object.freeze({
      count: this.#sourceRecords,
      sha256: this.#sourceDigest.copy().digest("hex"),
    });
  }

  async sourceSnapshotDirectory(): Promise<string> {
    this.#current();
    if (this.#sealed || this.#reading || this.#sourceSnapshot)
      throw new Error("同差异来源Snapshot不得重签。");
    await this.#initialize();
    this.#sourceSnapshot = true;
    return this.dir;
  }

  consumeSourceBytes(bytes: number): void {
    this.#current();
    if (
      this.#sealed ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      this.#bytes + this.#reserved + bytes > 32 * 1024 * 1024
    )
      throw new RangeError("同差异查询全部来源与payload累计32MiB预算耗尽，未截断。");
    this.#bytes += bytes;
  }

  consumeSourceMetadata(bytes: number): void {
    this.#current();
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("原来源元数据长度无效。");
    this.#accountMetadata(bytes);
  }

  async appendSource(data: HuntArtifactData, guard: () => void): Promise<void> {
    this.#current();
    guard();
    if (!this.#sourceSnapshot || this.#sealed)
      throw new Error("来源记录缺同查询实际Snapshot，未追加。");
    const raw = Buffer.from(
      JSON.stringify({
        version: 1,
        query: this.dir,
        sequence: this.#sourceRecords,
        source: "original-workspace-diff",
        data,
      }) + "\n",
    );
    this.consumeSourceMetadata(raw.length);
    await this.bytes(raw);
    guard();
    this.#sourceDigest.update(raw);
    this.#sourceRecords++;
  }
  get visitedPaths(): number {
    return this.#paths.size;
  }
  get hasActiveWork(): boolean {
    return this.#handles.size !== 0 || this.#operations.size !== 0;
  }

  #current(): void {
    this.source.signal.throwIfAborted();
    this.source.assertCurrent();
    this.source.readOwner.assertSettled(this.source.scope);
    if (this.#closing) throw new Error("原Session差异捕获已封口。");
  }
  #accountMetadata(bytes: number): void {
    this.#metadata += bytes;
    if (this.#metadata > 4 * 1024 * 1024) throw new RangeError("差异捕获元数据超4MiB。");
  }
  #nextName(): string {
    if (this.#sequence >= 40_000) throw new RangeError("差异opaque payload数量超界。");
    return this.#sequence++ + ".blob";
  }
  reservePath(path: string): void {
    this.#current();
    if (this.#sealed) throw new Error("原差异capture已进入比较，路径及预算不再追加。");
    workspaceDiffPath(Buffer.from(path));
    const key = filesystemPathKey(path);
    const prior = this.#paths.get(key);
    if (prior !== undefined) {
      if (prior !== path) throw new Error("原差异路径在本机存在大小写别名冲突。");
      return;
    }
    if (this.#paths.size >= 10_000)
      throw new RangeError("差异捕获超过10,000路径，余下清单须保留为未比较。");
    this.#paths.set(key, path);
    this.#accountMetadata(Buffer.byteLength(path));
  }

  async #initialize(): Promise<void> {
    this.#current();
    this.#initialization ??= Promise.resolve().then(async () => {
      const parent = await this.#io.io(() => realpath(this.source.parentDirectory));
      const named = await this.#io.io(() => lstat(this.source.parentDirectory, { bigint: true }));
      if (
        !named.isDirectory() ||
        named.isSymbolicLink() ||
        filesystemPathKey(parent) !== filesystemPathKey(this.source.parentDirectory)
      )
        throw new Error("原私有capture父目录实体或名称未确认。");
      await this.#io.io(() => assertPrivateRuntimePath(parent, named));
      this.#managed.set(parent, facts(named));
      await this.#storage.checkManaged();
      await this.#io.io(() => mkdir(this.dir, { mode: 0o700 }));
      await this.#storage.initialize();
      await this.#remember(this.#root ?? "");
    });
    await this.#initialization;
  }

  async #remember(path: string): Promise<Facts> {
    const current = await this.#io.io(() => lstat(path, { bigint: true }));
    if (current.dev < 0n || current.ino <= 0n) throw new Error("原差异源实体身份无法确认。");
    const prior = this.#entries.get(path);
    if (prior !== undefined && !same(prior.facts, current))
      throw new Error("原工作区名称实体或版本变化。");
    const value = facts(current);
    if (prior === undefined) this.#accountMetadata(Buffer.byteLength(path) + 160);
    this.#entries.set(path, {
      facts: value,
      ...(prior?.target === undefined ? {} : { target: prior.target }),
    });
    return value;
  }

  async #boundary(path: string): Promise<void> {
    const root = this.#root;
    if (
      root === undefined ||
      !contains(root, path, false) ||
      this.source.excludedRoots.some((excluded) => contains(resolve(excluded), path, true))
    )
      throw new Error("差异源路径越过原Session范围或属于宿主数据。");
    await this.#storage.boundary(path);
    for (let parent = dirname(path); ;) {
      const current = await this.#stat(parent);
      if (current === undefined) this.#missing(parent);
      else {
        if (this.#negative.has(parent)) throw new Error("原缺失差异祖先已出现。");
        const value = await this.#remember(parent);
        const canonical = await this.#io.io(() => realpath(parent));
        if (
          (value.mode & 0o170000n) !== 0o040000n ||
          filesystemPathKey(canonical) !== filesystemPathKey(parent)
        )
          throw new Error("原差异源祖先是链接、非目录或别名。");
      }
      if (parent === root) break;
      const next = dirname(parent);
      if (next === parent || !contains(root, next, true)) throw new Error("原差异源祖先越界。");
      parent = next;
    }
  }

  async #stat(path: string): Promise<BigIntStats | undefined> {
    return this.#io.io(async () => {
      try {
        return await lstat(path, { bigint: true });
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      }
    });
  }

  #missing(path: string): void {
    if (this.#entries.has(path)) throw new Error("原已存在差异源名称消失。");
    if (!this.#negative.has(path)) this.#accountMetadata(Buffer.byteLength(path) + 32);
    this.#negative.add(path);
  }

  #issue(path: string, bytes: number, sha256: string): WorkspaceDiffPayload {
    const result = Object.freeze({ bytes, sha256 });
    this.#issued.set(result, path);
    return result;
  }

  /** No decoded/re-encoded blob; the caller already checked the original OID/type/size. */
  async bytes(raw: Buffer): Promise<WorkspaceDiffPayload> {
    this.#current();
    if (this.#sealed) throw new Error("原差异capture已进入比较，字节不再追加。");
    if (this.#reading) throw new Error("同原差异capture不得并发写入。");
    this.#reading = true;
    let failure: unknown;
    try {
      if (!Buffer.isBuffer(raw) || raw.length > 8 * 1024 * 1024)
        throw new RangeError("原blob完整字节超界。");
      const snapshot = Buffer.from(raw);
      await this.#initialize();
      return await this.#buffer(snapshot);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      this.#reading = false;
      if (this.hasActiveWork)
        this.source.readOwner.capture(this.source.scope, {
          cause: failure ?? new Error("原差异payload FD未闭合。"),
          confirmClose: this.#confirmClose,
        });
    }
  }

  async #buffer(raw: Buffer): Promise<WorkspaceDiffPayload> {
    if (
      !Buffer.isBuffer(raw) ||
      raw.length > 8 * 1024 * 1024 ||
      this.#bytes + this.#reserved + raw.length > 32 * 1024 * 1024
    )
      throw new RangeError("完整差异payload超8MiB单文件或32MiB累计，未截断。");
    this.#bytes += raw.length;
    const path = join(this.#payloadDir, this.#nextName());
    let held: Held | undefined;
    let failure: unknown;
    try {
      await this.#storage.checkManaged();
      held = await this.#acquireFile(path, () => open(path, "wx+", 0o600));
      const file = held.handle as FileHandle;
      const before = await this.#io.io(() => file.stat({ bigint: true }));
      if (!before.isFile() || before.nlink !== 1n || before.size !== 0n)
        throw new Error("原排他payload实体未确认。");
      await this.#io.io(() => assertPrivateRuntimePath(path, before, file.fd));
      for (let position = 0; position < raw.length;) {
        await this.#storage.checkManaged();
        const size = Math.min(64 * 1024, raw.length - position);
        const result = await this.#io.io(() => file.write(raw, position, size, position));
        if (
          !Number.isSafeInteger(result.bytesWritten) ||
          result.bytesWritten < 1 ||
          result.bytesWritten > size
        )
          throw new Error("原payload实际短写无效。");
        position += result.bytesWritten;
      }
      await this.#io.io(() => file.sync());
      const expected = createHash("sha256").update(raw).digest("hex");
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(64 * 1024);
      for (let position = 0; position < raw.length;) {
        const size = Math.min(buffer.length, raw.length - position);
        const result = await this.#io.io(() => file.read(buffer, 0, size, position));
        if (
          !Number.isSafeInteger(result.bytesRead) ||
          result.bytesRead < 1 ||
          result.bytesRead > size
        )
          throw new Error("原payload完整字节未确认。");
        hash.update(buffer.subarray(0, result.bytesRead));
        position += result.bytesRead;
      }
      const after = await this.#io.io(() => file.stat({ bigint: true }));
      const named = await this.#io.io(() => lstat(path, { bigint: true }));
      if (
        !after.isFile() ||
        named.isSymbolicLink() ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.nlink !== 1n ||
        after.size !== BigInt(raw.length) ||
        after.mode !== before.mode ||
        after.uid !== before.uid ||
        !same(after, named) ||
        hash.digest("hex") !== expected
      )
        throw new Error("原payload完整长度、字节、版本或实体变化。");
      await this.#io.io(() => assertPrivateRuntimePath(path, after, file.fd));
      this.#payloads.set(path, facts(after));
      return this.#issue(path, raw.length, expected);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (held !== undefined) await this.#close(held, failure);
    }
  }

  async #acquireFile(path: string, operation: () => Promise<FileHandle>): Promise<Held> {
    let cause: unknown;
    const result = await this.#io.acquireOptionalIgnore(path, () =>
      operation().catch((error) => {
        cause = error;
        throw error;
      }),
    );
    if (result.kind !== "opened")
      throw new Error("原差异文件 open 已失败且没有获得 FD，未比较，原 cause 保留。", { cause });
    if (dirname(path) === this.#payloadDir) {
      const file = result.held.handle as FileHandle;
      const current = await this.#io.io(() => file.stat({ bigint: true }));
      if (!current.isFile() || current.nlink !== 1n || current.size !== 0n)
        throw new Error("原wx payload初始FD不是排他空文件。");
      await this.#io.io(() => assertPrivateRuntimePath(path, current, file.fd));
      this.#createdPayloads.set(path, facts(current));
    }
    return result.held;
  }

  async #close(held: Held, failure?: unknown): Promise<void> {
    try {
      await this.#io.close(held);
    } catch (error) {
      const cause =
        failure === undefined
          ? error
          : new AggregateError([failure, error], "差异读取及原FD首次关闭未确认", {
              cause: failure,
            });
      this.source.readOwner.capture(this.source.scope, { cause, confirmClose: this.#confirmClose });
    }
  }

  async sourceEntry(
    path: string,
    maximumBytes = 8 * 1024 * 1024,
  ): Promise<WorkspaceDiffSourceEntry> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes > 8 * 1024 * 1024)
      throw new RangeError("同原完整源读取预算无效。");
    await this.#initialize();
    this.reservePath(path);
    const cached = this.#sources.get(path);
    if (cached !== undefined) return cached;
    if (this.#reading) throw new Error("同原差异capture不得并发读取。");
    this.#reading = true;
    let originalFailure: unknown;
    try {
      const target = resolve(this.#root ?? "", path);
      await this.#boundary(target);
      const info = await this.#stat(target);
      if (info === undefined) {
        this.#missing(target);
        const entry = Object.freeze({ kind: "absent" as const, path });
        this.#sources.set(path, entry);
        return entry;
      }
      const version = await this.#remember(target);
      let entry: WorkspaceDiffSourceEntry;
      if (info.isSymbolicLink()) {
        const raw = await this.#io.io(() => readlink(target, { encoding: "buffer" }));
        if (raw.length > 4096) throw new RangeError("原链接目标文本超4KiB。");
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
        if (!Buffer.from(text).equals(raw) || raw.includes(0))
          throw new Error("原链接目标无法无损表示。");
        const outside = !contains(this.#root ?? "", resolve(dirname(target), text), true);
        await this.#boundary(target);
        if (!same(version, await this.#io.io(() => lstat(target, { bigint: true }))))
          throw new Error("原链接目标读取期间版本变化。");
        this.#entries.set(target, { facts: version, target: Buffer.from(raw) });
        entry = Object.freeze({
          kind: "symlink",
          path,
          version,
          targetBase64: raw.toString("base64"),
          outside,
          ...(outside ? {} : { payload: await this.#buffer(raw) }),
        });
      } else if (info.isFile()) {
        const maximum = Number(info.size);
        if (
          !Number.isSafeInteger(maximum) ||
          maximum < 0 ||
          maximum > maximumBytes ||
          this.#bytes + this.#reserved + maximum + 1 > 32 * 1024 * 1024
        )
          throw new RangeError("当前完整原字节超过差异捕获预算，未比较。");
        this.#fileLimit = maximum;
        this.#reserved += maximum + 1;
        let failure: unknown;
        const before = this.#bytes;
        try {
          const payload = await this.#files.file(target, info);
          entry = Object.freeze({
            kind: "file",
            path,
            mode: (info.mode & 0o777n).toString(8),
            version,
            payload: this.#issue(payload.path, payload.bytes, payload.sha256),
          });
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          this.#reserved -= maximum + 1;
          if (failure !== undefined) this.#bytes = Math.max(this.#bytes, before + maximum + 1);
        }
      } else entry = Object.freeze({ kind: "unsupported", path, version });
      this.#sources.set(path, entry);
      return entry;
    } catch (error) {
      originalFailure = error;
      throw error;
    } finally {
      this.#reading = false;
      if (this.hasActiveWork)
        this.source.readOwner.capture(this.source.scope, {
          cause: originalFailure ?? new Error("原差异FD未闭合。"),
          confirmClose: this.#confirmClose,
        });
    }
  }

  /** Bounded inert declarations use the same captured source, versions and original FD registry. */
  async readSourceBytes(
    path: string,
    maximumBytes: number,
  ): Promise<
    Readonly<{
      entry: WorkspaceDiffSourceEntry;
      bytes: Buffer | undefined;
    }>
  > {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes > 128 * 1024)
      throw new RangeError("只读声明须在原128KiB完整字节预算内。");
    const entry = await this.sourceEntry(path, maximumBytes);
    if (entry.kind !== "file" || entry.payload.bytes > maximumBytes)
      return Object.freeze({ entry, bytes: undefined });
    this.#current();
    if (this.#reading) throw new Error("同原声明读取不得并发。");
    this.#reading = true;
    let failure: unknown;
    try {
      const target = resolve(this.#root ?? "", path);
      await this.#boundary(target);
      const original = await this.#stat(target);
      if (
        original === undefined ||
        !original.isFile() ||
        original.isSymbolicLink() ||
        !same(entry.version, original)
      )
        throw new Error("同原声明源版本已变化。");
      const bytes = Buffer.alloc(entry.payload.bytes);
      const proof = await this.#files.readConfig(target, original, bytes, () =>
        this.#boundary(target),
      );
      if (proof.bytes !== entry.payload.bytes || proof.sha256 !== entry.payload.sha256)
        throw new Error("同原声明完整字节与签发payload不符。");
      this.#current();
      return Object.freeze({ entry, bytes });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      this.#reading = false;
      if (this.hasActiveWork)
        this.source.readOwner.capture(this.source.scope, {
          cause: failure ?? new Error("原声明读取FD未闭合。"),
          confirmClose: this.#confirmClose,
        });
    }
  }

  async payloadPath(payload: WorkspaceDiffPayload): Promise<string> {
    this.#current();
    if (this.#reading) throw new Error("原差异捕获进行中，未交付payload路径。");
    const path = this.#issued.get(payload);
    const original = path === undefined ? undefined : this.#payloads.get(path);
    if (path === undefined || original === undefined)
      throw new Error("payload不是同原Session capture签发的字节。");
    await this.#storage.checkManaged();
    const named = await this.#io.io(() => lstat(path, { bigint: true }));
    if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n || !same(original, named))
      throw new Error("原opaque payload名称实体或版本变化。");
    return path;
  }

  /** Every source version, negative fact and link bytes must still match before a complete query is issued. */
  async verifySources(): Promise<void> {
    this.#current();
    if (this.#reading) throw new Error("同原差异capture不得并发终核。");
    this.#reading = true;
    let failure: unknown;
    try {
      await this.#private.namespace();
      for (const [path, original] of this.#entries) {
        if (path !== this.#root) await this.#boundary(path);
        if (!same(original.facts, await this.#io.io(() => lstat(path, { bigint: true }))))
          throw new Error("原差异捕获终核发现工作区版本变化。");
        if (
          original.target !== undefined &&
          !original.target.equals(await this.#io.io(() => readlink(path, { encoding: "buffer" })))
        )
          throw new Error("原差异捕获终核发现链接目标变化。");
      }
      for (const path of this.#negative) {
        await this.#boundary(path);
        const exists = await this.#io.io(async () => {
          try {
            await lstat(path);
            return true;
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
            throw error;
          }
        });
        if (exists) throw new Error("原缺失差异路径已出现。");
      }
      await this.#private.payloads();
      this.#io.assertSettled(undefined, undefined);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      this.#reading = false;
      if (this.hasActiveWork)
        this.source.readOwner.capture(this.source.scope, {
          cause: failure ?? new Error("原差异终核Dir未闭合。"),
          confirmClose: this.#confirmClose,
        });
    }
  }

  /** Both names are issued opaque regular payloads from this same closed capture. */
  async comparison(
    left: WorkspaceDiffPayload,
    right: WorkspaceDiffPayload,
  ): Promise<GitPrivateComparison> {
    this.#current();
    if (this.#reading) throw new Error("原差异capture仍在读取，未改变比较现场。");
    this.#sealed = true;
    const leftPath = await this.payloadPath(left),
      rightPath = await this.payloadPath(right);
    const roots = new Map<string, Facts>();
    for (const path of [this.dir, this.#payloadDir])
      roots.set(path, facts(await this.#io.io(() => lstat(path, { bigint: true }))));
    await this.#checkPrivatePair(
      [
        [leftPath, left],
        [rightPath, right],
      ],
      roots,
    );
    const pair = Object.freeze({
      left: leftPath.slice(this.#payloadDir.length + 1),
      right: rightPath.slice(this.#payloadDir.length + 1),
    });
    this.#pairs.set(pair, { left, right, roots });
    return pair;
  }

  comparisonOwner(): GitPrivateComparisonOwner {
    return Object.freeze({
      cwd: this.#payloadDir,
      ceiling: this.dir,
      assert: (pair: GitPrivateComparison) => this.#assertPair(pair),
      check: async (pair: GitPrivateComparison) => {
        this.#assertPair(pair);
        const issued = this.#pairs.get(pair);
        if (issued === undefined) throw new Error("原比较pair不属于同capture。");
        await this.#checkPrivatePair(
          [
            [join(this.#payloadDir, pair.left), issued.left],
            [join(this.#payloadDir, pair.right), issued.right],
          ],
          issued.roots,
        );
        this.#assertPair(pair);
      },
    });
  }

  async #checkPrivatePair(
    payloads: readonly (readonly [string, WorkspaceDiffPayload])[],
    roots: ReadonlyMap<string, Facts>,
  ): Promise<void> {
    this.#current();
    if (this.#reading) throw new Error("同capture私有比较核验尚未收束。");
    this.#reading = true;
    let failure: unknown;
    try {
      await this.#private.namespace();
      for (const [path, payload] of payloads) await this.#private.payload(path, payload);
      this.#private.assertRoots(roots);
      this.#io.assertSettled(undefined, undefined);
    } catch (cause) {
      failure = cause;
      throw cause;
    } finally {
      this.#reading = false;
      if (this.hasActiveWork)
        this.source.readOwner.capture(this.source.scope, {
          cause: failure ?? new Error("原私有比较Dir/FD未闭合。"),
          confirmClose: this.#confirmClose,
        });
    }
  }

  #assertPair(pair: GitPrivateComparison): void {
    this.#current();
    const issued = this.#pairs.get(pair);
    if (issued === undefined || !this.#sealed || this.#reading)
      throw new Error("原Git比较缺同capture已签发的封闭payload。");
    this.#private.assertRoots(issued.roots);
    for (const [payload, name] of [
      [issued.left, pair.left],
      [issued.right, pair.right],
    ] as const) {
      const path = this.#issued.get(payload),
        original = path === undefined ? undefined : this.#payloads.get(path);
      if (path === undefined || original === undefined || path !== join(this.#payloadDir, name))
        throw new Error("原比较opaque名称和同宿主payload身份不符。");
      const current = lstatSync(path, { bigint: true });
      if (
        !current.isFile() ||
        current.isSymbolicLink() ||
        current.nlink !== 1n ||
        !same(original, current)
      )
        throw new Error("原比较payload实体、nlink或完整字节版本已变化。");
    }
  }

  /** Same accepted IO and first close only; retained capture/preimages are never removed. */
  async close(): Promise<void> {
    this.#closing = true;
    await Promise.allSettled([...this.#operations]);
    const results = await Promise.allSettled(
      [...this.#handles].map((held) => this.#io.close(held)),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length > 0) throw new AggregateError(failures, "原差异capture首次关闭仍未确认。");
    this.#io.assertSettled(undefined, undefined);
  }
}
